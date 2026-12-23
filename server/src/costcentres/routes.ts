import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client';
import { fyStart, todayIST } from '../lib/dates';
import { bodyOf, dateParam, memberCompany, P, type Req } from '../api/scope';
import { costCentreReport, createCostCentre, listCostCentres, tagVoucher, updateCostCentre } from './service';

export function registerCostCentreRoutes(app: FastifyInstance, db: Database) {
  const R = `${P}/cost-centres`;
  app.get(R, async (req: Req) => listCostCentres(db, (await memberCompany(db, req)).id));
  app.post(R, async (req: Req) => createCostCentre(db, (await memberCompany(db, req)).id, bodyOf(req).name));
  app.patch(`${R}/:id`, async (req: Req) => updateCostCentre(db, (await memberCompany(db, req)).id, req.params.id, bodyOf(req)));
  app.get(`${P}/reports/cost-centres`, async (req: Req) => {
    const c = await memberCompany(db, req);
    const to = dateParam(req.query.to, todayIST());
    return costCentreReport(db, c.id, dateParam(req.query.from, fyStart(to)), to);
  });
  app.put(`${P}/vouchers/:id/cost-centre`, async (req: Req) => {
    const c = await memberCompany(db, req);
    const id = bodyOf(req).costCentreId;
    return tagVoucher(db, c.id, req.params.id, typeof id === 'string' && id ? id : null, c.userId);
  });
}
