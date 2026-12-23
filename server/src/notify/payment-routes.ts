import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client';
import { memberCompany, P, type Req } from '../api/scope';
import { remindNow, reminderOverview } from './payments';

export function registerPaymentReminderRoutes(app: FastifyInstance, db: Database) {
  app.get(`${P}/payment-reminders`, async (req: Req) => reminderOverview(db, (await memberCompany(db, req)).id));
  app.post(`${P}/payment-reminders/:partyId`, async (req: Req) => {
    const c = await memberCompany(db, req);
    return remindNow(db, c.id, req.params.partyId, c.userId);
  });
}
