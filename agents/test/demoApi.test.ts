import assert from "node:assert/strict";
import { chmodSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { loadEncryptionKey } from "../src/crypto.js";
import { openDb } from "../src/db.js";
import {
  createDemoApp,
  loadConfig,
  resolveCookieSecure,
  type DemoAppConfigInput,
  type DemoAppOptions
} from "../src/demoApi.js";
import type { BuyerMode, BuyerRunOptions, BuyerRunResult } from "../src/buyer.js";
import type { LocalDemoServices } from "../src/localServices.js";
import type { LegacyMetricsEvent } from "../src/metricsStore.js";
import { createMockT3Client, type MockT3Client } from "../src/t3Client.js";
import type { MetricsSnapshotV2 } from "../src/metricsV2.js";

const TEST_KEY = "11".repeat(32);
const ALLOWED_ORIGIN = "http://127.0.0.1:5173";
const CHAIN_ID = 5_042_002;

const ACCOUNT_A = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"
);
const ACCOUNT_B = privateKeyToAccount(
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"
);
const ACCOUNT_C = privateKeyToAccount(
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6"
);

type HarnessOptions = {
  config?: DemoAppConfigInput;
  dbPath?: string;
  t3?: MockT3Client;
  now?: () => number;
  runDelayMs?: number;
  legacyEvents?: LegacyMetricsEvent[];
};

type Harness = Awaited<ReturnType<typeof createHarness>>;

async function createHarness(options: HarnessOptions = {}) {
  const dir = options.dbPath ? undefined : await mkdtemp(join(tmpdir(), "t3-terminal-onboarding-"));
  const dbPath = options.dbPath ?? join(dir as string, "t3-terminal.sqlite");
  const db = openDb(dbPath);
  // The app keeps its own connection, as in production. The harness opens it so
  // close() can release it: Windows cannot delete a file with an open handle.
  const appDb = openDb(dbPath);
  const t3 = options.t3 ?? createMockT3Client();
  const legacyEvents = options.legacyEvents ?? [];
  let clock = Date.parse("2026-12-23T12:00:00.000Z");
  const now = options.now ?? (() => clock);
  let runCount = 0;
  let activeRuns = 0;
  let maxActiveRuns = 0;

  const runBuyerFake = async (mode: BuyerMode, runOptions: BuyerRunOptions = {}) => {
    activeRuns += 1;
    maxActiveRuns = Math.max(maxActiveRuns, activeRuns);
    if (options.runDelayMs) await new Promise((resolve) => setTimeout(resolve, options.runDelayMs));
    activeRuns -= 1;
    const id = ++runCount;
    const paymentId = `0x${id.toString(16).padStart(64, "0")}`;
    const deliveredOk = mode === "honest";
    const outcomeStatus =
      runOptions.autoResolve === false ? "held" : deliveredOk ? "released" : "refunded";
    return {
      mode,
      seller: {},
      preflightReputation: {},
      purchase: { paymentId, status: "held" },
      inspection: {
        specHash: `0x${"1".repeat(64)}`,
        responseHash: `0x${"2".repeat(64)}`,
        specDiff: {
          deliveredOk,
          verdict: deliveredOk ? "meets-spec" : "does-not-meet-spec",
          missingTerms: deliveredOk ? [] : ["price"],
          notes: []
        }
      },
      outcome: { paymentId, status: outcomeStatus },
      reputation: {},
      buyerReputation: {},
      activity: []
    } as unknown as BuyerRunResult;
  };

  const services: LocalDemoServices = {
    attesterBaseUrl: "http://localhost:8787",
    sellerBaseUrl: "http://localhost:4021",
    evaluate: async (paymentId, expected) => {
      if (!expected) throw new Error("expected hashes are required");
      const index = Number.parseInt(paymentId.slice(-8), 16);
      return {
        deliveredOk: index % 2 === 1,
        attestation: `0x${"a".repeat(64)}`,
        specHash: expected.specHash,
        responseHash: expected.responseHash,
        engine: "heuristic",
        receiptType: "local-unsigned-hash",
        signed: false
      };
    },
    stop: async () => undefined
  };

  const config: DemoAppConfigInput = {
    environment: "production",
    domain: "localhost:8788",
    uri: "http://localhost:8788",
    allowedChainIds: [CHAIN_ID],
    allowedOrigins: [ALLOWED_ORIGIN],
    cookieSecure: true,
    trustProxy: false,
    maxNonceRequestsPerIp: 1000,
    maxVerifyRequestsPerIp: 1000,
    maxPresetRequestsPerUser: 100,
    maxPresetRequestsPerIp: 100,
    maxAgentCheckRequestsPerUser: 100,
    maxAgentRevokeRequestsPerUser: 100,
    maxAgentRevokeRequestsPerIp: 100,
    maxProofRequestsPerIp: 100,
    maxProofRequestsPerUser: 100,
    maxShareRequestsPerUser: 100,
    onboarding: {
      dailyAgentCreationLimit: 100,
      tenantDailyCreditBudgetBaseUnits: 500_000_000,
      tenantDailyGrantReserveBaseUnits: 90_000_000,
      perAgentDailyCreditBudgetBaseUnits: 5_000_000,
      globalDailyAgentCreditBudgetBaseUnits: 50_000_000,
      agentCheckReserveBaseUnits: 1_000_000,
      maxAgentChecksPerAgentPerDay: 100,
      maxPresetRunsPerUserPerDay: 100
    },
    ...options.config
  };

  const appOptions: DemoAppOptions = {
    config,
    dbPath,
    db: appDb,
    t3,
    encryptionKey: TEST_KEY,
    now,
    getServices: async () => services,
    runBuyer: runBuyerFake as unknown as DemoAppOptions["runBuyer"],
    readLegacyMetricsEvents: async () => legacyEvents
  };
  const app = createDemoApp(appOptions);

  return {
    app,
    db,
    dbPath,
    t3,
    legacyEvents,
    advance(ms: number) {
      clock += ms;
    },
    get now() {
      return now();
    },
    get runCount() {
      return runCount;
    },
    get maxActiveRuns() {
      return maxActiveRuns;
    },
    async close(removeDir = true) {
      appDb.close();
      db.close();
      if (dir && removeDir) await rm(dir, { recursive: true, force: true });
    },
    async reopen(extra: Partial<HarnessOptions> = {}) {
      const db2 = openDb(dbPath);
      const t3b = extra.t3 ?? createMockT3Client();
      const app2 = createDemoApp({
        config: { ...config, ...(extra.config ?? {}) },
        dbPath,
        db: db2,
        t3: t3b,
        encryptionKey: TEST_KEY,
        now,
        getServices: async () => services,
        runBuyer: runBuyerFake as unknown as DemoAppOptions["runBuyer"],
        readLegacyMetricsEvents: async () => legacyEvents
      });
      return { app: app2, db: db2, t3: t3b };
    }
  };
}

type Session = { cookie: string; csrfToken: string; userId: string; walletAddress: string };

async function login(
  h: Harness | { app: Harness["app"] },
  account: PrivateKeyAccount,
  options: { chainId?: number; origin?: string } = {}
): Promise<Session> {
  const nonceResponse = await h.app.request("/auth/nonce", {
    method: "POST",
    headers: { "content-type": "application/json", origin: options.origin ?? ALLOWED_ORIGIN },
    body: JSON.stringify({ address: account.address, chainId: options.chainId ?? CHAIN_ID })
  });
  assert.equal(nonceResponse.status, 200, await nonceResponse.clone().text());
  const nonce = (await nonceResponse.json()) as { message: string };
  const signature = await account.signMessage({ message: nonce.message });
  const verifyResponse = await h.app.request("/auth/verify", {
    method: "POST",
    headers: { "content-type": "application/json", origin: options.origin ?? ALLOWED_ORIGIN },
    body: JSON.stringify({ address: account.address, signature })
  });
  assert.equal(verifyResponse.status, 200, await verifyResponse.clone().text());
  const body = (await verifyResponse.json()) as {
    user: { id: string; walletAddress: string };
    csrfToken: string;
  };
  const setCookie = verifyResponse.headers.get("set-cookie") ?? "";
  const cookiePair = setCookie.split(";")[0] ?? "";
  return {
    cookie: cookiePair,
    csrfToken: body.csrfToken,
    userId: body.user.id,
    walletAddress: body.user.walletAddress
  };
}

function headers(session: Session, csrf = true, extra: Record<string, string> = {}): Record<string, string> {
  const result: Record<string, string> = {
    cookie: session.cookie,
    "content-type": "application/json",
    ...extra
  };
  if (csrf) result["x-csrf-token"] = session.csrfToken;
  return result;
}

async function provision(h: Harness, session: Session): Promise<Response> {
  return h.app.request("/agent/provision", { method: "POST", headers: headers(session) });
}

async function createRun(h: Harness, session: Session, preset = "honest"): Promise<string> {
  const response = await h.app.request("/runs", {
    method: "POST",
    headers: headers(session),
    body: JSON.stringify({ preset })
  });
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as { runId: string }).runId;
}

async function runPreset(
  h: Harness | { app: Harness["app"] },
  session: Session,
  preset = "honest",
  idempotencyKey = "idem-1"
): Promise<{ runId: string; response: Response }> {
  const created = await h.app.request("/runs", {
    method: "POST",
    headers: headers(session),
    body: JSON.stringify({ preset })
  });
  assert.equal(created.status, 200, await created.clone().text());
  const { runId } = (await created.json()) as { runId: string };
  const response = await h.app.request(`/runs/${runId}/demo`, {
    method: "POST",
    headers: headers(session, true, { "x-idempotency-key": idempotencyKey })
  });
  return { runId, response };
}

async function metrics(h: Harness | { app: Harness["app"] }): Promise<MetricsSnapshotV2> {
  const response = await h.app.request("/metrics");
  assert.equal(response.status, 200);
  return (await response.json()) as MetricsSnapshotV2;
}

test("wallet sign-in verifies a signature and issues a secure HttpOnly cookie", async () => {
  const h = await createHarness();
  try {
    const nonceResponse = await h.app.request("/auth/nonce", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ address: ACCOUNT_A.address, chainId: CHAIN_ID })
    });
    assert.equal(nonceResponse.status, 200);
    const nonceBody = (await nonceResponse.json()) as { message: string; domain: string; chainId: number };
    assert.match(nonceBody.message, /wants you to sign in with your wallet:/);
    assert.match(nonceBody.message, /URI: http:\/\/localhost:8788/);
    assert.match(nonceBody.message, new RegExp(`Chain ID: ${CHAIN_ID}`));
    assert.match(nonceBody.message, /Nonce: [0-9a-f]{32}/);
    assert.match(nonceBody.message, /Expiration Time: /);
    assert.match(nonceBody.message, /not a claim about who you are/);
    assert.equal(nonceBody.domain, "localhost:8788");

    // Wrong wallet signature fails.
    const wrongSignature = await ACCOUNT_B.signMessage({ message: nonceBody.message });
    const wrong = await h.app.request("/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ address: ACCOUNT_A.address, signature: wrongSignature })
    });
    assert.equal(wrong.status, 401);

    // Right wallet signature succeeds.
    const signature = await ACCOUNT_A.signMessage({ message: nonceBody.message });
    const verified = await h.app.request("/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ address: ACCOUNT_A.address, signature })
    });
    assert.equal(verified.status, 200);
    const body = (await verified.json()) as {
      user: { walletAddress: string; identityType: string };
      csrfToken: string;
    };
    assert.equal(body.user.walletAddress, ACCOUNT_A.address.toLowerCase());
    assert.equal(body.user.identityType, "verified_wallet");
    assert.ok(body.csrfToken);
    assert.equal("token" in body, false);

    const setCookie = verified.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /t3-terminal_session=[0-9a-f]{64}/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Secure/);
    const rawToken = /t3-terminal_session=([0-9a-f]{64})/.exec(setCookie)?.[1];
    assert.ok(rawToken);
    const sessionRow = h.db
      .prepare("SELECT token_hash, csrf_token_hash FROM sessions LIMIT 1")
      .get() as { token_hash: string; csrf_token_hash: string };
    assert.notEqual(sessionRow.token_hash, rawToken);
    assert.equal(sessionRow.token_hash.length, 64);
    assert.notEqual(sessionRow.csrf_token_hash, body.csrfToken);
    assert.equal(h.db.prepare("SELECT COUNT(*) AS c FROM auth_nonces WHERE used_at IS NOT NULL").get() && true, true);

    const me = await h.app.request("/me", { headers: { cookie: `t3-terminal_session=${rawToken}` } });
    assert.equal(me.status, 200);
    const meBody = (await me.json()) as { user: { walletAddress: string }; agent: unknown };
    assert.equal(meBody.user.walletAddress, ACCOUNT_A.address.toLowerCase());
    assert.equal(meBody.agent, null);
    assert.equal(h.t3.calls.length, 0);
  } finally {
    await h.close();
  }
});

test("nonce replay, invalidation, expiry, chain binding, origin, and domain binding are enforced", async () => {
  const h = await createHarness();
  try {
    // Replay of a used signature fails.
    const nonceResponse = await h.app.request("/auth/nonce", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ address: ACCOUNT_A.address, chainId: CHAIN_ID })
    });
    const { message } = (await nonceResponse.json()) as { message: string };
    const signature = await ACCOUNT_A.signMessage({ message });
    const first = await h.app.request("/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ address: ACCOUNT_A.address, signature })
    });
    assert.equal(first.status, 200);
    const replay = await h.app.request("/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ address: ACCOUNT_A.address, signature })
    });
    assert.equal(replay.status, 401);
    assert.match(((await replay.json()) as { error: string }).error, /nonce/);

    // A new nonce invalidates older unused nonces.
    const oldNonce = (await (
      await h.app.request("/auth/nonce", {
        method: "POST",
        headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
        body: JSON.stringify({ address: ACCOUNT_B.address, chainId: CHAIN_ID })
      })
    ).json()) as { message: string };
    const oldSignature = await ACCOUNT_B.signMessage({ message: oldNonce.message });
    await h.app.request("/auth/nonce", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ address: ACCOUNT_B.address, chainId: CHAIN_ID })
    });
    const stale = await h.app.request("/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ address: ACCOUNT_B.address, signature: oldSignature })
    });
    assert.equal(stale.status, 401);

    // Expired nonce is rejected.
    const expiring = (await (
      await h.app.request("/auth/nonce", {
        method: "POST",
        headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
        body: JSON.stringify({ address: ACCOUNT_C.address, chainId: CHAIN_ID })
      })
    ).json()) as { message: string };
    const expiringSignature = await ACCOUNT_C.signMessage({ message: expiring.message });
    h.advance(600_000);
    const expired = await h.app.request("/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ address: ACCOUNT_C.address, signature: expiringSignature })
    });
    assert.equal(expired.status, 401);
    assert.match(((await expired.json()) as { error: string }).error, /expired/);

    // Wrong chain id is rejected at nonce creation.
    const wrongChain = await h.app.request("/auth/nonce", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ address: ACCOUNT_A.address, chainId: 1 })
    });
    assert.equal(wrongChain.status, 400);

    // Disallowed origin is rejected.
    const badOrigin = await h.app.request("/auth/nonce", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://evil.example" },
      body: JSON.stringify({ address: ACCOUNT_A.address, chainId: CHAIN_ID })
    });
    assert.equal(badOrigin.status, 403);

    // A nonce made for another deployment domain/URI is rejected on this app.
    const bound = (await (
      await h.app.request("/auth/nonce", {
        method: "POST",
        headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
        body: JSON.stringify({ address: ACCOUNT_A.address, chainId: CHAIN_ID })
      })
    ).json()) as { message: string };
    const boundSignature = await ACCOUNT_A.signMessage({ message: bound.message });
    const otherDomainApp = createDemoApp({
      config: {
        environment: "production",
        domain: "other.example:8788",
        uri: "https://other.example:8788",
        allowedChainIds: [CHAIN_ID],
        allowedOrigins: [ALLOWED_ORIGIN],
        cookieSecure: true,
        onboarding: {}
      },
      dbPath: h.dbPath,
      db: h.db,
      t3: h.t3,
      encryptionKey: TEST_KEY
    });
    const otherDomain = await otherDomainApp.request("/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
      body: JSON.stringify({ address: ACCOUNT_A.address, signature: boundSignature })
    });
    assert.equal(otherDomain.status, 401);
  } finally {
    await h.close();
  }
});

test("CSRF protection, token rotation, logout, and session expiry", async () => {
  const h = await createHarness();
  try {
    const session = await login(h, ACCOUNT_A);

    // Missing or wrong CSRF token blocks state changes.
    const noCsrf = await h.app.request("/agent/provision", {
      method: "POST",
      headers: headers(session, false)
    });
    assert.equal(noCsrf.status, 403);
    const badCsrf = await h.app.request("/agent/provision", {
      method: "POST",
      headers: headers(session, false, { "x-csrf-token": "0".repeat(64) })
    });
    assert.equal(badCsrf.status, 403);
    const noCsrfRun = await h.app.request("/runs", {
      method: "POST",
      headers: headers(session, false),
      body: JSON.stringify({ preset: "honest" })
    });
    assert.equal(noCsrfRun.status, 403);
    assert.equal(h.t3.calls.length, 0);

    // A fresh CSRF token can be issued to the session; the old one stops working.
    const csrfResponse = await h.app.request("/auth/csrf", {
      method: "POST",
      headers: { cookie: session.cookie, origin: ALLOWED_ORIGIN }
    });
    assert.equal(csrfResponse.status, 200);
    const { csrfToken: rotated } = (await csrfResponse.json()) as { csrfToken: string };
    assert.notEqual(rotated, session.csrfToken);
    const oldToken = await h.app.request("/agent/provision", {
      method: "POST",
      headers: headers(session)
    });
    assert.equal(oldToken.status, 403);
    session.csrfToken = rotated;
    assert.equal((await provision(h, session)).status, 200);

    // Logout requires CSRF, revokes the session, and clears the cookie.
    const logoutNoCsrf = await h.app.request("/auth/logout", {
      method: "POST",
      headers: headers(session, false)
    });
    assert.equal(logoutNoCsrf.status, 403);
    const logout = await h.app.request("/auth/logout", {
      method: "POST",
      headers: headers(session)
    });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get("set-cookie") ?? "", /Max-Age=0/);
    assert.equal((await h.app.request("/me", { headers: { cookie: session.cookie } })).status, 401);

    // Session expiry.
    const second = await login(h, ACCOUNT_A);
    assert.equal((await h.app.request("/me", { headers: { cookie: second.cookie } })).status, 200);
    h.advance(3_700_000);
    assert.equal((await h.app.request("/me", { headers: { cookie: second.cookie } })).status, 401);
  } finally {
    await h.close();
  }
});

test("anonymous requests cannot provision or run; login and demo runs do not create T3 agents", async () => {
  const h = await createHarness();
  try {
    assert.equal((await h.app.request("/agent/provision", { method: "POST" })).status, 401);
    assert.equal((await h.app.request("/agent/check", { method: "POST" })).status, 401);
    assert.equal((await h.app.request("/agent/revoke", { method: "POST" })).status, 401);
    assert.equal((await h.app.request("/runs", { method: "POST", body: "{}" })).status, 401);
    assert.equal((await h.app.request("/runs/x/demo", { method: "POST" })).status, 401);
    // Old anonymous routes are gone.
    assert.equal((await h.app.request("/session", { method: "POST" })).status, 404);
    assert.equal((await h.app.request("/demo/preset/honest", { method: "POST" })).status, 404);
    assert.equal((await h.app.request("/activity?runId=x")).status, 404);
    assert.equal(h.t3.calls.length, 0);

    const session = await login(h, ACCOUNT_A);
    assert.equal(h.t3.calls.length, 0);
    const { response } = await runPreset(h, session, "honest", "k-no-agent");
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(h.t3.calls.length, 0);
    const me = (await (await h.app.request("/me", { headers: { cookie: session.cookie } })).json()) as {
      agent: unknown;
    };
    assert.equal(me.agent, null);
  } finally {
    await h.close();
  }
});

test("one stable agent per verified wallet; two wallets get distinct DIDs; unique constraint holds", async () => {
  const h = await createHarness();
  try {
    const a = await login(h, ACCOUNT_A);
    const b = await login(h, ACCOUNT_B);

    const first = await provision(h, a);
    assert.equal(first.status, 200);
    const firstBody = (await first.json()) as {
      agent: { agentDid: string; keyId: string; status: string };
      reused: boolean;
    };
    assert.equal(firstBody.reused, false);
    assert.equal(firstBody.agent.status, "active");
    assert.ok(firstBody.agent.agentDid.startsWith("did:t3n:mock"));

    const second = await provision(h, a);
    assert.equal(second.status, 200);
    const secondBody = (await second.json()) as { agent: { agentDid: string }; reused: boolean };
    assert.equal(secondBody.reused, true);
    assert.equal(secondBody.agent.agentDid, firstBody.agent.agentDid);
    assert.equal(
      h.t3.calls.filter((call) => call.method === "createAgent").length,
      1
    );
    assert.equal(
      h.t3.calls.filter((call) => call.method === "grantCheck").length,
      1
    );

    const third = await provision(h, b);
    assert.equal(third.status, 200);
    const thirdBody = (await third.json()) as { agent: { agentDid: string }; reused: boolean };
    assert.equal(thirdBody.reused, false);
    assert.notEqual(thirdBody.agent.agentDid, firstBody.agent.agentDid);
    assert.equal(h.t3.calls.filter((call) => call.method === "createAgent").length, 2);

    const count = h.db.prepare("SELECT COUNT(*) AS c FROM agents").get() as { c: number };
    assert.equal(count.c, 2);
    // One agent per user is enforced by the database, not only by app code.
    assert.throws(() => {
      h.db
        .prepare(
          "INSERT INTO agents (agent_did, user_id, org_did, key_id, api_key_ciphertext, key_enc_version, status, label, created_at, revoked_at, t3_backend) VALUES (?,?,?,?,?,?,?,?,?,NULL,?)"
        )
        .run("did:t3n:mockduplicate", a.userId, "org", "key", "cipher", "v1", "active", "dup", new Date().toISOString(), "mock");
    });

    // Another wallet cannot see this wallet's agent through /me.
    const meB = (await (await h.app.request("/me", { headers: { cookie: b.cookie } })).json()) as {
      agent: { agentDid: string };
    };
    assert.equal(meB.agent.agentDid, thirdBody.agent.agentDid);
  } finally {
    await h.close();
  }
});

test("agent credentials are encrypted at rest and never returned in responses", async () => {
  const h = await createHarness();
  try {
    const session = await login(h, ACCOUNT_A);
    const response = await provision(h, session);
    assert.equal(response.status, 200);
    const responseText = await response.clone().text();
    const body = JSON.parse(responseText) as { agent: { agentDid: string } };
    const plaintextKey = h.t3.apiKeyFor(body.agent.agentDid);
    assert.ok(plaintextKey);
    // The agent API key never appears in the response.
    assert.equal(responseText.includes(plaintextKey), false);
    assert.equal(responseText.includes("apiKey"), false);
    assert.equal(responseText.includes("ciphertext"), false);

    // The database row stores ciphertext, not the plaintext key.
    const row = h.db
      .prepare("SELECT api_key_ciphertext, key_enc_version FROM agents WHERE agent_did = ?")
      .get(body.agent.agentDid) as { api_key_ciphertext: string; key_enc_version: string };
    assert.ok(row.api_key_ciphertext.startsWith("v1:"));
    assert.equal(row.api_key_ciphertext.includes(plaintextKey), false);
    assert.equal(row.api_key_ciphertext.includes("mock_agent_key_"), false);
    assert.equal(row.key_enc_version, "v1");

    // The key is recoverable only with the server encryption key.
    const { decryptSecret } = await import("../src/crypto.js");
    assert.equal(decryptSecret(row.api_key_ciphertext, Buffer.from(TEST_KEY, "hex")), plaintextKey);
    assert.throws(() => decryptSecret(row.api_key_ciphertext, Buffer.alloc(32, 9)));

    // /me and operation listing do not contain secrets.
    const meText = await (await h.app.request("/me", { headers: { cookie: session.cookie } })).text();
    assert.equal(meText.includes(plaintextKey), false);
    assert.equal(meText.includes("ciphertext"), false);

    // Check call succeeds even if the key were not readable by a different key owner
    // (the API server holds the key; the browser never does).
    const check = await h.app.request("/agent/check", { method: "POST", headers: headers(session) });
    assert.equal(check.status, 200, await check.clone().text());
    const checkText = await check.clone().text();
    assert.equal(checkText.includes(plaintextKey), false);

    // Database file permissions are 600.
    assert.equal(statSync(h.dbPath).mode & 0o777, 0o600);
  } finally {
    await h.close();
  }
});

test("local encryption key file is created with mode 600", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-terminal-key-"));
  const keyPath = join(dir, "secret-key");
  try {
    const previous = process.env.T3_TERMINAL_KEY_ENCRYPTION_KEY;
    delete process.env.T3_TERMINAL_KEY_ENCRYPTION_KEY;
    const key = loadEncryptionKey({ keyFilePath: keyPath });
    assert.equal(key.length, 32);
    assert.equal(statSync(keyPath).mode & 0o777, 0o600);
    const again = loadEncryptionKey({ keyFilePath: keyPath });
    assert.deepEqual(again, key);
    if (previous !== undefined) process.env.T3_TERMINAL_KEY_ENCRYPTION_KEY = previous;
  } finally {
    chmodSync(keyPath, 0o600);
    await rm(dir, { recursive: true, force: true });
  }
});

test("provisioning limits: daily creation cap, tenant budget, and grant retry reuse", async () => {
  // Daily cap.
  const capped = await createHarness({ config: { onboarding: { dailyAgentCreationLimit: 1 } } });
  try {
    const a = await login(capped, ACCOUNT_A);
    const b = await login(capped, ACCOUNT_B);
    assert.equal((await provision(capped, a)).status, 200);
    const blocked = await provision(capped, b);
    assert.equal(blocked.status, 429);
    assert.match(((await blocked.json()) as { error: string }).error, /daily agent creation limit/);
    assert.equal(capped.t3.calls.filter((call) => call.method === "createAgent").length, 1);
  } finally {
    await capped.close();
  }

  // Tenant budget blocks before any T3 call.
  const budgeted = await createHarness({
    config: { onboarding: { tenantDailyCreditBudgetBaseUnits: 10_000_000, tenantDailyGrantReserveBaseUnits: 90_000_000 } }
  });
  try {
    const a = await login(budgeted, ACCOUNT_A);
    const blocked = await provision(budgeted, a);
    assert.equal(blocked.status, 429);
    assert.match(((await blocked.json()) as { error: string }).error, /budget limit reached/);
    assert.equal(budgeted.t3.calls.length, 0);
    assert.equal((budgeted.db.prepare("SELECT COUNT(*) AS c FROM agents").get() as { c: number }).c, 0);
  } finally {
    await budgeted.close();
  }

  // Grant failure stores the created agent as grant_pending; retry reuses it.
  const h = await createHarness();
  try {
    const a = await login(h, ACCOUNT_A);
    h.t3.setBehavior({ grantCheckFails: true });
    const failed = await provision(h, a);
    assert.equal(failed.status, 502);
    const row = h.db.prepare("SELECT status FROM agents WHERE user_id = ?").get(a.userId) as {
      status: string;
    };
    assert.equal(row.status, "grant_pending");
    assert.equal(h.t3.calls.filter((call) => call.method === "createAgent").length, 1);
    const reserved = h.db
      .prepare("SELECT COALESCE(SUM(amount),0) AS total FROM budget_ledger WHERE category = 'grant_reserved'")
      .get() as { total: number };
    assert.equal(reserved.total, 0);

    h.t3.setBehavior({ grantCheckFails: false });
    const retried = await provision(h, a);
    assert.equal(retried.status, 200);
    const body = (await retried.json()) as { agent: { status: string }; reused: boolean };
    assert.equal(body.reused, true);
    assert.equal(body.agent.status, "active");
    assert.equal(h.t3.calls.filter((call) => call.method === "createAgent").length, 1);
    assert.equal(h.t3.calls.filter((call) => call.method === "grantCheck").length, 2);
  } finally {
    await h.close();
  }
});

test("agent check uses the agent credential, verifies the activity actor, and reports unknown credit", async () => {
  const h = await createHarness();
  try {
    const session = await login(h, ACCOUNT_A);
    const provisioned = (await (await provision(h, session)).json()) as {
      agent: { agentDid: string };
    };
    const agentDid = provisioned.agent.agentDid;

    const response = await h.app.request("/agent/check", {
      method: "POST",
      headers: headers(session)
    });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as {
      ok: boolean;
      operationId: string;
      agentDid: string;
      result: Record<string, unknown>;
      credit: { source: string; delta: number | null };
      activity: { seqNo: number; hash: string; actorVerified: boolean };
      purpose: string;
      note: string;
    };
    assert.equal(body.ok, true);
    assert.equal(body.agentDid, agentDid);
    assert.equal(body.result.ok, true);
    assert.equal(body.credit.source, "unknown");
    assert.equal(body.credit.delta, null);
    assert.equal(body.activity.actorVerified, true);
    assert.ok(Number.isInteger(body.activity.seqNo));
    assert.equal(body.activity.hash.length, 64);
    assert.match(body.purpose, /not KYC/i);
    assert.match(body.purpose, /not a settlement verdict/i);

    const op = h.db
      .prepare("SELECT * FROM agent_operations WHERE id = ?")
      .get(body.operationId) as {
      status: string;
      actor_verified: number;
      credit_source: string;
      credit_delta: number | null;
      t3_activity_seq_no: number;
      error_reason: string | null;
    };
    assert.equal(op.status, "success");
    assert.equal(op.actor_verified, 1);
    assert.equal(op.credit_source, "unknown");
    assert.equal(op.credit_delta, null);
    assert.equal(op.t3_activity_seq_no, body.activity.seqNo);
    assert.equal(op.error_reason, null);

    const list = (await (await h.app.request("/me/operations", { headers: { cookie: session.cookie } })).json()) as {
      operations: unknown[];
    };
    assert.equal(list.operations.length, 1);
    assert.equal(JSON.stringify(list.operations).includes("mock_agent_key_"), false);
  } finally {
    await h.close();
  }
});

test("T3 failures and caller mismatch are recorded as failed with unknown credit", async () => {
  const h = await createHarness();
  try {
    const session = await login(h, ACCOUNT_A);
    await provision(h, session);

    h.t3.setBehavior({ invokeCheckFails: { status: 403, reason: "insufficient_credit" } });
    const failed = await h.app.request("/agent/check", { method: "POST", headers: headers(session) });
    assert.equal(failed.status, 502);
    const failedBody = (await failed.json()) as { error: string; reason: string; operationId: string };
    assert.equal(failedBody.reason, "insufficient_credit");
    const failedOp = h.db.prepare("SELECT * FROM agent_operations WHERE id = ?").get(failedBody.operationId) as {
      status: string;
      error_status: number;
      error_reason: string;
      credit_source: string;
      credit_delta: number | null;
    };
    assert.equal(failedOp.status, "failed");
    assert.equal(failedOp.error_status, 403);
    assert.equal(failedOp.error_reason, "insufficient_credit");
    assert.equal(failedOp.credit_source, "unknown");
    assert.equal(failedOp.credit_delta, null);
    assert.equal(failedBody.error, "T3 agent check failed");

    // Caller mismatch fails.
    h.t3.setBehavior({ invokeCheckFails: null, actorMismatch: true });
    const mismatch = await h.app.request("/agent/check", { method: "POST", headers: headers(session) });
    assert.equal(mismatch.status, 502);
    const mismatchBody = (await mismatch.json()) as { reason: string };
    assert.equal(mismatchBody.reason, "caller_mismatch");

    // Missing activity: success but marked unverified.
    h.t3.setBehavior({ actorMismatch: false, missingActivity: true });
    const missing = await h.app.request("/agent/check", { method: "POST", headers: headers(session) });
    assert.equal(missing.status, 200);
    const missingBody = (await missing.json()) as { activity: { actorVerified: boolean; seqNo: number | null } };
    assert.equal(missingBody.activity.actorVerified, false);
    assert.equal(missingBody.activity.seqNo, null);

    const snapshot = await metrics(h);
    assert.equal(snapshot.adoption.successfulAgentOperations, 1);
    assert.equal(snapshot.adoption.failedAgentOperations, 2);
    assert.equal(snapshot.operations.agentChecksWithUnverifiedActor, 1);
    assert.equal(snapshot.adoption.agentCreditsUnknownOperations, 3);
    assert.equal(snapshot.adoption.agentCreditsConsumedBaseUnits, 0);
  } finally {
    await h.close();
  }
});

test("agent check budgets and rate limits are enforced", async () => {
  // Per-agent daily operation count.
  const countLimited = await createHarness({
    config: { onboarding: { maxAgentChecksPerAgentPerDay: 1 } }
  });
  try {
    const session = await login(countLimited, ACCOUNT_A);
    await provision(countLimited, session);
    assert.equal(
      (await countLimited.app.request("/agent/check", { method: "POST", headers: headers(session) })).status,
      200
    );
    const blocked = await countLimited.app.request("/agent/check", {
      method: "POST",
      headers: headers(session)
    });
    assert.equal(blocked.status, 429);
    assert.match(((await blocked.json()) as { error: string }).error, /agent_check_count/);
  } finally {
    await countLimited.close();
  }

  // Per-agent credit reservation budget.
  const creditLimited = await createHarness({
    config: {
      onboarding: {
        perAgentDailyCreditBudgetBaseUnits: 500_000,
        agentCheckReserveBaseUnits: 1_000_000
      }
    }
  });
  try {
    const session = await login(creditLimited, ACCOUNT_A);
    await provision(creditLimited, session);
    const blocked = await creditLimited.app.request("/agent/check", {
      method: "POST",
      headers: headers(session)
    });
    assert.equal(blocked.status, 429);
    assert.match(((await blocked.json()) as { error: string }).error, /agent_check_reserved/);
  } finally {
    await creditLimited.close();
  }

  // Global agent credit budget.
  const globalLimited = await createHarness({
    config: {
      onboarding: {
        globalDailyAgentCreditBudgetBaseUnits: 500_000,
        agentCheckReserveBaseUnits: 1_000_000
      }
    }
  });
  try {
    const session = await login(globalLimited, ACCOUNT_A);
    await provision(globalLimited, session);
    const blocked = await globalLimited.app.request("/agent/check", {
      method: "POST",
      headers: headers(session)
    });
    assert.equal(blocked.status, 429);
    assert.match(((await blocked.json()) as { error: string }).error, /agent_check_reserved/);
  } finally {
    await globalLimited.close();
  }

  // Per-wallet rate limit.
  const rateLimited = await createHarness({
    config: { maxAgentCheckRequestsPerUser: 1 }
  });
  try {
    const session = await login(rateLimited, ACCOUNT_A);
    await provision(rateLimited, session);
    assert.equal(
      (await rateLimited.app.request("/agent/check", { method: "POST", headers: headers(session) })).status,
      200
    );
    const blocked = await rateLimited.app.request("/agent/check", {
      method: "POST",
      headers: headers(session)
    });
    assert.equal(blocked.status, 429);
    assert.match(((await blocked.json()) as { error: string }).error, /rate limit/);
  } finally {
    await rateLimited.close();
  }
});

test("metrics v2 counts only production agent operations and excludes demo, local-test, audit, and legacy", async () => {
  const legacyEvents: LegacyMetricsEvent[] = [
    {
      runId: "legacy-1",
      preset: "honest",
      did: "did:t3n:legacyvisitor1",
      paymentId: `0x${"a".repeat(64)}`,
      verdict: "meets-spec",
      escrowStatus: "released",
      creditChargeDelta: 120,
      creditMeasured: true,
      timestamp: "2026-12-20T18:39:40.219Z"
    },
    {
      runId: "legacy-2",
      preset: "confidential",
      did: "did:t3n:legacyvisitor2",
      paymentId: `0x${"b".repeat(64)}`,
      verdict: "meets-spec",
      escrowStatus: "held",
      creditChargeDelta: 0,
      timestamp: "2026-12-21T18:39:40.219Z"
    }
  ];
  const h = await createHarness({ legacyEvents });
  try {
    const a = await login(h, ACCOUNT_A);
    const b = await login(h, ACCOUNT_B);
    await provision(h, a);
    await provision(h, b);

    // Demo run is excluded from adoption.
    const demo = await runPreset(h, a, "honest", "demo-1");
    assert.equal(demo.response.status, 200);
    let snapshot = await metrics(h);
    assert.equal(snapshot.adoption.verifiedWallets, 2);
    assert.equal(snapshot.adoption.registeredUserDids, 2);
    assert.equal(snapshot.adoption.genuineUsers, 0);
    assert.equal(snapshot.adoption.successfulAgentOperations, 0);
    assert.equal(snapshot.demo.events, 1);
    assert.equal(snapshot.demo.escrowsReleased, 1);
    assert.equal(snapshot.adoption.excludedEvents.demo, 1);
    assert.equal(snapshot.adoption.tenantAdminOperations, 4);
    assert.equal(snapshot.adoption.tenantAdminCreditsUnknownOperations, 4);
    assert.equal(snapshot.adoption.tenantAdminCreditsConsumedBaseUnits, 0);
    assert.equal(snapshot.legacy.events, 2);
    assert.equal(snapshot.legacy.uniqueDids, 2);
    assert.equal(snapshot.legacy.excludedFromAdoption, true);
    assert.equal(snapshot.adoption.excludedEvents.legacy, 2);
    assert.equal(snapshot.totals.byKind.legacy, 2);

    // One successful agent check makes wallet A an active user DID.
    assert.equal((await h.app.request("/agent/check", { method: "POST", headers: headers(a) })).status, 200);
    snapshot = await metrics(h);
    assert.equal(snapshot.adoption.genuineUsers, 1);
    assert.equal(snapshot.adoption.activeUserDids, 1);
    assert.equal(snapshot.adoption.activeUserDidsInWindow, 1);
    assert.equal(snapshot.adoption.successfulAgentOperations, 1);
    assert.equal(snapshot.adoption.failedAgentOperations, 0);
    assert.equal(snapshot.adoption.agentCreditsUnknownOperations, 1);
    assert.equal(snapshot.adoption.agentCreditsConsumedBaseUnits, 0);
    assert.equal(snapshot.legacy.excludedFromAdoption, true);

    // Failed check on wallet B is counted as failed, not active.
    h.t3.setBehavior({ invokeCheckFails: { status: 403, reason: "insufficient_credit" } });
    assert.equal((await h.app.request("/agent/check", { method: "POST", headers: headers(b) })).status, 502);
    h.t3.setBehavior({ invokeCheckFails: null });
    snapshot = await metrics(h);
    assert.equal(snapshot.adoption.genuineUsers, 1);
    assert.equal(snapshot.adoption.failedAgentOperations, 1);
    assert.equal(snapshot.adoption.agentCreditsUnknownOperations, 2);

    // A local-test environment never counts as genuine adoption.
    const local = await createHarness({ config: { environment: "local-test" } });
    try {
      const la = await login(local, ACCOUNT_A);
      await provision(local, la);
      assert.equal((await local.app.request("/agent/check", { method: "POST", headers: headers(la) })).status, 200);
      const localSnapshot = await metrics(local);
      assert.equal(localSnapshot.environment, "local-test");
      assert.equal(localSnapshot.adoption.genuineUsers, 0);
      assert.equal(localSnapshot.adoption.successfulAgentOperations, 0);
      assert.ok(localSnapshot.adoption.excludedEvents.localTest >= 3);
    } finally {
      await local.close();
    }

    // Audit environment is also excluded.
    const audit = await createHarness({ config: { environment: "audit" } });
    try {
      const aa = await login(audit, ACCOUNT_A);
      await provision(audit, aa);
      const auditSnapshot = await metrics(audit);
      assert.equal(auditSnapshot.adoption.genuineUsers, 0);
      assert.ok(auditSnapshot.adoption.excludedEvents.audit >= 2);
    } finally {
      await audit.close();
    }
  } finally {
    await h.close();
  }
});

test("runs, SSE streams, and idempotency are bound to the owning wallet", async () => {
  const h = await createHarness({ runDelayMs: 5 });
  try {
    const a = await login(h, ACCOUNT_A);
    const b = await login(h, ACCOUNT_B);

    const runId = await createRun(h, a, "honest");

    // B cannot read A's stream or execute A's run.
    assert.equal(
      (await h.app.request(`/runs/${runId}/activity`, { headers: { cookie: b.cookie } })).status,
      404
    );
    assert.equal(
      (
        await h.app.request(`/runs/${runId}/demo`, {
          method: "POST",
          headers: headers(b, true, { "x-idempotency-key": "b-key" })
        })
      ).status,
      404
    );
    // Anonymous cannot read the stream.
    assert.equal((await h.app.request(`/runs/${runId}/activity`)).status, 401);

    // A can read the stream.
    const stream = await h.app.request(`/runs/${runId}/activity`, {
      headers: { cookie: a.cookie }
    });
    assert.equal(stream.status, 200);
    assert.equal(stream.headers.get("content-type"), "text/event-stream");
    await stream.body?.cancel();

    // Execute with idempotency; replay returns the same body without a second run.
    const execute = () =>
      h.app.request(`/runs/${runId}/demo`, {
        method: "POST",
        headers: headers(a, true, { "x-idempotency-key": "a-key" })
      });
    const first = await execute();
    assert.equal(first.status, 200, await first.clone().text());
    const firstBody = (await first.json()) as { paymentId: string };
    const second = await execute();
    assert.equal(second.status, 200);
    assert.equal(second.headers.get("idempotency-replayed"), "true");
    const secondBody = (await second.json()) as { paymentId: string };
    assert.equal(firstBody.paymentId, secondBody.paymentId);
    assert.equal(h.runCount, 1);

    // Unknown run and already-executed run with fresh key.
    assert.equal(
      (
        await h.app.request("/runs/does-not-exist/demo", {
          method: "POST",
          headers: headers(a, true, { "x-idempotency-key": "x" })
        })
      ).status,
      404
    );
    const freshKey = await h.app.request(`/runs/${runId}/demo`, {
      method: "POST",
      headers: headers(a, true, { "x-idempotency-key": "another-key" })
    });
    assert.equal(freshKey.status, 409);

    // Idempotency and sessions persist across app restart.
    const reopened = await h.reopen();
    const replay = await reopened.app.request(`/runs/${runId}/demo`, {
      method: "POST",
      headers: headers(a, true, { "x-idempotency-key": "a-key" })
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.headers.get("idempotency-replayed"), "true");
    const replayBody = (await replay.json()) as { paymentId: string };
    assert.equal(replayBody.paymentId, firstBody.paymentId);
    assert.equal(h.runCount, 1);
    reopened.db.close();

    // Concurrent duplicate requests are serialized for one wallet.
    const secondRun = await createRun(h, a, "bad");
    const [one, two] = await Promise.all([
      h.app.request(`/runs/${secondRun}/demo`, {
        method: "POST",
        headers: headers(a, true, { "x-idempotency-key": "same" })
      }),
      h.app.request(`/runs/${secondRun}/demo`, {
        method: "POST",
        headers: headers(a, true, { "x-idempotency-key": "same" })
      })
    ]);
    assert.ok([one.status, two.status].every((status) => status === 200 || status === 409));
    assert.equal(h.runCount, 2);
  } finally {
    await h.close();
  }
});

test("proofs are private; share tokens are explicit, revocable, rate-limited, and expire", async () => {
  const h = await createHarness({ config: { maxShareRequestsPerUser: 3 } });
  try {
    const a = await login(h, ACCOUNT_A);
    const b = await login(h, ACCOUNT_B);
    const { response } = await runPreset(h, a, "honest", "proof-run");
    assert.equal(response.status, 200);
    const { paymentId } = (await response.json()) as { paymentId: string };

    // Private by default.
    assert.equal((await h.app.request(`/proof/${paymentId}`)).status, 401);
    assert.equal(
      (await h.app.request(`/proof/${paymentId}`, { headers: { cookie: b.cookie } })).status,
      404
    );
    assert.equal(
      (
        await h.app.request(`/proof/${paymentId}/share`, {
          method: "POST",
          headers: headers(b)
        })
      ).status,
      404
    );

    // Owner can read.
    const owner = await h.app.request(`/proof/${paymentId}`, {
      headers: { cookie: a.cookie }
    });
    assert.equal(owner.status, 200);
    const ownerText = await owner.text();
    const ownerBody = JSON.parse(ownerText) as { access: string; shareText: string };
    assert.equal(ownerBody.access, "owner");
    assert.ok(ownerBody.shareText.includes("@terminal3io"));
    assert.equal(ownerText.includes(a.walletAddress), false);

    // Explicit share token works without a session.
    const shareResponse = await h.app.request(`/proof/${paymentId}/share`, {
      method: "POST",
      headers: headers(a)
    });
    assert.equal(shareResponse.status, 200);
    const share = (await shareResponse.json()) as { shareToken: string; path: string; expiresAt: string };
    assert.match(share.shareToken, /^[0-9a-f]{64}$/);
    assert.equal(share.path, `/proof/${paymentId}?share=${share.shareToken}`);
    const shared = await h.app.request(`/proof/${paymentId}?share=${share.shareToken}`);
    assert.equal(shared.status, 200);
    const sharedBody = (await shared.json()) as { access: string; paymentId: string };
    assert.equal(sharedBody.access, "share_token");
    assert.equal(sharedBody.paymentId, paymentId);
    assert.equal(
      (await h.app.request(`/proof/${paymentId}?share=${"0".repeat(64)}`)).status,
      404
    );
    assert.equal(
      (await h.app.request(`/proof/${paymentId}?share=${share.shareToken}`)).status,
      200
    );

    // Revocation needs the owner session and CSRF.
    assert.equal(
      (
        await h.app.request(`/proof/${paymentId}/share/revoke`, {
          method: "POST",
          headers: { ...headers(a, false), "content-type": "application/json" },
          body: JSON.stringify({ shareToken: share.shareToken })
        })
      ).status,
      403
    );
    assert.equal(
      (
        await h.app.request(`/proof/${paymentId}/share/revoke`, {
          method: "POST",
          headers: headers(b),
          body: JSON.stringify({ shareToken: share.shareToken })
        })
      ).status,
      404
    );
    const revoked = await h.app.request(`/proof/${paymentId}/share/revoke`, {
      method: "POST",
      headers: headers(a),
      body: JSON.stringify({ shareToken: share.shareToken })
    });
    assert.equal(revoked.status, 200);
    assert.equal(((await revoked.json()) as { revoked: number }).revoked, 1);
    assert.equal((await h.app.request(`/proof/${paymentId}?share=${share.shareToken}`)).status, 404);
    // Revoking the same token again finds nothing.
    assert.equal(
      (
        await h.app.request(`/proof/${paymentId}/share/revoke`, {
          method: "POST",
          headers: headers(a),
          body: JSON.stringify({ shareToken: share.shareToken })
        })
      ).status,
      404
    );

    // A second share token works, then expires.
    const secondShare = await h.app.request(`/proof/${paymentId}/share`, {
      method: "POST",
      headers: headers(a)
    });
    assert.equal(secondShare.status, 200);
    const { shareToken: secondToken } = (await secondShare.json()) as { shareToken: string };
    assert.equal((await h.app.request(`/proof/${paymentId}?share=${secondToken}`)).status, 200);

    // Unknown payment cannot be shared.
    assert.equal(
      (
        await h.app.request(`/proof/${"0x" + "9".repeat(64)}/share`, {
          method: "POST",
          headers: headers(a)
        })
      ).status,
      404
    );

    // Share creation is rate limited per wallet.
    const limited = await h.app.request(`/proof/${paymentId}/share`, {
      method: "POST",
      headers: headers(a)
    });
    assert.equal(limited.status, 429);

    // Share expires.
    h.advance(8 * 24 * 3_600_000);
    assert.equal((await h.app.request(`/proof/${paymentId}?share=${secondToken}`)).status, 404);
  } finally {
    await h.close();
  }
});

test("forwarded IP headers are ignored unless a trusted proxy is configured", async () => {
  const untrusted = await createHarness({
    config: { maxNonceRequestsPerIp: 1, trustProxy: false }
  });
  try {
    const request = (ip: string) =>
      untrusted.app.request("/auth/nonce", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ALLOWED_ORIGIN,
          "x-forwarded-for": ip
        },
        body: JSON.stringify({ address: ACCOUNT_A.address, chainId: CHAIN_ID })
      });
    assert.equal((await request("203.0.113.1")).status, 200);
    // A spoofed header change must not bypass the limit.
    assert.equal((await request("203.0.113.2")).status, 429);
  } finally {
    await untrusted.close();
  }

  const trusted = await createHarness({
    config: { maxNonceRequestsPerIp: 1, trustProxy: true }
  });
  try {
    const request = (ip: string) =>
      trusted.app.request("/auth/nonce", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ALLOWED_ORIGIN,
          "x-forwarded-for": ip
        },
        body: JSON.stringify({ address: ACCOUNT_A.address, chainId: CHAIN_ID })
      });
    assert.equal((await request("203.0.113.1")).status, 200);
    assert.equal((await request("203.0.113.1")).status, 429);
    assert.equal((await request("203.0.113.2")).status, 200);
  } finally {
    await trusted.close();
  }
});

test("agent provisioning persists across app restart and reuses the stored agent", async () => {
  const h = await createHarness();
  try {
    const session = await login(h, ACCOUNT_A);
    const first = (await (await provision(h, session)).json()) as {
      agent: { agentDid: string };
      reused: boolean;
    };
    assert.equal(first.reused, false);

    const reopened = await h.reopen();
    try {
      const again = await reopened.app.request("/agent/provision", {
        method: "POST",
        headers: headers(session)
      });
      assert.equal(again.status, 200);
      const body = (await again.json()) as { agent: { agentDid: string }; reused: boolean };
      assert.equal(body.reused, true);
      assert.equal(body.agent.agentDid, first.agent.agentDid);
      assert.equal(reopened.t3.calls.length, 0);
    } finally {
      reopened.db.close();
    }
  } finally {
    await h.close();
  }
});

test("H2: concurrent provisioning with a daily limit of one allows exactly one wallet", async () => {
  const h = await createHarness({ config: { onboarding: { dailyAgentCreationLimit: 1 } } });
  try {
    const a = await login(h, ACCOUNT_A);
    const b = await login(h, ACCOUNT_B);
    h.t3.setBehavior({ createAgentDelayMs: 25, grantCheckDelayMs: 10 });
    const [first, second] = await Promise.all([
      h.app.request("/agent/provision", { method: "POST", headers: headers(a) }),
      h.app.request("/agent/provision", { method: "POST", headers: headers(b) })
    ]);
    const statuses = [first.status, second.status].sort();
    assert.deepEqual(statuses, [200, 429]);
    const blocked = first.status === 429 ? first : second;
    assert.match(((await blocked.json()) as { error: string }).error, /daily agent creation limit/);
    assert.equal(h.t3.calls.filter((call) => call.method === "createAgent").length, 1);
    assert.equal(h.t3.calls.filter((call) => call.method === "grantCheck").length, 1);
    const count = h.db.prepare("SELECT COUNT(*) AS c FROM agents").get() as { c: number };
    assert.equal(count.c, 1);
    const slots = h.db
      .prepare("SELECT COALESCE(SUM(amount),0) AS total FROM budget_ledger WHERE category = 'agent_created'")
      .get() as { total: number };
    assert.equal(slots.total, 1);
  } finally {
    await h.close();
  }
});

test("H2: a failed creation releases its slot; a failed grant keeps the creation slot", async () => {
  const h = await createHarness({ config: { onboarding: { dailyAgentCreationLimit: 1 } } });
  try {
    const a = await login(h, ACCOUNT_A);
    const b = await login(h, ACCOUNT_B);
    h.t3.setBehavior({ createAgentFails: true });
    const failed = await provision(h, a);
    assert.equal(failed.status, 502);
    const afterFail = h.db
      .prepare("SELECT COALESCE(SUM(amount),0) AS total FROM budget_ledger WHERE category = 'agent_created'")
      .get() as { total: number };
    assert.equal(afterFail.total, 0);

    // The slot is free again, so wallet B can create the one allowed agent.
    h.t3.setBehavior({ createAgentFails: false, grantCheckFails: true });
    const grantFailed = await provision(h, b);
    assert.equal(grantFailed.status, 502);
    const afterGrantFail = h.db
      .prepare("SELECT COALESCE(SUM(amount),0) AS total FROM budget_ledger WHERE category = 'agent_created'")
      .get() as { total: number };
    assert.equal(afterGrantFail.total, 1);

    // The slot stays consumed while B retries the grant; wallet A is blocked.
    h.t3.setBehavior({ grantCheckFails: false });
    const blocked = await provision(h, a);
    assert.equal(blocked.status, 429);
    const retried = await provision(h, b);
    assert.equal(retried.status, 200);
    assert.equal(h.t3.calls.filter((call) => call.method === "createAgent").length, 2);
  } finally {
    await h.close();
  }
});

test("M1: agent revoke is per-wallet, idempotent, rate-limited, and cannot delete another agent", async () => {
  const h = await createHarness({
    config: { maxAgentRevokeRequestsPerUser: 2, maxAgentRevokeRequestsPerIp: 3 }
  });
  try {
    const a = await login(h, ACCOUNT_A);
    const b = await login(h, ACCOUNT_B);
    const provisioned = (await (await provision(h, a)).json()) as { agent: { agentDid: string } };

    // B has no agent: the call cannot touch A's agent.
    const bRevoke = await h.app.request("/agent/revoke", { method: "POST", headers: headers(b) });
    assert.equal(bRevoke.status, 404);
    assert.equal(h.t3.calls.filter((call) => call.method === "revokeAgent").length, 0);
    const stillActive = h.db
      .prepare("SELECT status FROM agents WHERE agent_did = ?")
      .get(provisioned.agent.agentDid) as { status: string };
    assert.equal(stillActive.status, "active");

    // First revoke succeeds. Repeating it is idempotent and makes no second T3 call.
    const first = await h.app.request("/agent/revoke", { method: "POST", headers: headers(a) });
    assert.equal(first.status, 200);
    const firstBody = (await first.json()) as {
      agent: { status: string; agentDid: string };
      alreadyRevoked: boolean;
    };
    assert.equal(firstBody.agent.status, "revoked");
    assert.equal(firstBody.agent.agentDid, provisioned.agent.agentDid);
    assert.equal(firstBody.alreadyRevoked, false);
    const second = await h.app.request("/agent/revoke", { method: "POST", headers: headers(a) });
    assert.equal(second.status, 200);
    const secondBody = (await second.json()) as { alreadyRevoked: boolean; agent: { status: string } };
    assert.equal(secondBody.alreadyRevoked, true);
    assert.equal(secondBody.agent.status, "revoked");
    assert.equal(h.t3.calls.filter((call) => call.method === "revokeAgent").length, 1);

    // Per-wallet limit: the third request for A is blocked.
    const limited = await h.app.request("/agent/revoke", { method: "POST", headers: headers(a) });
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.get("retry-after"));

    // Revoked agents cannot run checks.
    assert.equal((await h.app.request("/agent/check", { method: "POST", headers: headers(a) })).status, 409);
  } finally {
    await h.close();
  }
});

test("M1: agent revoke has a persistent per-IP limit", async () => {
  const h = await createHarness({
    config: { maxAgentRevokeRequestsPerUser: 100, maxAgentRevokeRequestsPerIp: 1 }
  });
  try {
    const a = await login(h, ACCOUNT_A);
    await provision(h, a);
    const first = await h.app.request("/agent/revoke", { method: "POST", headers: headers(a) });
    assert.equal(first.status, 200);
    const second = await h.app.request("/agent/revoke", { method: "POST", headers: headers(a) });
    assert.equal(second.status, 429);
  } finally {
    await h.close();
  }
});

test("M2: secure cookies are default in production and cannot be disabled there", () => {
  const prod = { NODE_ENV: "production" } as NodeJS.ProcessEnv;
  assert.equal(resolveCookieSecure({ environment: "local-test", env: prod }), true);
  assert.equal(resolveCookieSecure({ environment: "production", env: {} }), true);
  assert.throws(
    () => resolveCookieSecure({ environment: "production", env: { T3_TERMINAL_COOKIE_SECURE: "0" } }),
    /Secure cookies are required in production/
  );
  assert.throws(
    () =>
      resolveCookieSecure({
        environment: "local-test",
        env: { NODE_ENV: "production", T3_TERMINAL_ALLOW_INSECURE_COOKIES: "1" }
      }),
    /Secure cookies are required in production/
  );
  assert.throws(
    () => resolveCookieSecure({ environment: "production", override: false, env: {} }),
    /Secure cookies are required in production/
  );
  // Local development needs an explicit opt-in for insecure cookies.
  assert.equal(resolveCookieSecure({ environment: "local-test", env: {} }), true);
  assert.equal(
    resolveCookieSecure({ environment: "local-test", env: { T3_TERMINAL_ALLOW_INSECURE_COOKIES: "1" } }),
    false
  );
  assert.equal(
    resolveCookieSecure({ environment: "local-test", env: { T3_TERMINAL_COOKIE_SECURE: "0" } }),
    false
  );
  assert.equal(
    resolveCookieSecure({ environment: "local-test", env: { T3_TERMINAL_COOKIE_SECURE: "1" } }),
    true
  );

  // loadConfig fails closed when production env tries to disable Secure cookies.
  const saved = {
    NODE_ENV: process.env.NODE_ENV,
    T3_TERMINAL_COOKIE_SECURE: process.env.T3_TERMINAL_COOKIE_SECURE,
    T3_TERMINAL_ALLOW_INSECURE_COOKIES: process.env.T3_TERMINAL_ALLOW_INSECURE_COOKIES
  };
  try {
    process.env.NODE_ENV = "production";
    process.env.T3_TERMINAL_COOKIE_SECURE = "0";
    delete process.env.T3_TERMINAL_ALLOW_INSECURE_COOKIES;
    assert.throws(() => loadConfig(), /Secure cookies are required in production/);
    process.env.T3_TERMINAL_COOKIE_SECURE = "1";
    assert.equal(loadConfig().cookieSecure, true);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("M3: a cross-process idempotency unique conflict returns 409 instead of 500", async () => {
  const h = await createHarness({ runDelayMs: 40 });
  try {
    const session = await login(h, ACCOUNT_A);
    const runId = await createRun(h, session, "honest");
    const reopened = await h.reopen();
    try {
      const request = (app: Harness["app"]) =>
        app.request(`/runs/${runId}/demo`, {
          method: "POST",
          headers: headers(session, true, { "x-idempotency-key": "cross-process-key" })
        });
      const [one, two] = await Promise.all([request(h.app), request(reopened.app)]);
      const statuses = [one.status, two.status].sort();
      assert.equal(statuses[0], 200);
      assert.ok(statuses[1] === 409 || statuses[1] === 200, `unexpected status ${statuses[1]}`);
      if (statuses[1] === 409) {
        assert.equal(((await (one.status === 409 ? one : two).json()) as { error: string }).error, "duplicate request in progress");
      }
      assert.equal(h.runCount, 1);
      // The winner's result can be replayed by either connection.
      const replay = await request(reopened.app);
      assert.equal(replay.status, 200);
      assert.equal(replay.headers.get("idempotency-replayed"), "true");
    } finally {
      reopened.db.close();
    }
  } finally {
    await h.close();
  }
});

test("L2: malformed cookie encoding returns 401, not 500", async () => {
  const h = await createHarness();
  try {
    const response = await h.app.request("/me", {
      headers: { cookie: `t3-terminal_session=%E0%A4%A` }
    });
    assert.equal(response.status, 401);
    const provisionResponse = await h.app.request("/agent/provision", {
      method: "POST",
      headers: { cookie: `t3-terminal_session=%E0%A4%A` }
    });
    assert.equal(provisionResponse.status, 401);
  } finally {
    await h.close();
  }
});

test("L3: the audit log records the actual nonce chain ID", async () => {
  const h = await createHarness({ config: { allowedChainIds: [CHAIN_ID, 31337] } });
  try {
    const session = await login(h, ACCOUNT_A, { chainId: 31337 });
    const audit = h.db
      .prepare("SELECT details_json FROM audit_log WHERE action = 'wallet_login' AND user_id = ?")
      .get(session.userId) as { details_json: string };
    assert.equal((JSON.parse(audit.details_json) as { chainId: number }).chainId, 31337);
  } finally {
    await h.close();
  }
});

test("nonce issuing rate limit is persistent per IP", async () => {
  const h = await createHarness({ config: { maxNonceRequestsPerIp: 2 } });
  try {
    const request = () =>
      h.app.request("/auth/nonce", {
        method: "POST",
        headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
        body: JSON.stringify({ address: ACCOUNT_A.address, chainId: CHAIN_ID })
      });
    assert.equal((await request()).status, 200);
    assert.equal((await request()).status, 200);
    const limited = await request();
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.get("retry-after"));
  } finally {
    await h.close();
  }
});
