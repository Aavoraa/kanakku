import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client';
import { fyStart, todayIST } from '../lib/dates';
import { bodyOf, dateParam, memberCompany, P, type Req } from '../api/scope';
import { cashFlow } from './cashflow';
import { budgetReport, setBudget } from './budget';

export function registerPlanningRoutes(app: FastifyInstance, db: Database) {
  app.get(`${P}/reports/cash-flow`, async (req: Req) => {
    const c = await memberCompany(db, req);
    const to = dateParam(req.query.to, todayIST());
    return cashFlow(db, c.id, dateParam(req.query.from, fyStart(to)), to);
  });
  app.get(`${P}/budgets`, async (req: Req) => budgetReport(db, (await memberCompany(db, req)).id, Number(req.query.fy)));
  app.put(`${P}/budgets`, async (req: Req) => {
    const c = await memberCompany(db, req);
    return setBudget(db, c.id, bodyOf(req), c.userId);
  });
}
