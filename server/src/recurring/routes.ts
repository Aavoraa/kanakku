import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client';
import { bodyOf, memberCompany, P, type Req } from '../api/scope';
import { createRecurring, deleteRecurring, listRecurring, runDue, updateRecurring } from './service';

export function registerRecurringRoutes(app: FastifyInstance, db: Database) {
  const R = `${P}/recurring`;
  app.get(R, async (req: Req) => listRecurring(db, (await memberCompany(db, req)).id));
  app.post(R, async (req: Req) => {
    const c = await memberCompany(db, req);
    return createRecurring(db, c.id, bodyOf(req), c.userId);
  });
  app.patch(`${R}/:id`, async (req: Req) => updateRecurring(db, (await memberCompany(db, req)).id, req.params.id, bodyOf(req)));
  app.delete(`${R}/:id`, async (req: Req) => deleteRecurring(db, (await memberCompany(db, req)).id, req.params.id));
  // "Post now": whatever is due for this entry, optionally past warnings (a person chose to).
  app.post(`${R}/:id/run`, async (req: Req) => {
    const c = await memberCompany(db, req);
    return runDue(db, { companyId: c.id, id: req.params.id, confirmWarnings: bodyOf(req).confirmWarnings === true });
  });
}
