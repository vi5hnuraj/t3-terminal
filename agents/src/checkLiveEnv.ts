import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type CheckStatus = "ok" | "missing" | "invalid" | "manual";

export type ReadinessCheck = {
  group: string;
  key: string;
  status: CheckStatus;
  message: string;
};

export type ReadinessReport = {
  checks: ReadinessCheck[];
  missing: number;
  invalid: number;
  manual: number;
  ok: number;
};

type Env = Record<string, string | undefined>;
type Validator = (value: string) => boolean;

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// Declarative readiness table. Each entry becomes one ReadinessCheck.
type Spec =
  | { group: string; key: string; message: string; required: boolean; validate?: Validator }
  | { group: string; anyOf: string[]; message: string; validate?: Validator }
  | { group: string; file: string; message: string }
  | { group: string; creConfig: true; message: string }
  | { group: string; manual: string; message: string };

const SPECS: Spec[] = [
  { group: "Arc contracts/payment", key: "ARC_RPC_URL", message: "Arc RPC URL", required: true, validate: isHttpUrl },
  { group: "Arc contracts/payment", key: "ARC_CHAIN_ID", message: "Arc chain ID", required: true, validate: isUint },
  { group: "Arc contracts/payment", key: "ARC_USDC_ADDRESS", message: "Arc USDC token address", required: true, validate: isAddress },
  { group: "Arc contracts/payment", key: "ARC_USDC_TOKEN_NAME", message: "USDC EIP-712 token name", required: true },
  { group: "Arc contracts/payment", key: "ARC_USDC_TOKEN_VERSION", message: "USDC EIP-712 token version", required: true },
  { group: "Arc contracts/payment", key: "T3_TERMINAL_ESCROW_ADDRESS", message: "deployed escrow address", required: true, validate: isAddress },
  { group: "Arc contracts/payment", key: "REPUTATION_ADDRESS", message: "deployed reputation address", required: true, validate: isAddress },
  { group: "Arc contracts/payment", key: "VERIFIER_ADDRESS", message: "deployed verifier address", required: true, validate: isAddress },
  { group: "Arc contracts/payment", key: "DEPLOYER_PRIVATE_KEY", message: "funded deployer private key", required: true, validate: isHex64 },
  { group: "Arc contracts/payment", key: "BUYER_PRIVATE_KEY", message: "funded buyer private key", required: true, validate: isHex64 },
  { group: "Arc contracts/payment", key: "SELLER_PRIVATE_KEY", message: "funded seller private key", required: true, validate: isHex64 },
  { group: "Arc contracts/payment", key: "SELLER_AGENT_ADDRESS", message: "optional seller address override", required: false, validate: isAddress },

  { group: "x402 seller", anyOf: ["SELLER_X402_ENDPOINT", "SELLER_BASE_URL"], message: "seller endpoint or base URL", validate: isHttpUrl },
  { group: "x402 seller", key: "SELLER_PRICE_USDC", message: "seller price in USDC", required: false, validate: isPositiveDecimal },
  { group: "x402 seller", key: "X402_FACILITATOR_URL", message: "x402 facilitator URL", required: false, validate: isHttpUrl },

  { group: "ENS", key: "ENS_PUBLIC_RESOLVER_ADDRESS", message: "public resolver address", required: true, validate: isAddress },
  { group: "ENS", key: "ENS_NAME_WRAPPER_ADDRESS", message: "Name Wrapper address", required: true, validate: isAddress },
  { group: "ENS", key: "ENS_PARENT_NAME", message: "owned and wrapped ENS parent name", required: true, validate: isEnsName },
  { group: "ENS", key: "ENS_AGENT_NAME", message: "agent ENS subname", required: true, validate: isLiveEnsName },
  { group: "ENS", key: "ENS_PRINCIPAL_NAME", message: "principal ENS subname", required: true, validate: isLiveEnsName },
  { group: "ENS", anyOf: ["ENS_REGISTRAR_PRIVATE_KEY", "MIRROR_PRIVATE_KEY", "SELLER_PRIVATE_KEY"], message: "subname registrar private key", validate: isHex64 },
  { group: "ENS", anyOf: ["MIRROR_PRIVATE_KEY", "SELLER_PRIVATE_KEY"], message: "ENS/reputation mirror private key", validate: isHex64 },
  { group: "ENS", key: "ENS_RPC_URL", message: "ENS RPC URL", required: false, validate: isHttpUrl },
  { group: "ENS", key: "ENS_CHAIN_ID", message: "ENS chain ID", required: false, validate: isUint },

  { group: "ERC-8004", key: "ERC8004_IDENTITY_REGISTRY", message: "Identity Registry address", required: true, validate: isAddress },
  { group: "ERC-8004", key: "ERC8004_REPUTATION_REGISTRY", message: "Reputation Registry address", required: true, validate: isAddress },
  { group: "ERC-8004", key: "ERC8004_AGENT_ID", message: "registered ERC-8004 agent id", required: true, validate: isUint },
  { group: "ERC-8004", key: "ERC8004_PRINCIPAL_ID", message: "persistent principal id", required: true, validate: isHex64 },
  { group: "ERC-8004", anyOf: ["ERC8004_PRIVATE_KEY", "SELLER_PRIVATE_KEY"], message: "agent registration private key", validate: isHex64 },

  { group: "Principal identity", key: "PRINCIPAL_SPONSOR_PRIVATE_KEY", message: "optional shared sponsor wallet private key", required: false, validate: isHex64 },
  { group: "Principal identity", key: "PRINCIPAL_VERIFIER_ADDRESS", message: "optional custom principal verifier", required: false, validate: isAddress },

  { group: "Optional World ID", key: "WORLD_ID_V4_VERIFIER_ADDRESS", message: "upstream World ID v4 verifier proxy", required: false, validate: isAddress },
  { group: "Optional World ID", key: "WORLD_ID_ACTION", message: "World ID action hash for agent registration", required: false, validate: isUint },
  { group: "Optional World ID", key: "WORLD_ID_RP_ID", message: "World ID relying-party id", required: false, validate: isUint },

  { group: "CRE", key: "CRE_FORWARDER_ADDRESS", message: "Chainlink forwarder address", required: true, validate: isAddress },
  { group: "CRE", key: "CRE_WORKFLOW_OWNER_ADDRESS", message: "CRE workflow owner address", required: true, validate: isAddress },
  { group: "CRE", key: "T3_TERMINAL_EVIDENCE_BASE_URL", message: "public HTTPS evidence service base URL", required: true, validate: isPublicHttpsUrl },
  { group: "CRE", key: "T3_TERMINAL_ATTESTER_API_KEY", message: "Confidential HTTP attester API key", required: true },
  { group: "CRE", creConfig: true, message: "CRE runtime config matches escrow, verifier, and evidence settings" },
  { group: "CRE", file: "cre/secrets.yaml", message: "CRE secrets file" },
  { group: "CRE", file: "cre/dist/workflow.wasm", message: "compiled CRE workflow WASM" },

  { group: "Dashboard", key: "VITE_ARC_RPC_URL", message: "dashboard Arc RPC URL", required: false, validate: isHttpUrl },
  { group: "Dashboard", key: "VITE_ARC_WS_URL", message: "dashboard Arc websocket URL", required: false, validate: isWsUrl },
  { group: "Dashboard", key: "VITE_T3_TERMINAL_ESCROW_ADDRESS", message: "dashboard escrow address", required: true, validate: isAddress },
  { group: "Dashboard", key: "VITE_REPUTATION_ADDRESS", message: "dashboard reputation address", required: true, validate: isAddress },

  { group: "Manual confirmations", manual: "wallet funding", message: "buyer and operator wallets are funded on their target networks" },
  { group: "Manual confirmations", manual: "Arc deployment", message: "contracts are deployed and verified on Arc testnet" },
  { group: "Manual confirmations", manual: "principal registration", message: "`pnpm principal:register:buyer` and `pnpm principal:register:seller` completed" },
  { group: "Manual confirmations", manual: "CRE live run", message: "CRE workflow simulation passed and the workflow is deployed" },
  { group: "Manual confirmations", manual: "ENS permissions", message: "registrar and mirror keys own or are approved for configured ENS names" },
  { group: "Manual confirmations", manual: "ERC-8004 registration", message: "`pnpm identity:register` completed and ERC8004_AGENT_ID was copied into env" }
];

export function readDotEnv(path = resolve(repoRoot, ".env")): Env {
  if (!existsSync(path)) return {};

  const env: Env = {};
  for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match) continue;

    const key = match[1];
    const rawValue = match[2];
    if (!key || rawValue === undefined) continue;
    env[key] = unquote(rawValue.trim());
  }
  return env;
}

export function loadReadinessEnv(cwd = repoRoot, shellEnv: Env = process.env): Env {
  return {
    ...readDotEnv(resolve(cwd, ".env")),
    ...shellEnv
  };
}

export function evaluateLiveReadiness(env: Env = loadReadinessEnv(), cwd = repoRoot): ReadinessReport {
  const checks = SPECS.flatMap((spec) => evaluateSpec(spec, env, cwd));
  return {
    checks,
    ok: checks.filter((check) => check.status === "ok").length,
    missing: checks.filter((check) => check.status === "missing").length,
    invalid: checks.filter((check) => check.status === "invalid").length,
    manual: checks.filter((check) => check.status === "manual").length
  };
}

function evaluateSpec(spec: Spec, env: Env, cwd: string): ReadinessCheck[] {
  const { group, message } = spec;

  if ("manual" in spec) {
    return [{ group, key: spec.manual, status: "manual", message }];
  }
  if ("file" in spec) {
    const status = existsSync(resolve(cwd, spec.file)) ? "ok" : "missing";
    return [{ group, key: spec.file, status, message }];
  }
  if ("creConfig" in spec) {
    return [{ group, key: "cre/config.json", status: creConfigStatus(env, cwd), message }];
  }
  if ("anyOf" in spec) {
    const present = spec.anyOf.filter((key) => env[key]?.trim());
    const key = spec.anyOf.join(" or ");
    if (present.length === 0) return [{ group, key, status: "missing", message }];
    const valid = !spec.validate || present.some((item) => spec.validate!(env[item]!.trim()));
    return [{ group, key, status: valid ? "ok" : "invalid", message }];
  }

  const value = env[spec.key]?.trim();
  if (!value) {
    return spec.required ? [{ group, key: spec.key, status: "missing", message }] : [];
  }
  const status = spec.validate && !spec.validate(value) ? "invalid" : "ok";
  return [{ group, key: spec.key, status, message }];
}

export function formatReadinessReport(report: ReadinessReport): string {
  const lines = ["T3 Terminal live readiness"];
  for (const group of [...new Set(report.checks.map((check) => check.group))]) {
    lines.push("", group);
    for (const check of report.checks.filter((item) => item.group === group)) {
      lines.push(`  [${check.status}] ${check.key} - ${check.message}`);
    }
  }

  lines.push(
    "",
    `Summary: ${report.ok} ok, ${report.missing} missing, ${report.invalid} invalid, ${report.manual} manual checks.`
  );
  if (report.missing || report.invalid) {
    lines.push("Fix missing/invalid items before attempting the live testnet E2E run.");
  }
  return lines.join("\n");
}

function creConfigStatus(env: Env, cwd: string): CheckStatus {
  const path = resolve(cwd, "cre/config.json");
  if (!existsSync(path)) return "missing";

  let config: Record<string, unknown>;
  try {
    config = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return "invalid";
  }

  const matches =
    isField(config.escrowAddress, isAddress) &&
    isField(config.verifierAddress, isAddress) &&
    isField(config.attesterUrl, isPublicHttpsUrl) &&
    isField(config.evidenceBaseUrl, isPublicHttpsUrl) &&
    isField(config.owner, isAddress) &&
    config.secretNamespace === "main" &&
    matchesEnv(config.escrowAddress, env.T3_TERMINAL_ESCROW_ADDRESS) &&
    matchesEnv(config.verifierAddress, env.VERIFIER_ADDRESS) &&
    matchesEnv(config.evidenceBaseUrl, env.T3_TERMINAL_EVIDENCE_BASE_URL) &&
    matchesEnv(config.owner, env.CRE_WORKFLOW_OWNER_ADDRESS) &&
    config.attesterUrl === `${String(config.evidenceBaseUrl).replace(/\/$/, "")}/t3-terminal/evaluate`;
  return matches ? "ok" : "invalid";
}

function unquote(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function isAddress(value: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/.test(value);
}

// Covers both private keys and bytes32 values.
function isHex64(value: string): boolean {
  return /^0x[a-fA-F0-9]{64}$/.test(value);
}

function isHttpUrl(value: string): boolean {
  return hasProtocol(value, ["http:", "https:"]);
}

function isPublicHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  } catch {
    return false;
  }
}

function isWsUrl(value: string): boolean {
  return hasProtocol(value, ["ws:", "wss:"]);
}

function hasProtocol(value: string, protocols: string[]): boolean {
  try {
    return protocols.includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function isUint(value: string): boolean {
  try {
    return BigInt(value) >= 0n;
  } catch {
    return false;
  }
}

function isPositiveDecimal(value: string): boolean {
  return /^(0|[1-9]\d*)(\.\d{1,6})?$/.test(value) && Number(value) > 0;
}

function isEnsName(value: string): boolean {
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value);
}

function isLiveEnsName(value: string): boolean {
  return isEnsName(value) && !value.includes("replace-me");
}

function isField(value: unknown, validate: Validator): boolean {
  return typeof value === "string" && validate(value);
}

function matchesEnv(value: unknown, envValue: string | undefined): boolean {
  if (!envValue?.trim()) return true;
  return typeof value === "string" && value.toLowerCase() === envValue.trim().toLowerCase();
}

function isMainModule(): boolean {
  const entrypoint = process.argv[1];
  return entrypoint !== undefined && fileURLToPath(import.meta.url) === resolve(entrypoint);
}

if (isMainModule()) {
  const report = evaluateLiveReadiness(loadReadinessEnv());
  console.log(formatReadinessReport(report));
  if (report.missing || report.invalid) process.exit(1);
}
