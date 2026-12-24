import { randomBytes } from "node:crypto";
import type { DelegationDocument } from "./delegation.js";

/**
 * T3 client boundary for user onboarding.
 *
 * The mock implementation is the safe default and never talks to T3. The live
 * implementation consumes a single-use approval gate before every live call and
 * never chains a follow-up live operation.
 */
export type T3CreditReport = {
  creditSource: "unknown" | "t3_usage_ledger";
  creditDelta: number | null;
  confidence: "none" | "medium" | "high";
  note?: string;
};

export type T3AgentCreation = {
  agentDid: string;
  apiKey: string;
  keyId: string;
};

export type T3ActivityProof = {
  seqNo: number;
  hash: string;
  actor: string;
  onBehalfOf: string;
  callerType?: "agent" | "human" | "service";
  contract?: string;
  functionName?: string;
  outcome: "success" | "denied" | "error";
};

export type T3ActivityEntry = {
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

export type T3CheckResult = {
  result: Record<string, unknown>;
  credit: T3CreditReport;
  activity: T3ActivityProof | null;
  operationId?: string;
  approvalGateId?: string;
};

export type T3LiveProbeResult = {
  outcome: "confirmed_denied" | "inconclusive" | "succeeded" | "error";
  httpStatus: number | null;
  reason: string | null;
};

export type T3ClientError = Error & {
  httpStatus?: number;
  reason?: string;
  credit?: T3CreditReport;
  safe?: boolean;
};

export interface T3Client {
  readonly kind: "mock" | "live";
  initializeSession?(input: { approvalNonce: string }): Promise<{ credit: T3CreditReport }>;
  readContractVersion?(input: {
    contractName: string;
    agentDid?: string;
    provisionAttemptId?: string;
    approvalNonce: string;
  }): Promise<{ version: string; credit: T3CreditReport; operationId?: string; approvalGateId?: string }>;
  readBalance?(input: { approvalNonce: string }): Promise<{ available: number; credit: T3CreditReport }>;
  listAgentsPage?(input: {
    orgDid: string;
    cursor?: string;
    limit?: number;
    approvalNonce: string;
  }): Promise<{
    agents: Array<{ did: string; name: string }>;
    nextCursor: string | null;
    unclassified: number | null;
    credit: T3CreditReport;
  }>;
  readDelegationDocument?(input: {
    purpose: string;
    agentDid?: string;
    approvalNonce: string;
  }): Promise<{ document: DelegationDocument; credit: T3CreditReport; operationId?: string }>;
  createAgent(input: {
    name: string;
    userIdHash: string;
    approvalNonce?: string;
  }): Promise<{ agent: T3AgentCreation; credit: T3CreditReport; operationId?: string; approvalGateId?: string }>;
  grantCheck(input: {
    agentDid: string;
    beforeDocumentHash?: string;
    approvalNonce?: string;
  }): Promise<{ credit: T3CreditReport; preservedRows?: string[]; operationId?: string; approvalGateId?: string }>;
  probePermission?(input: {
    agentDid: string;
    apiKey: string;
    functionName: "store" | "forget";
    input: Record<string, unknown>;
    approvalNonce: string;
  }): Promise<{
    result: T3LiveProbeResult;
    credit: T3CreditReport;
    operationId?: string;
    approvalGateId?: string;
  }>;
  fundAgent?(input: {
    agentDid: string;
    amountBaseUnits: number;
    fromOrg: string;
    approvalNonce: string;
  }): Promise<{
    seqNo: number;
    credit: T3CreditReport;
    operationId?: string;
    approvalGateId?: string;
    fundingIntentId?: string;
  }>;
  revokeAgent(input: {
    agentDid: string;
    approvalNonce?: string;
  }): Promise<{ credit: T3CreditReport; operationId?: string; approvalGateId?: string }>;
  invokeCheck(input: {
    apiKey: string;
    agentDid: string;
    rules: Record<string, unknown>;
    approvalNonce?: string;
  }): Promise<T3CheckResult>;
  readActivity?(input: {
    agentDid: string;
    functionName?: string;
    outcome?: "success" | "denied" | "error";
    fromMs?: number;
    toMs?: number;
    beforeSeq?: number;
    limit?: number;
    paginate?: boolean;
    approvalNonce: string;
  }): Promise<{ entries: T3ActivityEntry[]; nextSeq: number | null; credit: T3CreditReport }>;
  readAgentStateForReconciliation?(input: {
    agentDid: string;
    approvalNonce: string;
  }): Promise<{
    operationId: string;
    approvalGateId: string;
    outcome: "exists" | "absent_unverified" | "ambiguous";
    complete: boolean;
    pagesScanned: number;
    unclassified: number | null;
    duplicateEntries: boolean;
    limitations: string[];
    credit: T3CreditReport;
  }>;
}

export type MockT3Behavior = {
  createAgentFails?: boolean;
  createAgentDelayMs?: number;
  grantCheckDelayMs?: number;
  grantCheckFails?: boolean;
  invokeCheckFails?: { status?: number; reason?: string } | null;
  actorMismatch?: boolean;
  missingActivity?: boolean;
  checkCredit?: T3CreditReport;
  adminCredit?: T3CreditReport;
  omitActivity?: boolean;
};

export type MockT3Client = T3Client & {
  readonly kind: "mock";
  readonly calls: { method: string; agentDid?: string }[];
  setBehavior(behavior: MockT3Behavior): void;
  setApiKeyFor(agentDid: string, apiKey: string): void;
  apiKeyFor(agentDid: string): string | undefined;
};

const UNKNOWN: T3CreditReport = {
  creditSource: "unknown",
  creditDelta: null,
  confidence: "none",
  note: "mock T3 client: no authoritative usage data"
};

export const MOCK_RULES_ANSWERS_KEY = "mock-fixed-rules-against-tenant-vault-record";

/**
 * In-memory mock of the small T3 surface needed by onboarding.
 * It never makes network calls and never spends credits.
 */
export function createMockT3Client(behavior: MockT3Behavior = {}): MockT3Client {
  let current: MockT3Behavior = { ...behavior };
  let seq = 1000;
  const apiKeys = new Map<string, string>();
  const calls: { method: string; agentDid?: string }[] = [];

  const adminCredit = (): T3CreditReport => current.adminCredit ?? UNKNOWN;
  const checkCredit = (): T3CreditReport => current.checkCredit ?? UNKNOWN;

  const client: MockT3Client = {
    kind: "mock",
    calls,
    setBehavior(next: MockT3Behavior) {
      current = { ...current, ...next };
    },
    setApiKeyFor(agentDid: string, apiKey: string) {
      apiKeys.set(agentDid, apiKey);
    },
    apiKeyFor(agentDid: string) {
      return apiKeys.get(agentDid);
    },
    async createAgent(input) {
      calls.push({ method: "createAgent" });
      if (current.createAgentDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, current.createAgentDelayMs));
      }
      if (current.createAgentFails) {
        throw mockError(503, "mock createAgent failure");
      }
      const suffix = randomBytes(20).toString("hex");
      const agentDid = `did:t3n:mock${suffix}`;
      const apiKey = `mock_agent_key_${randomBytes(24).toString("hex")}`;
      const keyId = `mock-key-${suffix.slice(0, 8)}`;
      apiKeys.set(agentDid, apiKey);
      void input;
      return { agent: { agentDid, apiKey, keyId }, credit: adminCredit() };
    },
    async grantCheck(input) {
      calls.push({ method: "grantCheck", agentDid: input.agentDid });
      if (current.grantCheckDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, current.grantCheckDelayMs));
      }
      if (current.grantCheckFails) {
        throw mockError(503, "mock grantCheck failure");
      }
      return { credit: adminCredit() };
    },
    async revokeAgent(input) {
      calls.push({ method: "revokeAgent", agentDid: input.agentDid });
      return { credit: adminCredit() };
    },
    async invokeCheck(input) {
      calls.push({ method: "invokeCheck", agentDid: input.agentDid });
      if (current.invokeCheckFails) {
        const failure = current.invokeCheckFails;
        throw mockError(failure.status ?? 502, failure.reason ?? "mock invoke failure");
      }
      const expectedKey = apiKeys.get(input.agentDid);
      if (!expectedKey || expectedKey !== input.apiKey) {
        throw mockError(401, "invalid agent api key");
      }
      let activity: T3ActivityProof | null = null;
      if (!current.missingActivity) {
        seq += 1;
        activity = {
          seqNo: seq,
          hash: randomBytes(32).toString("hex"),
          actor: current.actorMismatch ? "did:t3n:mockotheractor000000000000000000000000" : input.agentDid,
          onBehalfOf: "did:t3n:mocktenant0000000000000000000000000000",
          callerType: "agent",
          contract: "mock:vault",
          functionName: "check",
          outcome: "denied"
        };
        if (activity.actor === input.agentDid) activity.outcome = "success";
      }
      return {
        result: {
          ok: true,
          [MOCK_RULES_ANSWERS_KEY]: true,
          rulesChecked: Object.keys(input.rules).length
        },
        credit: checkCredit(),
        activity
      };
    }
  };
  return client;
}

export function mockError(status: number, reason: string): T3ClientError {
  const error = new Error(reason) as T3ClientError;
  error.httpStatus = status;
  error.reason = reason;
  error.credit = UNKNOWN;
  error.safe = true;
  return error;
}

export function safeT3ErrorDetails(error: unknown): { status: number | null; reason: string } {
  const candidate = error as Partial<T3ClientError>;
  const status = typeof candidate?.httpStatus === "number" ? candidate.httpStatus : null;
  const reason =
    typeof candidate?.reason === "string" && candidate.reason.length <= 200
      ? candidate.reason
      : "T3 operation failed";
  return { status, reason };
}

export function unknownCredit(note = "no authoritative T3 usage source"): T3CreditReport {
  return { creditSource: "unknown", creditDelta: null, confidence: "none", note };
}
