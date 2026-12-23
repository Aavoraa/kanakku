import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { one, openDb } from '../src/db/client';
import { seedDemo } from '../src/db/demo';
import { cashFlow } from '../src/reports/cashflow';
import { budgetReport, fyMonths, setBudget } from '../src/reports/budget';
import { postVoucher } from '../src/ledger/post';
import { createLedger } from '../src/ledger/masters';
import { config } from '../src/config';

let db: PGlite;
let companyId: string;
const user = config.localUserId;

beforeAll(async () => {
  db = await openDb();
  companyId = await seedDemo(db);
}, 60_000);

describe('cash flow statement', () => {
  it('always ties opening plus the net flow to closing, and sorts flows by purpose', async () => {
    const r = await cashFlow(db, companyId, '2026-04-01', '2027-03-31');
    expect(r.balanced).toBe(true);
    expect(r.openingMinor + r.netMinor).toBe(r.closingMinor);
    const op = r.sections.find((s) => s.activity === 'OPERATING')!;
    const heads = op.rows.map((x) => x.head);
    expect(heads).toEqual(expect.arrayContaining(['Customers', 'Suppliers']));
    expect(op.rows.find((x) => x.head === 'Customers')!.inMinor).toBeGreaterThan(0n);
    expect(op.rows.find((x) => x.head === 'Suppliers')!.outMinor).toBeGreaterThan(0n);
    // The cash deposited into the bank (a contra) is not a flow.
    expect(op.rows.every((x) => !/contra/i.test(x.head))).toBe(true);
  });

  it('puts a loan in financing and an asset bought in investing', async () => {
    const id = async (n: string) => (await one<{ id: string }>(db, `SELECT id FROM ledgers WHERE company_id = $1 AND name = $2`, [companyId, n])).id;
    const bank = await id('HDFC Bank');
    const grp = async (code: string) => (await one<{ id: string }>(db, `SELECT id FROM ledger_groups WHERE company_id = $1 AND system_code = $2`, [companyId, code])).id;
    const mk = async (name: string, code: string) => (await createLedger(db, companyId, { name, groupId: await grp(code) }, user)).id;
    const loan = await mk('Car loan', 'SECURED_LOANS'), car = await mk('Delivery van', 'FIXED_ASSETS');
    const p = (k: string, e: unknown[]) => postVoucher(db, companyId, { voucherType: k === 'cf-loan' ? 'RECEIPT' : 'PAYMENT', date: '2027-03-10', entries: e }, { source: 'MANUAL', idempotencyKey: k, userId: user });
    await p('cf-loan', [{ ledgerId: bank, side: 'DR', amount: '500000' }, { ledgerId: loan, side: 'CR', amount: '500000' }]);
    await p('cf-van', [{ ledgerId: car, side: 'DR', amount: '650000' }, { ledgerId: bank, side: 'CR', amount: '650000' }]);
    const r = await cashFlow(db, companyId, '2027-03-01', '2027-03-31');
    expect(r.sections.find((s) => s.activity === 'FINANCING')!.rows).toEqual([expect.objectContaining({ head: 'Loans', inMinor: 50000000n, outMinor: 0n })]);
    expect(r.sections.find((s) => s.activity === 'INVESTING')!.rows).toEqual([expect.objectContaining({ head: 'Fixed assets', outMinor: 65000000n })]);
    expect(r.balanced).toBe(true);
  });
});

describe('budget vs actual', () => {
  it('lists the months of the financial year', () => {
    expect(fyMonths(2027, 4)).toEqual(['2026-04-01', '2026-05-01', '2026-06-01', '2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01', '2026-11-01', '2026-12-01', '2027-01-01', '2027-02-01', '2027-03-01']);
    expect(fyMonths(2026, 1)[0]).toBe('2026-01-01');
  });

  it('saves a monthly budget and shows actuals the right way round', async () => {
    const rent = (await one<{ id: string }>(db, `SELECT id FROM ledgers WHERE company_id = $1 AND name = 'Rent'`, [companyId])).id;
    await setBudget(db, companyId, { ledgerId: rent, fy: 2027, amounts: Array(12).fill('25,000') }, user);
    const r = await budgetReport(db, companyId, 2027);
    const row = r.rows.find((x) => x.name === 'Rent')!;
    expect(row.budget.every((b) => b === 2500000n)).toBe(true);
    expect(row.actual.reduce((s, a) => s + a, 0n)).toBeGreaterThan(0n);              // rent paid is a positive expense
    const sales = r.rows.find((x) => x.nature === 'INCOME' && x.actual.some((a) => a !== 0n))!;
    expect(sales.actual.every((a) => a >= 0n)).toBe(true);                            // income shown as positive
    await setBudget(db, companyId, { ledgerId: rent, fy: 2027, amounts: Array(12).fill('') }, user);
    expect((await budgetReport(db, companyId, 2027)).rows.find((x) => x.name === 'Rent')!.budget.every((b) => b === 0n)).toBe(true);
    await expect(setBudget(db, companyId, { ledgerId: rent, fy: 2027, amounts: ['x', ...Array(11).fill('')] }, user)).rejects.toThrow(/not an amount/);
    const bank = (await one<{ id: string }>(db, `SELECT id FROM ledgers WHERE company_id = $1 AND name = 'HDFC Bank'`, [companyId])).id;
    await expect(setBudget(db, companyId, { ledgerId: bank, fy: 2027, amounts: Array(12).fill('1') }, user)).rejects.toThrow(/Income or expense/);
  });
});
