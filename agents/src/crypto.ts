import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const KEY_VERSION = "v1";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function hashToken(value: string): string {
  return sha256Hex(value);
}

export function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function defaultKeyFilePath(): string {
  return process.env.T3_TERMINAL_KEY_ENCRYPTION_KEY_PATH ?? resolve(here, "../.agent-key-secret");
}

function parseKey(raw: string): Buffer {
  const value = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    return Buffer.from(value, "hex");
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.length === 32) return decoded;
  throw new Error("key encryption key must be 32 bytes (64 hex chars or base64)");
}

export function loadEncryptionKey(options: { key?: Buffer | string; keyFilePath?: string } = {}): Buffer {
  if (options.key) {
    return Buffer.isBuffer(options.key) ? options.key : parseKey(options.key);
  }
  const fromEnv = process.env.T3_TERMINAL_KEY_ENCRYPTION_KEY?.trim();
  if (fromEnv) return parseKey(fromEnv);
  if (process.env.NODE_ENV === "production") {
    throw new Error("T3_TERMINAL_KEY_ENCRYPTION_KEY is required in production");
  }
  const path = options.keyFilePath ?? defaultKeyFilePath();
  if (existsSync(path)) {
    return parseKey(readFileSync(path, "utf8"));
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const generated = randomBytes(32).toString("hex");
  writeFileSync(path, `${generated}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return Buffer.from(generated, "hex");
}

export function encryptSecret(plaintext: string, key: Buffer): string {
  if (key.length !== 32) throw new Error("invalid encryption key length");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    KEY_VERSION,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url")
  ].join(":");
}

export function decryptSecret(payload: string, key: Buffer): string {
  if (key.length !== 32) throw new Error("invalid encryption key length");
  const parts = payload.split(":");
  if (parts.length !== 4) throw new Error("invalid secret payload");
  const [version, ivPart, tagPart, dataPart] = parts;
  if (version !== KEY_VERSION || !ivPart || !tagPart || !dataPart) {
    throw new Error("unsupported secret payload");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivPart, "base64url"));
  decipher.setAuthTag(Buffer.from(tagPart, "base64url"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(dataPart, "base64url")),
    decipher.final()
  ]);
  return plaintext.toString("utf8");
}

export function keyVersion(): string {
  return KEY_VERSION;
}
