import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const here = dirname(fileURLToPath(import.meta.url));

export function defaultDbPath(): string {
  return process.env.T3_TERMINAL_DB_PATH ?? resolve(here, "../data/t3-terminal.sqlite");
}

export function utcDay(at: number | string): string {
  const date = typeof at === "number" ? new Date(at) : new Date(at);
  return date.toISOString().slice(0, 10);
}

export const MIGRATIONS: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  auth_type TEXT NOT NULL,
  wallet_address TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  last_login_at TEXT NOT NULL
);

CREATE TABLE auth_nonces (
  nonce_hash TEXT PRIMARY KEY,
  wallet_address TEXT NOT NULL,
  domain TEXT NOT NULL,
  uri TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  message TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX idx_auth_nonces_wallet ON auth_nonces (wallet_address, issued_at);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  csrf_token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at TEXT,
  last_seen_at INTEGER NOT NULL,
  ip_hash TEXT,
  user_agent_hash TEXT
);
CREATE INDEX idx_sessions_user ON sessions (user_id);

CREATE TABLE agents (
  agent_did TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id),
  org_did TEXT NOT NULL,
  key_id TEXT NOT NULL,
  api_key_ciphertext TEXT NOT NULL,
  key_enc_version TEXT NOT NULL,
  status TEXT NOT NULL,
  label TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  t3_backend TEXT NOT NULL
);

CREATE TABLE agent_operations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  agent_did TEXT NOT NULL,
  operation TEXT NOT NULL,
  status TEXT NOT NULL,
  outcome TEXT,
  error_status INTEGER,
  error_reason TEXT,
  t3_activity_seq_no INTEGER,
  t3_activity_hash TEXT,
  actor_verified INTEGER NOT NULL DEFAULT 0,
  credit_source TEXT NOT NULL,
  credit_delta INTEGER,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL
);
CREATE INDEX idx_agent_operations_user ON agent_operations (user_id, started_at);

CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  session_hash TEXT NOT NULL,
  preset TEXT NOT NULL,
  status TEXT NOT NULL,
  payment_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_runs_user ON runs (user_id);
CREATE INDEX idx_runs_payment ON runs (payment_id);

CREATE TABLE idempotency (
  user_id TEXT NOT NULL REFERENCES users(id),
  key TEXT NOT NULL,
  state TEXT NOT NULL,
  response_json TEXT,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);

CREATE TABLE proof_shares (
  share_token_hash TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at TEXT
);
CREATE INDEX idx_proof_shares_payment ON proof_shares (payment_id);

CREATE TABLE metrics_events (
  event_id TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL,
  environment TEXT NOT NULL,
  event_kind TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  operation TEXT NOT NULL,
  user_id_hash TEXT,
  visitor_did TEXT,
  agent_operation_id TEXT,
  credit_source TEXT NOT NULL,
  credit_delta INTEGER,
  credit_delta_unit TEXT,
  timestamp TEXT NOT NULL,
  payment_id TEXT,
  metadata_json TEXT
);
CREATE INDEX idx_metrics_events_kind ON metrics_events (event_kind, timestamp);
CREATE INDEX idx_metrics_events_payment ON metrics_events (payment_id);

CREATE TABLE budget_ledger (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  day TEXT NOT NULL,
  category TEXT NOT NULL,
  amount INTEGER NOT NULL,
  limit_amount INTEGER,
  reference_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_budget_ledger_lookup ON budget_ledger (day, scope, category);

CREATE TABLE rate_events (
  bucket TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (bucket, window_start)
);

CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  action TEXT NOT NULL,
  details_json TEXT,
  created_at TEXT NOT NULL
);
`
  },
  {
    version: 2,
    sql: `
ALTER TABLE agents ADD COLUMN funded_base_units INTEGER NOT NULL DEFAULT 0;

CREATE TABLE t3_approval_gates (
  id TEXT PRIMARY KEY,
  nonce_hash TEXT NOT NULL UNIQUE,
  operation TEXT NOT NULL,
  target_did TEXT NOT NULL,
  contract TEXT NOT NULL,
  params_hash TEXT NOT NULL,
  params_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  consumed_at TEXT,
  note TEXT
);
CREATE INDEX idx_t3_gates_state ON t3_approval_gates (state, expires_at);

CREATE TABLE agent_provision_intents (
  user_id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  state TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  agent_did TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE t3_live_operations (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  agent_did TEXT,
  operation TEXT NOT NULL,
  target_did TEXT NOT NULL,
  contract TEXT NOT NULL,
  params_hash TEXT NOT NULL,
  approval_gate_id TEXT NOT NULL,
  status TEXT NOT NULL,
  outcome TEXT,
  error_status INTEGER,
  error_reason TEXT,
  http_status INTEGER,
  reason TEXT,
  t3_activity_seq_no INTEGER,
  t3_activity_hash TEXT,
  t3_actor TEXT,
  t3_on_behalf_of TEXT,
  t3_caller_type TEXT,
  t3_function TEXT,
  t3_outcome TEXT,
  credit_source TEXT NOT NULL,
  credit_delta INTEGER,
  metadata_json TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX idx_t3_live_operations_agent ON t3_live_operations (agent_did, started_at);
CREATE INDEX idx_t3_live_operations_gate ON t3_live_operations (approval_gate_id);

CREATE TABLE t3_probe_results (
  id TEXT PRIMARY KEY,
  agent_did TEXT NOT NULL,
  function_name TEXT NOT NULL,
  outcome TEXT NOT NULL,
  http_status INTEGER,
  reason TEXT,
  activity_verified INTEGER NOT NULL DEFAULT 0,
  approval_gate_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_t3_probe_agent ON t3_probe_results (agent_did, function_name, created_at);
`
  },
  {
    version: 3,
    sql: `
ALTER TABLE agents ADD COLUMN provision_attempt_id TEXT;
ALTER TABLE agent_operations ADD COLUMN t3_operation_id TEXT;
ALTER TABLE t3_probe_results ADD COLUMN operation_id TEXT;
ALTER TABLE t3_probe_results ADD COLUMN activity_seq_no INTEGER;
ALTER TABLE t3_probe_results ADD COLUMN activity_hash TEXT;

CREATE TABLE t3_funding_intents (
  id TEXT PRIMARY KEY,
  agent_did TEXT NOT NULL,
  amount_base_units INTEGER NOT NULL,
  approval_gate_id TEXT NOT NULL,
  status TEXT NOT NULL,
  t3_operation_id TEXT,
  reconciliation_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX idx_t3_funding_intents_agent ON t3_funding_intents (agent_did, created_at);
CREATE UNIQUE INDEX idx_t3_funding_intents_active
  ON t3_funding_intents (agent_did)
  WHERE status IN ('pending', 'ambiguous', 'succeeded');

CREATE TABLE t3_delegation_snapshots (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL,
  agent_did TEXT NOT NULL,
  org_did TEXT NOT NULL,
  contract TEXT NOT NULL,
  vault_version TEXT NOT NULL,
  provision_attempt_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  document_hash TEXT NOT NULL,
  document_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_t3_delegation_snapshots_agent ON t3_delegation_snapshots (agent_did, purpose, created_at);

CREATE TABLE t3_grant_attempts (
  id TEXT PRIMARY KEY,
  agent_did TEXT NOT NULL,
  before_snapshot_id TEXT NOT NULL,
  grant_operation_id TEXT NOT NULL,
  approval_gate_id TEXT NOT NULL,
  before_document_hash TEXT NOT NULL,
  org_did TEXT NOT NULL,
  contract TEXT NOT NULL,
  vault_version TEXT NOT NULL,
  provision_attempt_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_t3_grant_attempts_agent ON t3_grant_attempts (agent_did, created_at);
`
  },
  {
    version: 4,
    sql: `
ALTER TABLE t3_funding_intents ADD COLUMN submitted_at TEXT;
ALTER TABLE t3_funding_intents ADD COLUMN reconciled_by TEXT;
ALTER TABLE t3_funding_intents ADD COLUMN reconciliation_action TEXT;
ALTER TABLE t3_funding_intents ADD COLUMN reconciliation_operation_id TEXT;
ALTER TABLE t3_funding_intents ADD COLUMN reconciliation_evidence_json TEXT;
ALTER TABLE t3_funding_intents ADD COLUMN reconciled_at TEXT;
UPDATE t3_funding_intents SET status = 'submitted' WHERE status = 'pending';
DROP INDEX idx_t3_funding_intents_active;
CREATE UNIQUE INDEX idx_t3_funding_intents_active
  ON t3_funding_intents (agent_did)
  WHERE status IN ('intent_created', 'submitted', 'ambiguous', 'succeeded');

CREATE TABLE t3_reconciliation_reads (
  id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  agent_did TEXT NOT NULL,
  org_did TEXT NOT NULL,
  intent_id TEXT,
  outcome TEXT,
  complete INTEGER NOT NULL DEFAULT 0,
  evidence_hash TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  reconciled_by TEXT,
  reconciliation_action TEXT,
  reconciliation_note TEXT,
  reconciled_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_t3_reconciliation_reads_agent ON t3_reconciliation_reads (kind, agent_did, created_at);
`
  },
  {
    // Stage C.2.5 F-1: a completed funding intent also blocks any further
    // intent for the agent. Only a safely cancelled ('failed') intent permits
    // another attempt. Enforced by SQLite across processes, not by a mutex.
    version: 5,
    sql: `
DROP INDEX idx_t3_funding_intents_active;
CREATE UNIQUE INDEX idx_t3_funding_intents_active
  ON t3_funding_intents (agent_did)
  WHERE status IN ('intent_created', 'submitted', 'ambiguous', 'succeeded', 'completed');
`
  }
];

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

export function migrate(db: DatabaseSync, migrations: { version: number; sql: string }[] = MIGRATIONS): number {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  const row = db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as
    | { version?: number | null }
    | undefined;
  let current = Number(row?.version ?? 0);
  for (const migration of migrations) {
    if (migration.version <= current) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(migration.sql);
      db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
        migration.version,
        new Date().toISOString()
      );
      db.exec("COMMIT");
      current = migration.version;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return current;
}

export function openDb(path = defaultDbPath()): DatabaseSync {
  const memory = path === ":memory:" || path.startsWith("file::memory:");
  if (!memory) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(db);
  if (!memory) {
    for (const suffix of ["", "-wal", "-shm"]) {
      const file = `${path}${suffix}`;
      if (existsSync(file)) chmodSync(file, 0o600);
    }
  }
  return db;
}

export function tx<T>(db: DatabaseSync, operation: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function allRows<T>(db: DatabaseSync, sql: string, ...params: (string | number | null)[]): T[] {
  return db.prepare(sql).all(...params) as unknown as T[];
}

export function getRow<T>(
  db: DatabaseSync,
  sql: string,
  ...params: (string | number | null)[]
): T | undefined {
  return db.prepare(sql).get(...params) as unknown as T | undefined;
}

export function runSql(
  db: DatabaseSync,
  sql: string,
  ...params: (string | number | null)[]
): { changes: number } {
  const result = db.prepare(sql).run(...params);
  return { changes: Number(result.changes) };
}
