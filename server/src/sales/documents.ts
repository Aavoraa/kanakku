import { many, maybeOne, one, type Database, type Db } from '../db/client';
import { AppError, invalid, notFound } from '../lib/errors';
import { fiscalYear, isIsoDate } from '../lib/dates';
import { postVoucher, previewVoucher } from '../ledger/post';
import { buildInvoiceSheet, type SheetVoucher } from '../reports/invoice';

/**
 * Quotations and sales orders. They hold the sales invoice they would become (the same items, rates and tax), are
 * numbered on their own (QT/26-27/0001, SO/26-27/0001), and touch the books only when converted: then the invoice is
 * posted like any other, and the document remembers which one it became.
 */
export type Kind = 'QUOTATION' | 'SALES_ORDER';
const PREFIX: Record<Kind, string> = { QUOTATION: 'QT', SALES_ORDER: 'SO' };
const TITLE: Record<Kind, string> = { QUOTATION: 'Quotation', SALES_ORDER: 'Sales Order' };
const asKind = (k: unknown): Kind => { if (k === 'QUOTATION' || k === 'SALES_ORDER') return k; throw invalid('Choose quotation or sales order'); };

/** The input as a sale, checked and worked out by the posting engine (without posting). */
async function priced(db: Database, companyId: string, raw: unknown) {
  if (!raw || typeof raw !== 'object') throw invalid('The items are missing');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const input: Record<string, any> = { ...(raw as Record<string, unknown>), voucherType: 'SALES', confirmWarnings: false };
  if (!Array.isArray(input.items) || input.items.length === 0) throw invalid('Add at least one item or service line');
  const p = await previewVoucher(db, companyId, input);
  return { input, preview: p };
}

export async function createSalesDoc(db: Database, companyId: string, b: { kind: unknown; input: unknown; validUntil?: unknown; fromDocId?: string | null }, userId: string) {
  const kind = asKind(b.kind);
  const { input, preview } = await priced(db, companyId, b.input);
  const date = String(input.date);
  const validUntil = typeof b.validUntil === 'string' && b.validUntil ? b.validUntil : null;
  if (validUntil && (!isIsoDate(validUntil) || validUntil < date)) throw invalid('"Valid until" must be on or after the date');
  return db.transaction(async (tx) => {
    const co = await one<{ fy_start_month: number }>(tx, `SELECT fy_start_month FROM companies WHERE id = $1`, [companyId]);
    const fy = fiscalYear(date, co.fy_start_month);
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 7))`, [`${companyId}:${kind}`]);
    const seq = (await one<{ n: number }>(tx, `SELECT COALESCE(MAX(seq), 0)::int + 1 AS n FROM sales_documents WHERE company_id = $1 AND kind = $2 AND fiscal_year = $3`, [companyId, kind, fy])).n;
    const docNo = `${PREFIX[kind]}/${String((fy - 1) % 100).padStart(2, '0')}-${String(fy % 100).padStart(2, '0')}/${String(seq).padStart(4, '0')}`;
    return one<{ id: string; docNo: string }>(tx,
      `INSERT INTO sales_documents (company_id, kind, doc_no, fiscal_year, seq, doc_date, valid_until, counterparty_id, input, total_minor, from_doc_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id, doc_no AS "docNo"`,
      [companyId, kind, docNo, fy, seq, date, validUntil, input.counterpartyId ?? null, JSON.stringify(input), preview.totalMinor, b.fromDocId ?? null, userId]);
  });
}

async function getDoc(db: Db, companyId: string, id: string) {
  const d = await maybeOne<{ id: string; kind: Kind; doc_no: string; doc_date: string; valid_until: string | null; status: string; input: Record<string, unknown>; total_minor: bigint; voucher_id: string | null; from_doc_id: string | null; counterparty_id: string | null }>(db,
    `SELECT id, kind, doc_no, doc_date::text, valid_until::text, status, input, total_minor, voucher_id, from_doc_id, counterparty_id
       FROM sales_documents WHERE company_id = $1 AND id = $2`, [companyId, id]);
  if (!d) throw notFound('Document');
  return d;
}

export async function updateSalesDoc(db: Database, companyId: string, id: string, b: { input: unknown; validUntil?: unknown }) {
  const d = await getDoc(db, companyId, id);
  if (d.status === 'CONVERTED' || d.status === 'CANCELLED') throw new AppError('CLOSED', 409, `This ${TITLE[d.kind].toLowerCase()} is ${d.status.toLowerCase()} and cannot be changed.`);
  const { input, preview } = await priced(db, companyId, b.input);
  const validUntil = typeof b.validUntil === 'string' && b.validUntil ? b.validUntil : null;
  if (validUntil && (!isIsoDate(validUntil) || validUntil < String(input.date))) throw invalid('"Valid until" must be on or after the date');
  await db.query(
    `UPDATE sales_documents SET input = $3, total_minor = $4, doc_date = $5, valid_until = $6, counterparty_id = $7, updated_at = now() WHERE company_id = $1 AND id = $2`,
    [companyId, id, JSON.stringify(input), preview.totalMinor, input.date, validUntil, input.counterpartyId ?? null]);
  return { ok: true };
}

export async function listSalesDocs(db: Db, companyId: string, kind: unknown) {
  return many(db,
    `SELECT d.id, d.kind, d.doc_no AS "docNo", d.doc_date::text AS date, d.valid_until::text AS "validUntil", d.status,
            d.total_minor::text AS "totalMinor", cp.legal_name AS party, v.voucher_no AS "invoiceNo", d.voucher_id AS "voucherId",
            f.doc_no AS "fromDocNo", (SELECT o.doc_no FROM sales_documents o WHERE o.from_doc_id = d.id LIMIT 1) AS "orderNo"
       FROM sales_documents d LEFT JOIN counterparties cp ON cp.id = d.counterparty_id LEFT JOIN vouchers v ON v.id = d.voucher_id
       LEFT JOIN sales_documents f ON f.id = d.from_doc_id
      WHERE d.company_id = $1 AND d.kind = $2 ORDER BY d.doc_date DESC, d.seq DESC`, [companyId, asKind(kind)]);
}

export async function salesDocDetail(db: Db, companyId: string, id: string) {
  const d = await getDoc(db, companyId, id);
  return { id: d.id, kind: d.kind, docNo: d.doc_no, date: d.doc_date, validUntil: d.valid_until, status: d.status, input: d.input, totalMinor: d.total_minor, voucherId: d.voucher_id };
}

export async function setSalesDocStatus(db: Db, companyId: string, id: string, status: unknown) {
  const d = await getDoc(db, companyId, id);
  if (!['OPEN', 'ACCEPTED', 'CANCELLED'].includes(String(status))) throw invalid('Unknown status');
  if (d.status === 'CONVERTED') throw new AppError('CLOSED', 409, 'It has already become an invoice.');
  await db.query(`UPDATE sales_documents SET status = $3, updated_at = now() WHERE company_id = $1 AND id = $2`, [companyId, id, status]);
  return { ok: true };
}

/** A quotation the customer accepted becomes a sales order (the quotation is marked accepted). */
export async function quotationToOrder(db: Database, companyId: string, id: string, userId: string, date: string) {
  const d = await getDoc(db, companyId, id);
  if (d.kind !== 'QUOTATION') throw invalid('Only a quotation becomes an order');
  if (d.status === 'CONVERTED' || d.status === 'CANCELLED') throw new AppError('CLOSED', 409, 'This quotation is closed.');
  const existing = await maybeOne<{ id: string; doc_no: string }>(db, `SELECT id, doc_no FROM sales_documents WHERE company_id = $1 AND from_doc_id = $2`, [companyId, id]);
  if (existing) return { id: existing.id, docNo: existing.doc_no };
  const order = await createSalesDoc(db, companyId, { kind: 'SALES_ORDER', input: { ...d.input, date }, fromDocId: id }, userId);
  await db.query(`UPDATE sales_documents SET status = 'ACCEPTED', updated_at = now() WHERE id = $1`, [id]);
  return order;
}

/**
 * Posts the sales invoice (the input as reviewed on the sales screen) and closes the document, and the quotation an
 * order came from. The key "salesdoc:<id>" makes a retried click return the same invoice, never a second one.
 */
export async function convertSalesDoc(db: Database, companyId: string, id: string, voucherInput: unknown, userId: string) {
  const d = await getDoc(db, companyId, id);
  if (d.status === 'CANCELLED') throw new AppError('CLOSED', 409, 'This document was cancelled.');
  const input = { ...(voucherInput as Record<string, unknown>), voucherType: 'SALES' };
  const posted = await postVoucher(db, companyId, input, { source: 'MANUAL', idempotencyKey: `salesdoc:${id}`, userId });
  await db.query(`UPDATE sales_documents SET status = 'CONVERTED', voucher_id = $3, updated_at = now() WHERE company_id = $1 AND id = $2`, [companyId, id, posted.id]);
  if (d.from_doc_id) await db.query(`UPDATE sales_documents SET status = 'CONVERTED', voucher_id = $3, updated_at = now() WHERE company_id = $1 AND id = $2`, [companyId, d.from_doc_id, posted.id]);
  return posted;
}

/** The printable quotation / order, drawn exactly like an invoice with its own title. */
export async function salesDocForPrint(db: Database, companyId: string, id: string) {
  const d = await getDoc(db, companyId, id);
  const p = await previewVoucher(db, companyId, d.input);
  const i = d.input as { paymentMode?: string; narration?: string | null };
  const v: SheetVoucher = {
    voucherType: 'SALES', voucherNo: d.doc_no, date: d.doc_date, totalMinor: p.totalMinor, counterpartyId: d.counterparty_id, input: d.input,
    partyRefNo: null, partyRefDate: null, originalRef: null, placeOfSupply: p.placeOfSupply ?? null, paymentMode: i.paymentMode ?? null,
    narration: i.narration ?? null, reversedByNo: null, entries: p.entries, taxes: p.taxes,
  };
  const sheet = await buildInvoiceSheet(db, companyId, v, { title: TITLE[d.kind] });
  return { ...sheet, validUntil: d.valid_until, cancelled: d.status === 'CANCELLED' };
}
