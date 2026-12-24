// Chainlink Confidential AI Attester client.
//
// Submits a delivery-adjudication prompt to the Confidential AI inference API
// (a verifiable LLM running inside an AWS Nitro Enclave), polls for the result,
// and parses a structured verdict. The returned inference id + model + raw
// output are committed into the on-chain attestation so the verdict is
// traceable to a genuine confidential inference.

export const DEFAULT_CONFIDENTIAL_AI_URL = "https://confidential-ai-dev-preview.cldev.cloud";
export const DEFAULT_CONFIDENTIAL_AI_MODEL = "gemma4";

const SYSTEM_PROMPT =
  "You are a strict, impartial delivery adjudicator for a payment escrow. " +
  "You are given a buyer SPEC (what was paid for) and a seller RESPONSE (what was delivered). " +
  "Decide whether the RESPONSE genuinely satisfies the SPEC. Be skeptical of empty, " +
  "truncated, error, or off-topic responses. " +
  'Reply with strict JSON only and nothing else: {"deliveredOk": boolean, "reason": string}.';

export type ConfidentialAiVerdict = {
  deliveredOk: boolean;
  reason: string;
  inferenceId: string;
  model: string;
  raw: string;
};

export type ConfidentialAiOptions = {
  baseUrl: string;
  apiKey: string;
  model: string;
  spec: unknown;
  response: unknown;
  paymentId: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  fetchImpl?: typeof fetch;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function confidentialAiVerdict(options: ConfidentialAiOptions): Promise<ConfidentialAiVerdict> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl.replace(/\/$/, "");
  const timeoutMs = options.timeoutMs ?? 120_000;
  const pollIntervalMs = options.pollIntervalMs ?? 2_000;
  const deadline = Date.now() + timeoutMs;

  const submit = await fetchImpl(`${baseUrl}/v1/inference`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: options.model,
      system_prompt: SYSTEM_PROMPT,
      prompt: buildPrompt(options.spec, options.response)
    })
  });
  if (!submit.ok) {
    throw new Error(`confidential AI submit failed ${submit.status}: ${await safeText(submit)}`);
  }
  const submitted = (await submit.json()) as { id?: string };
  if (!submitted.id) throw new Error("confidential AI submit returned no id");
  const id = submitted.id;

  while (Date.now() < deadline) {
    const poll = await fetchImpl(`${baseUrl}/v1/inference/${id}`, {
      headers: { Authorization: `Bearer ${options.apiKey}` }
    });
    if (!poll.ok) {
      throw new Error(`confidential AI poll failed ${poll.status}: ${await safeText(poll)}`);
    }
    const result = (await poll.json()) as { status?: string; output?: string };
    if (result.status === "completed") {
      const parsed = parseVerdictOutput(result.output ?? "");
      return { ...parsed, inferenceId: id, model: options.model, raw: result.output ?? "" };
    }
    if (result.status === "failed") {
      throw new Error(`confidential AI inference ${id} failed`);
    }
    await sleep(pollIntervalMs);
  }

  throw new Error(`confidential AI inference ${id} timed out after ${timeoutMs}ms`);
}

function buildPrompt(spec: unknown, response: unknown): string {
  return [
    "SPEC (what the buyer paid for):",
    stringify(spec),
    "",
    "RESPONSE (what the seller delivered):",
    stringify(response),
    "",
    "Did the RESPONSE satisfy the SPEC? Reply with JSON only."
  ].join("\n");
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function parseVerdictOutput(output: string): { deliveredOk: boolean; reason: string } {
  const cleaned = output.replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const obj = JSON.parse(cleaned.slice(start, end + 1)) as {
        deliveredOk?: unknown;
        reason?: unknown;
      };
      if (typeof obj.deliveredOk === "boolean") {
        return {
          deliveredOk: obj.deliveredOk,
          reason: typeof obj.reason === "string" ? obj.reason : ""
        };
      }
    } catch {
      // fall through to heuristic parse
    }
  }
  // Fallback: infer from the text if the model did not return clean JSON.
  const text = cleaned.toLowerCase();
  const deliveredOk = /\b(true|delivered|satisfi|meets|fulfil)/.test(text) && !/\bfalse\b/.test(text);
  return { deliveredOk, reason: cleaned.slice(0, 280) };
}

async function safeText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 280);
  } catch {
    return "<no body>";
  }
}
