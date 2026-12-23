import { many, one, type Db } from '../db/client';
import { invalid } from '../lib/errors';
import { isIsoDate } from '../lib/dates';
import { hiddenVouchers } from '../ledger/remove';

/**
 * Cash flow statement, direct method: every entry that moved cash or bank (bank overdrafts count as bank) in the
 * period, sorted by what the money was for — the other side of the entry, by its nearest standard group — into
 * operating, investing and financing activities. Opening + net flow = closing, always. Transfers between cash and
 * bank (contra) are not flows and are left out.
 */
const CASH_GROUPS = ['CASH_IN_HAND', 'BANK_ACCOUNTS', 'BANK_OD'];
type Activity = 'OPERATING' | 'INVESTING' | 'FINANCING';
const HEADS: Record<string, [Activity, string]> = {
  SUNDRY_DEBTORS: ['OPERATING', 'Customers'],
  SALES_ACCOUNTS: ['OPERATING', 'Cash sales and other sales income'], DIRECT_INCOMES: ['OPERATING', 'Cash sales and other sales income'],
  SUNDRY_CREDITORS: ['OPERATING', 'Suppliers'],
  PURCHASE_ACCOUNTS: ['OPERATING', 'Cash purchases and direct expenses'], DIRECT_EXPENSES: ['OPERATING', 'Cash purchases and direct expenses'],
  INDIRECT_EXPENSES: ['OPERATING', 'Expenses (rent, salaries, power…)'],
  INDIRECT_INCOMES: ['OPERATING', 'Other income (interest, commission…)'],
  DUTIES_TAXES: ['OPERATING', 'Taxes (GST, TDS)'],
  FIXED_ASSETS: ['INVESTING', 'Fixed assets'], INVESTMENTS: ['INVESTING', 'Investments'],
  CAPITAL_ACCOUNT: ['FINANCING', 'Capital and drawings'], RESERVES_SURPLUS: ['FINANCING', 'Capital and drawings'],
  LOANS_LIABILITY: ['FINANCING', 'Loans'], SECURED_LOANS: ['FINANCING', 'Loans'], UNSECURED_LOANS: ['FINANCING', 'Loans'],
};
const OTHER: [Activity, string] = ['OPERATING', 'Other items (deposits, advances, provisions)'];

export async function cashFlow(db: Db, companyId: string, from: string, to: string) {
  if (!isIsoDate(from) || !isIsoDate(to) || from > to) throw invalid('Choose a valid period');
  // Each ledger with the code of its nearest standard group.
  const ledgers = new Map((await many<{ id: string; code: string | null }>(db,
    `SELECT l.id, (SELECT s.system_code FROM ledger_groups s WHERE s.company_id = l.company_id AND s.system_code IS NOT NULL AND g.path <@ s.path
                    ORDER BY nlevel(s.path) DESC LIMIT 1) AS code
       FROM ledgers l JOIN ledger_groups g ON g.id = l.group_id WHERE l.company_id = $1`, [companyId])).map((l) => [l.id, l.code]));
  const isCash = (id: string) => CASH_GROUPS.includes(ledgers.get(id) ?? '');
  const cashIds = [...ledgers.keys()].filter(isCash);
  const balance = async (cmp: '<' | '<=', d: string) => (await one<{ s: bigint }>(db,
    `SELECT COALESCE(SUM(amount_minor), 0)::bigint AS s FROM ledger_entries WHERE company_id = $1 AND ledger_id = ANY($2::uuid[]) AND voucher_date ${cmp} $3`, [companyId, cashIds, d])).s;
  const opening = await balance('<', from), closing = await balance('<=', to);

  const entries = await many<{ voucher_id: string; ledger_id: string; amount: bigint }>(db,
    `SELECT e.voucher_id, e.ledger_id, e.amount_minor AS amount FROM ledger_entries e
      WHERE e.company_id = $1 AND e.voucher_date BETWEEN $2 AND $3 AND e.voucher_id NOT IN (${hiddenVouchers('$1')})
        AND e.voucher_id IN (SELECT voucher_id FROM ledger_entries WHERE company_id = $1 AND ledger_id = ANY($4::uuid[]) AND voucher_date BETWEEN $2 AND $3)`,
    [companyId, from, to, cashIds]);
  const lines = new Map<string, { activity: Activity; head: string; inMinor: bigint; outMinor: bigint }>();
  for (const e of entries) {
    if (isCash(e.ledger_id)) continue;            // the cash side itself; a contra has no other side
    const [activity, head] = HEADS[ledgers.get(e.ledger_id) ?? ''] ?? OTHER;
    const effect = -e.amount;                     // a credit to the other side is money in
    const l = lines.get(head) ?? { activity, head, inMinor: 0n, outMinor: 0n };
    if (effect > 0n) l.inMinor += effect; else l.outMinor -= effect;
    lines.set(head, l);
  }
  const order: Activity[] = ['OPERATING', 'INVESTING', 'FINANCING'];
  const sections = order.map((a) => {
    const rows = [...lines.values()].filter((l) => l.activity === a).map((l) => ({ ...l, netMinor: l.inMinor - l.outMinor }));
    return { activity: a, rows, netMinor: rows.reduce((s, r) => s + r.netMinor, 0n) };
  });
  const net = sections.reduce((s, x) => s + x.netMinor, 0n);
  return { from, to, openingMinor: opening, closingMinor: closing, netMinor: net, sections, balanced: opening + net === closing };
}
