import { evaluateDelivery, hashResponse, hashSpec } from "@t3-terminal/sdk";
import {
  T3_SETTLEMENT_DISABLED_REASON,
  verifierBackend
} from "@t3-terminal/t3";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { createHash, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { keccak256, toBytes, type Hex } from "viem";
import { z } from "zod";
import {
  confidentialAiVerdict,
  DEFAULT_CONFIDENTIAL_AI_MODEL,
  DEFAULT_CONFIDENTIAL_AI_URL
} from "./confidentialAi.js";

type EvidenceKind = "spec" | "response";

type AiOptions = {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  fallbackToHeuristic: boolean;
};

function resolveAiOptions(override?: Partial<AiOptions>): AiOptions {
  const apiKey = override?.apiKey ?? process.env.CONFIDENTIAL_AI_API_KEY ?? "";
  const enabled =
    override?.enabled ?? (process.env.T3_TERMINAL_AI_ATTESTER === "1" && apiKey.length > 0);
  return {
    enabled,
    apiKey,
    baseUrl: override?.baseUrl ?? process.env.CONFIDENTIAL_AI_URL ?? DEFAULT_CONFIDENTIAL_AI_URL,
    model: override?.model ?? process.env.CONFIDENTIAL_AI_MODEL ?? DEFAULT_CONFIDENTIAL_AI_MODEL,
    timeoutMs: override?.timeoutMs ?? Number(process.env.CONFIDENTIAL_AI_TIMEOUT_MS ?? 120_000),
    fallbackToHeuristic:
      override?.fallbackToHeuristic ?? process.env.CONFIDENTIAL_AI_FALLBACK !== "0"
  };
}

const requestSchema = z.object({
  paymentId: z.string().regex(/^0x[a-fA-F0-9]{64}$/),
  specUri: z.string().url(),
  responseUri: z.string().url(),
  expectedSpecHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/),
  expectedResponseHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/)
});

const paymentIdSchema = z.string().regex(/^0x[a-fA-F0-9]{64}$/);
const here = dirname(fileURLToPath(import.meta.url));
const defaultEvidenceDir = resolve(here, "../.evidence");

export function createAttesterApp(
  options: { evidenceDir?: string; apiKey?: string; ai?: Partial<AiOptions> } = {}
) {
  const evidenceDir = options.evidenceDir ?? process.env.T3_TERMINAL_EVIDENCE_DIR ?? defaultEvidenceDir;
  const apiKey = (options.apiKey ?? process.env.T3_TERMINAL_ATTESTER_API_KEY ?? "").trim();
  const isTest = process.env.NODE_ENV === "test";
  if (!apiKey && !isTest) {
    throw new Error("T3_TERMINAL_ATTESTER_API_KEY is required");
  }
  const ai = resolveAiOptions(options.ai);
  if (ai.enabled) {
    console.error(`attester judging with Chainlink Confidential AI (${ai.model}) at ${ai.baseUrl}`);
  }
  const app = new Hono();

  app.get("/health", (c) => c.json({ ok: true }));

  app.use("*", async (c, next) => {
    if (c.req.path === "/health") return next();
    if (!isAuthorized(c.req.header("authorization"), apiKey)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    return next();
  });

  app.put("/:kind{spec|response}/:paymentId", async (c) => {
    const kind = c.req.param("kind") as EvidenceKind;
    const parsedId = paymentIdSchema.safeParse(c.req.param("paymentId"));
    if (!parsedId.success) return c.json({ error: "invalid payment id" }, 400);
    const parsedBody = await readJsonBody(c);
    if (!parsedBody.ok) return c.json({ error: "malformed JSON" }, 400);
    await writeEvidence(evidenceDir, kind, parsedId.data as Hex, parsedBody.value);
    return c.json({ paymentId: parsedId.data, kind, stored: true });
  });

  app.get("/:kind{spec|response}/:paymentId", async (c) => {
    const kind = c.req.param("kind") as EvidenceKind;
    const parsedId = paymentIdSchema.safeParse(c.req.param("paymentId"));
    if (!parsedId.success) return c.json({ error: "invalid payment id" }, 400);
    try {
      return c.json(await readEvidence(evidenceDir, kind, parsedId.data as Hex));
    } catch (error) {
      if (isNotFound(error)) return c.json({ error: "evidence not found" }, 404);
      return c.json({ error: "evidence read failed" }, 500);
    }
  });

  app.post("/t3-terminal/evaluate", async (c) => {
    if (verifierBackend() === "t3") {
      return c.json(
        {
          error: "t3_settlement_verdicts_disabled",
          reason: T3_SETTLEMENT_DISABLED_REASON
        },
        503
      );
    }

    const parsedBody = await readJsonBody(c);
    if (!parsedBody.ok) return c.json({ error: "malformed JSON" }, 400);
    const parsedRequest = requestSchema.safeParse(parsedBody.value);
    if (!parsedRequest.success) return c.json({ error: "invalid request" }, 400);
    const request = parsedRequest.data;

    let spec: unknown;
    let response: unknown;
    try {
      [spec, response] = await Promise.all([
        loadEvidenceUri(evidenceDir, request.specUri),
        loadEvidenceUri(evidenceDir, request.responseUri)
      ]);
    } catch (error) {
      if (isNotFound(error)) return c.json({ error: "evidence not found" }, 404);
      return c.json({ error: "evidence unavailable" }, 502);
    }

    const heuristic = evaluateDelivery(spec, response);
    const specHash = hashSpec(spec);
    const responseHash = hashResponse(response);
    if (
      specHash.toLowerCase() !== request.expectedSpecHash.toLowerCase() ||
      responseHash.toLowerCase() !== request.expectedResponseHash.toLowerCase()
    ) {
      return c.json(
        {
          error: "evidence hash mismatch",
          specHash,
          responseHash
        },
        422
      );
    }

    const judged = await judgeDelivery(ai, {
      spec,
      response,
      paymentId: request.paymentId,
      heuristic
    });

    const attestation = buildAttestation({
      paymentId: request.paymentId as Hex,
      deliveredOk: judged.deliveredOk,
      specHash,
      responseHash,
      inferenceId: judged.inferenceId
    });

    return c.json({
      deliveredOk: judged.deliveredOk,
      attestation,
      reason: judged.reason,
      engine: judged.engine,
      inferenceId: judged.inferenceId,
      model: judged.model,
      specHash,
      responseHash,
      missingTerms: judged.missingTerms,
      receiptType: "local-unsigned-hash",
      signed: false
    });
  });

  app.onError((error, c) => {
    console.error(`attester error: ${error.message}`);
    return c.json({ error: "internal error" }, 500);
  });

  return app;
}

export async function writeEvidence(
  evidenceDir: string,
  kind: EvidenceKind,
  paymentId: Hex,
  body: unknown
) {
  const path = evidencePath(evidenceDir, kind, paymentId);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(body, null, 2));
}

export async function readEvidence(evidenceDir: string, kind: EvidenceKind, paymentId: Hex) {
  return JSON.parse(await readFile(evidencePath(evidenceDir, kind, paymentId), "utf8")) as unknown;
}

function evidencePath(evidenceDir: string, kind: EvidenceKind, paymentId: Hex) {
  return resolve(evidenceDir, kind, `${paymentId}.json`);
}

function isAuthorized(header: string | undefined, apiKey: string): boolean {
  if (!apiKey || !header) return false;
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  if (!token) return false;
  return timingSafeEqual(sha256(token), sha256(apiKey));
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

async function readJsonBody(
  c: { req: { json: () => Promise<unknown> } }
): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    return { ok: true, value: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

async function fetchJson(uri: string): Promise<unknown> {
  const response = await fetch(uri);
  if (!response.ok) throw new Error(`fetch failed ${response.status}: ${uri}`);
  return response.json();
}

async function loadEvidenceUri(evidenceDir: string, uri: string): Promise<unknown> {
  const url = new URL(uri);
  const [, kind, paymentId] = url.pathname.split("/");
  if (
    (url.hostname === "localhost" || url.hostname === "127.0.0.1") &&
    (kind === "spec" || kind === "response") &&
    paymentId
  ) {
    const parsedId = paymentIdSchema.safeParse(paymentId);
    if (!parsedId.success) throw new Error("invalid payment id");
    return readEvidence(evidenceDir, kind, parsedId.data as Hex);
  }

  return fetchJson(uri);
}

type JudgedDelivery = {
  deliveredOk: boolean;
  reason: string;
  engine: "confidential-ai" | "heuristic";
  inferenceId: string;
  model: string;
  missingTerms: string[];
};

async function judgeDelivery(
  ai: AiOptions,
  input: {
    spec: unknown;
    response: unknown;
    paymentId: string;
    heuristic: ReturnType<typeof evaluateDelivery>;
  }
): Promise<JudgedDelivery> {
  if (!ai.enabled) {
    return {
      deliveredOk: input.heuristic.deliveredOk,
      reason: input.heuristic.notes.join("; "),
      engine: "heuristic",
      inferenceId: "",
      model: "",
      missingTerms: input.heuristic.missingTerms
    };
  }

  try {
    const verdict = await confidentialAiVerdict({
      baseUrl: ai.baseUrl,
      apiKey: ai.apiKey,
      model: ai.model,
      spec: input.spec,
      response: input.response,
      paymentId: input.paymentId,
      timeoutMs: ai.timeoutMs
    });
    console.error(
      `confidential AI verdict for ${input.paymentId}: deliveredOk=${verdict.deliveredOk} (inference ${verdict.inferenceId})`
    );
    return {
      deliveredOk: verdict.deliveredOk,
      reason: verdict.reason,
      engine: "confidential-ai",
      inferenceId: verdict.inferenceId,
      model: verdict.model,
      missingTerms: []
    };
  } catch (error) {
    if (!ai.fallbackToHeuristic) throw error;
    console.error(`confidential AI attester failed, falling back to heuristic: ${String(error)}`);
    return {
      deliveredOk: input.heuristic.deliveredOk,
      reason: `heuristic fallback (confidential AI unavailable): ${input.heuristic.notes.join("; ")}`,
      engine: "heuristic",
      inferenceId: "",
      model: "",
      missingTerms: input.heuristic.missingTerms
    };
  }
}

function buildAttestation(input: {
  paymentId: Hex;
  deliveredOk: boolean;
  specHash: Hex;
  responseHash: Hex;
  inferenceId?: string;
}): Hex {
  return keccak256(toBytes(JSON.stringify(input)));
}

// Compare resolved paths so the entrypoint check also matches on Windows,
// where `file://${argv[1]}` never equals the file:/// import URL.
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const port = Number(process.env.T3_TERMINAL_ATTESTER_PORT ?? 8787);
  serve({ fetch: createAttesterApp().fetch, port });
  console.error(`attester listening on http://localhost:${port}`);
}
