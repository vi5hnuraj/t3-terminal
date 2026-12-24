export type LiveDelegationGrant = {
  grantee: string;
  contract_id: string;
  version_req?: string;
  scopes: unknown[];
  allowed_hosts?: string[];
  function: string;
  [key: string]: unknown;
};

export type LiveDelegationDocument = {
  grants: LiveDelegationGrant[];
  discover_dids: string[];
  [key: string]: unknown;
};

export type LiveActivityEntry = {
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

export type LiveActivityReport = {
  entries: LiveActivityEntry[];
  nextSeq: number | null;
};

export type LiveProbeResult = {
  outcome: "confirmed_denied" | "inconclusive" | "succeeded" | "error";
  httpStatus: number | null;
  reason: string | null;
};

export interface LiveT3Sdk {
  initAdminSession(): Promise<void>;
  getContractVersion(contractName: string): Promise<string>;
  getBalance(): Promise<number>;
  listAgents(input: { orgDid: string; cursor?: string; limit?: number }): Promise<{
    agents: Array<{ did: string; name: string }>;
    nextCursor: string | null;
    /** Non-zero means omitted members; null/absent means not reported. */
    unclassified?: number | null;
  }>;
  readDelegation(): Promise<LiveDelegationDocument>;
  updateDelegation(grant: LiveDelegationGrant): Promise<{ preservedRows: string[] }>;
  createAgent(input: { orgDid: string; name: string }): Promise<{
    agentDid: string;
    apiKey: string;
    keyId: string;
  }>;
  fundAgent(input: { agentDid: string; amountBaseUnits: number; fromOrg?: string }): Promise<{ seqNo: number }>;
  deleteAgent(input: { orgDid: string; agentDid: string }): Promise<{
    orgsSwept: number;
    edgesPurged: number;
    registryRecordDeleted: boolean;
  }>;
  invoke(input: {
    apiKey: string;
    contractId: string;
    contractVersion: string;
    functionName: string;
    piiDid?: string;
    input: Record<string, unknown>;
  }): Promise<unknown>;
  getActivityLog(input: {
    did?: string;
    outcome?: "success" | "denied" | "error";
    functionName?: string;
    fromMs?: number;
    toMs?: number;
    beforeSeq?: number;
    limit?: number;
  }): Promise<LiveActivityReport>;
}

export type LiveOnboardingConfig = {
  tenantDid: string;
  orgDid: string;
  vaultContract: string;
  vaultVersion: string;
};

export class LiveOnboardingError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number | null = null,
    readonly reason: string | null = null
  ) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorHttpStatus(error: unknown): number | null {
  if (!isRecord(error)) return null;
  const candidate = error.httpStatus ?? error.status ?? error.statusCode;
  return typeof candidate === "number" && Number.isFinite(candidate) ? candidate : null;
}

function errorReason(error: unknown): string | null {
  if (!isRecord(error)) return null;
  const candidate = error.reason ?? error.detail ?? error.message;
  if (typeof candidate !== "string" || !candidate.trim()) return null;
  const text = candidate.trim();
  return text.length > 200 ? text.slice(0, 200) : text;
}

/**
 * Never classify insufficient credit, an auth failure, a server error, or an
 * unknown refusal as a successful permission-denial probe. Only an explicit
 * HTTP 403 with reason function_not_delegated confirms denial.
 */
export function classifyProbeError(error: unknown): LiveProbeResult {
  const status = errorHttpStatus(error);
  const reason = errorReason(error);
  if (status === 403 && reason === "function_not_delegated") {
    return { outcome: "confirmed_denied", httpStatus: status, reason };
  }
  return { outcome: "inconclusive", httpStatus: status, reason };
}

export function classifyProbeSuccess(): LiveProbeResult {
  return { outcome: "succeeded", httpStatus: null, reason: null };
}
