import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { many, one, openDb } from '../src/db/client';
import { seedDemo } from '../src/db/demo';
import { saveConfig, senders } from '../src/notify/service';
import { dueCustomers, remindNow, runDueReminders, statementPdf } from '../src/notify/payments';
import { loadConfig } from '../src/notify/service';
import { config } from '../src/config';

let db: PGlite;
let companyId: string;
const user = config.localUserId;
const mails: { to: string; subject: string; text: string; files: { filename: string; content: Buffer }[] }[] = [];
const was: { to: string; params: string[]; template: string }[] = [];

beforeAll(async () => {
  db = await openDb();
  companyId = await seedDemo(db);
  senders.email = async (_c, to, subject, text, attachments) => { mails.push({ to, subject, text, files: (attachments ?? []) as { filename: string; content: Buffer }[] }); };
  senders.whatsapp = async (c, to, params) => { was.push({ to, params, template: c.template }); };
  await saveConfig(db, companyId, {
    email: { host: 'smtp.example.test', user: 'accounts@example.test', pass: 'not-a-real-password' },
    whatsapp: { token: 'test-token', phoneNumberId: '123456789' },
    payments: { on: true, afterDays: 1, everyDays: 7, minAmount: '1,000', email: true, whatsapp: true },
  }, user);
  await db.query(`UPDATE counterparties SET contact = contact || '{"email":"rajesh@example.test"}', phone = '98400 12345' WHERE company_id = $1 AND legal_name = 'Rajesh Traders'`, [companyId]);
}, 90_000);

describe('payment reminders to customers', () => {
  it('finds customers with overdue bills above the minimum', async () => {
    const cfg = await loadConfig(db, companyId);
    const due = await dueCustomers(db, companyId, cfg.payments);
    const rajesh = due.find((d) => d.party === 'Rajesh Traders');
    expect(rajesh).toBeTruthy();
    expect(rajesh!.overdueMinor).toBeGreaterThan(100000n);
    expect(rajesh!.bills.every((b) => (b.daysOverdue ?? 0) >= 1)).toBe(true);
  });

  it('makes a real PDF statement', async () => {
    const cfg = await loadConfig(db, companyId);
    const c = (await dueCustomers(db, companyId, cfg.payments)).find((d) => d.party === 'Rajesh Traders')!;
    const pdf = statementPdf({ company: 'Sharma Building Supplies', gstin: '27AAKFS4321K1ZZ', profile: { bankName: 'HDFC Bank', bankAccountNo: '50100012345678', bankIfsc: 'HDFC0001234' } as never }, c, '2026-11-26');
    const s = pdf.toString('latin1');
    expect(s.startsWith('%PDF-1.4')).toBe(true);
    expect(s).toContain('(To: Rajesh Traders');
    expect(s).toContain('HDFC0001234');
    expect(s.trimEnd().endsWith('%%EOF')).toBe(true);
    // The cross-reference offsets point at the objects.
    const xref = Number(/startxref\n(\d+)/.exec(s)![1]);
    expect(s.slice(xref, xref + 4)).toBe('xref');
  });

  it('the daily run emails (with the statement) and WhatsApps each due customer once, then waits', async () => {
    await runDueReminders(db, new Date('2026-11-26T05:00:00Z'));   // 10:30 IST, after the 09:00 send time
    const toRajesh = mails.filter((m) => m.to === 'rajesh@example.test');
    expect(toRajesh).toHaveLength(1);
    expect(toRajesh[0].subject).toMatch(/^Payment reminder from Sharma Building Supplies: Rs\. [\d,]+\.\d\d due$/);
    expect(toRajesh[0].files[0].filename).toMatch(/^Statement-Rajesh_Traders\.pdf$/);
    expect(was.find((w) => w.to === '919840012345')).toMatchObject({ template: 'kannaku_payment_reminder' });
    expect(was.find((w) => w.to === '919840012345')!.params[0]).toBe('Rajesh Traders');
    await runDueReminders(db, new Date('2026-11-26T09:00:00Z'));
    expect(mails.filter((m) => m.to === 'rajesh@example.test')).toHaveLength(1);
    const log = await many<{ status: string; auto: boolean }>(db, `SELECT status, auto FROM payment_reminders WHERE company_id = $1`, [companyId]);
    expect(log.length).toBeGreaterThanOrEqual(2);
    expect(log.every((l) => l.status === 'SENT' && l.auto)).toBe(true);
  });

  it('can be sent by hand, and never to a customer marked "no reminders" automatically', async () => {
    const rajesh = (await one<{ id: string }>(db, `SELECT id FROM counterparties WHERE company_id = $1 AND legal_name = 'Rajesh Traders'`, [companyId])).id;
    const r = await remindNow(db, companyId, rajesh, user);
    expect(r.results.map((x) => x.channel).sort()).toEqual(['EMAIL', 'WHATSAPP']);
    await db.query(`UPDATE counterparties SET contact = contact || '{"noReminders":true}' WHERE id = $1`, [rajesh]);
    await db.query(`DELETE FROM payment_reminders WHERE counterparty_id = $1`, [rajesh]);
    const before = mails.length;
    await runDueReminders(db, new Date('2026-12-30T05:00:00Z'));
    expect(mails.slice(before).some((m) => m.to === 'rajesh@example.test')).toBe(false);
  });

  it('rejects bad settings', async () => {
    await expect(saveConfig(db, companyId, { payments: { everyDays: 0 } }, user)).rejects.toThrow(/every 1 to 90 days/);
    await expect(saveConfig(db, companyId, { payments: { on: true, email: false, whatsapp: false, everyDays: 7 } }, user)).rejects.toThrow(/email, WhatsApp or both/);
  });
});
