import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client';
import { todayIST } from '../lib/dates';
import { bodyOf, dateParam, memberCompany, P, type Req } from '../api/scope';
import { bankLedgers, clearEntries, clearFromStatements, reconciliation, setStatementBalance, unclearEntries } from './reconcile';

export function registerBankRoutes(app: FastifyInstance, db: Database) {
  const R = `${P}/bank-reconciliation`;
  app.get(`${R}/accounts`, async (req: Req) => bankLedgers(db, (await memberCompany(db, req)).id));
  app.get(`${R}/:ledgerId`, async (req: Req) =>
    reconciliation(db, (await memberCompany(db, req)).id, req.params.ledgerId, dateParam(req.query.asOf, todayIST())));
  app.post(`${R}/:ledgerId/clear`, async (req: Req) => {
    const c = await memberCompany(db, req);
    const b = bodyOf(req);
    return clearEntries(db, c.id, req.params.ledgerId, b.entryIds, b.clearedOn, c.userId);
  });
  app.post(`${R}/:ledgerId/unclear`, async (req: Req) => unclearEntries(db, (await memberCompany(db, req)).id, req.params.ledgerId, bodyOf(req).entryIds));
  app.post(`${R}/:ledgerId/clear-from-statements`, async (req: Req) => {
    const c = await memberCompany(db, req);
    return clearFromStatements(db, c.id, req.params.ledgerId, dateParam(bodyOf(req).asOf, todayIST()), c.userId);
  });
  app.put(`${R}/:ledgerId/statement-balance`, async (req: Req) => {
    const b = bodyOf(req);
    return setStatementBalance(db, (await memberCompany(db, req)).id, req.params.ledgerId, b.asOn, b.amount);
  });
}
