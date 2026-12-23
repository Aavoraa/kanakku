import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { many, maybeOne, one, type Db, type Database } from '../db/client';
import { AppError, invalid } from '../lib/errors';
import { isValidGstin, gstinState, STATES } from '../lib/gstin';
import { fyStart, isIsoDate, todayIST } from '../lib/dates';
import { createCompany } from '../ledger/masters';
import { seedDemo, DEMO_COMPANY_NAME } from '../db/demo';
import { config } from '../config';
import { acceptInvites, assertEmailAllowed, emailAllowed, hasInvite } from './members';

const scrypt = promisify(crypto.scrypt) as (pw: string, salt: Buffer, keylen: number, opts: crypto.ScryptOptions) => Promise<Buffer>;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
export const SESSION_COOKIE = 'kannaku_session';
export const SESSION_DAYS = 30;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface User { id: string; email: string; name: string; phone: string | null }
export interface Membership { id: string; name: string; gstin: string | null; stateCode: string; role: string }

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, saltB64, hashB64] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hashB64, 'base64');
  const got = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export async function createSession(db: Db, userId: string, userAgent: string | null): Promise<{ token: string; expires: Date }> {
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5);
  await db.query(`INSERT INTO user_sessions (token_hash, user_id, expires_at, user_agent) VALUES ($1,$2,$3,$4)`,
    [sha256(token), userId, expires.toISOString(), userAgent?.slice(0, 300) ?? null]);
  return { token, expires };
}

export async function userForToken(db: Db, token: string | null): Promise<User | null> {
  if (!token) return null;
  const user = await maybeOne<User>(db,
    `SELECT u.id, u.email, u.name, u.phone FROM user_sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`, [sha256(token)]);
  // Taking an email off a private site's list (or removing an invited person) ends its access at once.
  if (user && !(await emailAllowed(db, user.email))) return null;
  return user;
}

export async function endSession(db: Db, token: string | null) {
  if (token) await db.query(`DELETE FROM user_sessions WHERE token_hash = $1`, [sha256(token)]);
}

export async function purgeExpiredSessions(db: Db) {
  await db.query(`DELETE FROM user_sessions WHERE expires_at <= now()`);
}

/**
 * The installation's administrator: the first account created on this server. Settings that affect every
 * company here (the AI key, whole-database backups) are theirs alone, since anyone who signs up owns their own company.
 * The demo has no administrator: its first account is the shared demo login, and a backup holds every visitor's data.
 */
export async function isAdmin(db: Db, userId: string): Promise<boolean> {
  if (config.demo) return false;
  // A private site names its administrator: the first allowed email, whoever signed up first.
  if (config.allowedEmails.length) {
    const u = await maybeOne<{ email: string }>(db, `SELECT email FROM users WHERE id = $1`, [userId]);
    return u?.email === config.allowedEmails[0];
  }
  const first = await maybeOne<{ id: string }>(db, `SELECT id FROM users ORDER BY created_at, id LIMIT 1`);
  return first?.id === userId;
}

export async function memberships(db: Db, userId: string): Promise<Membership[]> {
  return many<Membership>(db,
    `SELECT c.id, c.name, c.gstin, c.state_code AS "stateCode", m.role
       FROM company_members m JOIN companies c ON c.id = m.company_id
      WHERE m.user_id = $1 ORDER BY c.created_at`, [userId]);
}

export async function isMember(db: Db, userId: string, companyId: string): Promise<boolean> {
  return Boolean(await maybeOne(db, `SELECT 1 FROM company_members WHERE user_id = $1 AND company_id = $2`, [userId, companyId]));
}

// ---------- Brute-force protection (per email, in memory) ----------
const failures = new Map<string, { count: number; until: number }>();
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60_000;

/** The demo login's password is public, so wrong guesses must not lock every visitor out of it. */
export const isDemoLogin = (email: string) => email === config.demoLogin?.email;

function checkLock(email: string) {
  if (isDemoLogin(email)) return;
  const f = failures.get(email);
  if (f && f.count >= MAX_FAILURES && f.until > Date.now()) {
    const mins = Math.ceil((f.until - Date.now()) / 60_000);
    throw new AppError('LOCKED', 429, `Too many wrong passwords. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`);
  }
}
function noteFailure(email: string) {
  // Keep the map from growing without bound when someone tries many different emails.
  if (failures.size > 10_000) for (const [k, v] of failures) if (v.until <= Date.now()) failures.delete(k);
  const f = failures.get(email);
  const count = f && f.until > Date.now() ? f.count + 1 : 1;
  failures.set(email, { count, until: Date.now() + LOCK_MS });
}

export interface CompanyDetails { name: string; gstin?: string | null; stateCode?: string | null; booksFrom?: string | null }

export function validateCompany(c: CompanyDetails | undefined): { name: string; gstin: string | null; stateCode: string; booksFrom: string } {
  if (!c || typeof c.name !== 'string' || !c.name.trim()) throw invalid('Enter your business name');
  if (c.gstin && typeof c.gstin !== 'string') throw invalid('That GSTIN is not valid. Check it, or leave it empty if you are not registered.');
  const gstin = c.gstin?.trim().toUpperCase() || null;
  if (gstin && !isValidGstin(gstin)) throw invalid('That GSTIN is not valid. Check it, or leave it empty if you are not registered.');
  const stateCode = gstin ? gstinState(gstin) : c.stateCode ?? '';
  if (!STATES[stateCode]) throw invalid('Choose the state your business is registered in');
  const booksFrom = c.booksFrom || fyStart(todayIST());
  if (!isIsoDate(booksFrom)) throw invalid('Books start date is not valid');
  return { name: c.name.trim().slice(0, 120), gstin, stateCode, booksFrom };
}

export interface SignupInput {
  name: string;
  email: string;
  phone?: string | null;
  password: string;
  company?: CompanyDetails;
  demo?: boolean;
}

/** Creates the account and its first company. The first account on a server also takes over books created before accounts existed. */
/** On a private site only the listed emails may sign up or log in (removing one from the list locks that account out). */
export function assertAllowed(email: string) {
  if (config.allowedEmails.length && !config.allowedEmails.includes(email)) {
    throw new AppError('NOT_ALLOWED', 403, 'This is a private site. Ask the administrator to add your email address.');
  }
}

export async function signup(db: Database, s: SignupInput): Promise<{ user: User; companyId: string }> {
  // The body is JSON from anyone: a number or object where text belongs is a 422, not a crash on .trim().
  const email = typeof s.email === 'string' ? s.email.trim().toLowerCase() : '';
  if (typeof s.name !== 'string' || !s.name.trim()) throw invalid('Enter your name');
  if (!EMAIL_RE.test(email)) throw invalid('Enter a valid email address');
  await assertEmailAllowed(db, email);
  if (typeof s.password !== 'string' || s.password.length < 8) throw invalid('Password must be at least 8 characters');
  if (s.phone && (typeof s.phone !== 'string' || !/^[+\d][\d\s-]{6,16}$/.test(s.phone.trim()))) throw invalid('Mobile number is not valid');
  // Someone invited into a business may sign up without one of their own.
  const company = s.company || !(await hasInvite(db, email)) ? validateCompany(s.company) : null;
  if (await maybeOne(db, `SELECT 1 FROM users WHERE email = $1`, [email])) {
    throw new AppError('EMAIL_TAKEN', 409, 'An account with this email already exists. Log in instead.');
  }

  const passwordHash = await hashPassword(s.password);
  const isFirstUser = !(await maybeOne(db, `SELECT 1 FROM users LIMIT 1`));
  const user = await one<User>(db,
    `INSERT INTO users (email, name, phone, password_hash) VALUES ($1,$2,$3,$4) RETURNING id, email, name, phone`,
    [email, s.name.trim().slice(0, 120), s.phone?.trim() || null, passwordHash]);

  if (isFirstUser) {
    // Books created before sign-in existed (e.g. the old demo) belong to the first account.
    await db.query(
      `INSERT INTO company_members (company_id, user_id, role)
       SELECT c.id, $1, 'OWNER' FROM companies c WHERE NOT EXISTS (SELECT 1 FROM company_members m WHERE m.company_id = c.id)`, [user.id]);
  }
  const created = company ? await addCompany(db, user.id, company) : null;
  await acceptInvites(db, user.id, email);
  if (s.demo && company) await addDemo(db, user.id);
  const first = created ?? await one<{ id: string }>(db, `SELECT company_id AS id FROM company_members WHERE user_id = $1 ORDER BY created_at LIMIT 1`, [user.id]);
  return { user, companyId: first.id };
}

export async function addCompany(db: Database, userId: string, details: CompanyDetails) {
  const c = validateCompany(details);
  const id = await createCompany(db, c);
  await db.query(`INSERT INTO company_members (company_id, user_id, role) VALUES ($1,$2,'OWNER')`, [id, userId]);
  return { id };
}

/** Adds the sample company, unless this user already has it. */
export async function addDemo(db: Database, userId: string) {
  const has = await maybeOne(db,
    `SELECT 1 FROM company_members m JOIN companies c ON c.id = m.company_id WHERE m.user_id = $1 AND c.name = $2`, [userId, DEMO_COMPANY_NAME]);
  if (has) return;
  const id = await seedDemo(db);
  await db.query(`INSERT INTO company_members (company_id, user_id, role) VALUES ($1,$2,'OWNER')`, [id, userId]);
}

/**
 * Creates the demo's shared login, owning the sample company, unless it exists. Servers starting together on the
 * demo's shared database can both try: only the one whose insert lands seeds the company.
 */
export async function createDemoLogin(db: Database, demoLogin: { email: string; password: string }) {
  if (await maybeOne(db, `SELECT 1 FROM users WHERE email = $1`, [demoLogin.email])) return;
  const user = await maybeOne<{ id: string }>(db,
    `INSERT INTO users (email, name, password_hash) VALUES ($1, 'Demo user', $2) ON CONFLICT (email) DO NOTHING RETURNING id`,
    [demoLogin.email, await hashPassword(demoLogin.password)]);
  if (!user) return;
  await addDemo(db, user.id);
}

export async function login(db: Db, emailRaw: unknown, password: unknown): Promise<User> {
  const email = typeof emailRaw === 'string' ? emailRaw.trim().toLowerCase() : '';
  checkLock(email);
  await assertEmailAllowed(db, email);
  const row = await maybeOne<User & { password_hash: string }>(db,
    `SELECT id, email, name, phone, password_hash FROM users WHERE email = $1`, [email]);
  // Same message whether the email or the password was wrong.
  if (!row || typeof password !== 'string' || !(await verifyPassword(password, row.password_hash))) {
    noteFailure(email);
    throw new AppError('BAD_LOGIN', 401, 'Email or password is incorrect.');
  }
  failures.delete(email);
  await acceptInvites(db, row.id, row.email);
  await db.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [row.id]);
  await db.query(`DELETE FROM user_sessions WHERE user_id = $1 AND expires_at <= now()`, [row.id]);
  return { id: row.id, email: row.email, name: row.name, phone: row.phone };
}

// ---------- Own account: profile, password, sessions ----------

/** Checks the signed-in user's current password before a sensitive change, with the same lock-out as login. */
export async function confirmPassword(db: Db, userId: string, password: unknown) {
  const row = await one<{ email: string; password_hash: string }>(db, `SELECT email, password_hash FROM users WHERE id = $1`, [userId]);
  checkLock(row.email);
  if (typeof password !== 'string' || !(await verifyPassword(password, row.password_hash))) {
    noteFailure(row.email);
    throw new AppError('BAD_PASSWORD', 403, 'Your current password is not correct.');
  }
  failures.delete(row.email);
  return row;
}

export interface ProfilePatch { name?: string; phone?: string | null; email?: string; currentPassword?: string }

/** Name and mobile change freely; a new email (the login) needs the current password. */
export async function updateProfile(db: Db, userId: string, p: ProfilePatch): Promise<User> {
  const cur = await one<User>(db, `SELECT id, email, name, phone FROM users WHERE id = $1`, [userId]);
  const name = p.name === undefined ? cur.name : String(p.name).trim();
  if (!name) throw invalid('Enter your name');
  const phone = p.phone === undefined ? cur.phone : (p.phone ?? '').trim() || null;
  if (phone && !/^[+\d][\d\s-]{6,16}$/.test(phone)) throw invalid('Mobile number is not valid');
  const email = p.email === undefined ? cur.email : String(p.email).trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw invalid('Enter a valid email address');
  if (email !== cur.email) {
    // On a private site the new email must be listed too, and no one may take over the administrator's address.
    await assertEmailAllowed(db, email);
    if (config.allowedEmails.length && email === config.allowedEmails[0]) {
      throw new AppError('ADMIN_EMAIL', 403, "That is the administrator's email address. Use your own.");
    }
    await confirmPassword(db, userId, p.currentPassword);
    if (await maybeOne(db, `SELECT 1 FROM users WHERE email = $1 AND id <> $2`, [email, userId])) {
      throw new AppError('EMAIL_TAKEN', 409, 'Another account already uses this email.');
    }
  }
  return one<User>(db,
    `UPDATE users SET name = $2, phone = $3, email = $4 WHERE id = $1 RETURNING id, email, name, phone`,
    [userId, name.slice(0, 120), phone, email]);
}

/** New password after checking the current one. Every other signed-in browser is signed out; this one stays in. */
export async function changePassword(db: Db, userId: string, currentPassword: unknown, newPassword: unknown, keepToken: string | null) {
  await confirmPassword(db, userId, currentPassword);
  if (typeof newPassword !== 'string' || newPassword.length < 8) throw invalid('The new password must be at least 8 characters');
  if (newPassword === currentPassword) throw invalid('The new password is the same as the current one');
  await db.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [userId, await hashPassword(newPassword)]);
  return signOutOthers(db, userId, keepToken);
}

/** Ends every session of this user except the one making the request. Returns how many were ended. */
export async function signOutOthers(db: Db, userId: string, keepToken: string | null): Promise<{ signedOut: number }> {
  const r = await db.query(`DELETE FROM user_sessions WHERE user_id = $1 AND token_hash <> $2`, [userId, keepToken ? sha256(keepToken) : '']);
  return { signedOut: r.affectedRows ?? 0 };
}

export async function listSessions(db: Db, userId: string, currentToken: string | null) {
  const current = currentToken ? sha256(currentToken) : '';
  return (await many<{ token_hash: string; created_at: string; expires_at: string; user_agent: string | null }>(db,
    `SELECT token_hash, created_at::text, expires_at::text, user_agent FROM user_sessions WHERE user_id = $1 AND expires_at > now() ORDER BY created_at DESC`, [userId]))
    .map((s) => ({ signedInAt: s.created_at, expiresAt: s.expires_at, browser: describeAgent(s.user_agent), current: s.token_hash === current }));
}

/** "Chrome on Windows" from a user-agent string, for the list of signed-in browsers. */
function describeAgent(ua: string | null): string {
  if (!ua) return 'Unknown browser';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

export function sessionCookie(token: string, expires: Date, secure: boolean): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Expires=${expires.toUTCString()}${secure ? '; Secure' : ''}`;
}
export const clearCookie = `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
