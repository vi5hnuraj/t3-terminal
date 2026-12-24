import type { Hex } from "viem";

export function evidenceUri(baseUrl: string, kind: "spec" | "response", id: Hex) {
  return `${baseUrl.replace(/\/$/, "")}/${kind}/${id}`;
}
