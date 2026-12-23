import { many, maybeOne, one, type Database, type Db } from '../db/client';
import { AppError, invalid, notFound } from '../lib/errors';
import { createLedger } from '../ledger/masters';
import { postVoucher } from '../ledger/post';
import { pdfDocument, type PdfLine } from '../lib/pdf';
import { computePayslip, type Payslip, type Structure } from './calc';

/**
 * Payroll: employees, a run per month (paid days and any other deduction per person), posting the month to the books
 * as one journal, paying the net salaries from a bank, and payslips. A posted run is final; corrections go in the
 * next month or as an entry.
 */
const MONEY = /^\d{1,10}(\.\d{1,2})?$/;
const toPaise = (v: unknown, what: string) => {
  const t = String(v ?? '').replace(/[,\s₹]/g, '');
  if (t === '') return 0n;
  if (!MONEY.test(t)) throw invalid(`${what}: enter an amount in rupees`);
  const [r, p = ''] = t.split('.');
  return BigInt(r) * 100n + BigInt((p + '00').slice(0, 2));
};
const bigJson = (o: unknown) => JSON.parse(JSON.stringify(o, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));

export interface EmployeeInput {
  name?: unknown; code?: unknown; designation?: unknown; pan?: unknown; uan?: unknown; esicNo?: unknown; bankAccount?: unknown; ifsc?: unknown;
  joinedOn?: unknown; leftOn?: unknown; active?: unknown; basic?: unknown; hra?: unknown; special?: unknown; other?: unknown;
  pfOn?: unknown; pfFullBasic?: unknown; esiOn?: unknown; ptMode?: unknown; ptFixed?: unknown; tds?: unknown;
}

function cleanEmployee(b: EmployeeInput) {
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name) throw invalid('Enter the employee name');
  const s = (v: unknown, max = 60) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  const pan = s(b.pan, 10)?.toUpperCase() ?? null;
  if (pan && !/^[A-Z]{5}\d{4}[A-Z]$/.test(pan)) throw invalid('PAN looks like ABCDE1234F');
  const d = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  const ptMode = ['AUTO', 'FIXED', 'NONE'].includes(String(b.ptMode)) ? String(b.ptMode) : 'AUTO';
  return {
    name: name.slice(0, 120), code: s(b.code, 30), designation: s(b.designation, 80), pan, uan: s(b.uan, 20), esicNo: s(b.esicNo, 20),
    bankAccount: s(b.bankAccount, 34), ifsc: s(b.ifsc, 11)?.toUpperCase() ?? null, joinedOn: d(b.joinedOn), leftOn: d(b.leftOn), active: b.active !== false,
    basic: toPaise(b.basic, 'Basic'), hra: toPaise(b.hra, 'HRA'), special: toPaise(b.special, 'Special allowance'), other: toPaise(b.other, 'Other allowance'),
    pfOn: b.pfOn !== false, pfFullBasic: b.pfFullBasic === true, esiOn: b.esiOn !== false, ptMode, ptFixed: toPaise(b.ptFixed, 'Professional tax'), tds: toPaise(b.tds, 'TDS'),
  };
}

export async function listEmployees(db: Db, companyId: string) {
  return many(db,
    `SELECT id, name, code, designation, pan, uan, esic_no AS "esicNo", bank_account AS "bankAccount", ifsc, joined_on::text AS "joinedOn", left_on::text AS "leftOn",
            active, basic_minor::text AS "basicMinor", hra_minor::text AS "hraMinor", special_minor::text AS "specialMinor", other_minor::text AS "otherMinor",
            pf_on AS "pfOn", pf_full_basic AS "pfFullBasic", esi_on AS "esiOn", pt_mode AS "ptMode", pt_fixed_minor::text AS "ptFixedMinor", tds_minor::text AS "tdsMinor"
       FROM employees WHERE company_id = $1 ORDER BY active DESC, name`, [companyId]);
}

export async function saveEmployee(db: Db, companyId: string, id: string | null, b: EmployeeInput) {
  const e = cleanEmployee(b);
  const vals = [e.name, e.code, e.designation, e.pan, e.uan, e.esicNo, e.bankAccount, e.ifsc, e.joinedOn, e.leftOn, e.active, e.basic, e.hra, e.special, e.other, e.pfOn, e.pfFullBasic, e.esiOn, e.ptMode, e.ptFixed, e.tds];
  if (!id) {
    return one<{ id: string }>(db,
      `INSERT INTO employees (company_id, name, code, designation, pan, uan, esic_no, bank_account, ifsc, joined_on, left_on, active, basic_minor, hra_minor, special_minor, other_minor,
                              pf_on, pf_full_basic, esi_on, pt_mode, pt_fixed_minor, tds_minor)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING id`, [companyId, ...vals]);
  }
  const r = await db.query(
    `UPDATE employees SET name=$3, code=$4, designation=$5, pan=$6, uan=$7, esic_no=$8, bank_account=$9, ifsc=$10, joined_on=$11, left_on=$12, active=$13,
            basic_minor=$14, hra_minor=$15, special_minor=$16, other_minor=$17, pf_on=$18, pf_full_basic=$19, esi_on=$20, pt_mode=$21, pt_fixed_minor=$22, tds_minor=$23
      WHERE company_id = $1 AND id = $2`, [companyId, id, ...vals]);
  if (!r.affectedRows) throw notFound('Employee');
  return { id };
}

/** Dates as text: the database returns date columns as objects otherwise. */
const EMP_COLS = `id, name, code, designation, pan, uan, esic_no, bank_account, ifsc, joined_on::text AS joined_on, left_on::text AS left_on, basic_minor, hra_minor, special_minor, other_minor, pf_on, pf_full_basic, esi_on, pt_mode, pt_fixed_minor, tds_minor`;
const monthEnd = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).toISOString().slice(0, 10);

interface EmpRow { id: string; name: string; code: string | null; designation: string | null; pan: string | null; uan: string | null; esic_no: string | null; bank_account: string | null; ifsc: string | null;
  joined_on: string | null; left_on: string | null; basic_minor: bigint; hra_minor: bigint; special_minor: bigint; other_minor: bigint; pf_on: boolean; pf_full_basic: boolean; esi_on: boolean;
  pt_mode: 'AUTO' | 'FIXED' | 'NONE'; pt_fixed_minor: bigint; tds_minor: bigint }
const structureOf = (e: EmpRow): Structure => ({
  basicMinor: e.basic_minor, hraMinor: e.hra_minor, specialMinor: e.special_minor, otherMinor: e.other_minor, pfOn: e.pf_on, pfFullBasic: e.pf_full_basic,
  esiOn: e.esi_on, ptMode: e.pt_mode, ptFixedMinor: e.pt_fixed_minor, tdsMinor: e.tds_minor,
});

/** The month's run (made on first open, with everyone working that month at full days). */
export async function openRun(db: Database, companyId: string, monthRaw: unknown) {
  const month = typeof monthRaw === 'string' && /^\d{4}-\d{2}$/.test(monthRaw) ? `${monthRaw}-01` : null;
  if (!month) throw invalid('Choose a month');
  let run = await maybeOne<{ id: string; status: string }>(db, `SELECT id, status FROM payroll_runs WHERE company_id = $1 AND month_start = $2`, [companyId, month]);
  if (!run) {
    run = await one<{ id: string; status: string }>(db, `INSERT INTO payroll_runs (company_id, month_start) VALUES ($1,$2) ON CONFLICT (company_id, month_start) DO UPDATE SET month_start = EXCLUDED.month_start RETURNING id, status`, [companyId, month]);
  }
  if (run.status === 'DRAFT') await refreshRun(db, companyId, run.id, month);
  return runDetail(db, companyId, run.id);
}

/** Adds anyone employed in the month who is missing, and works every payslip out again from the current structures. */
async function refreshRun(db: Db, companyId: string, runId: string, month: string) {
  const end = monthEnd(month), days = Number(end.slice(8, 10));
  const co = await one<{ state_code: string }>(db, `SELECT state_code FROM companies WHERE id = $1`, [companyId]);
  const emps = await many<EmpRow>(db,
    `SELECT ${EMP_COLS} FROM employees WHERE company_id = $1 AND active AND (joined_on IS NULL OR joined_on <= $3) AND (left_on IS NULL OR left_on >= $2)`, [companyId, month, end]);
  for (const e of emps) {
    const cur = await maybeOne<{ paid_days: string; other_ded_minor: bigint }>(db, `SELECT paid_days::text, other_ded_minor FROM payslips WHERE run_id = $1 AND employee_id = $2`, [runId, e.id]);
    // Joining or leaving in the month: only the days employed are paid by default.
    const from = e.joined_on && e.joined_on > month ? Number(e.joined_on.slice(8, 10)) : 1;
    const to = e.left_on && e.left_on < end ? Number(e.left_on.slice(8, 10)) : days;
    const paid = cur ? Number(cur.paid_days) : Math.max(0, to - from + 1);
    const slip = computePayslip(structureOf(e), { paidDays: paid, daysInMonth: days, stateCode: co.state_code, month: Number(month.slice(5, 7)), otherDeductionMinor: cur?.other_ded_minor ?? 0n });
    await db.query(
      `INSERT INTO payslips (run_id, employee_id, paid_days, days_in_month, other_ded_minor, figures) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (run_id, employee_id) DO UPDATE SET paid_days = EXCLUDED.paid_days, days_in_month = EXCLUDED.days_in_month, figures = EXCLUDED.figures`,
      [runId, e.id, paid, days, cur?.other_ded_minor ?? 0n, JSON.stringify(bigJson(slip))]);
  }
}

export async function runDetail(db: Db, companyId: string, runId: string) {
  const run = await maybeOne<{ id: string; month_start: string; status: string; voucher_id: string | null; payment_id: string | null }>(db,
    `SELECT id, month_start::text, status, voucher_id, payment_id FROM payroll_runs WHERE company_id = $1 AND id = $2`, [companyId, runId]);
  if (!run) throw notFound('Payroll');
  const slips = await many<{ employee_id: string; name: string; code: string | null; designation: string | null; paid_days: string; days_in_month: number; other_ded_minor: bigint; figures: Record<string, unknown> }>(db,
    `SELECT p.employee_id, e.name, e.code, e.designation, p.paid_days::text, p.days_in_month, p.other_ded_minor, p.figures
       FROM payslips p JOIN employees e ON e.id = p.employee_id WHERE p.run_id = $1 ORDER BY e.name`, [runId]);
  const sum = (k: string) => slips.reduce((s, x) => s + BigInt(String(x.figures[k] ?? '0')), 0n);
  const vno = async (id: string | null) => (id ? (await maybeOne<{ n: string }>(db, `SELECT voucher_no AS n FROM vouchers WHERE id = $1`, [id]))?.n ?? null : null);
  return {
    id: run.id, month: run.month_start.slice(0, 7), status: run.status, voucherId: run.voucher_id, voucherNo: await vno(run.voucher_id), paymentId: run.payment_id, paymentNo: await vno(run.payment_id),
    slips: slips.map((s) => ({ employeeId: s.employee_id, name: s.name, code: s.code, designation: s.designation, paidDays: Number(s.paid_days), daysInMonth: s.days_in_month, ...s.figures })),
    totals: { grossMinor: sum('grossMinor'), netMinor: sum('netMinor'), pfEmployeeMinor: sum('pfEmployeeMinor'), employerPfMinor: sum('epsMinor') + sum('epfEmployerMinor'),
      esiEmployeeMinor: sum('esiEmployeeMinor'), esiEmployerMinor: sum('esiEmployerMinor'), ptMinor: sum('ptMinor'), tdsMinor: sum('tdsMinor'), otherDeductionMinor: sum('otherDeductionMinor'),
      employerCostMinor: sum('employerCostMinor') },
  };
}

export async function setSlipInputs(db: Database, companyId: string, runId: string, employeeId: string, b: { paidDays?: unknown; otherDeduction?: unknown }) {
  const run = await maybeOne<{ status: string; month_start: string }>(db, `SELECT status, month_start::text FROM payroll_runs WHERE company_id = $1 AND id = $2`, [companyId, runId]);
  if (!run) throw notFound('Payroll');
  if (run.status !== 'DRAFT') throw new AppError('POSTED', 409, 'This month is already posted.');
  const cur = await maybeOne<{ days_in_month: number }>(db, `SELECT days_in_month FROM payslips WHERE run_id = $1 AND employee_id = $2`, [runId, employeeId]);
  if (!cur) throw notFound('Payslip');
  if (b.paidDays !== undefined) {
    const d = Number(b.paidDays);
    if (!(d >= 0 && d <= cur.days_in_month) || Math.round(d * 2) !== d * 2) throw invalid(`Paid days: 0 to ${cur.days_in_month}, in half days`);
    await db.query(`UPDATE payslips SET paid_days = $3 WHERE run_id = $1 AND employee_id = $2`, [runId, employeeId, d]);
  }
  if (b.otherDeduction !== undefined) await db.query(`UPDATE payslips SET other_ded_minor = $3 WHERE run_id = $1 AND employee_id = $2`, [runId, employeeId, toPaise(b.otherDeduction, 'Other deduction')]);
  await refreshRun(db, companyId, runId, run.month_start);
  return runDetail(db, companyId, runId);
}

/** The payroll ledgers, made the first time they are needed, each under its natural group. */
async function payrollLedger(db: Database, companyId: string, name: string, groupCode: string, userId: string) {
  const l = await maybeOne<{ id: string }>(db, `SELECT id FROM ledgers WHERE company_id = $1 AND lower(name) = lower($2)`, [companyId, name]);
  if (l) return l.id;
  const g = await one<{ id: string }>(db, `SELECT id FROM ledger_groups WHERE company_id = $1 AND system_code = $2`, [companyId, groupCode]);
  return (await createLedger(db, companyId, { name, groupId: g.id }, userId)).id;
}

/** Posts the month: salaries and employer contributions against what is now owed to staff, PF, ESI, PT and TDS. */
export async function postRun(db: Database, companyId: string, runId: string, userId: string) {
  const r = await runDetail(db, companyId, runId);
  if (r.status === 'POSTED') throw new AppError('POSTED', 409, 'This month is already posted.');
  if (!r.slips.length) throw invalid('Nobody to pay this month: add employees first.');
  const t = r.totals;
  const L = (name: string, code: string) => payrollLedger(db, companyId, name, code, userId);
  const rs = (m: bigint) => `${m / 100n}.${String(m % 100n).padStart(2, '0')}`;
  const lines: { ledgerId: string; side: 'DR' | 'CR'; amount: string }[] = [];
  const add = async (name: string, code: string, side: 'DR' | 'CR', m: bigint) => { if (m > 0n) lines.push({ ledgerId: await L(name, code), side, amount: rs(m) }); };
  await add('Salaries & Wages', 'INDIRECT_EXPENSES', 'DR', t.grossMinor);
  await add('Employer PF Contribution', 'INDIRECT_EXPENSES', 'DR', t.employerPfMinor);
  await add('Employer ESI Contribution', 'INDIRECT_EXPENSES', 'DR', t.esiEmployerMinor);
  await add('Salary Payable', 'CURRENT_LIABILITIES', 'CR', t.netMinor);
  await add('PF Payable', 'CURRENT_LIABILITIES', 'CR', t.pfEmployeeMinor + t.employerPfMinor);
  await add('ESI Payable', 'CURRENT_LIABILITIES', 'CR', t.esiEmployeeMinor + t.esiEmployerMinor);
  await add('Professional Tax Payable', 'DUTIES_TAXES', 'CR', t.ptMinor);
  await add('TDS on Salary Payable', 'DUTIES_TAXES', 'CR', t.tdsMinor);
  await add('Salary Advances', 'LOANS_ADVANCES', 'CR', t.otherDeductionMinor);
  if (lines.length < 2) throw invalid('Nothing to post: every payslip is zero.');
  const v = await postVoucher(db, companyId, {
    voucherType: 'JOURNAL', date: monthEnd(`${r.month}-01`), narration: `Salaries for ${r.month} (${r.slips.length} employee${r.slips.length === 1 ? '' : 's'})`,
    entries: lines, confirmWarnings: true,
  }, { source: 'SYSTEM', idempotencyKey: `payroll:${runId}`, userId });
  await db.query(`UPDATE payroll_runs SET status = 'POSTED', voucher_id = $2 WHERE id = $1`, [runId, v.id]);
  return runDetail(db, companyId, runId);
}

/** Pays the month's net salaries from a bank (one payment against Salary Payable). */
export async function payRun(db: Database, companyId: string, runId: string, bankLedgerId: unknown, date: unknown, userId: string) {
  const r = await runDetail(db, companyId, runId);
  if (r.status !== 'POSTED') throw invalid('Post the month first.');
  if (r.paymentId) throw new AppError('PAID', 409, `Already paid (Payment ${r.paymentNo}).`);
  if (typeof bankLedgerId !== 'string' || typeof date !== 'string') throw invalid('Choose the bank and the date');
  const payable = await payrollLedger(db, companyId, 'Salary Payable', 'CURRENT_LIABILITIES', userId);
  const rs = (m: bigint) => `${m / 100n}.${String(m % 100n).padStart(2, '0')}`;
  const v = await postVoucher(db, companyId, {
    voucherType: 'PAYMENT', date, narration: `Salaries for ${r.month} paid`,
    entries: [{ ledgerId: payable, side: 'DR', amount: rs(r.totals.netMinor) }, { ledgerId: bankLedgerId, side: 'CR', amount: rs(r.totals.netMinor) }], confirmWarnings: true,
  }, { source: 'SYSTEM', idempotencyKey: `payroll-pay:${runId}`, userId });
  await db.query(`UPDATE payroll_runs SET payment_id = $2 WHERE id = $1`, [runId, v.id]);
  return runDetail(db, companyId, runId);
}

/** Payslips as a PDF: one employee, or everyone (one page each). */
export async function payslipsPdf(db: Db, companyId: string, runId: string, employeeId?: string) {
  const r = await runDetail(db, companyId, runId);
  const co = await one<{ name: string; gstin: string | null }>(db, `SELECT name, gstin FROM companies WHERE id = $1`, [companyId]);
  const emps = new Map((await many<EmpRow>(db, `SELECT ${EMP_COLS} FROM employees WHERE company_id = $1`, [companyId])).map((e) => [e.id, e]));
  const slips = r.slips.filter((s) => !employeeId || s.employeeId === employeeId);
  if (!slips.length) throw notFound('Payslip');
  const inr = (v: unknown) => {
    const m = BigInt(String(v ?? '0')), r0 = (m / 100n).toString(), p = String(m % 100n).padStart(2, '0');
    return `${r0.length > 3 ? `${r0.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${r0.slice(-3)}` : r0}.${p}`;
  };
  const monthName = new Date(`${r.month}-01T00:00:00Z`).toLocaleString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const L: PdfLine[] = [];
  slips.forEach((s, i) => {
    const e = emps.get(s.employeeId)!;
    const f = s as unknown as Payslip & { earnings: Record<string, string> };
    const row = (a: string, av: unknown, b: string, bv: unknown) => ({ text: `${a.padEnd(22)}${(av === '' ? '' : inr(av)).padStart(12)}     ${b.padEnd(22)}${(bv === '' ? '' : inr(bv)).padStart(12)}`, font: 'F3' as const, size: 9.5 });
    if (i > 0) L.push({ pageBreak: true });
    L.push({ text: co.name, font: 'F2', size: 15 }, ...(co.gstin ? [{ text: `GSTIN ${co.gstin}`, size: 9 }] : []),
      { text: `Payslip for ${monthName}`, font: 'F2', size: 12, gapBefore: 10 },
      { text: `${e.name}${e.code ? ` (${e.code})` : ''}${e.designation ? ` · ${e.designation}` : ''}`, size: 10, gapBefore: 4 },
      { text: [e.pan && `PAN ${e.pan}`, e.uan && `UAN ${e.uan}`, e.esic_no && `ESIC ${e.esic_no}`].filter(Boolean).join('   ') || ' ', size: 9 },
      { text: `Paid days ${s.paidDays} of ${s.daysInMonth}${e.bank_account ? `   Bank A/c ${e.bank_account}${e.ifsc ? ` (${e.ifsc})` : ''}` : ''}`, size: 9 },
      { rule: true, gapBefore: 6 },
      { text: `${'Earnings'.padEnd(22)}${'Rs.'.padStart(12)}     ${'Deductions'.padEnd(22)}${'Rs.'.padStart(12)}`, font: 'F3', size: 9.5 },
      { rule: true },
      row('Basic', f.earnings.basic, 'Provident Fund', f.pfEmployeeMinor),
      row('House rent allowance', f.earnings.hra, 'ESI', f.esiEmployeeMinor),
      row('Special allowance', f.earnings.special, 'Professional tax', f.ptMinor),
      row('Other allowance', f.earnings.other, 'TDS', f.tdsMinor),
      row('', '', 'Other deductions', f.otherDeductionMinor),
      { rule: true },
      row('Gross earnings', f.grossMinor, 'Total deductions', f.deductionsMinor),
      { rule: true },
      { text: `Net pay: Rs. ${inr(f.netMinor)}`, font: 'F2', size: 12, gapBefore: 6 },
      { text: `Employer contributions (not deducted): PF Rs. ${inr(BigInt(String(f.epsMinor)) + BigInt(String(f.epfEmployerMinor)))} (pension Rs. ${inr(f.epsMinor)}), ESI Rs. ${inr(f.esiEmployerMinor)}`, size: 8.5, gapBefore: 10 },
      { text: 'This is a computer-generated payslip.', size: 8, gapBefore: 14 });
  });
  const name = employeeId ? `Payslip-${r.month}-${slips[0].name.replace(/[^\w-]+/g, '_').slice(0, 40)}.pdf` : `Payslips-${r.month}.pdf`;
  return { file: pdfDocument(L, `Payslips ${r.month}`), name };
}
