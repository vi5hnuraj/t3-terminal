import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getRow, runSql, tx } from "./db.js";

export const LIVE_OPERATIONS = [
  "session_init",
  "read_contract_version",
  "read_balance",
  "list_agents",
  "create_agent",
  "read_delegation",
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
] as const;

export type LiveOperation = (typeof LIVE_OPERATIONS)[number];

export type ApprovalGateRow = {
  id: string;
  nonce_hash: string;
  operation: LiveOperation;
  target_did: string;
  contract: string;
  params_hash: string;
  params_json: string;
  expires_at: number;
  state: "approved" | "consumed" | "expired";
  created_at: string;
  consumed_at: string | null;
  note: string | null;
};

export type PublicApprovalGate = {
  gateId: string;
  operation: LiveOperation;
  targetDid: string;
  contract: string;
  paramsHash: string;
  expiresAt: number;
  state: ApprovalGateRow["state"];
};

export class ApprovalGateError extends Error {
  constructor(
    readonly code:
      | "invalid_operation"
      | "invalid_gate"
      | "gate_not_found"
      | "gate_already_used"
      | "gate_expired"
      | "gate_binding_mismatch",
    message: string
  ) {
    super(message);
  }
}

export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new ApprovalGateError("invalid_gate", "non-finite number in gate params");
    return JSON.stringify(value);
  }
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  throw new ApprovalGateError("invalid_gate", "unsupported value in gate params");
}

export function paramsHash(params: unknown): string {
  return createHash("sha256").update(canonicalJson(params)).digest("hex");
}

function nonceHash(nonce: string): string {
  return createHash("sha256").update(nonce).digest("hex");
}

function assertOperation(operation: string): asserts operation is LiveOperation {
  if (!(LIVE_OPERATIONS as readonly string[]).includes(operation)) {
    throw new ApprovalGateError("invalid_operation", `unknown live operation: ${operation}`);
  }
}

export function createApprovalGate(
  db: DatabaseSync,
  input: {
    operation: string;
    targetDid: string;
    contract: string;
    params: unknown;
    expiresAt: number;
    now: number;
    note?: string;
  }
): PublicApprovalGate & { nonce: string } {
  assertOperation(input.operation);
  if (!input.targetDid.trim()) throw new ApprovalGateError("invalid_gate", "target DID is required");
  if (!Number.isFinite(input.expiresAt) || input.expiresAt <= input.now) {
    throw new ApprovalGateError("invalid_gate", "gate expiry must be in the future");
  }
  const nonce = randomBytes(32).toString("hex");
  const gateId = randomUUID();
  const hash = paramsHash(input.params);
  const paramsJson = canonicalJson(input.params);
  runSql(
    db,
    "INSERT INTO t3_approval_gates (id, nonce_hash, operation, target_did, contract, params_hash, params_json, expires_at, state, created_at, consumed_at, note) VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?)",
    gateId,
    nonceHash(nonce),
    input.operation,
    input.targetDid,
    input.contract,
    hash,
    paramsJson,
    input.expiresAt,
    "approved",
    new Date(input.now).toISOString(),
    input.note ?? null
  );
  return {
    gateId,
    nonce,
    operation: input.operation,
    targetDid: input.targetDid,
    contract: input.contract,
    paramsHash: hash,
    expiresAt: input.expiresAt,
    state: "approved"
  };
}

export function getApprovalGate(db: DatabaseSync, gateId: string): PublicApprovalGate | null {
  const row = getRow<ApprovalGateRow>(db, "SELECT * FROM t3_approval_gates WHERE id = ?", gateId);
  if (!row) return null;
  return {
    gateId: row.id,
    operation: row.operation,
    targetDid: row.target_did,
    contract: row.contract,
    paramsHash: row.params_hash,
    expiresAt: row.expires_at,
    state: row.state
  };
}

/**
 * Atomically consume a gate. The nonce is single-use. Missing nonce, replay,
 * expiry, operation mismatch, target DID mismatch, contract mismatch, or any
 * parameter change fails closed before the caller can make a T3 call.
 */
export function consumeApprovalGate(
  db: DatabaseSync,
  input: {
    nonce: string | undefined;
    operation: string;
    targetDid: string;
    contract: string;
    params: unknown;
    now: number;
  }
): { gateId: string; operation: LiveOperation } {
  assertOperation(input.operation);
  if (!input.nonce || !/^[0-9a-f]{64}$/.test(input.nonce)) {
    throw new ApprovalGateError("invalid_gate", "approval nonce is required");
  }
  const outcome = tx<ConsumeApprovalGateOutcome>(db, () => consumeApprovalGateInTransaction(db, input));
  if (!outcome.ok) throw outcome.error;
  return { gateId: outcome.gateId, operation: outcome.operation };
}

export type ConsumeApprovalGateOutcome =
  | { ok: true; gateId: string; operation: LiveOperation }
  | { ok: false; error: ApprovalGateError };

/**
 * Consume a gate inside a transaction the caller already holds (BEGIN
 * IMMEDIATE). Lets a caller bind gate consumption and its own reservation
 * writes into one atomic commit. A failed outcome may carry an expired-state
 * update that the caller should commit.
 */
export function consumeApprovalGateInTransaction(
  db: DatabaseSync,
  input: {
    nonce: string | undefined;
    operation: string;
    targetDid: string;
    contract: string;
    params: unknown;
    now: number;
  }
): ConsumeApprovalGateOutcome {
  assertOperation(input.operation);
  if (!input.nonce || !/^[0-9a-f]{64}$/.test(input.nonce)) {
    return { ok: false, error: new ApprovalGateError("invalid_gate", "approval nonce is required") };
  }
  const hash = paramsHash(input.params);
  {
    const row = getRow<ApprovalGateRow>(
      db,
      "SELECT * FROM t3_approval_gates WHERE nonce_hash = ?",
      nonceHash(input.nonce as string)
    );
    if (!row) return { ok: false, error: new ApprovalGateError("gate_not_found", "approval gate not found") };
    if (row.state === "consumed") {
      return { ok: false, error: new ApprovalGateError("gate_already_used", "approval gate was already used") };
    }
    if (row.state === "expired" || row.expires_at <= input.now) {
      // Commit the expired state, then throw after the transaction commits.
      // Throwing inside the transaction would roll the update back.
      runSql(db, "UPDATE t3_approval_gates SET state = 'expired' WHERE id = ? AND state = 'approved'", row.id);
      return { ok: false, error: new ApprovalGateError("gate_expired", "approval gate expired") };
    }
    if (
      row.operation !== input.operation ||
      row.target_did !== input.targetDid ||
      row.contract !== input.contract ||
      row.params_hash !== hash
    ) {
      return {
        ok: false,
        error: new ApprovalGateError(
          "gate_binding_mismatch",
          "approval gate does not match this operation, target DID, contract, or parameters"
        )
      };
    }
    const result = runSql(
      db,
      "UPDATE t3_approval_gates SET state = 'consumed', consumed_at = ? WHERE id = ? AND state = 'approved'",
      new Date(input.now).toISOString(),
      row.id
    );
    if (result.changes !== 1) {
      return { ok: false, error: new ApprovalGateError("gate_already_used", "approval gate was already used") };
    }
    return { ok: true, gateId: row.id, operation: row.operation };
  }
}

/**
 * Read-only gate validation. Checks the same binding as consumeApprovalGate
 * without consuming the nonce. Used before reserving budgets or decrypting
 * credentials; the live client still consumes the gate atomically.
 */
export function validateApprovalGate(
  db: DatabaseSync,
  input: {
    nonce: string | undefined;
    operation: string;
    targetDid: string;
    contract: string;
    params: unknown;
    now: number;
  }
): { gateId: string; operation: LiveOperation } {
  assertOperation(input.operation);
  if (!input.nonce || !/^[0-9a-f]{64}$/.test(input.nonce)) {
    throw new ApprovalGateError("invalid_gate", "approval nonce is required");
  }
  const hash = paramsHash(input.params);
  const row = getRow<ApprovalGateRow>(
    db,
    "SELECT * FROM t3_approval_gates WHERE nonce_hash = ?",
    nonceHash(input.nonce)
  );
  if (!row) throw new ApprovalGateError("gate_not_found", "approval gate not found");
  if (row.state === "consumed") {
    throw new ApprovalGateError("gate_already_used", "approval gate was already used");
  }
  if (row.state === "expired" || row.expires_at <= input.now) {
    tx(db, () => {
      runSql(db, "UPDATE t3_approval_gates SET state = 'expired' WHERE id = ? AND state = 'approved'", row.id);
    });
    throw new ApprovalGateError("gate_expired", "approval gate expired");
  }
  if (
    row.operation !== input.operation ||
    row.target_did !== input.targetDid ||
    row.contract !== input.contract ||
    row.params_hash !== hash
  ) {
    throw new ApprovalGateError(
      "gate_binding_mismatch",
      "approval gate does not match this operation, target DID, contract, or parameters"
    );
  }
  return { gateId: row.id, operation: row.operation };
}
