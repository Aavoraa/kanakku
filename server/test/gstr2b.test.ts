import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { one, openDb } from '../src/db/client';
import { seedDemo } from '../src/db/demo';
import { postVoucher } from '../src/ledger/post';
import { match2b, parse2b, upload2b } from '../src/gst/gstr2b';
import { config } from '../src/config';

let db: PGlite;
let companyId: string;
let gstin: string;
let balajiGstin: string;
const user = config.localUserId;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const file = (docdata: any, g = gstin) => ({ chksum: 'x', data: { gstin: g, rtnprd: '032027', version: '1.0', gendt: '14-04-2027', docdata } });

beforeAll(async () => {
  db = await openDb();
  companyId = await seedDemo(db);
  gstin = (await one<{ gstin: string }>(db, `SELECT gstin FROM companies WHERE id = $1`, [companyId])).gstin;
  const balaji = await one<{ id: string; gstin: string }>(db, `SELECT id, gstin FROM counterparties WHERE company_id = $1 AND legal_name = 'Shree Balaji Cement Agency'`, [companyId]);
  balajiGstin = balaji.gstin;
  const cement = (await one<{ id: string }>(db, `SELECT id FROM stock_items WHERE company_id = $1 AND name = 'Cement OPC 53 Grade'`, [companyId])).id;
  const buy = (ref: string, date: string, qty: string) => postVoucher(db, companyId, {
    voucherType: 'PURCHASE', date, counterpartyId: balaji.id, partyRefNo: ref, partyRefDate: date,
    items: [{ itemId: cement, qty, rate: '350', amount: (Number(qty) * 350).toFixed(2), gstRate: '18' }],
  }, { source: 'MANUAL', idempotencyKey: `2b-${ref}`, userId: user });
  await buy('SBC/9001', '2027-03-02', '100');   // 35,000 + 6,300 tax: in 2B
  await buy('SBC/9002', '2027-03-05', '100');   // in 2B with a different amount
  await buy('SBC/9003', '2027-03-09', '10');    // not in 2B: 630 tax at risk
}, 90_000);

describe('GSTR-2B matching', () => {
  it('reads the portal file (invoice totals or item lines) and refuses other files', () => {
    const p = parse2b(file({ b2b: [{ ctin: 'X', trdnm: 'T', inv: [{ inum: 'A1', dt: '02-03-2027', val: 118, itcavl: 'Y', items: [{ txval: 100, igst: 18, cgst: 0, sgst: 0, cess: 0 }] }] }] }));
    expect(p.docs[0]).toMatchObject({ number: 'A1', date: '2027-03-02', taxableMinor: 10000n, taxMinor: 1800n });
    expect(() => parse2b({ hello: 1 })).toThrow(/GSTR-2B file/);
  });

  it('matches by supplier and bill number, and lists differences, missing bills and credit at risk', async () => {
    const twoB = file({
      b2b: [{ ctin: balajiGstin, trdnm: 'SHREE BALAJI', supfildt: '11-04-2027', supprd: '032027', inv: [
        { inum: 'SBC-9001', typ: 'R', dt: '02-03-2027', val: 41300, pos: '27', rev: 'N', itcavl: 'Y', txval: 35000, igst: 0, cgst: 3150, sgst: 3150, cess: 0 },
        { inum: 'SBC/9002', typ: 'R', dt: '05-03-2027', val: 47200, pos: '27', rev: 'N', itcavl: 'Y', txval: 40000, igst: 0, cgst: 3600, sgst: 3600, cess: 0 },
        { inum: 'SBC/9010', typ: 'R', dt: '20-03-2027', val: 11800, pos: '27', rev: 'N', itcavl: 'N', rsn: 'C', txval: 10000, igst: 0, cgst: 900, sgst: 900, cess: 0 },
      ] }],
    });
    await expect(upload2b(db, companyId, file({}, '29AABCA5555P1Z5'), 'x.json', user)).rejects.toThrow(/not this business/);
    expect(await upload2b(db, companyId, twoB, '032027_2B.json', user)).toEqual({ rtnprd: '032027', documents: 3 });
    const r = await match2b(db, companyId, '032027');
    expect(r.summary).toMatchObject({ twoBDocs: 3, matched: 1, different: 1, missing: 1, notIn2b: 1, atRiskItcMinor: 63000n, notAvailable: 1 });
    expect((r.different[0] as { diffs: string[]; taxDiffMinor: bigint }).diffs).toEqual(['taxable value', 'tax']);
    expect((r.different[0] as { taxDiffMinor: bigint }).taxDiffMinor).toBe(630000n - 720000n);
    expect((r.missing[0] as { number: string; reasonText: string }).reasonText).toMatch(/after the time limit/);
    expect((r.notIn2b[0] as { ref: string }).ref).toBe('SBC/9003');
  });
});
