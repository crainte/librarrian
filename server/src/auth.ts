import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { db } from "./db.ts";
import { logEvent } from "./events.ts";

/**
 * One shared password for the whole app, or no password at all when something in front of it
 * (a reverse proxy with its own login) already guards it. Stored in the settings table, never in the environment.
 *
 *   auth.mode   absent = not chosen yet (setup screen), "password", or "none"
 *   auth.hash   scrypt hash of the password ("salt:hash", hex)
 */
export type AuthMode = "setup" | "password" | "none";

const COOKIE = "librarrian_session";
const MAX_AGE_S = 30 * 24 * 3600;
const MIN_PASSWORD = 8;

db.exec(`
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  last_seen  TEXT NOT NULL,
  expires_at TEXT NOT NULL
);`);

const getSetting = db.prepare("SELECT value FROM settings WHERE key = ?");
const putSetting = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value");
const delSetting = db.prepare("DELETE FROM settings WHERE key = ?");
const setting = (k: string): string | null => {
  const r = getSetting.get(k);
  return r ? String(r.value) : null;
};

export function authMode(): AuthMode {
  const m = setting("auth.mode");
  if (m === "password" && setting("auth.hash")) return "password";
  return m === "none" ? "none" : "setup";
}

// ---- passwords ----

function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${scryptSync(pw, salt, 64).toString("hex")}`;
}

function passwordMatches(pw: string): boolean {
  const stored = setting("auth.hash");
  if (!stored) return false;
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const want = Buffer.from(hash, "hex");
  const got = scryptSync(pw, Buffer.from(salt, "hex"), want.length);
  return timingSafeEqual(want, got);
}

// ---- sessions ----

const digest = (token: string) => createHash("sha256").update(token).digest("hex");

function startSession(c: Context): void {
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  db.prepare("INSERT INTO sessions (token_hash, created_at, last_seen, expires_at) VALUES (?, ?, ?, ?)")
    .run(digest(token), now.toISOString(), now.toISOString(), new Date(now.getTime() + MAX_AGE_S * 1000).toISOString());
  setCookie(c, COOKIE, token, {
    httpOnly: true, sameSite: "Lax", path: "/", maxAge: MAX_AGE_S,
    secure: new URL(c.req.url).protocol === "https:" || c.req.header("x-forwarded-proto") === "https",
  });
}

function sessionValid(c: Context): boolean {
  const token = getCookie(c, COOKIE);
  if (!token) return false;
  const h = digest(token);
  const row = db.prepare("SELECT expires_at, last_seen FROM sessions WHERE token_hash = ?").get(h);
  if (!row) return false;
  const now = Date.now();
  if (new Date(String(row.expires_at)).getTime() < now) {
    db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(h);
    return false;
  }
  // Slide the expiry, but not on every request.
  if (now - new Date(String(row.last_seen)).getTime() > 3600_000) {
    db.prepare("UPDATE sessions SET last_seen = ?, expires_at = ? WHERE token_hash = ?")
      .run(new Date(now).toISOString(), new Date(now + MAX_AGE_S * 1000).toISOString(), h);
  }
  return true;
}

function endSession(c: Context): void {
  const token = getCookie(c, COOKIE);
  if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(digest(token));
  deleteCookie(c, COOKIE, { path: "/" });
}

/** Drop every session except the current one, e.g. after a password change. */
function endOtherSessions(c: Context): void {
  const token = getCookie(c, COOKIE);
  db.prepare("DELETE FROM sessions WHERE token_hash != ?").run(token ? digest(token) : "");
}

// ---- brute-force slowdown (one user, so one global counter) ----

let failures = 0;
let lockedUntil = 0;

function lockRemaining(): number {
  return Math.max(0, Math.ceil((lockedUntil - Date.now()) / 1000));
}

function recordFailure(): void {
  failures += 1;
  if (failures >= 5) lockedUntil = Date.now() + Math.min(15 * 60, 15 * 2 ** (failures - 5)) * 1000;
}

// ---- middleware ----

/** Paths that must work without a session: the login flow itself, the health probe and the arr webhooks (own secret). */
const OPEN = [/^\/api\/auth\//, /^\/api\/health$/, /^\/api\/hooks\//];

/** Refuses cross-site writes (a second line behind SameSite=Lax) and anything without a session when a password is set. */
export const guard: MiddlewareHandler = async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (!path.startsWith("/api/")) return next();
  if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
    const origin = c.req.header("origin");
    if (origin && !/^\/api\/hooks\//.test(path)) {
      let host = "";
      try { host = new URL(origin).host; } catch { /* a malformed Origin is refused below */ }
      // Behind a proxy the Host header may be the upstream's, so the forwarded one counts too.
      const seen = [c.req.header("host"), c.req.header("x-forwarded-host")?.split(",")[0]?.trim()].filter((h): h is string => !!h);
      if (!seen.includes(host)) return c.json({ error: `Cross-site request refused: the page is at "${host}" but the server was reached as "${seen.join('" / "')}". If a proxy sits in between, have it pass the original Host or X-Forwarded-Host.` }, 403);
    }
  }
  if (OPEN.some((r) => r.test(path))) return next();
  const mode = authMode();
  if (mode === "none") return next();
  if (mode === "setup") return c.json({ error: "Choose how Librarrian is protected first", code: "setup" }, 401);
  if (!sessionValid(c)) return c.json({ error: "Sign in required", code: "login" }, 401);
  return next();
};

// ---- route handlers ----

const bad = (c: Context, error: string, status: 400 | 401 | 403 | 409 | 429 = 400) => c.json({ error }, status);

const checkNew = (pw: unknown): string | null =>
  typeof pw !== "string" || pw.length < MIN_PASSWORD ? `Use at least ${MIN_PASSWORD} characters.` : pw.length > 200 ? "That password is too long." : null;

export const status = (c: Context) => {
  const mode = authMode();
  return c.json({ mode, authed: mode === "none" || (mode === "password" && sessionValid(c)) });
};

/** First run: pick a password, or turn the login off because a reverse proxy handles it. */
export async function setup(c: Context) {
  if (authMode() !== "setup") return bad(c, "Already set up.", 409);
  const b = await c.req.json<{ password?: string; disable?: boolean }>();
  if (b.disable) {
    putSetting.run("auth.mode", "none");
    logEvent("rule", "Sign-in turned off", { detail: "Chosen at first run: access is controlled by something else, such as a reverse proxy.", status: "info" });
    return c.json({ mode: "none", authed: true });
  }
  const problem = checkNew(b.password);
  if (problem) return bad(c, problem);
  putSetting.run("auth.hash", hashPassword(String(b.password)));
  putSetting.run("auth.mode", "password");
  startSession(c);
  logEvent("rule", "Password set", { detail: "Chosen at first run.", status: "info" });
  return c.json({ mode: "password", authed: true });
}

export async function login(c: Context) {
  if (authMode() !== "password") return bad(c, "Sign-in is not enabled.", 409);
  const wait = lockRemaining();
  if (wait > 0) return bad(c, `Too many attempts. Try again in ${wait}s.`, 429);
  const b = await c.req.json<{ password?: string }>();
  if (typeof b.password !== "string" || !passwordMatches(b.password)) {
    recordFailure();
    return bad(c, "Wrong password.", 401);
  }
  failures = 0;
  startSession(c);
  return c.json({ mode: "password", authed: true });
}

export function logout(c: Context) {
  endSession(c);
  return c.json({ ok: true });
}

/** Everything below needs the current state to be authorised: a live session, or no password at all. */
const allowed = (c: Context) => authMode() === "none" || sessionValid(c);

export async function changePassword(c: Context) {
  if (authMode() !== "password" || !allowed(c)) return bad(c, "Sign in required", 401);
  const wait = lockRemaining();
  if (wait > 0) return bad(c, `Too many attempts. Try again in ${wait}s.`, 429);
  const b = await c.req.json<{ current?: string; next?: string }>();
  if (typeof b.current !== "string" || !passwordMatches(b.current)) {
    recordFailure();
    return bad(c, "The current password is wrong.", 403);
  }
  const problem = checkNew(b.next);
  if (problem) return bad(c, problem);
  putSetting.run("auth.hash", hashPassword(String(b.next)));
  endOtherSessions(c);
  failures = 0;
  logEvent("rule", "Password changed", { detail: "Other signed-in browsers were signed out.", status: "info" });
  return c.json({ ok: true });
}

/** Turn the login off (the current password is required). Existing sessions are cleared. */
export async function disableAuth(c: Context) {
  if (authMode() !== "password" || !allowed(c)) return bad(c, "Sign in required", 401);
  const wait = lockRemaining();
  if (wait > 0) return bad(c, `Too many attempts. Try again in ${wait}s.`, 429);
  const b = await c.req.json<{ password?: string }>();
  if (typeof b.password !== "string" || !passwordMatches(b.password)) {
    recordFailure();
    return bad(c, "Wrong password.", 403);
  }
  failures = 0;
  putSetting.run("auth.mode", "none");
  delSetting.run("auth.hash");
  db.exec("DELETE FROM sessions");
  deleteCookie(c, COOKIE, { path: "/" });
  logEvent("rule", "Sign-in turned off", { detail: "Anyone who can reach this address can use Librarrian. Make sure something else protects it.", status: "info" });
  return c.json({ mode: "none", authed: true });
}

/** Turn the login back on by choosing a password. */
export async function enableAuth(c: Context) {
  if (authMode() !== "none") return bad(c, "Sign-in is already on.", 409);
  const b = await c.req.json<{ password?: string }>();
  const problem = checkNew(b.password);
  if (problem) return bad(c, problem);
  putSetting.run("auth.hash", hashPassword(String(b.password)));
  putSetting.run("auth.mode", "password");
  startSession(c);
  logEvent("rule", "Sign-in turned on", { detail: "A password is now required.", status: "info" });
  return c.json({ mode: "password", authed: true });
}
