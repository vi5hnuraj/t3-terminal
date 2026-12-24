import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  evaluateLiveReadiness,
  formatReadinessReport,
  loadReadinessEnv,
  readDotEnv
} from "../src/checkLiveEnv.js";

const address = "0x0000000000000000000000000000000000000001";
const privateKey = `0x${"1".repeat(64)}`;
const bytes32 = `0x${"2".repeat(64)}`;

test("reads .env files without printing secret values", () => {
  const dir = tempDir();
  try {
    writeFileSync(
      join(dir, ".env"),
      [
        "# comment",
        "BUYER_PRIVATE_KEY=0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        'ARC_USDC_TOKEN_NAME="USDC"',
        "ARC_USDC_TOKEN_VERSION='2'",
        "IGNORED LINE"
      ].join("\n")
    );

    assert.deepEqual(readDotEnv(join(dir, ".env")), {
      BUYER_PRIVATE_KEY: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ARC_USDC_TOKEN_NAME: "USDC",
      ARC_USDC_TOKEN_VERSION: "2"
    });
    assert.equal(loadReadinessEnv(dir, { ARC_USDC_TOKEN_NAME: "override" }).ARC_USDC_TOKEN_NAME, "override");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("passes machine-checkable live readiness with complete env and files", () => {
  const dir = tempDir();
  try {
    const env = validEnv();
    writeCreFiles(dir, env);
    const report = evaluateLiveReadiness(env, dir);
    const output = formatReadinessReport(report);

    assert.equal(report.missing, 0);
    assert.equal(report.invalid, 0);
    assert.equal(report.manual, 6);
    assert.equal(output.includes(privateKey), false);
    assert.equal(output.includes("attester-token"), false);
    assert.match(output, /Summary: \d+ ok, 0 missing, 0 invalid, 6 manual checks/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reports missing and invalid live readiness items", () => {
  const dir = tempDir();
  try {
    const env = validEnv();
    writeCreFiles(dir, env);
    const report = evaluateLiveReadiness(
      {
        ...env,
        BUYER_PRIVATE_KEY: "not-a-key",
        ENS_AGENT_NAME: "bad name",
        ENS_PRINCIPAL_NAME: "operator.replace-me.eth",
        T3_TERMINAL_EVIDENCE_BASE_URL: "http://localhost:8787",
        SELLER_X402_ENDPOINT: "ftp://seller.example/data",
        SELLER_BASE_URL: undefined,
        SELLER_PRICE_USDC: "-1",
        VITE_REPUTATION_ADDRESS: ""
      },
      dir
    );

    assert.equal(statusFor(report, "BUYER_PRIVATE_KEY"), "invalid");
    assert.equal(statusFor(report, "ENS_AGENT_NAME"), "invalid");
    assert.equal(statusFor(report, "ENS_PRINCIPAL_NAME"), "invalid");
    assert.equal(statusFor(report, "T3_TERMINAL_EVIDENCE_BASE_URL"), "invalid");
    assert.equal(statusFor(report, "SELLER_X402_ENDPOINT or SELLER_BASE_URL"), "invalid");
    assert.equal(statusFor(report, "SELLER_PRICE_USDC"), "invalid");
    assert.equal(statusFor(report, "VITE_REPUTATION_ADDRESS"), "missing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reports mismatched CRE runtime config", () => {
  const dir = tempDir();
  try {
    const env = validEnv();
    writeCreFiles(dir, { ...env, VERIFIER_ADDRESS: "0x0000000000000000000000000000000000000002" });
    const report = evaluateLiveReadiness(env, dir);

    assert.equal(statusFor(report, "cre/config.json"), "invalid");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function validEnv(): Record<string, string> {
  return {
    ARC_RPC_URL: "https://rpc.testnet.arc.network",
    ARC_CHAIN_ID: "5042002",
    ARC_USDC_ADDRESS: address,
    ARC_USDC_TOKEN_NAME: "USDC",
    ARC_USDC_TOKEN_VERSION: "2",
    T3_TERMINAL_ESCROW_ADDRESS: address,
    REPUTATION_ADDRESS: address,
    VERIFIER_ADDRESS: address,
    DEPLOYER_PRIVATE_KEY: privateKey,
    BUYER_PRIVATE_KEY: privateKey,
    SELLER_PRIVATE_KEY: privateKey,
    SELLER_X402_ENDPOINT: "https://seller.example/data",
    SELLER_PRICE_USDC: "1",
    X402_FACILITATOR_URL: "https://x402.org/facilitator",
    ENS_PUBLIC_RESOLVER_ADDRESS: address,
    ENS_NAME_WRAPPER_ADDRESS: address,
    ENS_PARENT_NAME: "agents.t3-terminal.eth",
    ENS_AGENT_NAME: "data-oracle.agents.t3-terminal.eth",
    ENS_PRINCIPAL_NAME: "alice.people.t3-terminal.eth",
    ENS_RPC_URL: "https://ethereum-sepolia-rpc.publicnode.com",
    ENS_CHAIN_ID: "11155111",
    ERC8004_IDENTITY_REGISTRY: address,
    ERC8004_REPUTATION_REGISTRY: address,
    ERC8004_AGENT_ID: "42",
    ERC8004_PRINCIPAL_ID: bytes32,
    ERC8004_PRIVATE_KEY: privateKey,
    CRE_FORWARDER_ADDRESS: address,
    CRE_WORKFLOW_OWNER_ADDRESS: address,
    T3_TERMINAL_EVIDENCE_BASE_URL: "https://evidence.example",
    T3_TERMINAL_ATTESTER_API_KEY: "attester-token",
    VITE_ARC_RPC_URL: "https://rpc.testnet.arc.network",
    VITE_ARC_WS_URL: "wss://rpc.testnet.arc.network",
    VITE_T3_TERMINAL_ESCROW_ADDRESS: address,
    VITE_REPUTATION_ADDRESS: address
  };
}

function writeCreFiles(dir: string, env: Record<string, string>) {
  mkdirSync(join(dir, "cre", "dist"), { recursive: true });
  writeFileSync(
    join(dir, "cre", "config.json"),
    JSON.stringify(
      {
        escrowAddress: env.T3_TERMINAL_ESCROW_ADDRESS,
        verifierAddress: env.VERIFIER_ADDRESS,
        attesterUrl: "https://evidence.example/t3-terminal/evaluate",
        evidenceBaseUrl: env.T3_TERMINAL_EVIDENCE_BASE_URL,
        owner: env.CRE_WORKFLOW_OWNER_ADDRESS,
        secretNamespace: "main"
      },
      null,
      2
    )
  );
  writeFileSync(join(dir, "cre", "secrets.yaml"), "secrets: {}\n");
  writeFileSync(join(dir, "cre", "dist", "workflow.wasm"), "");
}

function statusFor(report: ReturnType<typeof evaluateLiveReadiness>, key: string) {
  return report.checks.find((check) => check.key === key)?.status;
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "t3-terminal-live-check-"));
}
