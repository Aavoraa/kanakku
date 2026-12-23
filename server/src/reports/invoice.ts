import { UNTAXED } from '../ledger/plan';
import { many, maybeOne, one, type Db } from '../db/client';
import { AppError } from '../lib/errors';
import { STATES } from '../lib/gstin';
import { amountInWords, toMinor } from '../lib/money';
import type { CompanyProfile, InvoiceDetails, PartyContact, ShipTo } from '../ledger/invoice-details';
import { voucherDetail } from './registers';

/**
 * Everything a printed invoice shows, worked out from the posted voucher (never re-priced): the business and its
 * profile, bill-to and ship-to, each line with HSN, quantity, rate and taxable value, tax by component and rate,
 * an HSN-wise tax summary, round off, the total, and the amounts in words.
 */
/** What the invoice sheet is drawn from: a posted voucher, or a quotation / order worked out but not posted. */
export interface SheetVoucher {
  voucherType: string; voucherNo: string; date: string; totalMinor: bigint | string; counterpartyId: string | null;
  input: Record<string, unknown> | null; partyRefNo: string | null; partyRefDate: string | null; originalRef: string | null;
  placeOfSupply: string | null; paymentMode: string | null; narration: string | null; reversedByNo: string | null;
  entries: { ledgerId: string; ledgerName: string; amountMinor: bigint | string }[];
  taxes: { itemLineNo: number | null; hsnSac?: string | null; component: string; ratePpm: number; taxableMinor: bigint | string; taxMinor: bigint | string }[];
}

export async function invoiceForPrint(db: Db, companyId: string, voucherId: string) {
  const v = await voucherDetail(db, companyId, voucherId) as unknown as SheetVoucher;
  return buildInvoiceSheet(db, companyId, v);
}

/** The printable sheet. `title` names a document that is not a tax invoice (Quotation, Sales Order). */
export async function buildInvoiceSheet(db: Db, companyId: string, source: SheetVoucher, opts: { title?: string } = {}) {
  // Lines without GST are recorded for the returns only: no tax row is printed for them.
  const v = { ...source, taxes: source.taxes.filter((t) => t.component !== UNTAXED) };
  const type = v.voucherType;
  if (!['SALES', 'PURCHASE', 'CREDIT_NOTE', 'DEBIT_NOTE'].includes(type)) {
    throw new AppError('NOT_AN_INVOICE', 409, 'Only sales, purchases and credit or debit notes print as invoices.');
  }
  const big = (x: bigint | string | number) => (typeof x === 'bigint' ? x : BigInt(x));
  const abs = (x: bigint) => (x < 0n ? -x : x);

  const co = await one<{ name: string; gstin: string | null; state_code: string; profile: CompanyProfile | null }>(db,
    `SELECT name, gstin, state_code, profile FROM companies WHERE id = $1`, [companyId]);
  const party = v.counterpartyId ? await maybeOne<{ name: string; gstin: string | null; state_code: string | null; city: string | null; phone: string | null; contact: PartyContact | null }>(db,
    `SELECT legal_name AS name, gstin, state_code, city, phone, contact FROM counterparties WHERE id = $1`, [v.counterpartyId]) : null;

  const input = (v.input ?? {}) as { items?: Record<string, string | null | undefined>[]; entries?: unknown[]; pricesIncludeTax?: boolean; invoice?: Partial<InvoiceDetails> };
  const details: Partial<InvoiceDetails> = input.invoice ?? {};
  const ledgers = new Map((await many<{ id: string; name: string; tax_component: string | null; system_code: string | null; counterparty_id: string | null }>(db,
    `SELECT id, name, tax_component, system_code, counterparty_id FROM ledgers WHERE company_id = $1`, [companyId])).map((l) => [l.id, l]));

  // ---------- lines ----------
  type Line = { no: number; name: string; detail: string | null; hsnSac: string | null; qty: string | null; uom: string | null; rate: string | null; taxableMinor: bigint; ratePct: number };
  const lines: Line[] = [];
  const items = input.items ?? [];
  if (items.length) {
    const stock = new Map((await many<{ id: string; name: string; hsn_sac: string | null; uom: string }>(db,
      `SELECT i.id, i.name, i.hsn_sac, u.symbol AS uom FROM stock_items i JOIN uoms u ON u.id = i.base_uom_id WHERE i.company_id = $1`, [companyId])).map((i) => [i.id, i]));
    items.forEach((it, idx) => {
      const lineNo = idx + 1;
      const s = it.itemId ? stock.get(it.itemId) : undefined;
      const name = s?.name ?? (it.ledgerId ? ledgers.get(it.ledgerId)?.name : undefined) ?? it.description ?? 'Item';
      const taxes = v.taxes.filter((t) => t.itemLineNo === lineNo);
      // The taxable value as posted: from the tax lines when taxed (prices may have included GST), else the amount.
      const taxable = taxes.length ? abs(big(taxes[0].taxableMinor)) : abs(toMinor(String(it.amount ?? '0')));
      const ratePct = taxes.length
        ? taxes.reduce((p, t) => p + (t.component === 'CESS' ? 0 : t.ratePpm), 0) / 10_000
        : Number(it.gstRate ?? 0);
      // A stock item prints its name with the description underneath. A service line (posted to a ledger) prints the
      // description as its name, any bracketed ending in italics underneath: "Retail ERP & POS System (Advance)".
      const desc = it.description?.trim() || null;
      let lineName = name;
      let detail = desc && desc !== name ? desc : null;
      if (!s && desc) {
        const m = /^(.*\S)\s*(\([^()]*\))$/.exec(desc);
        // Only a bracketed note ("(Advance)"): keep the ledger's name and print the note under it.
        lineName = m ? m[1] : /^\(.*\)$/.test(desc) ? name : desc;
        detail = m ? m[2] : /^\(.*\)$/.test(desc) ? desc : null;
      }
      lines.push({ no: lineNo, name: lineName, detail, hsnSac: it.hsnSac ?? s?.hsn_sac ?? null, qty: it.qty || null, uom: s?.uom ?? null, rate: it.rate || null, taxableMinor: taxable, ratePct });
    });
  } else {
    // Typed as Dr/Cr lines: the goods side is every line that is not the party, a tax ledger or round off.
    const goodsCredit = type === 'SALES' || type === 'DEBIT_NOTE';
    for (const e of v.entries) {
      const l = ledgers.get(e.ledgerId);
      const amt = big(e.amountMinor);
      if (!l || l.counterparty_id || l.tax_component || l.system_code === 'ROUND_OFF') continue;
      if ((amt < 0n) !== goodsCredit) continue;
      lines.push({ no: lines.length + 1, name: e.ledgerName, detail: null, hsnSac: null, qty: null, uom: null, rate: null, taxableMinor: abs(amt), ratePct: 0 });
    }
  }

  // ---------- tax ----------
  const taxByHead = new Map<string, { component: string; ratePct: number; amountMinor: bigint }>();
  for (const t of v.taxes) {
    const key = `${t.component}|${t.ratePpm}`;
    const cur = taxByHead.get(key) ?? { component: t.component, ratePct: t.ratePpm / 10_000, amountMinor: 0n };
    cur.amountMinor += abs(big(t.taxMinor));
    taxByHead.set(key, cur);
  }
  const order = ['CGST', 'SGST', 'UTGST', 'IGST', 'CESS'];
  const taxes = [...taxByHead.values()].sort((a, b) => order.indexOf(a.component) - order.indexOf(b.component) || a.ratePct - b.ratePct);
  const taxMinor = taxes.reduce((s, t) => s + t.amountMinor, 0n);

  // HSN-wise summary (taxable value once per line, tax by component), as the GST rules ask on a tax invoice.
  const hsn = new Map<string, { hsnSac: string; taxableMinor: bigint; parts: Map<string, { ratePct: number; amountMinor: bigint }> }>();
  const lineHsn = new Map(lines.map((l) => [l.no, l.hsnSac ?? '—']));
  for (const l of lines) {
    const k = l.hsnSac ?? '—';
    const row = hsn.get(k) ?? { hsnSac: k, taxableMinor: 0n, parts: new Map() };
    row.taxableMinor += l.taxableMinor;
    hsn.set(k, row);
  }
  for (const t of v.taxes) {
    const row = hsn.get(lineHsn.get(t.itemLineNo ?? -1) ?? '—') ?? hsn.values().next().value;
    if (!row) continue;
    const comp = t.component === 'UTGST' ? 'SGST' : t.component;
    const p = row.parts.get(comp) ?? { ratePct: t.ratePpm / 10_000, amountMinor: 0n };
    p.amountMinor += abs(big(t.taxMinor));
    row.parts.set(comp, p);
  }
  const hsnSummary = [...hsn.values()].map((r) => ({
    hsnSac: r.hsnSac, taxableMinor: r.taxableMinor,
    parts: Object.fromEntries([...r.parts].map(([k, p]) => [k, p])),
    taxMinor: [...r.parts.values()].reduce((s, p) => s + p.amountMinor, 0n),
  }));

  const totalMinor = abs(big(v.totalMinor));
  const taxableMinor = lines.reduce((s, l) => s + l.taxableMinor, 0n);
  // Whatever is left between the lines plus tax and the invoice total is the rounding.
  const roundOffMinor = totalMinor - taxableMinor - taxMinor;
  const uoms = new Set(lines.map((l) => l.uom).filter(Boolean));
  const totalQty = uoms.size === 1 && lines.every((l) => l.qty) ? `${lines.reduce((s, l) => s + Number(l.qty), 0)} ${[...uoms][0]}` : null;

  const shipTo: ShipTo | null = details.shipTo ?? party?.contact?.shipTo ?? null;
  const state = (code: string | null | undefined) => (code ? { code, name: STATES[code] ?? null } : null);
  return {
    title: opts.title ?? (type === 'SALES' ? (co.gstin ? (taxMinor > 0n ? 'Tax Invoice' : 'Bill of Supply') : 'Invoice')
      : type === 'CREDIT_NOTE' ? 'Credit Note' : type === 'DEBIT_NOTE' ? 'Debit Note' : 'Purchase Voucher'),
    voucherType: type, voucherNo: v.voucherNo, date: v.date, cancelled: Boolean(v.reversedByNo),
    seller: { name: co.name, gstin: co.gstin, state: state(co.state_code), profile: co.profile ?? {} },
    party: party ? {
      name: party.name, legalName: party.contact?.legalName ?? null, address: party.contact?.address ?? null, city: party.city,
      pincode: party.contact?.pincode ?? null, gstin: party.gstin, state: state(party.state_code), phone: party.phone, email: party.contact?.email ?? null,
    } : null,
    shipTo: shipTo ? { ...shipTo, state: state(shipTo.stateCode) } : null,
    placeOfSupply: state(v.placeOfSupply),
    paymentMode: v.paymentMode, partyRefNo: v.partyRefNo, partyRefDate: v.partyRefDate, originalRef: v.originalRef,
    details, narration: v.narration,
    lines, taxes, hsnSummary, taxableMinor, taxMinor, roundOffMinor, totalMinor, totalQty,
    totalInWords: rupeesInWords(totalMinor), taxInWords: taxMinor > 0n ? rupeesInWords(taxMinor) : null,
  };
}

/** 3674200n -> "Indian Rupees Thirty Six Thousand Seven Hundred Forty Two Only" (paise as "and Seventy paise"). */
export function rupeesInWords(minor: bigint): string {
  const rupees = minor / 100n;
  const paise = minor % 100n;
  const title = (s: string) => s.replace(/-/g, ' ').replace(/\b[a-z]/g, (c) => c.toUpperCase());
  let out = `Indian Rupees ${title(amountInWords(rupees * 100n).replace(/ rupees?$/, ''))}`;
  if (paise) out += ` and ${title(amountInWords(paise * 100n).replace(/ rupees?$/, ''))} paise`;
  return `${out} Only`;
}
