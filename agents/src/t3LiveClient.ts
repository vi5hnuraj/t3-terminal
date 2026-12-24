import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  classifyProbeError,
  classifyProbeSuccess,
  type LiveT3Sdk,
  type LiveProbeResult
} from "@t3-terminal/t3";
import {
  consumeApprovalGate,
  consumeApprovalGateInTransaction,
  paramsHash,
  type LiveOperation
} from "./approvalGate.js";
import { getRow, runSql, tx } from "./db.js";
import {
  buildCheckGrant,
  VAULT_GRANT_VERSION_REQ,
  type DelegationDocument
} from "./delegation.js";
import { createDefaultLiveT3Sdk } from "./t3LiveSdk.js";
import {
  unknownCredit,
  type T3ActivityEntry,
  type T3Client,
  type T3ClientError,
  type T3LiveProbeResult
} from "./t3Client.js";

class FundingReservationRefused extends Error {}

/**
 * Funding eligibility checked inside the reservation transaction. Returns a
 * refusal message, or null when the agent may be funded. Activity logs are
 * never consulted: they are correlation evidence only.
 */
export function fundingReservationRefusal(db: DatabaseSync, agentDid: string): string | null {
  const agent = getRow<{ status: string; funded_base_units: number; t3_backend: string }>(
    db,
    "SELECT status, funded_base_units, t3_backend FROM agents WHERE agent_did = ?",
    agentDid
  );
  if (!agent) return "funding reservation refused: no local agent record";
  if (agent.t3_backend !== "live") return "funding reservation refused: agent is not a live T3 agent";
  if (agent.status !== "active") {
    return `funding reservation refused: agent status is ${agent.status}, not active`;
  }
  if (Number(agent.funded_base_units ?? 0) !== 0) {
    return "funding reservation refused: agent is already recorded as funded";
  }
  const existing = getRow<{ id: string; status: string }>(
    db,
    "SELECT id, status FROM t3_funding_intents WHERE agent_did = ? AND status <> 'failed' ORDER BY rowid DESC LIMIT 1",
    agentDid
  );
  if (existing) {
    return `funding reservation refused: funding intent ${existing.id} is ${existing.status}; completed or unresolved funding blocks another attempt`;
  }
  return null;
}

export type LiveT3ClientConfig = {
  tenantDid: string;
  orgDid: string;
  vaultContract: string;
  vaultVersion: string;
};

export type LiveT3ClientOptions = {
  db: DatabaseSync;
  config: LiveT3ClientConfig;
  now: () => number;
  sdk?: LiveT3Sdk;
};

export function createAgentGateParams(input: { name: string; userIdHash: string; orgDid: string }) {
  return { name: input.name, userIdHash: input.userIdHash, orgDid: input.orgDid, backend: "live" as const };
}

export function grantCheckGateParams(input: {
  agentDid: string;
  contractId: string;
  versionReq: string;
  beforeDocumentHash: string;
}) {
  return {
    agentDid: input.agentDid,
    contractId: input.contractId,
    versionReq: input.versionReq,
    grant: buildCheckGrant({
      agentDid: input.agentDid,
      contractId: input.contractId,
      versionReq: input.versionReq
    }),
    beforeDocumentHash: input.beforeDocumentHash
  };
}

export function readDelegationGateParams(input: { purpose: string; agentDid?: string }) {
  return {
    purpose: input.purpose,
    ...(input.agentDid ? { agentDid: input.agentDid } : {})
  };
}

export function probeGateParams(input: {
  agentDid: string;
  functionName: "store" | "forget";
  input: Record<string, unknown>;
  piiDid: string;
}) {
  return {
    agentDid: input.agentDid,
    functionName: input.functionName,
    input: input.input,
    piiDid: input.piiDid
  };
}

export function fundGateParams(input: { agentDid: string; amountBaseUnits: number; fromOrg: string }) {
  return {
    agentDid: input.agentDid,
    amountBaseUnits: input.amountBaseUnits,
    fromOrg: input.fromOrg
  };
}

export function invokeCheckGateParams(input: {
  agentDid: string;
  contractId: string;
  versionReq: string;
  rules: Record<string, unknown>;
  piiDid: string;
}) {
  return {
    agentDid: input.agentDid,
    contractId: input.contractId,
    versionReq: input.versionReq,
    functionName: "check" as const,
    piiDid: input.piiDid,
    rules: input.rules
  };
}

function assertActivityWindow(fromMs: unknown, toMs: unknown): asserts fromMs is number {
  if (
    typeof fromMs !== "number" ||
    typeof toMs !== "number" ||
    !Number.isFinite(fromMs) ||
    !Number.isFinite(toMs) ||
    fromMs < 0 ||
    fromMs >= toMs
  ) {
    throw liveClientError(
      "activity reads require finite fromMs and toMs with fromMs < toMs",
      "invalid_activity_window",
      400
    );
  }
}

export function readActivityGateParams(input: {
  agentDid: string;
  functionName?: string;
  outcome?: "success" | "denied" | "error";
  fromMs: number;
  toMs: number;
  beforeSeq?: number;
  limit?: number;
}) {
  return {
    agentDid: input.agentDid,
    ...(input.functionName ? { functionName: input.functionName } : {}),
    ...(input.outcome ? { outcome: input.outcome } : {}),
    fromMs: input.fromMs,
    toMs: input.toMs,
    ...(input.beforeSeq !== undefined ? { beforeSeq: input.beforeSeq } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {})
  };
}

export function revokeAgentGateParams(input: { orgDid: string; agentDid: string }) {
  return { orgDid: input.orgDid, agentDid: input.agentDid };
}

export function sessionInitGateParams(input: { tenantDid: string }) {
  return { tenantDid: input.tenantDid };
}

export function readContractVersionGateParams(input: {
  contractName: string;
  agentDid?: string;
  provisionAttemptId?: string;
}) {
  return {
    contractName: input.contractName,
    ...(input.agentDid ? { agentDid: input.agentDid } : {}),
    ...(input.provisionAttemptId ? { provisionAttemptId: input.provisionAttemptId } : {})
  };
}

export function listAgentsGateParams(input: { orgDid: string; cursor?: string; limit?: number }) {
  return {
    orgDid: input.orgDid,
    ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {})
  };
}

export function verifyGrantGateParams(input: {
  agentDid: string;
  beforeSnapshotId: string;
  afterSnapshotId: string;
  beforeDocumentHash: string;
  afterDocumentHash: string;
  grantOperationId: string;
}) {
  return input;
}

export function reconcileFundingGateParams(input: {
  agentDid: string;
  intentId: string;
  amountBaseUnits: number;
  fromMs: number;
  toMs: number;
}) {
  return input;
}

export function reconcileRevokeGateParams(input: { agentDid: string; orgDid: string }) {
  return { agentDid: input.agentDid, orgDid: input.orgDid };
}

export function liveClientError(
  message: string,
  reason: string,
  httpStatus = 403
): T3ClientError {
  const error = new Error(message) as T3ClientError;
  error.httpStatus = httpStatus;
  error.reason = reason;
  error.credit = unknownCredit();
  error.safe = true;
  return error;
}

function normalizeDelegationDocument(document: DelegationDocument): DelegationDocument {
  const candidate = (document ?? {}) as Partial<DelegationDocument>;
  return {
    ...candidate,
    grants: Array.isArray(candidate.grants) ? candidate.grants : [],
    discover_dids: Array.isArray(candidate.discover_dids) ? candidate.discover_dids : []
  };
}

function mapActivityEntry(entry: {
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
}): T3ActivityEntry {
  return {
    seqNo: entry.seqNo,
    hash: entry.hash,
    timestampMs: entry.timestampMs,
    callerType: entry.callerType,
    actor: entry.actor,
    onBehalfOf: entry.onBehalfOf,
    org: entry.org,
    contract: entry.contract,
    functionName: entry.functionName,
    outcome: entry.outcome
  };
}

export function createLiveT3Client(options: LiveT3ClientOptions): T3Client {
  const { db, config, now } = options;
  let sdkPromise: Promise<LiveT3Sdk> | undefined;
  const getSdk = (): Promise<LiveT3Sdk> => {
    if (!sdkPromise) {
      sdkPromise = options.sdk
        ? Promise.resolve(options.sdk)
        : createDefaultLiveT3Sdk(config);
    }
    return sdkPromise;
  };

  const validateActivityPage = (
    rawEntries: unknown,
    cursor: number | undefined,
    seen: Set<number> | null
  ): T3ActivityEntry[] => {
    if (!Array.isArray(rawEntries)) throw new Error("invalid activity page: entries is not an array");
    const out: T3ActivityEntry[] = [];
    let previous = Number.POSITIVE_INFINITY;
    for (const raw of rawEntries) {
      const entry = mapActivityEntry(raw as Parameters<typeof mapActivityEntry>[0]);
      if (!Number.isSafeInteger(entry.seqNo) || entry.seqNo <= 0) {
        throw new Error("invalid activity page: sequence number is not a positive integer");
      }
      if (!/^[0-9a-f]{64}$/i.test(entry.hash)) {
        throw new Error("invalid activity page: hash is not 64 hex characters");
      }
      if (!Number.isFinite(entry.timestampMs) || entry.timestampMs < 0) {
        throw new Error("invalid activity page: timestamp is not valid");
      }
      if (cursor !== undefined && entry.seqNo > cursor) {
        throw new Error("invalid activity page: entry sequence is above the requested cursor");
      }
      if (entry.seqNo >= previous) {
        throw new Error("invalid activity page: entries are not in descending sequence order");
      }
      if (seen?.has(entry.seqNo)) {
        throw new Error("invalid activity page: duplicate sequence number across pages");
      }
      seen?.add(entry.seqNo);
      previous = entry.seqNo;
      out.push(entry);
    }
    return out;
  };
  const validateNextSeq = (nextSeq: unknown, cursor: number | undefined): number | null => {
    if (nextSeq === null) return null;
    if (!Number.isSafeInteger(nextSeq) || (nextSeq as number) <= 0) {
      throw new Error("invalid activity page: next sequence cursor is not a positive integer");
    }
    if (cursor !== undefined && (nextSeq as number) >= cursor) {
      throw new Error("invalid activity page: next cursor does not move downward");
    }
    return nextSeq as number;
  };
  const readActivityAll = async (
    sdk: LiveT3Sdk,
    input: {
      agentDid: string;
      functionName?: string;
      outcome?: "success" | "denied" | "error";
      fromMs: number;
      toMs: number;
      beforeSeq?: number;
      limit?: number;
      paginate?: boolean;
    }
  ): Promise<{ entries: T3ActivityEntry[]; nextSeq: number | null }> => {
    const callPage = (cursor: number | undefined) =>
      sdk.getActivityLog({
        did: input.agentDid,
        ...(input.functionName ? { functionName: input.functionName } : {}),
        ...(input.outcome ? { outcome: input.outcome } : {}),
        fromMs: input.fromMs,
        toMs: input.toMs,
        ...(cursor !== undefined ? { beforeSeq: cursor } : {}),
        limit: input.limit ?? 100
      });
    if (!input.paginate) {
      const page = await callPage(input.beforeSeq);
      const entries = validateActivityPage(page.entries, input.beforeSeq, null);
      return { entries, nextSeq: validateNextSeq(page.nextSeq, input.beforeSeq) };
    }
    const entries: T3ActivityEntry[] = [];
    const seen = new Set<number>();
    let cursor = input.beforeSeq;
    let nextSeq: number | null = null;
    let maxPages = 20;
    for (;;) {
      const page = await callPage(cursor);
      entries.push(...validateActivityPage(page.entries, cursor, seen));
      nextSeq = validateNextSeq(page.nextSeq, cursor);
      if (nextSeq === null) break;
      cursor = nextSeq;
      maxPages -= 1;
      if (maxPages <= 0) break;
    }
    return { entries, nextSeq };
  };

  const insertOperation = (input: {
    id: string;
    operation: LiveOperation;
    targetDid: string;
    contract: string;
    gateId: string;
    params: unknown;
    agentDid?: string;
    userId?: string;
  }): void => {
    runSql(
      db,
      "INSERT INTO t3_live_operations (id, user_id, agent_did, operation, target_did, contract, params_hash, approval_gate_id, status, credit_source, credit_delta, started_at) VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?)",
      input.id,
      input.userId ?? null,
      input.agentDid ?? null,
      input.operation,
      input.targetDid,
      input.contract,
      paramsHash(input.params),
      input.gateId,
      "pending",
      "unknown",
      new Date(now()).toISOString()
    );
  };

  const startOperation = (input: {
    operation: LiveOperation;
    targetDid: string;
    contract: string;
    gateId: string;
    params: unknown;
    agentDid?: string;
    userId?: string;
  }): string => {
    const id = randomUUID();
    insertOperation({ id, ...input });
    return id;
  };

  const finishOperation = (
    id: string,
    input: {
      status: "success" | "failed";
      outcome: string;
      errorStatus?: number | null;
      errorReason?: string | null;
      httpStatus?: number | null;
      reason?: string | null;
      activitySeqNo?: number | null;
      activityHash?: string | null;
      actor?: string | null;
      onBehalfOf?: string | null;
      callerType?: string | null;
      functionName?: string | null;
      activityOutcome?: string | null;
      metadata?: Record<string, unknown>;
    }
  ): void => {
    runSql(
      db,
      "UPDATE t3_live_operations SET status = ?, outcome = ?, error_status = ?, error_reason = ?, http_status = ?, reason = ?, t3_activity_seq_no = ?, t3_activity_hash = ?, t3_actor = ?, t3_on_behalf_of = ?, t3_caller_type = ?, t3_function = ?, t3_outcome = ?, credit_source = 'unknown', credit_delta = NULL, metadata_json = ?, finished_at = ? WHERE id = ?",
      input.status,
      input.outcome,
      input.errorStatus ?? null,
      input.errorReason ?? null,
      input.httpStatus ?? null,
      input.reason ?? null,
      input.activitySeqNo ?? null,
      input.activityHash ?? null,
      input.actor ?? null,
      input.onBehalfOf ?? null,
      input.callerType ?? null,
      input.functionName ?? null,
      input.activityOutcome ?? null,
      input.metadata ? JSON.stringify(input.metadata) : null,
      new Date(now()).toISOString(),
      id
    );
  };

  const gate = (input: {
    nonce: string | undefined;
    operation: LiveOperation;
    targetDid: string;
    contract: string;
    params: unknown;
  }) => {
    if (!input.nonce) {
      throw liveClientError("approval nonce is required for a live T3 call", "approval_gate_required");
    }
    try {
      return consumeApprovalGate(db, {
        nonce: input.nonce,
        operation: input.operation,
        targetDid: input.targetDid,
        contract: input.contract,
        params: input.params,
        now: now()
      });
    } catch (error) {
      throw liveClientError(
        error instanceof Error ? error.message : "approval gate rejected",
        "approval_gate_rejected",
        403
      );
    }
  };

  const errorDetails = (error: unknown, prefix: string): { status: number | null; reason: string } => {
    const candidate = error as Partial<T3ClientError> & { status?: number };
    const status =
      typeof candidate.httpStatus === "number"
        ? candidate.httpStatus
        : typeof candidate.status === "number"
          ? candidate.status
          : null;
    const reason =
      typeof candidate.reason === "string" && candidate.reason.length <= 200
        ? candidate.reason
        : error instanceof Error && error.message
          ? error.message.slice(0, 200)
          : `${prefix}: T3 live operation failed`;
    return { status, reason };
  };

  const fail = (operationId: string, error: unknown, prefix: string): never => {
    const { status, reason } = errorDetails(error, prefix);
    finishOperation(operationId, {
      status: "failed",
      outcome: "error",
      errorStatus: status,
      errorReason: reason,
      httpStatus: status,
      reason
    });
    throw liveClientError(`${prefix}: ${reason}`, reason, status ?? 502);
  };

  /**
   * Record a successful live T3 outcome. A local persistence failure after T3
   * success must never be reported as a T3 failure: it throws a reconciliation
   * error instead so callers do not retry an operation that already happened.
   */
  const finishSuccessOrReconcile = (
    operationId: string,
    input: Parameters<typeof finishOperation>[1],
    extra?: () => void
  ): void => {
    try {
      tx(db, () => {
        finishOperation(operationId, input);
        extra?.();
      });
    } catch {
      throw liveClientError(
        "T3 operation succeeded but the local record could not be saved; operator reconciliation is required and no automatic retry is allowed",
        "operation_persistence_failed",
        503
      );
    }
  };

  return {
    kind: "live",

    async initializeSession(input) {
      const params = sessionInitGateParams({ tenantDid: config.tenantDid });
      const consumed = gate({
        nonce: input.approvalNonce,
        operation: "session_init",
        targetDid: config.tenantDid,
        contract: "",
        params
      });
      const opId = startOperation({
        operation: "session_init",
        targetDid: config.tenantDid,
        contract: "",
        gateId: consumed.gateId,
        params
      });
      try {
        const sdk = await getSdk();
        await sdk.initAdminSession();
      } catch (error) {
        return fail(opId, error, "T3 admin session init failed");
      }
      finishSuccessOrReconcile(opId, { status: "success", outcome: "success" });
      return { credit: unknownCredit() };
    },

    async readContractVersion(input) {
      const params = readContractVersionGateParams({
        contractName: input.contractName,
        ...(input.agentDid ? { agentDid: input.agentDid } : {}),
        ...(input.provisionAttemptId ? { provisionAttemptId: input.provisionAttemptId } : {})
      });
      const consumed = gate({
        nonce: input.approvalNonce,
        operation: "read_contract_version",
        targetDid: config.tenantDid,
        contract: input.contractName,
        params
      });
      const opId = startOperation({
        operation: "read_contract_version",
        targetDid: config.tenantDid,
        contract: input.contractName,
        gateId: consumed.gateId,
        params,
        ...(input.agentDid ? { agentDid: input.agentDid } : {})
      });
      let version: string;
      try {
        const sdk = await getSdk();
        version = await sdk.getContractVersion(input.contractName);
      } catch (error) {
        return fail(opId, error, "T3 contract version read failed");
      }
      finishSuccessOrReconcile(opId, {
        status: "success",
        outcome: "success",
        metadata: { version, contractName: input.contractName }
      });
      return { version, credit: unknownCredit(), operationId: opId, approvalGateId: consumed.gateId };
    },

    async readBalance(input) {
      const params = {};
      const consumed = gate({
        nonce: input.approvalNonce,
        operation: "read_balance",
        targetDid: config.tenantDid,
        contract: "",
        params
      });
      const opId = startOperation({
        operation: "read_balance",
        targetDid: config.tenantDid,
        contract: "",
        gateId: consumed.gateId,
        params
      });
      let available: number;
      try {
        const sdk = await getSdk();
        available = await sdk.getBalance();
      } catch (error) {
        return fail(opId, error, "T3 balance read failed");
      }
      finishSuccessOrReconcile(opId, { status: "success", outcome: "success" });
      return { available, credit: unknownCredit() };
    },

    async listAgentsPage(input) {
      const params = listAgentsGateParams(input);
      const consumed = gate({
        nonce: input.approvalNonce,
        operation: "list_agents",
        targetDid: input.orgDid,
        contract: "",
        params
      });
      const opId = startOperation({
        operation: "list_agents",
        targetDid: input.orgDid,
        contract: "",
        gateId: consumed.gateId,
        params
      });
      let page: {
        agents: Array<{ did: string; name: string }>;
        nextCursor: string | null;
        unclassified: number | null;
      };
      try {
        const sdk = await getSdk();
        const raw = await sdk.listAgents(input);
        page = {
          agents: raw.agents,
          nextCursor: raw.nextCursor,
          unclassified: typeof raw.unclassified === "number" ? raw.unclassified : null
        };
      } catch (error) {
        return fail(opId, error, "T3 agent list failed");
      }
      finishSuccessOrReconcile(opId, { status: "success", outcome: "success" });
      return { ...page, credit: unknownCredit() };
    },

    async readDelegationDocument(input) {
      const params = readDelegationGateParams({
        purpose: input.purpose,
        ...(input.agentDid ? { agentDid: input.agentDid } : {})
      });
      const consumed = gate({
        nonce: input.approvalNonce,
        operation: "read_delegation",
        targetDid: config.tenantDid,
        contract: config.vaultContract,
        params
      });
      const opId = startOperation({
        operation: "read_delegation",
        targetDid: config.tenantDid,
        contract: config.vaultContract,
        gateId: consumed.gateId,
        params,
        ...(input.agentDid ? { agentDid: input.agentDid } : {})
      });
      let document: DelegationDocument;
      try {
        const sdk = await getSdk();
        document = normalizeDelegationDocument((await sdk.readDelegation()) as DelegationDocument);
      } catch (error) {
        return fail(opId, error, "T3 delegation read failed");
      }
      finishSuccessOrReconcile(opId, { status: "success", outcome: "success" });
      return { document, credit: unknownCredit(), operationId: opId };
    },

    async createAgent(input) {
      if (!input.approvalNonce) {
        throw liveClientError("approval nonce is required for a live T3 call", "approval_gate_required");
      }
      const params = createAgentGateParams({
        name: input.name,
        userIdHash: input.userIdHash,
        orgDid: config.orgDid
      });
      const consumed = gate({
        nonce: input.approvalNonce,
        operation: "create_agent",
        targetDid: config.orgDid,
        contract: "",
        params
      });
      const opId = startOperation({
        operation: "create_agent",
        targetDid: config.orgDid,
        contract: "",
        gateId: consumed.gateId,
        params,
        userId: input.userIdHash
      });
      let created: { agentDid: string; apiKey: string; keyId: string };
      try {
        const sdk = await getSdk();
        created = await sdk.createAgent({ orgDid: config.orgDid, name: input.name });
      } catch (error) {
        return fail(opId, error, "T3 agent creation failed");
      }
      finishSuccessOrReconcile(opId, {
        status: "success",
        outcome: "success",
        actor: created.agentDid,
        metadata: { keyId: created.keyId }
      });
      return {
        agent: created,
        credit: unknownCredit("live T3 create: credit usage not attributed"),
        operationId: opId,
        approvalGateId: consumed.gateId
      };
    },

    async grantCheck(input) {
      if (!input.approvalNonce) {
        throw liveClientError("approval nonce is required for a live T3 call", "approval_gate_required");
      }
      if (!input.beforeDocumentHash) {
        throw liveClientError(
          "a pre-grant delegation snapshot hash is required",
          "delegation_before_snapshot_required",
          409
        );
      }
      const versionReq = config.vaultVersion || VAULT_GRANT_VERSION_REQ;
      const params = grantCheckGateParams({
        agentDid: input.agentDid,
        contractId: config.vaultContract,
        versionReq,
        beforeDocumentHash: input.beforeDocumentHash
      });
      const consumed = gate({
        nonce: input.approvalNonce,
        operation: "grant_check",
        targetDid: input.agentDid,
        contract: config.vaultContract,
        params
      });
      const opId = startOperation({
        operation: "grant_check",
        targetDid: input.agentDid,
        contract: config.vaultContract,
        gateId: consumed.gateId,
        params,
        agentDid: input.agentDid
      });
      let result: { preservedRows?: string[] };
      try {
        const sdk = await getSdk();
        const grant = buildCheckGrant({
          agentDid: input.agentDid,
          contractId: config.vaultContract,
          versionReq
        });
        result = await sdk.updateDelegation(grant);
      } catch (error) {
        return fail(opId, error, "T3 check grant failed");
      }
      finishSuccessOrReconcile(opId, {
        status: "success",
        outcome: "success",
        metadata: { preservedRows: result.preservedRows ?? [] }
      });
      return {
        credit: unknownCredit(),
        preservedRows: result.preservedRows,
        operationId: opId,
        approvalGateId: consumed.gateId
      };
    },

    async probePermission(input) {
      const functionName = input.functionName;
      const operation: LiveOperation = functionName === "store" ? "probe_store" : "probe_forget";
      if (!input.apiKey) {
        throw liveClientError("agent API key is required for a live probe", "missing_agent_key", 409);
      }
      const params = probeGateParams({
        agentDid: input.agentDid,
        functionName,
        input: input.input,
        piiDid: config.tenantDid
      });
      const consumed = gate({
        nonce: input.approvalNonce,
        operation,
        targetDid: input.agentDid,
        contract: config.vaultContract,
        params
      });
      const opId = startOperation({
        operation,
        targetDid: input.agentDid,
        contract: config.vaultContract,
        gateId: consumed.gateId,
        params,
        agentDid: input.agentDid
      });
      let result: T3LiveProbeResult;
      try {
        const sdk = await getSdk();
        try {
          await sdk.invoke({
            apiKey: input.apiKey,
            contractId: config.vaultContract,
            contractVersion: config.vaultVersion,
            functionName,
            piiDid: config.tenantDid,
            input: input.input
          });
          result = classifyProbeSuccess();
        } catch (error) {
          result = classifyProbeError(error);
        }
      } catch (error) {
        return fail(opId, error, "T3 negative permission probe failed");
      }
      const success = result.outcome === "confirmed_denied";
      finishSuccessOrReconcile(opId, {
        status: success ? "success" : "failed",
        outcome: result.outcome,
        errorStatus: success ? null : result.httpStatus,
        errorReason: success ? null : result.reason,
        httpStatus: result.httpStatus,
        reason: result.reason
      });
      return {
        result,
        credit: unknownCredit(),
        operationId: opId,
        approvalGateId: consumed.gateId
      };
    },

    async fundAgent(input) {
      if (!Number.isInteger(input.amountBaseUnits) || input.amountBaseUnits <= 0) {
        throw liveClientError("funding amount must be a positive integer", "invalid_amount", 400);
      }
      if (input.fromOrg !== undefined && input.fromOrg !== config.orgDid) {
        throw liveClientError(
          "caller-supplied funding source organization does not match config",
          "invalid_from_org",
          400
        );
      }
      const params = fundGateParams({
        agentDid: input.agentDid,
        amountBaseUnits: input.amountBaseUnits,
        fromOrg: config.orgDid
      });
      if (!input.approvalNonce) {
        throw liveClientError("approval nonce is required for a live T3 call", "approval_gate_required");
      }
      const opId = randomUUID();
      const intentId = randomUUID();
      const createdAt = new Date(now()).toISOString();
      // F-1 (Stage C.2.5): one BEGIN IMMEDIATE transaction consumes the gate,
      // re-checks the agent's funded balance and every existing intent, and
      // inserts the new intent. SQLite serializes writers across connections
      // and processes, so two competing funders cannot both reserve. A
      // completed intent blocks forever; only a safely cancelled ('failed')
      // intent permits a new attempt. No in-memory mutex is relied on.
      type Reservation =
        | { ok: true; gateId: string }
        | { ok: false; kind: "gate"; message: string }
        | { ok: false; kind: "reservation"; message: string };
      let reservation: Reservation;
      try {
        reservation = tx<Reservation>(db, () => {
          const consumedGate = consumeApprovalGateInTransaction(db, {
            nonce: input.approvalNonce,
            operation: "fund_agent",
            targetDid: input.agentDid,
            contract: config.vaultContract,
            params,
            now: now()
          });
          if (!consumedGate.ok) {
            // Commit only the gate's own expired-state update, if any.
            return { ok: false, kind: "gate", message: consumedGate.error.message };
          }
          const refusal = fundingReservationRefusal(db, input.agentDid);
          if (refusal) throw new FundingReservationRefused(refusal);
          insertOperation({
            id: opId,
            operation: "fund_agent",
            targetDid: input.agentDid,
            contract: config.vaultContract,
            gateId: consumedGate.gateId,
            params,
            agentDid: input.agentDid
          });
          runSql(
            db,
            "INSERT INTO t3_funding_intents (id, agent_did, amount_base_units, approval_gate_id, status, t3_operation_id, reconciliation_note, created_at, updated_at, completed_at) VALUES (?,?,?,?,?,NULL,NULL,?,?,NULL)",
            intentId,
            input.agentDid,
            input.amountBaseUnits,
            consumedGate.gateId,
            "intent_created",
            createdAt,
            createdAt
          );
          return { ok: true, gateId: consumedGate.gateId };
        });
      } catch (error) {
        // Rolled back: the gate stays unconsumed and no intent exists.
        reservation = {
          ok: false,
          kind: "reservation",
          message:
            error instanceof FundingReservationRefused
              ? error.message
              : "funding reservation failed: an existing funding intent blocks another attempt for this agent"
        };
      }
      if (!reservation.ok) {
        if (reservation.kind === "gate") {
          throw liveClientError(reservation.message, "approval_gate_rejected", 403);
        }
        throw liveClientError(
          `${reservation.message}; no T3 call was made`,
          "funding_intent_unresolved",
          409
        );
      }
      const consumed = { gateId: reservation.gateId };
      // Persist the submitted transition before the external call. A crash
      // before this commit leaves a safely cancellable intent; a crash after it
      // is treated as potentially submitted and needs gated reconciliation.
      try {
        tx(db, () => {
          const submitted = runSql(
            db,
            "UPDATE t3_funding_intents SET status = 'submitted', submitted_at = ?, updated_at = ? WHERE id = ? AND status = 'intent_created'",
            new Date(now()).toISOString(),
            new Date(now()).toISOString(),
            intentId
          );
          if (submitted.changes !== 1) throw new Error("funding intent submit transition failed");
        });
      } catch {
        throw liveClientError(
          "funding intent could not be marked submitted before the T3 call; no T3 call was made",
          "funding_intent_not_submitted",
          503
        );
      }
      let result: { seqNo: number };
      try {
        const sdk = await getSdk();
        result = await sdk.fundAgent({
          agentDid: input.agentDid,
          amountBaseUnits: input.amountBaseUnits,
          fromOrg: config.orgDid
        });
      } catch (error) {
        // The T3 outcome is uncertain. Keep the intent unresolved: never
        // assume a timeout or error means the transfer did not happen.
        try {
          tx(db, () => {
            runSql(
              db,
              "UPDATE t3_funding_intents SET status = 'ambiguous', updated_at = ? WHERE id = ? AND status = 'submitted'",
              new Date(now()).toISOString(),
              intentId
            );
          });
        } catch {
          // The submitted intent still blocks another attempt.
        }
        return fail(opId, error, "T3 agent funding failed");
      }
      if (!Number.isSafeInteger(result.seqNo) || result.seqNo <= 0) {
        try {
          tx(db, () => {
            runSql(
              db,
              "UPDATE t3_funding_intents SET status = 'ambiguous', updated_at = ? WHERE id = ? AND status = 'submitted'",
              new Date(now()).toISOString(),
              intentId
            );
          });
        } catch {
          // The submitted intent still blocks another attempt.
        }
        throw liveClientError(
          "T3 funding returned an invalid transaction sequence number; the intent stays unresolved",
          "funding_reconciliation_required",
          503
        );
      }
      // T3 succeeded. Persist success and mark the intent as awaiting ledger
      // application. If this transaction fails, the submitted intent stays and
      // blocks another funding attempt until an operator reconciles.
      try {
        tx(db, () => {
          finishOperation(opId, {
            status: "success",
            outcome: "success",
            metadata: { amountBaseUnits: input.amountBaseUnits, seqNo: result.seqNo }
          });
          const updated = runSql(
            db,
            "UPDATE t3_funding_intents SET status = 'succeeded', t3_operation_id = ?, updated_at = ? WHERE id = ? AND status = 'submitted'",
            opId,
            new Date(now()).toISOString(),
            intentId
          );
          if (updated.changes !== 1) throw new Error("funding intent transition failed");
        });
      } catch {
        throw liveClientError(
          "T3 funding succeeded but the local record could not be saved; the submitted funding intent blocks retry and needs operator reconciliation",
          "funding_reconciliation_required",
          503
        );
      }
      return {
        seqNo: result.seqNo,
        credit: unknownCredit(),
        operationId: opId,
        approvalGateId: consumed.gateId,
        fundingIntentId: intentId
      };
    },

    async revokeAgent(input) {
      if (!input.approvalNonce) {
        throw liveClientError("approval nonce is required for a live T3 call", "approval_gate_required");
      }
      const params = revokeAgentGateParams({ orgDid: config.orgDid, agentDid: input.agentDid });
      const consumed = gate({
        nonce: input.approvalNonce,
        operation: "revoke_agent",
        targetDid: input.agentDid,
        contract: config.vaultContract,
        params
      });
      const opId = startOperation({
        operation: "revoke_agent",
        targetDid: input.agentDid,
        contract: config.vaultContract,
        gateId: consumed.gateId,
        params,
        agentDid: input.agentDid
      });
      let result: unknown;
      try {
        const sdk = await getSdk();
        result = await sdk.deleteAgent({ orgDid: config.orgDid, agentDid: input.agentDid });
      } catch (error) {
        return fail(opId, error, "T3 agent revocation failed");
      }
      try {
        tx(db, () => {
          finishOperation(opId, {
            status: "success",
            outcome: "success",
            metadata: result as Record<string, unknown>
          });
        });
      } catch {
        throw liveClientError(
          "T3 revocation succeeded but the local operation record could not be saved; unresolved state needs operator reconciliation",
          "revoke_reconciliation_required",
          503
        );
      }
      return {
        credit: unknownCredit(),
        operationId: opId,
        approvalGateId: consumed.gateId
      };
    },

    async invokeCheck(input) {
      if (!input.approvalNonce) {
        throw liveClientError("approval nonce is required for a live T3 call", "approval_gate_required");
      }
      const params = invokeCheckGateParams({
        agentDid: input.agentDid,
        contractId: config.vaultContract,
        versionReq: config.vaultVersion,
        rules: input.rules,
        piiDid: config.tenantDid
      });
      const consumed = gate({
        nonce: input.approvalNonce,
        operation: "invoke_check",
        targetDid: input.agentDid,
        contract: config.vaultContract,
        params
      });
      const opId = startOperation({
        operation: "invoke_check",
        targetDid: input.agentDid,
        contract: config.vaultContract,
        gateId: consumed.gateId,
        params,
        agentDid: input.agentDid
      });
      let result: Record<string, unknown>;
      try {
        const sdk = await getSdk();
        const raw = await sdk.invoke({
          apiKey: input.apiKey,
          contractId: config.vaultContract,
          contractVersion: config.vaultVersion,
          functionName: "check",
          piiDid: config.tenantDid,
          input: { rules: input.rules }
        });
        result =
          typeof raw === "object" && raw !== null && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
      } catch (error) {
        return fail(opId, error, "T3 agent check failed");
      }
      finishSuccessOrReconcile(opId, { status: "success", outcome: "success" });
      // No automatic activity follow-up. A separate approval-gated read is needed.
      return {
        result,
        credit: unknownCredit(),
        activity: null,
        operationId: opId,
        approvalGateId: consumed.gateId
      };
    },

    async readActivity(input) {
      assertActivityWindow(input.fromMs, input.toMs);
      const fromMs = input.fromMs as number;
      const toMs = input.toMs as number;
      const params = readActivityGateParams({
        agentDid: input.agentDid,
        ...(input.functionName ? { functionName: input.functionName } : {}),
        ...(input.outcome ? { outcome: input.outcome } : {}),
        fromMs,
        toMs,
        ...(input.limit !== undefined ? { limit: input.limit } : {})
      });
      const consumed = gate({
        nonce: input.approvalNonce,
        operation: "read_activity",
        targetDid: input.agentDid,
        contract: config.vaultContract,
        params
      });
      const opId = startOperation({
        operation: "read_activity",
        targetDid: input.agentDid,
        contract: config.vaultContract,
        gateId: consumed.gateId,
        params,
        agentDid: input.agentDid
      });
      let report: { entries: T3ActivityEntry[]; nextSeq: number | null };
      try {
        const sdk = await getSdk();
        report = await readActivityAll(sdk, {
          agentDid: input.agentDid,
          ...(input.functionName ? { functionName: input.functionName } : {}),
          ...(input.outcome ? { outcome: input.outcome } : {}),
          fromMs,
          toMs,
          ...(input.beforeSeq !== undefined ? { beforeSeq: input.beforeSeq } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          paginate: input.paginate === true
        });
      } catch (error) {
        return fail(opId, error, "T3 activity read failed");
      }
      finishSuccessOrReconcile(opId, {
        status: "success",
        outcome: "success",
        metadata: { entriesRead: report.entries.length }
      });
      return { entries: report.entries, nextSeq: report.nextSeq, credit: unknownCredit() };
    },

    async readAgentStateForReconciliation(input) {
      const params = reconcileRevokeGateParams({
        agentDid: input.agentDid,
        orgDid: config.orgDid
      });
      const consumed = gate({
        nonce: input.approvalNonce,
        operation: "reconcile_revoke",
        targetDid: input.agentDid,
        contract: config.vaultContract,
        params
      });
      const opId = startOperation({
        operation: "reconcile_revoke",
        targetDid: input.agentDid,
        contract: config.vaultContract,
        gateId: consumed.gateId,
        params,
        agentDid: input.agentDid
      });
      let outcome: "exists" | "absent_unverified" | "ambiguous" = "ambiguous";
      let complete = false;
      let pagesScanned = 0;
      let unclassifiedTotal: number | null = 0;
      let duplicateEntries = false;
      const limitations: string[] = [];
      try {
        const sdk = await getSdk();
        let cursor: string | undefined;
        let previousCursor: string | undefined;
        let maxPages = 20;
        const seenDids = new Set<string>();
        for (;;) {
          const page = await sdk.listAgents({
            orgDid: config.orgDid,
            ...(cursor ? { cursor } : {}),
            limit: 100
          });
          pagesScanned += 1;
          if (!Array.isArray(page.agents)) {
            throw new Error("invalid agent list page: agents is not an array");
          }
          if (page.unclassified === null || page.unclassified === undefined) {
            unclassifiedTotal = null;
          } else if (!Number.isInteger(page.unclassified) || page.unclassified < 0) {
            throw new Error("invalid agent list page: unclassified count is invalid");
          } else if (unclassifiedTotal !== null) {
            unclassifiedTotal += page.unclassified;
          }
          let found = false;
          for (const agent of page.agents) {
            if (!agent || typeof agent.did !== "string" || !agent.did) {
              throw new Error("invalid agent list page: missing agent DID");
            }
            if (seenDids.has(agent.did)) duplicateEntries = true;
            seenDids.add(agent.did);
            if (agent.did === input.agentDid) found = true;
          }
          if (found) {
            outcome = "exists";
            complete = true;
            break;
          }
          if (!page.nextCursor) {
            break;
          }
          if (page.nextCursor === previousCursor || page.nextCursor === cursor) {
            limitations.push("pagination cursor did not advance");
            break;
          }
          previousCursor = cursor;
          cursor = page.nextCursor;
          maxPages -= 1;
          if (maxPages <= 0) {
            limitations.push("pagination page cap reached before the listing ended");
            break;
          }
        }
        if (outcome !== "exists") {
          if (unclassifiedTotal === null) {
            limitations.push("listAgents did not report whether unclassified members were omitted");
          } else if (unclassifiedTotal > 0) {
            limitations.push("listAgents reported omitted unclassified members");
          }
          if (duplicateEntries) limitations.push("listAgents returned duplicate entries");
          if (limitations.length === 0) {
            outcome = "absent_unverified";
            complete = false;
            limitations.push("listAgents excludes services and does not prove deletion; absence is not authoritative");
          } else {
            outcome = "ambiguous";
            complete = false;
          }
        }
      } catch (error) {
        return fail(opId, error, "T3 agent-state reconciliation read failed");
      }
      finishSuccessOrReconcile(opId, {
        status: "success",
        outcome: "success",
        metadata: {
          agentDid: input.agentDid,
          orgDid: config.orgDid,
          outcome,
          complete,
          pagesScanned,
          unclassified: unclassifiedTotal,
          duplicateEntries,
          limitations
        }
      });
      return {
        operationId: opId,
        approvalGateId: consumed.gateId,
        outcome,
        complete,
        pagesScanned,
        unclassified: unclassifiedTotal,
        duplicateEntries,
        limitations,
        credit: unknownCredit()
      };
    }
  };
}
