import { many, maybeOne, type Db } from '../db/client';
import { AppError, invalid, notFound } from '../lib/errors';
import { isIsoDate } from '../lib/dates';
import { hiddenVouchers } from '../ledger/remove';
import { toMinor } from '../lib/money';

/**
 * Bank reconciliation. Every entry on a bank ledger is either cleared (it appeared in the bank statement, on a date)
 * or not yet. As at a date:
 *   balance as per bank = balance as per books − deposits not yet credited by the bank + payments not yet debited
 * and whatever is left against the statement balance typed in is the unexplained difference.
 * Amounts are paise; on a bank ledger a positive entry is money in (a debit), a negative one money out.
 */

export async function bankLedgers(db: Db, companyId: string) {
  return many<{ id: string; name: string }>(db,
    `WITH grp AS (SELECT path FROM ledger_groups WHERE company_id = $1 AND system_code IN ('BANK_ACCOUNTS', 'BANK_OD'))
     SELECT l.id, l.name FROM ledgers l JOIN ledger_groups g ON g.id = l.group_id
      WHERE l.company_id = $1 AND EXISTS (SELECT 1 FROM grp WHERE g.path <@ grp.path) ORDER BY l.name`, [companyId]);
}

async function assertBank(db: Db, companyId: string, ledgerId: string) {
  if (!(await bankLedgers(db, companyId)).some((l) => l.id === ledgerId)) throw notFound('Bank account');
}

interface Row {
  id: string; date: string; voucherId: string; voucherNo: string; type: string; party: string | null; narration: string | null;
  amountMinor: bigint; clearedOn: string | null; how: string | null; suggestedOn: string | null;
}

/** Imported statement lines already linked to a voucher on this bank: the date the bank shows for each entry. */
async function statementDates(db: Db, companyId: string, ledgerId: string) {
  const rows = await many<{ voucher_id: string; entry_date: string; amount_minor: bigint }>(db,
    `SELECT COALESCE(de.voucher_id, de.matched_voucher_id) AS voucher_id, de.entry_date::text, de.amount_minor
       FROM document_entries de JOIN documents d ON d.id = de.document_id
      WHERE de.company_id = $1 AND d.bank_ledger_id = $2 AND de.kind = 'BANK_LINE' AND de.entry_date IS NOT NULL
        AND COALESCE(de.voucher_id, de.matched_voucher_id) IS NOT NULL`, [companyId, ledgerId]);
  return new Map(rows.map((r) => [r.voucher_id, r.entry_date]));
}

export async function reconciliation(db: Db, companyId: string, ledgerId: string, asOf: string) {
  await assertBank(db, companyId, ledgerId);
  const entries = await many<{ id: string; date: string; voucher_id: string; voucher_no: string; type: string; party: string | null; narration: string | null; amount: bigint; cleared_on: string | null; how: string | null }>(db,
    `SELECT e.id::text, e.voucher_date::text AS date, v.id AS voucher_id, v.voucher_no, t.base_type AS type, cp.legal_name AS party, v.narration,
            e.amount_minor AS amount, c.cleared_on::text, c.how
       FROM ledger_entries e JOIN vouchers v ON v.id = e.voucher_id JOIN voucher_types t ON t.id = v.voucher_type_id
       LEFT JOIN counterparties cp ON cp.id = v.counterparty_id
       LEFT JOIN bank_clearings c ON c.ledger_entry_id = e.id
      WHERE e.company_id = $1 AND e.ledger_id = $2 AND e.voucher_date <= $3 AND v.id NOT IN (${hiddenVouchers('$1')})
      ORDER BY e.voucher_date, e.id`, [companyId, ledgerId, asOf]);
  const bank = await statementDates(db, companyId, ledgerId);
  // The opening balance is already in the bank on the day the books start, so it counts as cleared from the start.
  const rows: Row[] = entries.map((e) => ({
    id: e.id, date: e.date, voucherId: e.voucher_id, voucherNo: e.voucher_no, type: e.type, party: e.party, narration: e.narration,
    amountMinor: e.amount, clearedOn: e.cleared_on ?? (e.type === 'OPENING' ? e.date : null), how: e.how ?? (e.type === 'OPENING' ? 'OPENING' : null),
    suggestedOn: !e.cleared_on && bank.get(e.voucher_id) && bank.get(e.voucher_id)! >= e.date ? bank.get(e.voucher_id)! : null,
  }));
  // Pending as at the date: never cleared, or cleared only after it.
  const pending = rows.filter((r) => !r.clearedOn || r.clearedOn > asOf);
  const booksMinor = rows.reduce((s, r) => s + r.amountMinor, 0n);
  const depositsPendingMinor = pending.filter((r) => r.amountMinor > 0n).reduce((s, r) => s + r.amountMinor, 0n);
  const paymentsPendingMinor = pending.filter((r) => r.amountMinor < 0n).reduce((s, r) => s - r.amountMinor, 0n);
  const expectedBankMinor = booksMinor - depositsPendingMinor + paymentsPendingMinor;
  const st = await maybeOne<{ as_on: string; balance_minor: bigint }>(db,
    `SELECT as_on::text, balance_minor FROM bank_statement_balances WHERE company_id = $1 AND ledger_id = $2 AND as_on = $3`, [companyId, ledgerId, asOf]);
  // Recently cleared ones stay listed (for undo): cleared within the 45 days up to the date.
  const recent = rows.filter((r) => r.how !== 'OPENING' && r.clearedOn && r.clearedOn <= asOf && r.clearedOn >= shiftDays(asOf, -45));
  return {
    asOf, ledgerId,
    booksMinor, depositsPendingMinor, paymentsPendingMinor, expectedBankMinor,
    statementMinor: st?.balance_minor ?? null,
    differenceMinor: st ? st.balance_minor - expectedBankMinor : null,
    pending, recentlyCleared: recent.reverse(),
    suggestions: pending.filter((r) => r.suggestedOn && r.suggestedOn <= asOf).length,
  };
}

function shiftDays(iso: string, days: number) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Marks entries as cleared on a date (each no earlier than its own date). */
export async function clearEntries(db: Db, companyId: string, ledgerId: string, entryIds: unknown, clearedOn: unknown, userId: string, how: 'MANUAL' | 'STATEMENT' = 'MANUAL') {
  await assertBank(db, companyId, ledgerId);
  if (!Array.isArray(entryIds) || entryIds.length === 0 || entryIds.length > 2000) throw invalid('Choose the entries to mark');
  if (typeof clearedOn !== 'string' || !isIsoDate(clearedOn)) throw invalid('Enter the date the bank shows');
  const ids = entryIds.map((x) => String(x));
  if (!ids.every((x) => /^\d+$/.test(x))) throw invalid('Unknown entry');
  const rows = await many<{ id: string; voucher_date: string }>(db,
    `SELECT id::text, voucher_date::text FROM ledger_entries WHERE company_id = $1 AND ledger_id = $2 AND id = ANY($3::bigint[])`, [companyId, ledgerId, ids]);
  if (rows.length !== ids.length) throw invalid('Some entries are not on this bank account');
  const early = rows.find((r) => clearedOn < r.voucher_date);
  if (early) throw new AppError('BEFORE_ENTRY', 422, `The bank date cannot be before the entry itself (${early.voucher_date}).`);
  for (const r of rows) {
    await db.query(
      `INSERT INTO bank_clearings (ledger_entry_id, company_id, ledger_id, cleared_on, how, cleared_by) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (ledger_entry_id) DO UPDATE SET cleared_on = EXCLUDED.cleared_on, how = EXCLUDED.how, cleared_by = EXCLUDED.cleared_by, cleared_at = now()`,
      [r.id, companyId, ledgerId, clearedOn, how, userId]);
  }
  return { cleared: rows.length };
}

export async function unclearEntries(db: Db, companyId: string, ledgerId: string, entryIds: unknown) {
  await assertBank(db, companyId, ledgerId);
  if (!Array.isArray(entryIds) || !entryIds.every((x) => /^\d+$/.test(String(x)))) throw invalid('Choose the entries');
  const r = await db.query(`DELETE FROM bank_clearings WHERE company_id = $1 AND ledger_id = $2 AND ledger_entry_id = ANY($3::bigint[])`,
    [companyId, ledgerId, entryIds.map(String)]);
  return { uncleared: r.affectedRows ?? 0 };
}

/** Clears every pending entry that an imported bank statement already shows, on the statement's date. */
export async function clearFromStatements(db: Db, companyId: string, ledgerId: string, asOf: string, userId: string) {
  const rec = await reconciliation(db, companyId, ledgerId, asOf);
  let cleared = 0;
  for (const r of rec.pending) {
    if (r.suggestedOn && r.suggestedOn <= asOf && !r.clearedOn) {
      await clearEntries(db, companyId, ledgerId, [r.id], r.suggestedOn, userId, 'STATEMENT');
      cleared++;
    }
  }
  return { cleared };
}

/** The closing balance printed on the bank statement for a date (positive = money in the account). */
export async function setStatementBalance(db: Db, companyId: string, ledgerId: string, asOn: unknown, amount: unknown) {
  await assertBank(db, companyId, ledgerId);
  if (typeof asOn !== 'string' || !isIsoDate(asOn)) throw invalid('Enter the statement date');
  if (amount === null || amount === '') {
    await db.query(`DELETE FROM bank_statement_balances WHERE company_id = $1 AND ledger_id = $2 AND as_on = $3`, [companyId, ledgerId, asOn]);
    return { ok: true };
  }
  const text = String(amount).replace(/[,\s₹]/g, '');
  if (!/^-?\d{1,13}(\.\d{1,2})?$/.test(text)) throw invalid('Enter the balance as a number, e.g. 125000.50 (minus for an overdraft)');
  const minor = toMinor(text);
  await db.query(
    `INSERT INTO bank_statement_balances (company_id, ledger_id, as_on, balance_minor) VALUES ($1,$2,$3,$4)
     ON CONFLICT (company_id, ledger_id, as_on) DO UPDATE SET balance_minor = EXCLUDED.balance_minor, updated_at = now()`,
    [companyId, ledgerId, asOn, minor]);
  return { ok: true };
}
