import { many, one, type Db } from '../db/client';
import { invalid, notFound } from '../lib/errors';

/**
 * Budget vs actual for income and expense ledgers, month by month through a financial year. Budgets are positive
 * amounts; actuals are shown the same way round (income as money earned, expenses as money spent), so a positive
 * variance is always good: more income or less spending than planned.
 */
const MONTH_RE = /^\d{4}-\d{2}-01$/;

export function fyMonths(fy: number, fyStartMonth: number): string[] {
  // FY label year: FY 2026-27 is 2027 when it starts in April.
  const startYear = fyStartMonth === 1 ? fy : fy - 1;
  return Array.from({ length: 12 }, (_, i) => {
    const m = (fyStartMonth - 1 + i) % 12, y = startYear + Math.floor((fyStartMonth - 1 + i) / 12);
    return `${y}-${String(m + 1).padStart(2, '0')}-01`;
  });
}

export async function budgetReport(db: Db, companyId: string, fy: number) {
  if (!Number.isInteger(fy) || fy < 2000 || fy > 2100) throw invalid('Choose a financial year');
  const co = await one<{ fy_start_month: number }>(db, `SELECT fy_start_month FROM companies WHERE id = $1`, [companyId]);
  const months = fyMonths(fy, co.fy_start_month);
  const end = new Date(Date.UTC(Number(months[11].slice(0, 4)), Number(months[11].slice(5, 7)), 0)).toISOString().slice(0, 10);
  const ledgers = await many<{ id: string; name: string; nature: 'INCOME' | 'EXPENSE'; group_name: string }>(db,
    `SELECT l.id, l.name, g.nature::text AS nature, g.name AS group_name FROM ledgers l JOIN ledger_groups g ON g.id = l.group_id
      WHERE l.company_id = $1 AND g.nature IN ('INCOME','EXPENSE') ORDER BY g.nature DESC, g.name, l.name`, [companyId]);
  const budgets = await many<{ ledger_id: string; m: string; amount: bigint }>(db,
    `SELECT ledger_id, month_start::text AS m, amount_minor AS amount FROM budgets WHERE company_id = $1 AND month_start BETWEEN $2 AND $3`, [companyId, months[0], months[11]]);
  const actuals = await many<{ ledger_id: string; m: string; amount: bigint }>(db,
    `SELECT ledger_id, to_char(date_trunc('month', voucher_date), 'YYYY-MM-DD') AS m, SUM(amount_minor)::bigint AS amount
       FROM ledger_entries WHERE company_id = $1 AND voucher_date BETWEEN $2 AND $3 GROUP BY ledger_id, 2`, [companyId, months[0], end]);
  const rows = ledgers.map((l) => {
    const sign = l.nature === 'INCOME' ? -1n : 1n;
    const budget = months.map((m) => budgets.find((b) => b.ledger_id === l.id && b.m === m)?.amount ?? 0n);
    const actual = months.map((m) => sign * (actuals.find((a) => a.ledger_id === l.id && a.m === m)?.amount ?? 0n));
    return { ledgerId: l.id, name: l.name, nature: l.nature, group: l.group_name, budget, actual };
  }).filter((r) => r.budget.some((x) => x !== 0n) || r.actual.some((x) => x !== 0n));
  return { fy, months, rows, ledgers: ledgers.map((l) => ({ id: l.id, name: l.name, nature: l.nature, group: l.group_name })) };
}

/** Sets a ledger's budget for the 12 months of a year (blank or 0 clears a month). */
export async function setBudget(db: Db, companyId: string, b: { ledgerId?: unknown; fy?: unknown; amounts?: unknown }, userId: string) {
  const fy = Number(b.fy);
  if (!Number.isInteger(fy)) throw invalid('Choose a financial year');
  if (typeof b.ledgerId !== 'string') throw invalid('Choose a ledger');
  const l = await many<{ id: string }>(db,
    `SELECT l.id FROM ledgers l JOIN ledger_groups g ON g.id = l.group_id WHERE l.company_id = $1 AND l.id = $2 AND g.nature IN ('INCOME','EXPENSE')`, [companyId, b.ledgerId]);
  if (!l.length) throw notFound('Income or expense ledger');
  if (!Array.isArray(b.amounts) || b.amounts.length !== 12) throw invalid('Give 12 monthly amounts');
  const co = await one<{ fy_start_month: number }>(db, `SELECT fy_start_month FROM companies WHERE id = $1`, [companyId]);
  const months = fyMonths(fy, co.fy_start_month);
  const amounts = b.amounts.map((a) => {
    const t = String(a ?? '').replace(/[,\s₹]/g, '');
    if (t === '') return 0n;
    if (!/^\d{1,13}(\.\d{1,2})?$/.test(t)) throw invalid(`"${a}" is not an amount`);
    const [r, p = ''] = t.split('.');
    return BigInt(r) * 100n + BigInt((p + '00').slice(0, 2));
  });
  for (let i = 0; i < 12; i++) {
    if (!MONTH_RE.test(months[i])) throw invalid('Bad month');
    if (amounts[i] === 0n) await db.query(`DELETE FROM budgets WHERE company_id = $1 AND ledger_id = $2 AND month_start = $3`, [companyId, b.ledgerId, months[i]]);
    else await db.query(
      `INSERT INTO budgets (company_id, ledger_id, month_start, amount_minor, updated_by) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (company_id, ledger_id, month_start) DO UPDATE SET amount_minor = EXCLUDED.amount_minor, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [companyId, b.ledgerId, months[i], amounts[i], userId]);
  }
  return { ok: true };
}
