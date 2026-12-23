import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { one, openDb } from '../src/db/client';
import { seedDemo } from '../src/db/demo';
import { convertSalesDoc, createSalesDoc, listSalesDocs, quotationToOrder, salesDocDetail, salesDocForPrint, setSalesDocStatus, updateSalesDoc } from '../src/sales/documents';
import { config } from '../src/config';

let db: PGlite;
let companyId: string;
let input: Record<string, unknown>;
const user = config.localUserId;

beforeAll(async () => {
  db = await openDb();
  companyId = await seedDemo(db);
  const party = (await one<{ id: string }>(db, `SELECT id FROM counterparties WHERE company_id = $1 AND legal_name = 'Rajesh Traders'`, [companyId])).id;
  const cement = (await one<{ id: string }>(db, `SELECT id FROM stock_items WHERE company_id = $1 AND name = 'Cement OPC 53 Grade'`, [companyId])).id;
  input = { date: '2027-01-10', counterpartyId: party, items: [{ itemId: cement, qty: '100', rate: '420', amount: '42000.00', gstRate: '18' }] };
}, 60_000);

describe('quotations and sales orders', () => {
  let qt = '';
  it('numbers quotations on their own and works out the total with tax, without touching the books', async () => {
    const before = (await one<{ n: number }>(db, `SELECT count(*)::int AS n FROM vouchers WHERE company_id = $1`, [companyId])).n;
    const a = await createSalesDoc(db, companyId, { kind: 'QUOTATION', input, validUntil: '2027-01-31' }, user);
    const b = await createSalesDoc(db, companyId, { kind: 'QUOTATION', input }, user);
    expect(a.docNo).toBe('QT/26-27/0001');
    expect(b.docNo).toBe('QT/26-27/0002');
    qt = a.id;
    const d = await salesDocDetail(db, companyId, a.id);
    expect(d.totalMinor).toBe(4956000n);                 // 42,000 + 18%
    expect((await one<{ n: number }>(db, `SELECT count(*)::int AS n FROM vouchers WHERE company_id = $1`, [companyId])).n).toBe(before);
  });

  it('prints like an invoice, titled Quotation', async () => {
    const p = await salesDocForPrint(db, companyId, qt);
    expect(p.title).toBe('Quotation');
    expect(p.voucherNo).toBe('QT/26-27/0001');
    expect(p.totalMinor).toBe(4956000n);
    expect(p.lines[0]).toMatchObject({ name: 'Cement OPC 53 Grade', hsnSac: '2523' });
    expect(p.validUntil).toBe('2027-01-31');
  });

  it('can be changed while open, and refuses bad input', async () => {
    await updateSalesDoc(db, companyId, qt, { input: { ...input, items: [{ ...(input.items as object[])[0], qty: '50', amount: '21000.00' }] }, validUntil: '2027-01-31' });
    expect((await salesDocDetail(db, companyId, qt)).totalMinor).toBe(2478000n);
    await expect(createSalesDoc(db, companyId, { kind: 'QUOTATION', input: { ...input, items: [] } }, user)).rejects.toThrow(/at least one/);
    await expect(createSalesDoc(db, companyId, { kind: 'INVOICE', input }, user)).rejects.toThrow(/quotation or sales order/);
    await expect(createSalesDoc(db, companyId, { kind: 'QUOTATION', input, validUntil: '2026-12-01' }, user)).rejects.toThrow(/Valid until/);
  });

  it('an accepted quotation becomes an order once, and the order becomes one invoice', async () => {
    const order = await quotationToOrder(db, companyId, qt, user, '2027-01-12');
    expect(order.docNo).toBe('SO/26-27/0001');
    expect((await quotationToOrder(db, companyId, qt, user, '2027-01-12')).id).toBe(order.id);    // not twice
    expect((await salesDocDetail(db, companyId, qt)).status).toBe('ACCEPTED');
    const order0 = await salesDocDetail(db, companyId, order.id);
    const inv = await convertSalesDoc(db, companyId, order.id, { ...order0.input, date: '2027-01-15' }, user);
    const again = await convertSalesDoc(db, companyId, order.id, { ...order0.input, date: '2027-01-15' }, user);
    expect(again.id).toBe(inv.id);                                                              // a retried click
    expect((await salesDocDetail(db, companyId, order.id))).toMatchObject({ status: 'CONVERTED', voucherId: inv.id });
    expect((await salesDocDetail(db, companyId, qt)).status).toBe('CONVERTED');
    await expect(updateSalesDoc(db, companyId, order.id, { input })).rejects.toThrow(/converted/);
    await expect(setSalesDocStatus(db, companyId, order.id, 'OPEN')).rejects.toThrow(/already become an invoice/);
    const list = await listSalesDocs(db, companyId, 'QUOTATION') as { docNo: string; status: string; orderNo: string | null; invoiceNo: string | null }[];
    expect(list.find((x) => x.docNo === 'QT/26-27/0001')).toMatchObject({ status: 'CONVERTED', orderNo: 'SO/26-27/0001' });
  });
});
