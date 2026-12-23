import { many, maybeOne, one, type Db } from '../db/client';
import { AppError, invalid } from '../lib/errors';
import { toMinor } from '../lib/money';

/**
 * GSTR-2B matching. The 2B file (downloaded from the portal) lists what suppliers reported; each invoice and note in
 * it is matched to a purchase in the books by supplier GSTIN and bill number (compared without spaces, punctuation
 * or leading zeros). Field names follow GSTN's 2B file: data.rtnprd, data.docdata.b2b[].inv[] / cdnr[].nt[], with
 * invoice totals (v4) or item lines (v3) — both are read.
 */
type Money = bigint;
const TOLERANCE = 100n;   // ₹1: rounding on either side
const norm = (s: string | null | undefined) => (s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^0+(?=\d)/, '');
const isoFromDmy = (s: unknown) => (typeof s === 'string' && /^\d{2}-\d{2}-\d{4}$/.test(s) ? `${s.slice(6)}-${s.slice(3, 5)}-${s.slice(0, 2)}` : null);
const m = (v: unknown): Money => { const n = Number(v ?? 0); return Number.isFinite(n) ? toMinor(n.toFixed(2)) : 0n; };

export interface TwoBDoc {
  kind: 'INVOICE' | 'CREDIT_NOTE' | 'DEBIT_NOTE'; ctin: string; supplier: string; number: string; date: string | null;
  valueMinor: Money; taxableMinor: Money; taxMinor: Money; itcAvailable: boolean; reason: string | null;
}

/** Reads the downloaded 2B file (the whole file, or just its "data" part). */
export function parse2b(raw: unknown): { gstin: string; rtnprd: string; docs: TwoBDoc[] } {
  const file = (raw ?? {}) as Record<string, unknown>;
  const data = (file.data ?? file) as Record<string, unknown>;
  const gstin = String(data.gstin ?? '');
  const rtnprd = String(data.rtnprd ?? '');
  if (!/^\d{2}[A-Z0-9]{13}$/.test(gstin) || !/^\d{6}$/.test(rtnprd)) {
    throw invalid('This does not look like a GSTR-2B file from the GST portal (it has no GSTIN and return period). Download the JSON from Returns → GSTR-2B.');
  }
  const dd = (data.docdata ?? {}) as Record<string, unknown>;
  const docs: TwoBDoc[] = [];
  const totals = (x: Record<string, unknown>) => {
    const items = Array.isArray(x.items) ? (x.items as Record<string, unknown>[]) : null;
    const sum = (k: string) => (items ? items.reduce((s, i) => s + m(i[k]), 0n) : m(x[k]));
    return { taxable: sum('txval'), tax: sum('igst') + sum('cgst') + sum('sgst') + sum('cess') };
  };
  for (const s of (Array.isArray(dd.b2b) ? dd.b2b : []) as Record<string, unknown>[]) {
    for (const inv of (Array.isArray(s.inv) ? s.inv : []) as Record<string, unknown>[]) {
      const t = totals(inv);
      docs.push({ kind: 'INVOICE', ctin: String(s.ctin ?? ''), supplier: String(s.trdnm ?? ''), number: String(inv.inum ?? ''), date: isoFromDmy(inv.dt),
        valueMinor: m(inv.val), taxableMinor: t.taxable, taxMinor: t.tax, itcAvailable: inv.itcavl !== 'N', reason: typeof inv.rsn === 'string' ? inv.rsn : null });
    }
  }
  for (const s of (Array.isArray(dd.cdnr) ? dd.cdnr : []) as Record<string, unknown>[]) {
    for (const nt of (Array.isArray(s.nt) ? s.nt : []) as Record<string, unknown>[]) {
      const t = totals(nt);
      docs.push({ kind: nt.typ === 'D' ? 'DEBIT_NOTE' : 'CREDIT_NOTE', ctin: String(s.ctin ?? ''), supplier: String(s.trdnm ?? ''), number: String(nt.ntnum ?? ''), date: isoFromDmy(nt.dt),
        valueMinor: m(nt.val), taxableMinor: t.taxable, taxMinor: t.tax, itcAvailable: nt.itcavl !== 'N', reason: typeof nt.rsn === 'string' ? nt.rsn : null });
    }
  }
  return { gstin, rtnprd, docs };
}

export async function upload2b(db: Db, companyId: string, raw: unknown, fileName: string | null, userId: string) {
  const parsed = parse2b(raw);
  const co = await one<{ gstin: string | null }>(db, `SELECT gstin FROM companies WHERE id = $1`, [companyId]);
  if (!co.gstin) throw new AppError('NO_GSTIN', 409, 'Add the business GSTIN in Company settings first.');
  if (co.gstin !== parsed.gstin) throw new AppError('OTHER_GSTIN', 422, `This GSTR-2B is for ${parsed.gstin}, not this business (${co.gstin}).`);
  const data = ((raw as Record<string, unknown>).data ?? raw) as object;
  await db.query(
    `INSERT INTO gstr2b_uploads (company_id, rtnprd, data, file_name, uploaded_by) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (company_id, rtnprd) DO UPDATE SET data = EXCLUDED.data, file_name = EXCLUDED.file_name, uploaded_by = EXCLUDED.uploaded_by, uploaded_at = now()`,
    [companyId, parsed.rtnprd, JSON.stringify(data), fileName?.slice(0, 200) ?? null, userId]);
  return { rtnprd: parsed.rtnprd, documents: parsed.docs.length };
}

export async function list2b(db: Db, companyId: string) {
  return many<{ rtnprd: string; fileName: string | null; uploadedAt: string }>(db,
    `SELECT rtnprd, file_name AS "fileName", uploaded_at::text AS "uploadedAt" FROM gstr2b_uploads WHERE company_id = $1 ORDER BY right(rtnprd, 4) DESC, left(rtnprd, 2) DESC`, [companyId]);
}

interface BookDoc { id: string; voucherNo: string; kind: 'INVOICE' | 'CREDIT_NOTE'; date: string; ctin: string; supplier: string; ref: string | null; valueMinor: Money; taxableMinor: Money; taxMinor: Money; itcMinor: Money }

/** Purchases (and purchase returns, matched to suppliers' credit notes) from registered suppliers, with their GST. */
async function bookDocs(db: Db, companyId: string, from: string | null, to: string | null): Promise<BookDoc[]> {
  const rows = await many<{ id: string; voucher_no: string; base: string; date: string; ctin: string; supplier: string; ref: string | null; total: bigint; taxable: bigint; tax: bigint; itc: bigint }>(db,
    `SELECT v.id, v.voucher_no, t.base_type AS base, v.voucher_date::text AS date, cp.gstin AS ctin, cp.legal_name AS supplier, v.party_ref_no AS ref, v.total_minor AS total,
            COALESCE((SELECT SUM(x.taxable_minor) FROM voucher_tax_lines x WHERE x.voucher_id = v.id AND x.component IN ('IGST','CGST')), 0)::bigint AS taxable,
            COALESCE((SELECT SUM(x.tax_minor) FROM voucher_tax_lines x WHERE x.voucher_id = v.id), 0)::bigint AS tax,
            COALESCE((SELECT SUM(x.tax_minor) FROM voucher_tax_lines x WHERE x.voucher_id = v.id AND x.itc_eligible), 0)::bigint AS itc
       FROM vouchers v JOIN voucher_types t ON t.id = v.voucher_type_id JOIN counterparties cp ON cp.id = v.counterparty_id
      WHERE v.company_id = $1 AND t.base_type IN ('PURCHASE','DEBIT_NOTE') AND cp.gstin IS NOT NULL AND v.reverses_voucher_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM vouchers r WHERE r.reverses_voucher_id = v.id)
        AND ($2::date IS NULL OR v.voucher_date >= $2) AND ($3::date IS NULL OR v.voucher_date <= $3)`, [companyId, from, to]);
  const a = (x: bigint) => (x < 0n ? -x : x);
  return rows.map((r) => ({ id: r.id, voucherNo: r.voucher_no, kind: r.base === 'PURCHASE' ? 'INVOICE' : 'CREDIT_NOTE', date: r.date, ctin: r.ctin, supplier: r.supplier, ref: r.ref,
    valueMinor: a(r.total), taxableMinor: a(r.taxable), taxMinor: a(r.tax), itcMinor: a(r.itc) }));
}

/** The comparison for one return period. "Not in 2B" looks at purchases dated in that month. */
export async function match2b(db: Db, companyId: string, rtnprd: string) {
  if (!/^\d{6}$/.test(rtnprd)) throw invalid('Choose a return period');
  const up = await maybeOne<{ data: unknown; uploaded_at: string; file_name: string | null }>(db,
    `SELECT data, uploaded_at::text, file_name FROM gstr2b_uploads WHERE company_id = $1 AND rtnprd = $2`, [companyId, rtnprd]);
  if (!up) throw new AppError('NO_2B', 404, 'No GSTR-2B uploaded for this period yet.');
  const { docs } = parse2b(up.data);
  const all = await bookDocs(db, companyId, null, null);
  const y = rtnprd.slice(2), mo = rtnprd.slice(0, 2);
  const monthFrom = `${y}-${mo}-01`, monthTo = new Date(Date.UTC(Number(y), Number(mo), 0)).toISOString().slice(0, 10);
  const byKey = new Map<string, BookDoc[]>();
  for (const b of all) { const k = `${b.kind}|${b.ctin}|${norm(b.ref)}`; byKey.set(k, [...(byKey.get(k) ?? []), b]); }
  const used = new Set<string>();
  const matched: unknown[] = [], different: unknown[] = [], missing: unknown[] = [];
  for (const d of docs) {
    const kind = d.kind === 'DEBIT_NOTE' ? 'INVOICE' : d.kind;   // a supplier's debit note is booked like a purchase
    const cands = (byKey.get(`${kind}|${d.ctin}|${norm(d.number)}`) ?? []).filter((b) => !used.has(b.id));
    const b = cands[0];
    if (!b) { missing.push({ ...d, reasonText: reasonText(d) }); continue; }
    used.add(b.id);
    const diffs: string[] = [];
    const dTax = b.taxMinor - d.taxMinor, dTaxable = b.taxableMinor - d.taxableMinor;
    if ((dTaxable < 0n ? -dTaxable : dTaxable) > TOLERANCE) diffs.push('taxable value');
    if ((dTax < 0n ? -dTax : dTax) > TOLERANCE) diffs.push('tax');
    if (d.date && b.date !== d.date) diffs.push('date');
    const row = { twoB: d, books: b, diffs, taxDiffMinor: dTax, reasonText: reasonText(d) };
    (diffs.some((x) => x !== 'date') ? different : matched).push(row);
  }
  const notIn2b = all.filter((b) => !used.has(b.id) && b.date >= monthFrom && b.date <= monthTo && b.itcMinor !== 0n);
  const sum = (xs: Money[]) => xs.reduce((s, x) => s + x, 0n);
  return {
    rtnprd, uploadedAt: up.uploaded_at, fileName: up.file_name,
    matched, different, missing, notIn2b,
    summary: {
      twoBDocs: docs.length,
      twoBItcMinor: sum(docs.filter((d) => d.itcAvailable).map((d) => (d.kind === 'CREDIT_NOTE' ? -d.taxMinor : d.taxMinor))),
      matched: matched.length, different: different.length, missing: missing.length, notIn2b: notIn2b.length,
      missingTaxMinor: sum(missing.map((x) => (x as TwoBDoc).taxMinor)),
      atRiskItcMinor: sum(notIn2b.map((b) => (b.kind === 'CREDIT_NOTE' ? -b.itcMinor : b.itcMinor))),
      notAvailable: docs.filter((d) => !d.itcAvailable).length,
    },
  };
}

function reasonText(d: TwoBDoc) {
  if (d.itcAvailable) return null;
  return d.reason === 'P' ? 'Credit not available: place of supply is in your supplier\'s state (POS rule)'
    : d.reason === 'C' ? 'Credit not available: supplier filed after the time limit'
    : 'Credit not available as per GSTR-2B';
}
