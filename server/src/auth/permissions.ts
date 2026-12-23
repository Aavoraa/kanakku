import { maybeOne, type Db } from '../db/client';
import { AppError } from '../lib/errors';

/**
 * Who may do what inside a company, decided in one place before any company request runs (the screens only hide
 * what is not allowed; this is what enforces it).
 *   OWNER       everything, and managing people
 *   ACCOUNTANT  everything except managing people
 *   DATA_ENTRY  post new entries and quotations, add parties and items, upload documents; no reports, no
 *               editing or deleting posted entries, no settings
 *   VIEWER      look only
 */
export type Role = 'OWNER' | 'ACCOUNTANT' | 'DATA_ENTRY' | 'VIEWER';
export const ROLE_LABEL: Record<Role, string> = { OWNER: 'Owner', ACCOUNTANT: 'Accountant', DATA_ENTRY: 'Data entry', VIEWER: 'Viewer' };

const COMPANY = /^\/api\/v1\/companies\/([0-9a-f-]{36})(\/[^?]*)?(?:\?.*)?$/i;

// Data entry: what it may read (lists it needs to enter vouchers, and its own work) …
const DE_READ = [
  /^$/, /^\/(parties|items|ledgers|groups|uoms|godowns|drafts|counts|profile|cost-centres|petty-cash)(\/match)?$/,
  /^\/bills\/open$/, /^\/vouchers$/, /^\/vouchers\/[^/]+(\/invoice)?$/, /^\/documents(\/[^/]+(\/file)?)?$/,
  /^\/sales-docs(\/[^/]+(\/print)?)?$/,
];
// … and what it may change.
const DE_WRITE: [string, RegExp][] = [
  ['POST', /^\/vouchers(\/preview)?$/], ['POST', /^\/drafts(\/[^/]+\/post)?$/],
  ['POST', /^\/documents(\/[^/]+\/(accept|reject|retry|post-ready))?$/], ['PUT', /^\/documents\/[^/]+\/entries\/[^/]+$/], ['POST', /^\/documents\/[^/]+\/entries\/[^/]+\/(post|skip)$/],
  ['POST', /^\/(parties|items)$/], ['POST', /^\/voice\//], ['POST', /^\/petty-cash\/[^/]+\/expenses$/],
  ['POST', /^\/sales-docs(\/[^/]+\/(convert|to-order))?$/], ['PUT', /^\/sales-docs\/[^/]+$/],
];
// Read-only requests sent as POST.
const READ_POSTS = [/^\/export\/xlsx$/, /^\/vouchers\/preview$/];

export function allowed(role: Role, method: string, rest: string): boolean {
  const m = method.toUpperCase();
  if (role === 'OWNER') return true;
  if (role === 'ACCOUNTANT') return !/^\/members(\/|$)/.test(rest);
  const read = m === 'GET' || m === 'HEAD' || (m === 'POST' && READ_POSTS.some((r) => r.test(rest)));
  if (role === 'VIEWER') return read && !/^\/members(\/|$)/.test(rest);
  // DATA_ENTRY
  if (m === 'GET' || m === 'HEAD') return DE_READ.some((r) => r.test(rest));
  return DE_WRITE.some(([wm, r]) => wm === m && r.test(rest));
}

/** The fastify preHandler: refuses what the member's role does not allow. Non-members fall through to a 404. */
export async function checkCompanyPermission(db: Db, userId: string | undefined, method: string, url: string) {
  const mm = COMPANY.exec(url);
  if (!mm || !userId) return;
  const rest = mm[2] ?? '';
  const row = await maybeOne<{ role: Role }>(db, `SELECT role FROM company_members WHERE company_id = $1 AND user_id = $2`, [mm[1], userId]);
  if (!row) return;
  if (!allowed(row.role, method, rest)) {
    throw new AppError('ROLE', 403, `Your role here (${ROLE_LABEL[row.role]}) cannot do this. Ask the owner of the business if you need it.`);
  }
}

/** Data entry sees ledger and party lists without their balances. */
export function hidesBalances(role: Role | undefined, method: string, url: string) {
  const mm = COMPANY.exec(url);
  return role === 'DATA_ENTRY' && method === 'GET' && Boolean(mm && /^\/(ledgers|parties)$/.test(mm[2] ?? ''));
}
