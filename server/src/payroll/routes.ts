import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client';
import { todayIST } from '../lib/dates';
import { bodyOf, memberCompany, P, type Req } from '../api/scope';
import { listEmployees, openRun, payRun, payslipsPdf, postRun, runDetail, saveEmployee, setSlipInputs } from './service';

export function registerPayrollRoutes(app: FastifyInstance, db: Database) {
  const R = `${P}/payroll`;
  app.get(`${R}/employees`, async (req: Req) => listEmployees(db, (await memberCompany(db, req)).id));
  app.post(`${R}/employees`, async (req: Req) => saveEmployee(db, (await memberCompany(db, req)).id, null, bodyOf(req)));
  app.put(`${R}/employees/:id`, async (req: Req) => saveEmployee(db, (await memberCompany(db, req)).id, req.params.id, bodyOf(req)));
  // Opening a month makes its run (a write), so it is a POST.
  app.post(`${R}/runs`, async (req: Req) => openRun(db, (await memberCompany(db, req)).id, bodyOf(req).month));
  app.get(`${R}/runs/:id`, async (req: Req) => runDetail(db, (await memberCompany(db, req)).id, req.params.id));
  app.put(`${R}/runs/:id/slips/:employeeId`, async (req: Req) => setSlipInputs(db, (await memberCompany(db, req)).id, req.params.id, req.params.employeeId, bodyOf(req)));
  app.post(`${R}/runs/:id/post`, async (req: Req) => { const c = await memberCompany(db, req); return postRun(db, c.id, req.params.id, c.userId); });
  app.post(`${R}/runs/:id/pay`, async (req: Req) => {
    const c = await memberCompany(db, req);
    const b = bodyOf(req);
    return payRun(db, c.id, req.params.id, b.bankLedgerId, typeof b.date === 'string' ? b.date : todayIST(), c.userId);
  });
  app.get(`${R}/runs/:id/payslips.pdf`, async (req: Req, reply) => {
    const c = await memberCompany(db, req);
    const { file, name } = await payslipsPdf(db, c.id, req.params.id, req.query.employee || undefined);
    reply.header('content-type', 'application/pdf');
    reply.header('content-disposition', `attachment; filename="${name}"`);
    return reply.send(file);
  });
}
