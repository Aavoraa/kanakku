import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { many, one, openDb } from '../src/db/client';
import { seedDemo } from '../src/db/demo';
import { postVoucher } from '../src/ledger/post';
import { createRecurring, forDate, listRecurring, nextOccurrence, runDue, updateRecurring } from '../src/recurring/service';
import { config } from '../src/config';

let db: PGlite;
let companyId: string;
let rentVoucherId: string;
const user = config.localUserId;

beforeAll(async () => {
  db = await openDb();
  companyId = await seedDemo(db);
  const rent = (await one<{ id: string }>(db, `SELECT id FROM ledgers WHERE company_id = $1 AND name = 'Rent'`, [companyId])).id;
  const bank = (await one<{ id: string }>(db, `SELECT id FROM ledgers WHERE company_id = $1 AND name = 'HDFC Bank'`, [companyId])).id;
  const v = await postVoucher(db, companyId, {
    voucherType: 'PAYMENT', date: '2027-01-31', narration: 'Shop rent',
    entries: [{ ledgerId: rent, side: 'DR', amount: '25000' }, { ledgerId: bank, side: 'CR', amount: '25000' }],
  }, { source: 'MANUAL', idempotencyKey: 'rent-jan', userId: user });
  rentVoucherId = v.id;
}, 60_000);

describe('repeating entries', () => {
  it('works out the next date, keeping month ends', () => {
    expect(nextOccurrence('2027-01-31', 'MONTHLY', 31)).toBe('2027-02-28');
    expect(nextOccurrence('2027-02-28', 'MONTHLY', 31)).toBe('2027-03-31');
    expect(nextOccurrence('2028-01-31', 'MONTHLY', 31)).toBe('2028-02-29');
    expect(nextOccurrence('2027-01-15', 'QUARTERLY', 15)).toBe('2027-04-15');
    expect(nextOccurrence('2027-12-10', 'MONTHLY', 10)).toBe('2028-01-10');
    expect(nextOccurrence('2027-03-01', 'WEEKLY', 1)).toBe('2027-03-08');
    expect(nextOccurrence('2027-03-31', 'YEARLY', 31)).toBe('2028-03-31');
  });

  it('clears the references that belong to one bill and keeps the due-date gap', () => {
    const t = forDate({ voucherType: 'PURCHASE', date: '2027-01-05', dueDate: '2027-02-04', partyRefNo: 'INV-7', entries: [{ billRef: 'X' }], confirmWarnings: true }, '2027-03-05');
    expect(t).toMatchObject({ date: '2027-03-05', dueDate: '2027-04-04', partyRefNo: null, confirmWarnings: false });
    expect((t.entries as { billRef: unknown }[])[0].billRef).toBeNull();
  });

  it('posts every missed month once, even when run twice, and stops at the end date', async () => {
    const r = await createRecurring(db, companyId, { voucherId: rentVoucherId, frequency: 'MONTHLY', endDate: '2027-05-31' }, user);
    const first = await runDue(db, { today: '2027-04-10' });
    expect(first).toEqual({ posted: 2, failed: 0 });                       // 28 Feb and 31 Mar
    expect(await runDue(db, { today: '2027-04-10' })).toEqual({ posted: 0, failed: 0 });
    const keys = await many<{ k: string; d: string }>(db, `SELECT idempotency_key AS k, voucher_date::text AS d FROM vouchers WHERE idempotency_key LIKE $1 ORDER BY voucher_date`, [`recurring:${r.id}:%`]);
    expect(keys.map((x) => x.d)).toEqual(['2027-02-28', '2027-03-31']);
    await runDue(db, { today: '2027-12-31' });                             // only Apr and May, then it stops
    const all = await many<{ d: string }>(db, `SELECT voucher_date::text AS d FROM vouchers WHERE idempotency_key LIKE $1 ORDER BY voucher_date`, [`recurring:${r.id}:%`]);
    expect(all.map((x) => x.d)).toEqual(['2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31']);
    const row = (await listRecurring(db, companyId)).find((x) => (x as { id: string }).id === r.id) as { active: boolean; posted: number };
    expect(row).toMatchObject({ active: false, posted: 4 });
  });

  it('records a failure and waits at it, then posts once fixed', async () => {
    const r = await createRecurring(db, companyId, { voucherId: rentVoucherId, frequency: 'MONTHLY', nextDate: '2027-06-30' }, user);
    await db.query(`UPDATE companies SET lock_date = '2027-06-30' WHERE id = $1`, [companyId]);   // June is closed
    expect(await runDue(db, { today: '2027-07-31', id: r.id })).toEqual({ posted: 0, failed: 1 });
    const row = (await listRecurring(db, companyId)).find((x) => (x as { id: string }).id === r.id) as { nextDate: string; lastRun: { status: string; error: string } };
    expect(row.nextDate).toBe('2027-06-30');
    expect(row.lastRun.status).toBe('FAILED');
    // Moved past the locked month, it carries on.
    await updateRecurring(db, companyId, r.id, { nextDate: '2027-07-31' });
    expect(await runDue(db, { today: '2027-07-31', id: r.id })).toEqual({ posted: 1, failed: 0 });
    await db.query(`UPDATE companies SET lock_date = NULL WHERE id = $1`, [companyId]);
  });

  it('a paused entry does not post', async () => {
    const r = await createRecurring(db, companyId, { voucherId: rentVoucherId, frequency: 'MONTHLY', nextDate: '2027-09-30' }, user);
    await updateRecurring(db, companyId, r.id, { active: false });
    expect(await runDue(db, { today: '2027-12-31', id: r.id })).toEqual({ posted: 0, failed: 0 });
  });

  it('refuses bad set-ups', async () => {
    await expect(createRecurring(db, companyId, { voucherId: rentVoucherId, frequency: 'DAILY', nextDate: '' }, user)).rejects.toThrow(/how often/);
    await expect(createRecurring(db, companyId, { voucherId: rentVoucherId, frequency: 'MONTHLY', nextDate: '2027-01-01' }, user)).rejects.toThrow(/after the entry/);
  });
});
