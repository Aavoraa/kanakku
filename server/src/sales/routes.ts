import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client';
import { todayIST } from '../lib/dates';
import { bodyOf, dateParam, memberCompany, P, type Req } from '../api/scope';
import { convertSalesDoc, createSalesDoc, listSalesDocs, quotationToOrder, salesDocDetail, salesDocForPrint, setSalesDocStatus, updateSalesDoc } from './documents';

export function registerSalesDocRoutes(app: FastifyInstance, db: Database) {
  const R = `${P}/sales-docs`;
  app.get(R, async (req: Req) => listSalesDocs(db, (await memberCompany(db, req)).id, req.query.kind));
  app.post(R, async (req: Req) => {
    const c = await memberCompany(db, req);
    return createSalesDoc(db, c.id, bodyOf(req), c.userId);
  });
  app.get(`${R}/:id`, async (req: Req) => salesDocDetail(db, (await memberCompany(db, req)).id, req.params.id));
  app.put(`${R}/:id`, async (req: Req) => updateSalesDoc(db, (await memberCompany(db, req)).id, req.params.id, bodyOf(req)));
  app.post(`${R}/:id/status`, async (req: Req) => setSalesDocStatus(db, (await memberCompany(db, req)).id, req.params.id, bodyOf(req).status));
  app.post(`${R}/:id/to-order`, async (req: Req) => {
    const c = await memberCompany(db, req);
    return quotationToOrder(db, c.id, req.params.id, c.userId, dateParam(bodyOf(req).date, todayIST()));
  });
  app.post(`${R}/:id/convert`, async (req: Req) => {
    const c = await memberCompany(db, req);
    return convertSalesDoc(db, c.id, req.params.id, bodyOf(req), c.userId);
  });
  app.get(`${R}/:id/print`, async (req: Req) => salesDocForPrint(db, (await memberCompany(db, req)).id, req.params.id));
}
