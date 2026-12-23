import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { many, one, openDb } from '../src/db/client';
import { seedDemo } from '../src/db/demo';
import { importTally, previewTally } from '../src/tally/import';
import { amountMinor, readTally } from '../src/tally/parse';
import { config } from '../src/config';
import { makeGstin } from '../src/lib/gstin';
const KUMAR = makeGstin('27', 'AABCK1234M');

let db: PGlite;
let companyId: string;
const user = config.localUserId;

// The shape Tally writes (Masters + Day Book in one export), as UTF-16 with a byte-order mark, like Tally's default.
const xml = `<?xml version="1.0" encoding="UTF-16"?>
<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA>
<REQUESTDESC><REPORTNAME>All Masters</REPORTNAME></REQUESTDESC><REQUESTDATA>
<TALLYMESSAGE xmlns:UDF="TallyUDF"><GROUP NAME="Site Expenses" RESERVEDNAME=""><PARENT>Indirect Expenses</PARENT></GROUP></TALLYMESSAGE>
<TALLYMESSAGE><LEDGER NAME="Kumar Steels &amp; Co" RESERVEDNAME=""><PARENT>Sundry Creditors</PARENT><ISBILLWISEON>Yes</ISBILLWISEON>
  <LEDGSTREGDETAILS.LIST><GSTIN>${KUMAR}</GSTIN></LEDGSTREGDETAILS.LIST><LEDSTATENAME>Maharashtra</LEDSTATENAME><OPENINGBALANCE>25000.00</OPENINGBALANCE></LEDGER></TALLYMESSAGE>
<TALLYMESSAGE><LEDGER NAME="Bad Gstin Traders"><PARENT>Sundry Debtors</PARENT><PARTYGSTIN>27AAAAA0000A1Z0</PARTYGSTIN></LEDGER></TALLYMESSAGE>
<TALLYMESSAGE><LEDGER NAME="Axis Bank"><PARENT>Bank Accounts</PARENT><OPENINGBALANCE>-100000.00</OPENINGBALANCE></LEDGER></TALLYMESSAGE>
<TALLYMESSAGE><LEDGER NAME="Site Expenses - Pune"><PARENT>Site Expenses</PARENT></LEDGER></TALLYMESSAGE>
<TALLYMESSAGE><UNIT NAME="Tonne"><ISSIMPLEUNIT>Yes</ISSIMPLEUNIT></UNIT></TALLYMESSAGE>
<TALLYMESSAGE><STOCKITEM NAME="MS Angle 40x40"><BASEUNITS>Tonne</BASEUNITS><GSTDETAILS.LIST><HSNCODE>7216</HSNCODE><STATEWISEDETAILS.LIST>
  <RATEDETAILS.LIST><GSTRATEDUTYHEAD>Integrated Tax</GSTRATEDUTYHEAD><GSTRATE> 18</GSTRATE></RATEDETAILS.LIST></STATEWISEDETAILS.LIST></GSTDETAILS.LIST></STOCKITEM></TALLYMESSAGE>
<TALLYMESSAGE><VOUCHER VCHTYPE="Journal"><GUID>tally-guid-1</GUID><DATE>20261005</DATE><VOUCHERTYPENAME>Journal</VOUCHERTYPENAME><VOUCHERNUMBER>12</VOUCHERNUMBER>
  <NARRATION>Steel for Pune site&#4;</NARRATION>
  <ALLLEDGERENTRIES.LIST><LEDGERNAME>Site Expenses - Pune</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-40000.00</AMOUNT></ALLLEDGERENTRIES.LIST>
  <ALLLEDGERENTRIES.LIST><LEDGERNAME>Kumar Steels &amp; Co</LEDGERNAME><AMOUNT>40000.00</AMOUNT>
    <BILLALLOCATIONS.LIST><NAME>KS/771</NAME><BILLTYPE>New Ref</BILLTYPE><AMOUNT>40000.00</AMOUNT></BILLALLOCATIONS.LIST></ALLLEDGERENTRIES.LIST></VOUCHER></TALLYMESSAGE>
<TALLYMESSAGE><VOUCHER VCHTYPE="Payment"><GUID>tally-guid-2</GUID><DATE>20261012</DATE><VOUCHERNUMBER>3</VOUCHERNUMBER><PARTYLEDGERNAME>Kumar Steels &amp; Co</PARTYLEDGERNAME>
  <ALLLEDGERENTRIES.LIST><LEDGERNAME>Kumar Steels &amp; Co</LEDGERNAME><AMOUNT>-30000.00</AMOUNT>
    <BILLALLOCATIONS.LIST><NAME>KS/771</NAME><BILLTYPE>Agst Ref</BILLTYPE><AMOUNT>-30000.00</AMOUNT></BILLALLOCATIONS.LIST></ALLLEDGERENTRIES.LIST>
  <ALLLEDGERENTRIES.LIST><LEDGERNAME>Axis Bank</LEDGERNAME><AMOUNT>30000.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER></TALLYMESSAGE>
<TALLYMESSAGE><VOUCHER VCHTYPE="Contra"><GUID>tally-guid-3</GUID><DATE>20261013</DATE><VOUCHERNUMBER>1</VOUCHERNUMBER>
  <ALLLEDGERENTRIES.LIST><LEDGERNAME>Cash</LEDGERNAME><AMOUNT>-5000.00</AMOUNT></ALLLEDGERENTRIES.LIST>
  <ALLLEDGERENTRIES.LIST><LEDGERNAME>Axis Bank</LEDGERNAME><AMOUNT>5000.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER></TALLYMESSAGE>
<TALLYMESSAGE><VOUCHER VCHTYPE="Payment"><GUID>tally-guid-4</GUID><DATE>20261014</DATE><ISCANCELLED>Yes</ISCANCELLED>
  <ALLLEDGERENTRIES.LIST><LEDGERNAME>Site Expenses - Pune</LEDGERNAME><AMOUNT>-1.00</AMOUNT></ALLLEDGERENTRIES.LIST>
  <ALLLEDGERENTRIES.LIST><LEDGERNAME>Axis Bank</LEDGERNAME><AMOUNT>1.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER></TALLYMESSAGE>
<TALLYMESSAGE><VOUCHER VCHTYPE="Payment"><GUID>tally-guid-5</GUID><DATE>20100101</DATE>
  <ALLLEDGERENTRIES.LIST><LEDGERNAME>Site Expenses - Pune</LEDGERNAME><AMOUNT>-1.00</AMOUNT></ALLLEDGERENTRIES.LIST>
  <ALLLEDGERENTRIES.LIST><LEDGERNAME>Axis Bank</LEDGERNAME><AMOUNT>1.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER></TALLYMESSAGE>
</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
const file = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]);

beforeAll(async () => {
  db = await openDb();
  companyId = await seedDemo(db);
}, 60_000);

describe('Tally import', () => {
  it('reads UTF-16 Tally XML with its sign convention (negative is debit)', () => {
    expect(amountMinor('-40000.00')).toBe(-4000000n);
    const t = readTally(file);
    expect(t.ledgers.map((l) => l.name)).toContain('Kumar Steels & Co');
    expect(t.ledgers.find((l) => l.name === 'Kumar Steels & Co')).toMatchObject({ gstin: KUMAR, openingMinor: 2500000n });
    expect(t.items[0]).toMatchObject({ name: 'MS Angle 40x40', unit: 'Tonne', hsn: '7216', gstRate: '18' });
    expect(t.vouchers[0]).toMatchObject({ type: 'Journal', number: '12', date: '2026-10-05' });
    expect(t.vouchers[0].narration).toBe('Steel for Pune site');
  });

  it('previews without changing anything', async () => {
    const p = await previewTally(db, companyId, file);
    expect(p).toMatchObject({ ledgers: 4, vouchers: 4, cancelled: 1, beforeBooks: 1, missingCount: 0 });
  });

  it('imports masters, openings and vouchers, with bills, and skips cancelled or too-early ones; a second run adds nothing', async () => {
    const r = await importTally(db, companyId, file, {}, user);
    expect(r).toMatchObject({ groups: 1, parties: 2, ledgers: 2, items: 1, units: 1, openings: 2, posted: 3 });
    expect(r.skipped.map((s) => s.reason).join(' | ')).toMatch(/Cancelled in Tally/);
    expect(r.skipped.find((s) => /without its GSTIN/.test(s.reason))?.examples[0]).toMatch(/Bad Gstin Traders/);
    expect(r.skipped.map((s) => s.reason).join(' | ')).toMatch(/before the books start/);
    const kumar = await one<{ gstin: string; state_code: string; ledger_id: string }>(db,
      `SELECT cp.gstin, cp.state_code, l.id AS ledger_id FROM counterparties cp JOIN ledgers l ON l.counterparty_id = cp.id WHERE cp.company_id = $1 AND cp.legal_name = 'Kumar Steels & Co'`, [companyId]);
    expect(kumar).toMatchObject({ gstin: KUMAR, state_code: '27' });
    // Opening 25,000 Cr + 40,000 Cr bill − 30,000 paid = 35,000 Cr owed.
    const bal = await one<{ s: bigint }>(db, `SELECT SUM(amount_minor)::bigint AS s FROM ledger_entries WHERE ledger_id = $1`, [kumar.ledger_id]);
    expect(bal.s).toBe(-3500000n);
    const bills = await many<{ bill_ref: string; s: bigint }>(db, `SELECT bill_ref, SUM(amount_minor)::bigint AS s FROM bill_allocations WHERE ledger_id = $1 AND bill_ref = 'KS/771' GROUP BY bill_ref`, [kumar.ledger_id]);
    expect(bills[0].s).toBe(-1000000n);                                   // 10,000 still open on KS/771
    const types = await many<{ base: string; narration: string }>(db,
      `SELECT t.base_type AS base, v.narration FROM vouchers v JOIN voucher_types t ON t.id = v.voucher_type_id WHERE v.company_id = $1 AND v.source = 'IMPORT' AND v.idempotency_key LIKE 'tally:%' ORDER BY v.voucher_date`, [companyId]);
    expect(types.map((x) => x.base)).toEqual(['JOURNAL', 'PAYMENT', 'CONTRA']);
    expect(types[0].narration).toBe('Steel for Pune site (Tally Journal No. 12)');
    const again = await importTally(db, companyId, file, {}, user);
    expect(again).toMatchObject({ groups: 0, parties: 0, ledgers: 0, items: 0, posted: 0, alreadyIn: 3 });
  });

  it('refuses a file that is not Tally XML', async () => {
    await expect(previewTally(db, companyId, Buffer.from('hello'))).rejects.toThrow(/Tally/);
  });
});
