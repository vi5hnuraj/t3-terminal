import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  MCP_CHILD_ENV_KEYS,
  RUNTIME_ENV_KEYS,
  SERVICE_CHILD_ENV_KEYS,
  buildChildEnv
} from "../src/childEnv.js";
import { start } from "../src/proc.js";

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(here, "../src");

const PRINT_ENV = "process.stdout.write(JSON.stringify(process.env))";

function readChildEnv(command: string, args: string[], env: Record<string, string>): Promise<Record<string, string>> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`child exited with ${code}: ${err}`));
        return;
      }
      resolvePromise(JSON.parse(out) as Record<string, string>);
    });
  });
}

function startChildEnv(args: string[], env: Record<string, string>): Promise<Record<string, string>> {
  return new Promise((resolvePromise, reject) => {
    const child = start(process.execPath, args, env);
    let out = "";
    let err = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`child exited with ${code}: ${err}`));
        return;
      }
      resolvePromise(JSON.parse(out) as Record<string, string>);
    });
  });
}

const DUMMY_SECRETS: Record<string, string> = {
  T3N_API_KEY: "DUMMY_T3_TENANT_KEY_DO_NOT_LEAK",
  AGENT_API_KEY: "DUMMY_T3_AGENT_KEY_DO_NOT_LEAK",
  TENANT_DID: "DUMMY_TENANT_DID",
  ORG_DID: "DUMMY_ORG_DID",
  AGENT_DID: "DUMMY_AGENT_DID",
  T3_TERMINAL_KEY_ENCRYPTION_KEY: "DUMMY_ENCRYPTION_KEY_DO_NOT_LEAK",
  T3_TERMINAL_KEY_ENCRYPTION_KEY_PATH: "/tmp/DUMMY_SECRET_KEY_PATH",
  BUYER_PRIVATE_KEY: "0xDUMMY_BUYER_PRIVATE_KEY_DO_NOT_LEAK",
  SELLER_PRIVATE_KEY: "0xDUMMY_SELLER_PRIVATE_KEY_DO_NOT_LEAK",
  T3_TERMINAL_DB_PATH: "/tmp/DUMMY_DB_PATH",
  T3_TERMINAL_T3_BACKEND: "live",
  T3_TERMINAL_T3_LIVE_ENABLED: "1",
  T3_TERMINAL_T3_LIVE_PILOT_WALLET: "0xDUMMY_PILOT_WALLET_DO_NOT_LEAK",
  T3_TERMINAL_T3_VAULT_CONTRACT: "DUMMY_VAULT_CONTRACT_DO_NOT_LEAK",
  T3_TERMINAL_T3_VAULT_VERSION: "DUMMY_VERSION_DO_NOT_LEAK",
  UNRELATED_PARENT_SECRET: "DUMMY_UNRELATED_PARENT_SECRET"
};

const ALLOWED_VALUES: Record<string, string> = {
  ARC_RPC_URL: "http://127.0.0.1:8545",
  T3_TERMINAL_ATTESTER_API_KEY: "DUMMY_ATTESTER_SCOPED_KEY",
  T3_TERMINAL_ESCROW_ADDRESS: "0x0000000000000000000000000000000000000001",
  SELLER_BASE_URL: "http://127.0.0.1:4021",
  T3N_LOOKALIKE: "not-a-real-key"
};

test("buildChildEnv copies only allowlisted keys", () => {
  const source: NodeJS.ProcessEnv = { ...DUMMY_SECRETS, ...ALLOWED_VALUES, PATH: "/usr/bin" };
  const mcpEnv = buildChildEnv(source, MCP_CHILD_ENV_KEYS);
  for (const key of Object.keys(DUMMY_SECRETS)) {
    assert.equal(key in mcpEnv, false, `${key} must not be copied`);
  }
  for (const value of Object.values(DUMMY_SECRETS)) {
    assert.equal(Object.values(mcpEnv).includes(value), false, "secret value must not be copied");
  }
  assert.equal("T3N_LOOKALIKE" in mcpEnv, false);
  assert.equal(mcpEnv.PATH, "/usr/bin");
  assert.equal(mcpEnv.T3_TERMINAL_ATTESTER_API_KEY, "DUMMY_ATTESTER_SCOPED_KEY");
  assert.equal(mcpEnv.SELLER_BASE_URL, "http://127.0.0.1:4021");
  assert.equal("BUYER_PRIVATE_KEY" in mcpEnv, false);
  assert.equal("SELLER_PRIVATE_KEY" in mcpEnv, false);

  // Explicit forbidden list check for every allowlist.
  const forbidden = [
    "T3N_API_KEY",
    "AGENT_API_KEY",
    "TENANT_DID",
    "ORG_DID",
    "AGENT_DID",
    "T3_TERMINAL_KEY_ENCRYPTION_KEY",
    "T3_TERMINAL_KEY_ENCRYPTION_KEY_PATH",
    "BUYER_PRIVATE_KEY",
    "SELLER_PRIVATE_KEY",
    "T3_TERMINAL_DB_PATH",
    "T3_TERMINAL_T3_BACKEND",
    "T3_TERMINAL_T3_LIVE_ENABLED",
    "T3_TERMINAL_T3_LIVE_PILOT_WALLET",
    "T3_TERMINAL_T3_VAULT_CONTRACT",
    "T3_TERMINAL_T3_VAULT_VERSION",
    "UNRELATED_PARENT_SECRET"
  ];
  for (const list of [RUNTIME_ENV_KEYS, SERVICE_CHILD_ENV_KEYS, MCP_CHILD_ENV_KEYS]) {
    for (const key of forbidden) {
      assert.equal(list.includes(key), false, `${key} is forbidden in a child allowlist`);
    }
  }
});

test("buildChildEnv matches Windows variable names case-insensitively without admitting secrets", () => {
  const source: NodeJS.ProcessEnv = {
    Path: "C:\\bin",
    SystemRoot: "C:\\Windows",
    t3n_api_key: "DUMMY_LOWERCASE_SECRET",
    Buyer_Private_Key: "DUMMY_MIXED_CASE_SECRET"
  };
  assert.deepEqual(buildChildEnv(source, MCP_CHILD_ENV_KEYS, "win32"), {
    PATH: "C:\\bin",
    SYSTEMROOT: "C:\\Windows"
  });
  // Other platforms still require an exact match.
  assert.deepEqual(buildChildEnv(source, MCP_CHILD_ENV_KEYS, "linux"), {});
});

test("proc.start child process does not receive injected parent secrets", async () => {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries({ ...DUMMY_SECRETS, ...ALLOWED_VALUES })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  try {
    const childEnv = await startChildEnv(["-e", PRINT_ENV], { CHILD_TEST_FLAG: "explicit-value" });
    for (const [key, value] of Object.entries(DUMMY_SECRETS)) {
      assert.equal(key in childEnv, false, `${key} leaked through proc.start`);
      assert.equal(childEnv[key], undefined);
      assert.equal(Object.values(childEnv).includes(value), false, "secret value leaked through proc.start");
    }
    // Only explicitly passed env and runtime basics are present.
    assert.equal(childEnv.CHILD_TEST_FLAG, "explicit-value");
    assert.ok(childEnv.PATH);
    assert.equal("ARC_RPC_URL" in childEnv, false);
    assert.equal("T3_TERMINAL_ATTESTER_API_KEY" in childEnv, false);
    assert.equal("UNRELATED_PARENT_SECRET" in childEnv, false);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("MCP child environment excludes dummy T3, encryption, and wallet secrets", async () => {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries({ ...DUMMY_SECRETS, ...ALLOWED_VALUES })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  try {
    const childEnv = await readChildEnv(process.execPath, ["-e", PRINT_ENV], buildChildEnv(process.env, MCP_CHILD_ENV_KEYS));
    for (const [key, value] of Object.entries(DUMMY_SECRETS)) {
      assert.equal(key in childEnv, false, `${key} leaked to MCP child`);
      assert.equal(Object.values(childEnv).includes(value), false, "secret value leaked to MCP child");
    }
    assert.equal(childEnv.T3_TERMINAL_ATTESTER_API_KEY, "DUMMY_ATTESTER_SCOPED_KEY");
    assert.equal(childEnv.SELLER_BASE_URL, "http://127.0.0.1:4021");
    assert.equal(childEnv.ARC_RPC_URL, "http://127.0.0.1:8545");
    assert.ok(childEnv.PATH);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("buyer and proc source files do not inherit the full parent environment", async () => {
  const buyer = await readFile(resolve(srcDir, "buyer.ts"), "utf8");
  const proc = await readFile(resolve(srcDir, "proc.ts"), "utf8");
  assert.equal(buyer.includes("stringEnv(process.env)"), false);
  assert.match(buyer, /buildChildEnv\(process\.env, MCP_CHILD_ENV_KEYS\)/);
  assert.equal(/env:\s*\{\s*\.\.\.process\.env/.test(proc), false);
  assert.match(proc, /buildChildEnv\(process\.env, inheritKeys\)/);
  assert.equal(/process\.env\b(?!\s*,\s*inheritKeys)/.test(proc.replace(/buildChildEnv\(process\.env, inheritKeys\)/g, "")), false);
});
