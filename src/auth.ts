import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { NextFunction, Request, Response } from "express";
import type { DB } from "./db.js";

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const SESSION_DAYS = 14;
export const COOKIE = "wo_session";

export interface User {
  id: string;
  email: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: User;
    }
  }
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, 64);
  return `scrypt$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algo, saltB64, keyB64] = stored.split("$");
  if (algo !== "scrypt" || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, "base64");
  const key = await scryptAsync(password, Buffer.from(saltB64, "base64"), expected.length);
  return timingSafeEqual(key, expected);
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export class Auth {
  constructor(
    private db: DB,
    private opts: { allowSignup: boolean; secureCookies: boolean },
  ) {}

  userCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
  }

  /** Sign-up is open for the very first user, then only if ALLOW_SIGNUP=true. */
  signupOpen(): boolean {
    return this.opts.allowSignup || this.userCount() === 0;
  }

  async signup(email: string, password: string): Promise<User> {
    email = email.trim();
    if (!EMAIL_RE.test(email)) throw new AuthError(400, "Enter a valid email address.");
    if (password.length < 10 || password.length > 200) throw new AuthError(400, "Use a password of at least 10 characters.");
    if (!this.signupOpen()) throw new AuthError(403, "Sign-up is closed on this server.");
    const user = { id: randomUUID(), email };
    try {
      this.db
        .prepare("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)")
        .run(user.id, email, await hashPassword(password), new Date().toISOString());
    } catch {
      throw new AuthError(409, "An account with that email already exists.");
    }
    return user;
  }

  async login(email: string, password: string): Promise<User> {
    const row = this.db.prepare("SELECT id, email, password_hash FROM users WHERE email = ?").get(email.trim()) as
      | { id: string; email: string; password_hash: string }
      | undefined;
    // Hash anyway when the user is unknown, so timing does not reveal which emails exist.
    const ok = row ? await verifyPassword(password, row.password_hash) : (await hashPassword(password), false);
    if (!row || !ok) throw new AuthError(401, "Wrong email or password.");
    return { id: row.id, email: row.email };
  }

  createSession(res: Response, user: User) {
    const token = randomBytes(32).toString("base64url");
    const expires = new Date(Date.now() + SESSION_DAYS * 86400_000);
    this.db
      .prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(sha256(token), user.id, new Date().toISOString(), expires.toISOString());
    res.cookie(COOKIE, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: this.opts.secureCookies,
      expires,
      path: "/",
    });
  }

  destroySession(req: Request, res: Response) {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (token) this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
    res.clearCookie(COOKIE, { path: "/" });
  }

  userFromRequest(req: Request): User | undefined {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (!token) return undefined;
    const row = this.db
      .prepare(
        "SELECT u.id, u.email, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?",
      )
      .get(sha256(token)) as { id: string; email: string; expires_at: string } | undefined;
    if (!row || row.expires_at < new Date().toISOString()) return undefined;
    return { id: row.id, email: row.email };
  }

  /** Attaches req.user when a valid session cookie is present. */
  middleware = (req: Request, _res: Response, next: NextFunction) => {
    req.user = this.userFromRequest(req);
    next();
  };

  pruneExpired() {
    this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(new Date().toISOString());
  }
}

export class AuthError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function requireUser(req: Request, res: Response, next: NextFunction) {
  if (!req.user) return res.status(401).json({ error: "Sign in first." });
  next();
}
