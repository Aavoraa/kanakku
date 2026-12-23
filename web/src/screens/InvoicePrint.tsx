import { useEffect, useState } from 'react';
import { api, c, ApiError, type CompanyProfile, type InvoiceDetails } from '../api';
import { useApp } from '../state';
import { useKeys } from '../keys';
import { ErrorBox, Kbd } from '../components/ui';
import { fmtDate, inr } from '../format';

interface PlaceRef { code: string; name: string | null }
interface Party { name: string; legalName?: string | null; address?: string | null; city?: string | null; pincode?: string | null; gstin: string | null; state: PlaceRef | null; phone?: string | null; email?: string | null }
interface PrintInvoice {
  title: string; voucherType: string; voucherNo: string; date: string; cancelled: boolean; validUntil?: string | null;
  seller: { name: string; gstin: string | null; state: PlaceRef | null; profile: CompanyProfile };
  party: Party | null;
  shipTo: { name?: string; address?: string; pincode?: string; gstin?: string; state: PlaceRef | null } | null;
  placeOfSupply: PlaceRef | null; paymentMode: string | null; partyRefNo: string | null; partyRefDate: string | null; originalRef: string | null;
  details: InvoiceDetails; narration: string | null;
  lines: { no: number; name: string; detail: string | null; hsnSac: string | null; qty: string | null; uom: string | null; rate: string | null; taxableMinor: string; ratePct: number }[];
  taxes: { component: string; ratePct: number; amountMinor: string }[];
  hsnSummary: { hsnSac: string; taxableMinor: string; taxMinor: string; parts: Record<string, { ratePct: number; amountMinor: string }> }[];
  taxableMinor: string; taxMinor: string; roundOffMinor: string; totalMinor: string; totalQty: string | null;
  totalInWords: string; taxInWords: string | null;
}

const pctText = (p: number) => `${Number.isInteger(p) ? p : p.toFixed(2).replace(/0+$/, '')}%`;
const stateLine = (s: PlaceRef | null) => (s ? `${s.name ?? ''}, Code : ${s.code}` : null);
const qtyText = (q: string | null) => (q ? String(Number(q)) : '');

/** One printable invoice (A4). The browser's print dialog saves it as a PDF. */
/** A posted invoice (id), or a quotation / sales order (salesDocId) drawn the same way. */
export function InvoicePrint({ params }: { params: { id?: string; salesDocId?: string } }) {
  const app = useApp();
  const [inv, setInv] = useState<PrintInvoice | null>(null);
  const [error, setError] = useState<{ message: string } | null>(null);
  useEffect(() => {
    let live = true;
    api.get<PrintInvoice>(c(params.salesDocId ? `/sales-docs/${params.salesDocId}/print` : `/vouchers/${params.id}/invoice`))
      .then((r) => { if (live) setInv(r); })
      .catch((e) => { if (live) setError({ message: e instanceof ApiError ? e.message : String(e) }); });
    return () => { live = false; };
  }, [params.id, params.salesDocId]);
  useKeys({ 'Ctrl+P': () => { window.print(); } });

  if (error) return <div><ErrorBox error={error} /><button onClick={() => app.back()}>Back</button></div>;
  if (!inv) return <p className="muted">Preparing the invoice…</p>;

  const p = inv.seller.profile;
  // A quotation or sales order uses its own word in place of "Invoice".
  const docWord = /^(Quotation|Sales Order)$/.test(inv.title) ? inv.title : 'Invoice';
  const d = inv.details;
  const outward = inv.voucherType === 'SALES' || inv.voucherType === 'CREDIT_NOTE';
  // On a sale the business is the seller and the party the buyer; a purchase is printed the other way round.
  const from: Party = outward
    ? { name: inv.seller.name, address: p.address, city: p.city, pincode: p.pincode, gstin: inv.seller.gstin, state: inv.seller.state, phone: p.phone, email: p.email }
    : inv.party ?? { name: '—', gstin: null, state: null };
  const to: Party | null = outward ? inv.party : { name: inv.seller.name, address: p.address, city: p.city, pincode: p.pincode, gstin: inv.seller.gstin, state: inv.seller.state, phone: p.phone, email: p.email };
  const components = ['CGST', 'SGST', 'IGST', 'CESS'].filter((k) => inv.hsnSummary.some((h) => h.parts[k]));
  const refs: [string, string | null | undefined][] = [
    [outward ? `${docWord} No.` : 'Voucher No.', inv.voucherNo], ['Dated', fmtDate(inv.date)],
    ...(!outward ? [["Supplier's Invoice No.", inv.partyRefNo], ['Supplier Invoice Date', inv.partyRefDate ? fmtDate(inv.partyRefDate) : null]] as [string, string | null][] : []),
    ['Against Invoice', inv.originalRef],
    ['Place of Supply', inv.placeOfSupply ? `${inv.placeOfSupply.name ?? ''} (${inv.placeOfSupply.code})` : null],
    ['Mode/Terms of Payment', d.paymentTerms ?? (inv.paymentMode ? inv.paymentMode[0] + inv.paymentMode.slice(1).toLowerCase() : null)],
    ["Buyer's Order No.", d.buyerOrderNo], ['Order Dated', d.buyerOrderDate ? fmtDate(d.buyerOrderDate) : null],
    ['Delivery Note', d.deliveryNote], ['Delivery Note Date', d.deliveryNoteDate],
    ['Dispatch Doc No.', d.dispatchDocNo], ['Dispatched through', d.dispatchedThrough], ['Destination', d.destination],
    ['Terms of Delivery', d.deliveryTerms],
  ];
  const notes = [p.invoiceNote, d.note].filter(Boolean) as string[];
  const bank = [['Account Name', p.bankAccountName], ['Bank', p.bankName], ['Branch', p.bankBranch], ['A/c No.', p.bankAccountNo], ['IFSC', p.bankIfsc]].filter(([, v]) => v);

  const PartyBlock = ({ label, x, ship }: { label: string; x: Party | PrintInvoice['shipTo']; ship?: boolean }) => x && (
    <div className="inv-box">
      <div className="inv-label">{label}</div>
      <div className="inv-party-name">{x.name}</div>
      {!ship && (x as Party).legalName && <div className="inv-strong">{(x as Party).legalName}</div>}
      {x.address && <div className="inv-pre">{x.address}</div>}
      {(!ship && ((x as Party).city || x.pincode)) && <div>{[(x as Party).city, x.pincode].filter(Boolean).join(' – ')}</div>}
      {ship && x.pincode && <div>{x.pincode}</div>}
      {x.gstin && <div><span className="inv-k">GSTIN/UIN</span> : {x.gstin}</div>}
      {stateLine(x.state) && <div><span className="inv-k">State Name</span> : {stateLine(x.state)}</div>}
      {!ship && (x as Party).phone && <div><span className="inv-k">Phone</span> : {(x as Party).phone}</div>}
      {!ship && (x as Party).email && <div><span className="inv-k">E-Mail</span> : {(x as Party).email}</div>}
    </div>
  );

  return (
    <div className="invoice-screen">
      <div className="invoice-toolbar no-print">
        <button onClick={() => app.back()}>Back</button>
        <button className="primary" onClick={() => window.print()}>Print / Save as PDF <Kbd>Ctrl+P</Kbd></button>
        <span className="muted small">In the print window, choose “Save as PDF” to send it by email or WhatsApp. Add your address, bank details and logo in Settings → Invoice details.</span>
      </div>

      <article className="invoice-sheet" aria-label={`${inv.title} ${inv.voucherNo}`}>
        {inv.cancelled && <div className="inv-cancelled">CANCELLED</div>}
        <header className="inv-head">
          <div className="inv-brand">
            {outward && p.logo && <img src={p.logo} alt="" />}
            <div>
              <div className="inv-seller">{outward ? inv.seller.name : from.name}</div>
              {outward && p.website && <div className="inv-muted">{p.website}</div>}
            </div>
          </div>
          <div className="inv-title">
            <div className="inv-title-main">{inv.title}</div>
            {(d.irn || d.ackNo) && <div className="inv-einvoice">e-Invoice</div>}
            {inv.validUntil && <div className="inv-einvoice">Valid until {fmtDate(inv.validUntil)}</div>}
          </div>
        </header>

        {(d.irn || d.ackNo) && (
          <div className="inv-irn">
            {d.irn && <div><span className="inv-k">IRN</span> : <span className="inv-mono">{d.irn}</span></div>}
            {d.ackNo && <div><span className="inv-k">Ack No.</span> : {d.ackNo}{d.ackDate && <>  <span className="inv-k">Ack Date</span> : {fmtDate(d.ackDate)}</>}</div>}
          </div>
        )}

        <section className="inv-grid">
          <PartyBlock label={outward ? 'From' : 'Supplier (Bill from)'} x={from} />
          <div className="inv-box inv-refs">
            <div className="inv-label">{docWord} details</div>
            <dl>{refs.filter(([, v]) => v).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
          </div>
        </section>
        <section className={`inv-grid ${inv.shipTo ? '' : 'single'}`}>
          <PartyBlock label={outward ? 'Buyer (Bill to)' : 'Buyer'} x={to} />
          {inv.shipTo && <PartyBlock label="Consignee (Ship to)" x={inv.shipTo} ship />}
        </section>

        <table className="inv-lines">
          <thead><tr><th>Sl</th><th>Description</th><th>HSN/SAC</th><th className="num">Quantity</th><th className="num">Rate</th><th>per</th><th className="num">Amount (₹)</th></tr></thead>
          <tbody>
            {inv.lines.map((l) => (
              <tr key={l.no}>
                <td>{l.no}</td>
                <td><div className="inv-strong">{l.name}</div>{l.detail && <div className="inv-detail">{l.detail}</div>}</td>
                <td>{l.hsnSac ?? ''}</td>
                <td className="num">{l.qty ? `${qtyText(l.qty)} ${l.uom ?? ''}` : ''}</td>
                <td className="num">{l.rate ? Number(l.rate).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : ''}</td>
                <td>{l.qty ? l.uom ?? '' : ''}</td>
                <td className="num">{inr(l.taxableMinor)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr><td colSpan={6} className="num">Subtotal</td><td className="num">{inr(inv.taxableMinor)}</td></tr>
            {inv.taxes.map((t) => <tr key={`${t.component}${t.ratePct}`}><td colSpan={6} className="num">{t.component} @ {pctText(t.ratePct)}</td><td className="num">{inr(t.amountMinor)}</td></tr>)}
            {inv.roundOffMinor !== '0' && <tr><td colSpan={6} className="num">Round Off</td><td className="num">{inr(inv.roundOffMinor)}</td></tr>}
            <tr className="inv-total"><td colSpan={3}>Total</td><td className="num">{inv.totalQty ?? ''}</td><td colSpan={2} /><td className="num">₹ {inr(inv.totalMinor)}</td></tr>
          </tfoot>
        </table>
        <div className="inv-words"><span className="inv-k">Amount Chargeable (in words)</span><span className="inv-eoe">E. &amp; O.E</span><div className="inv-strong">{inv.totalInWords}</div></div>

        {inv.hsnSummary.length > 0 && inv.taxMinor !== '0' && (
          <>
            <table className="inv-hsn">
              <thead>
                <tr><th rowSpan={2}>HSN/SAC</th><th rowSpan={2} className="num">Taxable Value</th>{components.map((k) => <th key={k} colSpan={2}>{k === 'SGST' ? 'SGST/UTGST' : k}</th>)}<th rowSpan={2} className="num">Total Tax Amount</th></tr>
                <tr>{components.map((k) => [<th key={`${k}r`}>Rate</th>, <th key={`${k}a`} className="num">Amount</th>])}</tr>
              </thead>
              <tbody>{inv.hsnSummary.map((h) => (
                <tr key={h.hsnSac}><td>{h.hsnSac}</td><td className="num">{inr(h.taxableMinor)}</td>
                  {components.map((k) => [<td key={`${k}r`}>{h.parts[k] ? pctText(h.parts[k].ratePct) : ''}</td>, <td key={`${k}a`} className="num">{h.parts[k] ? inr(h.parts[k].amountMinor) : ''}</td>])}
                  <td className="num">{inr(h.taxMinor)}</td></tr>
              ))}</tbody>
              <tfoot><tr><td>Total</td><td className="num">{inr(inv.taxableMinor)}</td>
                {components.map((k) => [<td key={`${k}r`} />, <td key={`${k}a`} className="num">{inr(inv.hsnSummary.reduce((s, h) => s + BigInt(h.parts[k]?.amountMinor ?? '0'), 0n))}</td>])}
                <td className="num">{inr(inv.taxMinor)}</td></tr></tfoot>
            </table>
            {inv.taxInWords && <div className="inv-words"><span className="inv-k">Tax Amount (in words)</span> : <span className="inv-strong">{inv.taxInWords}</span></div>}
          </>
        )}

        <section className="inv-grid inv-foot">
          <div className="inv-box">
            {notes.map((n, i) => <div key={i}><div className="inv-label">Note</div><div className="inv-pre inv-detail">{n}</div></div>)}
            {p.declaration && <div><div className="inv-label">Declaration</div><div className="inv-pre">{p.declaration}</div></div>}
            {!notes.length && !p.declaration && inv.narration && <div><div className="inv-label">Narration</div><div className="inv-pre">{inv.narration}</div></div>}
          </div>
          <div className="inv-box">
            {outward && bank.length > 0 && (
              <div className="inv-bank"><div className="inv-label">Company's Bank Details</div>
                <dl>{bank.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl></div>
            )}
            <div className="inv-sign">
              <div className="inv-strong">for {(p.signatory || inv.seller.name).toUpperCase()}</div>
              <div className="inv-sign-space" />
              <div>Authorised Signatory</div>
            </div>
          </div>
        </section>
        <footer className="inv-footer">
          {p.footer && <div>{p.footer}</div>}
          <div>This is a Computer Generated Invoice</div>
        </footer>
      </article>
    </div>
  );
}
