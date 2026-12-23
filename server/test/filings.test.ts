import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';

// The AI is replaced: each test says what it "reads" from the uploaded file. No real call is ever made.
const ai = vi.hoisted(() => ({ next: null as unknown }));
vi.mock('../src/ai/model', async (orig) => ({ ...(await orig<object>()), structuredCall: vi.fn(async () => ai.next) }));

import { openDb, one } from '../src/db/client';
import { seedDemo } from '../src/db/demo';
import { config } from '../src/config';
import { attachFiling, deleteFiling, filingFile, listFilings, uploadFiling } from '../src/compliance/filings';
import { complianceItems } from '../src/compliance/service';
import { addDays, todayIST } from '../src/lib/dates';

let db: PGlite;
let companyId: string;
const user = config.localUserId;
const pdf = (tag: string) => ({ name: `${tag}.pdf`, mime: 'application/pdf', data: Buffer.from(`%PDF-1.4 ${tag}`) });
const wasAi = config.aiEnabled;

beforeAll(async () => {
  db = await openDb();
  companyId = await seedDemo(db);
  config.aiEnabled = true;
}, 60_000);
afterAll(() => { config.aiEnabled = wasAi; });

/** The latest GSTR-3B on the calendar whose period has ended: the kind of return someone has already filed. */
async function pastGstr3b() {
  const items = await complianceItems(db, companyId, addDays(todayIST(), -200), todayIST());
  return items.filter((i) => i.kind === 'GSTR3B' && i.periodTo < todayIST()).sort((a, b) => b.periodTo.localeCompare(a.periodTo))[0];
}

describe('uploading filed returns', () => {
  it('reads a GSTR-3B, marks its calendar item done and checks it against the books', async () => {
    const item = await pastGstr3b();
    expect(item).toBeTruthy();
    const month = item.periodFrom.slice(0, 7);
    ai.next = { form: 'GSTR3B', period_from: month, period_to: item.periodTo.slice(0, 7), reference: 'AA3311260123456', filed_on: addDays(item.periodTo, 18) > todayIST() ? todayIST() : addDays(item.periodTo, 18),
      gstin: null, pan: null, tax_liability: '5604.70', amount_paid: '1200', summary: `GSTR-3B for ${month}` };
    const r = await uploadFiling(db, companyId, pdf('3b'), user);
    expect(r.matched?.key).toBe(item.key);
    expect(r.markedDone).toBe(true);
    expect(r.check?.returnMinor).toBe(560470n);
    expect(typeof r.check?.booksMinor).toBe('bigint');

    const rec = await one<{ reference: string; amount_minor: bigint }>(db, `SELECT reference, amount_minor FROM compliance_records WHERE company_id = $1 AND key = $2`, [companyId, item.key]);
    expect(rec).toMatchObject({ reference: 'AA3311260123456', amount_minor: 120000n });
    expect((await filingFile(db, companyId, r.filing.id)).data.toString()).toBe('%PDF-1.4 3b');
    expect((await listFilings(db, companyId)).map((f) => f.key)).toContain(item.key);
  });

  it('never overwrites an item already marked done, and refuses the same file twice', async () => {
    const item = await pastGstr3b();
    ai.next = { form: 'GSTR3B', period_from: item.periodFrom.slice(0, 7), period_to: item.periodTo.slice(0, 7), reference: 'DIFFERENT-ARN', filed_on: todayIST(),
      gstin: null, pan: null, tax_liability: null, amount_paid: '999', summary: 'again' };
    const r = await uploadFiling(db, companyId, pdf('3b-copy'), user);
    expect(r.alreadyDone).toBe(true);
    expect(r.markedDone).toBe(false);
    const rec = await one<{ reference: string }>(db, `SELECT reference FROM compliance_records WHERE company_id = $1 AND key = $2`, [companyId, item.key]);
    expect(rec.reference).toBe('AA3311260123456');
    await expect(uploadFiling(db, companyId, pdf('3b'), user)).rejects.toMatchObject({ code: 'DUPLICATE_FILE' });
  });

  it('lists candidates when nothing matches, and attaches to the one the user picks', async () => {
    ai.next = { form: 'GSTR1', period_from: '1999-01', period_to: '1999-01', reference: 'OLD', filed_on: '1999-02-10', gstin: null, pan: null, tax_liability: null, amount_paid: null, summary: 'old GSTR-1' };
    const r = await uploadFiling(db, companyId, pdf('old-gstr1'), user);
    expect(r.matched).toBeNull();
    const items = await complianceItems(db, companyId, addDays(todayIST(), -200), todayIST());
    const gstr1 = items.find((i) => i.kind === 'GSTR1' && !i.record?.doneOn)!;
    const a = await attachFiling(db, companyId, r.filing.id, gstr1.key, true, user);
    expect(a.markedDone).toBe(true);
    await expect(attachFiling(db, companyId, r.filing.id, 'GSTR1:2099-01:2099-01', false, user)).rejects.toThrow(/not found/);
  });

  it('attaches proof to a chosen item without reading it, and deletes proof without undoing the record', async () => {
    const item = await pastGstr3b();
    ai.next = null; // reading must not be needed
    const r = await uploadFiling(db, companyId, { name: 'challan.jpg', mime: 'image/jpeg', data: Buffer.from('jpegbytes') }, user, item.key);
    expect(r.matched?.key).toBe(item.key);
    expect(r.read).toBeNull();
    await deleteFiling(db, companyId, r.filing.id);
    expect((await listFilings(db, companyId)).map((f) => f.id)).not.toContain(r.filing.id);
    expect(await one(db, `SELECT 1 AS x FROM compliance_records WHERE company_id = $1 AND key = $2`, [companyId, item.key])).toEqual({ x: 1 });
    await expect(uploadFiling(db, companyId, { name: 'notes.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: Buffer.from('x') }, user, item.key))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_FILE' });
  });
});
