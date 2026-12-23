import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { one, openDb } from '../src/db/client';
import { seedDemo } from '../src/db/demo';
import { postVoucher } from '../src/ledger/post';
import { createParty } from '../src/ledger/masters';
import { deleteVoucher } from '../src/ledger/remove';
import { makeGstin } from '../src/lib/gstin';
import { gstr1, gstr3b } from '../src/gst/returns';
import { invoiceForPrint } from '../src/reports/invoice';
import { config } from '../src/config';

// The demo company is in Maharashtra (27). February 2027 is kept for these entries alone.
let db: PGlite;
let companyId: string;
const user = config.localUserId;
const from = '2027-02-01', to = '2027-02-28';
let n = 0;
const post = (input: Record<string, unknown>) => postVoucher(db, companyId, input, { source: 'MANUAL', idempotencyKey: `g1-${n++}`, userId: user });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let j: any;

beforeAll(async () => {
  db = await openDb();
  companyId = await seedDemo(db);
  const id = async (sql: string) => (await one<{ id: string }>(db, sql, [companyId])).id;
  const cement = await id(`SELECT id FROM stock_items WHERE company_id = $1 AND name = 'Cement OPC 53 Grade'`);
  const rajesh = await id(`SELECT id FROM counterparties WHERE company_id = $1 AND legal_name = 'Rajesh Traders'`);  // 27, registered
  const abc = await id(`SELECT id FROM counterparties WHERE company_id = $1 AND legal_name = 'ABC Corp'`);           // 29, registered
  const walkIn = (await createParty(db, companyId, { name: 'Kumar Builders', kind: 'CUSTOMER', stateCode: '33' }, user)).id;      // TN, unregistered
  const small = (await createParty(db, companyId, { name: 'Small Buyer', kind: 'CUSTOMER', stateCode: '29' }, user)).id;          // KA, unregistered
  const line = (qty: string, rate: string) => ({ itemId: cement, qty, rate, amount: (Number(qty) * Number(rate)).toFixed(2), gstRate: '18' });
  const balaji = await id(`SELECT id FROM counterparties WHERE company_id = $1 AND legal_name = 'Shree Balaji Cement Agency'`);
  await post({ voucherType: 'PURCHASE', date: '2027-02-01', counterpartyId: balaji, partyRefNo: 'SBC/9001', partyRefDate: '2027-02-01', items: [line('1000', '350')] });
  await post({ voucherType: 'SALES', date: '2027-02-03', counterpartyId: rajesh, items: [line('100', '400')] });          // B2B intra 40,000
  await post({ voucherType: 'SALES', date: '2027-02-04', counterpartyId: abc, items: [line('50', '400')] });              // B2B inter 20,000
  await post({ voucherType: 'SALES', date: '2027-02-05', counterpartyId: walkIn, items: [line('300', '400')] });         // B2CL: 1,41,600 > 1 lakh
  await post({ voucherType: 'SALES', date: '2027-02-06', counterpartyId: small, items: [line('10', '400')] });           // B2CS inter 4,000
  await post({ voucherType: 'SALES', date: '2027-02-07', paymentMode: 'CASH', items: [line('5', '400')] });             // B2CS intra 2,000
  const gone = await post({ voucherType: 'SALES', date: '2027-02-08', counterpartyId: rajesh, items: [line('1', '400')] });
  await deleteVoucher(db, companyId, gone.id, { userId: user, reason: 'test' });                                          // cancelled
  await post({ voucherType: 'CREDIT_NOTE', date: '2027-02-10', counterpartyId: rajesh, originalRef: 'x', items: [line('10', '400')] });  // CN 4,000
  j = (await gstr1(db, companyId, from, to)).json;
}, 90_000);

describe('GSTR-1 for the portal', () => {
  it('has the header, and no empty sections', () => {
    expect(j.fp).toBe('022027');
    expect(j.gstin).toMatch(/^27/);
    for (const [k, v] of Object.entries(j)) if (Array.isArray(v)) expect((v as unknown[]).length, k).toBeGreaterThan(0);
  });

  it('puts registered customers in B2B, intra-state as CGST+SGST and inter-state as IGST', () => {
    const intra = j.b2b.find((x: { ctin: string }) => x.ctin.startsWith('27')).inv[0];
    expect(intra).toMatchObject({ idt: '03-02-2027', val: 47200, pos: '27', rchrg: 'N', inv_typ: 'R' });
    expect(intra.itms).toEqual([{ num: 1, itm_det: { rt: 18, txval: 40000, camt: 3600, samt: 3600, csamt: 0 } }]);
    const inter = j.b2b.find((x: { ctin: string }) => x.ctin.startsWith('29')).inv[0];
    expect(inter).toMatchObject({ val: 23600, pos: '29' });
    expect(inter.itms[0].itm_det).toEqual({ rt: 18, txval: 20000, iamt: 3600, csamt: 0 });
  });

  it('sends inter-state unregistered sales above ₹1 lakh to B2CL, the rest to B2CS by state and rate', () => {
    expect(j.b2cl).toEqual([{ pos: '33', inv: [{ inum: expect.any(String), idt: '05-02-2027', val: 141600, itms: [{ num: 1, itm_det: { rt: 18, txval: 120000, iamt: 21600, csamt: 0 } }] }] }]);
    expect(j.b2cs).toEqual(expect.arrayContaining([
      { sply_ty: 'INTER', pos: '29', typ: 'OE', rt: 18, txval: 4000, iamt: 720, csamt: 0 },
      { sply_ty: 'INTRA', pos: '27', typ: 'OE', rt: 18, txval: 2000, camt: 180, samt: 180, csamt: 0 },
    ]));
  });

  it('reports the credit note in CDNR with positive amounts', () => {
    const nt = j.cdnr[0].nt[0];
    expect(nt).toMatchObject({ ntty: 'C', nt_dt: '10-02-2027', val: 4720, pos: '27', inv_typ: 'R' });
    expect(nt.itms[0].itm_det).toEqual({ rt: 18, txval: 4000, camt: 360, samt: 360, csamt: 0 });
  });

  it('leaves the cancelled invoice out of the invoices but counts it in Table 13', () => {
    expect(j.b2b.flatMap((x: { inv: unknown[] }) => x.inv)).toHaveLength(2);
    const inv = j.doc_issue.doc_det.find((d: { doc_num: number }) => d.doc_num === 1).docs[0];
    expect(inv).toMatchObject({ totnum: 6, cancel: 1, net_issue: 5 });
    expect(j.doc_issue.doc_det.find((d: { doc_num: number }) => d.doc_num === 5).docs[0]).toMatchObject({ totnum: 1, cancel: 0 });
  });

  it('splits HSN into B2B and B2C (from May 2025), net of credit notes, with the unit code', () => {
    expect(j.hsn.hsn_b2b).toEqual([{ num: 1, hsn_sc: '2523', desc: 'Cement OPC 53 Grade', uqc: 'BAG', qty: 140, rt: 18, txval: 56000, iamt: 3600, camt: 3240, samt: 3240, csamt: 0 }]);
    expect(j.hsn.hsn_b2c[0]).toMatchObject({ hsn_sc: '2523', qty: 315, txval: 126000 });
  });

  it('reports sales without GST as nil-rated, and prints no tax row for them', async () => {
    const cement = (await one<{ id: string }>(db, `SELECT id FROM stock_items WHERE company_id = $1 AND name = 'Cement OPC 53 Grade'`, [companyId])).id;
    const abc = (await one<{ id: string }>(db, `SELECT id FROM counterparties WHERE company_id = $1 AND legal_name = 'ABC Corp'`, [companyId])).id;
    const v = await post({ voucherType: 'SALES', date: '2027-03-05', counterpartyId: abc, items: [{ itemId: cement, qty: '5', rate: '400', amount: '2000.00', gstRate: '0' }] });
    const g1 = await gstr1(db, companyId, '2027-03-01', '2027-03-31');
    expect((g1.json as { nil: unknown }).nil).toEqual({ inv: [{ sply_ty: 'INTRB2B', nil_amt: 2000, expt_amt: 0, ngsup_amt: 0 }] });
    expect((await gstr3b(db, companyId, '2027-03-01', '2027-03-31')).json.sup_details.osup_nil_exmp).toEqual({ txval: 2000 });
    const sheet = await invoiceForPrint(db, companyId, v.id);
    expect(sheet).toMatchObject({ title: 'Bill of Supply', taxes: [], taxableMinor: 200000n });
  });

  it('GSTR-3B follows the same sales, and refuses a period longer than a quarter', async () => {
    const r = await gstr3b(db, companyId, from, to);
    expect(r.json.ret_period).toBe('022027');
    expect(r.json.sup_details.osup_det).toEqual({ txval: 182000, iamt: 25920, camt: 3420, samt: 3420, csamt: 0 });
    expect(r.json.inter_sup.unreg_details).toEqual(expect.arrayContaining([{ pos: '33', txval: 120000, iamt: 21600 }, { pos: '29', txval: 4000, iamt: 720 }]));
    await expect(gstr1(db, companyId, '2027-01-01', '2027-06-30')).rejects.toThrow(/one month, or one quarter/);
  });
});
