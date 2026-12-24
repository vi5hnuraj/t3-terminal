import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export function resolveMirrorAgent(env: Record<string, string | undefined>): Address {
  const value = env.MIRROR_AGENT_ADDRESS?.trim() || env.SELLER_AGENT_ADDRESS?.trim();
  if (value) {
    if (!/^0x[a-fA-F0-9]{40}$/.test(value)) throw new Error("mirror agent address invalid");
    return value as Address;
  }

  const sellerKey = env.SELLER_PRIVATE_KEY?.trim();
  if (sellerKey) return privateKeyToAccount(sellerKey as Hex).address;

  throw new Error("MIRROR_AGENT_ADDRESS, SELLER_AGENT_ADDRESS, or SELLER_PRIVATE_KEY required");
}

export function resolveSellerX402Endpoint(env: Record<string, string | undefined>): string {
  const explicit = env.SELLER_X402_ENDPOINT?.trim();
  if (explicit) return validateHttpEndpoint(explicit, "SELLER_X402_ENDPOINT");

  const base = env.SELLER_BASE_URL?.trim();
  if (!base) return "";

  const url = new URL(validateHttpEndpoint(base, "SELLER_BASE_URL"));
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/data`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function resolvePrincipalRecordReference(
  env: Record<string, string | undefined>,
  principalId?: Hex
): string {
  if (!principalId) return "";
  return env.ENS_PRINCIPAL_NAME?.trim() || principalId;
}

function validateHttpEndpoint(value: string, key: string): string {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${key} must use http or https`);
  }
  return value;
}
