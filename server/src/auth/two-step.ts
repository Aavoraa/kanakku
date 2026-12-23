import crypto from 'node:crypto';
import { many, maybeOne, one, type Db } from '../db/client';
import { AppError, invalid } from '../lib/errors';
import { confirmPassword, signOutOthers, type User } from './auth';
import { assertEmailAllowed } from './members';
import { matchStep, newSecret, otpauthUri } from './totp';

/**
 * Two-step sign-in: after the password, a 6-digit code from an authenticator app on the person's phone, or one of
 * ten one-time backup codes. Optional per person; turned on and off in My profile.
 */
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const CHALLENGE_MINUTES = 5;
const MAX_TRIES_PER_SIGN_IN = 5;

// ---------- Wrong codes: per account, in memory, never reset by a correct password ----------
// (Resetting on the password would let someone who knows it start a new sign-in after every few guesses.)
const wrongCodes = new Map<string, { count: number; until: number }>();
const MAX_WRONG = 5;
const LOCK_MS = 15 * 60_000;

function checkCodeLock(userId: string) {
  const f = wrongCodes.get(userId);
  if (f && f.count >= MAX_WRONG && f.until > Date.now()) {
    const mins = Math.ceil((f.until - Date.now()) / 60_000);
    throw new AppError('LOCKED', 429, `Too many wrong codes. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`);
  }
}
function noteWrongCode(userId: string) {
  if (wrongCodes.size > 10_000) for (const [k, v] of wrongCodes) if (v.until <= Date.now()) wrongCodes.delete(k);
  const f = wrongCodes.get(userId);
  wrongCodes.set(userId, { count: f && f.until > Date.now() ? f.count + 1 : 1, until: Date.now() + LOCK_MS });
}
/** For tests: forget wrong-code counts. */
export const resetCodeLocks = () => wrongCodes.clear();

// ---------- Backup codes ----------
const CODE_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o, 1/l/i
const normalise = (code: string) => code.toLowerCase().replace(/[\s-]/g, '');
const isBackupShape = (code: string) => /^[a-z0-9]{8}$/.test(normalise(code)) && !/^\d+$/.test(normalise(code));

function makeCode(): string {
  let s = '';
  for (const b of crypto.randomBytes(8)) s += CODE_CHARS[b % CODE_CHARS.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

async function replaceBackupCodes(db: Db, userId: string): Promise<string[]> {
  const codes = Array.from({ length: 10 }, makeCode);
  await db.query(`DELETE FROM user_backup_codes WHERE user_id = $1`, [userId]);
  for (const c of codes) await db.query(`INSERT INTO user_backup_codes (user_id, code_hash) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [userId, sha256(normalise(c))]);
  return codes;
}

/**
 * Checks a code from the app (6 digits) or a backup code, and uses it up. Returns how it matched, or null.
 * The app's code is recorded by its 30-second step, so the same code cannot be used twice.
 */
async function useCode(db: Db, userId: string, codeRaw: unknown): Promise<'app' | 'backup' | null> {
  const code = typeof codeRaw === 'string' ? codeRaw.trim().replace(/\s/g, '') : '';
  const u = await one<{ totp_secret: string | null; totp_last_step: string | null }>(db,
    `SELECT totp_secret, totp_last_step::text FROM users WHERE id = $1`, [userId]);
  if (!u.totp_secret) return null;
  if (/^\d{6}$/.test(code)) {
    const step = matchStep(u.totp_secret, code, u.totp_last_step === null ? null : Number(u.totp_last_step));
    if (step === null) return null;
    // Only one request can move the step forward: a second use of the same code at the same moment fails here.
    const moved = await maybeOne(db, `UPDATE users SET totp_last_step = $2 WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2) RETURNING id`, [userId, step]);
    return moved ? 'app' : null;
  }
  if (isBackupShape(code)) {
    const used = await maybeOne(db,
      `UPDATE user_backup_codes SET used_at = now() WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING user_id`, [userId, sha256(normalise(code))]);
    return used ? 'backup' : null;
  }
  return null;
}

async function backupCodesLeft(db: Db, userId: string): Promise<number> {
  return Number((await one<{ n: string }>(db, `SELECT count(*)::text AS n FROM user_backup_codes WHERE user_id = $1 AND used_at IS NULL`, [userId])).n);
}

export async function hasTwoStep(db: Db, userId: string): Promise<boolean> {
  return Boolean(await maybeOne(db, `SELECT 1 FROM users WHERE id = $1 AND totp_secret IS NOT NULL`, [userId]));
}

// ---------- Signing in ----------

/** After a correct password: a short-lived ticket the browser sends back with the code. No session yet. */
export async function startChallenge(db: Db, userId: string): Promise<string> {
  checkCodeLock(userId);
  const token = crypto.randomBytes(32).toString('base64url');
  await db.query(`DELETE FROM login_challenges WHERE expires_at <= now() OR user_id = $1`, [userId]);
  await db.query(`INSERT INTO login_challenges (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(mins => $3))`,
    [sha256(token), userId, CHALLENGE_MINUTES]);
  return token;
}

/** The second step: the ticket from the password step plus a code. Returns the user to start a session for. */
export async function finishChallenge(db: Db, ticket: unknown, code: unknown): Promise<{ user: User; usedBackup: boolean; backupCodesLeft: number }> {
  const hash = typeof ticket === 'string' && ticket ? sha256(ticket) : '';
  const c = await maybeOne<{ user_id: string; attempts: number }>(db,
    `SELECT user_id, attempts FROM login_challenges WHERE token_hash = $1 AND expires_at > now()`, [hash]);
  if (!c) throw new AppError('SIGN_IN_EXPIRED', 401, 'This sign-in has timed out. Enter your email and password again.');
  checkCodeLock(c.user_id);
  const how = await useCode(db, c.user_id, code);
  if (!how) {
    noteWrongCode(c.user_id);
    if (c.attempts + 1 >= MAX_TRIES_PER_SIGN_IN) {
      await db.query(`DELETE FROM login_challenges WHERE token_hash = $1`, [hash]);
      throw new AppError('SIGN_IN_EXPIRED', 401, 'Too many wrong codes for this sign-in. Enter your email and password again.');
    }
    await db.query(`UPDATE login_challenges SET attempts = attempts + 1 WHERE token_hash = $1`, [hash]);
    throw new AppError('BAD_CODE', 401, 'That code is not right. Use the newest code in the app, and check your phone sets its time automatically.');
  }
  wrongCodes.delete(c.user_id);
  await db.query(`DELETE FROM login_challenges WHERE token_hash = $1`, [hash]);
  const user = await one<User>(db, `SELECT id, email, name, phone FROM users WHERE id = $1`, [c.user_id]);
  await assertEmailAllowed(db, user.email);
  await db.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [user.id]);
  return { user, usedBackup: how === 'backup', backupCodesLeft: await backupCodesLeft(db, user.id) };
}

// ---------- My profile ----------

export async function twoStepStatus(db: Db, userId: string) {
  const u = await one<{ on: boolean; since: string | null }>(db,
    `SELECT totp_secret IS NOT NULL AS on, totp_enabled_at::text AS since FROM users WHERE id = $1`, [userId]);
  return { enabled: u.on, enabledAt: u.since, backupCodesLeft: u.on ? await backupCodesLeft(db, userId) : 0 };
}

/** Step 1 of turning it on: after the password, a new key for the app (as a QR code and as text). Not active yet. */
export async function beginSetup(db: Db, userId: string, password: unknown): Promise<{ secret: string; uri: string }> {
  const me = await confirmPassword(db, userId, password);
  if (await hasTwoStep(db, userId)) throw new AppError('ALREADY_ON', 409, 'Two-step sign-in is already on.');
  const secret = newSecret();
  await db.query(`UPDATE users SET totp_pending = $2 WHERE id = $1`, [userId, secret]);
  return { secret, uri: otpauthUri(me.email, secret) };
}

/**
 * Step 2: the first code from the app proves it was set up right. Then it is on, ten backup codes are made (shown
 * once), and every other browser is signed out, so they must sign in again with a code.
 */
export async function confirmSetup(db: Db, userId: string, code: unknown, keepToken: string | null) {
  const u = await one<{ totp_pending: string | null }>(db, `SELECT totp_pending FROM users WHERE id = $1`, [userId]);
  if (!u.totp_pending) throw new AppError('NO_SETUP', 409, 'Start again: enter your password to get a new QR code.');
  checkCodeLock(userId);
  const clean = typeof code === 'string' ? code.replace(/\s/g, '') : '';
  const step = matchStep(u.totp_pending, clean, null);
  if (step === null) {
    noteWrongCode(userId);
    throw invalid('That code is not right. Type the 6 digits the app shows now for Kannaku AI, and check your phone sets its time automatically.');
  }
  wrongCodes.delete(userId);
  await db.query(
    `UPDATE users SET totp_secret = totp_pending, totp_pending = NULL, totp_last_step = $2, totp_enabled_at = now() WHERE id = $1`, [userId, step]);
  const backupCodes = await replaceBackupCodes(db, userId);
  const { signedOut } = await signOutOthers(db, userId, keepToken);
  return { backupCodes, signedOut };
}

/** New backup codes (the old ones stop working), after the password. */
export async function renewBackupCodes(db: Db, userId: string, password: unknown) {
  await confirmPassword(db, userId, password);
  if (!(await hasTwoStep(db, userId))) throw new AppError('NOT_ON', 409, 'Two-step sign-in is not on.');
  return { backupCodes: await replaceBackupCodes(db, userId) };
}

/** Turning it off needs the password and a current code, so a borrowed signed-in browser alone cannot do it. */
export async function disableTwoStep(db: Db, userId: string, password: unknown, code: unknown) {
  await confirmPassword(db, userId, password);
  checkCodeLock(userId);
  if (!(await useCode(db, userId, code))) {
    noteWrongCode(userId);
    throw invalid('That code is not right. Use the newest code in the app, or one of your backup codes.');
  }
  wrongCodes.delete(userId);
  await clearTwoStep(db, userId);
  return { ok: true };
}

/** Removes two-step sign-in from an account (also used by the administrator's reset command). */
export async function clearTwoStep(db: Db, userId: string) {
  await db.query(`UPDATE users SET totp_secret = NULL, totp_pending = NULL, totp_last_step = NULL, totp_enabled_at = NULL WHERE id = $1`, [userId]);
  await db.query(`DELETE FROM user_backup_codes WHERE user_id = $1`, [userId]);
  await db.query(`DELETE FROM login_challenges WHERE user_id = $1`, [userId]);
}

/** For the reset command: accounts and whether each has it on. */
export async function twoStepAccounts(db: Db) {
  return many<{ email: string; on: boolean }>(db, `SELECT email, totp_secret IS NOT NULL AS on FROM users ORDER BY created_at`);
}
