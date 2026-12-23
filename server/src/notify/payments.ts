import { many, maybeOne, one, type Db } from '../db/client';
import { AppError } from '../lib/errors';
import { todayIST } from '../lib/dates';
import { toMinor } from '../lib/money';
import { ageing } from '../reports/registers';
import { pdfDocument, type PdfLine } from '../lib/pdf';
import type { CompanyProfile } from '../ledger/invoice-details';
import { loadConfig, phone, senders, type NotifyConfig } from './service';

/**
 * Payment reminders: each customer with overdue invoices gets one message listing them, by email (with a PDF
 * statement attached) and/or WhatsApp (an approved template), sent through the business's own accounts set up under
 * Settings → Reminders. Automatic ones start `afterDays` after a due date and repeat at most every `everyDays`; any
 * customer can also be reminded by hand. Every attempt is logged. A party marked "no reminders" is never sent one.
 */
interface Bill { billRef: string; billDate: string; dueDate: string | null; daysOverdue: number | null; amountMinor: bigint }
export interface DueCustomer {
  counterpartyId: string; party: string; email: string | null; phone: string | null; optedOut: boolean;
  bills: Bill[]; overdueMinor: bigint; oldestDue: string | null; lastSentAt: string | null;
}

const inrText = (m: bigint) => {
  const neg = m < 0n, a = neg ? -m : m;
  const r = (a / 100n).toString(), p = (a % 100n).toString().padStart(2, '0');
  const grouped = r.length > 3 ? `${r.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${r.slice(-3)}` : r;
  return `${neg ? '-' : ''}${grouped}.${p}`;
};
const dmy = (iso: string) => `${iso.slice(8, 10)}-${iso.slice(5, 7)}-${iso.slice(0, 4)}`;

/** Customers with bills at least `afterDays` past due (and owing at least the minimum), with their contacts. */
export async function dueCustomers(db: Db, companyId: string, cfg: NotifyConfig['payments'], asOf = todayIST()): Promise<DueCustomer[]> {
  const a = await ageing(db, companyId, 'receivable', asOf);
  const min = toMinor(cfg.minAmount || '0');
  const out: DueCustomer[] = [];
  for (const p of a.parties) {
    if (!p.counterpartyId) continue;
    const bills = (p.bills as Bill[]).filter((b) => b.amountMinor > 0n && b.daysOverdue !== null && b.daysOverdue >= Math.max(cfg.afterDays, 1));
    const overdue = bills.reduce((s, b) => s + b.amountMinor, 0n);
    if (!bills.length || overdue < min || overdue <= 0n) continue;
    const cp = await one<{ name: string; phone: string | null; contact: { email?: string | null; noReminders?: boolean } | null }>(db,
      `SELECT legal_name AS name, phone, contact FROM counterparties WHERE id = $1`, [p.counterpartyId]);
    const last = await maybeOne<{ at: string }>(db,
      `SELECT max(sent_at)::text AS at FROM payment_reminders WHERE company_id = $1 AND counterparty_id = $2 AND status = 'SENT'`, [companyId, p.counterpartyId]);
    out.push({
      counterpartyId: p.counterpartyId, party: cp.name, email: cp.contact?.email || null, phone: cp.phone, optedOut: Boolean(cp.contact?.noReminders),
      bills, overdueMinor: overdue, oldestDue: bills.map((b) => b.dueDate!).sort()[0] ?? null, lastSentAt: last?.at ?? null,
    });
  }
  return out;
}

async function seller(db: Db, companyId: string) {
  return one<{ name: string; gstin: string | null; profile: CompanyProfile | null }>(db, `SELECT name, gstin, profile FROM companies WHERE id = $1`, [companyId]);
}

/** The PDF statement attached to the email. */
export function statementPdf(s: { company: string; gstin: string | null; profile: CompanyProfile | null }, c: DueCustomer, asOf: string): Buffer {
  const L: PdfLine[] = [
    { text: s.company, font: 'F2', size: 16 },
    ...(s.gstin ? [{ text: `GSTIN ${s.gstin}`, size: 9 }] : []),
    ...(s.profile?.address ? [{ text: String(s.profile.address).replace(/\s*\n\s*/g, ', ').slice(0, 110), size: 9 }] : []),
    { text: 'Statement of overdue invoices', font: 'F2', size: 13, gapBefore: 14 },
    { text: `To: ${c.party}      As on: ${dmy(asOf)}`, size: 10, gapBefore: 2 },
    { rule: true, gapBefore: 6 },
    { text: `${'Invoice'.padEnd(20)}${'Date'.padEnd(12)}${'Due on'.padEnd(12)}${'Days late'.padStart(9)}${'Amount (Rs.)'.padStart(17)}`, font: 'F3', size: 9 },
    { rule: true },
    ...c.bills.map((b) => ({ text: `${b.billRef.slice(0, 19).padEnd(20)}${dmy(b.billDate).padEnd(12)}${(b.dueDate ? dmy(b.dueDate) : '').padEnd(12)}${String(b.daysOverdue ?? '').padStart(9)}${inrText(b.amountMinor).padStart(17)}`, font: 'F3' as const, size: 9 })),
    { rule: true },
    { text: `${'Total overdue'.padEnd(53)}${inrText(c.overdueMinor).padStart(17)}`, font: 'F3', size: 9 },
  ];
  const p: Partial<CompanyProfile> = s.profile ?? {};
  if (p.bankAccountNo) {
    L.push({ text: 'How to pay', font: 'F2', size: 11, gapBefore: 16 });
    {
      L.push({ text: `Bank: ${[p.bankName, p.bankBranch].filter(Boolean).join(', ')}`, size: 10 });
      L.push({ text: `Account: ${p.bankAccountName ? `${p.bankAccountName}, ` : ''}${p.bankAccountNo}${p.bankIfsc ? `   IFSC: ${p.bankIfsc}` : ''}`, size: 10 });
    }
  }
  L.push({ text: 'Please ignore this statement if you have already paid. Thank you for your business.', size: 9, gapBefore: 18 });
  return pdfDocument(L, `Statement for ${c.party}`);
}

function emailText(company: string, c: DueCustomer) {
  return [
    `Dear ${c.party},`, '',
    `This is a friendly reminder from ${company}: the following invoice${c.bills.length === 1 ? ' is' : 's are'} past due.`, '',
    ...c.bills.map((b) => `  ${b.billRef}  dated ${dmy(b.billDate)}, due ${b.dueDate ? dmy(b.dueDate) : '-'}: Rs. ${inrText(b.amountMinor)}`), '',
    `Total due: Rs. ${inrText(c.overdueMinor)}`, '',
    'The statement is attached. Please ignore this message if you have already paid.', '', 'Thank you,', company,
  ].join('\n');
}

export interface SendResult { channel: 'EMAIL' | 'WHATSAPP'; to: string; ok: boolean; error?: string }

/** Sends one customer's reminder on every channel that is set up and has their address. */
export async function remindCustomer(db: Db, companyId: string, c: DueCustomer, opts: { auto: boolean; userId?: string | null; asOf?: string; cfg?: NotifyConfig }): Promise<SendResult[]> {
  const cfg = opts.cfg ?? await loadConfig(db, companyId);
  const s = await seller(db, companyId);
  const results: SendResult[] = [];
  const canEmail = Boolean(cfg.email.host && cfg.email.user && cfg.email.pass) && (!opts.auto || cfg.payments.email);
  const canWa = Boolean(cfg.whatsapp.token && cfg.whatsapp.phoneNumberId) && (!opts.auto || cfg.payments.whatsapp);
  const log = async (r: SendResult) => {
    results.push(r);
    await db.query(
      `INSERT INTO payment_reminders (company_id, counterparty_id, channel, recipient, status, error, amount_minor, bills, auto, sent_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [companyId, c.counterpartyId, r.channel, r.to, r.ok ? 'SENT' : 'FAILED', r.error?.slice(0, 500) ?? null, c.overdueMinor,
        JSON.stringify(c.bills.map((b) => ({ ...b, amountMinor: b.amountMinor.toString() }))), opts.auto, opts.userId ?? null]);
  };
  const tryIt = async (channel: SendResult['channel'], to: string, fn: () => Promise<void>) => {
    try { await fn(); await log({ channel, to, ok: true }); } catch (e) { await log({ channel, to, ok: false, error: e instanceof Error ? e.message : String(e) }); }
  };
  if (canEmail && c.email) {
    const pdf = statementPdf({ company: s.name, gstin: s.gstin, profile: s.profile }, c, opts.asOf ?? todayIST());
    await tryIt('EMAIL', c.email, () => senders.email(cfg.email, c.email!, `Payment reminder from ${s.name}: Rs. ${inrText(c.overdueMinor)} due`, emailText(s.name, c),
      [{ filename: `Statement-${c.party.replace(/[^\w-]+/g, '_').slice(0, 40)}.pdf`, content: pdf, contentType: 'application/pdf' }]));
  }
  if (canWa && c.phone) {
    let to: string | null = null;
    try { to = phone(c.phone); } catch { await log({ channel: 'WHATSAPP', to: c.phone, ok: false, error: 'The mobile number on this party is not valid' }); }
    if (to) {
      const invoices = c.bills.map((b) => b.billRef).join(', ');
      const params = [c.party, s.name, `Rs. ${inrText(c.overdueMinor)}`, invoices.length > 60 ? `${invoices.slice(0, 57)}...` : invoices, c.oldestDue ? dmy(c.oldestDue) : '-'];
      await tryIt('WHATSAPP', to, () => senders.whatsapp({ ...cfg.whatsapp, template: cfg.payments.template }, to!, params));
    }
  }
  return results;
}

/** "Send reminder" on the Receivables screen. */
export async function remindNow(db: Db, companyId: string, counterpartyId: string, userId: string) {
  const cfg = await loadConfig(db, companyId);
  const c = (await dueCustomers(db, companyId, { ...cfg.payments, afterDays: 1, minAmount: '0' })).find((x) => x.counterpartyId === counterpartyId);
  if (!c) throw new AppError('NOTHING_DUE', 409, 'This customer has no overdue invoices.');
  const canEmail = Boolean(cfg.email.host && cfg.email.user && cfg.email.pass), canWa = Boolean(cfg.whatsapp.token && cfg.whatsapp.phoneNumberId);
  if (!canEmail && !canWa) throw new AppError('NO_CHANNEL', 409, 'Set up email or WhatsApp first, in Settings → Reminders.');
  if ((!canEmail || !c.email) && (!canWa || !c.phone)) {
    throw new AppError('NO_CONTACT', 409, `${c.party} has no ${canEmail ? 'email address' : ''}${canEmail && canWa ? ' or ' : ''}${canWa ? 'mobile number' : ''}. Add it in Masters → Parties.`);
  }
  return { results: await remindCustomer(db, companyId, c, { auto: false, userId, cfg }), overdueMinor: c.overdueMinor };
}

export async function reminderOverview(db: Db, companyId: string) {
  const cfg = await loadConfig(db, companyId);
  const due = await dueCustomers(db, companyId, cfg.payments);
  const recent = await many(db,
    `SELECT r.channel, r.recipient, r.status, r.error, r.amount_minor::text AS "amountMinor", r.auto, r.sent_at::text AS "sentAt", cp.legal_name AS party
       FROM payment_reminders r JOIN counterparties cp ON cp.id = r.counterparty_id WHERE r.company_id = $1 ORDER BY r.sent_at DESC LIMIT 50`, [companyId]);
  return { due: due.map((d) => ({ ...d, overdueMinor: d.overdueMinor.toString(), bills: d.bills.map((b) => ({ ...b, amountMinor: b.amountMinor.toString() })) })), recent };
}

/** The daily run: customers due a reminder and not reminded within `everyDays`. */
export async function runDueReminders(db: Db, now = new Date()) {
  const rows = await many<{ company_id: string }>(db, `SELECT company_id FROM notification_settings`);
  const hhmm = new Date(now.getTime() + 5.5 * 3600e3).toISOString().slice(11, 16);
  let sent = 0;
  for (const r of rows) {
    const cfg = await loadConfig(db, r.company_id);
    if (!cfg.payments.on || hhmm < cfg.sendAt) continue;
    for (const c of await dueCustomers(db, r.company_id, cfg.payments)) {
      if (c.optedOut || (!c.email && !c.phone)) continue;
      if (c.lastSentAt && Date.now() - Date.parse(c.lastSentAt) < (cfg.payments.everyDays * 864e5 - 3600e3)) continue;
      // Not today again if today's attempt failed: one try per customer per day.
      const triedToday = await maybeOne(db, `SELECT 1 FROM payment_reminders WHERE company_id = $1 AND counterparty_id = $2 AND auto AND sent_at > now() - interval '20 hours'`, [r.company_id, c.counterpartyId]);
      if (triedToday) continue;
      const res = await remindCustomer(db, r.company_id, c, { auto: true, cfg });
      sent += res.filter((x) => x.ok).length;
    }
  }
  return { sent };
}

export function schedulePaymentReminders(db: Db) {
  const tick = () => void runDueReminders(db).catch((e) => console.error('[payment reminders]', e instanceof Error ? e.message : e));
  const t = setInterval(tick, 15 * 60_000);
  t.unref();
  setTimeout(tick, 60_000).unref();
}
