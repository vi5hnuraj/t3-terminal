import { registerWrappedSubname, splitSubname } from "@t3-terminal/ens";
import { ARC_RPC_URL, createEnsChain } from "@t3-terminal/sdk";
import { createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const env = process.env;
const privateKey = readPrivateKey();
const account = privateKeyToAccount(privateKey);
const nameWrapper = readAddress("ENS_NAME_WRAPPER_ADDRESS");
const resolver = readAddress("ENS_PUBLIC_RESOLVER_ADDRESS");
const ensRpcUrl = env.ENS_RPC_URL || env.ARC_RPC_URL || ARC_RPC_URL;
const wallet = createWalletClient({
  account,
  chain: createEnsChain({
    rpcUrl: ensRpcUrl,
    chainId: env.ENS_CHAIN_ID || env.ARC_CHAIN_ID,
    chainName: env.ENS_CHAIN_NAME
  }),
  transport: http(ensRpcUrl)
});

const registrations = [
  {
    kind: "agent",
    name: optionalString("ENS_AGENT_NAME"),
    owner: optionalAddress("ENS_AGENT_OWNER_ADDRESS") ?? optionalAddress("SELLER_AGENT_ADDRESS") ?? account.address
  },
  {
    kind: "principal",
    name: optionalString("ENS_PRINCIPAL_NAME"),
    owner: optionalAddress("ENS_PRINCIPAL_OWNER_ADDRESS") ?? account.address
  }
].filter((registration): registration is { kind: string; name: string; owner: Address } =>
  Boolean(registration.name)
);

if (registrations.length === 0) {
  throw new Error("ENS_AGENT_NAME or ENS_PRINCIPAL_NAME required");
}

const results = [];
for (const registration of registrations) {
  const hash = await registerWrappedSubname({
    wallet,
    nameWrapper,
    name: registration.name,
    owner: registration.owner,
    resolver,
    ttl: uint64("ENS_SUBNAME_TTL", 0n),
    fuses: uint32("ENS_SUBNAME_FUSES", 0),
    expiry: subnameExpiry()
  });
  const parts = splitSubname(registration.name);
  results.push({ ...registration, ...parts, txHash: hash });
}

console.log(JSON.stringify({ registered: results }, null, 2));

function readPrivateKey(): Hex {
  const value = env.ENS_REGISTRAR_PRIVATE_KEY || env.MIRROR_PRIVATE_KEY || env.SELLER_PRIVATE_KEY;
  if (!value || !/^0x[a-fA-F0-9]{64}$/.test(value)) {
    throw new Error("ENS_REGISTRAR_PRIVATE_KEY, MIRROR_PRIVATE_KEY, or SELLER_PRIVATE_KEY required");
  }
  return value as Hex;
}

function readAddress(key: string): Address {
  const value = optionalAddress(key);
  if (!value) throw new Error(`${key} required`);
  return value;
}

function optionalAddress(key: string): Address | undefined {
  const value = env[key];
  if (!value) return undefined;
  if (!/^0x[a-fA-F0-9]{40}$/.test(value)) throw new Error(`${key} invalid`);
  return value as Address;
}

function optionalString(key: string): string | undefined {
  return env[key]?.trim() || undefined;
}

function subnameExpiry(): bigint {
  if (env.ENS_SUBNAME_EXPIRY) return BigInt(env.ENS_SUBNAME_EXPIRY);
  return BigInt(Math.floor(Date.now() / 1000) + 31_536_000);
}

function uint64(key: string, fallback: bigint): bigint {
  const value = env[key];
  if (!value) return fallback;
  const parsed = BigInt(value);
  if (parsed < 0n || parsed > 18_446_744_073_709_551_615n) throw new Error(`${key} invalid`);
  return parsed;
}

function uint32(key: string, fallback: number): number {
  const value = env[key];
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 4_294_967_295) {
    throw new Error(`${key} invalid`);
  }
  return parsed;
}
