/**
 * Explicit environment allowlists for child processes.
 *
 * Child processes never inherit the full parent environment. Only listed keys
 * are copied from the parent. T3 keys, agent API keys, encryption keys, wallet
 * private keys, and secret file paths must never be added to these lists.
 */

export const RUNTIME_ENV_KEYS: readonly string[] = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "USER",
  "LOGNAME",
  "SHELL",
  "PNPM_HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "NODE_ENV",
  "FORCE_COLOR",
  // Windows needs these to resolve and run programs. None hold secrets.
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA"
];

/**
 * Non-secret T3 Terminal and Arc configuration for local demo services.
 * Wallet private keys are intentionally absent.
 */
export const SERVICE_CONFIG_ENV_KEYS: readonly string[] = [
  "ARC_RPC_URL",
  "ARC_CHAIN_ID",
  "ARC_USDC_ADDRESS",
  "ARC_USDC_TOKEN_NAME",
  "ARC_USDC_TOKEN_VERSION",
  "T3_TERMINAL_ESCROW_ADDRESS",
  "T3_TERMINAL_REPUTATION_ADDRESS",
  "T3_TERMINAL_EVIDENCE_BASE_URL",
  "T3_TERMINAL_ATTESTER_API_KEY",
  "SELLER_BASE_URL",
  "SELLER_PRICE_USDC",
  "SELLER_AGENT_ADDRESS",
  "SELLER_MODE",
  "SELLER_X402_ENDPOINT",
  "T3_TERMINAL_GOOD_SELLER_BASE_URL",
  "T3_TERMINAL_BAD_SELLER_BASE_URL"
];

/**
 * Environment for the MCP buyer child. The attester API key is the one scoped
 * service credential the buyer needs for evidence reads. It is not a T3 key.
 * BUYER_PRIVATE_KEY and SELLER_PRIVATE_KEY are intentionally absent.
 */
export const MCP_CHILD_ENV_KEYS: readonly string[] = [
  ...RUNTIME_ENV_KEYS,
  ...SERVICE_CONFIG_ENV_KEYS,
  "BUYER_AGENT_ADDRESS",
  "ENS_PUBLIC_RESOLVER_ADDRESS",
  "ENS_AGENT_NAME",
  "ENS_RPC_URL",
  "ENS_CHAIN_ID",
  "ENS_CHAIN_NAME"
];

export const SERVICE_CHILD_ENV_KEYS: readonly string[] = [
  ...RUNTIME_ENV_KEYS,
  ...SERVICE_CONFIG_ENV_KEYS
];

export function buildChildEnv(
  source: NodeJS.ProcessEnv,
  allowedKeys: readonly string[],
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  // Windows variable names are case-insensitive ("Path", "SystemRoot"), so match
  // them that way and emit the allowlisted spelling. Elsewhere, match exactly.
  const normalize = (key: string) => (platform === "win32" ? key.toUpperCase() : key);
  const allowed = new Map(allowedKeys.map((key) => [normalize(key), key]));
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== "string") continue;
    const allowedKey = allowed.get(normalize(key));
    if (allowedKey === undefined) continue;
    result[allowedKey] = value;
  }
  return result;
}
