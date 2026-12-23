import type { FastifyRequest } from 'fastify';
import { maybeOne, type Db } from '../db/client';
import { invalid, notFound } from '../lib/errors';
import { isIsoDate } from '../lib/dates';
import { requireUser } from '../auth/routes';

/** Shared by the feature route modules: the request types and the company-membership check used everywhere. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Req = FastifyRequest<{ Params: Record<string, string>; Querystring: Record<string, string | undefined>; Body: any }>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const bodyOf = (req: Req): any => (req.body as any) ?? {};
export const P = '/api/v1/companies/:cid';

export function dateParam(v: string | undefined, fallback: string): string {
  const d = v ?? fallback;
  if (!isIsoDate(d)) throw invalid(`Bad date: ${d}`);
  return d;
}

/** The company in the URL, only if the signed-in user is a member of it (otherwise it does not exist for them). */
export async function memberCompany(db: Db, req: Req): Promise<{ id: string; role: string; userId: string }> {
  const user = requireUser(req);
  const c = await maybeOne<{ id: string; role: string }>(db,
    `SELECT c.id, m.role FROM companies c JOIN company_members m ON m.company_id = c.id WHERE c.id = $1 AND m.user_id = $2`,
    [req.params.cid, user.id]);
  if (!c) throw notFound('Company');
  return { ...c, userId: user.id };
}
