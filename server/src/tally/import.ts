import crypto from 'node:crypto';
import { many, maybeOne, one, type Database, type Db } from '../db/client';
import { STATES, gstinState, isValidGstin } from '../lib/gstin';
import { createGroup, createItem, createLedger, createParty, setOpeningBalance } from '../ledger/masters';
import { postVoucher } from '../ledger/post';
import { readTally, type TallyVoucher } from './parse';

/**
 * Brings Tally data in: groups, ledgers (parties with GSTIN and state), units, stock items, opening balances, and
 * vouchers. Safe to run again: masters already here (same name) are reused, and each voucher has the key
 * "tally:<GUID>", so it is never posted twice.
 *
 * Vouchers come in as accounting entries with every amount, ledger, date, narration and bill reference kept (so
 * ledgers, outstanding bills, Trial Balance, P&L and Balance Sheet match Tally): a voucher touching cash or bank as
 * Payment / Receipt / Contra, anything else as Journal. Item quantities and GST invoice details are not carried over;
 * GST returns for imported periods are taken as already filed. Tally's number is kept in the narration.
 */
const UQC: Record<string, string> = { nos: 'NOS', no: 'NOS', pcs: 'PCS', pc: 'PCS', kg: 'KGS', kgs: 'KGS', bag: 'BAG', bags: 'BAG', ltr: 'LTR', ltrs: 'LTR', mtr: 'MTR', mtrs: 'MTR', box: 'BOX', set: 'SET', sets: 'SET', doz: 'DOZ', ton: 'TON', tonne: 'TON', sqft: 'SQF', sqm: 'SQM', gms: 'GMS', gm: 'GMS', btl: 'BTL', roll: 'ROL', pair: 'PRS' };
const BILL: Record<string, string> = { 'new ref': 'NEW_REF', 'agst ref': 'AGST_REF', advance: 'ADVANCE', 'on account': 'ON_ACCOUNT' };
const low = (s: string) => s.trim().toLowerCase();

export interface ImportOptions { vouchers?: boolean; from?: string | null; to?: string | null }
interface Skip { reason: string; count: number; examples: string[] }

export interface ImportResult {
  groups: number; ledgers: number; parties: number; items: number; units: number; openings: number;
  posted: number; alreadyIn: number; skipped: Skip[]; vouchersInFile: number;
}

async function context(db: Db, companyId: string) {
  const groups = await many<{ id: string; name: string; code: string | null; path: string }>(db,
    `SELECT id, name, system_code AS code, path::text FROM ledger_groups WHERE company_id = $1`, [companyId]);
  const ledgers = await many<{ id: string; name: string; group_id: string; counterparty_id: string | null }>(db,
    `SELECT id, name, group_id, counterparty_id FROM ledgers WHERE company_id = $1`, [companyId]);
  return { groups, ledgers };
}

/** Under which standard group (by code) a group sits. */
function codeOf(groups: { id: string; code: string | null; path: string }[], groupId: string) {
  const g = groups.find((x) => x.id === groupId);
  if (!g) return null;
  return groups.filter((s) => s.code && (g.path === s.path || g.path.startsWith(`${s.path}.`))).sort((a, b) => b.path.length - a.path.length)[0]?.code ?? null;
}

/** What is in the file, and what would happen, without changing anything. */
export async function previewTally(db: Db, companyId: string, file: Buffer) {
  const t = readTally(file);
  const { ledgers } = await context(db, companyId);
  const known = new Set(ledgers.map((l) => low(l.name)));
  for (const l of t.ledgers) known.add(low(l.name));
  const co = await one<{ books_from: string; lock_date: string | null }>(db, `SELECT books_from::text, lock_date::text FROM companies WHERE id = $1`, [companyId]);
  const live = t.vouchers.filter((v) => !v.cancelled && v.date);
  const dates = live.map((v) => v.date!).sort();
  const missing = new Set<string>();
  for (const v of live) for (const e of v.entries) if (!known.has(low(e.ledger))) missing.add(e.ledger);
  const byType = new Map<string, number>();
  for (const v of live) byType.set(v.type, (byType.get(v.type) ?? 0) + 1);
  return {
    groups: t.groups.length, ledgers: t.ledgers.length, newLedgers: t.ledgers.filter((l) => !ledgers.some((x) => low(x.name) === low(l.name))).length,
    units: t.units.length, items: t.items.length, vouchers: live.length, cancelled: t.vouchers.length - live.length,
    from: dates[0] ?? null, to: dates[dates.length - 1] ?? null, byType: Object.fromEntries(byType),
    beforeBooks: live.filter((v) => v.date! < co.books_from).length, booksFrom: co.books_from,
    inLockedPeriod: co.lock_date ? live.filter((v) => v.date! <= co.lock_date!).length : 0,
    missingLedgers: [...missing].slice(0, 20), missingCount: missing.size,
  };
}

export async function importTally(db: Database, companyId: string, file: Buffer, opts: ImportOptions, userId: string, progress?: (done: number, total: number) => void): Promise<ImportResult> {
  const t = readTally(file);
  const res: ImportResult = { groups: 0, ledgers: 0, parties: 0, items: 0, units: 0, openings: 0, posted: 0, alreadyIn: 0, skipped: [], vouchersInFile: t.vouchers.length };
  const skip = (reason: string, example: string) => {
    const s = res.skipped.find((x) => x.reason === reason) ?? (res.skipped.push({ reason, count: 0, examples: [] }), res.skipped[res.skipped.length - 1]);
    s.count++;
    if (s.examples.length < 5) s.examples.push(example);
  };
  let ctx = await context(db, companyId);
  const groupId = (name: string) => ctx.groups.find((g) => low(g.name) === low(name) || low(g.name).replace(/[^a-z]/g, '') === low(name).replace(/[^a-z]/g, ''))?.id;

  // ---------- groups (parents first; several passes for nested ones) ----------
  let pending = t.groups.filter((g) => !groupId(g.name) && low(g.name) !== 'primary');
  for (let pass = 0; pass < 6 && pending.length; pass++) {
    const next: typeof pending = [];
    for (const g of pending) {
      const parent = groupId(g.parent);
      if (!parent) { next.push(g); continue; }
      await createGroup(db, companyId, { name: g.name, parentId: parent });
      res.groups++;
      ctx = await context(db, companyId);
    }
    pending = next;
  }
  for (const g of pending) skip('Group whose parent is a top-level group of its own (add it in Masters)', g.name);

  // ---------- units and items ----------
  const uoms = await many<{ id: string; symbol: string }>(db, `SELECT id, symbol FROM uoms WHERE company_id = $1`, [companyId]);
  const uomId = async (u: string) => {
    const sym = u.trim().slice(0, 20) || 'Nos';
    const f = uoms.find((x) => low(x.symbol) === low(sym));
    if (f) return f.id;
    const created = await one<{ id: string }>(db, `INSERT INTO uoms (company_id, symbol, uqc, decimals) VALUES ($1,$2,$3,$4) RETURNING id`, [companyId, sym, UQC[low(sym)] ?? 'OTH', 2]);
    uoms.push({ id: created.id, symbol: sym });
    res.units++;
    return created.id;
  };
  for (const u of t.units) await uomId(u);
  const haveItems = new Set((await many<{ name: string }>(db, `SELECT name FROM stock_items WHERE company_id = $1`, [companyId])).map((i) => low(i.name)));
  for (const it of t.items) {
    if (haveItems.has(low(it.name))) continue;
    try {
      await createItem(db, companyId, { name: it.name.slice(0, 120), uomId: await uomId(it.unit), hsnSac: it.hsn, gstRate: it.gstRate ?? undefined }, userId);
      res.items++; haveItems.add(low(it.name));
    } catch (e) { skip('Stock item that could not be added', `${it.name}: ${e instanceof Error ? e.message : e}`); }
  }

  // ---------- ledgers and parties ----------
  const stateCode = (name: string | null, gstin: string | null) => {
    if (gstin) return gstinState(gstin);
    if (!name) return null;
    return Object.entries(STATES).find(([, n]) => low(n) === low(name))?.[0] ?? null;
  };
  const openings: { ledgerId: string; drMinor: bigint; name: string }[] = [];
  for (const l of t.ledgers) {
    const existing = ctx.ledgers.find((x) => low(x.name) === low(l.name));
    let id = existing?.id;
    if (!id) {
      const gid = groupId(l.parent);
      if (!gid) { skip('Ledger whose group is not in the file or in Masters', `${l.name} (group ${l.parent || '?'})`); continue; }
      const code = codeOf(ctx.groups, gid);
      try {
        if (code === 'SUNDRY_DEBTORS' || code === 'SUNDRY_CREDITORS') {
          // A GSTIN Tally kept that fails the check digit: the party comes in without it, and is listed for fixing.
          const gstin = l.gstin && isValidGstin(l.gstin) ? l.gstin : null;
          if (l.gstin && !gstin) skip('Party added without its GSTIN, which is not valid (fix it in Masters)', `${l.name}: ${l.gstin}`);
          const p = await createParty(db, companyId, { name: l.name, kind: code === 'SUNDRY_DEBTORS' ? 'CUSTOMER' : 'SUPPLIER', gstin, stateCode: stateCode(l.state, gstin) }, userId, 'IMPORT');
          id = p.ledgerId; res.parties++;
          // A party made in a sub-group of debtors / creditors goes where Tally had it.
          await db.query(`UPDATE ledgers SET group_id = $2 WHERE id = $1`, [id, gid]);
        } else {
          id = (await createLedger(db, companyId, { name: l.name, groupId: gid }, userId)).id;
          res.ledgers++;
        }
      } catch (e) { skip('Ledger that could not be added', `${l.name}: ${e instanceof Error ? e.message : e}`); continue; }
    }
    if (l.openingMinor !== 0n) openings.push({ ledgerId: id!, drMinor: -l.openingMinor, name: l.name });
  }
  ctx = await context(db, companyId);
  for (const o of openings) {
    const cur = await one<{ s: bigint | null }>(db,
      `SELECT SUM(e.amount_minor)::bigint AS s FROM ledger_entries e JOIN vouchers v ON v.id = e.voucher_id JOIN voucher_types t ON t.id = v.voucher_type_id
        WHERE e.ledger_id = $1 AND t.base_type = 'OPENING'`, [o.ledgerId]);
    if (cur.s && cur.s !== 0n) { if (cur.s !== o.drMinor) skip('Opening balance kept as already entered here (differs from Tally)', o.name); continue; }
    const system = await maybeOne<{ code: string | null }>(db, `SELECT system_code AS code FROM ledgers WHERE id = $1`, [o.ledgerId]);
    if (system?.code === 'PL_ACCOUNT') continue;   // worked out by the books, not entered
    try { await setOpeningBalance(db, companyId, o.ledgerId, o.drMinor, userId); res.openings++; }
    catch (e) { skip('Opening balance that could not be set', `${o.name}: ${e instanceof Error ? e.message : e}`); }
  }

  // ---------- vouchers ----------
  if (opts.vouchers === false) return res;
  const co = await one<{ books_from: string; lock_date: string | null }>(db, `SELECT books_from::text, lock_date::text FROM companies WHERE id = $1`, [companyId]);
  const byName = new Map(ctx.ledgers.map((l) => [low(l.name), l]));
  const cashBank = new Set(ctx.ledgers.filter((l) => ['CASH_IN_HAND', 'BANK_ACCOUNTS', 'BANK_OD'].includes(codeOf(ctx.groups, l.group_id) ?? '')).map((l) => l.id));
  const billWise = new Set((await many<{ id: string }>(db, `SELECT id FROM ledgers WHERE company_id = $1 AND bill_wise`, [companyId])).map((l) => l.id));
  const list = t.vouchers.filter((v) => (!opts.from || (v.date ?? '') >= opts.from) && (!opts.to || (v.date ?? '') <= opts.to));
  let done = 0;
  for (const v of list) {
    done++;
    if (done % 25 === 0) progress?.(done, list.length);
    const label = `${v.type} ${v.number || '(no number)'} of ${v.date ?? '?'}`;
    if (v.cancelled) { skip('Cancelled in Tally', label); continue; }
    if (!v.date) { skip('No date', label); continue; }
    if (v.date < co.books_from) { skip(`Dated before the books start here (${co.books_from}): set "Books from" earlier, or import into a company for those years`, label); continue; }
    if (co.lock_date && v.date <= co.lock_date) { skip(`In the locked period (up to ${co.lock_date})`, label); continue; }
    const input = toInput(v, byName, cashBank, billWise);
    if ('missing' in input) { skip('Uses a ledger not in this company (import the masters too)', `${label}: ${input.missing}`); continue; }
    const key = `tally:${v.guid ?? crypto.createHash('sha1').update(`${v.type}|${v.number}|${v.date}|${v.entries.map((e) => `${e.ledger}:${e.amountMinor}`).join(',')}`).digest('hex')}`;
    try {
      const p = await postVoucher(db, companyId, input, { source: 'IMPORT', idempotencyKey: key, userId });
      if (p.alreadyPosted) res.alreadyIn++; else res.posted++;
    } catch (e) { skip(`Not accepted: ${e instanceof Error ? e.message.replace(/Line \d+: /, '').slice(0, 120) : e}`, label); }
  }
  progress?.(list.length, list.length);
  return res;
}

/** A Tally voucher as this app's accounting entry. */
function toInput(v: TallyVoucher, byName: Map<string, { id: string; counterparty_id: string | null }>, cashBank: Set<string>, billWise: Set<string>): Record<string, unknown> | { missing: string } {
  const entries: { ledgerId: string; side: 'DR' | 'CR'; amount: string; billRef?: string | null; billType?: string | null }[] = [];
  const rupees = (m: bigint) => { const a = m < 0n ? -m : m; return `${a / 100n}.${String(a % 100n).padStart(2, '0')}`; };
  for (const e of v.entries) {
    const l = byName.get(low(e.ledger));
    if (!l) return { missing: e.ledger };
    const side = e.amountMinor < 0n ? 'DR' : 'CR';
    if (billWise.has(l.id) && e.bills.length) {
      let left = e.amountMinor < 0n ? -e.amountMinor : e.amountMinor;
      for (const b of e.bills) {
        const amt = b.amountMinor < 0n ? -b.amountMinor : b.amountMinor;
        if (amt === 0n || amt > left) continue;
        entries.push({ ledgerId: l.id, side, amount: rupees(amt), billRef: b.name.slice(0, 40) || null, billType: BILL[low(b.type)] ?? (b.name ? 'AGST_REF' : 'ON_ACCOUNT') });
        left -= amt;
      }
      if (left > 0n) entries.push({ ledgerId: l.id, side, amount: rupees(left), billType: 'ON_ACCOUNT' });
    } else entries.push({ ledgerId: l.id, side, amount: rupees(e.amountMinor) });
  }
  const cashDr = entries.some((e) => e.side === 'DR' && cashBank.has(e.ledgerId)), cashCr = entries.some((e) => e.side === 'CR' && cashBank.has(e.ledgerId));
  const voucherType = entries.every((e) => cashBank.has(e.ledgerId)) ? 'CONTRA' : cashCr ? 'PAYMENT' : cashDr ? 'RECEIPT' : 'JOURNAL';
  const party = (v.party && byName.get(low(v.party))) || entries.map((e) => [...byName.values()].find((l) => l.id === e.ledgerId)).find((l) => l?.counterparty_id);
  const no = v.number ? ` (Tally ${v.type} No. ${v.number})` : ` (Tally ${v.type})`;
  return {
    voucherType, date: v.date, entries, counterpartyId: party?.counterparty_id ?? null,
    narration: `${v.narration}${no}`.trim().slice(0, 1000), confirmWarnings: true,
  };
}

// ---------- background jobs (a big Day Book takes a while) ----------
interface Job { id: string; companyId: string; status: 'RUNNING' | 'DONE' | 'FAILED'; done: number; total: number; result?: ImportResult; error?: string; startedAt: number }
const jobs = new Map<string, Job>();

export function startImport(db: Database, companyId: string, file: Buffer, opts: ImportOptions, userId: string) {
  if ([...jobs.values()].some((j) => j.companyId === companyId && j.status === 'RUNNING')) {
    return { error: 'An import is already running for this company.' };
  }
  for (const [k, j] of jobs) if (Date.now() - j.startedAt > 6 * 3600e3) jobs.delete(k);
  const job: Job = { id: crypto.randomUUID(), companyId, status: 'RUNNING', done: 0, total: 0, startedAt: Date.now() };
  jobs.set(job.id, job);
  void importTally(db, companyId, file, opts, userId, (d, t) => { job.done = d; job.total = t; })
    .then((r) => { job.status = 'DONE'; job.result = r; })
    .catch((e) => { job.status = 'FAILED'; job.error = e instanceof Error ? e.message : String(e); });
  return { jobId: job.id };
}

export function jobStatus(companyId: string, id: string) {
  const j = jobs.get(id);
  if (!j || j.companyId !== companyId) return null;
  return { status: j.status, done: j.done, total: j.total, result: j.result, error: j.error };
}
