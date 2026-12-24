import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LiveOnboardingError,
  type LiveActivityReport,
  type LiveDelegationDocument,
  type LiveOnboardingConfig,
  type LiveT3Sdk
} from "@t3-terminal/t3";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const t3EnvPath = resolve(repoRoot, "my-t3n-app/.env");

function readLocalEnv(): Record<string, string> {
  if (!existsSync(t3EnvPath)) return {};
  const env: Record<string, string> = {};
  for (const rawLine of readFileSync(t3EnvPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match || !match[1] || match[2] === undefined) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    env[match[1]] = value;
  }
  return env;
}

function readT3Env(key: string): string {
  const local = readLocalEnv();
  return process.env[key]?.trim() || local[key]?.trim() || "";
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
 * Trusted internal SDK adapter for the live agents package. It is not a
 * package export. Approval-gate consumption and operation persistence live in
 * t3LiveClient.ts, before any method on this adapter runs.
 */
export async function createDefaultLiveT3Sdk(
  _config: Pick<LiveOnboardingConfig, "tenantDid" | "orgDid">
): Promise<LiveT3Sdk> {
  const apiKey = readT3Env("T3N_API_KEY");
  if (!apiKey) throw new LiveOnboardingError("T3N_API_KEY is not configured", 503, "missing_t3_api_key");
  const sdk = await import("@terminal3/t3n-sdk");
  let sessionPromise: Promise<{
    client: InstanceType<typeof sdk.T3nClient>;
    orgData: ReturnType<typeof sdk.createOrgDataClientFromSession>;
  }> | undefined;

  const getSession = async () => {
    if (!sessionPromise) {
      sessionPromise = (async () => {
        sdk.setEnvironment("testnet");
        const wasmComponent = await sdk.loadWasmComponent();
        const address = sdk.eth_get_address(apiKey);
        const client = new sdk.T3nClient({
          trustAnchor: await sdk.resolveTrustAnchor("testnet"),
          wasmComponent,
          handlers: { EthSign: sdk.metamask_sign(address, undefined, apiKey) }
        });
        await client.handshake();
        await client.authenticate(sdk.createEthAuthInput(address));
        const orgData = sdk.createOrgDataClientFromSession(client, sdk.getNodeUrl());
        return { client, orgData };
      })();
    }
    try {
      return await sessionPromise;
    } catch (error) {
      sessionPromise = undefined;
      throw error;
    }
  };

  const normalizeError = (error: unknown): never => {
    if (error instanceof LiveOnboardingError) throw error;
    const status = errorHttpStatus(error);
    const reason = errorReason(error);
    if (error instanceof Error) {
      throw new LiveOnboardingError(error.message, status, reason);
    }
    throw new LiveOnboardingError("T3 live operation failed", status, reason);
  };

  return {
    async initAdminSession() {
      await getSession().catch(normalizeError);
    },
    async getContractVersion(contractName) {
      try {
        return await sdk.getContractVersion(sdk.getNodeUrl(), contractName);
      } catch (error) {
        return normalizeError(error);
      }
    },
    async getBalance() {
      try {
        const { client } = await getSession();
        const balance = await client.getBalance();
        return balance.available;
      } catch (error) {
        return normalizeError(error);
      }
    },
    async listAgents(input) {
      try {
        const { orgData } = await getSession();
        const page = await orgData.listAgents(input);
        return {
          agents: page.agents.map((agent) => ({ did: agent.did, name: agent.name })),
          nextCursor: page.next_cursor ?? null,
          // Absent means "not reported", not "zero". Preserve that difference.
          unclassified: typeof page.unclassified === "number" ? page.unclassified : null
        };
      } catch (error) {
        return normalizeError(error);
      }
    },
    async readDelegation() {
      try {
        const { client } = await getSession();
        return (await client.getMemberDelegation()) as LiveDelegationDocument;
      } catch (error) {
        return normalizeError(error);
      }
    },
    async updateDelegation(grant) {
      try {
        const { client } = await getSession();
        return await client.updateMemberDelegation(
          grant as unknown as Parameters<typeof client.updateMemberDelegation>[0]
        );
      } catch (error) {
        return normalizeError(error);
      }
    },
    async createAgent(input) {
      try {
        const { client } = await getSession();
        const result = await client.createAgent(input.orgDid, input.name);
        return {
          agentDid: result.agentDid.value,
          apiKey: result.apiKey,
          keyId: result.keyId
        };
      } catch (error) {
        return normalizeError(error);
      }
    },
    async fundAgent(input) {
      try {
        const { client } = await getSession();
        return await client.fundAgent(input.agentDid, input.amountBaseUnits, {
          fromOrg: input.fromOrg
        });
      } catch (error) {
        return normalizeError(error);
      }
    },
    async deleteAgent(input) {
      try {
        const { client } = await getSession();
        return await client.deleteAgent(input.orgDid, input.agentDid);
      } catch (error) {
        return normalizeError(error);
      }
    },
    async invoke(input) {
      try {
        return await sdk.invoke({
          baseUrl: sdk.getNodeUrl(),
          apiKey: input.apiKey,
          request: {
            contract_id: input.contractId,
            contract_version: input.contractVersion,
            function_name: input.functionName,
            ...(input.piiDid ? { pii_did: input.piiDid } : {}),
            input: input.input
          }
        });
      } catch (error) {
        return normalizeError(error);
      }
    },
    async getActivityLog(input): Promise<LiveActivityReport> {
      try {
        const { client } = await getSession();
        const page = await client.getActivityLog({
          ...(input.did ? { did: input.did } : {}),
          ...(input.outcome ? { outcome: input.outcome } : {}),
          ...(input.functionName ? { function: input.functionName } : {}),
          ...(input.fromMs !== undefined ? { from_ms: input.fromMs } : {}),
          ...(input.toMs !== undefined ? { to_ms: input.toMs } : {}),
          ...(input.beforeSeq !== undefined ? { before_seq: input.beforeSeq } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {})
        });
        return {
          entries: page.entries.map((entry) => ({
            seqNo: entry.seq_no,
            hash: entry.hash,
            timestampMs: entry.timestamp_ms,
            callerType: entry.caller_type,
            actor: entry.actor,
            onBehalfOf: entry.on_behalf_of,
            org: entry.org,
            contract: entry.contract,
            functionName: entry.function,
            outcome: entry.outcome
          })),
          nextSeq: page.next_seq
        };
      } catch (error) {
        return normalizeError(error);
      }
    }
  };
}
