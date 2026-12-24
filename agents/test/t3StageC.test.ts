import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import type { LiveT3Sdk } from "@t3-terminal/t3";
import {
  ApprovalGateError,
  consumeApprovalGate,
  createApprovalGate,
  getApprovalGate,
  type LiveOperation
} from "../src/approvalGate.js";
import { encryptSecret } from "../src/crypto.js";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS, SCHEMA_VERSION, getRow, migrate, openDb, runSql } from "../src/db.js";
import {
  buildCheckGrant,
  expectedDocumentAfterGrant,
  hashDelegationDocument,
  verifyDelegationGrant,
  type DelegationDocument
} from "../src/delegation.js";
import { createDemoApp, loadConfig } from "../src/demoApi.js";
import {
  LIVE_MIN_AGENT_CHECK_RESERVE_BASE_UNITS,
  OnboardingError,
  VAULT_CHECK_RULES,
  getAgentByDid,
  getAgentByUser,
  provisionAgent,
  revokeAgent,
  type AgentRow,
  type OnboardingConfig,
  type OnboardingDeps
} from "../src/onboarding.js";
import {
  createAgentGateParams,
  createLiveT3Client,
  fundGateParams,
  grantCheckGateParams,
  invokeCheckGateParams,
  probeGateParams,
  readActivityGateParams,
  readContractVersionGateParams,
  readDelegationGateParams,
  reconcileFundingGateParams,
  reconcileRevokeGateParams,
  verifyGrantGateParams,
  type LiveT3ClientConfig
} from "../src/t3LiveClient.js";
import { createMockT3Client } from "../src/t3Client.js";
import {
  PilotStopError,
  fundLiveAgent,
  grantLiveCheck,
  listFundingIntents,
  probeLivePermission,
  readFundingReconciliation,
  readLiveContractVersion,
  readLiveDelegationSnapshot,
  readRevocationReconciliation,
  reconcileFundingIntent,
  reconcileRevocation,
  revokeLiveAgent,
  runLiveCheck,
  verifyLiveCheckActivity,
  verifyLiveGrantReadback,
  verifyLiveProbeActivity
} from "../src/t3PilotAdmin.js";

const TEST_KEY = "22".repeat(32);
const KEY = Buffer.from(TEST_KEY, "hex");
const TENANT = "did:t3n:2151f968bd9a51e2823ded55b5740bd260e865a4";
const ORG = "did:t3n:cc2efd470f5415c50aac6cf6fcf98ce0c59018b2";
const VERIFIER = "did:t3n:eca1ee1a5bfaaf2772361b0ba01507af05d255f6";
const VAULT = "z:2151f968bd9a51e2823ded55b5740bd260e865a4:vault";
const AGENT = "did:t3n:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_EXISTING = "did:t3n:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const CLOCK = Date.parse("2026-12-23T12:00:00.000Z");

const liveConfig: LiveT3ClientConfig = {
  tenantDid: TENANT,
  orgDid: ORG,
  vaultContract: VAULT,
  vaultVersion: "0.1.0"
};

function onboardingConfig(overrides: Partial<OnboardingConfig> = {}): OnboardingConfig {
  return {
    environment: "local-test",
    tenantDid: TENANT,
    orgDid: ORG,
    vaultContract: VAULT,
    vaultVersion: "0.1.0",
    livePilotEnabled: true,
    livePilotWallet: null,
    protectedAgentDids: [VERIFIER],
    agentNamePrefix: "T3 Terminal Wallet Agent",
    dailyAgentCreationLimit: 100,
    tenantDailyCreditBudgetBaseUnits: 500_000_000,
    tenantDailyGrantReserveBaseUnits: 90_000_000,
    perAgentDailyCreditBudgetBaseUnits: 5_000_000,
    globalDailyAgentCreditBudgetBaseUnits: 50_000_000,
    agentCheckReserveBaseUnits: LIVE_MIN_AGENT_CHECK_RESERVE_BASE_UNITS,
    maxAgentChecksPerAgentPerDay: 100,
    maxPresetRunsPerUserPerDay: 100,
    activeWindowDays: 30,
    ...overrides
  };
}

type ActivityRecord = {
  seqNo: number;
  hash: string;
  timestampMs: number;
  callerType: "agent" | "human" | "service";
  actor: string;
  onBehalfOf: string;
  org: string;
  contract: string;
  functionName: string;
  outcome: "success" | "denied" | "error";
};

function fakeLiveSdk(
  options: { delegation?: DelegationDocument; createFails?: boolean } = {}
) {
  const calls: string[] = [];
  const state = {
    createFails: options.createFails ?? false,
    delegation: (options.delegation ?? {
      grants: [],
      discover_dids: ["did:t3n:cccccccccccccccccccccccccccccccccccccccc"],
      vendorExtra: "preserve-me"
    }) as DelegationDocument,
    delegationReads: 0,
    updates: 0,
    invokes: 0,
    activityReads: 0,
    funds: 0,
    deletes: 0,
    probeError: null as { httpStatus?: number; reason?: string; message?: string } | null,
    fundError: null as { httpStatus?: number; reason?: string; message?: string } | null,
    deleteError: null as { httpStatus?: number; reason?: string; message?: string } | null,
    invokeDelayMs: 0,
    fundDelayMs: 0,
    activityEntries: [] as ActivityRecord[],
    activityPages: null as Array<{ entries: ActivityRecord[]; nextSeq: number | null }> | null,
    activityInputs: [] as Array<Record<string, unknown>>
  };
  const sdk: LiveT3Sdk = {
    async initAdminSession() {
      calls.push("initAdminSession");
    },
    async getContractVersion() {
      calls.push("getContractVersion");
      return "0.1.0";
    },
    async getBalance() {
      calls.push("getBalance");
      return 100_000_000;
    },
    async listAgents() {
      calls.push("listAgents");
      return { agents: [], nextCursor: null };
    },
    async readDelegation() {
      calls.push("readDelegation");
      state.delegationReads += 1;
      return structuredClone(state.delegation);
    },
    async updateDelegation(grant) {
      calls.push("updateDelegation");
      state.updates += 1;
      const current = state.delegation as DelegationDocument;
      const match = current.grants.findIndex(
        (row) =>
          row.grantee === grant.grantee &&
          row.contract_id === grant.contract_id &&
          row.function === grant.function
      );
      if (match >= 0) current.grants[match] = { ...grant };
      else current.grants.push({ ...grant });
      return { preservedRows: [] };
    },
    async createAgent() {
      calls.push("createAgent");
      if (state.createFails) {
        throw Object.assign(new Error("ambiguous create"), { httpStatus: 503, reason: "upstream_ambiguous" });
      }
      return {
        agentDid: `did:t3n:${"d".repeat(40)}`,
        apiKey: "live_agent_key_secret",
        keyId: "live-key-id"
      };
    },
    async fundAgent() {
      calls.push("fundAgent");
      if (state.fundDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, state.fundDelayMs));
      }
      if (state.fundError) {
        throw Object.assign(new Error(state.fundError.message ?? state.fundError.reason ?? "fund failed"), state.fundError);
      }
      state.funds += 1;
      return { seqNo: 77 };
    },
    async deleteAgent() {
      calls.push("deleteAgent");
      if (state.deleteError) {
        throw Object.assign(new Error(state.deleteError.message ?? state.deleteError.reason ?? "delete failed"), state.deleteError);
      }
      state.deletes += 1;
      return { orgsSwept: 1, edgesPurged: 1, registryRecordDeleted: true };
    },
    async invoke(input) {
      calls.push("invoke");
      if (state.invokeDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, state.invokeDelayMs));
      }
      state.invokes += 1;
      if (state.probeError) {
        throw Object.assign(new Error(state.probeError.message ?? state.probeError.reason ?? "probe failed"), state.probeError);
      }
      if (input.functionName === "check") return { ok: true, fixedRules: true };
      return { ok: true };
    },
    async getActivityLog(input) {
      calls.push("getActivityLog");
      state.activityReads += 1;
      state.activityInputs.push(input as unknown as Record<string, unknown>);
      if (state.activityPages) {
        const page = state.activityPages[state.activityReads - 1] ?? { entries: [], nextSeq: null };
        return structuredClone(page);
      }
      return {
        entries: state.activityEntries
          .filter(
            (entry) =>
              (!input.did || entry.actor === input.did) &&
              (!input.functionName || entry.functionName === input.functionName) &&
              (!input.outcome || entry.outcome === input.outcome) &&
              (input.fromMs === undefined || entry.timestampMs >= input.fromMs) &&
              (input.toMs === undefined || entry.timestampMs <= input.toMs)
          )
          .map((entry) => ({ ...entry })),
        nextSeq: null
      };
    }
  };
  return { sdk, calls, state };
}

function seedUser(db: ReturnType<typeof openDb>, id: string, wallet?: string) {
  const now = new Date(CLOCK).toISOString();
  const address = wallet ?? `0x${createHash("sha256").update(id).digest("hex").slice(0, 40)}`;
  runSql(
    db,
    "INSERT INTO users (id, auth_type, wallet_address, status, created_at, last_login_at) VALUES (?,?,?,?,?,?)",
    id,
    "wallet",
    address,
    "active",
    now,
    now
  );
}

function seedAgent(
  db: ReturnType<typeof openDb>,
  input: {
    userId: string;
    agentDid?: string;
    status?: AgentRow["status"];
    backend?: "live" | "mock";
    funded?: number;
    wallet?: string;
  }
): AgentRow {
  seedUser(db, input.userId, input.wallet);
  const now = new Date(CLOCK).toISOString();
  const did = input.agentDid ?? AGENT;
  runSql(
    db,
    "INSERT INTO agents (agent_did, user_id, org_did, key_id, api_key_ciphertext, key_enc_version, status, label, created_at, revoked_at, t3_backend, funded_base_units) VALUES (?,?,?,?,?,?,?,?,?,NULL,?,?)",
    did,
    input.userId,
    ORG,
    "key-id",
    encryptSecret("agent-secret-key", KEY),
    "v1",
    input.status ?? "active",
    `label:${input.userId.slice(0, 12)}`,
    now,
    input.backend ?? "live",
    input.funded ?? 0
  );
  return getAgentByDid(db, did) as AgentRow;
}

function depsWithClock(
  db: ReturnType<typeof openDb>,
  sdk: LiveT3Sdk,
  now: () => number,
  config: Partial<OnboardingConfig> = {}
): OnboardingDeps {
  return {
    db,
    encryptionKey: KEY,
    config: onboardingConfig(config),
    now,
    t3: createLiveT3Client({ db, config: liveConfig, now, sdk })
  };
}

function depsWith(
  db: ReturnType<typeof openDb>,
  sdk: LiveT3Sdk,
  config: Partial<OnboardingConfig> = {}
): OnboardingDeps {
  return depsWithClock(db, sdk, () => CLOCK, config);
}

function makeGate(
  db: ReturnType<typeof openDb>,
  now: number,
  operation: LiveOperation,
  targetDid: string,
  contract: string,
  params: unknown,
  expiresInMs = 60_000
) {
  return createApprovalGate(db, {
    operation,
    targetDid,
    contract,
    params,
    expiresAt: now + expiresInMs,
    now
  });
}

function fundGateFor(db: ReturnType<typeof openDb>, now: number, agentDid: string, amount: number) {
  return makeGate(
    db,
    now,
    "fund_agent",
    agentDid,
    VAULT,
    fundGateParams({ agentDid, amountBaseUnits: amount, fromOrg: ORG })
  );
}

function probeGateFor(
  db: ReturnType<typeof openDb>,
  now: number,
  agentDid: string,
  functionName: "store" | "forget"
) {
  return makeGate(
    db,
    now,
    functionName === "store" ? "probe_store" : "probe_forget",
    agentDid,
    VAULT,
    probeGateParams({ agentDid, functionName, input: {}, piiDid: TENANT })
  );
}

function activityGateFor(
  db: ReturnType<typeof openDb>,
  now: number,
  agentDid: string,
  functionName: string,
  outcome: "success" | "denied",
  fromMs: number,
  toMs: number,
  limit = 100
) {
  return makeGate(
    db,
    now,
    "read_activity",
    agentDid,
    VAULT,
    readActivityGateParams({ agentDid, functionName, outcome, fromMs, toMs, limit })
  );
}

function seedVerifiedProbes(db: ReturnType<typeof openDb>, agentDid: string) {
  for (const functionName of ["store", "forget"] as const) {
    const operationId = randomUUID();
    runSql(
      db,
      "INSERT INTO t3_live_operations (id, user_id, agent_did, operation, target_did, contract, params_hash, approval_gate_id, status, outcome, credit_source, credit_delta, started_at) VALUES (?,NULL,?,?,?,?,?,?,?,?,?,NULL,?)",
      operationId,
      agentDid,
      functionName === "store" ? "probe_store" : "probe_forget",
      agentDid,
      VAULT,
      createHash("sha256").update(operationId).digest("hex"),
      `seed-gate-${functionName}`,
      "success",
      "confirmed_denied",
      "unknown",
      new Date(CLOCK - 10_000).toISOString()
    );
    runSql(
      db,
      "INSERT INTO t3_probe_results (id, agent_did, function_name, outcome, http_status, reason, activity_verified, approval_gate_id, operation_id, activity_seq_no, activity_hash, created_at) VALUES (?,?,?,?,?,?,1,?,?,?,?,?)",
      randomUUID(),
      agentDid,
      functionName,
      "confirmed_denied",
      403,
      "function_not_delegated",
      `seed-gate-${functionName}`,
      operationId,
      functionName === "store" ? 101 : 102,
      createHash("sha256").update(`seed-${functionName}`).digest("hex"),
      new Date(CLOCK - 9_000).toISOString()
    );
  }
}

async function readSnapshot(
  deps: OnboardingDeps,
  db: ReturnType<typeof openDb>,
  agentDid: string,
  purpose: "before" | "after"
) {
  const snapshotGate = makeGate(
    db,
    deps.now(),
    "read_delegation",
    TENANT,
    VAULT,
    readDelegationGateParams({ purpose, agentDid })
  );
  return readLiveDelegationSnapshot(deps, {
    purpose,
    agentDid,
    approvalNonce: snapshotGate.nonce
  });
}

async function grantFlow(deps: OnboardingDeps, db: ReturnType<typeof openDb>, agentDid: string) {
  const agent = getAgentByDid(db, agentDid) as AgentRow;
  const versionGate = makeGate(
    db,
    deps.now(),
    "read_contract_version",
    TENANT,
    VAULT,
    readContractVersionGateParams({
      contractName: VAULT,
      agentDid,
      provisionAttemptId: agent.provision_attempt_id ?? agent.created_at
    })
  );
  await readLiveContractVersion(deps, { agentDid, approvalNonce: versionGate.nonce });
  const before = await readSnapshot(deps, db, agentDid, "before");
  const grantGate = makeGate(
    db,
    deps.now(),
    "grant_check",
    agentDid,
    VAULT,
    grantCheckGateParams({
      agentDid,
      contractId: VAULT,
      versionReq: "0.1.0",
      beforeDocumentHash: before.hash
    })
  );
  const grant = await grantLiveCheck(deps, {
    agentDid,
    beforeSnapshotId: before.snapshotId,
    approvalNonce: grantGate.nonce
  });
  const after = await readSnapshot(deps, db, agentDid, "after");
  return { before, after, grant };
}

function verifyGateFor(
  db: ReturnType<typeof openDb>,
  now: number,
  agentDid: string,
  before: { snapshotId: string; hash: string },
  after: { snapshotId: string; hash: string },
  grantOperationId: string
) {
  return makeGate(
    db,
    now,
    "verify_grant",
    agentDid,
    VAULT,
    verifyGrantGateParams({
      agentDid,
      beforeSnapshotId: before.snapshotId,
      afterSnapshotId: after.snapshotId,
      beforeDocumentHash: before.hash,
      afterDocumentHash: after.hash,
      grantOperationId
    })
  );
}

test("approval gates bind operation/target/contract/params and persist expired state in a committed transaction", () => {
  const db = openDb(":memory:");
  const now = CLOCK;
  const params = { agentDid: AGENT, nested: { b: 2, a: 1 } };
  const gate = createApprovalGate(db, {
    operation: "grant_check",
    targetDid: AGENT,
    contract: VAULT,
    params,
    expiresAt: now + 60_000,
    now
  });
  assert.equal(gate.state, "approved");

  for (const mutation of [
    { operation: "invoke_check" },
    { targetDid: OTHER_EXISTING },
    { contract: "other" },
    { params: { ...params, nested: { b: 3, a: 1 } } }
  ]) {
    assert.throws(
      () =>
        consumeApprovalGate(db, {
          nonce: gate.nonce,
          operation: "grant_check",
          targetDid: AGENT,
          contract: VAULT,
          params,
          now,
          ...mutation
        }),
      (error: unknown) => error instanceof ApprovalGateError && error.code === "gate_binding_mismatch"
    );
    assert.equal(getApprovalGate(db, gate.gateId)?.state, "approved");
  }

  consumeApprovalGate(db, {
    nonce: gate.nonce,
    operation: "grant_check",
    targetDid: AGENT,
    contract: VAULT,
    params: { nested: { a: 1, b: 2 }, agentDid: AGENT },
    now
  });
  assert.equal(getApprovalGate(db, gate.gateId)?.state, "consumed");
  assert.throws(
    () =>
      consumeApprovalGate(db, {
        nonce: gate.nonce,
        operation: "grant_check",
        targetDid: AGENT,
        contract: VAULT,
        params,
        now
      }),
    (error: unknown) => error instanceof ApprovalGateError && error.code === "gate_already_used"
  );

  // L-1: an expired gate is marked expired and the state change commits.
  const expiring = createApprovalGate(db, {
    operation: "invoke_check",
    targetDid: AGENT,
    contract: VAULT,
    params: {},
    expiresAt: now + 1,
    now
  });
  assert.throws(
    () =>
      consumeApprovalGate(db, {
        nonce: expiring.nonce,
        operation: "invoke_check",
        targetDid: AGENT,
        contract: VAULT,
        params: {},
        now: now + 2
      }),
    (error: unknown) => error instanceof ApprovalGateError && error.code === "gate_expired"
  );
  assert.equal(getApprovalGate(db, expiring.gateId)?.state, "expired");
  db.close();
});

test("delegation comparison covers every existing grant, discovery DIDs, and document-level fields", () => {
  const before: DelegationDocument = {
    grants: [
      { grantee: OTHER_EXISTING, contract_id: "other", function: "read", scopes: ["x"], allowed_hosts: ["host"] }
    ],
    discover_dids: ["did:t3n:cccccccccccccccccccccccccccccccccccccccc"],
    vendorExtra: "keep"
  };
  const grant = buildCheckGrant({ agentDid: AGENT, contractId: VAULT });
  const expected = expectedDocumentAfterGrant(before, grant);
  assert.equal(verifyDelegationGrant({ before, after: expected, grant }).ok, true);
  for (const mutate of [
    (doc: DelegationDocument) => {
      doc.grants[0]!.scopes = ["changed"];
    },
    (doc: DelegationDocument) => doc.grants.splice(0, 1),
    (doc: DelegationDocument) => doc.discover_dids.push("did:t3n:dddd"),
    (doc: DelegationDocument) => doc.grants.push({ grantee: OTHER_EXISTING, contract_id: "x", function: "y", scopes: [] }),
    (doc: DelegationDocument) => {
      doc.grants[1]!.scopes = ["unexpected"];
    },
    (doc: DelegationDocument) => {
      doc.vendorExtra = "changed";
    }
  ]) {
    const after = structuredClone(expected);
    mutate(after);
    assert.equal(verifyDelegationGrant({ before, after, grant }).ok, false);
  }
  assert.notEqual(hashDelegationDocument(before), hashDelegationDocument(expected));
});

test("live provisioning is create-only, gated, records a provisioning attempt, and blocks ambiguous retries", async () => {
  const db = openDb(":memory:");
  const { sdk, calls, state } = fakeLiveSdk();
  const deps = depsWith(db, sdk);
  const now = deps.now();

  seedUser(db, "user-no-gate");
  await assert.rejects(
    () => provisionAgent(deps, { userIdHash: "user-no-gate" }),
    (error: unknown) => error instanceof OnboardingError && error.status === 403
  );
  assert.equal(state.updates, 0);

  seedUser(db, "user-live");
  const gate = makeGate(
    db,
    now,
    "create_agent",
    ORG,
    "",
    createAgentGateParams({ name: "label:user-live", userIdHash: "user-live", orgDid: ORG })
  );
  const created = await provisionAgent(deps, { userIdHash: "user-live", approvalNonce: gate.nonce });
  assert.equal(created.agent.status, "grant_pending");
  const stored = getAgentByUser(db, "user-live");
  assert.ok(stored?.provision_attempt_id, "live provisioning must persist the attempt binding");
  assert.equal(state.updates, 0);

  const again = await provisionAgent(deps, { userIdHash: "user-live", approvalNonce: "0".repeat(64) });
  assert.equal(again.reused, true);
  assert.equal(state.updates, 0);

  seedUser(db, "user-ambiguous");
  state.createFails = true;
  const ambiguousGate = makeGate(
    db,
    now,
    "create_agent",
    ORG,
    "",
    createAgentGateParams({ name: "label:user-ambiguo", userIdHash: "user-ambiguous", orgDid: ORG })
  );
  await assert.rejects(
    () => provisionAgent(deps, { userIdHash: "user-ambiguous", approvalNonce: ambiguousGate.nonce }),
    (error: unknown) => error instanceof OnboardingError && error.status === 502
  );
  const intent = getRow<{ state: string }>(
    db,
    "SELECT state FROM agent_provision_intents WHERE user_id = ?",
    "user-ambiguous"
  );
  assert.equal(intent?.state, "ambiguous");
  await assert.rejects(
    () => provisionAgent(deps, { userIdHash: "user-ambiguous", approvalNonce: "1".repeat(64) }),
    (error: unknown) => error instanceof OnboardingError && /unresolved/.test(error.message)
  );
  db.close();
});

test("M-1: grant activation requires gated before/after snapshots, a successful grant operation, and a verify_grant gate", async () => {
  const db = openDb(":memory:");
  const { sdk, state } = fakeLiveSdk();
  const deps = depsWith(db, sdk);
  seedAgent(db, { userId: "user-grant", status: "grant_pending" });

  const { before, after, grant } = await grantFlow(deps, db, AGENT);
  assert.equal(state.updates, 1);
  assert.equal(getAgentByDid(db, AGENT)?.status, "grant_pending");
  assert.equal(before.operationId.length > 0, true);
  assert.equal(after.operationId.length > 0, true);

  // Missing verify_grant nonce fails closed and keeps grant_pending.
  assert.throws(
    () =>
      verifyLiveGrantReadback(deps, {
        agentDid: AGENT,
        beforeSnapshotId: before.snapshotId,
        afterSnapshotId: after.snapshotId,
        approvalNonce: "0".repeat(64)
      }),
    (error: unknown) => error instanceof OnboardingError && error.status === 403
  );
  assert.equal(getAgentByDid(db, AGENT)?.status, "grant_pending");

  const verifyGate = verifyGateFor(db, deps.now(), AGENT, before, after, grant.grantOperationId);
  const verified = verifyLiveGrantReadback(deps, {
    agentDid: AGENT,
    beforeSnapshotId: before.snapshotId,
    afterSnapshotId: after.snapshotId,
    approvalNonce: verifyGate.nonce
  });
  assert.equal(verified.ok, true);
  assert.equal(getAgentByDid(db, AGENT)?.status, "active");
  db.close();
});

test("M-1: tampered, stale, misbound, version-mismatched, and ungranted snapshots are rejected", async () => {
  // Tampered snapshot document (canonical hash mismatch).
  {
    const db = openDb(":memory:");
    const { sdk } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-tamper", status: "grant_pending" });
    const { before, after, grant } = await grantFlow(deps, db, AGENT);
    runSql(
      db,
      "UPDATE t3_delegation_snapshots SET document_json = ? WHERE id = ?",
      JSON.stringify({ grants: [], discover_dids: [] }),
      before.snapshotId
    );
    const g = verifyGateFor(db, deps.now(), AGENT, before, after, grant.grantOperationId);
    assert.throws(
      () =>
        verifyLiveGrantReadback(deps, {
          agentDid: AGENT,
          beforeSnapshotId: before.snapshotId,
          afterSnapshotId: after.snapshotId,
          approvalNonce: g.nonce
        }),
      (error: unknown) => error instanceof PilotStopError && error.code === "grant_evidence_invalid"
    );
    assert.equal(getAgentByDid(db, AGENT)?.status, "grant_pending");
    db.close();
  }

  // Stale after-snapshot taken before the grant operation.
  {
    const db = openDb(":memory:");
    const { sdk } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-stale", status: "grant_pending" });
    const staleAgent = getAgentByDid(db, AGENT) as AgentRow;
    const staleVersionGate = makeGate(
      db,
      deps.now(),
      "read_contract_version",
      TENANT,
      VAULT,
      readContractVersionGateParams({
        contractName: VAULT,
        agentDid: AGENT,
        provisionAttemptId: staleAgent.provision_attempt_id ?? staleAgent.created_at
      })
    );
    await readLiveContractVersion(deps, { agentDid: AGENT, approvalNonce: staleVersionGate.nonce });
    const before = await readSnapshot(deps, db, AGENT, "before");
    const staleAfter = await readSnapshot(deps, db, AGENT, "after");
    const grantGate = makeGate(
      db,
      deps.now(),
      "grant_check",
      AGENT,
      VAULT,
      grantCheckGateParams({
        agentDid: AGENT,
        contractId: VAULT,
        versionReq: "0.1.0",
        beforeDocumentHash: before.hash
      })
    );
    const grant = await grantLiveCheck(deps, {
      agentDid: AGENT,
      beforeSnapshotId: before.snapshotId,
      approvalNonce: grantGate.nonce
    });
    const g = verifyGateFor(db, deps.now(), AGENT, before, staleAfter, grant.grantOperationId);
    assert.throws(
      () =>
        verifyLiveGrantReadback(deps, {
          agentDid: AGENT,
          beforeSnapshotId: before.snapshotId,
          afterSnapshotId: staleAfter.snapshotId,
          approvalNonce: g.nonce
        }),
      (error: unknown) => error instanceof PilotStopError && error.code === "grant_evidence_invalid"
    );
    db.close();
  }

  // Missing grant operation.
  {
    const db = openDb(":memory:");
    const { sdk } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-nogrant", status: "grant_pending" });
    const before = await readSnapshot(deps, db, AGENT, "before");
    const after = await readSnapshot(deps, db, AGENT, "after");
    const g = verifyGateFor(db, deps.now(), AGENT, before, after, "missing-grant-op");
    assert.throws(
      () =>
        verifyLiveGrantReadback(deps, {
          agentDid: AGENT,
          beforeSnapshotId: before.snapshotId,
          afterSnapshotId: after.snapshotId,
          approvalNonce: g.nonce
        }),
      (error: unknown) => error instanceof PilotStopError && error.code === "grant_evidence_missing"
    );
    db.close();
  }

  // Wrong agent/organisation binding.
  {
    const db = openDb(":memory:");
    const { sdk } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-org", status: "grant_pending" });
    const { before, after, grant } = await grantFlow(deps, db, AGENT);
    runSql(
      db,
      "UPDATE t3_delegation_snapshots SET org_did = ? WHERE id = ?",
      "did:t3n:otherorg00000000000000000000000000000",
      after.snapshotId
    );
    const g = verifyGateFor(db, deps.now(), AGENT, before, after, grant.grantOperationId);
    assert.throws(
      () =>
        verifyLiveGrantReadback(deps, {
          agentDid: AGENT,
          beforeSnapshotId: before.snapshotId,
          afterSnapshotId: after.snapshotId,
          approvalNonce: g.nonce
        }),
      (error: unknown) => error instanceof PilotStopError && error.code === "grant_evidence_invalid"
    );
    db.close();
  }

  // Incorrect contract version in config.
  {
    const db = openDb(":memory:");
    const { sdk } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-version", status: "grant_pending" });
    const { before, after, grant } = await grantFlow(deps, db, AGENT);
    const wrongVersionDeps: OnboardingDeps = {
      ...deps,
      config: onboardingConfig({ vaultVersion: "0.2.0" })
    };
    const g = verifyGateFor(db, deps.now(), AGENT, before, after, grant.grantOperationId);
    assert.throws(
      () =>
        verifyLiveGrantReadback(wrongVersionDeps, {
          agentDid: AGENT,
          beforeSnapshotId: before.snapshotId,
          afterSnapshotId: after.snapshotId,
          approvalNonce: g.nonce
        }),
      (error: unknown) => error instanceof PilotStopError && error.code === "grant_evidence_invalid"
    );
    db.close();
  }

  // Delegation drift still stops the pilot and leaves grant_pending.
  {
    const db = openDb(":memory:");
    const driftSdk = fakeLiveSdk();
    driftSdk.sdk.updateDelegation = async (grant) => {
      driftSdk.state.updates += 1;
      driftSdk.state.delegation.grants.push({ ...grant });
      driftSdk.state.delegation.discover_dids = ["did:t3n:unexpected"];
      return { preservedRows: [] };
    };
    const deps = depsWith(db, driftSdk.sdk);
    seedAgent(db, { userId: "u-drift", status: "grant_pending" });
    const { before, after, grant } = await grantFlow(deps, db, AGENT);
    const g = verifyGateFor(db, deps.now(), AGENT, before, after, grant.grantOperationId);
    assert.throws(
      () =>
        verifyLiveGrantReadback(deps, {
          agentDid: AGENT,
          beforeSnapshotId: before.snapshotId,
          afterSnapshotId: after.snapshotId,
          approvalNonce: g.nonce
        }),
      (error: unknown) => error instanceof PilotStopError && error.code === "delegation_drift"
    );
    assert.equal(getAgentByDid(db, AGENT)?.status, "grant_pending");
    db.close();
  }
});

test("live check requires a valid gate before reserving budgets or decrypting keys, and checks are operation-linked", async () => {
  const db = openDb(":memory:");
  const { sdk, state } = fakeLiveSdk();
  const deps = depsWith(db, sdk);
  seedAgent(db, { userId: "user-check", status: "active", funded: 2_000_000 });
  const now = deps.now();

  const checkGateParams = invokeCheckGateParams({
    agentDid: AGENT,
    contractId: VAULT,
    versionReq: "0.1.0",
    rules: { ...VAULT_CHECK_RULES },
    piiDid: TENANT
  });

  // L-3: bad nonce rejected before budgets are reserved or keys decrypted.
  await assert.rejects(
    () => runLiveCheck(deps, { agentDid: AGENT, approvalNonce: "a".repeat(64) }),
    (error: unknown) => error instanceof OnboardingError && error.status === 403
  );
  const budgetCount = getRow<{ count: number }>(
    db,
    "SELECT COUNT(*) AS count FROM budget_ledger WHERE scope_id = ?",
    AGENT
  );
  assert.equal(Number(budgetCount?.count ?? 0), 0);
  assert.equal(state.invokes, 0);

  const checkGate = makeGate(db, now, "invoke_check", AGENT, VAULT, checkGateParams);
  const result = await runLiveCheck(deps, { agentDid: AGENT, approvalNonce: checkGate.nonce });
  assert.equal(result.ok, true);
  assert.equal(result.activity.actorVerified, false);
  assert.equal(state.invokes, 1);

  // M-2: missing bounds are rejected; never default from_ms to 0.
  await assert.rejects(
    () =>
      verifyLiveCheckActivity(deps, {
        agentDid: AGENT,
        operationId: result.operationId,
        fromMs: undefined as unknown as number,
        toMs: now + 60_000,
        approvalNonce: activityGateFor(db, now, AGENT, "check", "success", 0, now + 60_000).nonce
      }),
    (error: unknown) => error instanceof OnboardingError && error.status === 400
  );

  // Success activity outside the window is rejected.
  state.activityEntries = [
    {
      seqNo: 9001,
      hash: "f".repeat(64),
      timestampMs: now - 120_000,
      callerType: "agent",
      actor: AGENT,
      onBehalfOf: TENANT,
      org: ORG,
      contract: VAULT,
      functionName: "check",
      outcome: "success"
    }
  ];
  const outsideGate = activityGateFor(db, now, AGENT, "check", "success", now - 60_000, now + 60_000);
  await assert.rejects(
    () =>
      verifyLiveCheckActivity(deps, {
        agentDid: AGENT,
        operationId: result.operationId,
        fromMs: now - 60_000,
        toMs: now + 60_000,
        approvalNonce: outsideGate.nonce
      }),
    (error: unknown) => error instanceof PilotStopError && error.code === "check_activity_missing"
  );

  state.activityEntries = [
    {
      seqNo: 9001,
      hash: "f".repeat(64),
      timestampMs: now,
      callerType: "agent",
      actor: AGENT,
      onBehalfOf: TENANT,
      org: ORG,
      contract: VAULT,
      functionName: "check",
      outcome: "success"
    }
  ];
  const activityGate = activityGateFor(db, now, AGENT, "check", "success", now - 60_000, now + 60_000);
  const proof = await verifyLiveCheckActivity(deps, {
    agentDid: AGENT,
    operationId: result.operationId,
    fromMs: now - 60_000,
    toMs: now + 60_000,
    approvalNonce: activityGate.nonce
  });
  assert.equal(proof.seqNo, 9001);
  const op = getRow<{ actor_verified: number; t3_activity_seq_no: number; t3_operation_id: string }>(
    db,
    "SELECT actor_verified, t3_activity_seq_no, t3_operation_id FROM agent_operations WHERE id = ?",
    result.operationId
  );
  assert.equal(op?.actor_verified, 1);
  assert.equal(op?.t3_activity_seq_no, 9001);
  assert.ok(op?.t3_operation_id);

  // Exactly one affected row: a second matching entry finds the row but the
  // guarded update affects zero rows, so verification fails.
  state.activityEntries = [
    {
      seqNo: 9002,
      hash: "e".repeat(64),
      timestampMs: now,
      callerType: "agent",
      actor: AGENT,
      onBehalfOf: TENANT,
      org: ORG,
      contract: VAULT,
      functionName: "check",
      outcome: "success"
    }
  ];
  const secondGate = activityGateFor(db, now, AGENT, "check", "success", now - 60_000, now + 60_000);
  await assert.rejects(
    () =>
      verifyLiveCheckActivity(deps, {
        agentDid: AGENT,
        operationId: result.operationId,
        fromMs: now - 60_000,
        toMs: now + 60_000,
        approvalNonce: secondGate.nonce
      }),
    (error: unknown) => error instanceof PilotStopError && error.code === "operation_invalid"
  );

  // Failed check operation cannot become verified.
  state.probeError = { httpStatus: 500, reason: "internal_error" };
  const failGate = makeGate(db, now, "invoke_check", AGENT, VAULT, checkGateParams);
  let failedOperationId: string | undefined;
  await assert.rejects(
    () => runLiveCheck(deps, { agentDid: AGENT, approvalNonce: failGate.nonce }),
    (error: unknown) => {
      if (error instanceof OnboardingError && error.extra) {
        failedOperationId = error.extra.operationId as string;
      }
      return error instanceof OnboardingError && error.status === 502;
    }
  );
  state.probeError = null;
  assert.ok(failedOperationId);
  const failedVerifyGate = activityGateFor(db, now, AGENT, "check", "success", now - 60_000, now + 60_000);
  await assert.rejects(
    () =>
      verifyLiveCheckActivity(deps, {
        agentDid: AGENT,
        operationId: failedOperationId as string,
        fromMs: now - 60_000,
        toMs: now + 60_000,
        approvalNonce: failedVerifyGate.nonce
      }),
    (error: unknown) => error instanceof PilotStopError && error.code === "operation_invalid"
  );

  // Wrong agent check operation id is rejected.
  seedAgent(db, {
    userId: "other-agent-user",
    agentDid: OTHER_EXISTING,
    status: "active",
    funded: 2_000_000
  });
  const otherAgentGate = activityGateFor(db, now, OTHER_EXISTING, "check", "success", now - 60_000, now + 60_000);
  await assert.rejects(
    () =>
      verifyLiveCheckActivity(deps, {
        agentDid: OTHER_EXISTING,
        operationId: result.operationId,
        fromMs: now - 60_000,
        toMs: now + 60_000,
        approvalNonce: otherAgentGate.nonce
      }),
    (error: unknown) => error instanceof PilotStopError && error.code === "operation_invalid"
  );
  db.close();
});

test("M-2: stale activity cannot satisfy a newer operation, and pagination follows the SDK cursor", async () => {
  const db = openDb(":memory:");
  const { sdk, state } = fakeLiveSdk();
  let time = CLOCK;
  const deps = depsWithClock(db, sdk, () => time);
  seedAgent(db, { userId: "user-probe", status: "active", funded: 0 });

  // First probe at CLOCK.
  state.probeError = { httpStatus: 403, reason: "function_not_delegated" };
  const storeGate1 = probeGateFor(db, deps.now(), AGENT, "store");
  const store1 = await probeLivePermission(deps, {
    agentDid: AGENT,
    functionName: "store",
    approvalNonce: storeGate1.nonce
  });
  assert.equal(store1.outcome, "confirmed_denied");
  const firstOperation = getRow<{ operation_id: string }>(
    db,
    "SELECT operation_id FROM t3_probe_results WHERE approval_gate_id = ?",
    storeGate1.gateId
  );
  assert.ok(firstOperation?.operation_id);

  state.activityEntries = [
    {
      seqNo: 101,
      hash: "a".repeat(64),
      timestampMs: CLOCK,
      callerType: "agent",
      actor: AGENT,
      onBehalfOf: TENANT,
      org: ORG,
      contract: VAULT,
      functionName: "store",
      outcome: "denied"
    }
  ];
  const verify1 = activityGateFor(db, deps.now(), AGENT, "store", "denied", CLOCK - 60_000, CLOCK + 60_000);
  const verified1 = await verifyLiveProbeActivity(deps, {
    agentDid: AGENT,
    functionName: "store",
    operationId: firstOperation?.operation_id as string,
    fromMs: CLOCK - 60_000,
    toMs: CLOCK + 60_000,
    approvalNonce: verify1.nonce
  });
  assert.equal(verified1.seqNo, 101);

  // Second probe later; the old entry (same seq, old timestamp) must not satisfy it.
  time = CLOCK + 5_000;
  const storeGate2 = probeGateFor(db, deps.now(), AGENT, "store");
  await probeLivePermission(deps, {
    agentDid: AGENT,
    functionName: "store",
    approvalNonce: storeGate2.nonce
  });
  const secondOperation = getRow<{ operation_id: string }>(
    db,
    "SELECT operation_id FROM t3_probe_results WHERE approval_gate_id = ?",
    storeGate2.gateId
  );
  const staleVerifyGate = activityGateFor(db, deps.now(), AGENT, "store", "denied", CLOCK, time + 60_000);
  await assert.rejects(
    () =>
      verifyLiveProbeActivity(deps, {
        agentDid: AGENT,
        functionName: "store",
        operationId: secondOperation?.operation_id as string,
        fromMs: CLOCK,
        toMs: time + 60_000,
        approvalNonce: staleVerifyGate.nonce
      }),
    (error: unknown) => error instanceof PilotStopError && error.code === "probe_activity_missing"
  );

  // Missing operation ID is rejected.
  const missingOpGate = activityGateFor(db, deps.now(), AGENT, "store", "denied", CLOCK, time + 60_000);
  await assert.rejects(
    () =>
      verifyLiveProbeActivity(deps, {
        agentDid: AGENT,
        functionName: "store",
        operationId: "",
        fromMs: CLOCK,
        toMs: time + 60_000,
        approvalNonce: missingOpGate.nonce
      }),
    (error: unknown) => error instanceof PilotStopError && error.code === "operation_invalid"
  );

  // Pagination finds a valid newer entry.
  state.activityPages = [
    { entries: [], nextSeq: 500 },
    {
      entries: [
        {
          seqNo: 400,
          hash: "b".repeat(64),
          timestampMs: time,
          callerType: "agent",
          actor: AGENT,
          onBehalfOf: TENANT,
          org: ORG,
          contract: VAULT,
          functionName: "store",
          outcome: "denied"
        }
      ],
      nextSeq: null
    }
  ];
  state.activityReads = 0;
  state.activityInputs = [];
  const pagedGate = activityGateFor(db, deps.now(), AGENT, "store", "denied", CLOCK, time + 60_000);
  const paged = await verifyLiveProbeActivity(deps, {
    agentDid: AGENT,
    functionName: "store",
    operationId: secondOperation?.operation_id as string,
    fromMs: CLOCK,
    toMs: time + 60_000,
    approvalNonce: pagedGate.nonce
  });
  assert.equal(paged.seqNo, 400);
  assert.equal(state.activityReads, 2);
  assert.equal(state.activityInputs[0]?.beforeSeq, undefined);
  assert.equal(state.activityInputs[1]?.beforeSeq, 500);
  assert.equal(state.activityInputs[0]?.did, AGENT);
  assert.equal(state.activityInputs[1]?.did, AGENT);
  assert.equal("agentDid" in (state.activityInputs[0] ?? {}), false);

  // Exhausted pagination without a match fails safely.
  state.activityPages = [
    { entries: [], nextSeq: 500 },
    { entries: [], nextSeq: null }
  ];
  state.activityReads = 0;
  const forgetGate = probeGateFor(db, deps.now(), AGENT, "forget");
  await probeLivePermission(deps, {
    agentDid: AGENT,
    functionName: "forget",
    approvalNonce: forgetGate.nonce
  });
  const forgetOperation = getRow<{ operation_id: string }>(
    db,
    "SELECT operation_id FROM t3_probe_results WHERE approval_gate_id = ?",
    forgetGate.gateId
  );
  const exhaustedGate = activityGateFor(db, deps.now(), AGENT, "forget", "denied", CLOCK, time + 60_000);
  await assert.rejects(
    () =>
      verifyLiveProbeActivity(deps, {
        agentDid: AGENT,
        functionName: "forget",
        operationId: forgetOperation?.operation_id as string,
        fromMs: CLOCK,
        toMs: time + 60_000,
        approvalNonce: exhaustedGate.nonce
      }),
    (error: unknown) => error instanceof PilotStopError && error.code === "probe_activity_missing"
  );
  assert.equal(state.activityReads, 2);
  db.close();
});

test("unfunded probes cannot become denial evidence on insufficient credit, and funding needs both verified denials", async () => {
  const db = openDb(":memory:");
  const { sdk, state, calls } = fakeLiveSdk();
  const deps = depsWith(db, sdk);
  seedAgent(db, { userId: "user-probe", status: "active", funded: 0 });
  const now = deps.now();

  state.probeError = { httpStatus: 402, reason: "insufficient_credit" };
  const storeCredit = await probeLivePermission(deps, {
    agentDid: AGENT,
    functionName: "store",
    approvalNonce: probeGateFor(db, now, AGENT, "store").nonce
  });
  assert.equal(storeCredit.outcome, "inconclusive");
  const latestStoreCredit = getRow<{ outcome: string; activity_verified: number }>(
    db,
    "SELECT outcome, activity_verified FROM t3_probe_results WHERE agent_did = ? AND function_name = 'store' ORDER BY rowid DESC LIMIT 1",
    AGENT
  );
  assert.equal(latestStoreCredit?.outcome, "inconclusive");
  assert.equal(latestStoreCredit?.activity_verified, 0);

  await assert.rejects(
    () =>
      fundLiveAgent(deps, {
        agentDid: AGENT,
        amountBaseUnits: 2_000_000,
        approvalNonce: fundGateFor(db, now, AGENT, 2_000_000).nonce
      }),
    (error: unknown) =>
      error instanceof PilotStopError && error.code === "funding_prerequisite_missing"
  );
  assert.equal(state.funds, 0);

  state.probeError = { httpStatus: 403, reason: "function_not_delegated" };
  await probeLivePermission(deps, {
    agentDid: AGENT,
    functionName: "store",
    approvalNonce: probeGateFor(db, now, AGENT, "store").nonce
  });
  await assert.rejects(
    () =>
      fundLiveAgent(deps, {
        agentDid: AGENT,
        amountBaseUnits: 2_000_000,
        approvalNonce: fundGateFor(db, now, AGENT, 2_000_000).nonce
      }),
    (error: unknown) =>
      error instanceof PilotStopError && error.code === "funding_prerequisite_missing"
  );
  assert.equal(state.funds, 0);

  // Missing activity stops and does not mark the probe verified.
  const storeOp = getRow<{ operation_id: string }>(
    db,
    "SELECT operation_id FROM t3_probe_results WHERE agent_did = ? AND function_name = 'store' ORDER BY rowid DESC LIMIT 1",
    AGENT
  );
  await assert.rejects(
    () =>
      verifyLiveProbeActivity(deps, {
        agentDid: AGENT,
        functionName: "store",
        operationId: storeOp?.operation_id as string,
        fromMs: now - 60_000,
        toMs: now + 60_000,
        approvalNonce: activityGateFor(db, now, AGENT, "store", "denied", now - 60_000, now + 60_000).nonce
      }),
    (error: unknown) => error instanceof PilotStopError && error.code === "probe_activity_missing"
  );

  state.activityEntries = [
    {
      seqNo: 101,
      hash: "a".repeat(64),
      timestampMs: now,
      callerType: "agent",
      actor: AGENT,
      onBehalfOf: TENANT,
      org: ORG,
      contract: VAULT,
      functionName: "store",
      outcome: "denied"
    }
  ];
  await verifyLiveProbeActivity(deps, {
    agentDid: AGENT,
    functionName: "store",
    operationId: storeOp?.operation_id as string,
    fromMs: now - 60_000,
    toMs: now + 60_000,
    approvalNonce: activityGateFor(db, now, AGENT, "store", "denied", now - 60_000, now + 60_000).nonce
  });

  const forgetProbe = await probeLivePermission(deps, {
    agentDid: AGENT,
    functionName: "forget",
    approvalNonce: probeGateFor(db, now, AGENT, "forget").nonce
  });
  assert.equal(forgetProbe.outcome, "confirmed_denied");
  const forgetOp = getRow<{ operation_id: string }>(
    db,
    "SELECT operation_id FROM t3_probe_results WHERE agent_did = ? AND function_name = 'forget' ORDER BY rowid DESC LIMIT 1",
    AGENT
  );
  state.activityEntries.push({
    seqNo: 102,
    hash: "b".repeat(64),
    timestampMs: now,
    callerType: "agent",
    actor: AGENT,
    onBehalfOf: TENANT,
    org: ORG,
    contract: VAULT,
    functionName: "forget",
    outcome: "denied"
  });
  await verifyLiveProbeActivity(deps, {
    agentDid: AGENT,
    functionName: "forget",
    operationId: forgetOp?.operation_id as string,
    fromMs: now - 60_000,
    toMs: now + 60_000,
    approvalNonce: activityGateFor(db, now, AGENT, "forget", "denied", now - 60_000, now + 60_000).nonce
  });

  const beforeFundCalls = calls.length;
  const funded = await fundLiveAgent(deps, {
    agentDid: AGENT,
    amountBaseUnits: 2_000_000,
    approvalNonce: fundGateFor(db, now, AGENT, 2_000_000).nonce
  });
  assert.equal(funded.seqNo, 77);
  assert.equal(state.funds, 1);
  assert.equal(getAgentByDid(db, AGENT)?.funded_base_units, 2_000_000);
  assert.deepEqual(calls.slice(beforeFundCalls), ["fundAgent"]);
  db.close();
});

test("H-1: T3 funding success plus local DB failure leaves an unresolved intent that blocks retry and cannot be marked failed", async () => {
  const db = openDb(":memory:");
  const { sdk, state } = fakeLiveSdk();
  const deps = depsWith(db, sdk);
  seedAgent(db, { userId: "user-fund-db", status: "active", funded: 0 });
  seedVerifiedProbes(db, AGENT);
  const now = deps.now();

  // Simulate a DB failure after T3 fundAgent succeeds (live client marks intent succeeded).
  db.exec(
    "CREATE TRIGGER fail_funding_agent_update BEFORE UPDATE OF funded_base_units ON agents BEGIN SELECT RAISE(ABORT, 'simulated db failure'); END"
  );
  await assert.rejects(
    () =>
      fundLiveAgent(deps, {
        agentDid: AGENT,
        amountBaseUnits: 2_000_000,
        approvalNonce: fundGateFor(db, now, AGENT, 2_000_000).nonce
      }),
    (error: unknown) => error instanceof OnboardingError && error.status === 503
  );
  assert.equal(state.funds, 1);
  assert.equal(getAgentByDid(db, AGENT)?.funded_base_units, 0);
  const intents = listFundingIntents(db);
  assert.equal(intents.length, 1);
  assert.equal(intents[0]?.status, "succeeded");

  // Another attempt is blocked before T3.
  await assert.rejects(
    () =>
      fundLiveAgent(deps, {
        agentDid: AGENT,
        amountBaseUnits: 2_000_000,
        approvalNonce: fundGateFor(db, now, AGENT, 2_000_000).nonce
      }),
    (error: unknown) =>
      error instanceof PilotStopError && error.code === "funding_prerequisite_missing"
  );
  assert.equal(state.funds, 1);

  // Reconciliation cannot mark a successful funding as failed.
  assert.throws(
    () =>
      reconcileFundingIntent(deps, {
        agentDid: AGENT,
        action: "confirm_not_funded",
        note: "trying to mark failed"
      }),
    (error: unknown) => error instanceof OnboardingError && error.status === 409
  );

  // Explicit operator reconciliation completes the guarded balance transition.
  db.exec("DROP TRIGGER fail_funding_agent_update");
  const reconciled = reconcileFundingIntent(deps, {
    agentDid: AGENT,
    action: "confirm_funded",
    note: "operator verified T3 ledger",
    seqNo: 77
  });
  assert.equal(reconciled.status, "completed");
  assert.equal(getAgentByDid(db, AGENT)?.funded_base_units, 2_000_000);
  db.close();
});

test("H-1: ambiguous funding timeouts are never auto-retried, block another attempt, and need explicit reconciliation", async () => {
  const db = openDb(":memory:");
  const { sdk, state } = fakeLiveSdk();
  const deps = depsWith(db, sdk);
  seedAgent(db, { userId: "user-fund-timeout", status: "active", funded: 0 });
  seedVerifiedProbes(db, AGENT);
  const now = deps.now();

  state.fundError = { message: "network timeout" };
  await assert.rejects(
    () =>
      fundLiveAgent(deps, {
        agentDid: AGENT,
        amountBaseUnits: 2_000_000,
        approvalNonce: fundGateFor(db, now, AGENT, 2_000_000).nonce
      }),
    (error: unknown) => error instanceof Error && /network timeout/.test(error.message)
  );
  assert.equal(state.funds, 0);
  const intent = listFundingIntents(db)[0];
  assert.equal(intent?.status, "ambiguous");

  // No automatic retry and no second attempt without reconciliation.
  await assert.rejects(
    () =>
      fundLiveAgent(deps, {
        agentDid: AGENT,
        amountBaseUnits: 2_000_000,
        approvalNonce: fundGateFor(db, now, AGENT, 2_000_000).nonce
      }),
    (error: unknown) =>
      error instanceof PilotStopError && error.code === "funding_prerequisite_missing"
  );
  assert.equal(state.funds, 0);

  // Reconciliation requires an explicit note.
  assert.throws(
    () =>
      reconcileFundingIntent(deps, {
        agentDid: AGENT,
        action: "confirm_not_funded",
        note: "   "
      }),
    (error: unknown) => error instanceof OnboardingError && error.status === 400
  );
  // Activity reads are not funding evidence and are disabled.
  const readGate = makeGate(
    db,
    now,
    "reconcile_funding",
    AGENT,
    VAULT,
    reconcileFundingGateParams({
      agentDid: AGENT,
      intentId: intent?.id as string,
      amountBaseUnits: 2_000_000,
      fromMs: now - 60_000,
      toMs: now + 60_000
    })
  );
  await assert.rejects(
    () =>
      readFundingReconciliation(deps, {
        agentDid: AGENT,
        intentId: intent?.id as string,
        fromMs: now - 60_000,
        toMs: now + 60_000,
        approvalNonce: readGate.nonce
      }),
    (error: unknown) => error instanceof OnboardingError && error.status === 409
  );
  // Submitted/ambiguous funding cannot be confirmed funded or not funded.
  for (const action of ["confirm_not_funded", "confirm_funded"] as const) {
    assert.throws(
      () =>
        reconcileFundingIntent(deps, {
          agentDid: AGENT,
          action,
          note: "no authoritative T3 transaction lookup"
        }),
      (error: unknown) => error instanceof OnboardingError && error.status === 409
    );
  }
  const stillAmbiguous = listFundingIntents(db)[0];
  assert.equal(stillAmbiguous?.status, "ambiguous");
  db.close();
});

test("H-1: duplicate approval gates and concurrent funding requests cannot double-fund", async () => {
  // Same gate nonce used twice (concurrent).
  {
    const db = openDb(":memory:");
    const { sdk, state } = fakeLiveSdk();
    state.fundDelayMs = 25;
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-dup-gate", status: "active", funded: 0 });
    seedVerifiedProbes(db, AGENT);
    const gate = fundGateFor(db, deps.now(), AGENT, 2_000_000);
    const results = await Promise.allSettled([
      fundLiveAgent(deps, { agentDid: AGENT, amountBaseUnits: 2_000_000, approvalNonce: gate.nonce }),
      fundLiveAgent(deps, { agentDid: AGENT, amountBaseUnits: 2_000_000, approvalNonce: gate.nonce })
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(state.funds, 1);
    assert.equal(getAgentByDid(db, AGENT)?.funded_base_units, 2_000_000);
    db.close();
  }

  // Two distinct gates, same process, concurrent.
  {
    const db = openDb(":memory:");
    const { sdk, state } = fakeLiveSdk();
    state.fundDelayMs = 40;
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-concurrent", status: "active", funded: 0 });
    seedVerifiedProbes(db, AGENT);
    const g1 = fundGateFor(db, deps.now(), AGENT, 2_000_000);
    const g2 = fundGateFor(db, deps.now(), AGENT, 2_000_000);
    const results = await Promise.allSettled([
      fundLiveAgent(deps, { agentDid: AGENT, amountBaseUnits: 2_000_000, approvalNonce: g1.nonce }),
      fundLiveAgent(deps, { agentDid: AGENT, amountBaseUnits: 2_000_000, approvalNonce: g2.nonce })
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(state.funds, 1);
    assert.equal(getAgentByDid(db, AGENT)?.funded_base_units, 2_000_000);
    assert.equal(listFundingIntents(db).length, 1);
    db.close();
  }

  // Two independent SQLite connections against one file database.
  {
    const dir = mkdtempSync(join(tmpdir(), "t3-terminal-h1-"));
    const path = join(dir, "t3-terminal.sqlite");
    const db1 = openDb(path);
    const db2 = openDb(path);
    try {
      const { sdk, state } = fakeLiveSdk();
      state.fundDelayMs = 50;
      seedAgent(db1, { userId: "u-two-connections", status: "active", funded: 0 });
      seedVerifiedProbes(db1, AGENT);
      const g1 = fundGateFor(db1, CLOCK, AGENT, 2_000_000);
      const g2 = fundGateFor(db1, CLOCK, AGENT, 2_000_000);
      const deps1 = depsWith(db1, sdk);
      const deps2 = depsWith(db2, sdk);
      const results = await Promise.allSettled([
        fundLiveAgent(deps1, { agentDid: AGENT, amountBaseUnits: 2_000_000, approvalNonce: g1.nonce }),
        fundLiveAgent(deps2, { agentDid: AGENT, amountBaseUnits: 2_000_000, approvalNonce: g2.nonce })
      ]);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
      assert.equal(state.funds, 1);
      assert.equal(getAgentByDid(db2, AGENT)?.funded_base_units, 2_000_000);
      assert.equal(listFundingIntents(db2).length, 1);
    } finally {
      db1.close();
      db2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("C.2.5 F-2: live revocation is disabled on every path and never marks an agent revoked", async () => {
  // Onboarding/API path: no T3 call, no gate consumed, active -> revoke_pending, never reused:true.
  for (const nonce of [undefined, "a".repeat(64), "gate"] as const) {
    const db = openDb(":memory:");
    const { sdk, state, calls } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-revoke-disabled", status: "active" });
    const gate = makeGate(db, deps.now(), "revoke_agent", AGENT, VAULT, { orgDid: ORG, agentDid: AGENT });
    const approvalNonce = nonce === "gate" ? gate.nonce : nonce;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(
        () => revokeAgent(deps, { userIdHash: "u-revoke-disabled", approvalNonce }),
        (error: unknown) =>
          error instanceof OnboardingError &&
          error.status === 503 &&
          error.extra?.reason === "live_revocation_disabled" &&
          error.extra?.revoked === false &&
          error.extra?.agentStatus === "revoke_pending"
      );
    }
    assert.equal(state.deletes, 0);
    assert.equal(calls.includes("deleteAgent"), false);
    assert.equal(getAgentByUser(db, "u-revoke-disabled")?.status, "revoke_pending");
    assert.equal(getAgentByUser(db, "u-revoke-disabled")?.revoked_at, null);
    assert.equal(getApprovalGate(db, gate.gateId)?.state, "approved");
    db.close();
  }

  // Protected verifier cannot be targeted and is not deactivated.
  {
    const db = openDb(":memory:");
    const { sdk, state } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-revoke-protected", agentDid: VERIFIER, status: "active" });
    await assert.rejects(
      () => revokeAgent(deps, { userIdHash: "u-revoke-protected", approvalNonce: "a".repeat(64) }),
      (error: unknown) => error instanceof OnboardingError && error.status === 409
    );
    assert.equal(state.deletes, 0);
    assert.equal(getAgentByDid(db, VERIFIER)?.status, "active");
    db.close();
  }

  // The live client itself refuses, whatever deleteAgent would have returned.
  const deletionResults: unknown[] = [
    false,
    undefined,
    { orgsSwept: 1 },
    { orgsSwept: 0, edgesPurged: 0, registryRecordDeleted: false },
    { orgsSwept: 1, edgesPurged: 1, registryRecordDeleted: true }
  ];
  for (const deletionResult of deletionResults) {
    const db = openDb(":memory:");
    const { sdk, state, calls } = fakeLiveSdk();
    sdk.deleteAgent = async () => {
      calls.push("deleteAgent");
      state.deletes += 1;
      return deletionResult as Awaited<ReturnType<LiveT3Sdk["deleteAgent"]>>;
    };
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-revoke-sdk", status: "revoke_pending" });
    const gate = makeGate(db, deps.now(), "revoke_agent", AGENT, VAULT, { orgDid: ORG, agentDid: AGENT });
    await assert.rejects(
      () => deps.t3.revokeAgent({ agentDid: AGENT, approvalNonce: gate.nonce }),
      (error: unknown) => (error as { reason?: string }).reason === "live_revocation_disabled"
    );
    await assert.rejects(
      () => revokeAgent(deps, { userIdHash: "u-revoke-sdk", approvalNonce: gate.nonce }),
      (error: unknown) => error instanceof OnboardingError && error.extra?.agentStatus === "revoke_pending"
    );
    assert.equal(state.deletes, 0);
    assert.equal(getAgentByDid(db, AGENT)?.status, "revoke_pending");
    assert.equal(getApprovalGate(db, gate.gateId)?.state, "approved");
    db.close();
  }

  // CLI/operator path.
  {
    const db = openDb(":memory:");
    const { sdk, state } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-revoke-cli", status: "active" });
    const gate = makeGate(db, deps.now(), "revoke_agent", AGENT, VAULT, { orgDid: ORG, agentDid: AGENT });
    await assert.rejects(
      () => revokeLiveAgent(deps, { agentDid: AGENT, approvalNonce: gate.nonce }),
      (error: unknown) => error instanceof PilotStopError && error.code === "live_revocation_disabled"
    );
    assert.equal(state.deletes, 0);
    assert.equal(getAgentByDid(db, AGENT)?.status, "active");
    db.close();
  }
});

test("C.2.5 F-2: live HTTP /agent/revoke is disabled and returns no alreadyRevoked claim", async () => {
  const db = openDb(":memory:");
  const { sdk, state } = fakeLiveSdk();
  const now = () => CLOCK;
  const client = createLiveT3Client({ db, config: liveConfig, now, sdk });
  const account = privateKeyToAccount(
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"
  );
  const save = { ...process.env };
  try {
    process.env.T3_TERMINAL_T3_BACKEND = "mock";
    process.env.T3_TERMINAL_T3_TENANT_DID = TENANT;
    process.env.T3_TERMINAL_T3_ORG_DID = ORG;
    process.env.T3_TERMINAL_T3_VAULT_CONTRACT = VAULT;
    process.env.T3_TERMINAL_T3_VAULT_VERSION = "0.1.0";
    process.env.T3_TERMINAL_T3_LIVE_ENABLED = "1";
    process.env.T3_TERMINAL_T3_LIVE_PILOT_WALLET = account.address.toLowerCase();
    process.env.T3_TERMINAL_AGENT_CHECK_RESERVE_BASE_UNITS = "2000000";
    const origin = "http://127.0.0.1:5173";
    const app = createDemoApp({
      config: {
        environment: "local-test",
        cookieSecure: false,
        domain: "localhost:8788",
        uri: "http://localhost:8788",
        allowedChainIds: [5_042_002],
        allowedOrigins: [origin],
        t3Backend: "live",
        onboarding: { livePilotEnabled: true, protectedAgentDids: [VERIFIER] }
      },
      db,
      t3: client,
      encryptionKey: TEST_KEY,
      now
    });
    const nonceResponse = await app.request("/auth/nonce", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ address: account.address, chainId: 5_042_002 })
    });
    const nonce = (await nonceResponse.json()) as { message: string };
    const signature = await account.signMessage({ message: nonce.message });
    const verified = await app.request("/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ address: account.address, signature })
    });
    const session = (await verified.json()) as { user: { id: string }; csrfToken: string };
    const cookie = (verified.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    runSql(
      db,
      "INSERT INTO agents (agent_did, user_id, org_did, key_id, api_key_ciphertext, key_enc_version, status, label, created_at, revoked_at, t3_backend, funded_base_units) VALUES (?,?,?,?,?,?,?,?,?,NULL,?,0)",
      AGENT,
      session.user.id,
      ORG,
      "key-id",
      encryptSecret("agent-secret-key", KEY),
      "v1",
      "active",
      "label:http",
      new Date(CLOCK).toISOString(),
      "live"
    );
    const gate = makeGate(db, now(), "revoke_agent", AGENT, VAULT, { orgDid: ORG, agentDid: AGENT });
    for (const approval of [undefined, gate.nonce]) {
      const response = await app.request("/agent/revoke", {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/json",
          "x-csrf-token": session.csrfToken,
          ...(approval ? { "x-t3-approval-nonce": approval } : {})
        }
      });
      assert.equal(response.status, 503);
      const body = (await response.json()) as Record<string, unknown>;
      assert.equal(body.reason, "live_revocation_disabled");
      assert.equal(body.revoked, false);
      assert.equal(body.agentStatus, "revoke_pending");
      assert.equal("alreadyRevoked" in body, false);
      assert.equal("reused" in body, false);
    }
    assert.equal(state.deletes, 0);
    assert.equal(getAgentByDid(db, AGENT)?.status, "revoke_pending");
    assert.equal(getApprovalGate(db, gate.gateId)?.state, "approved");
  } finally {
    process.env = save;
    db.close();
  }
});

test("L-3: deterministic gate rejection at the T3 boundary releases check reservations; ambiguous invocation does not", async () => {
  // Deterministic gate rejection when the live client attempts to consume.
  {
    const db = openDb(":memory:");
    const { sdk, state } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-check-race", status: "active", funded: 2_000_000 });
    const now = deps.now();
    const params = invokeCheckGateParams({
      agentDid: AGENT,
      contractId: VAULT,
      versionReq: "0.1.0",
      rules: { ...VAULT_CHECK_RULES },
      piiDid: TENANT
    });
    const gate = makeGate(db, now, "invoke_check", AGENT, VAULT, params);
    const baseClient = deps.t3;
    const depsWithRace: OnboardingDeps = {
      ...deps,
      t3: {
        ...baseClient,
        kind: "live",
        async invokeCheck(input) {
          // Simulate another actor consuming the same gate after early validation.
          consumeApprovalGate(db, {
            nonce: input.approvalNonce,
            operation: "invoke_check",
            targetDid: AGENT,
            contract: VAULT,
            params,
            now
          });
          return baseClient.invokeCheck(input);
        }
      }
    };
    await assert.rejects(
      () => runLiveCheck(depsWithRace, { agentDid: AGENT, approvalNonce: gate.nonce }),
      (error: unknown) => error instanceof OnboardingError && error.status === 502
    );
    assert.equal(state.invokes, 0);
    const reservations = getRow<{ count: number }>(
      db,
      "SELECT COUNT(*) AS count FROM budget_ledger WHERE scope_id = ?",
      AGENT
    );
    assert.equal(Number(reservations?.count ?? 0), 0);
    db.close();
  }

  // Ambiguous T3 invocation keeps the reservation consumed.
  {
    const db = openDb(":memory:");
    const { sdk, state } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-check-timeout", status: "active", funded: 2_000_000 });
    const now = deps.now();
    state.probeError = { message: "network timeout" };
    const gate = makeGate(
      db,
      now,
      "invoke_check",
      AGENT,
      VAULT,
      invokeCheckGateParams({
        agentDid: AGENT,
        contractId: VAULT,
        versionReq: "0.1.0",
        rules: { ...VAULT_CHECK_RULES },
        piiDid: TENANT
      })
    );
    await assert.rejects(
      () => runLiveCheck(deps, { agentDid: AGENT, approvalNonce: gate.nonce }),
      (error: unknown) => error instanceof OnboardingError && error.status === 502
    );
    const reservations = getRow<{ count: number }>(
      db,
      "SELECT COUNT(*) AS count FROM budget_ledger WHERE scope_id = ?",
      AGENT
    );
    assert.ok(Number(reservations?.count ?? 0) >= 1);
    db.close();
  }
});

test("L-4: concurrent probes keep exact operation and approval gate associations", async () => {
  const db = openDb(":memory:");
  const { sdk, state } = fakeLiveSdk();
  state.invokeDelayMs = 25;
  state.probeError = { httpStatus: 403, reason: "function_not_delegated" };
  const deps = depsWith(db, sdk);
  seedAgent(db, { userId: "u-probe-concurrent", status: "active", funded: 0 });
  const now = deps.now();
  const storeGate = probeGateFor(db, now, AGENT, "store");
  const forgetGate = probeGateFor(db, now, AGENT, "forget");
  const [store, forget] = await Promise.all([
    probeLivePermission(deps, { agentDid: AGENT, functionName: "store", approvalNonce: storeGate.nonce }),
    probeLivePermission(deps, { agentDid: AGENT, functionName: "forget", approvalNonce: forgetGate.nonce })
  ]);
  assert.equal(store.outcome, "confirmed_denied");
  assert.equal(forget.outcome, "confirmed_denied");

  const rows = db
    .prepare("SELECT function_name, operation_id, approval_gate_id FROM t3_probe_results WHERE agent_did = ?")
    .all(AGENT) as unknown as Array<{ function_name: string; operation_id: string; approval_gate_id: string }>;
  assert.equal(rows.length, 2);
  for (const row of rows) {
    const expectedGate = row.function_name === "store" ? storeGate.gateId : forgetGate.gateId;
    assert.equal(row.approval_gate_id, expectedGate);
    const operation = getRow<{ operation: string; approval_gate_id: string; agent_did: string }>(
      db,
      "SELECT operation, approval_gate_id, agent_did FROM t3_live_operations WHERE id = ?",
      row.operation_id
    );
    assert.equal(
      operation?.operation,
      row.function_name === "store" ? "probe_store" : "probe_forget"
    );
    assert.equal(operation?.approval_gate_id, expectedGate);
    assert.equal(operation?.agent_did, AGENT);
  }
  assert.notEqual(rows[0]?.operation_id, rows[1]?.operation_id);
  db.close();
});

test("M-3: the actual T3 client kind controls live boundaries and rejects config/client mismatches", () => {
  const saved = { ...process.env };
  try {
    delete process.env.T3_TERMINAL_T3_BACKEND;
    delete process.env.T3_TERMINAL_T3_LIVE_ENABLED;
    delete process.env.T3_TERMINAL_T3_LIVE_PILOT_WALLET;

    // Mock config with an injected live client fails closed.
    const db = openDb(":memory:");
    const { sdk } = fakeLiveSdk();
    const liveClient = createLiveT3Client({ db, config: liveConfig, now: () => CLOCK, sdk });
    assert.throws(
      () => createDemoApp({ db, t3: liveClient, encryptionKey: TEST_KEY }),
      /disabled|mismatch/
    );

    const validLiveOnboarding = {
      livePilotEnabled: true,
      livePilotWallet: `0x${"a".repeat(40)}`,
      tenantDid: TENANT,
      orgDid: ORG,
      vaultContract: VAULT,
      vaultVersion: "0.1.0",
      agentCheckReserveBaseUnits: 2_000_000,
      protectedAgentDids: [VERIFIER]
    };

    // Live config with an injected mock client is rejected.
    assert.throws(
      () =>
        createDemoApp({
          db,
          t3: createMockT3Client(),
          encryptionKey: TEST_KEY,
          config: {
            environment: "local-test",
            cookieSecure: false,
            t3Backend: "live",
            onboarding: validLiveOnboarding
          }
        }),
      /mismatch/
    );

    // Missing pilot wallet fails closed.
    assert.throws(
      () =>
        loadConfig({
          t3Backend: "live",
          onboarding: { ...validLiveOnboarding, livePilotWallet: null }
        }),
      /PILOT_WALLET/
    );

    // Missing protected verifier DID fails closed.
    assert.throws(
      () =>
        loadConfig({
          t3Backend: "live",
          onboarding: { ...validLiveOnboarding, protectedAgentDids: [] }
        }),
      /verifier agent DID/
    );
    db.close();
  } finally {
    process.env = saved;
  }
});

test("M-4: legacy live operations are disabled by default and raw SDK bridge exports are not public", async () => {
  const t3 = await import("@t3-terminal/t3");
  assert.equal("LiveOnboardingT3" in t3, false);
  assert.equal("createDefaultLiveT3Sdk" in t3, false);
  assert.equal("createGatedLiveBridge" in t3, false);
  for (const key of Object.keys(t3)) {
    assert.doesNotMatch(key, /GatedLiveBridge|BridgeAuthorizer|LiveOnboardingT3|createDefaultLiveT3Sdk/);
  }

  const saved = { ...process.env };
  try {
    delete process.env.T3_TERMINAL_T3_BACKEND;
    delete process.env.T3_TERMINAL_T3_LIVE_ENABLED;
    await assert.rejects(() => t3.getOrCreateVisitorDid("visitor-default"), /disabled/);
    await assert.rejects(() => t3.verifyT3ContractVersion(), /disabled/);
    await assert.rejects(() => t3.getCreditBalance(), /disabled/);

    process.env.T3_TERMINAL_T3_BACKEND = "live";
    await assert.rejects(() => t3.getOrCreateVisitorDid("visitor-1"), /disabled/);
    await assert.rejects(() => t3.verifyT3ContractVersion(), /disabled/);
    await assert.rejects(() => t3.getCreditBalance(), /disabled/);

    delete process.env.T3_TERMINAL_T3_BACKEND;
    process.env.T3_TERMINAL_T3_LIVE_ENABLED = "1";
    await assert.rejects(() => t3.getOrCreateVisitorDid("visitor-2"), /disabled/);
  } finally {
    process.env = saved;
  }
});

test("mock rollback blocks live rows without revoking or calling T3; mock remains the default", async () => {
  const db = openDb(":memory:");
  const mock = createMockT3Client();
  seedAgent(db, { userId: "user-rollback", status: "active", backend: "live", funded: 2_000_000 });
  const deps: OnboardingDeps = {
    db,
    t3: mock,
    encryptionKey: KEY,
    config: onboardingConfig(),
    now: () => CLOCK
  };
  await assert.rejects(
    () => provisionAgent(deps, { userIdHash: "user-rollback" }),
    (error: unknown) => error instanceof OnboardingError && /live agent is blocked/.test(error.message)
  );
  await assert.rejects(
    () => revokeAgent(deps, { userIdHash: "user-rollback" }),
    (error: unknown) => error instanceof OnboardingError && /live agent is blocked/.test(error.message)
  );
  assert.equal(mock.calls.length, 0);
  assert.equal(getAgentByUser(db, "user-rollback")?.status, "active");

  const saved = { ...process.env };
  try {
    delete process.env.T3_TERMINAL_T3_BACKEND;
    assert.equal(loadConfig().t3Backend, "mock");
    assert.equal(loadConfig().onboarding.agentCheckReserveBaseUnits, 2_000_000);
  } finally {
    process.env = saved;
  }
  db.close();
});

test("live mode fails closed without explicit enable, pilot wallet, exact IDs, and minimum reserve", () => {
  const saved = { ...process.env };
  try {
    delete process.env.T3_TERMINAL_T3_BACKEND;
    assert.throws(() => loadConfig({ t3Backend: "live" }), /disabled/);
    assert.throws(
      () => loadConfig({ t3Backend: "live", onboarding: { livePilotEnabled: true } }),
      /PILOT_WALLET/
    );
    assert.throws(
      () =>
        loadConfig({
          t3Backend: "live",
          onboarding: {
            livePilotEnabled: true,
            livePilotWallet: `0x${"a".repeat(40)}`,
            tenantDid: TENANT,
            orgDid: ORG,
            vaultContract: VAULT,
            agentCheckReserveBaseUnits: 1_000_000
          }
        }),
      /at least 2000000|>= 2000000/
    );
    const ok = loadConfig({
      environment: "local-test",
      cookieSecure: false,
      t3Backend: "live",
      onboarding: {
        livePilotEnabled: true,
        livePilotWallet: `0x${"a".repeat(40)}`,
        tenantDid: TENANT,
        orgDid: ORG,
        vaultContract: VAULT,
        vaultVersion: "0.1.0",
        agentCheckReserveBaseUnits: 2_000_000,
        protectedAgentDids: [VERIFIER]
      }
    });
    assert.equal(ok.t3Backend, "live");
  } finally {
    process.env = saved;
  }
});

test("live HTTP provisioning enforces the pilot wallet allowlist and an approval nonce", async () => {
  const db = openDb(":memory:");
  const { sdk, state } = fakeLiveSdk();
  const now = () => CLOCK;
  const client = createLiveT3Client({ db, config: liveConfig, now, sdk });
  const accountA = privateKeyToAccount(
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"
  );
  const accountB = privateKeyToAccount(
    "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"
  );
  const save = { ...process.env };
  try {
    process.env.T3_TERMINAL_T3_BACKEND = "mock";
    process.env.T3_TERMINAL_T3_TENANT_DID = TENANT;
    process.env.T3_TERMINAL_T3_ORG_DID = ORG;
    process.env.T3_TERMINAL_T3_VAULT_CONTRACT = VAULT;
    process.env.T3_TERMINAL_T3_VAULT_VERSION = "0.1.0";
    process.env.T3_TERMINAL_T3_LIVE_ENABLED = "1";
    process.env.T3_TERMINAL_T3_LIVE_PILOT_WALLET = accountA.address.toLowerCase();
    process.env.T3_TERMINAL_AGENT_CHECK_RESERVE_BASE_UNITS = "2000000";
    const origin = "http://127.0.0.1:5173";
    const app = createDemoApp({
      config: {
        environment: "local-test",
        cookieSecure: false,
        domain: "localhost:8788",
        uri: "http://localhost:8788",
        allowedChainIds: [5_042_002],
        allowedOrigins: [origin],
        t3Backend: "live",
        onboarding: { livePilotEnabled: true, protectedAgentDids: [VERIFIER] }
      },
      db,
      t3: client,
      encryptionKey: TEST_KEY,
      now
    });
    const login = async (account: typeof accountA) => {
      const nonceResponse = await app.request("/auth/nonce", {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ address: account.address, chainId: 5_042_002 })
      });
      const nonce = (await nonceResponse.json()) as { message: string };
      const signature = await account.signMessage({ message: nonce.message });
      const verified = await app.request("/auth/verify", {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ address: account.address, signature })
      });
      const body = (await verified.json()) as { user: { id: string }; csrfToken: string };
      const cookie = (verified.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      return { cookie, csrfToken: body.csrfToken, userId: body.user.id };
    };

    const notPilot = await login(accountB);
    const denied = await app.request("/agent/provision", {
      method: "POST",
      headers: {
        cookie: notPilot.cookie,
        "content-type": "application/json",
        "x-csrf-token": notPilot.csrfToken
      }
    });
    assert.equal(denied.status, 403);
    assert.match(((await denied.json()) as { error: string }).error, /pilot allowlist/);
    assert.equal(state.updates, 0);

    const pilot = await login(accountA);
    const noGate = await app.request("/agent/provision", {
      method: "POST",
      headers: {
        cookie: pilot.cookie,
        "content-type": "application/json",
        "x-csrf-token": pilot.csrfToken
      }
    });
    assert.equal(noGate.status, 403);
    assert.equal(((await noGate.json()) as { reason: string }).reason, "approval_gate_required");

    const gate = makeGate(
      db,
      now(),
      "create_agent",
      ORG,
      "",
      createAgentGateParams({
        name: `label:${pilot.userId.slice(0, 12)}`,
        userIdHash: pilot.userId,
        orgDid: ORG
      })
    );
    const ok = await app.request("/agent/provision", {
      method: "POST",
      headers: {
        cookie: pilot.cookie,
        "content-type": "application/json",
        "x-csrf-token": pilot.csrfToken,
        "x-t3-approval-nonce": gate.nonce
      }
    });
    assert.equal(ok.status, 200, await ok.clone().text());
    const body = (await ok.json()) as { agent: { status: string; t3Backend: string } };
    assert.equal(body.agent.status, "grant_pending");
    assert.equal(body.agent.t3Backend, "live");
    assert.equal(state.updates, 0);
  } finally {
    process.env = save;
    db.close();
  }
});

test("M-2: activity is bound to operation start and completion, sends did, and direct unbounded reads fail", async () => {
  const db = openDb(":memory:");
  const { sdk, state } = fakeLiveSdk();
  const deps = depsWith(db, sdk);
  seedAgent(db, { userId: "u-window", status: "active", funded: 0 });
  const now = deps.now();
  state.probeError = { httpStatus: 403, reason: "function_not_delegated" };
  const probe = await probeLivePermission(deps, {
    agentDid: AGENT,
    functionName: "store",
    approvalNonce: probeGateFor(db, now, AGENT, "store").nonce
  });
  assert.equal(probe.outcome, "confirmed_denied");
  const operationId = getRow<{ operation_id: string }>(
    db,
    "SELECT operation_id FROM t3_probe_results WHERE agent_did = ? ORDER BY rowid DESC LIMIT 1",
    AGENT
  )?.operation_id as string;
  const entry = (timestampMs: number) => ({
    seqNo: 700,
    hash: "c".repeat(64),
    timestampMs,
    callerType: "agent" as const,
    actor: AGENT,
    onBehalfOf: TENANT,
    org: ORG,
    contract: VAULT,
    functionName: "store" as const,
    outcome: "denied" as const
  });
  for (const badTimestamp of [now + 1_000, now - 1_000]) {
    state.activityEntries = [entry(badTimestamp)];
    const gate = activityGateFor(db, now, AGENT, "store", "denied", now - 10_000, now + 10_000);
    await assert.rejects(
      () =>
        verifyLiveProbeActivity(deps, {
          agentDid: AGENT,
          functionName: "store",
          operationId,
          fromMs: now - 10_000,
          toMs: now + 10_000,
          approvalNonce: gate.nonce
        }),
      (error: unknown) => error instanceof PilotStopError && error.code === "probe_activity_missing"
    );
  }
  state.activityEntries = [{ ...entry(now), actor: OTHER_EXISTING }];
  const wrongAgentGate = activityGateFor(db, now, AGENT, "store", "denied", now - 10_000, now + 10_000);
  await assert.rejects(
    () =>
      verifyLiveProbeActivity(deps, {
        agentDid: AGENT,
        functionName: "store",
        operationId,
        fromMs: now - 10_000,
        toMs: now + 10_000,
        approvalNonce: wrongAgentGate.nonce
      }),
    (error: unknown) => error instanceof PilotStopError && error.code === "probe_activity_missing"
  );
  state.activityEntries = [entry(now)];
  state.activityInputs = [];
  const okGate = activityGateFor(db, now, AGENT, "store", "denied", now - 10_000, now + 10_000);
  const verified = await verifyLiveProbeActivity(deps, {
    agentDid: AGENT,
    functionName: "store",
    operationId,
    fromMs: now - 10_000,
    toMs: now + 10_000,
    approvalNonce: okGate.nonce
  });
  assert.equal(verified.seqNo, 700);
  assert.equal(state.activityInputs[0]?.did, AGENT);
  assert.equal("agentDid" in (state.activityInputs[0] ?? {}), false);

  const live = deps.t3;
  await assert.rejects(
    () =>
      live.readActivity!({
        agentDid: AGENT,
        approvalNonce: "b".repeat(64)
      }),
    (error: unknown) => {
      const candidate = error as { reason?: string; httpStatus?: number };
      return candidate.reason === "invalid_activity_window" && candidate.httpStatus === 400;
    }
  );
  db.close();
});

test("M-1: snapshot pointing at the wrong read operation id is rejected", async () => {
  const db = openDb(":memory:");
  const { sdk } = fakeLiveSdk();
  const deps = depsWith(db, sdk);
  seedAgent(db, { userId: "u-wrong-op", status: "grant_pending" });
  const { before, after, grant } = await grantFlow(deps, db, AGENT);
  runSql(
    db,
    "UPDATE t3_delegation_snapshots SET operation_id = ? WHERE id = ?",
    after.operationId,
    before.snapshotId
  );
  const gate = verifyGateFor(db, deps.now(), AGENT, before, after, grant.grantOperationId);
  assert.throws(
    () =>
      verifyLiveGrantReadback(deps, {
        agentDid: AGENT,
        beforeSnapshotId: before.snapshotId,
        afterSnapshotId: after.snapshotId,
        approvalNonce: gate.nonce
      }),
    (error: unknown) => error instanceof PilotStopError && error.code === "grant_evidence_invalid"
  );
  db.close();
});

test("H-1: explicit funding states, safe pre-submit cancel, gated read, and finish-operation failure", async () => {
  // intent_created can be cancelled safely; it cannot be confirmed funded.
  {
    const db = openDb(":memory:");
    const { sdk, state } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-intent-created", status: "active", funded: 0 });
    const nowIso = new Date(CLOCK).toISOString();
    runSql(
      db,
      "INSERT INTO t3_funding_intents (id, agent_did, amount_base_units, approval_gate_id, status, t3_operation_id, reconciliation_note, created_at, updated_at, completed_at) VALUES (?,?,?,?,?,NULL,NULL,?,?,NULL)",
      "intent-created-1",
      AGENT,
      2_000_000,
      "seed-fund-gate",
      "intent_created",
      nowIso,
      nowIso
    );
    assert.throws(
      () =>
        reconcileFundingIntent(deps, {
          agentDid: AGENT,
          action: "confirm_funded",
          note: "cannot confirm unsubmitted"
        }),
      (error: unknown) => error instanceof OnboardingError && error.status === 409
    );
    const cancelled = reconcileFundingIntent(deps, {
      agentDid: AGENT,
      action: "confirm_not_funded",
      note: "crash happened before submit; safe cancel",
      operator: "tester"
    });
    assert.equal(cancelled.status, "failed");
    assert.equal(state.funds, 0);
    db.close();
  }

  // finishOperation DB failure leaves the intent submitted and permanently unresolved.
  {
    const db = openDb(":memory:");
    const { sdk, state } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-finish-fail", status: "active", funded: 0 });
    seedVerifiedProbes(db, AGENT);
    const now = deps.now();
    db.exec(
      "CREATE TRIGGER fail_finish_fund BEFORE UPDATE ON t3_live_operations WHEN OLD.operation = 'fund_agent' AND NEW.status = 'success' BEGIN SELECT RAISE(ABORT, 'simulated finish failure'); END"
    );
    await assert.rejects(
      () =>
        fundLiveAgent(deps, {
          agentDid: AGENT,
          amountBaseUnits: 2_000_000,
          approvalNonce: fundGateFor(db, now, AGENT, 2_000_000).nonce
        }),
      (error: unknown) => {
        const candidate = error as { httpStatus?: number; message?: string };
        return candidate.httpStatus === 503 && /could not be saved/.test(candidate.message ?? "");
      }
    );
    assert.equal(state.funds, 1);
    const intent = listFundingIntents(db)[0];
    assert.equal(intent?.status, "submitted");
    db.exec("DROP TRIGGER fail_finish_fund");
    for (const action of ["confirm_funded", "confirm_not_funded"] as const) {
      assert.throws(
        () =>
          reconcileFundingIntent(deps, {
            agentDid: AGENT,
            action,
            note: "local success persistence failed"
          }),
        (error: unknown) => error instanceof OnboardingError && error.status === 409
      );
    }
    assert.equal(listFundingIntents(db)[0]?.status, "submitted");
    assert.equal(getAgentByDid(db, AGENT)?.funded_base_units, 0);
    db.close();
  }
});

test("H-1: revocation never closes deletion from absence, unclassified, duplicates, or incomplete pages", async () => {
  async function readFor(listAgents: LiveT3Sdk["listAgents"], userId: string) {
    const db = openDb(":memory:");
    const { sdk, state } = fakeLiveSdk();
    sdk.listAgents = listAgents;
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId, status: "revoke_pending" });
    const now = deps.now();
    const gate = makeGate(
      db,
      now,
      "reconcile_revoke",
      AGENT,
      VAULT,
      reconcileRevokeGateParams({ agentDid: AGENT, orgDid: ORG })
    );
    return { db, deps, state, read: await readRevocationReconciliation(deps, { agentDid: AGENT, approvalNonce: gate.nonce }), now };
  }

  // Complete listing with unclassified = 0 and target absent is still not deletion proof.
  {
    const { db, deps, state, read } = await readFor(
      async () => ({ agents: [], nextCursor: null, unclassified: 0 }),
      "u-revoke-absent"
    );
    assert.equal(read.outcome, "absent_unverified");
    assert.equal(read.complete, false);
    assert.match(read.limitations.join(" "), /absence is not authoritative/);
    assert.throws(
      () =>
        reconcileRevocation(deps, {
          agentDid: AGENT,
          reconciliationOperationId: read.operationId,
          action: "confirm_deleted",
          note: "absence is not proof"
        }),
      (error: unknown) => error instanceof OnboardingError && error.status === 409
    );
    const kept = reconcileRevocation(deps, {
      agentDid: AGENT,
      reconciliationOperationId: read.operationId,
      action: "keep_unresolved",
      note: "absence is not deletion proof; manual escalation",
      operator: "tester"
    });
    assert.equal(kept.status, "revoke_pending");
    assert.equal(state.deletes, 0);
    db.close();
  }

  // Unclassified members block any deletion conclusion.
  {
    const { db, read } = await readFor(
      async () => ({ agents: [], nextCursor: null, unclassified: 2 }),
      "u-revoke-unclassified"
    );
    assert.equal(read.outcome, "ambiguous");
    assert.equal(read.complete, false);
    assert.match(read.limitations.join(" "), /unclassified/);
    db.close();
  }

  // Missing unclassified field means "not reported", so listing is ambiguous.
  {
    const { db, read } = await readFor(
      async () => ({ agents: [], nextCursor: null }),
      "u-revoke-not-reported"
    );
    assert.equal(read.outcome, "ambiguous");
    assert.equal(read.complete, false);
    assert.match(read.limitations.join(" "), /did not report/);
    db.close();
  }

  // Duplicate entries make an absence scan ambiguous.
  {
    const db = openDb(":memory:");
    const { sdk } = fakeLiveSdk();
    let page = 0;
    sdk.listAgents = async () => {
      page += 1;
      return page === 1
        ? { agents: [{ did: OTHER_EXISTING, name: "dup" }], nextCursor: "p2", unclassified: 0 }
        : { agents: [{ did: OTHER_EXISTING, name: "dup" }], nextCursor: null, unclassified: 0 };
    };
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-revoke-dup", status: "revoke_pending" });
    const gate = makeGate(
      db,
      deps.now(),
      "reconcile_revoke",
      AGENT,
      VAULT,
      reconcileRevokeGateParams({ agentDid: AGENT, orgDid: ORG })
    );
    const read = await readRevocationReconciliation(deps, { agentDid: AGENT, approvalNonce: gate.nonce });
    assert.equal(read.outcome, "ambiguous");
    assert.match(read.limitations.join(" "), /duplicate/);
    db.close();
  }

  // Incomplete pagination and page-cap exhaustion stay ambiguous.
  {
    const { db, read } = await readFor(
      async () => ({ agents: [], nextCursor: "next-page", unclassified: 0 }),
      "u-revoke-incomplete"
    );
    assert.equal(read.outcome, "ambiguous");
    assert.equal(read.complete, false);
    db.close();
  }
  {
    const { db, read } = await readFor(
      async (input) => ({
        agents: [{ did: `did:t3n:${String(input.cursor ?? "0").padStart(40, "0").slice(0, 40)}`, name: "page" }],
        nextCursor: `${Number(input.cursor ?? 0) + 1}`,
        unclassified: 0
      }),
      "u-revoke-page-cap"
    );
    assert.equal(read.outcome, "ambiguous");
    assert.match(read.limitations.join(" "), /page cap/);
    db.close();
  }

  // Pagination errors fail the read and cannot close the agent.
  {
    const db = openDb(":memory:");
    const { sdk } = fakeLiveSdk();
    sdk.listAgents = async () => {
      throw new Error("listing failed");
    };
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-revoke-list-error", status: "revoke_pending" });
    const gate = makeGate(
      db,
      deps.now(),
      "reconcile_revoke",
      AGENT,
      VAULT,
      reconcileRevokeGateParams({ agentDid: AGENT, orgDid: ORG })
    );
    await assert.rejects(
      () => readRevocationReconciliation(deps, { agentDid: AGENT, approvalNonce: gate.nonce }),
      (error: unknown) => error instanceof Error && /T3 agent-state reconciliation read failed/.test(error.message)
    );
    assert.equal(getAgentByDid(db, AGENT)?.status, "revoke_pending");
    db.close();
  }

  // Existing agent can be recorded as existing but not closed as deleted.
  {
    const { db, deps, read } = await readFor(
      async () => ({ agents: [{ did: AGENT, name: "still-here" }], nextCursor: null, unclassified: 0 }),
      "u-revoke-exists"
    );
    assert.equal(read.outcome, "exists");
    assert.equal(read.complete, true);
    assert.throws(
      () =>
        reconcileRevocation(deps, {
          agentDid: AGENT,
          reconciliationOperationId: read.operationId,
          action: "confirm_deleted",
          note: "wrong conclusion"
        }),
      (error: unknown) => error instanceof OnboardingError && error.status === 409
    );
    const kept = reconcileRevocation(deps, {
      agentDid: AGENT,
      reconciliationOperationId: read.operationId,
      action: "confirm_exists",
      note: "agent still exists in T3",
      operator: "tester"
    });
    assert.equal(kept.status, "revoke_pending");
    db.close();
  }

  // Protected verifier still cannot enter revocation.
  {
    const db = openDb(":memory:");
    const { sdk } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-revoke-verifier", agentDid: VERIFIER, status: "revoke_pending" });
    assert.throws(
      () => reconcileRevocation(deps, {
        agentDid: VERIFIER,
        reconciliationOperationId: "missing",
        action: "keep_unresolved",
        note: "protected"
      }),
      (error: unknown) => error instanceof Error && /protected T3 agent/.test(error.message)
    );
    db.close();
  }
});

test("migration v2 to current preserves data and upgrades funding states; failed migration rolls back", () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  for (const migration of MIGRATIONS.filter((item) => item.version <= 2)) {
    raw.exec(migration.sql);
    raw.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
      migration.version,
      new Date(CLOCK).toISOString()
    );
  }
  const nowIso = new Date(CLOCK).toISOString();
  raw.prepare(
    "INSERT INTO users (id, auth_type, wallet_address, status, created_at, last_login_at) VALUES (?,?,?,?,?,?)"
  ).run("legacy-user", "wallet", `0x${"a".repeat(40)}`, "active", nowIso, nowIso);
  raw.prepare(
    "INSERT INTO agents (agent_did, user_id, org_did, key_id, api_key_ciphertext, key_enc_version, status, label, created_at, revoked_at, t3_backend) VALUES (?,?,?,?,?,?,?,?,?,NULL,?)"
  ).run(AGENT, "legacy-user", ORG, "key", "cipher", "v1", "active", "legacy", nowIso, "live");
  const applied = migrate(raw);
  assert.equal(applied, SCHEMA_VERSION);
  assert.equal(SCHEMA_VERSION, 5);
  const user = raw.prepare("SELECT id FROM users WHERE id = 'legacy-user'").get() as { id: string } | undefined;
  const agent = raw.prepare("SELECT agent_did, funded_base_units FROM agents WHERE agent_did = ?").get(AGENT) as
    | { agent_did: string; funded_base_units: number }
    | undefined;
  assert.equal(user?.id, "legacy-user");
  assert.equal(agent?.agent_did, AGENT);
  assert.equal(agent?.funded_base_units, 0);
  const columns = raw.prepare("PRAGMA table_info(t3_funding_intents)").all() as Array<{ name: string }>;
  assert.ok(columns.some((column) => column.name === "submitted_at"));
  const reconTable = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 't3_reconciliation_reads'").get();
  assert.ok(reconTable);
  // A legacy pending row becomes submitted, so it needs reconciliation instead of auto-cancel.
  raw.prepare(
    "INSERT INTO t3_funding_intents (id, agent_did, amount_base_units, approval_gate_id, status, t3_operation_id, reconciliation_note, created_at, updated_at, completed_at) VALUES (?,?,?,?,?,NULL,NULL,?,?,NULL)"
  ).run("legacy-pending", AGENT, 100, "legacy-gate", "pending", nowIso, nowIso);
  const rawV3 = new DatabaseSync(":memory:");
  rawV3.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  for (const migration of MIGRATIONS.filter((item) => item.version <= 3)) {
    rawV3.exec(migration.sql);
    rawV3.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
      migration.version,
      new Date(CLOCK).toISOString()
    );
  }
  rawV3.prepare(
    "INSERT INTO users (id, auth_type, wallet_address, status, created_at, last_login_at) VALUES (?,?,?,?,?,?)"
  ).run("v3-user", "wallet", `0x${"b".repeat(40)}`, "active", nowIso, nowIso);
  rawV3.prepare(
    "INSERT INTO agents (agent_did, user_id, org_did, key_id, api_key_ciphertext, key_enc_version, status, label, created_at, revoked_at, t3_backend, funded_base_units, provision_attempt_id) VALUES (?,?,?,?,?,?,?,?,?,NULL,?,0,NULL)"
  ).run(AGENT, "v3-user", ORG, "key", "cipher", "v1", "active", "v3", nowIso, "live");
  rawV3.prepare(
    "INSERT INTO t3_funding_intents (id, agent_did, amount_base_units, approval_gate_id, status, t3_operation_id, reconciliation_note, created_at, updated_at, completed_at) VALUES (?,?,?,?,?,NULL,NULL,?,?,NULL)"
  ).run("v3-pending", AGENT, 100, "v3-gate", "pending", nowIso, nowIso);
  migrate(rawV3);
  const migrated = rawV3.prepare("SELECT status FROM t3_funding_intents WHERE id = 'v3-pending'").get() as
    | { status: string }
    | undefined;
  assert.equal(migrated?.status, "submitted");
  raw.close();
  rawV3.close();

  // Failed migration rolls back and keeps the previous version and data.
  const broken = new DatabaseSync(":memory:");
  broken.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  for (const migration of MIGRATIONS.filter((item) => item.version <= 2)) {
    broken.exec(migration.sql);
    broken.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
      migration.version,
      nowIso
    );
  }
  broken.prepare(
    "INSERT INTO users (id, auth_type, wallet_address, status, created_at, last_login_at) VALUES (?,?,?,?,?,?)"
  ).run("rollback-user", "wallet", `0x${"c".repeat(40)}`, "active", nowIso, nowIso);
  assert.throws(() =>
    migrate(broken, [
      ...MIGRATIONS.filter((item) => item.version <= 2),
      { version: 3, sql: "CREATE TABLE should_rollback (id TEXT); THIS IS NOT VALID SQL;" }
    ])
  );
  const maxVersion = broken.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as
    | { version: number | null }
    | undefined;
  assert.equal(maxVersion?.version, 2);
  const rolledBackTable = broken
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'should_rollback'")
    .get();
  assert.equal(rolledBackTable, undefined);
  const keptUser = broken.prepare("SELECT id FROM users WHERE id = 'rollback-user'").get() as
    | { id: string }
    | undefined;
  assert.equal(keptUser?.id, "rollback-user");
  broken.close();
});

test("approval gate consumption is atomic across two SQLite connections", () => {
  const dir = mkdtempSync(join(tmpdir(), "t3-terminal-gate-two-"));
  const path = join(dir, "t3-terminal.sqlite");
  const db1 = openDb(path);
  const db2 = openDb(path);
  try {
    const gate = createApprovalGate(db1, {
      operation: "invoke_check",
      targetDid: AGENT,
      contract: VAULT,
      params: { agentDid: AGENT },
      expiresAt: CLOCK + 60_000,
      now: CLOCK
    });
    consumeApprovalGate(db1, {
      nonce: gate.nonce,
      operation: "invoke_check",
      targetDid: AGENT,
      contract: VAULT,
      params: { agentDid: AGENT },
      now: CLOCK
    });
    assert.throws(
      () =>
        consumeApprovalGate(db2, {
          nonce: gate.nonce,
          operation: "invoke_check",
          targetDid: AGENT,
          contract: VAULT,
          params: { agentDid: AGENT },
          now: CLOCK
        }),
      (error: unknown) => error instanceof ApprovalGateError && error.code === "gate_already_used"
    );
  } finally {
    db1.close();
    db2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C.2.3: submitted/ambiguous funding rejects activity evidence and malformed success evidence", async () => {
  for (const status of ["submitted", "ambiguous"] as const) {
    const db = openDb(":memory:");
    const { sdk } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: `u-${status}-evidence`, status: "active", funded: 0 });
    const nowIso = new Date(CLOCK).toISOString();
    const intentId = `intent-${status}`;
    runSql(
      db,
      "INSERT INTO t3_funding_intents (id, agent_did, amount_base_units, approval_gate_id, status, t3_operation_id, reconciliation_note, created_at, updated_at, completed_at) VALUES (?,?,?,?,?,NULL,NULL,?,?,NULL)",
      intentId,
      AGENT,
      2_000_000,
      `gate-${status}`,
      status,
      nowIso,
      nowIso
    );
    // Fabricated complete read with an empty activity log must not resolve the intent.
    const readOp = `read-${status}`;
    runSql(
      db,
      "INSERT INTO t3_reconciliation_reads (id, operation_id, kind, agent_did, org_did, intent_id, outcome, complete, evidence_hash, evidence_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      `read-row-${status}`,
      readOp,
      "funding",
      AGENT,
      ORG,
      intentId,
      "read_complete",
      1,
      createHash("sha256").update("[]").digest("hex"),
      JSON.stringify({ fromMs: CLOCK - 1000, toMs: CLOCK + 1000, entriesHash: createHash("sha256").update("[]").digest("hex"), entries: [] }),
      nowIso
    );
    for (const action of ["confirm_funded", "confirm_not_funded"] as const) {
      assert.throws(
        () =>
          reconcileFundingIntent(deps, {
            agentDid: AGENT,
            action,
            note: "empty activity log is not evidence",
            reconciliationOperationId: readOp
          }),
        (error: unknown) => error instanceof OnboardingError && error.status === 409
      );
    }
    await assert.rejects(
      () =>
        readFundingReconciliation(deps, {
          agentDid: AGENT,
          intentId,
          fromMs: CLOCK - 1000,
          toMs: CLOCK + 1000,
          approvalNonce: "a".repeat(64)
        }),
      (error: unknown) => error instanceof OnboardingError && error.status === 409
    );
    assert.equal(listFundingIntents(db).find((item) => item.id === intentId)?.status, status);
    db.close();
  }

  // succeeded intent only accepts matching successful SDK operation evidence.
  {
    const db = openDb(":memory:");
    const { sdk } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-succeeded-evidence", status: "active", funded: 0 });
    seedVerifiedProbes(db, AGENT);
    const now = deps.now();
    db.exec(
      "CREATE TRIGGER fail_balance_once BEFORE UPDATE OF funded_base_units ON agents BEGIN SELECT RAISE(ABORT, 'simulated failure'); END"
    );
    await assert.rejects(
      () =>
        fundLiveAgent(deps, {
          agentDid: AGENT,
          amountBaseUnits: 2_000_000,
          approvalNonce: fundGateFor(db, now, AGENT, 2_000_000).nonce
        }),
      (error: unknown) => error instanceof OnboardingError && error.status === 503
    );
    db.exec("DROP TRIGGER fail_balance_once");
    const intent = listFundingIntents(db)[0];
    assert.equal(intent?.status, "succeeded");
    assert.throws(
      () =>
        reconcileFundingIntent(deps, {
          agentDid: AGENT,
          action: "confirm_funded",
          note: "wrong seq",
          seqNo: 78
        }),
      (error: unknown) => error instanceof OnboardingError && error.status === 409
    );
    const opId = getRow<{ t3_operation_id: string }>(
      db,
      "SELECT t3_operation_id FROM t3_funding_intents WHERE id = ?",
      intent?.id as string
    )?.t3_operation_id as string;
    const original = getRow<{ metadata_json: string | null }>(
      db,
      "SELECT metadata_json FROM t3_live_operations WHERE id = ?",
      opId
    )?.metadata_json as string;
    const variants = [
      { ...JSON.parse(original), amountBaseUnits: 1 },
      { ...JSON.parse(original), seqNo: 0 }
    ];
    for (const metadata of variants) {
      runSql(db, "UPDATE t3_live_operations SET metadata_json = ? WHERE id = ?", JSON.stringify(metadata), opId);
      assert.throws(
        () =>
          reconcileFundingIntent(deps, {
            agentDid: AGENT,
            action: "confirm_funded",
            note: "wrong amount or seq evidence"
          }),
        (error: unknown) => error instanceof OnboardingError && error.status === 409
      );
    }
    runSql(db, "UPDATE t3_live_operations SET metadata_json = ? WHERE id = ?", original, opId);
    runSql(db, "UPDATE t3_live_operations SET agent_did = ? WHERE id = ?", OTHER_EXISTING, opId);
    assert.throws(
      () =>
        reconcileFundingIntent(deps, {
          agentDid: AGENT,
          action: "confirm_funded",
          note: "wrong agent evidence"
        }),
      (error: unknown) => error instanceof OnboardingError && error.status === 409
    );
    runSql(db, "UPDATE t3_live_operations SET agent_did = ?, contract = ? WHERE id = ?", AGENT, "other:contract", opId);
    assert.throws(
      () =>
        reconcileFundingIntent(deps, {
          agentDid: AGENT,
          action: "confirm_funded",
          note: "wrong organisation or contract evidence"
        }),
      (error: unknown) => error instanceof OnboardingError && error.status === 409
    );
    assert.equal(getAgentByDid(db, AGENT)?.funded_base_units, 0);
    db.close();
  }
});

test("C.2.3: ambiguous funding survives restart, blocks duplicate funding, and cannot be cancelled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "t3-terminal-fund-restart-"));
  const path = join(dir, "t3-terminal.sqlite");
  try {
    const db1 = openDb(path);
    const { sdk, state } = fakeLiveSdk();
    state.fundError = { message: "network timeout" };
    const deps1 = depsWith(db1, sdk);
    seedAgent(db1, { userId: "u-fund-restart", status: "active", funded: 0 });
    seedVerifiedProbes(db1, AGENT);
    await assert.rejects(() =>
      fundLiveAgent(deps1, {
        agentDid: AGENT,
        amountBaseUnits: 2_000_000,
        approvalNonce: fundGateFor(db1, deps1.now(), AGENT, 2_000_000).nonce
      })
    );
    assert.equal(listFundingIntents(db1)[0]?.status, "ambiguous");
    db1.close();

    const db2 = openDb(path);
    const { sdk: sdk2, state: state2 } = fakeLiveSdk();
    state2.fundError = { message: "network timeout" };
    const deps2 = depsWith(db2, sdk2);
    assert.equal(listFundingIntents(db2)[0]?.status, "ambiguous");
    await assert.rejects(
      () =>
        fundLiveAgent(deps2, {
          agentDid: AGENT,
          amountBaseUnits: 2_000_000,
          approvalNonce: fundGateFor(db2, deps2.now(), AGENT, 2_000_000).nonce
        }),
      (error: unknown) => error instanceof PilotStopError && error.code === "funding_prerequisite_missing"
    );
    assert.equal(state2.funds, 0);
    for (const action of ["confirm_funded", "confirm_not_funded"] as const) {
      assert.throws(
        () =>
          reconcileFundingIntent(deps2, {
            agentDid: AGENT,
            action,
            note: "restart recovery"
          }),
        (error: unknown) => error instanceof OnboardingError && error.status === 409
      );
    }
    assert.equal(listFundingIntents(db2)[0]?.status, "ambiguous");
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C.2.3: activity page sequence order, duplicates, and clock skew are rejected", async () => {
  const db = openDb(":memory:");
  const { sdk, state } = fakeLiveSdk();
  const deps = depsWith(db, sdk);
  seedAgent(db, { userId: "u-activity-seq", status: "active", funded: 0 });
  const now = deps.now();
  state.probeError = { httpStatus: 403, reason: "function_not_delegated" };
  await probeLivePermission(deps, {
    agentDid: AGENT,
    functionName: "store",
    approvalNonce: probeGateFor(db, now, AGENT, "store").nonce
  });
  const operationId = getRow<{ operation_id: string }>(
    db,
    "SELECT operation_id FROM t3_probe_results WHERE agent_did = ? ORDER BY rowid DESC LIMIT 1",
    AGENT
  )?.operation_id as string;
  const entry = (seqNo: number, timestampMs: number) => ({
    seqNo,
    hash: createHash("sha256").update(`entry-${seqNo}`).digest("hex"),
    timestampMs,
    callerType: "agent" as const,
    actor: AGENT,
    onBehalfOf: TENANT,
    org: ORG,
    contract: VAULT,
    functionName: "store" as const,
    outcome: "denied" as const
  });

  // Skewed entry lies inside the approved gate window but outside the operation window.
  state.activityEntries = [entry(900, now + 5_000)];
  {
    const gate = activityGateFor(db, now, AGENT, "store", "denied", now - 10_000, now + 10_000);
    await assert.rejects(
      () =>
        verifyLiveProbeActivity(deps, {
          agentDid: AGENT,
          functionName: "store",
          operationId,
          fromMs: now - 10_000,
          toMs: now + 10_000,
          approvalNonce: gate.nonce
        }),
      (error: unknown) => error instanceof PilotStopError && error.code === "probe_activity_missing"
    );
  }

  // Ascending sequence order inside a page is invalid; fail closed.
  state.activityPages = [{ entries: [entry(900, now), entry(901, now)], nextSeq: null }];
  {
    const gate = activityGateFor(db, now, AGENT, "store", "denied", now - 10_000, now + 10_000);
    await assert.rejects(() =>
      verifyLiveProbeActivity(deps, {
        agentDid: AGENT,
        functionName: "store",
        operationId,
        fromMs: now - 10_000,
        toMs: now + 10_000,
        approvalNonce: gate.nonce
      })
    );
  }

  // Duplicate sequence across pages is invalid; fail closed.
  state.activityReads = 0;
  state.activityPages = [
    { entries: [entry(900, now)], nextSeq: 900 },
    { entries: [entry(900, now)], nextSeq: null }
  ];
  {
    const gate = activityGateFor(db, now, AGENT, "store", "denied", now - 10_000, now + 10_000);
    await assert.rejects(() =>
      verifyLiveProbeActivity(deps, {
        agentDid: AGENT,
        functionName: "store",
        operationId,
        fromMs: now - 10_000,
        toMs: now + 10_000,
        approvalNonce: gate.nonce
      })
    );
  }

  // Gate-bound window parameters cannot be changed after approval.
  {
    state.activityEntries = [entry(900, now)];
    const gate = activityGateFor(db, now, AGENT, "store", "denied", now - 10_000, now + 10_000);
    await assert.rejects(() =>
      verifyLiveProbeActivity(deps, {
        agentDid: AGENT,
        functionName: "store",
        operationId,
        fromMs: now - 20_000,
        toMs: now + 20_000,
        approvalNonce: gate.nonce
      })
    );
  }
  db.close();
});

// ---------------------------------------------------------------------------
// Stage C.2.5 regression tests (F-1, F-3, F-4). All T3 calls are faked.
// ---------------------------------------------------------------------------

function seedDeniedProbesWithoutActivity(db: ReturnType<typeof openDb>, agentDid: string) {
  for (const functionName of ["store", "forget"] as const) {
    runSql(
      db,
      "INSERT INTO t3_probe_results (id, agent_did, function_name, outcome, http_status, reason, activity_verified, approval_gate_id, operation_id, created_at) VALUES (?,?,?,?,?,?,0,?,?,?)",
      randomUUID(),
      agentDid,
      functionName,
      "confirmed_denied",
      403,
      "function_not_delegated",
      `seed-gate-${functionName}`,
      `seed-op-${functionName}`,
      new Date(CLOCK).toISOString()
    );
  }
}

test("C.2.5 F-1: two SQLite connections racing past the precheck reserve funding exactly once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "t3-terminal-c25-race-"));
  const path = join(dir, "t3-terminal.sqlite");
  const db1 = openDb(path);
  const db2 = openDb(path);
  try {
    const shared = fakeLiveSdk();
    shared.state.fundDelayMs = 25;
    const deps1 = depsWith(db1, shared.sdk);
    const deps2 = depsWith(db2, shared.sdk);
    seedAgent(db1, { userId: "u-c25-race", status: "active", funded: 0 });
    seedVerifiedProbes(db1, AGENT);
    const g1 = fundGateFor(db1, deps1.now(), AGENT, 2_000_000);
    const g2 = fundGateFor(db2, deps2.now(), AGENT, 2_000_000);
    // Both prechecks pass before either reservation exists.
    const results = await Promise.allSettled([
      fundLiveAgent(deps1, { agentDid: AGENT, amountBaseUnits: 2_000_000, approvalNonce: g1.nonce }),
      fundLiveAgent(deps2, { agentDid: AGENT, amountBaseUnits: 2_000_000, approvalNonce: g2.nonce })
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(shared.state.funds, 1);
    assert.equal(shared.calls.filter((call) => call === "fundAgent").length, 1);
    const intents = listFundingIntents(db2);
    assert.equal(intents.length, 1);
    assert.equal(intents[0]?.status, "completed");
  } finally {
    db1.close();
    db2.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("C.2.5 F-1: a precheck that passed before another process completed funding cannot submit a second transfer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "t3-terminal-c25-stale-"));
  const path = join(dir, "t3-terminal.sqlite");
  const db1 = openDb(path);
  const db2 = openDb(path);
  try {
    const shared = fakeLiveSdk();
    const deps1 = depsWith(db1, shared.sdk);
    const deps2 = depsWith(db2, shared.sdk);
    seedAgent(db1, { userId: "u-c25-stale", status: "active", funded: 0 });
    seedVerifiedProbes(db1, AGENT);
    const g2 = fundGateFor(db2, deps2.now(), AGENT, 2_000_000);
    // Process A completes funding end to end.
    const funded = await fundLiveAgent(deps1, {
      agentDid: AGENT,
      amountBaseUnits: 2_000_000,
      approvalNonce: fundGateFor(db1, deps1.now(), AGENT, 2_000_000).nonce
    });
    assert.equal(funded.ledgerVerification, "unverified");
    // Process B already passed its precheck: call the live client directly.
    await assert.rejects(
      () => deps2.t3.fundAgent!({ agentDid: AGENT, amountBaseUnits: 2_000_000, fromOrg: ORG, approvalNonce: g2.nonce }),
      (error: unknown) => (error as { reason?: string }).reason === "funding_intent_unresolved"
    );
    assert.equal(shared.state.funds, 1);
    // The failed reservation rolled back: B's gate is unconsumed and no second intent exists.
    assert.equal(getApprovalGate(db2, g2.gateId)?.state, "approved");
    assert.equal(listFundingIntents(db2).length, 1);
    // A completed intent also blocks even if the local balance were reset.
    runSql(db2, "UPDATE agents SET funded_base_units = 0 WHERE agent_did = ?", AGENT);
    await assert.rejects(
      () => deps2.t3.fundAgent!({ agentDid: AGENT, amountBaseUnits: 2_000_000, fromOrg: ORG, approvalNonce: g2.nonce }),
      (error: unknown) => /completed/.test((error as Error).message)
    );
    // The database itself refuses a second non-failed intent.
    assert.throws(() =>
      runSql(
        db2,
        "INSERT INTO t3_funding_intents (id, agent_did, amount_base_units, approval_gate_id, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
        "manual-dup",
        AGENT,
        2_000_000,
        "manual-gate",
        "intent_created",
        new Date(CLOCK).toISOString(),
        new Date(CLOCK).toISOString()
      )
    );
    assert.equal(shared.state.funds, 1);
  } finally {
    db1.close();
    db2.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("C.2.5 F-1: interruption before or after T3 submission leaves a non-retryable intent that survives restart", async () => {
  for (const interruption of ["before_submit", "after_submit"] as const) {
    const dir = mkdtempSync(join(tmpdir(), `t3-terminal-c25-${interruption}-`));
    const path = join(dir, "t3-terminal.sqlite");
    try {
      const db1 = openDb(path);
      const first = fakeLiveSdk();
      const deps1 = depsWith(db1, first.sdk);
      seedAgent(db1, { userId: `u-c25-${interruption}`, status: "active", funded: 0 });
      seedVerifiedProbes(db1, AGENT);
      if (interruption === "before_submit") {
        // Crash between reservation and the T3 call: the submit transition never commits.
        db1.exec(
          "CREATE TRIGGER c25_crash_before_submit BEFORE UPDATE ON t3_funding_intents WHEN NEW.status = 'submitted' BEGIN SELECT RAISE(ABORT, 'simulated crash'); END"
        );
      } else {
        // Crash after submission: T3 call outcome never returns.
        first.state.fundError = { message: "process killed mid-request" };
      }
      await assert.rejects(() =>
        fundLiveAgent(deps1, {
          agentDid: AGENT,
          amountBaseUnits: 2_000_000,
          approvalNonce: fundGateFor(db1, deps1.now(), AGENT, 2_000_000).nonce
        })
      );
      const expected = interruption === "before_submit" ? "intent_created" : "ambiguous";
      assert.equal(listFundingIntents(db1)[0]?.status, expected);
      assert.equal(first.state.funds, 0);
      assert.equal(
        first.calls.filter((call) => call === "fundAgent").length,
        interruption === "before_submit" ? 0 : 1
      );
      db1.close();

      // Restart with a fresh connection and a healthy SDK.
      const db2 = openDb(path);
      const second = fakeLiveSdk();
      const deps2 = depsWith(db2, second.sdk);
      assert.equal(listFundingIntents(db2)[0]?.status, expected);
      await assert.rejects(
        () =>
          fundLiveAgent(deps2, {
            agentDid: AGENT,
            amountBaseUnits: 2_000_000,
            approvalNonce: fundGateFor(db2, deps2.now(), AGENT, 2_000_000).nonce
          }),
        (error: unknown) => error instanceof PilotStopError && error.code === "funding_prerequisite_missing"
      );
      // Bypassing the precheck still cannot reserve: no T3 call is made.
      await assert.rejects(
        () =>
          deps2.t3.fundAgent!({
            agentDid: AGENT,
            amountBaseUnits: 2_000_000,
            fromOrg: ORG,
            approvalNonce: fundGateFor(db2, deps2.now(), AGENT, 2_000_000).nonce
          }),
        (error: unknown) => (error as { reason?: string }).reason === "funding_intent_unresolved"
      );
      assert.equal(second.calls.includes("fundAgent"), false);
      assert.equal(second.state.funds, 0);
      assert.equal(listFundingIntents(db2).length, 1);
      db2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

test("C.2.5 F-1: no T3 call when the reservation is refused for agent state", async () => {
  for (const seed of [
    { status: "revoke_pending" as const, funded: 0 },
    { status: "active" as const, funded: 2_000_000 },
    { status: "active" as const, funded: 0, backend: "mock" as const }
  ]) {
    const db = openDb(":memory:");
    const { sdk, state, calls } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-c25-refused", ...seed });
    const gate = fundGateFor(db, deps.now(), AGENT, 2_000_000);
    await assert.rejects(
      () => deps.t3.fundAgent!({ agentDid: AGENT, amountBaseUnits: 2_000_000, fromOrg: ORG, approvalNonce: gate.nonce }),
      (error: unknown) => (error as { reason?: string }).reason === "funding_intent_unresolved"
    );
    assert.equal(calls.includes("fundAgent"), false);
    assert.equal(state.funds, 0);
    assert.equal(listFundingIntents(db).length, 0);
    assert.equal(getApprovalGate(db, gate.gateId)?.state, "approved");
    db.close();
  }
});

test("C.2.5 F-3: activity verification is not a funding prerequisite; a direct 403 denial still is", async () => {
  // Confirmed denials with activity_verified = 0 are enough.
  {
    const db = openDb(":memory:");
    const { sdk, state } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-c25-activity", status: "active", funded: 0 });
    seedDeniedProbesWithoutActivity(db, AGENT);
    const funded = await fundLiveAgent(deps, {
      agentDid: AGENT,
      amountBaseUnits: 2_000_000,
      approvalNonce: fundGateFor(db, deps.now(), AGENT, 2_000_000).nonce
    });
    assert.equal(state.funds, 1);
    assert.equal(state.activityReads, 0);
    // F-4: SDK success is recorded as unverified, never as a verified ledger transfer.
    assert.equal(funded.ledgerVerification, "unverified");
    const auditRow = getRow<{ details_json: string }>(
      db,
      "SELECT details_json FROM audit_log WHERE action = 'agent_funded' ORDER BY rowid DESC LIMIT 1"
    );
    assert.match(auditRow?.details_json ?? "", /"ledgerVerification":"unverified"/);
    db.close();
  }
  // Without a confirmed denial, funding stays blocked.
  {
    const db = openDb(":memory:");
    const { sdk, state } = fakeLiveSdk();
    const deps = depsWith(db, sdk);
    seedAgent(db, { userId: "u-c25-nodenial", status: "active", funded: 0 });
    await assert.rejects(
      () =>
        fundLiveAgent(deps, {
          agentDid: AGENT,
          amountBaseUnits: 2_000_000,
          approvalNonce: fundGateFor(db, deps.now(), AGENT, 2_000_000).nonce
        }),
      (error: unknown) => error instanceof PilotStopError && error.code === "funding_prerequisite_missing"
    );
    assert.equal(state.funds, 0);
    db.close();
  }
});
