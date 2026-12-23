import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { openDb, one } from '../src/db/client';
import { seedDemo } from '../src/db/demo';
import { alterVoucher, postVoucher, verifyChain } from '../src/ledger/post';
import { createItem, createLedger, createParty } from '../src/ledger/masters';
import { deleteGroup, deleteItem, deleteLedger, deleteParty, deleteVoucher, listRemovals } from '../src/ledger/remove';
import { trialBalance } from '../src/reports/financials';
import { daybook, ledgerStatement } from '../src/reports/registers';
import { todayIST } from '../src/lib/dates';
import { config } from '../src/config';

let db: PGlite;
let companyId: string;
const user = config.localUserId;
const today = todayIST();
const id = async (sql: string, ...p: unknown[]) => (await one<{ id: string }>(db, sql, [companyId, ...p])).id;

beforeAll(async () => {
  db = await openDb();
  companyId = await seedDemo(db);
}, 60_000);

describe('deleting and editing entries', () => {
  it('deletes a sale: the books read as if it was never posted, and the log keeps it', async () => {
    const cash = await id(`SELECT id FROM ledgers WHERE company_id = $1 AND system_code = 'CASH'`);
    const sales = await id(`SELECT id FROM ledgers WHERE company_id = $1 AND name = 'Sales'`);
    const before = await trialBalance(db, companyId, today);
    const v = await postVoucher(db, companyId, { voucherType: 'SALES', date: today, paymentMode: 'CASH', items: [{ ledgerId: sales, amount: '1000', gstRate: '18' }] },
      { source: 'MANUAL', idempotencyKey: 'del-1', userId: user });
    const r = await deleteVoucher(db, companyId, v.id, { userId: user, reason: 'Entered twice' });
    expect(r.deleted).toBe(v.voucherNo);

    const after = await trialBalance(db, companyId, today);
    expect(after.totalDebitMinor).toBe(before.totalDebitMinor);
    expect(after.groups).toEqual(before.groups);
    const day = await daybook(db, companyId, today, today) as { voucherNo: string }[];
    expect(day.map((d) => d.voucherNo)).not.toContain(v.voucherNo);
    expect(day.map((d) => d.voucherNo)).not.toContain(r.reversalNo);
    const st = await ledgerStatement(db, companyId, cash, today, today);
    expect(st.lines.map((l) => l.voucherNo)).not.toContain(v.voucherNo);
    expect(st.closingMinor).toBe(st.openingMinor + st.totalDebitMinor - st.totalCreditMinor);

    const log = await listRemovals(db, companyId) as { voucherNo: string; kind: string; reason: string }[];
    expect(log.find((x) => x.voucherNo === v.voucherNo)).toMatchObject({ kind: 'DELETED', reason: 'Entered twice' });
    expect((await verifyChain(db, companyId)).ok).toBe(true);
    await expect(deleteVoucher(db, companyId, v.id, { userId: user })).rejects.toMatchObject({ code: 'ALREADY_REMOVED' });
    // The cancelling entry is numbered after the original, so the next sale takes the very next number.
    expect(r.reversalNo).toBe(`${v.voucherNo}-C`);
    const next = await postVoucher(db, companyId, { voucherType: 'SALES', date: today, paymentMode: 'CASH', items: [{ ledgerId: sales, amount: '10', gstRate: '0' }] },
      { source: 'MANUAL', idempotencyKey: 'del-next', userId: user });
    const seq = (no: string) => Number(no.split('/').pop());
    expect(seq(next.voucherNo)).toBe(seq(v.voucherNo) + 1);
  });

  it('edits a voucher: only the new version shows, and the log links the old one to it', async () => {
    const cash = await id(`SELECT id FROM ledgers WHERE company_id = $1 AND system_code = 'CASH'`);
    const rent = await id(`SELECT id FROM ledgers WHERE company_id = $1 AND name = 'Rent'`);
    const pay = (amount: string) => ({ voucherType: 'PAYMENT', date: today, entries: [{ ledgerId: rent, side: 'DR', amount }, { ledgerId: cash, side: 'CR', amount }] });
    const v = await postVoucher(db, companyId, pay('500'), { source: 'MANUAL', idempotencyKey: 'edit-1', userId: user });
    const { posted } = await alterVoucher(db, companyId, v.id, pay('750'), { source: 'MANUAL', idempotencyKey: 'edit-2', userId: user });
    const day = await daybook(db, companyId, today, today) as { voucherNo: string }[];
    expect(day.map((d) => d.voucherNo)).toContain(posted.voucherNo);
    expect(day.map((d) => d.voucherNo)).not.toContain(v.voucherNo);
    const log = await listRemovals(db, companyId) as { voucherNo: string; kind: string; replacedByNo: string }[];
    expect(log.find((x) => x.voucherNo === v.voucherNo)).toMatchObject({ kind: 'EDITED', replacedByNo: posted.voucherNo });
  });

  it('refuses to delete inside locked books', async () => {
    const cash = await id(`SELECT id FROM ledgers WHERE company_id = $1 AND system_code = 'CASH'`);
    const rent = await id(`SELECT id FROM ledgers WHERE company_id = $1 AND name = 'Rent'`);
    const v = await postVoucher(db, companyId, { voucherType: 'PAYMENT', date: today, entries: [{ ledgerId: rent, side: 'DR', amount: '10' }, { ledgerId: cash, side: 'CR', amount: '10' }] },
      { source: 'MANUAL', idempotencyKey: 'lock-1', userId: user });
    await db.query(`UPDATE companies SET lock_date = $2 WHERE id = $1`, [companyId, today]);
    try {
      await expect(deleteVoucher(db, companyId, v.id, { userId: user })).rejects.toMatchObject({ code: 'PERIOD_LOCKED' });
    } finally {
      await db.query(`UPDATE companies SET lock_date = NULL WHERE id = $1`, [companyId]);
    }
  });
});

describe('deleting masters', () => {
  it('deletes unused masters and refuses used or standard ones', async () => {
    const fresh = await createParty(db, companyId, { name: 'Never Used Traders', kind: 'CUSTOMER' }, user);
    expect((await deleteParty(db, companyId, fresh.id, user)).deleted).toBe('Never Used Traders');
    const rajesh = await id(`SELECT id FROM counterparties WHERE company_id = $1 AND legal_name = 'Rajesh Traders'`);
    await expect(deleteParty(db, companyId, rajesh, user)).rejects.toMatchObject({ code: 'IN_USE' });

    const cash = await id(`SELECT id FROM ledgers WHERE company_id = $1 AND system_code = 'CASH'`);
    await expect(deleteLedger(db, companyId, cash, user)).rejects.toThrow(/standard ledger/);
    const group = await id(`SELECT id FROM ledger_groups WHERE company_id = $1 AND system_code = 'INDIRECT_EXPENSES'`);
    const spare = await createLedger(db, companyId, { name: 'Spare Ledger', groupId: group }, user);
    expect((await deleteLedger(db, companyId, spare.id, user)).deleted).toBe('Spare Ledger');
    await expect(deleteGroup(db, companyId, group, user)).rejects.toThrow(/standard group/);

    const uom = await id(`SELECT id FROM uoms WHERE company_id = $1 LIMIT 1`);
    const item = await createItem(db, companyId, { name: 'Unused Widget', uomId: uom, gstRate: '18' }, user);
    expect((await deleteItem(db, companyId, item.id, user)).deleted).toBe('Unused Widget');
    const cement = await id(`SELECT id FROM stock_items WHERE company_id = $1 AND name LIKE 'Cement%'`);
    await expect(deleteItem(db, companyId, cement, user)).rejects.toMatchObject({ code: 'IN_USE' });
  });
});
