import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { AdminAuth } from "./schema";

const N = 16384;
const R = 8;
const P = 1;
const LEN = 32;

export const MAX_ATTEMPTS = 5;
export const LOCK_MINUTES = 15;
export const MIN_PASSWORD_LENGTH = 8;

export function hashSecret(secret: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(secret, salt, LEN, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export function verifySecret(secret: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, salt, hash] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(hash, "base64");
  const actual = scryptSync(secret, Buffer.from(salt, "base64"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** XXXX-XXXX-XXXX-XXXX biçiminde, karıştırılması zor karakterlerden oluşan kod. */
export function newRecoveryCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(16);
  let out = "";
  for (let i = 0; i < 16; i++) {
    if (i > 0 && i % 4 === 0) out += "-";
    out += alphabet[bytes[i]! % alphabet.length];
  }
  return out;
}

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/(.{4})(?=.)/g, "$1-");
}

export function isLocked(auth: AdminAuth, now = Date.now()): boolean {
  return !!auth.lockedUntil && Date.parse(auth.lockedUntil) > now;
}

/** Şifreyi dener; sayaç ve kilit durumunu `auth` üzerinde günceller. */
export function attemptLogin(auth: AdminAuth, password: string, now = Date.now()): "ok" | "wrong" | "locked" {
  if (isLocked(auth, now)) return "locked";
  if (verifySecret(password, auth.passwordHash)) {
    auth.failedAttempts = 0;
    auth.lockedUntil = null;
    return "ok";
  }
  auth.failedAttempts += 1;
  if (auth.failedAttempts >= MAX_ATTEMPTS) {
    auth.failedAttempts = 0;
    auth.lockedUntil = new Date(now + LOCK_MINUTES * 60_000).toISOString();
    return "locked";
  }
  return "wrong";
}
