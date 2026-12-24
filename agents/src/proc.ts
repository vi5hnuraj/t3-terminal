import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RUNTIME_ENV_KEYS, buildChildEnv } from "./childEnv.js";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Start a child process with an allowlisted environment. Parent secrets are
 * never inherited. Pass explicit allowlist keys as `inheritKeys` when a child
 * needs non-secret config from the parent.
 */
export function start(
  command: string,
  args: string[],
  env: Record<string, string> = {},
  inheritKeys: readonly string[] = RUNTIME_ENV_KEYS
): ChildProcess {
  const child = spawn(command, args, {
    cwd: repoRoot,
    env: { ...buildChildEnv(process.env, inheritKeys), ...env },
    stdio: ["ignore", "pipe", "pipe"],
    // On Windows pnpm is a .cmd shim, which spawn can only run through a shell.
    // Callers pass fixed arguments, never user input.
    shell: process.platform === "win32" && command === "pnpm"
  });
  child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));
  return child;
}

export async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  if (process.platform === "win32" && child.pid !== undefined) {
    // Killing the shell would orphan the service it started, so end the tree.
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    killer.on("error", () => child.kill());
  } else {
    child.kill("SIGTERM");
  }
  await Promise.race([
    once(child, "exit"),
    sleep(1_500).then(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    })
  ]);
}

export async function isHealthy(url: string): Promise<boolean> {
  try {
    const response = await fetch(url);
    return response.ok;
  } catch {
    return false;
  }
}

export async function waitForHttp(url: string, timeoutMs = 45_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await isHealthy(url)) return;
    await sleep(250);
  }
  throw new Error(`service did not become ready: ${url}`);
}
