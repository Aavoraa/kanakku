import { many, maybeOne, one, type Database, type Db } from '../db/client';
import { AppError, invalid, notFound } from '../lib/errors';
import { audit, reverseInTx } from './post';

/**
 * Deleting entries and masters. A posted voucher is never changed or removed: deleting it posts an exact reversal on
 * the same date (so every balance, GST and stock figure is as if it never happened) and records the pair in
 * voucher_removals, which hides both from the Day Book and statements and lists them under Deleted entries.
 */

/**
 * Vouchers hidden from lists: deleted or edited ones and their reversals, when both fall on the same day (so hiding
 * the pair never changes a running balance). `companyParam` is the query's placeholder for the company id, e.g. "$1".
 */
export const hiddenVouchers = (companyParam: string) => `
  SELECT r.voucher_id AS id FROM voucher_removals r JOIN vouchers a ON a.id = r.voucher_id JOIN vouchers b ON b.id = r.reversal_id
   WHERE r.company_id = ${companyParam} AND a.voucher_date = b.voucher_date
  UNION ALL
  SELECT r.reversal_id FROM voucher_removals r JOIN vouchers a ON a.id = r.voucher_id JOIN vouchers b ON b.id = r.reversal_id
   WHERE r.company_id = ${companyParam} AND a.voucher_date = b.voucher_date`;

export async function deleteVoucher(db: Database, companyId: string, voucherId: string, p: { userId: string; reason?: unknown }) {
  const reason = typeof p.reason === 'string' ? p.reason.trim().slice(0, 300) || null : null;
  return db.transaction(async (tx) => {
    const v = await maybeOne<{ voucher_no: string; voucher_date: string; reverses_voucher_id: string | null; base_type: string; lock_date: string | null }>(tx,
      `SELECT v.voucher_no, v.voucher_date::text, v.reverses_voucher_id, t.base_type, c.lock_date::text
         FROM vouchers v JOIN voucher_types t ON t.id = v.voucher_type_id JOIN companies c ON c.id = v.company_id
        WHERE v.id = $1 AND v.company_id = $2`, [voucherId, companyId]);
    if (!v) throw notFound('Voucher');
    const removed = await maybeOne<{ kind: string }>(tx, `SELECT kind FROM voucher_removals WHERE voucher_id = $1`, [voucherId]);
    if (removed) throw new AppError('ALREADY_REMOVED', 409, `${v.voucher_no} was already ${removed.kind === 'EDITED' ? 'edited' : 'deleted'}.`);
    if (v.reverses_voucher_id) throw new AppError('IS_REVERSAL', 422, 'This is a reversal. Delete the original voucher instead.');
    if (v.lock_date && v.voucher_date <= v.lock_date) {
      throw new AppError('PERIOD_LOCKED', 422,
        `${v.voucher_no} is dated ${v.voucher_date}, and the books are locked up to ${v.lock_date}. Change the lock date in Settings to delete it${['SALES', 'PURCHASE'].includes(v.base_type) ? ', or issue a credit or debit note dated today' : ''}.`);
    }
    if (await maybeOne(tx, `SELECT 1 FROM vouchers WHERE reverses_voucher_id = $1`, [voucherId])) {
      throw new AppError('ALREADY_REVERSED', 409, `${v.voucher_no} is already reversed; there is nothing left to delete.`);
    }
    // Same date as the original, so the books read as if it was never posted.
    const reversal = await reverseInTx(tx, companyId, voucherId, { userId: p.userId, source: 'MANUAL', date: v.voucher_date, idempotencyKey: `delete:${voucherId}`, cancelNo: true });
    await tx.query(
      `INSERT INTO voucher_removals (company_id, voucher_id, reversal_id, kind, reason, removed_by) VALUES ($1,$2,$3,'DELETED',$4,$5)`,
      [companyId, voucherId, reversal.id, reason, p.userId]);
    await audit(tx, companyId, p.userId, 'MANUAL', 'DELETE', 'voucher', voucherId, { voucherNo: v.voucher_no }, { reversal: reversal.id, reason });
    return { deleted: v.voucher_no, reversalNo: reversal.voucherNo };
  });
}

/** The Deleted entries list: what was removed, by whom, when, why, and what replaced an edited one. */
export async function listRemovals(db: Db, companyId: string) {
  return many(db,
    `SELECT r.voucher_id AS "voucherId", v.voucher_no AS "voucherNo", v.voucher_date::text AS date, t.name AS "typeName",
            v.total_minor AS "totalMinor", cp.legal_name AS party, r.kind, r.reason, r.removed_at AS "removedAt",
            u.name AS "removedBy", rv.voucher_no AS "reversalNo", nv.id AS "replacedById", nv.voucher_no AS "replacedByNo"
       FROM voucher_removals r
       JOIN vouchers v ON v.id = r.voucher_id JOIN voucher_types t ON t.id = v.voucher_type_id
       JOIN vouchers rv ON rv.id = r.reversal_id
       LEFT JOIN vouchers nv ON nv.id = r.replaced_by
       LEFT JOIN counterparties cp ON cp.id = v.counterparty_id
       LEFT JOIN users u ON u.id = r.removed_by
      WHERE r.company_id = $1 ORDER BY r.removed_at DESC LIMIT 500`, [companyId]);
}

// ---------- masters ----------

/** A master that was ever used in an entry is switched off, not deleted; the books still name it. */
function inUse(what: string, n: number): never {
  throw new AppError('IN_USE', 409, `${what} is used in ${n} ${n === 1 ? 'entry' : 'entries'}, so it can't be deleted. Switch it off instead (Alter → switch off).`);
}
/** Final guard: the database refuses to remove anything still linked (a foreign key). */
async function guarded<T>(what: string, work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (e) {
    if ((e as { code?: string }).code === '23503') throw new AppError('IN_USE', 409, `${what} is still linked to other records (a petty cash box, asset, stock item or uploaded document), so it can't be deleted. Switch it off instead.`);
    throw e;
  }
}
const countEntries = async (db: Db, ledgerId: string) =>
  Number((await one<{ n: number }>(db, `SELECT count(DISTINCT voucher_id)::int AS n FROM ledger_entries WHERE ledger_id = $1`, [ledgerId])).n);

export async function deleteParty(db: Database, companyId: string, partyId: string, userId: string) {
  const p = await maybeOne<{ legal_name: string; ledger_id: string }>(db,
    `SELECT cp.legal_name, l.id AS ledger_id FROM counterparties cp JOIN ledgers l ON l.counterparty_id = cp.id WHERE cp.id = $1 AND cp.company_id = $2`, [partyId, companyId]);
  if (!p) throw notFound('Party');
  const n = Math.max(await countEntries(db, p.ledger_id),
    Number((await one<{ n: number }>(db, `SELECT count(*)::int AS n FROM vouchers WHERE counterparty_id = $1`, [partyId])).n));
  if (n) inUse(p.legal_name, n);
  await guarded(p.legal_name, () => db.transaction(async (tx) => {
    // Matches the app learned from uploaded bills go with the party.
    await tx.query(`DELETE FROM party_aliases WHERE counterparty_id = $1`, [partyId]);
    await tx.query(`DELETE FROM vendor_line_memory WHERE counterparty_id = $1`, [partyId]);
    await tx.query(`DELETE FROM ledgers WHERE id = $1`, [p.ledger_id]);
    await tx.query(`DELETE FROM counterparties WHERE id = $1`, [partyId]);
    await audit(tx, companyId, userId, 'MANUAL', 'DELETE', 'party', partyId, { name: p.legal_name }, null);
  }));
  return { deleted: p.legal_name };
}

export async function deleteLedger(db: Database, companyId: string, ledgerId: string, userId: string) {
  const l = await maybeOne<{ name: string; system_code: string | null; tax_component: string | null; counterparty_id: string | null }>(db,
    `SELECT name, system_code, tax_component, counterparty_id FROM ledgers WHERE id = $1 AND company_id = $2`, [ledgerId, companyId]);
  if (!l) throw notFound('Ledger');
  if (l.counterparty_id) throw invalid(`${l.name} is a party: delete it from the Parties list.`);
  if (l.system_code || l.tax_component) throw invalid(`${l.name} is a standard ledger the books need, so it can't be deleted.`);
  const n = await countEntries(db, ledgerId);
  if (n) inUse(l.name, n);
  await guarded(l.name, () => db.transaction(async (tx) => {
    await tx.query(`DELETE FROM vendor_line_memory WHERE ledger_id = $1`, [ledgerId]);
    await tx.query(`DELETE FROM narration_rules WHERE ledger_id = $1`, [ledgerId]);
    await tx.query(`DELETE FROM ledgers WHERE id = $1`, [ledgerId]);
    await audit(tx, companyId, userId, 'MANUAL', 'DELETE', 'ledger', ledgerId, { name: l.name }, null);
  }));
  return { deleted: l.name };
}

export async function deleteItem(db: Database, companyId: string, itemId: string, userId: string) {
  const it = await maybeOne<{ name: string }>(db, `SELECT name FROM stock_items WHERE id = $1 AND company_id = $2`, [itemId, companyId]);
  if (!it) throw notFound('Item');
  const n = Number((await one<{ n: number }>(db, `SELECT count(DISTINCT voucher_id)::int AS n FROM inventory_entries WHERE item_id = $1`, [itemId])).n);
  if (n) inUse(it.name, n);
  await guarded(it.name, () => db.transaction(async (tx) => {
    await tx.query(`DELETE FROM vendor_line_memory WHERE item_id = $1`, [itemId]);
    await tx.query(`DELETE FROM stock_items WHERE id = $1`, [itemId]);
    await audit(tx, companyId, userId, 'MANUAL', 'DELETE', 'item', itemId, { name: it.name }, null);
  }));
  return { deleted: it.name };
}

export async function deleteGroup(db: Database, companyId: string, groupId: string, userId: string) {
  const g = await maybeOne<{ name: string; system_code: string | null }>(db,
    `SELECT name, system_code FROM ledger_groups WHERE id = $1 AND company_id = $2`, [groupId, companyId]);
  if (!g) throw notFound('Group');
  if (g.system_code) throw invalid(`${g.name} is a standard group, so it can't be deleted.`);
  const kids = Number((await one<{ n: number }>(db, `SELECT count(*)::int AS n FROM ledger_groups WHERE parent_id = $1`, [groupId])).n);
  const ledgers = Number((await one<{ n: number }>(db, `SELECT count(*)::int AS n FROM ledgers WHERE group_id = $1`, [groupId])).n);
  if (kids || ledgers) throw new AppError('IN_USE', 409, `${g.name} still holds ${[ledgers && `${ledgers} ledger${ledgers === 1 ? '' : 's'}`, kids && `${kids} sub-group${kids === 1 ? '' : 's'}`].filter(Boolean).join(' and ')}. Move or delete them first.`);
  await guarded(g.name, () => db.transaction(async (tx) => {
    await tx.query(`DELETE FROM ledger_groups WHERE id = $1`, [groupId]);
    await audit(tx, companyId, userId, 'MANUAL', 'DELETE', 'group', groupId, { name: g.name }, null);
  }));
  return { deleted: g.name };
}
