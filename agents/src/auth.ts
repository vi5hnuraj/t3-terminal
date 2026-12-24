import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isAddress, recoverMessageAddress } from "viem";
import { hashToken, safeEqualHex, sha256Hex } from "./crypto.js";
import { getRow, runSql, tx } from "./db.js";

export const SESSION_COOKIE = "t3-terminal_session";

export class AuthError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 429,
    message: string
  ) {
    super(message);
  }
}

export type AuthConfig = {
  domain: string;
  uri: string;
  allowedChainIds: number[];
  nonceTtlMs: number;
  sessionTtlMs: number;
};

export type AuthUser = {
  id: string;
  walletAddress: string;
  createdAt: string;
};

export type VerifiedLogin = AuthUser & {
  chainId: number;
};

type NonceRow = {
  nonce_hash: string;
  wallet_address: string;
  domain: string;
  uri: string;
  chain_id: number;
  message: string;
  issued_at: number;
  expires_at: number;
  used_at: number | null;
};

export function normalizeWallet(address: string): string {
  if (typeof address !== "string" || !isAddress(address)) {
    throw new AuthError(400, "invalid wallet address");
  }
  return address.toLowerCase();
}

export function walletUserId(walletAddress: string): string {
  return sha256Hex(`t3-terminal:wallet:${walletAddress.toLowerCase()}`);
}

export function buildSignInMessage(input: {
  domain: string;
  uri: string;
  address: string;
  chainId: number;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
}): string {
  return [
    `${input.domain} wants you to sign in with your wallet:`,
    input.address,
    "",
    "T3 Terminal verifies that you control this wallet. This is not a claim about who you are.",
    "",
    `URI: ${input.uri}`,
    "Version: 1",
    `Chain ID: ${input.chainId}`,
    `Nonce: ${input.nonce}`,
    `Issued At: ${input.issuedAt}`,
    `Expiration Time: ${input.expiresAt}`
  ].join("\n");
}

export function createNonce(
  db: DatabaseSync,
  input: { address: string; chainId: number; now: number; config: AuthConfig }
): { message: string; nonce: string; expiresAt: string; domain: string; uri: string; chainId: number } {
  const wallet = normalizeWallet(input.address);
  if (!input.config.allowedChainIds.includes(input.chainId)) {
    throw new AuthError(400, "unsupported chain id");
  }
  const nonce = randomBytes(16).toString("hex");
  const issuedAt = new Date(input.now).toISOString();
  const expiresAtMs = input.now + input.config.nonceTtlMs;
  const expiresAt = new Date(expiresAtMs).toISOString();
  const message = buildSignInMessage({
    domain: input.config.domain,
    uri: input.config.uri,
    address: wallet,
    chainId: input.chainId,
    nonce,
    issuedAt,
    expiresAt
  });
  tx(db, () => {
    // Older unused nonces for this wallet are invalidated. This is deliberate:
    // one active challenge per wallet. Limitation: anyone can request a nonce
    // for any wallet and cancel the previous one (griefing only). The caller
    // still cannot sign in without the wallet signature, and requests are
    // rate-limited per IP.
    runSql(
      db,
      "UPDATE auth_nonces SET used_at = ? WHERE wallet_address = ? AND used_at IS NULL",
      input.now,
      wallet
    );
    runSql(
      db,
      "INSERT INTO auth_nonces (nonce_hash, wallet_address, domain, uri, chain_id, message, issued_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
      hashToken(nonce),
      wallet,
      input.config.domain,
      input.config.uri,
      input.chainId,
      message,
      input.now,
      expiresAtMs
    );
    runSql(db, "DELETE FROM auth_nonces WHERE expires_at < ?", input.now - 86_400_000);
  });
  return {
    message,
    nonce,
    expiresAt,
    domain: input.config.domain,
    uri: input.config.uri,
    chainId: input.chainId
  };
}

export async function verifySignature(input: {
  address: string;
  message: string;
  signature: string;
}): Promise<boolean> {
  try {
    const recovered = await recoverMessageAddress({
      message: input.message,
      signature: input.signature as `0x${string}`
    });
    return recovered.toLowerCase() === input.address.toLowerCase();
  } catch {
    return false;
  }
}

export async function verifyLogin(
  db: DatabaseSync,
  input: { address: string; signature: string; now: number; config: AuthConfig }
): Promise<VerifiedLogin> {
  const wallet = normalizeWallet(input.address);
  if (typeof input.signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(input.signature)) {
    throw new AuthError(401, "invalid signature");
  }
  const nonceRow = getRow<NonceRow>(
    db,
    "SELECT * FROM auth_nonces WHERE wallet_address = ? AND used_at IS NULL ORDER BY issued_at DESC LIMIT 1",
    wallet
  );
  if (!nonceRow) throw new AuthError(401, "no active sign-in nonce; request a new nonce");
  if (nonceRow.expires_at <= input.now) {
    throw new AuthError(401, "sign-in nonce expired; request a new nonce");
  }
  // Bind the nonce to the current deployment's domain, URI, and allowed chain.
  if (
    nonceRow.domain !== input.config.domain ||
    nonceRow.uri !== input.config.uri ||
    !input.config.allowedChainIds.includes(nonceRow.chain_id)
  ) {
    throw new AuthError(401, "sign-in nonce is not valid for this origin");
  }
  if (!(await verifySignature({ address: wallet, message: nonceRow.message, signature: input.signature }))) {
    throw new AuthError(401, "signature does not match the wallet address");
  }
  // Single use: the atomic update makes concurrent replays fail.
  const consumed = runSql(
    db,
    "UPDATE auth_nonces SET used_at = ? WHERE nonce_hash = ? AND used_at IS NULL AND expires_at > ?",
    input.now,
    nonceRow.nonce_hash,
    input.now
  );
  if (consumed.changes !== 1) {
    throw new AuthError(401, "sign-in nonce already used");
  }

  const atIso = new Date(input.now).toISOString();
  const userId = walletUserId(wallet);
  tx(db, () => {
    runSql(
      db,
      "INSERT INTO users (id, auth_type, wallet_address, status, created_at, last_login_at) VALUES (?, 'wallet', ?, 'active', ?, ?) ON CONFLICT(wallet_address) DO UPDATE SET last_login_at = excluded.last_login_at",
      userId,
      wallet,
      atIso,
      atIso
    );
  });
  const user = getRow<{ id: string; wallet_address: string; created_at: string }>(
    db,
    "SELECT id, wallet_address, created_at FROM users WHERE wallet_address = ?",
    wallet
  );
  if (!user) throw new AuthError(401, "user not found");
  return {
    id: user.id,
    walletAddress: user.wallet_address,
    createdAt: user.created_at,
    chainId: nonceRow.chain_id
  };
}

export function createSession(
  db: DatabaseSync,
  input: { userId: string; now: number; ttlMs: number; ip?: string; userAgent?: string }
): { token: string; csrfToken: string; expiresAt: number } {
  const token = randomBytes(32).toString("hex");
  const csrfToken = randomBytes(32).toString("hex");
  const expiresAt = input.now + input.ttlMs;
  runSql(
    db,
    "INSERT INTO sessions (token_hash, user_id, csrf_token_hash, created_at, expires_at, revoked_at, last_seen_at, ip_hash, user_agent_hash) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)",
    hashToken(token),
    input.userId,
    hashToken(csrfToken),
    new Date(input.now).toISOString(),
    expiresAt,
    input.now,
    input.ip ? sha256Hex(input.ip) : null,
    input.userAgent ? sha256Hex(input.userAgent) : null
  );
  return { token, csrfToken, expiresAt };
}

export type SessionRecord = {
  tokenHash: string;
  csrfTokenHash: string;
  expiresAt: number;
  user: AuthUser;
};

export function getSession(
  db: DatabaseSync,
  token: string | undefined,
  now: number
): SessionRecord | undefined {
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return undefined;
  const tokenHash = hashToken(token);
  const row = getRow<{
    token_hash: string;
    user_id: string;
    csrf_token_hash: string;
    expires_at: number;
    revoked_at: string | null;
    wallet_address: string;
    created_at: string;
    status: string;
  }>(
    db,
    "SELECT s.token_hash, s.user_id, s.csrf_token_hash, s.expires_at, s.revoked_at, u.wallet_address, u.created_at, u.status FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?",
    tokenHash
  );
  if (!row) return undefined;
  if (row.revoked_at !== null || row.expires_at <= now || row.status !== "active") return undefined;
  if (now - (getRow<{ last_seen_at: number }>(db, "SELECT last_seen_at FROM sessions WHERE token_hash = ?", tokenHash)?.last_seen_at ?? 0) > 60_000) {
    runSql(db, "UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?", now, tokenHash);
  }
  return {
    tokenHash,
    csrfTokenHash: row.csrf_token_hash,
    expiresAt: row.expires_at,
    user: { id: row.user_id, walletAddress: row.wallet_address, createdAt: row.created_at }
  };
}

export function verifyCsrf(session: SessionRecord, csrfToken: string | undefined): void {
  if (!csrfToken) throw new AuthError(403, "csrf token required");
  const candidate = hashToken(csrfToken.trim());
  if (!safeEqualHex(candidate, session.csrfTokenHash)) {
    throw new AuthError(403, "csrf token invalid");
  }
}

export function revokeSession(db: DatabaseSync, tokenHash: string, now: number): void {
  runSql(
    db,
    "UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
    new Date(now).toISOString(),
    tokenHash
  );
}

export function sessionCookie(input: {
  token: string;
  maxAgeSeconds: number;
  secure: boolean;
}): string {
  const parts = [
    `${SESSION_COOKIE}=${input.token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(input.maxAgeSeconds))}`
  ];
  if (input.secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie(secure: boolean): string {
  const parts = [`${SESSION_COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) {
      try {
        return decodeURIComponent(part.slice(index + 1).trim());
      } catch {
        // Malformed cookie encoding is treated as a missing cookie, never a 500.
        return undefined;
      }
    }
  }
  return undefined;
}
