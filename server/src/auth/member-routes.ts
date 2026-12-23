import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client';
import { bodyOf, memberCompany, P, type Req } from '../api/scope';
import { changeRole, invite, listMembers, removeMember, revokeInvite } from './members';

/** People in a business (owners only: the permission check refuses /members to every other role). */
export function registerMemberRoutes(app: FastifyInstance, db: Database) {
  const R = `${P}/members`;
  app.get(R, async (req: Req) => { const c = await memberCompany(db, req); return listMembers(db, c.id, c.userId); });
  app.post(R, async (req: Req) => { const c = await memberCompany(db, req); const b = bodyOf(req); return invite(db, c.id, b.email, b.role, c.userId); });
  app.patch(`${R}/:userId`, async (req: Req) => { const c = await memberCompany(db, req); return changeRole(db, c.id, req.params.userId, bodyOf(req).role, c.userId); });
  app.delete(`${R}/:userId`, async (req: Req) => { const c = await memberCompany(db, req); return removeMember(db, c.id, req.params.userId, c.userId); });
  app.post(`${R}/revoke-invite`, async (req: Req) => revokeInvite(db, (await memberCompany(db, req)).id, bodyOf(req).email));
}
