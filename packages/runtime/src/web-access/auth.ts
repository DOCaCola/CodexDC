import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keyLength: number) => Promise<Buffer>;

export const MIN_PASSWORD_LENGTH = 8;
export const SESSION_COOKIE = "codexdc_web_session";
const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const KEY_LENGTH = 32;

export interface PasswordHash {
  salt: string;
  hash: string;
}

export async function hashPassword(password: string): Promise<PasswordHash> {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Use at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, KEY_LENGTH);
  return { salt: salt.toString("base64"), hash: hash.toString("base64") };
}

export async function verifyPassword(password: string, stored: PasswordHash): Promise<boolean> {
  const expected = Buffer.from(stored.hash, "base64");
  const actual = await scryptAsync(password, Buffer.from(stored.salt, "base64"), expected.length);
  return timingSafeEqual(actual, expected);
}

/** Signed-in browsers. Sessions live in memory, so restarting Codex-DC signs everyone out. */
export class SessionStore {
  private readonly expiries = new Map<string, number>();

  create(): string {
    const token = randomBytes(32).toString("hex");
    this.expiries.set(token, Date.now() + SESSION_LIFETIME_MS);
    return token;
  }

  isValid(token: string | undefined): boolean {
    if (token === undefined) return false;
    const expiry = this.expiries.get(token);
    if (expiry === undefined) return false;
    if (expiry > Date.now()) return true;
    this.expiries.delete(token);
    return false;
  }

  clear(): void {
    this.expiries.clear();
  }
}

export function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_LIFETIME_MS / 1000}`;
}

export function sessionToken(cookieHeader: string | undefined): string | undefined {
  for (const part of (cookieHeader ?? "").split(";")) {
    const [name, value] = part.trim().split("=");
    if (name === SESSION_COOKIE) return value;
  }
  return undefined;
}

const FREE_ATTEMPTS = 5;
const FIRST_BLOCK_MS = 30_000;
const MAX_BLOCK_MS = 15 * 60_000;

/** Slows down password guessing per remote address with an exponential lockout. */
export class LoginThrottle {
  private readonly failures = new Map<string, { count: number; blockedUntil: number }>();

  /** Milliseconds until the address may try again. */
  retryAfter(address: string): number {
    return Math.max(0, (this.failures.get(address)?.blockedUntil ?? 0) - Date.now());
  }

  fail(address: string): void {
    const count = (this.failures.get(address)?.count ?? 0) + 1;
    const block = count < FREE_ATTEMPTS ? 0 : Math.min(FIRST_BLOCK_MS * 2 ** (count - FREE_ATTEMPTS), MAX_BLOCK_MS);
    this.failures.set(address, { count, blockedUntil: Date.now() + block });
  }

  succeed(address: string): void {
    this.failures.delete(address);
  }
}
