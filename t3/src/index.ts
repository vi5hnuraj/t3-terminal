export {
  LiveOnboardingError,
  classifyProbeError,
  classifyProbeSuccess,
  type LiveActivityEntry,
  type LiveActivityReport,
  type LiveDelegationDocument,
  type LiveDelegationGrant,
  type LiveOnboardingConfig,
  type LiveProbeResult,
  type LiveT3Sdk
} from "./onboardingClient.js";

export const T3_SETTLEMENT_VERDICTS_ENABLED = false as const;
export const T3_SETTLEMENT_DISABLED_REASON =
  "T3 settlement verdicts are disabled: the deployed vault contract evaluates fixed policy rules and cannot bind specHash, responseHash, and paymentId to sealed deal evidence.";

export type T3Identity = {
  tenantDid: string;
  orgDid: string;
  agentDid: string;
  contractName: string;
  contractVersion: string;
};

export type DealIdentity = {
  buyerDid: string;
  sellerDid: string;
  verifierDid: string;
  ownerDid: string;
};

export type T3CreditMeasurement<T> = {
  result: T;
  before: number;
  after: number;
  delta: number;
};

export function getT3Identity(): T3Identity | null {
  // Legacy identity display only. It never creates a client or makes a T3 call.
  const pick = (key: string): string => process.env[key]?.trim() || "";
  const tenantApiKey = pick("T3N_API_KEY");
  const tenantDid = pick("T3N_TENANT_DID") || pick("TENANT_DID");
  const orgDid = pick("T3N_ORG_DID") || pick("ORG_DID");
  const agentDid = pick("T3N_AGENT_DID") || pick("AGENT_DID");
  const contractName = pick("T3N_VERIFY_CONTRACT_ID") || pick("CONTRACT_NAME");
  const contractVersion = pick("T3N_VERIFY_CONTRACT_VERSION") || pick("CONTRACT_VERSION") || "0.1.0";
  if (!tenantApiKey || !tenantDid || !orgDid || !agentDid || !contractName) return null;
  return { tenantDid, orgDid, agentDid, contractName, contractVersion };
}

export function verifierBackend(): "local" | "t3" {
  return process.env.T3_TERMINAL_VERIFIER_BACKEND === "t3" ? "t3" : "local";
}

function legacyDisabled(operation: string): never {
  throw new Error(
    `${operation} is disabled: legacy ungated T3 operations are not available; use the approval-gated live client in @t3-terminal/agents`
  );
}

export function assertContractVersionMatches(expected: string, actual: string): void {
  const cleanExpected = expected.trim();
  const cleanActual = actual.trim();
  if (!cleanExpected) throw new Error("T3 expected contract version is empty");
  if (!cleanActual) throw new Error("T3 actual contract version is empty");
  if (cleanExpected !== cleanActual) {
    throw new Error(`T3 contract version mismatch: expected ${cleanExpected}, got ${cleanActual}`);
  }
}

export async function verifyT3ContractVersion(): Promise<{ expected: string; actual: string }> {
  return legacyDisabled("verifyT3ContractVersion");
}

export async function runConfidentialCheck(_input: {
  paymentId: `0x${string}`;
  specHash: `0x${string}`;
  responseHash: `0x${string}`;
}): Promise<never> {
  throw new Error(T3_SETTLEMENT_DISABLED_REASON);
}

export async function getOrCreateVisitorDid(_visitorId: string): Promise<string> {
  return legacyDisabled("getOrCreateVisitorDid");
}

export async function getCreditBalance(): Promise<number> {
  return legacyDisabled("getCreditBalance");
}

export function createCreditMeter(
  readBalance: () => Promise<number>
): <T>(operation: () => Promise<T>) => Promise<T3CreditMeasurement<T>> {
  let lock: Promise<unknown> = Promise.resolve();

  const run = async <T>(operation: () => Promise<T>): Promise<T3CreditMeasurement<T>> => {
    const before = await readBalance();
    if (!Number.isFinite(before) || before < 0) {
      throw new Error("T3 credit balance read failed");
    }
    const result = await operation();
    const after = await readBalance();
    if (!Number.isFinite(after) || after < 0) {
      throw new Error("T3 credit balance read failed");
    }
    return { result, before, after, delta: Math.max(0, before - after) };
  };

  return <T>(operation: () => Promise<T>): Promise<T3CreditMeasurement<T>> => {
    const next = lock.then(
      () => run(operation),
      () => run(operation)
    );
    lock = next.catch(() => undefined);
    return next;
  };
}

export const measureT3Credits = createCreditMeter(getCreditBalance);

export function safeErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return "unknown error";
}
