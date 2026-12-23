import { many, maybeOne, one, type Db } from '../db/client';
import { AppError, invalid, notFound } from '../lib/errors';
import { isIsoDate } from '../lib/dates';
import { hiddenVouchers } from '../ledger/remove';

/**
 * Cost centres: projects, branches or sites an entry belongs to, for a profit and loss per centre. A whole entry
 * carries one centre; its income and expense lines count towards it. Entries can be tagged when posted (the
 * "costCentreId" of the voucher input) or later from the entry itself.
 */
export async function listCostCentres(db: Db, companyId: string) {
  return many<{ id: string; name: string; active: boolean }>(db, `SELECT id, name, active FROM cost_centres WHERE company_id = $1 ORDER BY active DESC, name`, [companyId]);
}

export async function createCostCentre(db: Db, companyId: string, nameRaw: unknown) {
  const name = typeof nameRaw === 'string' ? nameRaw.trim().slice(0, 80) : '';
  if (!name) throw invalid('Enter a name, e.g. "Site: Hinjewadi tower" or "Branch: Pune"');
  if (await maybeOne(db, `SELECT 1 FROM cost_centres WHERE company_id = $1 AND lower(name) = lower($2)`, [companyId, name])) throw new AppError('EXISTS', 409, `There is already a cost centre called ${name}.`);
  return one<{ id: string; name: string }>(db, `INSERT INTO cost_centres (company_id, name) VALUES ($1,$2) RETURNING id, name`, [companyId, name]);
}

export async function updateCostCentre(db: Db, companyId: string, id: string, b: { name?: unknown; active?: unknown }) {
  const cc = await maybeOne(db, `SELECT 1 FROM cost_centres WHERE company_id = $1 AND id = $2`, [companyId, id]);
  if (!cc) throw notFound('Cost centre');
  if (typeof b.name === 'string' && b.name.trim()) {
    if (await maybeOne(db, `SELECT 1 FROM cost_centres WHERE company_id = $1 AND lower(name) = lower($2) AND id <> $3`, [companyId, b.name.trim(), id])) throw new AppError('EXISTS', 409, 'That name is taken.');
    await db.query(`UPDATE cost_centres SET name = $3 WHERE company_id = $1 AND id = $2`, [companyId, id, b.name.trim().slice(0, 80)]);
  }
  if (typeof b.active === 'boolean') await db.query(`UPDATE cost_centres SET active = $3 WHERE company_id = $1 AND id = $2`, [companyId, id, b.active]);
  return { ok: true };
}

/** Puts an entry under a cost centre (null takes it out). Used at posting time and from the entry screen. */
export async function tagVoucher(db: Db, companyId: string, voucherId: string, costCentreId: string | null, userId: string) {
  if (costCentreId === null) {
    await db.query(`DELETE FROM voucher_cost_centres WHERE company_id = $1 AND voucher_id = $2`, [companyId, voucherId]);
    return { ok: true };
  }
  const cc = await maybeOne<{ active: boolean }>(db, `SELECT active FROM cost_centres WHERE company_id = $1 AND id = $2`, [companyId, costCentreId]);
  if (!cc) throw notFound('Cost centre');
  if (!cc.active) throw invalid('That cost centre is closed. Reopen it first.');
  const v = await maybeOne(db, `SELECT 1 FROM vouchers WHERE company_id = $1 AND id = $2`, [companyId, voucherId]);
  if (!v) throw notFound('Entry');
  await db.query(
    `INSERT INTO voucher_cost_centres (voucher_id, company_id, cost_centre_id, set_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (voucher_id) DO UPDATE SET cost_centre_id = EXCLUDED.cost_centre_id, set_by = EXCLUDED.set_by, set_at = now()`,
    [voucherId, companyId, costCentreId, userId]);
  return { ok: true };
}

/** Income, expenses and profit per cost centre for a period, with the lines by ledger. */
export async function costCentreReport(db: Db, companyId: string, from: string, to: string) {
  if (!isIsoDate(from) || !isIsoDate(to) || from > to) throw invalid('Choose a valid period');
  const rows = await many<{ cc: string | null; ledger_id: string; ledger: string; nature: 'INCOME' | 'EXPENSE'; amount: bigint }>(db,
    `SELECT t.cost_centre_id AS cc, l.id AS ledger_id, l.name AS ledger, g.nature::text AS nature, SUM(e.amount_minor)::bigint AS amount
       FROM ledger_entries e JOIN ledgers l ON l.id = e.ledger_id JOIN ledger_groups g ON g.id = l.group_id
       LEFT JOIN voucher_cost_centres t ON t.voucher_id = e.voucher_id
      WHERE e.company_id = $1 AND e.voucher_date BETWEEN $2 AND $3 AND g.nature IN ('INCOME','EXPENSE')
        AND e.voucher_id NOT IN (${hiddenVouchers('$1')})
      GROUP BY 1, 2, 3, 4`, [companyId, from, to]);
  const centres = await listCostCentres(db, companyId);
  const build = (id: string | null, name: string, active = true) => {
    const mine = rows.filter((r) => r.cc === id);
    const lines = mine.map((r) => ({ ledgerId: r.ledger_id, ledger: r.ledger, nature: r.nature, amountMinor: r.nature === 'INCOME' ? -r.amount : r.amount }))
      .filter((l) => l.amountMinor !== 0n).sort((a, b) => (a.nature === b.nature ? (b.amountMinor > a.amountMinor ? 1 : -1) : a.nature === 'INCOME' ? -1 : 1));
    const income = lines.filter((l) => l.nature === 'INCOME').reduce((s, l) => s + l.amountMinor, 0n);
    const expense = lines.filter((l) => l.nature === 'EXPENSE').reduce((s, l) => s + l.amountMinor, 0n);
    return { id, name, active, incomeMinor: income, expenseMinor: expense, profitMinor: income - expense, lines };
  };
  return { from, to, centres: centres.map((c) => build(c.id, c.name, c.active)), unassigned: build(null, 'Not assigned') };
}
