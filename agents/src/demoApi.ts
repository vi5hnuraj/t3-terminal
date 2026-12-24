import { serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AuthError,
  SESSION_COOKIE,
  clearSessionCookie,
  createNonce,
  createSession,
  getSession,
  readCookie,
  revokeSession,
  sessionCookie,
  verifyCsrf,
  verifyLogin,
  type AuthConfig,
  type AuthUser,
  type SessionRecord
} from "./auth.js";
import { runBuyer, type BuyerActivity, type BuyerMode } from "./buyer.js";
import { hashToken, loadEncryptionKey } from "./crypto.js";
import { defaultDbPath, getRow, openDb, runSql, tx, utcDay } from "./db.js";
import { loadDotEnvIntoProcess } from "./env.js";
import { startLocalDemoServices, type LocalDemoServices } from "./localServices.js";
import {
  findProofEventV2,
  readMetricsV2,
  type MetricsSnapshotV2
} from "./metricsV2.js";
import {
  buildShareText,
  readMetricsEvents,
  type MetricsEvent as LegacyMetricsEvent,
  type PresetName,
  type ProofSummary
} from "./metricsStore.js";
import {
  LIVE_MIN_AGENT_CHECK_RESERVE_BASE_UNITS,
  OnboardingError,
  getAgentByUser,
  listAgentOperations,
  provisionAgent,
  publicAgent,
  reserveBudgets,
  revokeAgent,
  runAgentCheck,
  type OnboardingConfig,
  type OnboardingDeps,
  type PublicAgent
} from "./onboarding.js";
import { createLiveT3Client } from "./t3LiveClient.js";
import { createMockT3Client, type T3Client } from "./t3Client.js";

const textEncoder = new TextEncoder();
const PRESETS: readonly PresetName[] = ["honest", "bad", "confidential"];

export type DemoAppConfig = AuthConfig & {
  allowedOrigins: string[];
  rateLimitWindowMs: number;
  maxNonceRequestsPerIp: number;
  maxVerifyRequestsPerIp: number;
  maxPresetRequestsPerUser: number;
  maxPresetRequestsPerIp: number;
  maxAgentCheckRequestsPerUser: number;
  maxAgentRevokeRequestsPerUser: number;
  maxAgentRevokeRequestsPerIp: number;
  maxProofRequestsPerIp: number;
  maxProofRequestsPerUser: number;
  maxShareRequestsPerUser: number;
  idempotencyTtlMs: number;
  shareTtlMs: number;
  cookieSecure: boolean;
  trustProxy: boolean;
  environment: string;
  t3Backend: "mock" | "live";
  activeWindowDays: number;
  onboarding: OnboardingConfig;
};

export type DemoAppConfigInput = Partial<Omit<DemoAppConfig, "onboarding">> & {
  onboarding?: Partial<OnboardingConfig>;
};

export type DemoAppOptions = {
  config?: DemoAppConfigInput;
  db?: DatabaseSync;
  dbPath?: string;
  t3?: T3Client;
  encryptionKey?: Buffer | string;
  getServices?: () => Promise<LocalDemoServices>;
  runBuyer?: typeof runBuyer;
  readLegacyMetricsEvents?: () => Promise<LegacyMetricsEvent[]>;
  now?: () => number;
};

class DemoError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra?: Record<string, unknown>
  ) {
    super(message);
  }
}

type Subscriber = {
  runId: string;
  userId: string;
  controller: ReadableStreamDefaultController<Uint8Array>;
};

export function createDemoApp(options: DemoAppOptions = {}): Hono {
  const config = loadConfig(options.config);
  const now = options.now ?? Date.now;
  const db = options.db ?? openDb(options.dbPath ?? defaultDbPath());
  const t3 = options.t3 ?? createDemoT3Client(config, db, now);
  // The actual client kind is authoritative. Config alone cannot make a live
  // client safe or a live config use a mock client.
  if (t3.kind === "live") assertLiveConfig(config.onboarding);
  if (t3.kind !== config.t3Backend) {
    throw new Error(
      `T3 backend mismatch: configured backend is ${config.t3Backend} but the actual client kind is ${t3.kind}`
    );
  }
  const encryptionKey = loadEncryptionKey({ key: options.encryptionKey });
  const runBuyerFn = options.runBuyer ?? runBuyer;
  const readLegacyFn = options.readLegacyMetricsEvents ?? readMetricsEvents;
  const getServices = options.getServices ?? defaultServices();
  const onboardingDeps: OnboardingDeps = {
    db,
    t3,
    encryptionKey,
    config: config.onboarding,
    now
  };

  const app = new Hono();
  const activitySubscribers = new Set<Subscriber>();

  app.use(
    "*",
    cors({
      origin: (origin) => (config.allowedOrigins.includes(origin) ? origin : null),
      credentials: true,
      allowHeaders: [
        "Content-Type",
        "X-Idempotency-Key",
        "X-Csrf-Token",
        "X-T3-Approval-Nonce"
      ],
      allowMethods: ["GET", "POST", "OPTIONS"],
      maxAge: 600
    })
  );

  app.get("/health", (c) => c.json({ ok: true }));

  // ----- Wallet authentication -------------------------------------------------

  app.post("/auth/nonce", async (c) => {
    if (!originAllowed(c, config)) return c.json({ error: "origin not allowed" }, 403);
    const ip = clientIp(c, config.trustProxy);
    const retry = hitRateLimit(db, `auth_nonce:${ip}`, config.maxNonceRequestsPerIp, config.rateLimitWindowMs, now());
    if (retry > 0) {
      c.header("retry-after", String(retry));
      return c.json({ error: "rate limit exceeded" }, 429);
    }
    let body: { address?: unknown; chainId?: unknown };
    try {
      body = (await c.req.json()) as { address?: unknown; chainId?: unknown };
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    if (typeof body.address !== "string") return c.json({ error: "address required" }, 400);
    const chainId =
      body.chainId === undefined
        ? config.allowedChainIds[0]
        : typeof body.chainId === "number"
          ? body.chainId
          : Number.NaN;
    if (chainId === undefined || !Number.isFinite(chainId)) {
      return c.json({ error: "invalid chainId" }, 400);
    }
    try {
      const nonce = createNonce(db, { address: body.address, chainId, now: now(), config });
      c.header("cache-control", "no-store");
      return c.json({
        message: nonce.message,
        expiresAt: nonce.expiresAt,
        domain: nonce.domain,
        uri: nonce.uri,
        chainId: nonce.chainId
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post("/auth/verify", async (c) => {
    const sessionOrError = originAllowed(c, config);
    if (!sessionOrError) return c.json({ error: "origin not allowed" }, 403);
    const ip = clientIp(c, config.trustProxy);
    const at = now();
    const retry = hitRateLimit(db, `auth_verify:${ip}`, config.maxVerifyRequestsPerIp, config.rateLimitWindowMs, at);
    if (retry > 0) {
      c.header("retry-after", String(retry));
      return c.json({ error: "rate limit exceeded" }, 429);
    }
    let body: { address?: unknown; signature?: unknown };
    try {
      body = (await c.req.json()) as { address?: unknown; signature?: unknown };
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    if (typeof body.address !== "string" || typeof body.signature !== "string") {
      return c.json({ error: "address and signature required" }, 400);
    }
    try {
      const user = await verifyLogin(db, {
        address: body.address,
        signature: body.signature,
        now: at,
        config
      });
      const session = createSession(db, {
        userId: user.id,
        now: at,
        ttlMs: config.sessionTtlMs,
        ip,
        userAgent: c.req.header("user-agent")
      });
      tx(db, () => {
        runSql(
          db,
          "INSERT INTO audit_log (id, user_id, action, details_json, created_at) VALUES (?,?,?,?,?)",
          randomUUID(),
          user.id,
          "wallet_login",
          JSON.stringify({ chainId: user.chainId }),
          new Date(at).toISOString()
        );
      });
      c.header(
        "set-cookie",
        sessionCookie({
          token: session.token,
          maxAgeSeconds: Math.floor(config.sessionTtlMs / 1000),
          secure: config.cookieSecure
        })
      );
      c.header("cache-control", "no-store");
      return c.json({
        user: { id: user.id, walletAddress: user.walletAddress, createdAt: user.createdAt, identityType: "verified_wallet" },
        csrfToken: session.csrfToken,
        expiresAt: new Date(session.expiresAt).toISOString()
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post("/auth/csrf", (c) => {
    // Issues a new CSRF token to an existing cookie session after a page reload.
    // No CSRF header is required here because the browser cannot read this
    // cross-origin response (CORS allowlist) and SameSite=Lax blocks the cookie
    // on cross-site POST. Residual risk: a same-site subdomain could call it.
    const session = requireSession(c, config, db, now);
    if (!session) return c.json({ error: "unauthorized" }, 401);
    if (!originAllowed(c, config)) return c.json({ error: "origin not allowed" }, 403);
    const csrfToken = randomBytes(32).toString("hex");
    runSql(
      db,
      "UPDATE sessions SET csrf_token_hash = ? WHERE token_hash = ?",
      hashToken(csrfToken),
      session.tokenHash
    );
    c.header("cache-control", "no-store");
    return c.json({ csrfToken });
  });

  app.post("/auth/logout", (c) => {
    const auth = requireAuth(c, config, db, now);
    if (auth instanceof Response) return auth;
    const session = auth;
    revokeSession(db, session.tokenHash, now());
    tx(db, () => {
      runSql(
        db,
        "INSERT INTO audit_log (id, user_id, action, details_json, created_at) VALUES (?,?,?,NULL,?)",
        randomUUID(),
        session.user.id,
        "wallet_logout",
        new Date(now()).toISOString()
      );
    });
    c.header("set-cookie", clearSessionCookie(config.cookieSecure));
    return c.json({ ok: true });
  });

  app.get("/me", (c) => {
    const session = requireSession(c, config, db, now);
    if (!session) return c.json({ error: "unauthorized" }, 401);
    const agent = getAgentByUser(db, session.user.id);
    return c.json({
      user: {
        id: session.user.id,
        walletAddress: session.user.walletAddress,
        createdAt: session.user.createdAt,
        identityType: "verified_wallet"
      },
      agent: agent ? publicAgent(agent) : null,
      purpose: "A verified wallet proves control of a wallet key. It is not proof of a person or of identity."
    });
  });

  app.get("/me/operations", (c) => {
    const session = requireSession(c, config, db, now);
    if (!session) return c.json({ error: "unauthorized" }, 401);
    return c.json({ operations: listAgentOperations(db, session.user.id) });
  });

  // ----- T3 agent provisioning (mock default; live is approval-gated) ----------

  app.post("/agent/provision", async (c) => {
    const auth = requireAuth(c, config, db, now);
    if (auth instanceof Response) return auth;
    const session = auth;
    if (!livePilotWalletAllowed(session, config, t3.kind)) {
      return c.json({ error: "wallet is not in the live T3 pilot allowlist" }, 403);
    }
    const retry = hitRateLimit(db, `provision:${session.user.id}`, 10, config.rateLimitWindowMs, now());
    if (retry > 0) {
      c.header("retry-after", String(retry));
      return c.json({ error: "rate limit exceeded" }, 429);
    }
    try {
      const result = await provisionAgent(onboardingDeps, {
        userIdHash: session.user.id,
        approvalNonce: approvalNonce(c)
      });
      c.header("cache-control", "no-store");
      return c.json({
        agent: result.agent,
        reused: result.reused,
        purpose:
          t3.kind === "live"
            ? "Live T3 pilot: this step creates one agent only. Grant, readback, negative probes, funding, check, and activity reads each need a separate approval gate."
            : "One T3 agent is linked to this verified wallet. Mock T3 client is active. No T3 resources were created."
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post("/agent/revoke", async (c) => {
    const auth = requireAuth(c, config, db, now);
    if (auth instanceof Response) return auth;
    const session = auth;
    if (!livePilotWalletAllowed(session, config, t3.kind)) {
      return c.json({ error: "wallet is not in the live T3 pilot allowlist" }, 403);
    }
    const at = now();
    const userRetry = hitRateLimit(
      db,
      `agent_revoke:${session.user.id}`,
      config.maxAgentRevokeRequestsPerUser,
      config.rateLimitWindowMs,
      at
    );
    if (userRetry > 0) {
      c.header("retry-after", String(userRetry));
      return c.json({ error: "rate limit exceeded" }, 429);
    }
    const ipRetry = hitRateLimit(
      db,
      `agent_revoke_ip:${clientIp(c, config.trustProxy)}`,
      config.maxAgentRevokeRequestsPerIp,
      config.rateLimitWindowMs,
      at
    );
    if (ipRetry > 0) {
      c.header("retry-after", String(ipRetry));
      return c.json({ error: "rate limit exceeded" }, 429);
    }
    try {
      // Revocation is scoped by session.user.id only, so it can never target
      // another wallet's agent. Repeating it after success returns the same
      // revoked agent without a second T3 call.
      const result = await revokeAgent(onboardingDeps, {
        userIdHash: session.user.id,
        approvalNonce: approvalNonce(c)
      });
      return c.json({ ...result, alreadyRevoked: result.reused });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post("/agent/check", async (c) => {
    const auth = requireAuth(c, config, db, now);
    if (auth instanceof Response) return auth;
    const session = auth;
    if (!livePilotWalletAllowed(session, config, t3.kind)) {
      return c.json({ error: "wallet is not in the live T3 pilot allowlist" }, 403);
    }
    const retry = hitRateLimit(
      db,
      `agent_check:${session.user.id}`,
      config.maxAgentCheckRequestsPerUser,
      config.rateLimitWindowMs,
      now()
    );
    if (retry > 0) {
      c.header("retry-after", String(retry));
      return c.json({ error: "rate limit exceeded" }, 429);
    }
    try {
      const result = await runAgentCheck(onboardingDeps, {
        userIdHash: session.user.id,
        approvalNonce: approvalNonce(c)
      });
      c.header("cache-control", "no-store");
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // ----- Owner-bound demo runs and SSE ----------------------------------------

  app.post("/runs", async (c) => {
    const auth = requireAuth(c, config, db, now);
    if (auth instanceof Response) return auth;
    const session = auth;
    let body: { preset?: unknown };
    try {
      body = (await c.req.json()) as { preset?: unknown };
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    if (typeof body.preset !== "string" || !isPreset(body.preset)) {
      return c.json({ error: "invalid preset" }, 400);
    }
    const preset: PresetName = body.preset;
    const at = now();
    const retry = hitRateLimit(
      db,
      `preset:${session.user.id}`,
      config.maxPresetRequestsPerUser,
      config.rateLimitWindowMs,
      at
    );
    if (retry > 0) {
      c.header("retry-after", String(retry));
      return c.json({ error: "rate limit exceeded" }, 429);
    }
    try {
      reserveBudgets(db, {
        day: utcDay(at),
        now: at,
        requests: [
          {
            scope: "user",
            scopeId: session.user.id,
            category: "preset_run",
            amount: 1,
            limit: config.onboarding.maxPresetRunsPerUserPerDay
          }
        ]
      });
    } catch (error) {
      return errorResponse(c, error);
    }
    const runId = randomUUID();
    const atIso = new Date(at).toISOString();
    tx(db, () => {
      runSql(
        db,
        "INSERT INTO runs (run_id, user_id, session_hash, preset, status, payment_id, created_at, updated_at) VALUES (?,?,?,?,?,NULL,?,?)",
        runId,
        session.user.id,
        session.tokenHash,
        preset,
        "created",
        atIso,
        atIso
      );
    });
    return c.json({ runId, preset, createdAt: atIso });
  });

  app.get("/runs/:runId/activity", (c) => {
    const session = requireSession(c, config, db, now);
    if (!session) return c.json({ error: "unauthorized" }, 401);
    const runId = c.req.param("runId");
    const run = getOwnedRun(db, runId, session.user.id);
    if (!run) return c.json({ error: "run not found" }, 404);

    let subscriber: Subscriber | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        subscriber = { runId, userId: session.user.id, controller };
        activitySubscribers.add(subscriber);
        controller.enqueue(textEncoder.encode("event: ready\ndata: {}\n\n"));
      },
      cancel() {
        if (subscriber) activitySubscribers.delete(subscriber);
      }
    });

    return new Response(stream, {
      headers: {
        "cache-control": "no-cache",
        "content-type": "text/event-stream",
        connection: "keep-alive"
      }
    });
  });

  app.post("/runs/:runId/demo", async (c) => {
    const auth = requireAuth(c, config, db, now);
    if (auth instanceof Response) return auth;
    const session = auth;
    const runId = c.req.param("runId");
    const run = getOwnedRun(db, runId, session.user.id);
    if (!run) return c.json({ error: "run not found" }, 404);

    const idempotencyKey = c.req.header("x-idempotency-key")?.trim() ?? "";
    if (!idempotencyKey || idempotencyKey.length > 128) {
      return c.json({ error: "idempotency key required" }, 400);
    }
    const preset = run.preset;
    if (!isPreset(preset)) return c.json({ error: "invalid preset" }, 400);

    return withRunLock(session.user.id, async () => {
      const at = now();
      tx(db, () => {
        runSql(db, "DELETE FROM idempotency WHERE expires_at <= ?", at);
      });
      const existing = getRow<{ state: string; response_json: string | null }>(
        db,
        "SELECT state, response_json FROM idempotency WHERE user_id = ? AND key = ?",
        session.user.id,
        idempotencyKey
      );
      if (existing) {
        if (existing.state === "pending") {
          return c.json({ error: "duplicate request in progress" }, 409);
        }
        return c.body(existing.response_json ?? "{}", 200, {
          "content-type": "application/json",
          "idempotency-replayed": "true"
        });
      }
      const fresh = getOwnedRun(db, runId, session.user.id);
      if (!fresh) return c.json({ error: "run not found" }, 404);
      if (fresh.status !== "created") {
        return c.json({ error: "run already executed" }, 409);
      }

      let claimed = true;
      try {
        tx(db, () => {
          runSql(
            db,
            "INSERT INTO idempotency (user_id, key, state, response_json, expires_at, created_at) VALUES (?,?,?,NULL,?,?)",
            session.user.id,
            idempotencyKey,
            "pending",
            at + config.idempotencyTtlMs,
            new Date(at).toISOString()
          );
          runSql(db, "UPDATE runs SET status = 'running', updated_at = ? WHERE run_id = ?", new Date(at).toISOString(), runId);
        });
      } catch (error) {
        // Another process sharing this database claimed the same key first.
        if (!isUniqueConstraintError(error)) throw error;
        claimed = false;
      }
      if (!claimed) {
        const raced = getRow<{ state: string; response_json: string | null }>(
          db,
          "SELECT state, response_json FROM idempotency WHERE user_id = ? AND key = ?",
          session.user.id,
          idempotencyKey
        );
        if (raced?.state === "done" && raced.response_json) {
          return c.body(raced.response_json, 200, {
            "content-type": "application/json",
            "idempotency-replayed": "true"
          });
        }
        return c.json({ error: "duplicate request in progress" }, 409);
      }

      try {
        const body = await executePreset(c, preset, runId, session.user, db, config, now, {
          getServices,
          runBuyer: runBuyerFn,
          broadcastActivity
        });
        const bodyJson = JSON.stringify(body);
        const doneAt = now();
        tx(db, () => {
          runSql(
            db,
            "UPDATE runs SET status = 'done', payment_id = ?, updated_at = ? WHERE run_id = ?",
            String(body.paymentId ?? ""),
            new Date(doneAt).toISOString(),
            runId
          );
          runSql(
            db,
            "UPDATE idempotency SET state = 'done', response_json = ? WHERE user_id = ? AND key = ?",
            bodyJson,
            session.user.id,
            idempotencyKey
          );
        });
        return c.json(body);
      } catch (error) {
        tx(db, () => {
          runSql(db, "DELETE FROM idempotency WHERE user_id = ? AND key = ?", session.user.id, idempotencyKey);
          runSql(db, "UPDATE runs SET status = 'failed', updated_at = ? WHERE run_id = ?", new Date(now()).toISOString(), runId);
        });
        if (error instanceof DemoError) {
          return c.json({ error: error.message, ...(error.extra ?? {}) }, error.status as 400 | 401 | 429 | 502);
        }
        console.error("demo preset error");
        return c.json({ error: "demo run failed" }, 502);
      }
    });
  });

  // ----- Metrics v2 (legacy excluded) -----------------------------------------

  app.get("/metrics", async (c) => {
    const legacyEvents = await readLegacyFn();
    const snapshot: MetricsSnapshotV2 = readMetricsV2(db, {
      legacyEvents,
      now: now(),
      activeWindowDays: config.activeWindowDays,
      environment: config.environment
    });
    return c.json(snapshot);
  });

  // ----- Private proofs and explicit share tokens -----------------------------

  app.post("/proof/:paymentId/share", async (c) => {
    const auth = requireAuth(c, config, db, now);
    if (auth instanceof Response) return auth;
    const session = auth;
    const paymentId = c.req.param("paymentId");
    const at = now();
    const retry = hitRateLimit(db, `share:${session.user.id}`, config.maxShareRequestsPerUser, config.rateLimitWindowMs, at);
    if (retry > 0) {
      c.header("retry-after", String(retry));
      return c.json({ error: "rate limit exceeded" }, 429);
    }
    if (!ownsPayment(db, paymentId, session.user.id)) {
      return c.json({ error: "proof not found" }, 404);
    }
    if (!findProofData(db, paymentId)) return c.json({ error: "proof not found" }, 404);
    const shareToken = randomBytes(32).toString("hex");
    const expiresAt = at + config.shareTtlMs;
    tx(db, () => {
      runSql(
        db,
        "INSERT INTO proof_shares (share_token_hash, payment_id, user_id, created_at, expires_at, revoked_at) VALUES (?,?,?,?,?,NULL)",
        hashToken(shareToken),
        paymentId,
        session.user.id,
        new Date(at).toISOString(),
        expiresAt
      );
      runSql(
        db,
        "INSERT INTO audit_log (id, user_id, action, details_json, created_at) VALUES (?,?,?,?,?)",
        randomUUID(),
        session.user.id,
        "proof_share_created",
        JSON.stringify({ paymentId }),
        new Date(at).toISOString()
      );
    });
    c.header("cache-control", "no-store");
    return c.json({
      paymentId,
      shareToken,
      expiresAt: new Date(expiresAt).toISOString(),
      path: `/proof/${paymentId}?share=${shareToken}`,
      note: "Anyone with this token can read this proof until it expires. Share it only on purpose."
    });
  });

  app.post("/proof/:paymentId/share/revoke", async (c) => {
    const auth = requireAuth(c, config, db, now);
    if (auth instanceof Response) return auth;
    const session = auth;
    const paymentId = c.req.param("paymentId");
    const at = now();
    const retry = hitRateLimit(
      db,
      `share_revoke:${session.user.id}`,
      config.maxShareRequestsPerUser,
      config.rateLimitWindowMs,
      at
    );
    if (retry > 0) {
      c.header("retry-after", String(retry));
      return c.json({ error: "rate limit exceeded" }, 429);
    }
    if (!ownsPayment(db, paymentId, session.user.id)) {
      return c.json({ error: "proof not found" }, 404);
    }
    let body: { shareToken?: unknown } = {};
    try {
      const parsed = (await c.req.json()) as unknown;
      if (parsed && typeof parsed === "object") body = parsed as { shareToken?: unknown };
    } catch {
      // Empty body revokes every active share link for this proof.
    }
    let changes = 0;
    tx(db, () => {
      if (body.shareToken !== undefined) {
        if (typeof body.shareToken !== "string" || !/^[0-9a-f]{64}$/.test(body.shareToken)) {
          changes = 0;
          return;
        }
        changes = runSql(
          db,
          "UPDATE proof_shares SET revoked_at = ? WHERE share_token_hash = ? AND payment_id = ? AND user_id = ? AND revoked_at IS NULL",
          new Date(at).toISOString(),
          hashToken(body.shareToken),
          paymentId,
          session.user.id
        ).changes;
      } else {
        changes = runSql(
          db,
          "UPDATE proof_shares SET revoked_at = ? WHERE payment_id = ? AND user_id = ? AND revoked_at IS NULL",
          new Date(at).toISOString(),
          paymentId,
          session.user.id
        ).changes;
      }
      if (changes > 0) {
        runSql(
          db,
          "INSERT INTO audit_log (id, user_id, action, details_json, created_at) VALUES (?,?,?,?,?)",
          randomUUID(),
          session.user.id,
          "proof_share_revoked",
          JSON.stringify({ paymentId, revoked: changes }),
          new Date(at).toISOString()
        );
      }
    });
    if (changes === 0) return c.json({ error: "share link not found" }, 404);
    c.header("cache-control", "no-store");
    return c.json({ ok: true, paymentId, revoked: changes });
  });

  app.get("/proof/:paymentId", (c) => {
    const paymentId = c.req.param("paymentId");
    const at = now();
    const share = c.req.query("share");
    if (share) {
      const ip = clientIp(c, config.trustProxy);
      const retry = hitRateLimit(db, `proof_share:${ip}`, config.maxProofRequestsPerIp, config.rateLimitWindowMs, at);
      if (retry > 0) {
        c.header("retry-after", String(retry));
        return c.json({ error: "rate limit exceeded" }, 429);
      }
      if (!/^[0-9a-f]{64}$/.test(share)) return c.json({ error: "proof not found" }, 404);
      const row = getRow<{ payment_id: string; expires_at: number; revoked_at: string | null }>(
        db,
        "SELECT payment_id, expires_at, revoked_at FROM proof_shares WHERE share_token_hash = ?",
        hashToken(share)
      );
      if (
        !row ||
        row.payment_id.toLowerCase() !== paymentId.toLowerCase() ||
        row.revoked_at !== null ||
        row.expires_at <= at
      ) {
        return c.json({ error: "proof not found" }, 404);
      }
      const proof = findProofData(db, paymentId);
      if (!proof) return c.json({ error: "proof not found" }, 404);
      return c.json({ ...proof, access: "share_token" });
    }

    const session = requireSession(c, config, db, now);
    if (!session) return c.json({ error: "unauthorized" }, 401);
    const retry = hitRateLimit(db, `proof_user:${session.user.id}`, config.maxProofRequestsPerUser, config.rateLimitWindowMs, at);
    if (retry > 0) {
      c.header("retry-after", String(retry));
      return c.json({ error: "rate limit exceeded" }, 429);
    }
    if (!ownsPayment(db, paymentId, session.user.id)) {
      return c.json({ error: "proof not found" }, 404);
    }
    const proof = findProofData(db, paymentId);
    if (!proof) return c.json({ error: "proof not found" }, 404);
    return c.json({ ...proof, access: "owner" });
  });

  function broadcastActivity(runId: string, userId: string, activity: BuyerActivity) {
    const message = textEncoder.encode(`event: activity\ndata: ${JSON.stringify(activity)}\n\n`);
    for (const subscriber of activitySubscribers) {
      if (subscriber.runId !== runId || subscriber.userId !== userId) continue;
      try {
        subscriber.controller.enqueue(message);
      } catch {
        activitySubscribers.delete(subscriber);
      }
    }
  }

  return app;
}

async function executePreset(
  c: Context,
  preset: PresetName,
  runId: string,
  user: AuthUser,
  db: DatabaseSync,
  config: DemoAppConfig,
  now: () => number,
  deps: {
    getServices: () => Promise<LocalDemoServices>;
    runBuyer: typeof runBuyer;
    broadcastActivity: (runId: string, userId: string, activity: BuyerActivity) => void;
  }
): Promise<Record<string, unknown>> {
  void c;
  const mode: BuyerMode = preset === "bad" ? "bad" : "honest";

  let local: LocalDemoServices;
  try {
    local = await deps.getServices();
  } catch {
    throw new DemoError(502, "demo services unavailable");
  }

  let run: Awaited<ReturnType<typeof runBuyer>>;
  try {
    run = await deps.runBuyer(mode, {
      autoResolve: preset !== "confidential",
      onActivity: (activity) => deps.broadcastActivity(runId, user.id, activity)
    });
  } catch {
    throw new DemoError(502, "buyer run failed");
  }

  const inspection = run.inspection as
    | { specHash?: string; responseHash?: string }
    | undefined;
  if (!inspection?.specHash || !inspection.responseHash) {
    throw new DemoError(502, "deal evidence hashes missing");
  }

  let baseAttester: Awaited<ReturnType<LocalDemoServices["evaluate"]>>;
  try {
    baseAttester = await local.evaluate(run.purchase.paymentId, {
      specHash: inspection.specHash as `0x${string}`,
      responseHash: inspection.responseHash as `0x${string}`
    });
  } catch {
    throw new DemoError(502, "local verification failed");
  }

  if (
    baseAttester.specHash.toLowerCase() !== inspection.specHash.toLowerCase() ||
    baseAttester.responseHash.toLowerCase() !== inspection.responseHash.toLowerCase()
  ) {
    throw new DemoError(502, "verification hash mismatch");
  }

  const deliveredOk = Boolean(baseAttester.deliveredOk);
  const outcomeStatus = (run.outcome as { status?: string } | undefined)?.status;
  const status = outcomeStatus ?? "held";
  const verdict = deliveredOk ? "meets-spec" : "does-not-meet-spec";
  const timestamp = new Date(now()).toISOString();
  // Demo runs never create or use T3 agents. The wallet's agent DID is only a label.
  const agent = getAgentByUser(db, user.id);
  const buyerDid = agent?.agent_did ?? "";

  tx(db, () => {
    // Use a synchronous insert for the demo event. This avoids an un-awaited promise
    // inside the transaction and keeps the event atomic with the run update.
    const eventId = randomUUID();
    const metadata = {
      runId,
      preset,
      verdict,
      escrowStatus: status,
      specHash: baseAttester.specHash,
      responseHash: baseAttester.responseHash,
      buyerDid,
      sellerDid: "",
      verifierDid: ""
    };
    runSql(
      db,
      "INSERT INTO metrics_events (event_id, schema_version, environment, event_kind, actor_type, operation, user_id_hash, visitor_did, agent_operation_id, credit_source, credit_delta, credit_delta_unit, timestamp, payment_id, metadata_json) VALUES (?,?,?,?,?,?,?,?,NULL,?,?,NULL,?,?,?)",
      eventId,
      2,
      config.environment,
      "demo",
      "demo_user",
      `preset_${preset}`,
      user.id,
      buyerDid || null,
      "not_applicable",
      0,
      timestamp,
      run.purchase.paymentId,
      JSON.stringify(metadata)
    );
  });

  const verification =
    preset === "confidential"
      ? {
          backend: baseAttester.engine ?? "heuristic",
          result: deliveredOk ? "passed" : "failed",
          receiptHash: baseAttester.attestation,
          receiptType: baseAttester.receiptType ?? "local-unsigned-hash",
          signed: false,
          verifierDid: ""
        }
      : undefined;

  return {
    ok: deliveredOk === (mode === "honest"),
    source: preset === "confidential" ? "local-attester-hash-bound" : "local-mcp-attester",
    mode: preset,
    paymentId: run.purchase.paymentId,
    status: run.purchase.status,
    outcome: run.outcome,
    attester: {
      ...baseAttester,
      engine: baseAttester.engine ?? "heuristic",
      receiptType: baseAttester.receiptType ?? "local-unsigned-hash",
      signed: false
    },
    verification,
    identity: {
      buyerDid,
      sellerDid: "",
      verifierDid: "",
      ownerDid: ""
    },
    run
  };
}

function getOwnedRun(
  db: DatabaseSync,
  runId: string,
  userId: string
): { run_id: string; user_id: string; preset: string; status: string; payment_id: string | null } | undefined {
  return getRow<{ run_id: string; user_id: string; preset: string; status: string; payment_id: string | null }>(
    db,
    "SELECT run_id, user_id, preset, status, payment_id FROM runs WHERE run_id = ? AND user_id = ?",
    runId,
    userId
  );
}

function ownsPayment(db: DatabaseSync, paymentId: string, userId: string): boolean {
  const row = getRow<{ run_id: string }>(
    db,
    "SELECT run_id FROM runs WHERE lower(payment_id) = lower(?) AND user_id = ? LIMIT 1",
    paymentId,
    userId
  );
  return Boolean(row);
}

function findProofData(db: DatabaseSync, paymentId: string): ProofSummary | undefined {
  const found = findProofEventV2(db, paymentId);
  if (!found) return undefined;
  const metadata = found.metadata;
  const verdict = String(metadata.verdict ?? "");
  const status = String(metadata.escrowStatus ?? "");
  const specHash = String(metadata.specHash ?? "");
  const responseHash = String(metadata.responseHash ?? "");
  const buyerDid = String(metadata.buyerDid ?? "");
  const sellerDid = String(metadata.sellerDid ?? "");
  const verifierDid = "";
  const timestamp = found.event.timestamp;
  const proof = {
    paymentId: found.event.paymentId ?? paymentId,
    verdict,
    status,
    specHash,
    responseHash,
    buyerDid,
    sellerDid,
    verifierDid,
    timestamp
  };
  return { ...proof, shareText: buildShareText(proof) };
}

function requireSession(
  c: Context,
  config: DemoAppConfig,
  db: DatabaseSync,
  now: () => number
): SessionRecord | undefined {
  const token = readCookie(c.req.header("cookie"), SESSION_COOKIE);
  return getSession(db, token, now());
}

/**
 * Authenticate a cookie session and verify CSRF for state-changing routes.
 * Returns a Response on failure, or the session record on success.
 */
function requireAuth(
  c: Context,
  config: DemoAppConfig,
  db: DatabaseSync,
  now: () => number
): SessionRecord | Response {
  if (!originAllowed(c, config)) return c.json({ error: "origin not allowed" }, 403);
  const session = requireSession(c, config, db, now);
  if (!session) return c.json({ error: "unauthorized" }, 401);
  try {
    verifyCsrf(session, c.req.header("x-csrf-token"));
  } catch (error) {
    if (error instanceof AuthError) return c.json({ error: error.message }, error.status);
    return c.json({ error: "csrf token invalid" }, 403);
  }
  return session;
}

function originAllowed(c: Context, config: DemoAppConfig): boolean {
  const origin = c.req.header("origin");
  if (!origin) return true;
  return config.allowedOrigins.includes(origin);
}

function hitRateLimit(
  db: DatabaseSync,
  bucket: string,
  max: number,
  windowMs: number,
  at: number
): number {
  const windowStart = Math.floor(at / windowMs) * windowMs;
  if (at - windowStart < 0) return 1;
  const count = tx(db, () => {
    runSql(
      db,
      "INSERT INTO rate_events (bucket, window_start, count) VALUES (?,?,1) ON CONFLICT(bucket, window_start) DO UPDATE SET count = count + 1",
      bucket,
      windowStart
    );
    const row = getRow<{ count: number }>(
      db,
      "SELECT count FROM rate_events WHERE bucket = ? AND window_start = ?",
      bucket,
      windowStart
    );
    if (Math.random() < 0.01) {
      runSql(db, "DELETE FROM rate_events WHERE window_start < ?", windowStart - 86_400_000);
    }
    return Number(row?.count ?? 1);
  });
  if (count > max) {
    return Math.max(1, Math.ceil((windowStart + windowMs - at) / 1000));
  }
  return 0;
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /UNIQUE constraint failed/i.test(error.message);
}

function errorResponse(c: Context, error: unknown) {
  if (error instanceof AuthError) {
    return c.json({ error: error.message }, error.status);
  }
  if (error instanceof OnboardingError) {
    return c.json({ error: error.message, ...(error.extra ?? {}) }, error.status);
  }
  if (error instanceof DemoError) {
    return c.json({ error: error.message }, error.status as 400 | 401 | 429 | 502);
  }
  return c.json({ error: "request failed" }, 400);
}

function createDemoT3Client(
  config: DemoAppConfig,
  db: DatabaseSync,
  now: () => number
): T3Client {
  if (config.t3Backend === "mock") return createMockT3Client();
  return createLiveT3Client({
    db,
    now,
    config: {
      tenantDid: config.onboarding.tenantDid,
      orgDid: config.onboarding.orgDid,
      vaultContract: config.onboarding.vaultContract,
      vaultVersion: config.onboarding.vaultVersion
    }
  });
}

function approvalNonce(c: Context): string | undefined {
  const value = c.req.header("x-t3-approval-nonce")?.trim();
  return value ? value : undefined;
}

function livePilotWalletAllowed(
  session: SessionRecord,
  config: DemoAppConfig,
  clientKind: T3Client["kind"]
): boolean {
  // Mock workflows keep their existing demo behavior. Any live client fails
  // closed unless the pilot flag, exact wallet, and wallet identity are present.
  if (clientKind === "mock") return true;
  if (clientKind !== "live") return false;
  const wallet = config.onboarding.livePilotWallet;
  const sessionWallet = session.user.walletAddress;
  if (
    config.onboarding.livePilotEnabled !== true ||
    typeof wallet !== "string" ||
    !/^0x[a-f0-9]{40}$/.test(wallet) ||
    typeof sessionWallet !== "string" ||
    !/^0x[a-fA-F0-9]{40}$/.test(sessionWallet)
  ) {
    return false;
  }
  return sessionWallet.toLowerCase() === wallet.toLowerCase();
}

function defaultServices(): () => Promise<LocalDemoServices> {
  let servicesPromise: Promise<LocalDemoServices> | undefined;
  return () => {
    servicesPromise ??= startLocalDemoServices().catch((error: unknown) => {
      servicesPromise = undefined;
      throw error;
    });
    return servicesPromise;
  };
}

export function loadConfig(overrides: DemoAppConfigInput = {}): DemoAppConfig {
  const environment = normalizeEnvironment(process.env.T3_TERMINAL_ENV);
  const activeWindowDays = envNumber("T3_TERMINAL_ACTIVE_WINDOW_DAYS", 30);
  const t3BackendRaw = (overrides.t3Backend ?? process.env.T3_TERMINAL_T3_BACKEND ?? "mock").trim();
  if (t3BackendRaw !== "mock" && t3BackendRaw !== "live") {
    throw new Error("T3_TERMINAL_T3_BACKEND must be mock (default) or live");
  }
  const t3Backend: DemoAppConfig["t3Backend"] = t3BackendRaw;
  const { onboarding: onboardingOverrides, ...flatOverrides } = overrides;
  const cookieSecure = resolveCookieSecure({
    environment: flatOverrides.environment ?? environment,
    override: flatOverrides.cookieSecure
  });
  const base: DemoAppConfig = {
    allowedOrigins: envList("T3_TERMINAL_ALLOWED_ORIGINS", [
      "http://127.0.0.1:5173",
      "http://localhost:5173"
    ]),
    domain: process.env.T3_TERMINAL_AUTH_DOMAIN?.trim() || "localhost:8788",
    uri: process.env.T3_TERMINAL_AUTH_URI?.trim() || "http://localhost:8788",
    allowedChainIds: envList("T3_TERMINAL_AUTH_CHAIN_IDS", ["5042002"]).map((value) => Number(value)).filter((value) => Number.isFinite(value)),
    nonceTtlMs: envNumber("T3_TERMINAL_AUTH_NONCE_TTL_MS", 300_000),
    sessionTtlMs: envNumber("T3_TERMINAL_SESSION_TTL_MS", 3_600_000),
    rateLimitWindowMs: envNumber("T3_TERMINAL_RATE_LIMIT_WINDOW_MS", 60_000),
    maxNonceRequestsPerIp: envNumber("T3_TERMINAL_RATE_LIMIT_NONCE_IP_MAX", 20),
    maxVerifyRequestsPerIp: envNumber("T3_TERMINAL_RATE_LIMIT_VERIFY_IP_MAX", 30),
    maxPresetRequestsPerUser: envNumber("T3_TERMINAL_RATE_LIMIT_PRESET_USER_MAX", 10),
    maxPresetRequestsPerIp: envNumber("T3_TERMINAL_RATE_LIMIT_PRESET_IP_MAX", 20),
          maxAgentCheckRequestsPerUser: envNumber("T3_TERMINAL_RATE_LIMIT_CHECK_USER_MAX", 10),
      maxAgentRevokeRequestsPerUser: envNumber("T3_TERMINAL_RATE_LIMIT_REVOKE_USER_MAX", 5),
      maxAgentRevokeRequestsPerIp: envNumber("T3_TERMINAL_RATE_LIMIT_REVOKE_IP_MAX", 10),
      maxProofRequestsPerIp: envNumber("T3_TERMINAL_RATE_LIMIT_PROOF_IP_MAX", 60),
    maxProofRequestsPerUser: envNumber("T3_TERMINAL_RATE_LIMIT_PROOF_USER_MAX", 60),
    maxShareRequestsPerUser: envNumber("T3_TERMINAL_RATE_LIMIT_SHARE_USER_MAX", 10),
    idempotencyTtlMs: envNumber("T3_TERMINAL_IDEMPOTENCY_TTL_MS", 600_000),
    shareTtlMs: envNumber("T3_TERMINAL_PROOF_SHARE_TTL_MS", 7 * 24 * 3_600_000),
    cookieSecure,
    trustProxy: process.env.T3_TERMINAL_TRUST_PROXY === "1",
    environment,
    t3Backend,
    activeWindowDays,
    onboarding: {
      environment,
      tenantDid: process.env.T3_TERMINAL_T3_TENANT_DID?.trim() || "did:t3n:mocktenant0000000000000000000000000000",
      orgDid: process.env.T3_TERMINAL_T3_ORG_DID?.trim() || "did:t3n:mockorg00000000000000000000000000000",
      vaultContract: process.env.T3_TERMINAL_T3_VAULT_CONTRACT?.trim() || "",
      vaultVersion: process.env.T3_TERMINAL_T3_VAULT_VERSION?.trim() || "0.1.0",
      livePilotEnabled: process.env.T3_TERMINAL_T3_LIVE_ENABLED === "1",
      livePilotWallet: process.env.T3_TERMINAL_T3_LIVE_PILOT_WALLET?.trim().toLowerCase() || null,
      protectedAgentDids: [
        "did:t3n:eca1ee1a5bfaaf2772361b0ba01507af05d255f6",
        ...envList("T3_TERMINAL_T3_PROTECTED_AGENT_DIDS", [])
      ],
      agentNamePrefix: "T3 Terminal Wallet Agent",
      dailyAgentCreationLimit: envNumber("T3_TERMINAL_DAILY_AGENT_CREATION_LIMIT", 5),
      tenantDailyCreditBudgetBaseUnits: envNumber(
        "T3_TERMINAL_TENANT_DAILY_CREDIT_BUDGET_BASE_UNITS",
        500_000_000
      ),
      tenantDailyGrantReserveBaseUnits: envNumber(
        "T3_TERMINAL_TENANT_GRANT_RESERVE_BASE_UNITS",
        90_000_000
      ),
      perAgentDailyCreditBudgetBaseUnits: envNumber(
        "T3_TERMINAL_PER_AGENT_DAILY_CREDIT_BUDGET_BASE_UNITS",
        5_000_000
      ),
      globalDailyAgentCreditBudgetBaseUnits: envNumber(
        "T3_TERMINAL_GLOBAL_DAILY_AGENT_CREDIT_BUDGET_BASE_UNITS",
        50_000_000
      ),
      agentCheckReserveBaseUnits: envNumber("T3_TERMINAL_AGENT_CHECK_RESERVE_BASE_UNITS", 2_000_000),
      maxAgentChecksPerAgentPerDay: envNumber("T3_TERMINAL_AGENT_CHECKS_PER_AGENT_PER_DAY", 20),
      maxPresetRunsPerUserPerDay: envNumber("T3_TERMINAL_PRESET_RUNS_PER_USER_PER_DAY", 50),
      activeWindowDays
    },
    ...flatOverrides
  };
  // Nested onboarding config merges field by field. The environment follows the
  // top-level value unless onboarding sets it explicitly.
  const merged: DemoAppConfig = {
    ...base,
    onboarding: {
      ...base.onboarding,
      ...(onboardingOverrides ?? {}),
      environment: onboardingOverrides?.environment ?? base.environment
    }
  };
  if (merged.t3Backend === "live") assertLiveConfig(merged.onboarding);
  return merged;
}

function assertLiveConfig(onboarding: OnboardingConfig): void {
  if (onboarding.livePilotEnabled !== true) {
    throw new Error("live T3 backend is disabled; set T3_TERMINAL_T3_LIVE_ENABLED=1 after approval");
  }
  if (!onboarding.livePilotWallet || !/^0x[a-f0-9]{40}$/.test(onboarding.livePilotWallet)) {
    throw new Error("live T3 backend requires T3_TERMINAL_T3_LIVE_PILOT_WALLET (0x + 40 hex)");
  }
  if (
    !onboarding.tenantDid ||
    onboarding.tenantDid.startsWith("did:t3n:mock") ||
    !onboarding.orgDid ||
    onboarding.orgDid.startsWith("did:t3n:mock")
  ) {
    throw new Error("live T3 backend requires exact T3_TERMINAL_T3_TENANT_DID and T3_TERMINAL_T3_ORG_DID");
  }
  if (!onboarding.vaultContract.trim()) {
    throw new Error("live T3 backend requires T3_TERMINAL_T3_VAULT_CONTRACT");
  }
  if (!onboarding.vaultVersion.trim()) {
    throw new Error("live T3 backend requires T3_TERMINAL_T3_VAULT_VERSION");
  }
  if (onboarding.agentCheckReserveBaseUnits < LIVE_MIN_AGENT_CHECK_RESERVE_BASE_UNITS) {
    throw new Error(
      `live T3 backend requires T3_TERMINAL_AGENT_CHECK_RESERVE_BASE_UNITS >= ${LIVE_MIN_AGENT_CHECK_RESERVE_BASE_UNITS}`
    );
  }
  if (!onboarding.protectedAgentDids.includes("did:t3n:eca1ee1a5bfaaf2772361b0ba01507af05d255f6")) {
    throw new Error("live T3 backend must protect the existing verifier agent DID");
  }
}

/**
 * Production cookies are always Secure. Any attempt to disable Secure in
 * production fails closed. Local HTTP development must opt in with
 * T3_TERMINAL_ALLOW_INSECURE_COOKIES=1 (or T3_TERMINAL_COOKIE_SECURE=0) outside
 * production.
 */
export function resolveCookieSecure(input: {
  environment: string;
  override?: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const env = input.env ?? process.env;
  const production = env.NODE_ENV === "production" || input.environment === "production";
  const raw = env.T3_TERMINAL_COOKIE_SECURE?.trim().toLowerCase();
  const allowFlag = env.T3_TERMINAL_ALLOW_INSECURE_COOKIES?.trim().toLowerCase();
  const insecureEnv = raw === "0" || raw === "false" || allowFlag === "1" || allowFlag === "true";
  if (production) {
    if (input.override === false || (input.override === undefined && insecureEnv)) {
      throw new Error(
        "Secure cookies are required in production; refusing to disable Secure cookies"
      );
    }
    return true;
  }
  if (input.override !== undefined) return input.override;
  if (raw === "1" || raw === "true") return true;
  if (insecureEnv) return false;
  // Safe default. Local HTTP development must opt in explicitly.
  return true;
}

function normalizeEnvironment(raw: string | undefined): string {
  const value = (raw ?? "local-test").trim().toLowerCase();
  if (value === "production" || value === "demo" || value === "audit") return value;
  return "local-test";
}

function clientIp(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
    if (forwarded) return forwarded;
    const realIp = c.req.header("x-real-ip")?.trim();
    if (realIp) return realIp;
  }
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress ?? "local";
}

function envList(key: string, fallback: string[]): string[] {
  const raw = process.env[key]?.trim();
  if (!raw) return fallback;
  return raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function envNumber(key: string, fallback: number): number {
  const parsed = Number(process.env[key]);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function isPreset(value: string): value is PresetName {
  return PRESETS.includes(value as PresetName);
}

const runLocks = new Map<string, Promise<unknown>>();

function withRunLock<T>(userId: string, operation: () => Promise<T>): Promise<T> {
  const previous = runLocks.get(userId) ?? Promise.resolve();
  const next = previous.then(operation, operation);
  const settled = next.catch(() => undefined);
  runLocks.set(userId, settled);
  void settled.then(() => {
    if (runLocks.get(userId) === settled) runLocks.delete(userId);
  });
  return next;
}

async function startDemoServer() {
  loadDotEnvIntoProcess();
  const port = Number(process.env.T3_TERMINAL_DEMO_API_PORT ?? 8788);
  let services: LocalDemoServices | undefined;
  let servicesPromise: Promise<LocalDemoServices> | undefined;
  const app = createDemoApp({
    getServices: () => {
      servicesPromise ??= startLocalDemoServices()
        .then((started) => {
          services = started;
          return started;
        })
        .catch((error: unknown) => {
          servicesPromise = undefined;
          throw error;
        });
      return servicesPromise;
    }
  });
  const server = serve({ fetch: app.fetch, port });
  console.error(`demo api listening on http://localhost:${port}`);

  const shutdown = async (code: number) => {
    await services?.stop();
    server.close();
    process.exit(code);
  };
  process.once("SIGINT", () => void shutdown(0));
  process.once("SIGTERM", () => void shutdown(0));
}

const isMain = Boolean(
  process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])
);
if (isMain) void startDemoServer();

export type { PublicAgent };
