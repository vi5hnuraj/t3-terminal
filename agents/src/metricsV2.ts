import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { allRows, getRow, runSql } from "./db.js";
import type { MetricsEvent as LegacyMetricsEvent } from "./metricsStore.js";

export type EventKind = "production" | "demo" | "local-test" | "audit" | "legacy";
export type ActorType = "user_agent" | "tenant_admin" | "demo_user" | "system";
export type CreditSource = "t3_usage_ledger" | "t3_org_usage_report" | "unknown" | "not_applicable";

export type MetricsEventV2 = {
  schemaVersion: 2;
  eventId: string;
  environment: string;
  eventKind: EventKind;
  actorType: ActorType;
  operation: string;
  userIdHash: string | null;
  visitorDid: string | null;
  agentOperationId: string | null;
  creditSource: CreditSource;
  creditDelta: number | null;
  creditDeltaUnit: "base_units" | null;
  timestamp: string;
  paymentId: string | null;
  metadata?: Record<string, unknown>;
};

export type MetricsEventV2Input = Omit<
  MetricsEventV2,
  "schemaVersion" | "eventId" | "timestamp" | "creditDeltaUnit"
> & {
  eventId?: string;
  timestamp?: string;
};

type MetricsRow = {
  event_id: string;
  schema_version: number;
  environment: string;
  event_kind: string;
  actor_type: string;
  operation: string;
  user_id_hash: string | null;
  visitor_did: string | null;
  agent_operation_id: string | null;
  credit_source: string;
  credit_delta: number | null;
  credit_delta_unit: string | null;
  timestamp: string;
  payment_id: string | null;
  metadata_json: string | null;
};

export class MetricsError extends Error {}

export function environmentKind(environment: string): EventKind {
  if (environment === "production") return "production";
  if (environment === "demo") return "demo";
  if (environment === "audit") return "audit";
  return "local-test";
}

export function appendMetricsEventV2(db: DatabaseSync, input: MetricsEventV2Input): MetricsEventV2 {
  const event: MetricsEventV2 = {
    schemaVersion: 2,
    eventId: input.eventId ?? randomUUID(),
    environment: input.environment,
    eventKind: input.eventKind,
    actorType: input.actorType,
    operation: input.operation,
    userIdHash: input.userIdHash,
    visitorDid: input.visitorDid,
    agentOperationId: input.agentOperationId,
    creditSource: input.creditSource,
    creditDelta: input.creditDelta,
    creditDeltaUnit: input.creditDelta === null ? null : "base_units",
    timestamp: input.timestamp ?? new Date().toISOString(),
    paymentId: input.paymentId,
    metadata: input.metadata
  };
  runSql(
    db,
    "INSERT INTO metrics_events (event_id, schema_version, environment, event_kind, actor_type, operation, user_id_hash, visitor_did, agent_operation_id, credit_source, credit_delta, credit_delta_unit, timestamp, payment_id, metadata_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    event.eventId,
    event.schemaVersion,
    event.environment,
    event.eventKind,
    event.actorType,
    event.operation,
    event.userIdHash,
    event.visitorDid,
    event.agentOperationId,
    event.creditSource,
    event.creditDelta,
    event.creditDeltaUnit,
    event.timestamp,
    event.paymentId,
    input.metadata ? JSON.stringify(input.metadata) : null
  );
  return event;
}

export function readMetricsEventsV2(db: DatabaseSync): MetricsEventV2[] {
  const rows = allRows<MetricsRow>(db, "SELECT * FROM metrics_events ORDER BY timestamp ASC");
  return rows.map((row) => ({
    schemaVersion: 2,
    eventId: row.event_id,
    environment: row.environment,
    eventKind: row.event_kind as EventKind,
    actorType: row.actor_type as ActorType,
    operation: row.operation,
    userIdHash: row.user_id_hash,
    visitorDid: row.visitor_did,
    agentOperationId: row.agent_operation_id,
    creditSource: row.credit_source as CreditSource,
    creditDelta: row.credit_delta,
    creditDeltaUnit: (row.credit_delta_unit as "base_units" | null) ?? null,
    timestamp: row.timestamp,
    paymentId: row.payment_id,
    metadata: row.metadata_json ? (JSON.parse(row.metadata_json) as Record<string, unknown>) : undefined
  }));
}

export type MetricsSnapshotV2 = {
  schemaVersion: 2;
  generatedAt: string;
  source: "sqlite-metrics-v2+legacy-jsonl";
  environment: string;
  labels: {
    verifiedWallets: string;
    activeUserDids: string;
    genuineUsers: string;
  };
  adoption: {
    verifiedWallets: number;
    registeredUserDids: number;
    activeAgents: number;
    revokedAgents: number;
    activeUserDids: number;
    activeUserDidsWindowDays: number;
    activeUserDidsInWindow: number;
    genuineUsers: number;
    successfulAgentOperations: number;
    failedAgentOperations: number;
    tenantAdminOperations: number;
    tenantAdminSessionInitOperations: number;
    agentCreditsConsumedBaseUnits: number;
    agentCreditsUnknownOperations: number;
    tenantAdminCreditsConsumedBaseUnits: number;
    tenantAdminCreditsUnknownOperations: number;
    excludedEvents: {
      demo: number;
      localTest: number;
      audit: number;
      legacy: number;
    };
  };
  operations: {
    successfulAgentChecks: number;
    failedAgentChecks: number;
    agentChecksWithUnverifiedActor: number;
    t3CreditsUnit: string;
  };
  demo: {
    events: number;
    escrowsReleased: number;
    escrowsRefunded: number;
    confidentialVerificationsRun: number;
    excludedFromAdoption: true;
  };
  legacy: {
    events: number;
    uniqueDids: number;
    t3CreditsConsumedAsRecorded: number;
    escrowsReleased: number;
    escrowsRefunded: number;
    confidentialVerificationsRun: number;
    excludedFromAdoption: true;
    note: string;
  };
  totals: {
    events: number;
    byKind: Record<EventKind, number>;
  };
};

export function readMetricsV2(
  db: DatabaseSync,
  options: { legacyEvents: LegacyMetricsEvent[]; now?: number; activeWindowDays?: number; environment: string }
): MetricsSnapshotV2 {
  const now = options.now ?? Date.now();
  const windowDays = options.activeWindowDays ?? 30;
  const windowStart = now - windowDays * 86_400_000;
  const events = readMetricsEventsV2(db);
  const legacyEvents = options.legacyEvents;

  const verifiedWallets = Number(
    getRow<{ count: number }>(db, "SELECT COUNT(*) AS count FROM users WHERE status = 'active'")?.count ??
      0
  );
  const agentCounts = getRow<{ registered: number; active: number; revoked: number }>(
    db,
    "SELECT COUNT(*) AS registered, SUM(CASE WHEN status IN ('active','grant_pending') THEN 1 ELSE 0 END) AS active, SUM(CASE WHEN status = 'revoked' THEN 1 ELSE 0 END) AS revoked FROM agents"
  );
  const registeredUserDids = Number(agentCounts?.registered ?? 0);
  const activeAgents = Number(agentCounts?.active ?? 0);
  const revokedAgents = Number(agentCounts?.revoked ?? 0);

  const byKind: Record<EventKind, number> = {
    production: 0,
    demo: 0,
    "local-test": 0,
    audit: 0,
    legacy: legacyEvents.length
  };
  let successfulAgentOperations = 0;
  let failedAgentOperations = 0;
  let tenantAdminOperations = 0;
  let tenantAdminSessionInitOperations = 0;
  let agentCreditsConsumedBaseUnits = 0;
  let agentCreditsUnknownOperations = 0;
  let tenantAdminCreditsConsumedBaseUnits = 0;
  let tenantAdminCreditsUnknownOperations = 0;
  let agentChecksWithUnverifiedActor = 0;
  const genuineUserIds = new Set<string>();
  const windowUserIds = new Set<string>();

  let demoEvents = 0;
  let escrowsReleased = 0;
  let escrowsRefunded = 0;
  let confidentialVerificationsRun = 0;

  for (const event of events) {
    byKind[event.eventKind] = (byKind[event.eventKind] ?? 0) + 1;

    if (event.eventKind === "demo") {
      demoEvents += 1;
      const status = event.metadata?.escrowStatus;
      if (status === "released") escrowsReleased += 1;
      if (status === "refunded") escrowsRefunded += 1;
      if (event.metadata?.preset === "confidential") confidentialVerificationsRun += 1;
      continue;
    }
    if (event.eventKind !== "production") continue;

    const outcome = event.metadata?.outcome;
    const isAgentOp = event.actorType === "user_agent" && event.operation === "t3_agent_check";
    const isAdminOp = event.actorType === "tenant_admin";
    if (event.operation === "t3_agent_session_init") {
      tenantAdminSessionInitOperations += 1;
    } else if (isAdminOp) {
      tenantAdminOperations += 1;
    }

    if (isAgentOp) {
      if (outcome === "success") {
        successfulAgentOperations += 1;
        if (event.userIdHash) {
          genuineUserIds.add(event.userIdHash);
          if (Date.parse(event.timestamp) >= windowStart) windowUserIds.add(event.userIdHash);
        }
        if (event.metadata?.actorVerified !== true) agentChecksWithUnverifiedActor += 1;
      } else {
        failedAgentOperations += 1;
      }
    }

    if (event.actorType === "user_agent" || isAdminOp) {
      const known =
        event.creditSource !== "unknown" &&
        event.creditSource !== "not_applicable" &&
        typeof event.creditDelta === "number" &&
        Number.isFinite(event.creditDelta);
      if (event.actorType === "user_agent") {
        if (known) agentCreditsConsumedBaseUnits += event.creditDelta as number;
        else agentCreditsUnknownOperations += 1;
      } else if (isAdminOp) {
        if (known) tenantAdminCreditsConsumedBaseUnits += event.creditDelta as number;
        else tenantAdminCreditsUnknownOperations += 1;
      }
    }
  }

  const legacyUniqueDids = new Set<string>();
  let legacyCredits = 0;
  let legacyReleased = 0;
  let legacyRefunded = 0;
  let legacyConfidential = 0;
  for (const event of legacyEvents) {
    if (event.did) legacyUniqueDids.add(event.did);
    if (event.escrowStatus === "released") legacyReleased += 1;
    if (event.escrowStatus === "refunded") legacyRefunded += 1;
    if (event.preset === "confidential" && event.verdict) legacyConfidential += 1;
    if (event.creditMeasured !== false && Number.isFinite(event.creditChargeDelta)) {
      legacyCredits += event.creditChargeDelta;
    }
  }
  return {
    schemaVersion: 2,
    generatedAt: new Date(now).toISOString(),
    source: "sqlite-metrics-v2+legacy-jsonl",
    environment: options.environment,
    labels: {
      verifiedWallets:
        "Wallets that proved control with a signature. This is not a claim about a person.",
      activeUserDids:
        "Distinct verified wallets with at least one successful T3 agent operation in the period.",
      genuineUsers:
        "Distinct verified wallets with at least one successful T3 agent operation in production. Demo, local-test, audit, and legacy events do not count."
    },
    adoption: {
      verifiedWallets,
      registeredUserDids,
      activeAgents,
      revokedAgents,
      activeUserDids: genuineUserIds.size,
      activeUserDidsWindowDays: windowDays,
      activeUserDidsInWindow: windowUserIds.size,
      genuineUsers: genuineUserIds.size,
      successfulAgentOperations,
      failedAgentOperations,
      tenantAdminOperations,
      tenantAdminSessionInitOperations,
      agentCreditsConsumedBaseUnits,
      agentCreditsUnknownOperations,
      tenantAdminCreditsConsumedBaseUnits,
      tenantAdminCreditsUnknownOperations,
      excludedEvents: {
        demo: demoEvents,
        localTest: byKind["local-test"] ?? 0,
        audit: byKind.audit ?? 0,
        legacy: legacyEvents.length
      }
    },
    operations: {
      successfulAgentChecks: successfulAgentOperations,
      failedAgentChecks: failedAgentOperations,
      agentChecksWithUnverifiedActor,
      t3CreditsUnit: "base units (1 credit = 1000000)"
    },
    demo: {
      events: demoEvents,
      escrowsReleased,
      escrowsRefunded,
      confidentialVerificationsRun,
      excludedFromAdoption: true
    },
    legacy: {
      events: legacyEvents.length,
      uniqueDids: legacyUniqueDids.size,
      t3CreditsConsumedAsRecorded: legacyCredits,
      escrowsReleased: legacyReleased,
      escrowsRefunded: legacyRefunded,
      confidentialVerificationsRun: legacyConfidential,
      excludedFromAdoption: true,
      note: "Historical events from agents/.metrics.jsonl (schema v1). Kept unchanged and excluded from genuine adoption metrics."
    },
    totals: {
      events: events.length + legacyEvents.length,
      byKind
    }
  };
}

export function findProofEventV2(
  db: DatabaseSync,
  paymentId: string
): { event: MetricsEventV2; metadata: Record<string, unknown> } | undefined {
  const row = getRow<MetricsRow>(
    db,
    "SELECT * FROM metrics_events WHERE lower(payment_id) = lower(?) ORDER BY timestamp DESC LIMIT 1",
    paymentId
  );
  if (!row) return undefined;
  return {
    event: {
      schemaVersion: 2,
      eventId: row.event_id,
      environment: row.environment,
      eventKind: row.event_kind as EventKind,
      actorType: row.actor_type as ActorType,
      operation: row.operation,
      userIdHash: row.user_id_hash,
      visitorDid: row.visitor_did,
      agentOperationId: row.agent_operation_id,
      creditSource: row.credit_source as CreditSource,
      creditDelta: row.credit_delta,
      creditDeltaUnit: (row.credit_delta_unit as "base_units" | null) ?? null,
      timestamp: row.timestamp,
      paymentId: row.payment_id,
      metadata: row.metadata_json ? (JSON.parse(row.metadata_json) as Record<string, unknown>) : undefined
    },
    metadata: row.metadata_json ? (JSON.parse(row.metadata_json) as Record<string, unknown>) : {}
  };
}
