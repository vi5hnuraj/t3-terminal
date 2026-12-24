import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { loadEncryptionKey } from "./crypto.js";
import { defaultDbPath, openDb } from "./db.js";
import { loadDotEnvIntoProcess } from "./env.js";
import { loadConfig } from "./demoApi.js";
import {
  grantCheckGateParams,
  createLiveT3Client,
  LIVE_REVOCATION_DISABLED_MESSAGE,
  readContractVersionGateParams,
  reconcileRevokeGateParams,
  verifyGrantGateParams
} from "./t3LiveClient.js";
import {
  canonicalJson,
  consumeApprovalGate,
  createApprovalGate,
  paramsHash,
  type PublicApprovalGate
} from "./approvalGate.js";
import { decryptSecret } from "./crypto.js";
import { getRow, runSql, tx } from "./db.js";
import {
  buildCheckGrant,
  expectedDocumentAfterGrant,
  hashDelegationDocument,
  verifyDelegationGrant,
  type DelegationDocument,
  type DelegationVerification
} from "./delegation.js";
import { appendMetricsEventV2, environmentKind } from "./metricsV2.js";
import {
  OnboardingError,
  assertAgentBackendMatches,
  audit,
  getAgentByDid,
  getAgentByUser,
  provisionAgent,
  runAgentCheck,
  type AgentCheckResponse,
  type AgentRow,
  type OnboardingConfig,
  type OnboardingDeps
} from "./onboarding.js";
import { unknownCredit } from "./t3Client.js";

export class PilotStopError extends Error {
  constructor(
    readonly code:
      | "delegation_drift"
      | "probe_inconclusive"
      | "probe_activity_missing"
      | "funding_prerequisite_missing"
      | "check_activity_missing"
      | "protected_agent"
      | "invalid_agent_state"
      | "grant_evidence_missing"
      | "grant_evidence_invalid"
      | "operation_invalid"
      | "activity_sequence_invalid"
      | "live_revocation_disabled",
    message: string,
    readonly details: Record<string, unknown> = {}
  ) {
    super(message);
  }
}

export type LivePilotApprovalInput = {
  operation: Parameters<typeof createApprovalGate>[1]["operation"];
  targetDid: string;
  contract: string;
  params: unknown;
  expiresAt: number;
  note?: string;
};

const AGENT_TARGET_OPERATIONS = new Set([
  "grant_check",
  "probe_store",
  "probe_forget",
  "fund_agent",
  "invoke_check",
  "read_activity",
  "verify_grant",
  "revoke_agent",
  "reconcile_funding",
  "reconcile_revoke"
]);

function assertNotProtected(config: OnboardingConfig, agentDid: string): void {
  if (config.protectedAgentDids.includes(agentDid)) {
    throw new PilotStopError("protected_agent", "protected T3 agent cannot be targeted by the pilot", {
      agentDid
    });
  }
}

function requireLiveAgent(
  deps: OnboardingDeps,
  agentDid: string,
  allowedStatuses?: AgentRow["status"][]
): AgentRow {
  const agent = getAgentByDid(deps.db, agentDid);
  if (!agent) throw new PilotStopError("invalid_agent_state", "agent is not stored in this database", { agentDid });
  if (agent.t3_backend !== "live") {
    throw new PilotStopError("invalid_agent_state", "agent is not a live T3 agent", { agentDid });
  }
  try {
    assertAgentBackendMatches(agent, deps.t3.kind);
  } catch {
    throw new PilotStopError("invalid_agent_state", "live agent is blocked while mock backend is active", {
      agentDid
    });
  }
  assertNotProtected(deps.config, agentDid);
  if (allowedStatuses && !allowedStatuses.includes(agent.status)) {
    throw new PilotStopError("invalid_agent_state", `agent status ${agent.status} is not valid for this step`, {
      agentDid,
      status: agent.status
    });
  }
  return agent;
}

/** Create one operator approval gate. Does not perform a live T3 call. */
export function approveLiveOperation(
  deps: OnboardingDeps,
  input: LivePilotApprovalInput
): PublicApprovalGate & { nonce: string } {
  if (AGENT_TARGET_OPERATIONS.has(input.operation)) {
    const agent = getAgentByDid(deps.db, input.targetDid);
    if (!agent || agent.t3_backend !== "live") {
      throw new OnboardingError(409, "approval target must be an existing live agent");
    }
    assertNotProtected(deps.config, input.targetDid);
  }
  if (input.operation === "create_agent" && input.targetDid !== deps.config.orgDid) {
    throw new OnboardingError(409, "create_agent gate target must be the configured organisation DID");
  }
  return createApprovalGate(deps.db, {
    ...input,
    now: deps.now()
  });
}

function countAudit(
  deps: OnboardingDeps,
  input: {
    userId: string | null;
    action: string;
    details: Record<string, unknown>;
  }
): void {
  tx(deps.db, () => {
    audit(deps.db, { ...input, now: deps.now() });
  });
}

function bindingAttemptId(agent: AgentRow): string {
  return agent.provision_attempt_id ?? agent.created_at;
}

function parseOperationMetadata(operation: { metadata_json: string | null }): Record<string, unknown> {
  if (!operation.metadata_json) return {};
  try {
    const parsed = JSON.parse(operation.metadata_json) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function requireContractVersionEvidence(deps: OnboardingDeps, agent: AgentRow): string {
  const expectedParams = readContractVersionGateParams({
    contractName: deps.config.vaultContract,
    agentDid: agent.agent_did,
    provisionAttemptId: bindingAttemptId(agent)
  });
  const row = getRow<{ id: string; metadata_json: string | null }>(
    deps.db,
    "SELECT id, metadata_json FROM t3_live_operations WHERE operation = 'read_contract_version' AND status = 'success' AND agent_did = ? AND target_did = ? AND contract = ? AND params_hash = ? ORDER BY rowid DESC LIMIT 1",
    agent.agent_did,
    deps.config.tenantDid,
    deps.config.vaultContract,
    paramsHash(expectedParams)
  );
  if (!row) {
    throw new PilotStopError(
      "grant_evidence_missing",
      "a successful gated contract-version read bound to this provisioning attempt is required before the grant"
    );
  }
  const metadata = parseOperationMetadata(row);
  if (metadata.version !== deps.config.vaultVersion) {
    throw new PilotStopError(
      "grant_evidence_invalid",
      "contract-version read evidence does not match the configured vault version"
    );
  }
  return row.id;
}

/** One gated contract-version read bound to an agent provisioning attempt. */
export async function readLiveContractVersion(
  deps: OnboardingDeps,
  input: { agentDid: string; approvalNonce: string }
): Promise<{ version: string; operationId: string }> {
  const agent = requireLiveAgent(deps, input.agentDid, ["grant_pending"]);
  if (!deps.t3.readContractVersion) {
    throw new OnboardingError(503, "live T3 client is not available");
  }
  const result = await deps.t3.readContractVersion({
    contractName: deps.config.vaultContract,
    agentDid: agent.agent_did,
    provisionAttemptId: bindingAttemptId(agent),
    approvalNonce: input.approvalNonce
  });
  if (result.version !== deps.config.vaultVersion) {
    throw new PilotStopError(
      "grant_evidence_invalid",
      `contract version mismatch: configured ${deps.config.vaultVersion}, read ${result.version}`
    );
  }
  if (!result.operationId) {
    throw new OnboardingError(503, "live contract-version read did not return an operation id");
  }
  const operation = getLiveOperation(deps.db, result.operationId);
  const expectedParams = readContractVersionGateParams({
    contractName: deps.config.vaultContract,
    agentDid: agent.agent_did,
    provisionAttemptId: bindingAttemptId(agent)
  });
  if (
    !operation ||
    operation.operation !== "read_contract_version" ||
    operation.status !== "success" ||
    operation.agent_did !== agent.agent_did ||
    operation.target_did !== deps.config.tenantDid ||
    operation.contract !== deps.config.vaultContract ||
    operation.params_hash !== paramsHash(expectedParams) ||
    parseOperationMetadata(operation).version !== deps.config.vaultVersion
  ) {
    throw new OnboardingError(409, "contract-version read operation is missing or does not match this attempt");
  }
  return { version: result.version, operationId: result.operationId };
}

function normalizeSnapshotDocument(document: DelegationDocument): DelegationDocument {
  const candidate = (document ?? {}) as Partial<DelegationDocument>;
  return {
    ...candidate,
    grants: Array.isArray(candidate.grants) ? candidate.grants : [],
    discover_dids: Array.isArray(candidate.discover_dids) ? candidate.discover_dids : []
  };
}

type SnapshotRow = {
  id: string;
  operation_id: string;
  agent_did: string;
  org_did: string;
  contract: string;
  vault_version: string;
  provision_attempt_id: string;
  purpose: string;
  document_hash: string;
  document_json: string;
  created_at: string;
};

type OperationRow = {
  rowid: number;
  id: string;
  operation: string;
  status: string;
  outcome: string | null;
  target_did: string;
  contract: string;
  params_hash: string;
  approval_gate_id: string;
  agent_did: string | null;
  metadata_json: string | null;
  started_at: string;
  finished_at: string | null;
};

function getLiveOperation(db: DatabaseSync, id: string): (OperationRow & { rowid: number }) | undefined {
  return getRow<OperationRow & { rowid: number }>(
    db,
    "SELECT rowid, * FROM t3_live_operations WHERE id = ?",
    id
  );
}

function loadSnapshot(deps: OnboardingDeps, agent: AgentRow, snapshotId: string, purpose: "before" | "after") {
  const row = getRow<SnapshotRow>(
    deps.db,
    "SELECT * FROM t3_delegation_snapshots WHERE id = ?",
    snapshotId
  );
  if (!row) {
    throw new PilotStopError("grant_evidence_missing", `delegation ${purpose} snapshot not found`, {
      snapshotId
    });
  }
  const attemptId = bindingAttemptId(agent);
  if (
    row.agent_did !== agent.agent_did ||
    row.org_did !== deps.config.orgDid ||
    row.contract !== deps.config.vaultContract ||
    row.vault_version !== deps.config.vaultVersion ||
    row.provision_attempt_id !== attemptId ||
    row.purpose !== purpose
  ) {
    throw new PilotStopError(
      "grant_evidence_invalid",
      `delegation ${purpose} snapshot is bound to a different agent, organisation, contract, version, or provisioning attempt`,
      { snapshotId }
    );
  }
  let parsed: DelegationDocument;
  try {
    parsed = JSON.parse(row.document_json) as DelegationDocument;
  } catch {
    throw new PilotStopError("grant_evidence_invalid", `delegation ${purpose} snapshot is unreadable`, {
      snapshotId
    });
  }
  const normalized = normalizeSnapshotDocument(parsed);
  const recomputed = hashDelegationDocument(normalized);
  if (recomputed !== row.document_hash) {
    throw new PilotStopError("grant_evidence_invalid", `delegation ${purpose} snapshot hash does not match`, {
      snapshotId
    });
  }
  const operation = getLiveOperation(deps.db, row.operation_id);
  const expectedParams = {
    purpose,
    agentDid: agent.agent_did
  };
  if (
    !operation ||
    operation.operation !== "read_delegation" ||
    operation.status !== "success" ||
    operation.target_did !== deps.config.tenantDid ||
    operation.contract !== deps.config.vaultContract ||
    operation.agent_did !== agent.agent_did ||
    operation.params_hash !== paramsHash(expectedParams) ||
    !operation.approval_gate_id
  ) {
    throw new PilotStopError(
      "grant_evidence_invalid",
      `delegation ${purpose} snapshot is not backed by a successful gated read operation`,
      { snapshotId }
    );
  }
  return { row, document: normalized, operation };
}

/** One gated delegation read. The snapshot is persisted and bound to the agent. */
export async function readLiveDelegationSnapshot(
  deps: OnboardingDeps,
  input: { purpose: "before" | "after"; agentDid: string; approvalNonce: string }
): Promise<{ document: DelegationDocument; hash: string; snapshotId: string; operationId: string }> {
  const agent = requireLiveAgent(deps, input.agentDid, ["grant_pending"]);
  if (!deps.t3.readDelegationDocument) {
    throw new OnboardingError(503, "live T3 client is not available");
  }
  const result = await deps.t3.readDelegationDocument({
    purpose: input.purpose,
    agentDid: agent.agent_did,
    approvalNonce: input.approvalNonce
  });
  if (!result.operationId) {
    throw new OnboardingError(503, "live delegation read did not return an operation id");
  }
  const document = normalizeSnapshotDocument(result.document);
  const hash = hashDelegationDocument(document);
  const operation = getLiveOperation(deps.db, result.operationId);
  if (
    !operation ||
    operation.operation !== "read_delegation" ||
    operation.status !== "success" ||
    operation.agent_did !== agent.agent_did ||
    operation.target_did !== deps.config.tenantDid ||
    operation.contract !== deps.config.vaultContract ||
    operation.params_hash !== paramsHash({ purpose: input.purpose, agentDid: agent.agent_did })
  ) {
    throw new OnboardingError(409, "delegation read operation is missing or does not match this snapshot");
  }
  const snapshotId = randomUUID();
  tx(deps.db, () => {
    runSql(
      deps.db,
      "INSERT INTO t3_delegation_snapshots (id, operation_id, agent_did, org_did, contract, vault_version, provision_attempt_id, purpose, document_hash, document_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      snapshotId,
      result.operationId as string,
      agent.agent_did,
      deps.config.orgDid,
      deps.config.vaultContract,
      deps.config.vaultVersion,
      bindingAttemptId(agent),
      input.purpose,
      hash,
      canonicalJson(document),
      new Date(deps.now()).toISOString()
    );
  });
  return { document, hash, snapshotId, operationId: result.operationId };
}

/** Perform one gated grant write. It does not read back the document. */
export async function grantLiveCheck(
  deps: OnboardingDeps,
  input: {
    agentDid: string;
    beforeSnapshotId: string;
    approvalNonce: string;
  }
): Promise<{
  preservedRows: string[];
  expectedDocument: DelegationDocument;
  grantOperationId: string;
  grantAttemptId: string;
}> {
  const agent = requireLiveAgent(deps, input.agentDid, ["grant_pending"]);
  requireContractVersionEvidence(deps, agent);
  const before = loadSnapshot(deps, agent, input.beforeSnapshotId, "before");
  const result = await deps.t3.grantCheck({
    agentDid: agent.agent_did,
    beforeDocumentHash: before.row.document_hash,
    approvalNonce: input.approvalNonce
  });
  if (!result.operationId) {
    throw new OnboardingError(503, "live grant did not return an operation id");
  }
  const grantOperation = getLiveOperation(deps.db, result.operationId);
  if (
    !grantOperation ||
    grantOperation.operation !== "grant_check" ||
    grantOperation.status !== "success" ||
    grantOperation.agent_did !== agent.agent_did ||
    grantOperation.target_did !== agent.agent_did ||
    grantOperation.contract !== deps.config.vaultContract ||
    grantOperation.params_hash !==
      paramsHash(
        grantCheckGateParams({
          agentDid: agent.agent_did,
          contractId: deps.config.vaultContract,
          versionReq: deps.config.vaultVersion,
          beforeDocumentHash: before.row.document_hash
        })
      )
  ) {
    throw new PilotStopError(
      "grant_evidence_invalid",
      "grant operation is missing or does not match the gated before snapshot"
    );
  }
  const expectedDocument = expectedDocumentAfterGrant(
    before.document,
    buildCheckGrant({
      agentDid: agent.agent_did,
      contractId: deps.config.vaultContract,
      versionReq: deps.config.vaultVersion
    })
  );
  const grantAttemptId = randomUUID();
  const credit = unknownCredit("live T3 grant: credit usage not attributed");
  tx(deps.db, () => {
    runSql(
      deps.db,
      "INSERT INTO t3_grant_attempts (id, agent_did, before_snapshot_id, grant_operation_id, approval_gate_id, before_document_hash, org_did, contract, vault_version, provision_attempt_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      grantAttemptId,
      agent.agent_did,
      before.row.id,
      grantOperation.id,
      grantOperation.approval_gate_id,
      before.row.document_hash,
      deps.config.orgDid,
      deps.config.vaultContract,
      deps.config.vaultVersion,
      bindingAttemptId(agent),
      new Date(deps.now()).toISOString()
    );
    audit(deps.db, {
      userId: agent.user_id,
      action: "agent_check_grant_requested",
      details: { agentDid: agent.agent_did, function: "check", backend: deps.t3.kind },
      now: deps.now()
    });
    appendMetricsEventV2(deps.db, {
      environment: deps.config.environment,
      eventKind: environmentKind(deps.config.environment),
      actorType: "tenant_admin",
      operation: "t3_agent_check_grant",
      userIdHash: agent.user_id,
      visitorDid: agent.agent_did,
      agentOperationId: null,
      creditSource: credit.creditSource,
      creditDelta: credit.creditDelta,
      paymentId: null,
      metadata: {
        grant: { contract: deps.config.vaultContract, function: "check" },
        backend: deps.t3.kind,
        creditConfidence: credit.confidence,
        preservedRows: result.preservedRows ?? []
      }
    });
  });
  return {
    preservedRows: result.preservedRows ?? [],
    expectedDocument,
    grantOperationId: grantOperation.id,
    grantAttemptId
  };
}

/**
 * Verify a delegation grant from persisted gated snapshots only. Consumes a
 * verify_grant approval gate, checks that the before read, grant write, and
 * after read all belong to this agent/org/contract/version/attempt, compares
 * the complete document, then activates the agent.
 */
export function verifyLiveGrantReadback(
  deps: OnboardingDeps,
  input: {
    agentDid: string;
    beforeSnapshotId: string;
    afterSnapshotId: string;
    approvalNonce: string;
  }
): DelegationVerification {
  const agent = requireLiveAgent(deps, input.agentDid, ["grant_pending"]);
  requireContractVersionEvidence(deps, agent);
  const before = loadSnapshot(deps, agent, input.beforeSnapshotId, "before");
  const after = loadSnapshot(deps, agent, input.afterSnapshotId, "after");
  if (before.row.operation_id === after.row.operation_id || before.operation.approval_gate_id === after.operation.approval_gate_id) {
    throw new PilotStopError(
      "grant_evidence_invalid",
      "before and after snapshots must come from separate gated reads"
    );
  }
  const attempt = getRow<{
    id: string;
    agent_did: string;
    before_snapshot_id: string;
    grant_operation_id: string;
    approval_gate_id: string;
    before_document_hash: string;
    org_did: string;
    contract: string;
    vault_version: string;
    provision_attempt_id: string;
  }>(
    deps.db,
    "SELECT * FROM t3_grant_attempts WHERE agent_did = ? ORDER BY rowid DESC LIMIT 1",
    agent.agent_did
  );
  if (!attempt) {
    throw new PilotStopError("grant_evidence_missing", "no successful grant operation exists for this agent");
  }
  const attemptId = bindingAttemptId(agent);
  if (
    attempt.before_snapshot_id !== before.row.id ||
    attempt.before_document_hash !== before.row.document_hash ||
    attempt.org_did !== deps.config.orgDid ||
    attempt.contract !== deps.config.vaultContract ||
    attempt.vault_version !== deps.config.vaultVersion ||
    attempt.provision_attempt_id !== attemptId
  ) {
    throw new PilotStopError(
      "grant_evidence_invalid",
      "grant operation does not match this before snapshot, organisation, contract, version, or provisioning attempt"
    );
  }
  const grantOperation = getLiveOperation(deps.db, attempt.grant_operation_id);
  const expectedGrantParams = grantCheckGateParams({
    agentDid: agent.agent_did,
    contractId: deps.config.vaultContract,
    versionReq: deps.config.vaultVersion,
    beforeDocumentHash: before.row.document_hash
  });
  if (
    !grantOperation ||
    grantOperation.operation !== "grant_check" ||
    grantOperation.status !== "success" ||
    grantOperation.agent_did !== agent.agent_did ||
    grantOperation.target_did !== agent.agent_did ||
    grantOperation.contract !== deps.config.vaultContract ||
    grantOperation.params_hash !== paramsHash(expectedGrantParams) ||
    grantOperation.approval_gate_id !== attempt.approval_gate_id
  ) {
    throw new PilotStopError(
      "grant_evidence_invalid",
      "grant operation is missing, failed, or does not match the approval gate and snapshots"
    );
  }
  if (
    !(before.operation.rowid < grantOperation.rowid) ||
    !(after.operation.rowid > grantOperation.rowid)
  ) {
    throw new PilotStopError(
      "grant_evidence_invalid",
      "before read must precede the grant and the after read must be fresh after the grant"
    );
  }
  try {
    consumeApprovalGate(deps.db, {
      nonce: input.approvalNonce,
      operation: "verify_grant",
      targetDid: agent.agent_did,
      contract: deps.config.vaultContract,
      params: verifyGrantGateParams({
        agentDid: agent.agent_did,
        beforeSnapshotId: before.row.id,
        afterSnapshotId: after.row.id,
        beforeDocumentHash: before.row.document_hash,
        afterDocumentHash: after.row.document_hash,
        grantOperationId: grantOperation.id
      }),
      now: deps.now()
    });
  } catch (error) {
    throw new OnboardingError(403, "verify_grant approval gate rejected", {
      reason: error instanceof Error ? error.message : "approval_gate_rejected"
    });
  }
  const grant = buildCheckGrant({
    agentDid: agent.agent_did,
    contractId: deps.config.vaultContract,
    versionReq: deps.config.vaultVersion
  });
  const verification = verifyDelegationGrant({
    before: before.document,
    after: after.document,
    grant
  });
  if (!verification.ok) {
    countAudit(deps, {
      userId: agent.user_id,
      action: "pilot_stopped_delegation_drift",
      details: {
        agentDid: agent.agent_did,
        reasons: verification.reasons,
        beforeHash: before.row.document_hash,
        afterHash: after.row.document_hash
      }
    });
    throw new PilotStopError(
      "delegation_drift",
      `pilot stopped: delegation readback failed (${verification.reasons.join("; ")})`,
      { reasons: verification.reasons }
    );
  }
  tx(deps.db, () => {
    const updated = runSql(
      deps.db,
      "UPDATE agents SET status = 'active' WHERE agent_did = ? AND status = 'grant_pending'",
      agent.agent_did
    );
    if (updated.changes !== 1) {
      throw new PilotStopError("invalid_agent_state", "agent activation transition failed");
    }
    audit(deps.db, {
      userId: agent.user_id,
      action: "agent_check_grant_verified",
      details: {
        agentDid: agent.agent_did,
        function: "check",
        beforeSnapshotId: before.row.id,
        afterSnapshotId: after.row.id,
        grantOperationId: grantOperation.id,
        beforeHash: before.row.document_hash,
        afterHash: after.row.document_hash
      },
      now: deps.now()
    });
  });
  return verification;
}

/** One gated unfunded negative permission probe. Never classifies non-403 as denial. */
export async function probeLivePermission(
  deps: OnboardingDeps,
  input: {
    agentDid: string;
    functionName: "store" | "forget";
    approvalNonce: string;
  }
): Promise<{
  outcome: "confirmed_denied" | "inconclusive" | "succeeded" | "error";
  httpStatus: number | null;
  reason: string | null;
}> {
  const agent = requireLiveAgent(deps, input.agentDid, ["active"]);
  if (Number(agent.funded_base_units ?? 0) !== 0) {
    throw new PilotStopError(
      "funding_prerequisite_missing",
      "negative permission probes must run before the agent is funded"
    );
  }
  if (!deps.t3.probePermission) throw new OnboardingError(503, "live T3 client is not available");
  let apiKey: string;
  try {
    apiKey = decryptSecret(agent.api_key_ciphertext, deps.encryptionKey);
  } catch {
    throw new OnboardingError(503, "stored agent credential could not be decrypted");
  }
  const result = await deps.t3.probePermission({
    agentDid: agent.agent_did,
    apiKey,
    functionName: input.functionName,
    input: {},
    approvalNonce: input.approvalNonce
  });
  const operationId = result.operationId;
  const approvalGateId = result.approvalGateId;
  if (!operationId || !approvalGateId) {
    throw new OnboardingError(503, "live probe did not return its exact operation and approval gate ids");
  }
  const operation = getLiveOperation(deps.db, operationId);
  const expectedOperation = input.functionName === "store" ? "probe_store" : "probe_forget";
  if (
    !operation ||
    operation.operation !== expectedOperation ||
    operation.agent_did !== agent.agent_did ||
    operation.approval_gate_id !== approvalGateId
  ) {
    throw new OnboardingError(409, "probe operation association does not match this agent and approval gate");
  }
  tx(deps.db, () => {
    runSql(
      deps.db,
      "INSERT INTO t3_probe_results (id, agent_did, function_name, outcome, http_status, reason, activity_verified, approval_gate_id, operation_id, created_at) VALUES (?,?,?,?,?,?,0,?,?,?)",
      randomUUID(),
      agent.agent_did,
      input.functionName,
      result.result.outcome,
      result.result.httpStatus,
      result.result.reason,
      approvalGateId,
      operationId,
      new Date(deps.now()).toISOString()
    );
  });
  return result.result;
}

function assertBoundedWindow(fromMs: number, toMs: number): void {
  if (
    typeof fromMs !== "number" ||
    typeof toMs !== "number" ||
    !Number.isFinite(fromMs) ||
    !Number.isFinite(toMs) ||
    fromMs < 0 ||
    fromMs >= toMs
  ) {
    throw new OnboardingError(400, "activity verification requires finite fromMs and toMs with fromMs < toMs");
  }
}

function previousVerifiedSeq(
  db: DatabaseSync,
  input: { table: "t3_probe_results" | "agent_operations"; agentDid: string; functionName?: string }
): number {
  if (input.table === "t3_probe_results") {
    const row = getRow<{ maxSeq: number | null }>(
      db,
      "SELECT MAX(activity_seq_no) AS maxSeq FROM t3_probe_results WHERE agent_did = ? AND function_name = ? AND activity_verified = 1",
      input.agentDid,
      input.functionName ?? ""
    );
    return Number(row?.maxSeq ?? 0);
  }
  const row = getRow<{ maxSeq: number | null }>(
    db,
    "SELECT MAX(t3_activity_seq_no) AS maxSeq FROM agent_operations WHERE agent_did = ? AND actor_verified = 1",
    input.agentDid
  );
  return Number(row?.maxSeq ?? 0);
}

async function readActivityPages(
  deps: OnboardingDeps,
  input: {
    agentDid: string;
    functionName: string;
    outcome: "success" | "denied";
    fromMs: number;
    toMs: number;
    approvalNonce: string;
  }
) {
  if (!deps.t3.readActivity) throw new OnboardingError(503, "live T3 client is not available");
  const report = await deps.t3.readActivity({
    agentDid: input.agentDid,
    functionName: input.functionName,
    outcome: input.outcome,
    fromMs: input.fromMs,
    toMs: input.toMs,
    limit: 100,
    paginate: true,
    approvalNonce: input.approvalNonce
  });
  if (report.nextSeq !== null) {
    // Page cap reached within one gated read. Do not treat a partial scan as
    // complete: the caller fails safely when no match was found.
    return { entries: report.entries, complete: false };
  }
  return { entries: report.entries, complete: true };
}

/** One gated activity read to confirm a denied probe from this exact operation. */
export async function verifyLiveProbeActivity(
  deps: OnboardingDeps,
  input: {
    agentDid: string;
    functionName: "store" | "forget";
    operationId: string;
    fromMs: number;
    toMs: number;
    approvalNonce: string;
  }
): Promise<{ seqNo: number; hash: string }> {
  const agent = requireLiveAgent(deps, input.agentDid, ["active"]);
  assertBoundedWindow(input.fromMs, input.toMs);
  if (!input.operationId) {
    throw new PilotStopError("operation_invalid", "probe operation id is required");
  }
  const probe = getRow<{ outcome: string; operation_id: string | null }>(
    deps.db,
    "SELECT outcome, operation_id FROM t3_probe_results WHERE operation_id = ? AND agent_did = ? AND function_name = ?",
    input.operationId,
    agent.agent_did,
    input.functionName
  );
  if (!probe) {
    throw new PilotStopError("operation_invalid", "probe operation id does not exist for this agent and function", {
      operationId: input.operationId
    });
  }
  if (probe.outcome !== "confirmed_denied") {
    throw new PilotStopError(
      "probe_inconclusive",
      "probe was not confirmed denied; activity cannot make it a denial"
    );
  }
  const operation = getLiveOperation(deps.db, input.operationId);
  const expectedOperation = input.functionName === "store" ? "probe_store" : "probe_forget";
  if (
    !operation ||
    operation.operation !== expectedOperation ||
    operation.agent_did !== agent.agent_did ||
    operation.contract !== deps.config.vaultContract ||
    operation.status !== "success" ||
    operation.outcome !== "confirmed_denied"
  ) {
    throw new PilotStopError("operation_invalid", "probe operation is missing, failed, or belongs to another agent", {
      operationId: input.operationId
    });
  }
  const opStartedMs = Date.parse(operation.started_at);
  const opFinishedMs = Date.parse(operation.finished_at ?? "");
  if (
    !Number.isFinite(opStartedMs) ||
    !Number.isFinite(opFinishedMs) ||
    opFinishedMs < opStartedMs ||
    opStartedMs < input.fromMs ||
    opFinishedMs > input.toMs
  ) {
    throw new OnboardingError(400, "activity window must cover the probe operation start and completion timestamps");
  }
  const minSeq = previousVerifiedSeq(deps.db, {
    table: "t3_probe_results",
    agentDid: agent.agent_did,
    functionName: input.functionName
  });
  const report = await readActivityPages(deps, {
    agentDid: agent.agent_did,
    functionName: input.functionName,
    outcome: "denied",
    fromMs: input.fromMs,
    toMs: input.toMs,
    approvalNonce: input.approvalNonce
  });
  const match = report.entries.find(
    (entry) =>
      entry.actor === agent.agent_did &&
      entry.onBehalfOf === deps.config.tenantDid &&
      entry.callerType === "agent" &&
      entry.contract === deps.config.vaultContract &&
      entry.functionName === input.functionName &&
      entry.outcome === "denied" &&
      entry.org === deps.config.orgDid &&
      entry.timestampMs >= opStartedMs &&
      entry.timestampMs <= opFinishedMs &&
      entry.timestampMs >= input.fromMs &&
      entry.timestampMs <= input.toMs &&
      entry.seqNo > minSeq
  );
  if (!match) {
    countAudit(deps, {
      userId: agent.user_id,
      action: "pilot_stopped_probe_activity_missing",
      details: {
        agentDid: agent.agent_did,
        functionName: input.functionName,
        operationId: input.operationId,
        fromMs: input.fromMs,
        toMs: input.toMs,
        paginationComplete: report.complete
      }
    });
    throw new PilotStopError(
      "probe_activity_missing",
      `pilot stopped: no matching denied activity entry for ${input.functionName} in this operation window`,
      { functionName: input.functionName, operationId: input.operationId }
    );
  }
  tx(deps.db, () => {
    const updated = runSql(
      deps.db,
      "UPDATE t3_probe_results SET activity_verified = 1, activity_seq_no = ?, activity_hash = ? WHERE operation_id = ? AND agent_did = ? AND outcome = 'confirmed_denied' AND activity_verified = 0",
      match.seqNo,
      match.hash,
      input.operationId,
      agent.agent_did
    );
    if (updated.changes !== 1) {
      throw new PilotStopError("operation_invalid", "probe activity update must affect exactly one row");
    }
    audit(deps.db, {
      userId: agent.user_id,
      action: "agent_permission_probe_activity_verified",
      details: {
        agentDid: agent.agent_did,
        functionName: input.functionName,
        operationId: input.operationId,
        seqNo: match.seqNo,
        hash: match.hash
      },
      now: deps.now()
    });
  });
  return { seqNo: match.seqNo, hash: match.hash };
}

function activeFundingIntent(db: DatabaseSync, agentDid: string) {
  return getRow<{
    id: string;
    agent_did: string;
    amount_base_units: number;
    approval_gate_id: string;
    status: string;
    t3_operation_id: string | null;
  }>(
    db,
    "SELECT * FROM t3_funding_intents WHERE agent_did = ? AND status IN ('intent_created', 'submitted', 'ambiguous', 'succeeded') ORDER BY rowid DESC LIMIT 1",
    agentDid
  );
}

/**
 * Fund only after both unfunded probes returned a direct HTTP 403
 * function_not_delegated denial. Activity logs are correlation evidence only
 * and are not a funding prerequisite (Stage C.2.5 F-3). The authoritative
 * one-funding-per-agent reservation happens atomically inside the live
 * client (F-1). SDK success is recorded as UNVERIFIED (F-4): it is not an
 * independently verified ledger transfer.
 */
export async function fundLiveAgent(
  deps: OnboardingDeps,
  input: {
    agentDid: string;
    amountBaseUnits: number;
    approvalNonce: string;
  }
): Promise<{
  seqNo: number;
  fundingIntentId: string;
  operationId: string;
  ledgerVerification: "unverified";
}> {
  const agent = requireLiveAgent(deps, input.agentDid, ["active"]);
  if (!deps.t3.fundAgent) throw new OnboardingError(503, "live T3 client is not available");
  const unresolved = activeFundingIntent(deps.db, agent.agent_did);
  if (unresolved) {
    throw new PilotStopError(
      "funding_prerequisite_missing",
      `funding is blocked by an unresolved funding intent (${unresolved.id}, ${unresolved.status}); operator reconciliation is required`
    );
  }
  if (Number(agent.funded_base_units ?? 0) !== 0) {
    throw new PilotStopError("funding_prerequisite_missing", "agent is already recorded as funded");
  }
  if (
    !Number.isInteger(input.amountBaseUnits) ||
    input.amountBaseUnits < deps.config.agentCheckReserveBaseUnits
  ) {
    throw new PilotStopError(
      "funding_prerequisite_missing",
      `funding amount must be at least the check reserve (${deps.config.agentCheckReserveBaseUnits})`
    );
  }
  for (const functionName of ["store", "forget"] as const) {
    const latest = getRow<{ outcome: string }>(
      deps.db,
      "SELECT outcome FROM t3_probe_results WHERE agent_did = ? AND function_name = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      agent.agent_did,
      functionName
    );
    if (!latest || latest.outcome !== "confirmed_denied") {
      throw new PilotStopError(
        "funding_prerequisite_missing",
        `funding blocked: ${functionName} probe is not confirmed denied`
      );
    }
  }
  const result = await deps.t3.fundAgent({
    agentDid: agent.agent_did,
    amountBaseUnits: input.amountBaseUnits,
    fromOrg: deps.config.orgDid,
    approvalNonce: input.approvalNonce
  });
  if (!result.fundingIntentId || !result.operationId) {
    throw new OnboardingError(503, "live funding did not return its funding intent and operation id");
  }
  const credit = unknownCredit("live T3 funding: credit usage not attributed");
  try {
    tx(deps.db, () => {
      const agentUpdate = runSql(
        deps.db,
        "UPDATE agents SET funded_base_units = ? WHERE agent_did = ? AND funded_base_units = 0",
        input.amountBaseUnits,
        agent.agent_did
      );
      if (agentUpdate.changes !== 1) {
        throw new Error("guarded agent funding transition failed");
      }
      const intentUpdate = runSql(
        deps.db,
        "UPDATE t3_funding_intents SET status = 'completed', completed_at = ?, updated_at = ? WHERE id = ? AND agent_did = ? AND status = 'succeeded' AND amount_base_units = ?",
        new Date(deps.now()).toISOString(),
        new Date(deps.now()).toISOString(),
        result.fundingIntentId as string,
        agent.agent_did,
        input.amountBaseUnits
      );
      if (intentUpdate.changes !== 1) {
        throw new Error("funding intent completion transition failed");
      }
      audit(deps.db, {
        userId: agent.user_id,
        action: "agent_funded",
        details: {
          agentDid: agent.agent_did,
          amountBaseUnits: input.amountBaseUnits,
          seqNo: result.seqNo,
          fundingIntentId: result.fundingIntentId,
          operationId: result.operationId,
          ledgerVerification: "unverified"
        },
        now: deps.now()
      });
      appendMetricsEventV2(deps.db, {
        environment: deps.config.environment,
        eventKind: environmentKind(deps.config.environment),
        actorType: "tenant_admin",
        operation: "t3_agent_funded",
        userIdHash: agent.user_id,
        visitorDid: agent.agent_did,
        agentOperationId: null,
        creditSource: credit.creditSource,
        creditDelta: credit.creditDelta,
        paymentId: null,
        metadata: {
          amountBaseUnits: input.amountBaseUnits,
          seqNo: result.seqNo,
          backend: deps.t3.kind
        }
      });
    });
  } catch {
    throw new OnboardingError(
      503,
      "T3 funding succeeded but the local agent balance could not be saved; the funding intent remains unresolved for operator reconciliation"
    );
  }
  return {
    seqNo: result.seqNo,
    fundingIntentId: result.fundingIntentId,
    operationId: result.operationId,
    ledgerVerification: "unverified"
  };
}

/** One gated live check. It does not read the activity log. */
export async function runLiveCheck(
  deps: OnboardingDeps,
  input: { agentDid: string; approvalNonce: string }
): Promise<AgentCheckResponse> {
  const agent = requireLiveAgent(deps, input.agentDid, ["active"]);
  return runAgentCheck(deps, { userIdHash: agent.user_id, approvalNonce: input.approvalNonce });
}

/** Separately gated, bounded, operation-linked activity read after a live check. */
export async function verifyLiveCheckActivity(
  deps: OnboardingDeps,
  input: {
    agentDid: string;
    operationId: string;
    fromMs: number;
    toMs: number;
    approvalNonce: string;
  }
): Promise<{ seqNo: number; hash: string }> {
  const agent = requireLiveAgent(deps, input.agentDid, ["active"]);
  assertBoundedWindow(input.fromMs, input.toMs);
  if (!input.operationId) {
    throw new PilotStopError("operation_invalid", "check operation id is required");
  }
  const operation = getRow<{
    id: string;
    agent_did: string;
    operation: string;
    status: string;
    outcome: string | null;
    t3_operation_id: string | null;
    actor_verified: number;
    started_at: string;
    finished_at: string;
  }>(
    deps.db,
    "SELECT id, agent_did, operation, status, outcome, t3_operation_id, actor_verified, started_at, finished_at FROM agent_operations WHERE id = ?",
    input.operationId
  );
  if (
    !operation ||
    operation.agent_did !== agent.agent_did ||
    operation.operation !== "t3_agent_check" ||
    operation.status !== "success" ||
    operation.outcome !== "success"
  ) {
    throw new PilotStopError(
      "operation_invalid",
      "check operation id does not exist, belongs to another agent, or is not a successful check",
      { operationId: input.operationId }
    );
  }
  if (!operation.t3_operation_id) {
    throw new PilotStopError("operation_invalid", "check operation is not linked to a live T3 operation", {
      operationId: input.operationId
    });
  }
  const liveOperation = getLiveOperation(deps.db, operation.t3_operation_id);
  if (
    !liveOperation ||
    liveOperation.operation !== "invoke_check" ||
    liveOperation.status !== "success" ||
    liveOperation.agent_did !== agent.agent_did ||
    liveOperation.target_did !== agent.agent_did ||
    liveOperation.contract !== deps.config.vaultContract
  ) {
    throw new PilotStopError("operation_invalid", "linked live check operation is missing or failed", {
      operationId: input.operationId
    });
  }
  const opStartedMs = Date.parse(liveOperation.started_at);
  const localFinishedMs = Date.parse(operation.finished_at);
  const liveFinishedMs = Date.parse(liveOperation.finished_at ?? "");
  if (
    !Number.isFinite(opStartedMs) ||
    !Number.isFinite(localFinishedMs) ||
    !Number.isFinite(liveFinishedMs) ||
    localFinishedMs < opStartedMs ||
    liveFinishedMs < opStartedMs
  ) {
    throw new PilotStopError("operation_invalid", "check operation completion timestamps are invalid", {
      operationId: input.operationId
    });
  }
  if (
    opStartedMs < input.fromMs ||
    localFinishedMs > input.toMs ||
    liveFinishedMs > input.toMs
  ) {
    throw new OnboardingError(400, "activity window must cover the check operation start and completion timestamps");
  }
  const opFinishedMs = Math.min(localFinishedMs, liveFinishedMs);
  const minSeq = previousVerifiedSeq(deps.db, {
    table: "agent_operations",
    agentDid: agent.agent_did
  });
  const report = await readActivityPages(deps, {
    agentDid: agent.agent_did,
    functionName: "check",
    outcome: "success",
    fromMs: input.fromMs,
    toMs: input.toMs,
    approvalNonce: input.approvalNonce
  });
  const match = report.entries.find(
    (entry) =>
      entry.actor === agent.agent_did &&
      entry.onBehalfOf === deps.config.tenantDid &&
      entry.callerType === "agent" &&
      entry.contract === deps.config.vaultContract &&
      entry.functionName === "check" &&
      entry.outcome === "success" &&
      entry.org === deps.config.orgDid &&
      entry.timestampMs >= opStartedMs &&
      entry.timestampMs <= opFinishedMs &&
      entry.timestampMs >= input.fromMs &&
      entry.timestampMs <= input.toMs &&
      entry.seqNo > minSeq
  );
  if (!match) {
    countAudit(deps, {
      userId: agent.user_id,
      action: "pilot_stopped_check_activity_missing",
      details: {
        agentDid: agent.agent_did,
        operationId: input.operationId,
        fromMs: input.fromMs,
        toMs: input.toMs,
        paginationComplete: report.complete
      }
    });
    throw new PilotStopError(
      "check_activity_missing",
      "pilot stopped: no matching successful activity entry for the live check in this operation window",
      { operationId: input.operationId }
    );
  }
  tx(deps.db, () => {
    const updated = runSql(
      deps.db,
      "UPDATE agent_operations SET actor_verified = 1, t3_activity_seq_no = ?, t3_activity_hash = ? WHERE id = ? AND agent_did = ? AND status = 'success' AND outcome = 'success' AND actor_verified = 0",
      match.seqNo,
      match.hash,
      input.operationId,
      agent.agent_did
    );
    if (updated.changes !== 1) {
      throw new PilotStopError(
        "operation_invalid",
        "check activity verification must affect exactly one unverified successful row"
      );
    }
    const metric = getRow<{ event_id: string; metadata_json: string | null }>(
      deps.db,
      "SELECT event_id, metadata_json FROM metrics_events WHERE agent_operation_id = ? LIMIT 1",
      input.operationId
    );
    if (metric) {
      let metadata: Record<string, unknown> = {};
      try {
        metadata = metric.metadata_json ? (JSON.parse(metric.metadata_json) as Record<string, unknown>) : {};
      } catch {
        metadata = {};
      }
      runSql(
        deps.db,
        "UPDATE metrics_events SET metadata_json = ? WHERE event_id = ?",
        JSON.stringify({
          ...metadata,
          actorVerified: true,
          t3ActivitySeqNo: match.seqNo,
          t3ActivityHash: match.hash
        }),
        metric.event_id
      );
    }
    audit(deps.db, {
      userId: agent.user_id,
      action: "agent_check_activity_verified",
      details: {
        agentDid: agent.agent_did,
        operationId: input.operationId,
        seqNo: match.seqNo,
        hash: match.hash
      },
      now: deps.now()
    });
  });
  return { seqNo: match.seqNo, hash: match.hash };
}

/**
 * Live revocation is disabled (Stage C.2.5 F-2). The CLI path never calls the
 * T3 SDK or consumes a gate; it refuses before any live or local change.
 */
export async function revokeLiveAgent(
  _deps: OnboardingDeps,
  _input: { agentDid: string; approvalNonce: string }
): Promise<{ agentDid: string; status: AgentRow["status"] }> {
  throw new PilotStopError("live_revocation_disabled", LIVE_REVOCATION_DISABLED_MESSAGE);
}

export function listProvisionIntents(db: DatabaseSync): Array<{
  userId: string;
  label: string;
  state: string;
  agentDid: string | null;
  updatedAt: string;
}> {
  return (
    db
      .prepare("SELECT user_id, label, state, agent_did, updated_at FROM agent_provision_intents ORDER BY updated_at DESC")
      .all() as unknown as Array<{
      user_id: string;
      label: string;
      state: string;
      agent_did: string | null;
      updated_at: string;
    }>
  ).map((row) => ({
    userId: row.user_id,
    label: row.label,
    state: row.state,
    agentDid: row.agent_did,
    updatedAt: row.updated_at
  }));
}

/** Explicit operator reconciliation after an ambiguous create. No automatic T3 call. */
export function reconcileProvisionIntent(
  deps: OnboardingDeps,
  input: { userIdHash: string; action: "clear"; note: string }
): void {
  const agent = getAgentByUser(deps.db, input.userIdHash);
  if (agent) {
    throw new OnboardingError(409, "agent row exists; reconcile the stored row instead of clearing the intent");
  }
  const existing = getRow<{ user_id: string }>(
    deps.db,
    "SELECT user_id FROM agent_provision_intents WHERE user_id = ?",
    input.userIdHash
  );
  if (!existing) throw new OnboardingError(404, "provisioning intent not found");
  tx(deps.db, () => {
    runSql(deps.db, "DELETE FROM agent_provision_intents WHERE user_id = ?", input.userIdHash);
    audit(deps.db, {
      userId: input.userIdHash,
      action: "provision_intent_cleared",
      details: { note: input.note },
      now: deps.now()
    });
  });
}

export type FundingIntentSummary = {
  id: string;
  agentDid: string;
  amountBaseUnits: number;
  approvalGateId: string;
  status: string;
  t3OperationId: string | null;
  submittedAt: string | null;
  reconciliationNote: string | null;
  reconciliationAction: string | null;
  reconciliationOperationId: string | null;
  reconciledBy: string | null;
  reconciledAt: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export function listFundingIntents(db: DatabaseSync): FundingIntentSummary[] {
  return (
    db
      .prepare("SELECT * FROM t3_funding_intents ORDER BY created_at DESC, rowid DESC")
      .all() as unknown as Array<{
      id: string;
      agent_did: string;
      amount_base_units: number;
      approval_gate_id: string;
      status: string;
      t3_operation_id: string | null;
      submitted_at: string | null;
      reconciliation_note: string | null;
      reconciliation_action: string | null;
      reconciliation_operation_id: string | null;
      reconciled_by: string | null;
      reconciled_at: string | null;
      created_at: string;
      updated_at: string;
      completed_at: string | null;
    }>
  ).map((row) => ({
    id: row.id,
    agentDid: row.agent_did,
    amountBaseUnits: row.amount_base_units,
    approvalGateId: row.approval_gate_id,
    status: row.status,
    t3OperationId: row.t3_operation_id,
    submittedAt: row.submitted_at,
    reconciliationNote: row.reconciliation_note,
    reconciliationAction: row.reconciliation_action,
    reconciliationOperationId: row.reconciliation_operation_id,
    reconciledBy: row.reconciled_by,
    reconciledAt: row.reconciled_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at
  }));
}

type ReconciliationReadRow = {
  id: string;
  operation_id: string;
  kind: string;
  agent_did: string;
  org_did: string;
  intent_id: string | null;
  outcome: string | null;
  complete: number;
  evidence_hash: string;
  evidence_json: string;
  reconciled_by: string | null;
  reconciliation_action: string | null;
  reconciliation_note: string | null;
  reconciled_at: string | null;
  created_at: string;
};

type ActiveFundingIntentRow = {
  id: string;
  agent_did: string;
  amount_base_units: number;
  approval_gate_id: string;
  status: string;
  t3_operation_id: string | null;
};

function operatorIdentity(input?: string): string {
  return (
    input?.trim() ||
    process.env.T3_TERMINAL_OPERATOR?.trim() ||
    process.env.USER?.trim() ||
    "local-operator"
  );
}

function parseEvidence(json: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(json) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Disabled: SDK 5.49.0 has no authoritative lookup that proves an org-funded
 * transfer by intent, amount, source, destination, and outcome. Activity logs
 * have no funding amount or source organisation. Keep submitted and ambiguous
 * intents unresolved; escalate to manual T3 ledger review.
 */
export async function readFundingReconciliation(
  _deps: OnboardingDeps,
  _input: {
    agentDid: string;
    intentId: string;
    fromMs: number;
    toMs: number;
    approvalNonce: string;
  }
): Promise<{ readId: string; operationId: string; complete: boolean; outcome: string; evidenceHash: string }> {
  throw new OnboardingError(
    409,
    "funding reconciliation read is disabled: the SDK cannot prove funding amount, source, destination, or transaction outcome; keep the intent unresolved and escalate manually"
  );
}

/**
 * Explicit operator funding reconciliation. It never retries T3.
 * - `intent_created` may be cancelled safely because no T3 call was submitted.
 * - `submitted` and `ambiguous` require a complete gated reconciliation read.
 * - `succeeded` already has T3 success evidence and may be confirmed funded.
 * - `succeeded` can never be confirmed not funded.
 */
export function reconcileFundingIntent(
  deps: OnboardingDeps,
  input: {
    agentDid: string;
    action: "confirm_funded" | "confirm_not_funded";
    note: string;
    seqNo?: number;
    reconciliationOperationId?: string;
    operator?: string;
  }
): FundingIntentSummary {
  const note = input.note.trim();
  if (!note) throw new OnboardingError(400, "reconciliation note is required");
  if (input.action !== "confirm_funded" && input.action !== "confirm_not_funded") {
    throw new OnboardingError(400, "unknown funding reconciliation action");
  }
  const agent = requireLiveAgent(deps, input.agentDid);
  const intent = activeFundingIntent(deps.db, agent.agent_did);
  if (!intent) throw new OnboardingError(404, "no unresolved funding intent for this agent");
  const nowIso = new Date(deps.now()).toISOString();
  const operator = operatorIdentity(input.operator);
  if (input.action === "confirm_not_funded") {
    if (intent.status !== "intent_created") {
      throw new OnboardingError(
        409,
        `confirm_not_funded is disabled for ${intent.status} funding: the SDK cannot prove that a submitted transfer did not happen; keep the intent unresolved and escalate manually`
      );
    }
    const noteJson = JSON.stringify({ action: input.action, note, operator });
    tx(deps.db, () => {
      const updated = runSql(
        deps.db,
        "UPDATE t3_funding_intents SET status = 'failed', reconciliation_note = ?, reconciliation_action = ?, reconciliation_operation_id = NULL, reconciliation_evidence_json = NULL, reconciled_by = ?, reconciled_at = ?, completed_at = ?, updated_at = ? WHERE id = ? AND status = 'intent_created'",
        noteJson,
        input.action,
        operator,
        nowIso,
        nowIso,
        nowIso,
        intent.id
      );
      if (updated.changes !== 1) throw new OnboardingError(409, "funding intent could not be marked failed");
      audit(deps.db, {
        userId: agent.user_id,
        action: "funding_intent_reconciled",
        details: {
          intentId: intent.id,
          agentDid: agent.agent_did,
          action: input.action,
          note,
          operator,
          submitted: false
        },
        now: deps.now()
      });
    });
    return listFundingIntents(deps.db).find((item) => item.id === intent.id) as FundingIntentSummary;
  }
  if (intent.status !== "succeeded") {
    throw new OnboardingError(
      409,
      `confirm_funded is disabled for ${intent.status} funding: no authoritative T3 transaction lookup exists; keep the intent unresolved and escalate manually`
    );
  }
  if (input.reconciliationOperationId) {
    throw new OnboardingError(
      409,
      "activity-based reconciliation evidence is not accepted for funding; only a successful SDK fund_agent operation can complete a succeeded intent"
    );
  }
  const operation = intent.t3_operation_id ? getLiveOperation(deps.db, intent.t3_operation_id) : null;
  const metadata = operation ? parseOperationMetadata(operation) : {};
  const storedSeqNo = metadata.seqNo;
  if (
    !operation ||
    operation.operation !== "fund_agent" ||
    operation.status !== "success" ||
    operation.agent_did !== agent.agent_did ||
    operation.target_did !== agent.agent_did ||
    operation.contract !== deps.config.vaultContract ||
    operation.approval_gate_id !== intent.approval_gate_id ||
    metadata.amountBaseUnits !== intent.amount_base_units ||
    !Number.isSafeInteger(storedSeqNo) ||
    (storedSeqNo as number) <= 0
  ) {
    throw new OnboardingError(
      409,
      "succeeded funding intent lacks a matching successful SDK fund_agent operation with amount and sequence evidence"
    );
  }
  if (input.seqNo !== undefined && input.seqNo !== storedSeqNo) {
    throw new OnboardingError(409, "operator sequence number does not match the persisted SDK funding evidence");
  }
  const seqNo = storedSeqNo as number;
  const noteJson = JSON.stringify({
    action: input.action,
    note,
    operator,
    seqNo,
    evidence: "sdk_fund_agent_success"
  });
  // confirm_funded: apply the guarded balance transition once and close the intent.
  tx(deps.db, () => {
    const agentUpdate = runSql(
      deps.db,
      "UPDATE agents SET funded_base_units = ? WHERE agent_did = ? AND funded_base_units = 0",
      intent.amount_base_units,
      agent.agent_did
    );
    if (agentUpdate.changes !== 1) {
      throw new OnboardingError(409, "agent funding is already recorded; guarded transition failed");
    }
    const updated = runSql(
      deps.db,
      "UPDATE t3_funding_intents SET status = 'completed', reconciliation_note = ?, reconciliation_action = ?, reconciliation_operation_id = NULL, reconciliation_evidence_json = NULL, reconciled_by = ?, reconciled_at = ?, completed_at = ?, updated_at = ? WHERE id = ? AND status = 'succeeded'",
      noteJson,
      input.action,
      operator,
      nowIso,
      nowIso,
      nowIso,
      intent.id
    );
    if (updated.changes !== 1) throw new OnboardingError(409, "funding intent could not be completed");
    audit(deps.db, {
      userId: agent.user_id,
      action: "funding_intent_reconciled",
      details: {
        intentId: intent.id,
        agentDid: agent.agent_did,
        action: input.action,
        note,
        operator,
        amountBaseUnits: intent.amount_base_units,
        seqNo,
        evidence: "sdk_fund_agent_success",
        operationId: operation.id
      },
      now: deps.now()
    });
    appendMetricsEventV2(deps.db, {
      environment: deps.config.environment,
      eventKind: environmentKind(deps.config.environment),
      actorType: "tenant_admin",
      operation: "t3_agent_funded",
      userIdHash: agent.user_id,
      visitorDid: agent.agent_did,
      agentOperationId: null,
      creditSource: "unknown",
      creditDelta: null,
      paymentId: null,
      metadata: {
        amountBaseUnits: intent.amount_base_units,
        reconciled: true,
        operator,
        backend: deps.t3.kind
      }
    });
  });
  return listFundingIntents(deps.db).find((item) => item.id === intent.id) as FundingIntentSummary;
}

/** Separately gated T3 agent-state read for a revoke_pending agent. */
export async function readRevocationReconciliation(
  deps: OnboardingDeps,
  input: { agentDid: string; approvalNonce: string }
): Promise<{ readId: string; operationId: string; outcome: string; complete: boolean; limitations: string[] }> {
  const agent = requireLiveAgent(deps, input.agentDid, ["revoke_pending"]);
  if (!deps.t3.readAgentStateForReconciliation) {
    throw new OnboardingError(503, "live T3 client is not available");
  }
  const result = await deps.t3.readAgentStateForReconciliation({
    agentDid: agent.agent_did,
    approvalNonce: input.approvalNonce
  });
  if (!result.operationId || !result.approvalGateId) {
    throw new OnboardingError(503, "revocation reconciliation read did not return its operation and gate ids");
  }
  const expectedParams = reconcileRevokeGateParams({
    agentDid: agent.agent_did,
    orgDid: deps.config.orgDid
  });
  const operation = getLiveOperation(deps.db, result.operationId);
  const metadata = operation ? parseOperationMetadata(operation) : {};
  if (
    !operation ||
    operation.operation !== "reconcile_revoke" ||
    operation.status !== "success" ||
    operation.agent_did !== agent.agent_did ||
    operation.target_did !== agent.agent_did ||
    operation.contract !== deps.config.vaultContract ||
    operation.approval_gate_id !== result.approvalGateId ||
    operation.params_hash !== paramsHash(expectedParams) ||
    metadata.agentDid !== agent.agent_did ||
    metadata.orgDid !== deps.config.orgDid ||
    metadata.outcome !== result.outcome
  ) {
    throw new OnboardingError(409, "revocation reconciliation read operation is missing or misbound");
  }
  const readId = randomUUID();
  const complete = result.complete === true;
  const unclassified = result.unclassified ?? null;
  const duplicateEntries = result.duplicateEntries === true;
  const limitations = Array.isArray(result.limitations) ? result.limitations : [];
  const evidenceJson = JSON.stringify({
    agentDid: agent.agent_did,
    orgDid: deps.config.orgDid,
    outcome: result.outcome,
    complete,
    pagesScanned: result.pagesScanned,
    unclassified,
    duplicateEntries,
    limitations
  });
  const evidenceHash = createHash("sha256").update(evidenceJson).digest("hex");
  tx(deps.db, () => {
    runSql(
      deps.db,
      "INSERT INTO t3_reconciliation_reads (id, operation_id, kind, agent_did, org_did, intent_id, outcome, complete, evidence_hash, evidence_json, created_at) VALUES (?,?,?,?,?,NULL,?,?,?,?,?)",
      readId,
      result.operationId,
      "revocation",
      agent.agent_did,
      deps.config.orgDid,
      result.outcome,
      complete ? 1 : 0,
      evidenceHash,
      evidenceJson,
      new Date(deps.now()).toISOString()
    );
    audit(deps.db, {
      userId: agent.user_id,
      action: "revocation_reconciliation_read",
      details: {
        agentDid: agent.agent_did,
        operationId: result.operationId,
        outcome: result.outcome,
        complete,
        limitations,
        evidenceHash
      },
      now: deps.now()
    });
  });
  return { readId, operationId: result.operationId, outcome: result.outcome, complete, limitations };
}

/** Explicit revocation reconciliation. It never retries T3 deletion. */
export function reconcileRevocation(
  deps: OnboardingDeps,
  input: {
    agentDid: string;
    reconciliationOperationId: string;
    action: "confirm_deleted" | "confirm_exists" | "keep_unresolved";
    note: string;
    operator?: string;
  }
): { agentDid: string; status: AgentRow["status"]; outcome: string; complete: boolean } {
  const note = input.note.trim();
  if (!note) throw new OnboardingError(400, "reconciliation note is required");
  if (!["confirm_deleted", "confirm_exists", "keep_unresolved"].includes(input.action)) {
    throw new OnboardingError(400, "unknown revocation reconciliation action");
  }
  if (input.action === "confirm_deleted") {
    throw new OnboardingError(
      409,
      "confirm_deleted is disabled: SDK listAgents absence is not authoritative deletion evidence; keep the agent revoke_pending and escalate manually"
    );
  }
  const agent = requireLiveAgent(deps, input.agentDid, ["revoke_pending"]);
  const read = getRow<ReconciliationReadRow>(
    deps.db,
    "SELECT * FROM t3_reconciliation_reads WHERE operation_id = ? AND kind = 'revocation'",
    input.reconciliationOperationId
  );
  if (!read || read.agent_did !== agent.agent_did || read.org_did !== deps.config.orgDid) {
    throw new OnboardingError(
      409,
      "revocation reconciliation evidence must be bound to this agent and organisation"
    );
  }
  const evidence = parseEvidence(read.evidence_json);
  const expectedParams = reconcileRevokeGateParams({
    agentDid: agent.agent_did,
    orgDid: deps.config.orgDid
  });
  const operation = getLiveOperation(deps.db, read.operation_id);
  const metadata = operation ? parseOperationMetadata(operation) : {};
  if (
    !operation ||
    operation.operation !== "reconcile_revoke" ||
    operation.status !== "success" ||
    operation.agent_did !== agent.agent_did ||
    operation.target_did !== agent.agent_did ||
    operation.contract !== deps.config.vaultContract ||
    operation.params_hash !== paramsHash(expectedParams) ||
    metadata.orgDid !== deps.config.orgDid ||
    metadata.outcome !== read.outcome ||
    evidence.agentDid !== agent.agent_did ||
    evidence.orgDid !== deps.config.orgDid ||
    evidence.outcome !== read.outcome ||
    evidence.complete !== (read.complete === 1)
  ) {
    throw new OnboardingError(409, "revocation reconciliation evidence is missing or misbound");
  }
  const operator = operatorIdentity(input.operator);
  const nowIso = new Date(deps.now()).toISOString();
  if (read.complete !== 1 && input.action === "confirm_exists") {
    throw new OnboardingError(
      409,
      "incomplete revocation evidence cannot confirm agent state; keep the agent revoke_pending"
    );
  }
  if (input.action === "confirm_exists" && read.outcome !== "exists") {
    throw new OnboardingError(409, "T3 evidence does not confirm that the agent still exists");
  }
  tx(deps.db, () => {
    runSql(
      deps.db,
      "UPDATE t3_reconciliation_reads SET reconciled_by = ?, reconciliation_action = ?, reconciliation_note = ?, reconciled_at = ? WHERE id = ?",
      operator,
      input.action,
      note,
      nowIso,
      read.id
    );
    audit(deps.db, {
      userId: agent.user_id,
      action: "agent_revoke_reconciliation_recorded",
      details: {
        agentDid: agent.agent_did,
        operationId: read.operation_id,
        action: input.action,
        outcome: read.outcome,
        complete: read.complete === 1,
        limitations: Array.isArray(evidence.limitations) ? evidence.limitations : [],
        evidenceHash: read.evidence_hash,
        note,
        operator
      },
      now: deps.now()
    });
  });
  const updatedAgent = getAgentByDid(deps.db, agent.agent_did);
  return {
    agentDid: agent.agent_did,
    status: updatedAgent?.status ?? agent.status,
    outcome: read.outcome ?? "ambiguous",
    complete: read.complete === 1
  };
}

// ----- Operator CLI ---------------------------------------------------------

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index < 0) return undefined;
  return args[index + 1];
}

function requiredFlag(args: string[], name: string): string {
  const value = flag(args, name);
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

function cliDeps(): { deps: OnboardingDeps; db: DatabaseSync } {
  loadDotEnvIntoProcess();
  const config = loadConfig();
  if (config.t3Backend !== "live") {
    throw new Error("operator commands require T3_TERMINAL_T3_BACKEND=live and the live pilot safeguards");
  }
  const db = openDb(defaultDbPath());
  const now = Date.now;
  const deps: OnboardingDeps = {
    db,
    t3: createLiveT3Client({
      db,
      now,
      config: {
        tenantDid: config.onboarding.tenantDid,
        orgDid: config.onboarding.orgDid,
        vaultContract: config.onboarding.vaultContract,
        vaultVersion: config.onboarding.vaultVersion
      }
    }),
    encryptionKey: loadEncryptionKey({}),
    config: config.onboarding,
    now
  };
  return { deps, db };
}

async function cliMain(argv: string[]): Promise<void> {
  const [command, ...args] = argv;
  if (!command || command === "help") {
    console.log(
      [
        "Commands (each live action needs a new single-use approval gate):",
        "  approve --operation <op> --target <did> --contract <id> --params-json <json> --expires-at <iso> [--note text]",
        "  provision --user <userIdHash> --nonce <nonce>",
        "  session-init|balance --nonce <nonce>",
        "  contract-version --contract <name> --nonce <nonce>",
        "  contract-version-for-agent --agent <did> --nonce <nonce>",
        "  list-agents --cursor <c> --limit <n> --nonce <nonce>",
        "  snapshot --agent <did> --purpose before|after --nonce <nonce>",
        "  grant --agent <did> --before-snapshot <snapshotId> --nonce <nonce>",
        "  verify-grant --agent <did> --before-snapshot <snapshotId> --after-snapshot <snapshotId> --nonce <nonce>",
        "  probe --agent <did> --function store|forget --nonce <nonce>",
        "  verify-probe --agent <did> --function store|forget --operation <id> --from-ms n --to-ms n --nonce <nonce>",
        "  fund --agent <did> --amount <baseUnits> --nonce <nonce>",
        "  check --agent <did> --nonce <nonce>",
        "  verify-check --agent <did> --operation <id> --from-ms n --to-ms n --nonce <nonce>",
        "  revoke --agent <did> --nonce <nonce>",
        "  list-intents",
        "  reconcile-intent --user <userIdHash> --note <text>",
        "  list-fundings",
        "  reconcile-funding-read (disabled: no authoritative SDK funding lookup)",
        "  reconcile-funding --agent <did> --action confirm-not-funded --note <text> (intent_created only) | --action confirm-funded --note <text> [--seq n] (succeeded with matching SDK fund_agent operation only)",
        "  reconcile-revoke-read --agent <did> --nonce <nonce>",
        "  reconcile-revoke --agent <did> --operation <reconciliationReadOperationId> --action confirm-exists|keep-unresolved --note <text> [--operator <name>] (confirm-deleted disabled)"
      ].join("\n")
    );
    return;
  }
  if (command === "list-intents") {
    const { db } = cliDeps();
    console.log(JSON.stringify(listProvisionIntents(db), null, 2));
    return;
  }
  if (command === "list-fundings") {
    const { db } = cliDeps();
    console.log(JSON.stringify(listFundingIntents(db), null, 2));
    return;
  }
  const { deps } = cliDeps();
  const nonce = () => requiredFlag(args, "nonce");
  let output: unknown;
  switch (command) {
    case "approve": {
      const expiresAt = Date.parse(requiredFlag(args, "expires-at"));
      output = approveLiveOperation(deps, {
        operation: requiredFlag(args, "operation"),
        targetDid: requiredFlag(args, "target"),
        contract: requiredFlag(args, "contract"),
        params: JSON.parse(requiredFlag(args, "params-json")) as unknown,
        expiresAt,
        note: flag(args, "note")
      });
      break;
    }
    case "provision":
      output = await provisionAgent(deps, {
        userIdHash: requiredFlag(args, "user"),
        approvalNonce: nonce()
      });
      break;
    case "session-init":
      output = await deps.t3.initializeSession?.({ approvalNonce: nonce() });
      break;
    case "balance":
      output = await deps.t3.readBalance?.({ approvalNonce: nonce() });
      break;
    case "contract-version": {
      const contractName = requiredFlag(args, "contract");
      output = await deps.t3.readContractVersion?.({ contractName, approvalNonce: nonce() });
      break;
    }
    case "contract-version-for-agent":
      output = await readLiveContractVersion(deps, {
        agentDid: requiredFlag(args, "agent"),
        approvalNonce: nonce()
      });
      break;
    case "list-agents": {
      const limit = flag(args, "limit");
      output = await deps.t3.listAgentsPage?.({
        orgDid: deps.config.orgDid,
        ...(flag(args, "cursor") ? { cursor: flag(args, "cursor") as string } : {}),
        ...(limit ? { limit: Number(limit) } : {}),
        approvalNonce: nonce()
      });
      break;
    }
    case "snapshot": {
      const purpose = requiredFlag(args, "purpose");
      if (purpose !== "before" && purpose !== "after") throw new Error("--purpose must be before or after");
      output = await readLiveDelegationSnapshot(deps, {
        purpose,
        agentDid: requiredFlag(args, "agent"),
        approvalNonce: nonce()
      });
      break;
    }
    case "grant": {
      output = await grantLiveCheck(deps, {
        agentDid: requiredFlag(args, "agent"),
        beforeSnapshotId: requiredFlag(args, "before-snapshot"),
        approvalNonce: nonce()
      });
      break;
    }
    case "verify-grant": {
      output = verifyLiveGrantReadback(deps, {
        agentDid: requiredFlag(args, "agent"),
        beforeSnapshotId: requiredFlag(args, "before-snapshot"),
        afterSnapshotId: requiredFlag(args, "after-snapshot"),
        approvalNonce: nonce()
      });
      break;
    }
    case "probe": {
      const functionName = requiredFlag(args, "function");
      if (functionName !== "store" && functionName !== "forget") {
        throw new Error("--function must be store or forget");
      }
      output = await probeLivePermission(deps, {
        agentDid: requiredFlag(args, "agent"),
        functionName,
        approvalNonce: nonce()
      });
      break;
    }
    case "verify-probe": {
      const functionName = requiredFlag(args, "function");
      if (functionName !== "store" && functionName !== "forget") {
        throw new Error("--function must be store or forget");
      }
      output = await verifyLiveProbeActivity(deps, {
        agentDid: requiredFlag(args, "agent"),
        functionName,
        operationId: requiredFlag(args, "operation"),
        fromMs: Number(requiredFlag(args, "from-ms")),
        toMs: Number(requiredFlag(args, "to-ms")),
        approvalNonce: nonce()
      });
      break;
    }
    case "fund":
      output = await fundLiveAgent(deps, {
        agentDid: requiredFlag(args, "agent"),
        amountBaseUnits: Number(requiredFlag(args, "amount")),
        approvalNonce: nonce()
      });
      break;
    case "check":
      output = await runLiveCheck(deps, {
        agentDid: requiredFlag(args, "agent"),
        approvalNonce: nonce()
      });
      break;
    case "verify-check":
      output = await verifyLiveCheckActivity(deps, {
        agentDid: requiredFlag(args, "agent"),
        operationId: requiredFlag(args, "operation"),
        fromMs: Number(requiredFlag(args, "from-ms")),
        toMs: Number(requiredFlag(args, "to-ms")),
        approvalNonce: nonce()
      });
      break;
    case "revoke":
      output = await revokeLiveAgent(deps, {
        agentDid: requiredFlag(args, "agent"),
        approvalNonce: nonce()
      });
      break;
    case "reconcile-intent":
      reconcileProvisionIntent(deps, {
        userIdHash: requiredFlag(args, "user"),
        action: "clear",
        note: requiredFlag(args, "note")
      });
      output = { ok: true };
      break;
    case "reconcile-funding-read":
      output = await readFundingReconciliation(deps, {
        agentDid: requiredFlag(args, "agent"),
        intentId: requiredFlag(args, "intent"),
        fromMs: Number(requiredFlag(args, "from-ms")),
        toMs: Number(requiredFlag(args, "to-ms")),
        approvalNonce: nonce()
      });
      break;
    case "reconcile-funding": {
      const actionArg = requiredFlag(args, "action");
      const action = actionArg === "confirm-funded" ? "confirm_funded" : actionArg === "confirm-not-funded" ? "confirm_not_funded" : null;
      if (!action) throw new Error("--action must be confirm-funded or confirm-not-funded");
      const seq = flag(args, "seq");
      const operation = flag(args, "operation");
      const operator = flag(args, "operator");
      output = reconcileFundingIntent(deps, {
        agentDid: requiredFlag(args, "agent"),
        action,
        note: requiredFlag(args, "note"),
        ...(seq ? { seqNo: Number(seq) } : {}),
        ...(operation ? { reconciliationOperationId: operation } : {}),
        ...(operator ? { operator } : {})
      });
      break;
    }
    case "reconcile-revoke-read":
      output = await readRevocationReconciliation(deps, {
        agentDid: requiredFlag(args, "agent"),
        approvalNonce: nonce()
      });
      break;
    case "reconcile-revoke": {
      const actionArg = requiredFlag(args, "action");
      const action =
        actionArg === "confirm-deleted"
          ? "confirm_deleted"
          : actionArg === "confirm-exists"
            ? "confirm_exists"
            : actionArg === "keep-unresolved"
              ? "keep_unresolved"
              : null;
      if (!action) {
        throw new Error("--action must be confirm-deleted, confirm-exists, or keep-unresolved");
      }
      const operator = flag(args, "operator");
      output = reconcileRevocation(deps, {
        agentDid: requiredFlag(args, "agent"),
        reconciliationOperationId: requiredFlag(args, "operation"),
        action,
        note: requiredFlag(args, "note"),
        ...(operator ? { operator } : {})
      });
      break;
    }
    default:
      throw new Error(`unknown command: ${command}`);
  }
  console.log(JSON.stringify(output, null, 2));
}

const entrypoint = process.argv[1];
if (entrypoint && fileURLToPath(import.meta.url) === resolve(entrypoint)) {
  cliMain(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "operator command failed");
    process.exitCode = 1;
  });
}
