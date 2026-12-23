import { many, maybeOne, type Db } from '../db/client';
import { AppError, invalid } from '../lib/errors';
import { config } from '../config';
import type { Role } from './permissions';

/**
 * People in a business: the owner invites someone by email with a role. If they already have an account they are
 * added at once; otherwise the invitation lets that email create an account (even on a private site), and they are
 * added when they sign up or log in. Removing someone revokes the invitation too, which on a private site ends their
 * access everywhere unless they are on the administrator's list of emails.
 */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const STAFF: Role[] = ['ACCOUNTANT', 'DATA_ENTRY', 'VIEWER'];

/** May this email have an account here? (Private site: on the list, or invited and not revoked.) */
export async function emailAllowed(db: Db, email: string): Promise<boolean> {
  if (!config.allowedEmails.length || config.allowedEmails.includes(email)) return true;
  return Boolean(await maybeOne(db, `SELECT 1 FROM company_invites WHERE email = $1 AND revoked_at IS NULL`, [email]));
}

export async function assertEmailAllowed(db: Db, email: string) {
  if (!(await emailAllowed(db, email))) {
    throw new AppError('NOT_ALLOWED', 403, 'This is a private site. Ask the administrator, or the business that uses Kannaku AI, to invite your email address.');
  }
}

export async function hasInvite(db: Db, email: string) {
  return Boolean(await maybeOne(db, `SELECT 1 FROM company_invites WHERE email = $1 AND revoked_at IS NULL AND accepted_at IS NULL`, [email]));
}

/** Adds the signed-in person to every business that invited their email. */
export async function acceptInvites(db: Db, userId: string, email: string) {
  const inv = await many<{ company_id: string; role: Role }>(db, `SELECT company_id, role FROM company_invites WHERE email = $1 AND revoked_at IS NULL AND accepted_at IS NULL`, [email]);
  for (const i of inv) {
    await db.query(`INSERT INTO company_members (company_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT (company_id, user_id) DO NOTHING`, [i.company_id, userId, i.role]);
    await db.query(`UPDATE company_invites SET accepted_at = now() WHERE company_id = $1 AND email = $2`, [i.company_id, email]);
  }
  return inv.length;
}

export async function listMembers(db: Db, companyId: string, meId: string) {
  const members = await many<{ userId: string; name: string; email: string; role: Role; lastLoginAt: string | null }>(db,
    `SELECT u.id AS "userId", u.name, u.email, m.role, u.last_login_at::text AS "lastLoginAt"
       FROM company_members m JOIN users u ON u.id = m.user_id WHERE m.company_id = $1 ORDER BY (m.role = 'OWNER') DESC, u.name`, [companyId]);
  const invites = await many<{ email: string; role: Role; invitedAt: string }>(db,
    `SELECT email, role, invited_at::text AS "invitedAt" FROM company_invites WHERE company_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL ORDER BY invited_at`, [companyId]);
  return { members: members.map((m) => ({ ...m, you: m.userId === meId })), invites };
}

export async function invite(db: Db, companyId: string, emailRaw: unknown, roleRaw: unknown, byUserId: string) {
  const email = typeof emailRaw === 'string' ? emailRaw.trim().toLowerCase() : '';
  if (!EMAIL_RE.test(email)) throw invalid('Enter their email address');
  const role = STAFF.find((r) => r === roleRaw);
  if (!role) throw invalid('Choose Accountant, Data entry or Viewer');
  if (config.demo) throw new AppError('DEMO', 403, 'People cannot be invited on the demo.');
  const user = await maybeOne<{ id: string }>(db, `SELECT id FROM users WHERE email = $1`, [email]);
  if (user && await maybeOne(db, `SELECT 1 FROM company_members WHERE company_id = $1 AND user_id = $2`, [companyId, user.id])) {
    throw new AppError('ALREADY', 409, `${email} is already in this business. Change their role instead.`);
  }
  await db.query(
    `INSERT INTO company_invites (company_id, email, role, invited_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (company_id, email) DO UPDATE SET role = EXCLUDED.role, invited_by = EXCLUDED.invited_by, invited_at = now(), accepted_at = NULL, revoked_at = NULL`,
    [companyId, email, role, byUserId]);
  if (user) await acceptInvites(db, user.id, email);
  return { added: Boolean(user), email, role };
}

async function ownerCount(db: Db, companyId: string) {
  return Number((await maybeOne<{ n: string }>(db, `SELECT count(*)::text AS n FROM company_members WHERE company_id = $1 AND role = 'OWNER'`, [companyId]))?.n ?? 0);
}

export async function changeRole(db: Db, companyId: string, userId: string, roleRaw: unknown, meId: string) {
  const role = (['OWNER', ...STAFF] as Role[]).find((r) => r === roleRaw);
  if (!role) throw invalid('Unknown role');
  const m = await maybeOne<{ role: Role; email: string }>(db,
    `SELECT m.role, u.email FROM company_members m JOIN users u ON u.id = m.user_id WHERE m.company_id = $1 AND m.user_id = $2`, [companyId, userId]);
  if (!m) throw new AppError('NOT_FOUND', 404, 'Not a member of this business');
  if (m.role === 'OWNER' && role !== 'OWNER' && await ownerCount(db, companyId) <= 1) throw invalid('A business needs at least one owner.');
  if (userId === meId && role !== 'OWNER') throw invalid('Ask another owner to change your own role.');
  await db.query(`UPDATE company_members SET role = $3 WHERE company_id = $1 AND user_id = $2`, [companyId, userId, role]);
  if (role !== 'OWNER') await db.query(`UPDATE company_invites SET role = $3 WHERE company_id = $1 AND email = $2`, [companyId, m.email, role]);
  return { ok: true };
}

export async function removeMember(db: Db, companyId: string, userId: string, meId: string) {
  if (userId === meId) throw invalid('You cannot remove yourself.');
  const m = await maybeOne<{ role: Role; email: string }>(db,
    `SELECT m.role, u.email FROM company_members m JOIN users u ON u.id = m.user_id WHERE m.company_id = $1 AND m.user_id = $2`, [companyId, userId]);
  if (!m) throw new AppError('NOT_FOUND', 404, 'Not a member of this business');
  if (m.role === 'OWNER' && await ownerCount(db, companyId) <= 1) throw invalid('A business needs at least one owner.');
  await db.query(`DELETE FROM company_members WHERE company_id = $1 AND user_id = $2`, [companyId, userId]);
  await db.query(`UPDATE company_invites SET revoked_at = now() WHERE company_id = $1 AND email = $2`, [companyId, m.email]);
  return { ok: true };
}

export async function revokeInvite(db: Db, companyId: string, emailRaw: unknown) {
  const email = typeof emailRaw === 'string' ? emailRaw.trim().toLowerCase() : '';
  await db.query(`UPDATE company_invites SET revoked_at = now() WHERE company_id = $1 AND email = $2 AND accepted_at IS NULL`, [companyId, email]);
  return { ok: true };
}
