import { useEffect, useState } from 'react';
import { api, c, ApiError, type CompanyProfile, type InvoiceDetails, type PartyContact, type ShipTo } from '../api';
import { useApp } from '../state';
import { ErrorBox, Panel } from './ui';

/**
 * Fields that print on invoices but do not change the books: a party's legal name, address and usual ship-to;
 * a voucher's order, delivery, dispatch and e-invoice references; and the business's own address, bank and terms.
 */

type States = Record<string, string>;
const StateSelect = ({ value, onChange, states }: { value?: string; onChange: (v: string) => void; states: States }) => (
  <select value={value ?? ''} onChange={(e) => onChange(e.target.value)}>
    <option value="">—</option>
    {Object.entries(states).map(([k, v]) => <option key={k} value={k}>{k} {v}</option>)}
  </select>
);

/** A ship-to (consignee) block, used for a party's usual address and a single invoice's override. */
export function ShipToFields({ value, onChange }: { value?: ShipTo; onChange: (v: ShipTo) => void }) {
  const { status } = useApp();
  const v = value ?? {};
  const set = (k: keyof ShipTo) => (e: { target: { value: string } }) => onChange({ ...v, [k]: k === 'gstin' ? e.target.value.toUpperCase() : e.target.value });
  return (
    <>
      <label>Ship to (consignee) name<input value={v.name ?? ''} onChange={set('name')} /></label>
      <label>Ship-to GSTIN<input value={v.gstin ?? ''} onChange={set('gstin')} maxLength={15} placeholder="Optional" /></label>
      <label className="span-2">Ship-to address<textarea rows={2} value={v.address ?? ''} onChange={set('address')} /></label>
      <label>Ship-to pincode<input value={v.pincode ?? ''} onChange={set('pincode')} inputMode="numeric" maxLength={12} /></label>
      <label>Ship-to state<StateSelect value={v.stateCode} onChange={(s) => onChange({ ...v, stateCode: s })} states={status.states} /></label>
    </>
  );
}

/** Legal name, address, pincode, email and an optional usual ship-to, inside a party form (a .form-grid). */
export function ContactFields({ value, onChange }: { value: PartyContact; onChange: (v: PartyContact) => void }) {
  const set = (k: keyof PartyContact) => (e: { target: { value: string } }) => onChange({ ...value, [k]: e.target.value });
  const [ship, setShip] = useState(Boolean(value.shipTo && Object.values(value.shipTo).some(Boolean)));
  return (
    <>
      <label>Legal name (if different)<input value={value.legalName ?? ''} onChange={set('legalName')} placeholder="e.g. Marudham Knits Private Limited" /></label>
      <label>Email<input type="email" value={value.email ?? ''} onChange={set('email')} /></label>
      <label className="span-2">Address (printed on invoices)<textarea rows={2} value={value.address ?? ''} onChange={set('address')} placeholder="Door no., street, area" /></label>
      <label>Pincode<input value={value.pincode ?? ''} onChange={set('pincode')} inputMode="numeric" maxLength={12} /></label>
      <label className="check"><input type="checkbox" checked={Boolean(value.noReminders)} onChange={(e) => onChange({ ...value, noReminders: e.target.checked || undefined })} /> No payment reminders</label>
      <label className="check"><input type="checkbox" checked={ship} onChange={(e) => { setShip(e.target.checked); if (!e.target.checked) onChange({ ...value, shipTo: undefined }); }} /> Goods usually ship to a different address</label>
      {ship && <ShipToFields value={value.shipTo} onChange={(s) => onChange({ ...value, shipTo: s })} />}
    </>
  );
}

/** The references a GST invoice can carry, folded away until needed (inside the voucher form). */
export function InvoiceDetailsFields({ value, onChange, sales }: { value: InvoiceDetails; onChange: (v: InvoiceDetails) => void; sales: boolean }) {
  const set = (k: keyof InvoiceDetails) => (e: { target: { value: string } }) => onChange({ ...value, [k]: e.target.value });
  const filled = Object.entries(value).filter(([, v]) => v && (typeof v !== 'object' || Object.values(v).some(Boolean))).length;
  return (
    <details className="invoice-details" open={filled > 0}>
      <summary>Invoice details {filled > 0 ? <span className="tag">{filled} filled</span> : <span className="muted small">order, delivery, dispatch, e-invoice, ship-to, note</span>}</summary>
      <div className="form-grid">
        <label>Buyer's order no.<input value={value.buyerOrderNo ?? ''} onChange={set('buyerOrderNo')} maxLength={60} /></label>
        <label>Order date<input type="date" value={value.buyerOrderDate ?? ''} onChange={set('buyerOrderDate')} /></label>
        <label>Delivery note no.<input value={value.deliveryNote ?? ''} onChange={set('deliveryNote')} maxLength={60} placeholder="e.g. 614, 721" /></label>
        <label>Delivery note date(s)<input value={value.deliveryNoteDate ?? ''} onChange={set('deliveryNoteDate')} maxLength={60} placeholder="e.g. 2-Jun-25, 23-Jul-25" /></label>
        <label>Dispatch doc no.<input value={value.dispatchDocNo ?? ''} onChange={set('dispatchDocNo')} maxLength={60} /></label>
        <label>Dispatched through<input value={value.dispatchedThrough ?? ''} onChange={set('dispatchedThrough')} maxLength={80} placeholder="Courier, transporter, vehicle no." /></label>
        <label>Destination<input value={value.destination ?? ''} onChange={set('destination')} maxLength={80} /></label>
        <label>Mode / terms of payment<input value={value.paymentTerms ?? ''} onChange={set('paymentTerms')} maxLength={120} placeholder="e.g. 15 days, advance" /></label>
        <label className="span-2">Terms of delivery<input value={value.deliveryTerms ?? ''} onChange={set('deliveryTerms')} maxLength={200} placeholder="e.g. 03.11.2025 to 02.12.2025, 1 month" /></label>
        <label className="span-2">e-Invoice IRN<input value={value.irn ?? ''} onChange={set('irn')} maxLength={70} placeholder={sales ? 'From the e-invoice portal, once generated' : "As printed on the supplier's invoice"} /></label>
        <label>Ack no.<input value={value.ackNo ?? ''} onChange={set('ackNo')} maxLength={30} /></label>
        <label>Ack date<input type="date" value={value.ackDate ?? ''} onChange={set('ackDate')} /></label>
        <p className="muted small span-2">Ship to, only when this invoice goes somewhere other than the party's usual address:</p>
        <ShipToFields value={value.shipTo} onChange={(s) => onChange({ ...value, shipTo: s })} />
        <label className="span-2">Note printed on this invoice<textarea rows={2} value={value.note ?? ''} onChange={set('note')} maxLength={600} /></label>
      </div>
    </details>
  );
}

/** Drops empty strings and empty ship-to blocks, so a voucher or party only stores what was filled in. */
export function compactDetails<T extends object>(v: T): T | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (x && typeof x === 'object') { const inner = compactDetails(x); if (inner) out[k] = inner; }
    else if (typeof x === 'string' ? x.trim() : x) out[k] = typeof x === 'string' ? x.trim() : x;
  }
  return Object.keys(out).length ? (out as T) : undefined;
}

/** Settings → Invoice details: the business's address, contact, bank account, logo and printed terms. */
export function InvoiceProfilePanel() {
  const app = useApp();
  const [f, setF] = useState<CompanyProfile | null>(null);
  const [err, setErr] = useState<{ message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void api.get<CompanyProfile>(c('/profile')).then((p) => { if (live) setF(p ?? {}); }).catch((e) => { if (live) { setF({}); setErr({ message: String(e.message ?? e) }); } });
    return () => { live = false; };
  }, [app.company.id]);
  if (!f) return <Panel title="Invoice details"><p className="muted">Loading…</p></Panel>;
  const set = (k: keyof CompanyProfile) => (e: { target: { value: string } }) => setF({ ...f, [k]: k === 'bankIfsc' ? e.target.value.toUpperCase() : e.target.value });
  const pickLogo = (file?: File) => {
    if (!file) return;
    if (file.size > 300_000) { setErr({ message: 'The logo must be under 300 KB. Save a smaller PNG or JPEG.' }); return; }
    const r = new FileReader();
    r.onload = () => setF({ ...f, logo: String(r.result) });
    r.readAsDataURL(file);
  };
  const save = async () => {
    setBusy(true);
    try { await api.patch(c(''), { profile: compactDetails(f) ?? {} }); setErr(null); app.toast('Invoice details saved'); }
    catch (e) { setErr({ message: e instanceof ApiError ? e.message : String(e) }); } finally { setBusy(false); }
  };
  return (
    <Panel title="Invoice details" className="wide">
      <p className="muted small">Printed on every invoice: your address and contact, bank account for payment, logo and terms.</p>
      <form className="form-grid" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label className="span-2">Address<textarea rows={2} value={f.address ?? ''} onChange={set('address')} placeholder="e.g. 3/29, Jaya Nagar, Vadavalli" /></label>
        <label>City<input value={f.city ?? ''} onChange={set('city')} /></label>
        <label>Pincode<input value={f.pincode ?? ''} onChange={set('pincode')} inputMode="numeric" maxLength={12} /></label>
        <label>Phone<input value={f.phone ?? ''} onChange={set('phone')} /></label>
        <label>Email<input type="email" value={f.email ?? ''} onChange={set('email')} /></label>
        <label>Website<input value={f.website ?? ''} onChange={set('website')} placeholder="www.example.com" /></label>
        <label>Logo (PNG/JPEG, under 300 KB)
          <span className="logo-pick">
            {f.logo && <img src={f.logo} alt="Logo" />}
            <input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" onChange={(e) => pickLogo(e.target.files?.[0])} />
            {f.logo && <button type="button" className="link" onClick={() => setF({ ...f, logo: undefined })}>Remove</button>}
          </span>
        </label>
        <label>Account name<input value={f.bankAccountName ?? ''} onChange={set('bankAccountName')} /></label>
        <label>Bank<input value={f.bankName ?? ''} onChange={set('bankName')} /></label>
        <label>Branch<input value={f.bankBranch ?? ''} onChange={set('bankBranch')} /></label>
        <label>Account no.<input value={f.bankAccountNo ?? ''} onChange={set('bankAccountNo')} /></label>
        <label>IFSC<input value={f.bankIfsc ?? ''} onChange={set('bankIfsc')} maxLength={11} placeholder="e.g. HDFC0001234" /></label>
        <label>Signed for (above Authorised Signatory)<input value={f.signatory ?? ''} onChange={set('signatory')} placeholder={app.company.name} /></label>
        <label className="span-2">Note on every invoice<textarea rows={2} value={f.invoiceNote ?? ''} onChange={set('invoiceNote')} placeholder="e.g. Retainer due between the 1st and 5th of the month, as per the work order" /></label>
        <label className="span-2">Declaration / terms<textarea rows={3} value={f.declaration ?? ''} onChange={set('declaration')} placeholder="e.g. 1) One month rent should be paid in advance…" /></label>
        <label className="span-2">Footer line<input value={f.footer ?? ''} onChange={set('footer')} placeholder="e.g. Thank you for the opportunity to partner with your business." /></label>
        <ErrorBox error={err} />
        <div className="form-actions"><button className="primary" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save invoice details'}</button></div>
      </form>
    </Panel>
  );
}
