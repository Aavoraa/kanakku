import { many, maybeOne, one, type Database, type Db } from '../db/client';
import { AppError, invalid, notFound } from '../lib/errors';
import { isIsoDate, todayIST } from '../lib/dates';
import { postVoucher } from '../ledger/post';

/**
 * Repeating entries: a voucher the books post again on a schedule. Each occurrence is posted with the key
 * "recurring:<id>:<date>", so a retry, a restart or two servers at once can never post the same one twice.
 * A failure (a locked period, a deleted party, a warning) is recorded and shown; that occurrence waits until it is
 * fixed and posted from the screen, and the schedule does not move past it.
 */
export type Frequency = 'WEEKLY' | 'MONTHLY' | 'QUARTERLY' | 'HALF_YEARLY' | 'YEARLY';
const FREQS: Frequency[] = ['WEEKLY', 'MONTHLY', 'QUARTERLY', 'HALF_YEARLY', 'YEARLY'];
const MONTHS: Record<Exclude<Frequency, 'WEEKLY'>, number> = { MONTHLY: 1, QUARTERLY: 3, HALF_YEARLY: 6, YEARLY: 12 };
const MAX_CATCH_UP = 24;   // a long-switched-off computer posts at most this many missed occurrences per entry at once

const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();   // m is 0-based

/** The occurrence after `date`: weekly adds 7 days; monthly kinds keep the anchor day, or the month's last day. */
export function nextOccurrence(date: string, freq: Frequency, anchorDay: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  if (freq === 'WEEKLY') { d.setUTCDate(d.getUTCDate() + 7); return d.toISOString().slice(0, 10); }
  const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + MONTHS[freq];
  const y = Math.floor(total / 12), m = total % 12;
  const day = Math.min(anchorDay, lastDay(y, m));
  return `${y}-${String(m + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function addDaysIso(iso: string, n: number) {
  const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);

/** The voucher as posted on another date: references that belong to one bill are cleared, the due date keeps its gap. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function forDate(template: any, date: string): Record<string, unknown> {
  const t = structuredClone(template);
  const gap = t.dueDate && t.date ? daysBetween(t.date, t.dueDate) : null;
  t.date = date;
  t.dueDate = gap !== null && gap >= 0 ? addDaysIso(date, gap) : null;
  t.partyRefNo = null; t.partyRefDate = null; t.originalRef = null;
  if (Array.isArray(t.entries)) t.entries = t.entries.map((e: Record<string, unknown>) => ({ ...e, billRef: null }));
  if (t.invoice && typeof t.invoice === 'object') t.invoice = { ...t.invoice, irn: null, ackNo: null, ackDate: null, ewayBillNo: null };
  t.confirmWarnings = false;
  return t;
}

export interface NewRecurring { voucherId: unknown; name?: unknown; frequency: unknown; nextDate?: unknown; endDate?: unknown }

/** Sets up repeating from a posted voucher, starting at its next occurrence (or a date chosen). */
export async function createRecurring(db: Db, companyId: string, b: NewRecurring, userId: string) {
  if (typeof b.voucherId !== 'string') throw invalid('Choose the entry to repeat');
  const v = await maybeOne<{ id: string; input: Record<string, unknown> | null; voucher_no: string; voucher_date: string; base_type: string; party: string | null; reverses_voucher_id: string | null }>(db,
    `SELECT v.id, v.input, v.voucher_no, v.voucher_date::text, t.base_type, cp.legal_name AS party, v.reverses_voucher_id
       FROM vouchers v JOIN voucher_types t ON t.id = v.voucher_type_id LEFT JOIN counterparties cp ON cp.id = v.counterparty_id
      WHERE v.company_id = $1 AND v.id = $2`, [companyId, b.voucherId]);
  if (!v) throw notFound('Entry');
  if (v.reverses_voucher_id || !v.input || v.base_type === 'OPENING') throw new AppError('CANNOT_REPEAT', 422, 'This entry cannot be repeated.');
  const frequency = FREQS.find((f) => f === b.frequency);
  if (!frequency) throw invalid('Choose how often it repeats');
  const anchor = Number(v.voucher_date.slice(8, 10));
  const nextDate = typeof b.nextDate === 'string' && b.nextDate ? b.nextDate : nextOccurrence(v.voucher_date, frequency, anchor);
  if (!isIsoDate(nextDate)) throw invalid('Enter the next date');
  if (nextDate <= v.voucher_date) throw invalid('The next date must be after the entry being repeated');
  const endDate = typeof b.endDate === 'string' && b.endDate ? b.endDate : null;
  if (endDate && (!isIsoDate(endDate) || endDate < nextDate)) throw invalid('The end date must be on or after the next date');
  const name = (typeof b.name === 'string' && b.name.trim()) || `${v.party ?? v.base_type.toLowerCase()} · repeats ${v.voucher_no}`;
  return one<{ id: string }>(db,
    `INSERT INTO recurring_entries (company_id, name, template, frequency, anchor_day, next_date, end_date, source_voucher_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [companyId, name.slice(0, 120), JSON.stringify(v.input), frequency, typeof b.nextDate === 'string' && b.nextDate ? Number(nextDate.slice(8, 10)) : anchor, nextDate, endDate, v.id, userId]);
}

export async function listRecurring(db: Db, companyId: string) {
  return many(db,
    `SELECT r.id, r.name, r.frequency, r.next_date::text AS "nextDate", r.end_date::text AS "endDate", r.active,
            r.template->>'voucherType' AS "voucherType", sv.total_minor::text AS "amountMinor", cp.legal_name AS party,
            (SELECT jsonb_build_object('date', x.due_date::text, 'status', x.status, 'error', x.error, 'voucherId', x.voucher_id, 'voucherNo', xv.voucher_no)
               FROM recurring_runs x LEFT JOIN vouchers xv ON xv.id = x.voucher_id WHERE x.recurring_id = r.id ORDER BY x.due_date DESC LIMIT 1) AS "lastRun",
            (SELECT count(*)::int FROM recurring_runs x WHERE x.recurring_id = r.id AND x.status = 'POSTED') AS posted
       FROM recurring_entries r LEFT JOIN vouchers sv ON sv.id = r.source_voucher_id LEFT JOIN counterparties cp ON cp.id = sv.counterparty_id
      WHERE r.company_id = $1 ORDER BY r.active DESC, r.next_date`, [companyId]);
}

export async function updateRecurring(db: Db, companyId: string, id: string, b: { active?: unknown; name?: unknown; endDate?: unknown; nextDate?: unknown }) {
  const r = await maybeOne<{ next_date: string }>(db, `SELECT next_date::text FROM recurring_entries WHERE company_id = $1 AND id = $2`, [companyId, id]);
  if (!r) throw notFound('Repeating entry');
  if (typeof b.active === 'boolean') await db.query(`UPDATE recurring_entries SET active = $3 WHERE company_id = $1 AND id = $2`, [companyId, id, b.active]);
  if (typeof b.name === 'string' && b.name.trim()) await db.query(`UPDATE recurring_entries SET name = $3 WHERE company_id = $1 AND id = $2`, [companyId, id, b.name.trim().slice(0, 120)]);
  if (b.endDate !== undefined) {
    const e = typeof b.endDate === 'string' && b.endDate ? b.endDate : null;
    if (e && !isIsoDate(e)) throw invalid('Enter a valid end date');
    await db.query(`UPDATE recurring_entries SET end_date = $3 WHERE company_id = $1 AND id = $2`, [companyId, id, e]);
  }
  if (typeof b.nextDate === 'string') {
    if (!isIsoDate(b.nextDate)) throw invalid('Enter a valid next date');
    await db.query(`UPDATE recurring_entries SET next_date = $3, anchor_day = $4 WHERE company_id = $1 AND id = $2`, [companyId, id, b.nextDate, Number(b.nextDate.slice(8, 10))]);
  }
  return { ok: true };
}

export async function deleteRecurring(db: Db, companyId: string, id: string) {
  // Entries already posted stay in the books; only the schedule goes.
  await db.query(`DELETE FROM recurring_entries WHERE company_id = $1 AND id = $2`, [companyId, id]);
  return { ok: true };
}

/**
 * Posts every occurrence due up to `today` for one entry (or all companies' entries when no id is given).
 * `confirmWarnings` posts past warnings: only when a person asks from the screen, never on the timer.
 */
export async function runDue(db: Database, opts: { today?: string; companyId?: string; id?: string; confirmWarnings?: boolean } = {}) {
  const today = opts.today ?? todayIST();
  const due = await many<{ id: string; company_id: string; template: Record<string, unknown>; frequency: Frequency; anchor_day: number; next_date: string; end_date: string | null; created_by: string }>(db,
    `SELECT id, company_id, template, frequency, anchor_day, next_date::text, end_date::text, created_by FROM recurring_entries
      WHERE active AND next_date <= $1 AND ($2::uuid IS NULL OR company_id = $2) AND ($3::uuid IS NULL OR id = $3)`,
    [today, opts.companyId ?? null, opts.id ?? null]);
  let posted = 0, failed = 0;
  for (const r of due) {
    let next = r.next_date;
    for (let i = 0; i < MAX_CATCH_UP && next <= today && (!r.end_date || next <= r.end_date); i++) {
      const input = forDate(r.template, next);
      if (opts.confirmWarnings) input.confirmWarnings = true;
      try {
        const v = await postVoucher(db, r.company_id, input, { source: 'SYSTEM', idempotencyKey: `recurring:${r.id}:${next}`, userId: r.created_by });
        await db.query(
          `INSERT INTO recurring_runs (recurring_id, due_date, status, voucher_id) VALUES ($1,$2,'POSTED',$3)
           ON CONFLICT (recurring_id, due_date) DO UPDATE SET status = 'POSTED', voucher_id = EXCLUDED.voucher_id, error = NULL, run_at = now()`, [r.id, next, v.id]);
        posted++;
        next = nextOccurrence(next, r.frequency, r.anchor_day);
        await db.query(`UPDATE recurring_entries SET next_date = $2 WHERE id = $1`, [r.id, next]);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await db.query(
          `INSERT INTO recurring_runs (recurring_id, due_date, status, error) VALUES ($1,$2,'FAILED',$3)
           ON CONFLICT (recurring_id, due_date) DO UPDATE SET status = 'FAILED', error = EXCLUDED.error, run_at = now()`, [r.id, next, msg.slice(0, 500)]);
        failed++;
        break;   // the schedule waits at the failed occurrence
      }
    }
    if (r.end_date && next > r.end_date) await db.query(`UPDATE recurring_entries SET active = false WHERE id = $1`, [r.id]);
  }
  return { posted, failed };
}

export function scheduleRecurring(db: Database) {
  const tick = () => void runDue(db).catch((e) => console.error('[repeating entries]', e instanceof Error ? e.message : e));
  const t = setInterval(tick, 30 * 60_000);
  t.unref();
  setTimeout(tick, 45_000).unref();
}
