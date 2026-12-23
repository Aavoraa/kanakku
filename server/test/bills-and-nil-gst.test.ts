import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { many, one, openDb } from '../src/db/client';
import { createCompany, createParty } from '../src/ledger/masters';
import { postVoucher, previewVoucher, reverseVoucher } from '../src/ledger/post';
import { ageing, openBills } from '../src/reports/registers';
import { gstSummary } from '../src/reports/gst';
import { trialBalance } from '../src/reports/financials';
import { makeGstin } from '../src/lib/gstin';
import { config } from '../src/config';

const user = config.localUserId;
let db: PGlite;
let n = 0;
const post = (cid: string, v: object) => postVoucher(db, cid, v, { source: 'MANUAL', idempotencyKey: `bn-${++n}`, userId: user });
const ledgerOf = async (cid: string, where: string) => (await one<{ id: string }>(db, `SELECT id FROM ledgers WHERE company_id = $1 AND ${where}`, [cid])).id;

beforeAll(async () => {
  db = await openDb();
}, 60_000);

describe('a bill is (party, ref, bill date): the same ref in two years is two bills', () => {
  let cid = '';
  let supplier: { id: string; ledgerId: string };
  let bank = '';
  const purchase = (date: string, amount: string) => ({
    voucherType: 'PURCHASE', date, counterpartyId: supplier.id, partyRefNo: '101', partyRefDate: date,
    items: [{ description: 'Bricks', amount, gstRate: '0' }],
  });
  const pay = (date: string, amount: string, bill: { billRef: string; billDate?: string }) => ({
    voucherType: 'PAYMENT', date, entries: [
      { ledgerId: supplier.ledgerId, side: 'DR', amount, ...bill },
      { ledgerId: bank, side: 'CR', amount },
    ],
  });
  const payables = async (asOf: string) => (await ageing(db, cid, 'payable', asOf)).parties.find((p) => p.ledgerId === supplier.ledgerId);

  beforeAll(async () => {
    cid = await createCompany(db, { name: 'Bills Co', stateCode: '33', booksFrom: '2025-04-01' });
    supplier = await createParty(db, cid, { name: 'Kaveri Bricks', kind: 'SUPPLIER', stateCode: '33', creditDays: 30 }, user);
    bank = await ledgerOf(cid, `system_code = 'CASH'`);
    await post(cid, purchase('2025-05-01', '1000'));
    await post(cid, purchase('2026-05-01', '2000'));
  }, 60_000);

  it('ages each "101" from its own date (the reported case)', async () => {
    const p = await payables('2026-05-10');
    expect(p?.bills).toEqual([
      { billRef: '101', billDate: '2025-05-01', dueDate: '2025-05-31', daysOverdue: 344, amountMinor: 100000n, bucket: 'd90plus' },
      { billRef: '101', billDate: '2026-05-01', dueDate: '2026-05-31', daysOverdue: -21, amountMinor: 200000n, bucket: 'notDue' },
    ]);
    expect(p?.buckets).toMatchObject({ notDue: 200000n, d90plus: 100000n, total: 300000n });
  });

  it('lists both in the bill picker, oldest first, each with its date', async () => {
    expect(await openBills(db, cid, supplier.ledgerId)).toEqual([
      { billRef: '101', billDate: '2025-05-01', dueDate: '2025-05-31', openMinor: -100000n },
      { billRef: '101', billDate: '2026-05-01', dueDate: '2026-05-31', openMinor: -200000n },
    ]);
  });

  it('still refuses the same supplier invoice twice in one financial year', async () => {
    await expect(post(cid, purchase('2026-06-01', '50'))).rejects.toMatchObject({ code: 'DUPLICATE_BILL' });
  });

  it('settles the oldest open bill when an Agst Ref names only the ref', async () => {
    const p = await previewVoucher(db, cid, pay('2026-05-12', '1000', { billRef: '101' }));
    expect(p.entries[0].bill).toEqual({ ref: '101', type: 'AGST_REF', billDate: '2025-05-01', dueDate: null });
    await post(cid, pay('2026-05-12', '1000', { billRef: '101' }));
    expect((await payables('2026-05-12'))?.bills).toEqual([
      expect.objectContaining({ billRef: '101', billDate: '2026-05-01', amountMinor: 200000n, bucket: 'notDue' }),
    ]);
  });

  it('settles the bill picked by date, and refuses a date with no such bill', async () => {
    await post(cid, pay('2026-05-15', '500', { billRef: '101', billDate: '2026-05-01' }));
    expect(await openBills(db, cid, supplier.ledgerId)).toEqual([
      { billRef: '101', billDate: '2026-05-01', dueDate: '2026-05-31', openMinor: -150000n },
    ]);
    await expect(post(cid, pay('2026-05-16', '10', { billRef: '101', billDate: '2026-04-30' }))).rejects.toMatchObject({ code: 'UNKNOWN_BILL' });
  });

  it('with every bill of that ref settled, an Agst Ref goes to the latest one dated on or before the voucher', async () => {
    await post(cid, pay('2026-05-20', '1500', { billRef: '101' }));
    expect(await openBills(db, cid, supplier.ledgerId)).toEqual([]);
    const p = await previewVoucher(db, cid, pay('2026-05-21', '1', { billRef: '101' }));
    expect(p.entries[0].bill).toMatchObject({ type: 'AGST_REF', billDate: '2026-05-01' });
  });

  it('keys an Agst Ref stored with its own voucher date (as notes did before) to the bill it followed', async () => {
    // A row as an older debit note wrote it: Agst Ref "101" dated with the note (2026-06-20), not the bill.
    const entry = await one<{ id: bigint }>(db, `SELECT id FROM ledger_entries WHERE company_id = $1 AND ledger_id = $2 LIMIT 1`, [cid, supplier.ledgerId]);
    const ROLLBACK = new Error('rollback');
    await db.transaction(async (tx) => {
      await tx.query(`INSERT INTO bill_allocations (company_id, ledger_entry_id, ledger_id, bill_ref, alloc_type, amount_minor, bill_date)
                      VALUES ($1, $2, $3, '101', 'AGST_REF', 100, '2026-06-20'), ($1, $2, $3, '101', 'AGST_REF', 100, '2025-07-01')`,
        [cid, entry.id, supplier.ledgerId]);
      const keys = await tx.query<{ bill_date: string; bill_key: string }>(
        `SELECT bill_date::text, bill_key::text FROM bill_lines WHERE ledger_id = $1 AND alloc_type = 'AGST_REF' AND amount_minor = 100 ORDER BY bill_date`,
        [supplier.ledgerId]);
      expect(keys.rows).toEqual([{ bill_date: '2025-07-01', bill_key: '2025-05-01' }, { bill_date: '2026-06-20', bill_key: '2026-05-01' }]);
      throw ROLLBACK;
    }).catch((e) => { if (e !== ROLLBACK) throw e; });
  });

  it('keeps plain-numbered sales invoices of two years apart, and a credit note settles the oldest open one', async () => {
    const shop = await createCompany(db, { name: 'Plain Numbers Co', stateCode: '33', booksFrom: '2025-04-01' });
    await db.query(`UPDATE companies SET fy_numbering_from = NULL WHERE id = $1`, [shop]);
    const customer = await createParty(db, shop, { name: 'Meena Stores', kind: 'CUSTOMER', stateCode: '33', creditDays: 15 }, user);
    const sale = (date: string, amount: string) => ({ voucherType: 'SALES', date, counterpartyId: customer.id, items: [{ amount, gstRate: '0' }] });
    const a = await post(shop, sale('2025-06-01', '700'));
    const b = await post(shop, sale('2026-06-01', '900'));
    expect(a.voucherNo).toBe(b.voucherNo);
    const note = await post(shop, { voucherType: 'CREDIT_NOTE', date: '2026-06-05', counterpartyId: customer.id, originalRef: a.voucherNo, items: [{ amount: '200', gstRate: '0' }] });
    const alloc = await one<{ bill_date: string }>(db,
      `SELECT b.bill_date::text FROM bill_allocations b JOIN ledger_entries e ON e.id = b.ledger_entry_id WHERE e.voucher_id = $1`, [note.id]);
    expect(alloc.bill_date).toBe('2025-06-01');
    const r = await ageing(db, shop, 'receivable', '2026-06-10');
    expect(r.parties[0].bills).toEqual([
      expect.objectContaining({ billRef: a.voucherNo, billDate: '2025-06-01', amountMinor: 50000n, bucket: 'd90plus' }),
      expect.objectContaining({ billRef: b.voucherNo, billDate: '2026-06-01', amountMinor: 90000n, bucket: 'notDue' }),
    ]);
  });
});

describe('nil-rated, exempt and zero-rated supplies reach the GST summary', () => {
  let cid = '';
  let customer: { id: string; ledgerId: string };
  let overseas: { id: string; ledgerId: string };
  let sez: { id: string; ledgerId: string };
  let karnataka: { id: string; ledgerId: string };
  const from = '2026-07-01';
  const to = '2026-07-31';

  beforeAll(async () => {
    cid = await createCompany(db, { name: 'Nil Co', gstin: makeGstin('33', 'AAPFN1234K'), stateCode: '33', booksFrom: '2026-04-01' });
    customer = await createParty(db, cid, { name: 'Walk-in Ravi', kind: 'CUSTOMER', stateCode: '33' }, user);
    overseas = await createParty(db, cid, { name: 'Dubai Imports LLC', kind: 'CUSTOMER', regType: 'OVERSEAS', stateCode: '96' }, user);
    sez = await createParty(db, cid, { name: 'Sriperumbudur SEZ Unit', kind: 'CUSTOMER', gstin: makeGstin('33', 'AAPFS1234K'), regType: 'SEZ' }, user);
    karnataka = await createParty(db, cid, { name: 'Mysuru Farms', kind: 'SUPPLIER', stateCode: '29' }, user);
  }, 60_000);

  const summary = () => gstSummary(db, cid, from, to);

  it('reports a ₹5,000 sale at 0% as nil-rated / exempt (the reported case)', async () => {
    const p = await previewVoucher(db, cid, { voucherType: 'SALES', date: '2026-07-02', counterpartyId: customer.id, items: [{ amount: '5000', gstRate: '0' }] });
    expect(p.entries.map((e) => e.ledgerName)).toEqual(['Walk-in Ravi', 'Sales']);   // no tax ledger is touched
    await post(cid, { voucherType: 'SALES', date: '2026-07-02', counterpartyId: customer.id, items: [{ amount: '5000', gstRate: '0', hsnSac: '0701' }] });
    const s = await summary();
    expect(s.salesByRate).toEqual([{ kind: 'B2C', category: 'NIL_EXEMPT', supply: 'INTRA', ratePpm: 0, taxableMinor: 500000n, taxMinor: 0n }]);
    expect(s.gstr3b.outwardNilExempt.taxableMinor).toBe(500000n);
    expect(s.byComponent).toEqual([]);
  });

  it('reports exports under LUT and SEZ supplies (with IGST) as zero-rated, apart from taxable sales', async () => {
    await post(cid, { voucherType: 'SALES', date: '2026-07-03', counterpartyId: overseas.id, placeOfSupply: '96', items: [{ amount: '10000', gstRate: '0' }] });
    await post(cid, { voucherType: 'SALES', date: '2026-07-04', counterpartyId: sez.id, items: [{ amount: '1000', gstRate: '18' }] });
    await post(cid, { voucherType: 'SALES', date: '2026-07-05', counterpartyId: customer.id, items: [{ amount: '2000', gstRate: '18' }] });
    const s = await summary();
    expect(s.gstr3b.outwardZeroRated).toEqual({ taxableMinor: 1100000n, igstMinor: 18000n, cgstMinor: 0n, sgstMinor: 0n, cessMinor: 0n });
    expect(s.gstr3b.outwardTaxable).toEqual({ taxableMinor: 200000n, igstMinor: 0n, cgstMinor: 18000n, sgstMinor: 18000n, cessMinor: 0n });
    expect(s.gstr3b.outwardNilExempt.taxableMinor).toBe(500000n);
    expect(s.salesByRate).toEqual(expect.arrayContaining([
      { kind: 'B2C', category: 'ZERO_RATED', supply: 'INTER', ratePpm: 0, taxableMinor: 1000000n, taxMinor: 0n },
      { kind: 'B2B', category: 'ZERO_RATED', supply: 'INTER', ratePpm: 180000, taxableMinor: 100000n, taxMinor: 18000n },
      { kind: 'B2C', category: 'TAXABLE', supply: 'INTRA', ratePpm: 180000, taxableMinor: 200000n, taxMinor: 36000n },
    ]));
  });

  it('takes nil supplies back out on a credit note and on a reversal', async () => {
    await post(cid, { voucherType: 'CREDIT_NOTE', date: '2026-07-06', counterpartyId: customer.id, originalRef: 'x', items: [{ amount: '1000', gstRate: '0' }], confirmWarnings: true });
    expect((await summary()).gstr3b.outwardNilExempt.taxableMinor).toBe(400000n);
    const v = await post(cid, { voucherType: 'SALES', date: '2026-07-07', counterpartyId: customer.id, items: [{ amount: '300', gstRate: '0' }] });
    expect((await summary()).gstr3b.outwardNilExempt.taxableMinor).toBe(430000n);
    await reverseVoucher(db, cid, v.id, { userId: user, source: 'MANUAL' });
    expect((await summary()).gstr3b.outwardNilExempt.taxableMinor).toBe(400000n);
  });

  it('records a Dr/Cr-entered sale with no GST ledger as nil / exempt, and one with GST ledgers only by its tax', async () => {
    const sales = await ledgerOf(cid, `system_code = 'SALES'`);
    await post(cid, { voucherType: 'SALES', date: '2026-07-08', entries: [
      { ledgerId: customer.ledgerId, side: 'DR', amount: '3000' }, { ledgerId: sales, side: 'CR', amount: '3000' },
    ] });
    expect((await summary()).gstr3b.outwardNilExempt.taxableMinor).toBe(700000n);

    const cgst = await ledgerOf(cid, `tax_component = 'CGST' AND tax_direction = 'OUTPUT' AND tax_rate_ppm = 90000`);
    const sgst = await ledgerOf(cid, `tax_component = 'SGST' AND tax_direction = 'OUTPUT' AND tax_rate_ppm = 90000`);
    const taxed = await post(cid, { voucherType: 'SALES', date: '2026-07-09', entries: [
      { ledgerId: customer.ledgerId, side: 'DR', amount: '1180' }, { ledgerId: sales, side: 'CR', amount: '1000' },
      { ledgerId: cgst, side: 'CR', amount: '90' }, { ledgerId: sgst, side: 'CR', amount: '90' },
    ] });
    const comps = await many<{ component: string }>(db, `SELECT component FROM voucher_tax_lines WHERE voucher_id = $1 ORDER BY component`, [taxed.id]);
    expect(comps.map((c) => c.component)).toEqual(['CGST', 'SGST']);
    const s = await summary();
    expect(s.gstr3b.outwardNilExempt.taxableMinor).toBe(700000n);
    expect(s.gstr3b.outwardTaxable.taxableMinor).toBe(300000n);
  });

  it('reports nil-rated purchases as inward supplies by the supplier state, without touching input credit', async () => {
    await post(cid, { voucherType: 'PURCHASE', date: '2026-07-10', counterpartyId: karnataka.id, partyRefNo: 'MF-9', partyRefDate: '2026-07-10', items: [{ amount: '4000', gstRate: '0' }] });
    const s = await summary();
    expect(s.gstr3b.inwardNilExempt).toEqual({ interStateMinor: 400000n, intraStateMinor: 0n });
    expect(s.byComponent.every((r) => r.itcMinor === 0n)).toBe(true);
    const tb = await trialBalance(db, cid, to);
    expect(tb.totalDebitMinor).toBe(tb.totalCreditMinor);
  });
});
