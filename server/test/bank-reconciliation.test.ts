import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { openDb, one } from '../src/db/client';
import { seedDemo } from '../src/db/demo';
import { bankLedgers, clearEntries, reconciliation, setStatementBalance, unclearEntries } from '../src/banking/reconcile';
import { config } from '../src/config';

let db: PGlite;
let companyId: string;
let bank: string;
const user = config.localUserId;
const asOf = '2027-03-31';

beforeAll(async () => {
  db = await openDb();
  companyId = await seedDemo(db);
  bank = (await one<{ id: string }>(db, `SELECT id FROM ledgers WHERE company_id = $1 AND name = 'HDFC Bank'`, [companyId])).id;
}, 60_000);

describe('bank reconciliation', () => {
  it('lists the bank accounts', async () => {
    expect((await bankLedgers(db, companyId)).map((l) => l.name)).toContain('HDFC Bank');
  });

  it('starts with everything but the opening balance pending: bank = books less deposits plus payments not yet seen', async () => {
    const r = await reconciliation(db, companyId, bank, asOf);
    expect(r.pending.length).toBeGreaterThan(0);
    expect(r.pending.some((p) => p.type === 'OPENING')).toBe(false);       // already in the bank when the books start
    expect(r.expectedBankMinor).not.toBe(0n);
    expect(r.recentlyCleared).toEqual([]);
    // Books = the opening balance (cleared) plus the pending entries.
    const opening = (await one<{ s: bigint }>(db, `SELECT COALESCE(SUM(e.amount_minor),0)::bigint AS s FROM ledger_entries e JOIN vouchers v ON v.id = e.voucher_id JOIN voucher_types t ON t.id = v.voucher_type_id WHERE e.ledger_id = $1 AND t.base_type = 'OPENING'`, [bank])).s;
    expect(r.booksMinor).toBe(opening + r.pending.reduce((s, x) => s + x.amountMinor, 0n));
    expect(r.expectedBankMinor).toBe(r.booksMinor - r.depositsPendingMinor + r.paymentsPendingMinor);
    expect(r.differenceMinor).toBeNull();
  });

  it('clearing every entry makes the bank balance equal the books, and a matching statement leaves no difference', async () => {
    const r = await reconciliation(db, companyId, bank, asOf);
    // Each cleared on its own date.
    for (const e of r.pending) await clearEntries(db, companyId, bank, [e.id], e.date, user);
    const after = await reconciliation(db, companyId, bank, asOf);
    expect(after.pending).toEqual([]);
    expect(after.expectedBankMinor).toBe(after.booksMinor);
    await setStatementBalance(db, companyId, bank, asOf, (Number(after.booksMinor) / 100).toFixed(2));
    expect((await reconciliation(db, companyId, bank, asOf)).differenceMinor).toBe(0n);
  });

  it('an entry cleared after the date still counts as pending at the date', async () => {
    const r = await reconciliation(db, companyId, bank, asOf);
    const deposit = r.recentlyCleared.find((e) => e.amountMinor > 0n) ?? (await reconciliation(db, companyId, bank, '2099-01-01')).recentlyCleared.find((e) => e.amountMinor > 0n);
    const all = await db.query<{ id: string; date: string; amount: bigint }>(
      `SELECT e.id::text, e.voucher_date::text AS date, e.amount_minor AS amount FROM ledger_entries e WHERE e.ledger_id = $1 AND e.amount_minor > 0 ORDER BY e.voucher_date LIMIT 1`, [bank]);
    const d = all.rows[0];
    expect(deposit ?? d).toBeTruthy();
    await clearEntries(db, companyId, bank, [d.id], '2027-04-05', user);
    const at = await reconciliation(db, companyId, bank, asOf);
    expect(at.pending.map((p) => p.id)).toEqual([d.id]);
    expect(at.depositsPendingMinor).toBe(d.amount);
    expect(at.differenceMinor).toBe(d.amount);          // the statement does not show it yet
    await unclearEntries(db, companyId, bank, [d.id]);
    await clearEntries(db, companyId, bank, [d.id], d.date, user);
    expect((await reconciliation(db, companyId, bank, asOf)).differenceMinor).toBe(0n);
  });

  it('refuses a bank date before the entry, entries from another account, and bad balances', async () => {
    const e = await one<{ id: string; date: string }>(db, `SELECT id::text, voucher_date::text AS date FROM ledger_entries WHERE ledger_id = $1 ORDER BY voucher_date DESC LIMIT 1`, [bank]);
    await expect(clearEntries(db, companyId, bank, [e.id], '2000-01-01', user)).rejects.toThrow(/before the entry/);
    const cash = (await one<{ id: string }>(db, `SELECT e.id::text FROM ledger_entries e JOIN ledgers l ON l.id = e.ledger_id WHERE l.company_id = $1 AND l.name = 'Cash' LIMIT 1`, [companyId])).id;
    await expect(clearEntries(db, companyId, bank, [cash], '2027-01-01', user)).rejects.toThrow(/not on this bank/);
    const cashLedger = (await one<{ id: string }>(db, `SELECT id FROM ledgers WHERE company_id = $1 AND name = 'Cash'`, [companyId])).id;
    await expect(reconciliation(db, companyId, cashLedger, asOf)).rejects.toThrow(/Bank account/);
    await expect(setStatementBalance(db, companyId, bank, asOf, '12,00,000.505')).rejects.toThrow(/as a number/);
    await setStatementBalance(db, companyId, bank, asOf, '-1,500');
    expect((await reconciliation(db, companyId, bank, asOf)).statementMinor).toBe(-150000n);
  });
});
