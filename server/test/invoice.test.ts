import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { openDb, one } from '../src/db/client';
import { seedDemo } from '../src/db/demo';
import { postVoucher } from '../src/ledger/post';
import { createParty } from '../src/ledger/masters';
import { updateParty } from '../src/ledger/alter';
import { cleanProfile } from '../src/ledger/invoice-details';
import { invoiceForPrint, rupeesInWords } from '../src/reports/invoice';
import { todayIST } from '../src/lib/dates';
import { config } from '../src/config';
import { makeGstin } from '../src/lib/gstin';

let db: PGlite;
let companyId: string;
const user = config.localUserId;
const today = todayIST();

beforeAll(async () => {
  db = await openDb();
  companyId = await seedDemo(db);
}, 60_000);

describe('printed invoice', () => {
  it('says amounts in words the way Indian invoices do', () => {
    expect(rupeesInWords(3674200n)).toBe('Indian Rupees Thirty Six Thousand Seven Hundred Forty Two Only');
    expect(rupeesInWords(560470n)).toBe('Indian Rupees Five Thousand Six Hundred Four and Seventy paise Only');
    expect(rupeesInWords(40710000n)).toBe('Indian Rupees Four Lakh Seven Thousand One Hundred Only');
  });

  it('checks what is saved as the business profile', () => {
    expect(cleanProfile({ bankIfsc: 'hdfc0001234', phone: ' +91 98400 12345 ', email: '' })).toEqual({ bankIfsc: 'HDFC0001234', phone: '+91 98400 12345' });
    expect(() => cleanProfile({ bankIfsc: 'HDFC7237' })).toThrow(/IFSC/);
    expect(() => cleanProfile({ logo: 'https://example.com/logo.png' })).toThrow(/logo/i);
  });

  it('prints a sale with its party, references, HSN summary, round off and totals in words', async () => {
    await db.query(`UPDATE companies SET profile = $2 WHERE id = $1`, [companyId, JSON.stringify(cleanProfile({
      address: '177, Saradha Mill Road, Sundarapuram', email: 'rent@example.test', bankName: 'ICICI Bank', bankAccountNo: '615205030302', bankIfsc: 'ICIC0006152',
      declaration: 'One month rent should be paid in advance.',
    }))]);
    const party = await createParty(db, companyId, {
      // Same state as the sample company (Maharashtra), so the sale is intra-state: CGST + SGST.
      name: 'Northwind It', kind: 'CUSTOMER', gstin: makeGstin('27', 'AAAFN1234Q'),
      contact: { legalName: 'Northwind IT', address: '12, 2nd Floor, Sample Street', pincode: '641001', email: 'accounts@example.test' },
    }, user);
    const rent = (await one<{ id: string }>(db, `SELECT id FROM ledgers WHERE company_id = $1 AND name = 'Sales'`, [companyId])).id;
    const posted = await postVoucher(db, companyId, {
      voucherType: 'SALES', date: today, counterpartyId: party.id, paymentMode: 'CREDIT',
      invoice: { deliveryNote: '614, 721', deliveryNoteDate: '2-Jun-25, 23-Jul-25', deliveryTerms: '03.11.2025 to 02.12.2025, 1 Month', ackNo: '152523631579544' },
      items: [
        { ledgerId: rent, description: 'RENTAL LAPTOP (Core i7 6th Gen 8GB RAM, 256GB SSD)', qty: '2', rate: '2300', amount: '4600', gstRate: '18', hsnSac: '997315' },
        { ledgerId: rent, description: 'RENTAL LAPTOP (Core i5 8th Gen 8GB RAM, 256GB SSD)', qty: '1', rate: '2300', amount: '2300', gstRate: '18', hsnSac: '997315' },
        { ledgerId: rent, description: 'RENTAL LAPTOP (Core i5 8th Gen 8GB RAM, 256GB SSD)', qty: '13', rate: '1864.40', amount: '24237.20', gstRate: '18', hsnSac: '997315' },
      ],
    }, { source: 'MANUAL', idempotencyKey: 'print-1', userId: user });

    const inv = await invoiceForPrint(db, companyId, posted.id);
    expect(inv.title).toBe('Tax Invoice');
    expect(inv.party).toMatchObject({ name: 'Northwind It', legalName: 'Northwind IT', pincode: '641001', gstin: makeGstin('27', 'AAAFN1234Q') });
    expect(inv.details).toMatchObject({ deliveryNote: '614, 721', ackNo: '152523631579544' });
    // A service line prints its description as the name, a bracketed ending in italics underneath.
    expect(inv.lines.map((l) => [l.name, l.detail, l.hsnSac, l.taxableMinor])).toEqual([
      ['RENTAL LAPTOP', '(Core i7 6th Gen 8GB RAM, 256GB SSD)', '997315', 460000n],
      ['RENTAL LAPTOP', '(Core i5 8th Gen 8GB RAM, 256GB SSD)', '997315', 230000n],
      ['RENTAL LAPTOP', '(Core i5 8th Gen 8GB RAM, 256GB SSD)', '997315', 2423720n],
    ]);
    expect(inv.taxableMinor).toBe(3113720n);
    expect(inv.taxes.map((t) => [t.component, t.ratePct, t.amountMinor])).toEqual([['CGST', 9, 280235n], ['SGST', 9, 280235n]]);
    expect(inv.roundOffMinor).toBe(10n);
    expect(inv.totalMinor).toBe(3674200n);
    expect(inv.totalInWords).toBe('Indian Rupees Thirty Six Thousand Seven Hundred Forty Two Only');
    expect(inv.taxInWords).toBe('Indian Rupees Five Thousand Six Hundred Four and Seventy paise Only');
    expect(inv.hsnSummary).toEqual([{ hsnSac: '997315', taxableMinor: 3113720n, taxMinor: 560470n,
      parts: { CGST: { ratePct: 9, amountMinor: 280235n }, SGST: { ratePct: 9, amountMinor: 280235n } } }]);
    expect(inv.seller.profile).toMatchObject({ bankIfsc: 'ICIC0006152' });
  });

  it('keeps a party address when it is edited and refuses a bad ship-to GSTIN', async () => {
    const p = await createParty(db, companyId, { name: 'Marudham Silks', kind: 'CUSTOMER', gstin: makeGstin('33', 'AAACM1234N') }, user);
    const r = await updateParty(db, companyId, p.id, { contact: { legalName: 'Marudham Knits Private Limited', address: 'Sample Road, Tiruppur', pincode: '641604' } }, user);
    expect(r.contact).toMatchObject({ legalName: 'Marudham Knits Private Limited', pincode: '641604' });
    await expect(updateParty(db, companyId, p.id, { contact: { shipTo: { name: 'Godown', gstin: '33AAACM1234N1Z0' } } }, user)).rejects.toThrow(/Ship-to GSTIN/);
  });
});
