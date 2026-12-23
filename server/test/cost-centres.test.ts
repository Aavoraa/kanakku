import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { one, openDb } from '../src/db/client';
import { seedDemo } from '../src/db/demo';
import { postVoucher, verifyChain } from '../src/ledger/post';
import { costCentreReport, createCostCentre, tagVoucher, updateCostCentre } from '../src/costcentres/service';
import { config } from '../src/config';

let db: PGlite;
let companyId: string;
const user = config.localUserId;

beforeAll(async () => {
  db = await openDb();
  companyId = await seedDemo(db);
}, 60_000);

describe('cost centres', () => {
  it('tags entries when posted or later, and shows profit per centre', async () => {
    const site = await createCostCentre(db, companyId, 'Site: Hinjewadi');
    const shop = await createCostCentre(db, companyId, 'Branch: Shop');
    await expect(createCostCentre(db, companyId, 'site: hinjewadi')).rejects.toThrow(/already/);
    const id = async (n: string) => (await one<{ id: string }>(db, `SELECT id FROM ledgers WHERE company_id = $1 AND name = $2`, [companyId, n])).id;
    const sales = await id('Sales'), rent = await id('Rent'), bank = await id('HDFC Bank');
    const cash = await id('Cash');
    const inc = await postVoucher(db, companyId, { voucherType: 'RECEIPT', date: '2027-03-05', costCentreId: site.id,
      entries: [{ ledgerId: bank, side: 'DR', amount: '100000' }, { ledgerId: sales, side: 'CR', amount: '100000' }] }, { source: 'MANUAL', idempotencyKey: 'cc-1', userId: user });
    const exp = await postVoucher(db, companyId, { voucherType: 'PAYMENT', date: '2027-03-06',
      entries: [{ ledgerId: rent, side: 'DR', amount: '30000' }, { ledgerId: cash, side: 'CR', amount: '30000' }] }, { source: 'MANUAL', idempotencyKey: 'cc-2', userId: user });
    let r = await costCentreReport(db, companyId, '2027-03-01', '2027-03-31');
    expect(r.centres.find((c) => c.id === site.id)).toMatchObject({ incomeMinor: 10000000n, expenseMinor: 0n, profitMinor: 10000000n });
    expect(r.unassigned.expenseMinor).toBe(3000000n);
    // Tagged afterwards, without touching the posted entry or the chain.
    await tagVoucher(db, companyId, exp.id, site.id, user);
    r = await costCentreReport(db, companyId, '2027-03-01', '2027-03-31');
    expect(r.centres.find((c) => c.id === site.id)).toMatchObject({ profitMinor: 7000000n });
    expect(r.unassigned.expenseMinor).toBe(0n);
    await tagVoucher(db, companyId, exp.id, shop.id, user);
    expect((await costCentreReport(db, companyId, '2027-03-01', '2027-03-31')).centres.find((c) => c.id === shop.id)!.expenseMinor).toBe(3000000n);
    expect((await verifyChain(db, companyId)).ok).toBe(true);
    void inc;
  });

  it('a closed centre cannot take new entries', async () => {
    const old = await createCostCentre(db, companyId, 'Old project');
    await updateCostCentre(db, companyId, old.id, { active: false });
    const v = await one<{ id: string }>(db, `SELECT id FROM vouchers WHERE company_id = $1 LIMIT 1`, [companyId]);
    await expect(tagVoucher(db, companyId, v.id, old.id, user)).rejects.toThrow(/closed/);
  });
});
