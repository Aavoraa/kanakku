import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { many, one, openDb } from '../src/db/client';
import { seedDemo } from '../src/db/demo';
import { computePayslip, type Structure } from '../src/payroll/calc';
import { openRun, payRun, payslipsPdf, postRun, saveEmployee, setSlipInputs } from '../src/payroll/service';
import { verifyChain } from '../src/ledger/post';
import { config } from '../src/config';

const s = (basic: number, hra: number, special: number, extra: Partial<Structure> = {}): Structure => ({
  basicMinor: BigInt(basic * 100), hraMinor: BigInt(hra * 100), specialMinor: BigInt(special * 100), otherMinor: 0n,
  pfOn: true, pfFullBasic: false, esiOn: true, ptMode: 'AUTO', ptFixedMinor: 0n, tdsMinor: 0n, ...extra,
});
const R = (n: number) => BigInt(n * 100);

describe('payslip maths', () => {
  it('caps PF wages at Rs 15,000 and pension at Rs 1,250; no ESI above Rs 21,000; Maharashtra PT', () => {
    const p = computePayslip(s(20000, 8000, 4000), { paidDays: 30, daysInMonth: 30, stateCode: '27', month: 11 });
    expect(p).toMatchObject({ grossMinor: R(32000), pfWageMinor: R(15000), pfEmployeeMinor: R(1800), epsMinor: R(1250), epfEmployerMinor: R(550),
      esiEmployeeMinor: 0n, esiEmployerMinor: 0n, ptMinor: R(200), netMinor: R(30000), employerCostMinor: R(33800) });
  });
  it('charges ESI at or below Rs 21,000 (rounded up), and pension at 8.33%', () => {
    const p = computePayslip(s(10000, 4000, 2000), { paidDays: 30, daysInMonth: 30, stateCode: '27', month: 11 });
    expect(p).toMatchObject({ grossMinor: R(16000), pfEmployeeMinor: R(1200), epsMinor: R(833), epfEmployerMinor: R(367), esiEmployeeMinor: R(120), esiEmployerMinor: R(520), ptMinor: R(200), netMinor: R(14480) });
  });
  it('pays part months by days, and uses the lower PT slab and February rate', () => {
    const half = computePayslip(s(10000, 4000, 2000), { paidDays: 15, daysInMonth: 30, stateCode: '27', month: 11 });
    expect(half).toMatchObject({ grossMinor: R(8000), pfEmployeeMinor: R(600), esiEmployeeMinor: R(60), ptMinor: R(175), netMinor: R(7165) });
    expect(computePayslip(s(20000, 8000, 4000), { paidDays: 28, daysInMonth: 28, stateCode: '27', month: 2 }).ptMinor).toBe(R(300));
    expect(computePayslip(s(20000, 8000, 4000), { paidDays: 30, daysInMonth: 30, stateCode: '29', month: 2 }).ptMinor).toBe(R(200));
    expect(computePayslip(s(20000, 8000, 4000, { pfFullBasic: true }), { paidDays: 30, daysInMonth: 30, stateCode: '27', month: 11 }).pfEmployeeMinor).toBe(R(2400));
    expect(() => computePayslip(s(1, 1, 1), { paidDays: 31, daysInMonth: 30, stateCode: '27', month: 11 })).toThrow(/Paid days/);
  });
});

describe('a payroll month', () => {
  let db: PGlite;
  let companyId: string;
  const user = config.localUserId;
  beforeAll(async () => {
    db = await openDb();
    companyId = await seedDemo(db);
    await saveEmployee(db, companyId, null, { name: 'Anita Desai', code: 'E01', pan: 'ABCPD1234E', basic: '20,000', hra: '8000', special: '4000' });
    await saveEmployee(db, companyId, null, { name: 'Ravi Kumar', code: 'E02', basic: '10000', hra: '4000', special: '2000', joinedOn: '2026-11-16' });
  }, 60_000);

  it('opens the month with everyone employed, joiners pro rata; edits work out again', async () => {
    const r = await openRun(db, companyId, '2026-11');
    expect(r.slips.map((x) => [x.name, x.paidDays])).toEqual([['Anita Desai', 30], ['Ravi Kumar', 15]]);
    const after = await setSlipInputs(db, companyId, r.id, r.slips[0].employeeId, { paidDays: 29.5, otherDeduction: '1,000' });
    const anita = after.slips[0] as unknown as { paidDays: number; otherDeductionMinor: string; netMinor: string };
    expect(anita.paidDays).toBe(29.5);
    expect(anita.otherDeductionMinor).toBe('100000');
    await expect(setSlipInputs(db, companyId, r.id, r.slips[0].employeeId, { paidDays: 29.3 })).rejects.toThrow(/half days/);
  });

  it('posts one balanced journal, pays from the bank once, and makes payslips', async () => {
    const r = await openRun(db, companyId, '2026-11');
    const posted = await postRun(db, companyId, r.id, user);
    expect(posted.status).toBe('POSTED');
    const lines = await many<{ name: string; amount: bigint }>(db,
      `SELECT l.name, e.amount_minor AS amount FROM ledger_entries e JOIN ledgers l ON l.id = e.ledger_id WHERE e.voucher_id = $1`, [posted.voucherId]);
    expect(lines.reduce((s2, x) => s2 + x.amount, 0n)).toBe(0n);
    const by = (n: string) => lines.find((x) => x.name === n)?.amount ?? 0n;
    expect(by('Salaries & Wages')).toBe(posted.totals.grossMinor);
    expect(-by('Salary Payable')).toBe(posted.totals.netMinor);
    expect(-by('Salary Advances')).toBe(100000n);
    await expect(postRun(db, companyId, r.id, user)).rejects.toThrow(/already posted/);
    await expect(setSlipInputs(db, companyId, r.id, r.slips[0].employeeId, { paidDays: 30 })).rejects.toThrow(/already posted/);
    const bank = (await one<{ id: string }>(db, `SELECT id FROM ledgers WHERE company_id = $1 AND name = 'HDFC Bank'`, [companyId])).id;
    const paid = await payRun(db, companyId, r.id, bank, '2026-11-30', user);
    expect(paid.paymentNo).toBeTruthy();
    await expect(payRun(db, companyId, r.id, bank, '2026-11-30', user)).rejects.toThrow(/Already paid/);
    const pdf = await payslipsPdf(db, companyId, r.id);
    const txt = pdf.file.toString('latin1');
    expect(txt.startsWith('%PDF')).toBe(true);
    expect(txt).toContain('/Count 2');                      // one page per employee
    expect(txt).toContain('Payslip for November 2026');
    expect((await verifyChain(db, companyId)).ok).toBe(true);
  });
});
