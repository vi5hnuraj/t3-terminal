import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { decryptSecret, encryptSecret, keyVersion } from "./crypto.js";
import { getRow, runSql, tx, utcDay } from "./db.js";
import { validateApprovalGate } from "./approvalGate.js";
import { invokeCheckGateParams, LIVE_REVOCATION_DISABLED_MESSAGE } from "./t3LiveClient.js";
import { appendMetricsEventV2, environmentKind } from "./metricsV2.js";
import {
  safeT3ErrorDetails,
  type T3Client,
  type T3CreditReport
} from "./t3Client.js";

export class OnboardingError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 502 | 503,
    message: string,
    readonly extra?: Record<string, unknown>
  ) {
    super(message);
  }
}

export type OnboardingConfig = {
  environment: string;
  tenantDid: string;
  orgDid: string;
  vaultContract: string;
  vaultVersion: string;
  livePilotEnabled: boolean;
  livePilotWallet: string | null;
  protectedAgentDids: string[];
  agentNamePrefix: string;
  dailyAgentCreationLimit: number;
  tenantDailyCreditBudgetBaseUnits: number;
  tenantDailyGrantReserveBaseUnits: number;
  perAgentDailyCreditBudgetBaseUnits: number;
  globalDailyAgentCreditBudgetBaseUnits: number;
  agentCheckReserveBaseUnits: number;
  maxAgentChecksPerAgentPerDay: number;
  maxPresetRunsPerUserPerDay: number;
  activeWindowDays: number;
};

export const VAULT_CHECK_RULES: Readonly<Record<string, unknown>> = Object.freeze({
  min_age: 18,
  residency_in: ["GB", "IE"],
  kyc_verified: true,
  id_not_expired: true,
  min_monthly_income_cents: 300000,
  account_open_min_months: 12
});

export const VAULT_CHECK_PURPOSE =
  "Fixed-rule check against the existing tenant vault record. It does not verify the wallet owner's identity. It is not KYC. It is not a settlement verdict.";

export type AgentStatus = "active" | "grant_pending" | "revoke_pending" | "revoked";

export type AgentRow = {
  agent_did: string;
  user_id: string;
  org_did: string;
  key_id: string;
  api_key_ciphertext: string;
  key_enc_version: string;
  status: AgentStatus;
  label: string | null;
  created_at: string;
  revoked_at: string | null;
  t3_backend: string;
  funded_base_units: number;
  provision_attempt_id: string | null;
};

export type PublicAgent = {
  agentDid: string;
  status: AgentStatus;
  keyId: string;
  label: string | null;
  createdAt: string;
  orgDid: string;
  t3Backend: string;
  fundedBaseUnits: number;
};

export const LIVE_MIN_AGENT_CHECK_RESERVE_BASE_UNITS = 2_000_000;

export type OnboardingDeps = {
  db: DatabaseSync;
  t3: T3Client;
  encryptionKey: Buffer;
  config: OnboardingConfig;
  now: () => number;
};

const locks = new Map<string, Promise<unknown>>();

export function withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.then(operation, operation);
  const settled = next.catch(() => undefined);
  locks.set(key, settled);
  void settled.then(() => {
    if (locks.get(key) === settled) locks.delete(key);
  });
  return next;
}

export function publicAgent(row: AgentRow): PublicAgent {
  return {
    agentDid: row.agent_did,
    status: row.status,
    keyId: row.key_id,
    label: row.label,
    createdAt: row.created_at,
    orgDid: row.org_did,
    t3Backend: row.t3_backend,
    fundedBaseUnits: Number(row.funded_base_units ?? 0)
  };
}

export function getAgentByUser(db: DatabaseSync, userId: string): AgentRow | undefined {
  return getRow<AgentRow>(db, "SELECT * FROM agents WHERE user_id = ?", userId);
}

export function getAgentByDid(db: DatabaseSync, agentDid: string): AgentRow | undefined {
  return getRow<AgentRow>(db, "SELECT * FROM agents WHERE agent_did = ?", agentDid);
}

export function audit(
  db: DatabaseSync,
  input: { userId: string | null; action: string; details?: Record<string, unknown>; now: number }
): void {
  runSql(
    db,
    "INSERT INTO audit_log (id, user_id, action, details_json, created_at) VALUES (?,?,?,?,?)",
    randomUUID(),
    input.userId,
    input.action,
    input.details ? JSON.stringify(input.details) : null,
    new Date(input.now).toISOString()
  );
}

type BudgetRequest = {
  scope: "global" | "agent" | "user" | "tenant";
  scopeId: string;
  category: string;
  amount: number;
  limit: number;
  referenceId?: string;
};

export function reserveBudgets(
  db: DatabaseSync,
  input: { day: string; now: number; requests: BudgetRequest[] }
): string[] {
  return tx(db, () => {
    const ids: string[] = [];
    for (const request of input.requests) {
      if (!Number.isFinite(request.amount) || request.amount < 0) {
        throw new OnboardingError(400, "invalid budget amount");
      }
      const row = getRow<{ total: number | null }>(
        db,
        "SELECT SUM(amount) AS total FROM budget_ledger WHERE day = ? AND scope = ? AND scope_id = ? AND category = ?",
        input.day,
        request.scope,
        request.scopeId,
        request.category
      );
      const used = Number(row?.total ?? 0);
      if (used + request.amount > request.limit) {
        throw new OnboardingError(429, `budget limit reached: ${request.category}`);
      }
      const id = randomUUID();
      runSql(
        db,
        "INSERT INTO budget_ledger (id, scope, scope_id, day, category, amount, limit_amount, reference_id, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
        id,
        request.scope,
        request.scopeId,
        input.day,
        request.category,
        request.amount,
        request.limit,
        request.referenceId ?? null,
        new Date(input.now).toISOString()
      );
      ids.push(id);
    }
    return ids;
  });
}

export function releaseBudget(db: DatabaseSync, id: string): void {
  runSql(db, "DELETE FROM budget_ledger WHERE id = ?", id);
}

function creditFields(credit: T3CreditReport): { creditSource: T3CreditReport["creditSource"]; creditDelta: number | null } {
  if (credit.creditSource === "t3_usage_ledger" && typeof credit.creditDelta === "number" && Number.isFinite(credit.creditDelta)) {
    return { creditSource: credit.creditSource, creditDelta: credit.creditDelta };
  }
  return { creditSource: "unknown", creditDelta: null };
}

function agentDisplayName(userIdHash: string): string {
  return `label:${userIdHash.slice(0, 12)}`;
}

export function assertAgentBackendMatches(agent: AgentRow, t3Kind: T3Client["kind"]): void {
  if (agent.t3_backend === t3Kind) return;
  if (agent.t3_backend === "live" && t3Kind === "mock") {
    throw new OnboardingError(
      409,
      "live agent is blocked while mock backend is active; operator-approved live revocation is needed"
    );
  }
  throw new OnboardingError(409, "agent backend does not match configured T3 backend; operator action is needed");
}

type ProvisionIntentRow = {
  user_id: string;
  label: string;
  state: string;
  attempt_id: string;
  agent_did: string | null;
};

/**
 * Create one T3 agent for a verified wallet, or return the existing one.
 * Mock mode keeps the Stage B create+grant flow. Live mode performs one gated
 * create only and stops at grant_pending; no follow-up grant is automatic.
 */
export async function provisionAgent(
  deps: OnboardingDeps,
  input: { userIdHash: string; approvalNonce?: string }
): Promise<{ agent: PublicAgent; reused: boolean }> {
  const { db, t3, encryptionKey, config, now } = deps;
  const isLive = t3.kind === "live";
  return withLock(`provision:${input.userIdHash}`, async () => {
    const intent = getRow<ProvisionIntentRow>(
      db,
      "SELECT * FROM agent_provision_intents WHERE user_id = ?",
      input.userIdHash
    );
    if (intent) {
      throw new OnboardingError(
        409,
        `provisioning intent is unresolved (${intent.state}); operator reconciliation is needed`
      );
    }
    const existing = getAgentByUser(db, input.userIdHash);
    if (existing) assertAgentBackendMatches(existing, t3.kind);
    if (existing && existing.status === "active") {
      return { agent: publicAgent(existing), reused: true };
    }
    if (existing && existing.status === "revoked") {
      throw new OnboardingError(409, "agent was revoked; operator approval is needed");
    }
    if (existing && existing.status === "revoke_pending") {
      throw new OnboardingError(409, "agent revocation is pending; operator action is needed");
    }

    if (isLive && !input.approvalNonce) {
      throw new OnboardingError(403, "approval nonce is required for live provisioning", {
        reason: "approval_gate_required"
      });
    }

    let row: AgentRow;
    if (existing) {
      row = existing;
      if (isLive) {
        // Live provisioning is create-only. An existing grant_pending agent is
        // returned as-is; the operator grants it with a separate approval gate.
        return { agent: publicAgent(row), reused: true };
      }
    } else {
      const at = now();
      const day = utcDay(at);
      // Reserve the daily creation slot (and, in mock mode, the expected tenant
      // grant cost) in one SQLite transaction before any external T3 call.
      let creationReservationId: string;
      let grantReservationId: string | null = null;
      try {
        const requests: BudgetRequest[] = [
          {
            scope: "global",
            scopeId: "*",
            category: "agent_created",
            amount: 1,
            limit: config.dailyAgentCreationLimit
          }
        ];
        if (!isLive) {
          requests.push({
            scope: "tenant",
            scopeId: config.orgDid,
            category: "grant_reserved",
            amount: config.tenantDailyGrantReserveBaseUnits,
            limit: config.tenantDailyCreditBudgetBaseUnits
          });
        }
        const ids = reserveBudgets(db, { day, now: at, requests });
        creationReservationId = ids[0] as string;
        grantReservationId = (ids[1] as string | undefined) ?? null;
      } catch (error) {
        if (error instanceof OnboardingError && /agent_created/.test(error.message)) {
          throw new OnboardingError(429, "daily agent creation limit reached");
        }
        throw error;
      }

      let provisionAttemptId: string | null = null;
      if (isLive) {
        provisionAttemptId = randomUUID();
        try {
          tx(db, () => {
            runSql(
              db,
              "INSERT INTO agent_provision_intents (user_id, label, state, attempt_id, agent_did, created_at, updated_at) VALUES (?,?,?,?,NULL,?,?)",
              input.userIdHash,
              agentDisplayName(input.userIdHash),
              "create_pending",
              provisionAttemptId,
              new Date(at).toISOString(),
              new Date(at).toISOString()
            );
          });
        } catch {
          releaseBudget(db, creationReservationId);
          throw new OnboardingError(503, "could not record provisioning intent; no T3 call was made");
        }
      }

      let created: { agentDid: string; apiKey: string; keyId: string };
      let createCredit: T3CreditReport;
      try {
        const result = await t3.createAgent({
          name: agentDisplayName(input.userIdHash),
          userIdHash: input.userIdHash,
          approvalNonce: input.approvalNonce
        });
        created = result.agent;
        createCredit = result.credit;
      } catch (error) {
        if (isLive) {
          // The create outcome is ambiguous. Keep the intent and the creation
          // slot until an operator reconciles; never retry automatically.
          runSql(
            db,
            "UPDATE agent_provision_intents SET state = 'ambiguous', updated_at = ? WHERE user_id = ?",
            new Date(now()).toISOString(),
            input.userIdHash
          );
        } else {
          releaseBudget(db, grantReservationId as string);
          releaseBudget(db, creationReservationId);
        }
        const details = safeT3ErrorDetails(error);
        throw new OnboardingError(502, "T3 agent creation failed", { reason: details.reason });
      }

      const createdAt = new Date(now()).toISOString();
      const ciphertext = encryptSecret(created.apiKey, encryptionKey);
      const credit = creditFields(createCredit);
      try {
        tx(db, () => {
          runSql(
            db,
            "INSERT INTO agents (agent_did, user_id, org_did, key_id, api_key_ciphertext, key_enc_version, status, label, created_at, revoked_at, t3_backend, funded_base_units, provision_attempt_id) VALUES (?,?,?,?,?,?,?,?,?,NULL,?,0,?)",
            created.agentDid,
            input.userIdHash,
            config.orgDid,
            created.keyId,
            ciphertext,
            keyVersion(),
            "grant_pending",
            agentDisplayName(input.userIdHash),
            createdAt,
            t3.kind,
            isLive ? provisionAttemptId : null
          );
          if (isLive) {
            runSql(db, "DELETE FROM agent_provision_intents WHERE user_id = ?", input.userIdHash);
          }
          audit(db, {
            userId: input.userIdHash,
            action: "agent_created",
            details: { agentDid: created.agentDid, keyId: created.keyId, backend: t3.kind },
            now: now()
          });
          appendMetricsEventV2(db, {
            environment: config.environment,
            eventKind: environmentKind(config.environment),
            actorType: "tenant_admin",
            operation: "t3_agent_created",
            userIdHash: input.userIdHash,
            visitorDid: created.agentDid,
            agentOperationId: null,
            creditSource: credit.creditSource,
            creditDelta: credit.creditDelta,
            paymentId: null,
            metadata: {
              keyId: created.keyId,
              backend: t3.kind,
              creditConfidence: createCredit.confidence,
              ...(createCredit.note ? { creditNote: createCredit.note } : {})
            }
          });
        });
      } catch {
        // The agent exists in T3 but the row was not stored. Do not leak the key.
        if (isLive) {
          runSql(
            db,
            "UPDATE agent_provision_intents SET state = 'ambiguous', updated_at = ? WHERE user_id = ?",
            new Date(now()).toISOString(),
            input.userIdHash
          );
        } else {
          releaseBudget(db, grantReservationId as string);
          releaseBudget(db, creationReservationId);
        }
        throw new OnboardingError(503, "agent record could not be saved; operator action is needed");
      }
      const stored = getAgentByUser(db, input.userIdHash);
      if (!stored) throw new OnboardingError(503, "agent record not found after create");
      row = stored;
      if (isLive) {
        // Stop after create. Grant, readback, probes, funding and check each need
        // their own approval gate and operator step.
        return { agent: publicAgent(row), reused: false };
      }
      // Mock Stage B path: the creation slot stays consumed and the grant
      // reservation stays reserved for the grant call below.
      const grantResult = await grantAgentCheck(deps, row, grantReservationId as string);
      return { agent: publicAgent(grantResult), reused: false };
    }

    // Existing agent in grant_pending (mock mode only): retry only the grant.
    const at = now();
    const grantReservationId = reserveBudgets(db, {
      day: utcDay(at),
      now: at,
      requests: [
        {
          scope: "tenant",
          scopeId: config.orgDid,
          category: "grant_reserved",
          amount: config.tenantDailyGrantReserveBaseUnits,
          limit: config.tenantDailyCreditBudgetBaseUnits
        }
      ]
    })[0] as string;
    const granted = await grantAgentCheck(deps, row, grantReservationId);
    return { agent: publicAgent(granted), reused: true };
  });
}

async function grantAgentCheck(
  deps: OnboardingDeps,
  row: AgentRow,
  grantReservationId: string
): Promise<AgentRow> {
  const { db, t3, config, now } = deps;
  if (t3.kind === "live") {
    throw new OnboardingError(409, "live grants require the operator approval-gated workflow");
  }
  let credit: T3CreditReport;
  try {
    const result = await t3.grantCheck({ agentDid: row.agent_did });
    credit = result.credit;
  } catch (error) {
    releaseBudget(db, grantReservationId);
    const details = safeT3ErrorDetails(error);
    tx(db, () => {
      audit(db, {
        userId: row.user_id,
        action: "agent_grant_failed",
        details: { agentDid: row.agent_did, reason: details.reason },
        now: now()
      });
    });
    throw new OnboardingError(502, "T3 check grant failed; retry provision", {
      reason: details.reason
    });
  }
  const creditValues = creditFields(credit);
  tx(db, () => {
    runSql(db, "UPDATE agents SET status = 'active' WHERE agent_did = ?", row.agent_did);
    audit(db, {
      userId: row.user_id,
      action: "agent_check_granted",
      details: { agentDid: row.agent_did, function: "check" },
      now: now()
    });
    appendMetricsEventV2(db, {
      environment: config.environment,
      eventKind: environmentKind(config.environment),
      actorType: "tenant_admin",
      operation: "t3_agent_check_grant",
      userIdHash: row.user_id,
      visitorDid: row.agent_did,
      agentOperationId: null,
      creditSource: creditValues.creditSource,
      creditDelta: creditValues.creditDelta,
      paymentId: null,
      metadata: {
        grant: { contract: "vault", function: "check" },
        backend: t3.kind,
        creditConfidence: credit.confidence,
        ...(credit.note ? { creditNote: credit.note } : {})
      }
    });
  });
  const updated = getAgentByUser(db, row.user_id);
  if (!updated) throw new OnboardingError(503, "agent record missing after grant");
  return updated;
}

export async function revokeAgent(
  deps: OnboardingDeps,
  input: { userIdHash: string; approvalNonce?: string }
): Promise<{ agent: PublicAgent; reused: boolean }> {
  const { db, t3, config, now } = deps;
  const isLive = t3.kind === "live";
  return withLock(`provision:${input.userIdHash}`, async () => {
    const row = getAgentByUser(db, input.userIdHash);
    if (!row) throw new OnboardingError(404, "no agent for this wallet");
    assertAgentBackendMatches(row, t3.kind);
    if (isLive || row.t3_backend === "live") {
      // Stage C.2.5 F-2: live deletion is disabled. Never call T3, never mark
      // revoked, never answer reused:true. An active or grant_pending agent is
      // locally deactivated to revoke_pending; a revoke_pending agent stays so.
      if (config.protectedAgentDids.includes(row.agent_did)) {
        throw new OnboardingError(409, "protected T3 agent cannot be revoked by the pilot");
      }
      let status = row.status;
      if (row.status === "active" || row.status === "grant_pending") {
        tx(db, () => {
          const moved = runSql(
            db,
            "UPDATE agents SET status = 'revoke_pending', revoked_at = NULL WHERE agent_did = ? AND status IN ('active', 'grant_pending')",
            row.agent_did
          );
          if (moved.changes === 1) {
            status = "revoke_pending";
            audit(db, {
              userId: input.userIdHash,
              action: "agent_revoke_pending",
              details: { agentDid: row.agent_did, backend: "live", reason: "live_revocation_disabled" },
              now: now()
            });
          }
        });
      }
      throw new OnboardingError(503, LIVE_REVOCATION_DISABLED_MESSAGE, {
        reason: "live_revocation_disabled",
        agentStatus: status,
        revoked: false
      });
    }
    if (row.status === "revoked") return { agent: publicAgent(row), reused: true };
    let credit: T3CreditReport;
    try {
      const result = await t3.revokeAgent({
        agentDid: row.agent_did,
        approvalNonce: input.approvalNonce
      });
      credit = result.credit;
    } catch (error) {
      const details = safeT3ErrorDetails(error);
      // A gate rejection happens before any T3 deletion call: do not create an
      // unresolved revoke_pending state for a request that never reached T3.
      if (details.reason === "approval_gate_rejected" || details.reason === "approval_gate_required") {
        throw new OnboardingError(403, "live revocation approval gate rejected", { reason: details.reason });
      }
      if (isLive) {
        tx(db, () => {
          runSql(
            db,
            "UPDATE agents SET status = 'revoke_pending', revoked_at = NULL WHERE agent_did = ?",
            row.agent_did
          );
          audit(db, {
            userId: input.userIdHash,
            action: "agent_revoke_pending",
            details: { agentDid: row.agent_did, backend: t3.kind, reason: details.reason },
            now: now()
          });
        });
      }
      throw new OnboardingError(502, "T3 agent revocation failed", { reason: details.reason });
    }
    const creditValues = creditFields(credit);
    try {
      tx(db, () => {
        const updatedRow = runSql(
          db,
          "UPDATE agents SET status = 'revoked', revoked_at = ? WHERE agent_did = ? AND status IN ('active', 'grant_pending', 'revoke_pending')",
          new Date(now()).toISOString(),
          row.agent_did
        );
        if (updatedRow.changes !== 1) throw new Error("revoked transition failed");
        audit(db, {
          userId: input.userIdHash,
          action: "agent_revoked",
          details: { agentDid: row.agent_did },
          now: now()
        });
        appendMetricsEventV2(db, {
          environment: config.environment,
          eventKind: environmentKind(config.environment),
          actorType: "tenant_admin",
          operation: "t3_agent_revoked",
          userIdHash: input.userIdHash,
          visitorDid: row.agent_did,
          agentOperationId: null,
          creditSource: creditValues.creditSource,
          creditDelta: creditValues.creditDelta,
          paymentId: null,
          metadata: {
            backend: t3.kind,
            creditConfidence: credit.confidence,
            ...(credit.note ? { creditNote: credit.note } : {})
          }
        });
      });
    } catch {
      if (isLive) {
        try {
          tx(db, () => {
            runSql(
              db,
              "UPDATE agents SET status = 'revoke_pending', revoked_at = NULL WHERE agent_did = ?",
              row.agent_did
            );
            audit(db, {
              userId: input.userIdHash,
              action: "agent_revoke_pending",
              details: { agentDid: row.agent_did, backend: t3.kind, reason: "local_persistence_failed" },
              now: now()
            });
          });
        } catch {
          // Best effort: the unresolved state still requires operator attention.
        }
      }
      throw new OnboardingError(
        503,
        "T3 revocation may have succeeded but the local state could not be saved; operator reconciliation is required"
      );
    }
    const updated = getAgentByUser(db, input.userIdHash);
    return { agent: publicAgent(updated ?? { ...row, status: "revoked" }), reused: false };
  });
}

export type AgentCheckResponse = {
  ok: true;
  operationId: string;
  agentDid: string;
  result: Record<string, unknown>;
  credit: { source: string; delta: number | null; confidence: string };
  activity: { seqNo: number | null; hash: string | null; actorVerified: boolean };
  purpose: string;
  note: string;
};

type AgentOperationRow = {
  id: string;
  user_id: string;
  agent_did: string;
  operation: string;
  status: string;
  outcome: string | null;
  error_status: number | null;
  error_reason: string | null;
  t3_activity_seq_no: number | null;
  t3_activity_hash: string | null;
  actor_verified: number;
  credit_source: string;
  credit_delta: number | null;
  started_at: string;
  finished_at: string;
};

export async function runAgentCheck(
  deps: OnboardingDeps,
  input: { userIdHash: string; approvalNonce?: string }
): Promise<AgentCheckResponse> {
  const { db, t3, encryptionKey, config, now } = deps;
  const isLive = t3.kind === "live";
  return withLock(`check:${input.userIdHash}`, async () => {
    const agent = getAgentByUser(db, input.userIdHash);
    if (!agent) throw new OnboardingError(409, "no T3 agent yet; provision one first");
    assertAgentBackendMatches(agent, t3.kind);
    if (agent.status !== "active") {
      throw new OnboardingError(409, `agent is not active (${agent.status})`);
    }
    if (isLive) {
      if (!input.approvalNonce) {
        throw new OnboardingError(403, "approval nonce is required for a live check", {
          reason: "approval_gate_required"
        });
      }
      if (config.agentCheckReserveBaseUnits < LIVE_MIN_AGENT_CHECK_RESERVE_BASE_UNITS) {
        throw new OnboardingError(
          503,
          `live check reserve must be at least ${LIVE_MIN_AGENT_CHECK_RESERVE_BASE_UNITS} base units`
        );
      }
      if (Number(agent.funded_base_units ?? 0) < config.agentCheckReserveBaseUnits) {
        throw new OnboardingError(409, "agent is not funded for a live check; operator funding approval is needed");
      }
    }

    if (isLive) {
      // Validate the approval gate before reserving check budgets and before
      // decrypting the agent key. The live client still consumes the gate
      // atomically at the T3 call boundary.
      try {
        validateApprovalGate(db, {
          nonce: input.approvalNonce,
          operation: "invoke_check",
          targetDid: agent.agent_did,
          contract: config.vaultContract,
          params: invokeCheckGateParams({
            agentDid: agent.agent_did,
            contractId: config.vaultContract,
            versionReq: config.vaultVersion,
            rules: { ...VAULT_CHECK_RULES },
            piiDid: config.tenantDid
          }),
          now: now()
        });
      } catch (error) {
        throw new OnboardingError(403, "live check approval gate rejected", {
          reason: error instanceof Error ? error.message : "approval_gate_rejected"
        });
      }
    }

    const at = now();
    const day = utcDay(at);
    const reservationIds = reserveBudgets(db, {
      day,
      now: at,
      requests: [
        {
          scope: "agent",
          scopeId: agent.agent_did,
          category: "agent_check_count",
          amount: 1,
          limit: config.maxAgentChecksPerAgentPerDay
        },
        {
          scope: "agent",
          scopeId: agent.agent_did,
          category: "agent_check_reserved",
          amount: config.agentCheckReserveBaseUnits,
          limit: config.perAgentDailyCreditBudgetBaseUnits
        },
        {
          scope: "global",
          scopeId: "*",
          category: "agent_check_reserved",
          amount: config.agentCheckReserveBaseUnits,
          limit: config.globalDailyAgentCreditBudgetBaseUnits
        }
      ]
    });

    let apiKey: string;
    try {
      apiKey = decryptSecret(agent.api_key_ciphertext, encryptionKey);
    } catch {
      for (const id of reservationIds) releaseBudget(db, id);
      throw new OnboardingError(503, "stored agent credential could not be decrypted");
    }

    const operationId = randomUUID();
    const startedAt = new Date(at).toISOString();

    let outcome: Awaited<ReturnType<T3Client["invokeCheck"]>>;
    try {
      outcome = await t3.invokeCheck({
        apiKey,
        agentDid: agent.agent_did,
        rules: { ...VAULT_CHECK_RULES },
        approvalNonce: input.approvalNonce
      });
    } catch (error) {
      const details = safeT3ErrorDetails(error);
      // Release reservations only for a deterministic gate rejection. An
      // ambiguous T3 invocation outcome keeps the reservation consumed.
      if (isLive && (details.reason === "approval_gate_rejected" || details.reason === "approval_gate_required")) {
        for (const id of reservationIds) releaseBudget(db, id);
      }
      const finishedAt = new Date(now()).toISOString();
      tx(db, () => {
        runSql(
          db,
          "INSERT INTO agent_operations (id, user_id, agent_did, operation, status, outcome, error_status, error_reason, t3_activity_seq_no, t3_activity_hash, actor_verified, credit_source, credit_delta, started_at, finished_at) VALUES (?,?,?,?,?,?,?,?,NULL,NULL,0,?,NULL,?,?)",
          operationId,
          input.userIdHash,
          agent.agent_did,
          "t3_agent_check",
          "failed",
          "error",
          details.status,
          details.reason,
          "unknown",
          startedAt,
          finishedAt
        );
        appendMetricsEventV2(db, {
          environment: config.environment,
          eventKind: environmentKind(config.environment),
          actorType: "user_agent",
          operation: "t3_agent_check",
          userIdHash: input.userIdHash,
          visitorDid: agent.agent_did,
          agentOperationId: operationId,
          creditSource: "unknown",
          creditDelta: null,
          paymentId: null,
          metadata: {
            outcome: "failed",
            errorStatus: details.status,
            errorReason: details.reason,
            backend: t3.kind
          }
        });
      });
      throw new OnboardingError(502, "T3 agent check failed", {
        operationId,
        reason: details.reason,
        httpStatus: details.status
      });
    }

    const activity = outcome.activity;
    const actorVerified = Boolean(
      activity && activity.actor === agent.agent_did && activity.outcome === "success"
    );
    const finishedAt = new Date(now()).toISOString();
    const creditValues = creditFields(outcome.credit);

    if (activity && (!actorVerified || (config.tenantDid && t3.kind === "live" && activity.onBehalfOf !== config.tenantDid))) {
      tx(db, () => {
        runSql(
          db,
          "INSERT INTO agent_operations (id, user_id, agent_did, operation, status, outcome, error_status, error_reason, t3_activity_seq_no, t3_activity_hash, actor_verified, credit_source, credit_delta, started_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?,?,?)",
          operationId,
          input.userIdHash,
          agent.agent_did,
          "t3_agent_check",
          "failed",
          activity.outcome,
          null,
          activity.actor === agent.agent_did ? "activity_not_success" : "caller_mismatch",
          activity.seqNo,
          activity.hash,
          creditValues.creditSource,
          creditValues.creditDelta,
          startedAt,
          finishedAt
        );
        appendMetricsEventV2(db, {
          environment: config.environment,
          eventKind: environmentKind(config.environment),
          actorType: "user_agent",
          operation: "t3_agent_check",
          userIdHash: input.userIdHash,
          visitorDid: agent.agent_did,
          agentOperationId: operationId,
          creditSource: creditValues.creditSource,
          creditDelta: creditValues.creditDelta,
          paymentId: null,
          metadata: {
            outcome: "failed",
            errorReason: "caller_mismatch",
            actorVerified: false,
            backend: t3.kind
          }
        });
      });
      throw new OnboardingError(502, "T3 agent check failed", {
        operationId,
        reason: "caller_mismatch"
      });
    }

    const result = outcome.result ?? {};
    tx(db, () => {
      runSql(
        db,
        "INSERT INTO agent_operations (id, user_id, agent_did, operation, status, outcome, error_status, error_reason, t3_activity_seq_no, t3_activity_hash, actor_verified, credit_source, credit_delta, started_at, finished_at, t3_operation_id) VALUES (?,?,?,?,?,?,NULL,NULL,?,?,?,?,?,?,?,?)",
        operationId,
        input.userIdHash,
        agent.agent_did,
        "t3_agent_check",
        "success",
        "success",
        activity?.seqNo ?? null,
        activity?.hash ?? null,
        actorVerified ? 1 : 0,
        creditValues.creditSource,
        creditValues.creditDelta,
        startedAt,
        finishedAt,
        outcome.operationId ?? null
      );
      appendMetricsEventV2(db, {
        environment: config.environment,
        eventKind: environmentKind(config.environment),
        actorType: "user_agent",
        operation: "t3_agent_check",
        userIdHash: input.userIdHash,
        visitorDid: agent.agent_did,
        agentOperationId: operationId,
        creditSource: creditValues.creditSource,
        creditDelta: creditValues.creditDelta,
        paymentId: null,
        metadata: {
          outcome: "success",
          actorVerified,
          t3ActivitySeqNo: activity?.seqNo ?? null,
          t3ActivityHash: activity?.hash ?? null,
          backend: t3.kind,
          creditConfidence: outcome.credit.confidence,
          ...(outcome.credit.note ? { creditNote: outcome.credit.note } : {})
        }
      });
    });

    return {
      ok: true,
      operationId,
      agentDid: agent.agent_did,
      result,
      credit: {
        source: creditValues.creditSource,
        delta: creditValues.creditDelta,
        confidence: outcome.credit.confidence
      },
      activity: {
        seqNo: activity?.seqNo ?? null,
        hash: activity?.hash ?? null,
        actorVerified
      },
      purpose: VAULT_CHECK_PURPOSE,
      note: isLive
        ? "Fixed-rule vault check result from the live T3 agent. The T3 activity log was not read automatically; a separate approval-gated activity read is required. Credit usage is unknown unless an authoritative T3 usage source is available."
        : "Fixed-rule vault check result from the T3 agent. Credit usage is unknown unless an authoritative T3 usage source is available."
    };
  });
}

export function listAgentOperations(
  db: DatabaseSync,
  userIdHash: string
): Array<Omit<AgentOperationRow, "user_id">> {
  return (
    db
      .prepare(
        "SELECT id, user_id, agent_did, operation, status, outcome, error_status, error_reason, t3_activity_seq_no, t3_activity_hash, actor_verified, credit_source, credit_delta, started_at, finished_at FROM agent_operations WHERE user_id = ? ORDER BY started_at DESC LIMIT 50"
      )
      .all(userIdHash) as unknown as AgentOperationRow[]
  ).map(({ user_id: _ignored, ...rest }) => rest);
}
