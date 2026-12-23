import { useEffect, useState } from 'react';
import { api, c, ApiError, type VoucherInput } from '../api';
import { useApp } from '../state';
import { useKeys } from '../keys';
import { ErrorBox, Kbd, Panel, ScreenHead } from '../components/ui';
import { fmtDate, inr, pct, TYPE_LABEL } from '../format';
import { deleteEntry } from '../components/EntryActions';
import { RepeatDialog } from './Recurring';
import { CostCentreTag } from './CostCentres';

interface Detail {
  costCentreId?: string | null;
  id: string; voucherNo: string; date: string; voucherType: string; typeName: string; totalMinor: string; source: string;
  narration: string | null; partyRefNo: string | null; partyRefDate: string | null; originalRef: string | null; placeOfSupply: string | null;
  reverseCharge: boolean; paymentMode: string | null; partyName: string | null; partyGstin: string | null;
  reversesVoucherId: string | null; reversesNo: string | null; reversedById: string | null; reversedByNo: string | null;
  chainSeq: string; rowHash: string; postedAt: string; input: VoucherInput | null;
  entries: { lineNo: number; ledgerId: string; ledgerName: string; amountMinor: string; billRef: string | null; billType: string | null; dueDate: string | null }[];
  taxes: { itemLineNo: number; hsnSac: string | null; component: string; ratePpm: number; taxableMinor: string; taxMinor: string; direction: string; reverseCharge: boolean; itcEligible: boolean }[];
  inventory: { lineNo: number; itemName: string; uom: string; qty: string; unitCost: string | null; godown: string }[];
}

const INVOICE_LABELS: Record<string, string> = {
  buyerOrderNo: "Buyer's order no.", buyerOrderDate: 'Order date', deliveryNote: 'Delivery note', deliveryNoteDate: 'Delivery note date',
  dispatchDocNo: 'Dispatch doc no.', dispatchedThrough: 'Dispatched through', destination: 'Destination', paymentTerms: 'Terms of payment',
  deliveryTerms: 'Terms of delivery', irn: 'e-Invoice IRN', ackNo: 'Ack no.', ackDate: 'Ack date', note: 'Invoice note',
};

export function VoucherView({ params }: { params: { id: string } }) {
  const app = useApp();
  const [v, setV] = useState<Detail | null>(null);
  const [error, setError] = useState<{ message: string } | null>(null);
  const [repeat, setRepeat] = useState(false);
  useEffect(() => { void api.get<Detail>(c(`/vouchers/${params.id}`)).then(setV).catch((e) => setError({ message: String(e.message) })); }, [params.id, app.dataVersion]);

  // Editing, deleting and reversing posted entries is for owners and accountants (the server enforces it too).
  const mayChange = app.company.role === 'OWNER' || app.company.role === 'ACCOUNTANT';
  const canChange = mayChange && v && !v.reversesVoucherId && !v.reversedById && v.voucherType !== 'OPENING';
  // A sale or purchase in a closed (locked) period is corrected with a credit / debit note dated today, not reversed.
  const closedInvoice = Boolean(v && app.company.lockDate && v.date <= app.company.lockDate
    && ['SALES', 'PURCHASE', 'CREDIT_NOTE', 'DEBIT_NOTE'].includes(v.voucherType));
  const noteName = v?.voucherType === 'SALES' ? 'credit note' : v?.voucherType === 'PURCHASE' ? 'debit note' : v?.voucherType === 'CREDIT_NOTE' ? 'sales invoice' : 'purchase';
  const offerNote = async () => {
    if (!v) return;
    if (!window.confirm(`${v.typeName} No. ${v.voucherNo} is in a closed period (books locked up to ${app.company.lockDate}), so it cannot be reversed or altered. `
      + `Prepare a ${noteName} dated today against it instead? You can check and change it before posting.`)) return;
    try { app.go({ screen: 'voucher', params: { input: await api.get<VoucherInput>(c(`/vouchers/${v.id}/correction-note`)) } }); }
    catch (e) { setError({ message: e instanceof ApiError ? e.message : String(e) }); }
  };
  const reverse = async () => {
    if (!v || !canChange) return;
    if (closedInvoice) { await offerNote(); return; }
    if (!window.confirm(`Reverse ${v.typeName} No. ${v.voucherNo}? A mirror-image voucher is posted; the original stays in the books.`)) return;
    try {
      const r = await api.post<{ voucherNo: string }>(c(`/vouchers/${v.id}/reverse`), {});
      app.toast(`Reversed. Reversal No. ${r.voucherNo}`);
      app.bumpData();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'USE_NOTE') { await offerNote(); return; }
      setError({ message: e instanceof ApiError ? e.message : String(e) });
    }
  };
  /** Delete: gone from the books and lists (an exact reversal on the same date), kept under Deleted entries. */
  const remove = async () => {
    if (!v || !canChange) return;
    if (closedInvoice) { await offerNote(); return; }
    if (await deleteEntry(app, { id: v.id, voucherNo: v.voucherNo, typeName: v.typeName })) app.back();
  };
  const alter = () => {
    if (!v?.input || !canChange) return;
    if (closedInvoice) { void offerNote(); return; }
    app.go({ screen: 'voucher', params: { input: v.input, alterOf: v.id, alterNo: v.voucherNo } });
  };
  useKeys({ 'Alt+X': () => { void reverse(); }, 'Alt+A': () => alter(), 'Alt+D': () => { void remove(); },
    'Alt+P': () => { if (v && ['SALES', 'PURCHASE', 'CREDIT_NOTE', 'DEBIT_NOTE'].includes(v.voucherType)) app.go({ screen: 'invoice-print', params: { id: v.id } }); } });

  if (!v) return <div><ErrorBox error={error} /></div>;
  return (
    <div className="voucher-view">
      <ScreenHead title={`${v.typeName} No. ${v.voucherNo}`} sub={`${fmtDate(v.date)} · posted via ${v.source.toLowerCase()} · ₹${inr(v.totalMinor)}`}>
        {['SALES', 'PURCHASE', 'CREDIT_NOTE', 'DEBIT_NOTE'].includes(v.voucherType) && (
          <button className="primary" onClick={() => app.go({ screen: 'invoice-print', params: { id: v.id } })}>{v.voucherType === 'PURCHASE' ? 'Print' : 'Print invoice'} <Kbd>Alt+P</Kbd></button>
        )}
        {canChange && v.input && <button onClick={alter}>Edit <Kbd>Alt+A</Kbd></button>}
        {canChange && <button className="danger" onClick={() => void remove()}>Delete <Kbd>Alt+D</Kbd></button>}
        {canChange && <button onClick={() => void reverse()} title="Post a visible mirror-image entry; both stay in the Day Book">Reverse <Kbd>Alt+X</Kbd></button>}
        {canChange && v.input && v.voucherType !== 'OPENING' && <button onClick={() => setRepeat(true)} title="Post this again every month, quarter or year">Repeat</button>}
      </ScreenHead>
      {repeat && <RepeatDialog voucherId={v.id} onClose={() => setRepeat(false)} />}
      <CostCentreTag voucherId={v.id} value={v.costCentreId ?? null} />
      {v.reversedById && <div className="warn">This voucher was reversed by No. {v.reversedByNo}. <button className="link" onClick={() => app.replace({ screen: 'voucher-view', params: { id: v.reversedById! } })}>Open reversal</button></div>}
      {v.reversesVoucherId && <div className="warn">This is the reversal of No. {v.reversesNo}. <button className="link" onClick={() => app.replace({ screen: 'voucher-view', params: { id: v.reversesVoucherId! } })}>Open original</button></div>}
      <ErrorBox error={error} />

      <dl className="facts">
        {v.partyName && <><dt>Party</dt><dd>{v.partyName}{v.partyGstin && <small> · {v.partyGstin}</small>}</dd></>}
        {v.paymentMode && <><dt>Mode</dt><dd>{v.paymentMode.toLowerCase()}</dd></>}
        {v.partyRefNo && <><dt>Supplier invoice</dt><dd>{v.partyRefNo} {v.partyRefDate && `· ${fmtDate(v.partyRefDate)}`}</dd></>}
        {v.originalRef && <><dt>Against</dt><dd>{v.originalRef}</dd></>}
        {v.placeOfSupply && <><dt>Place of supply</dt><dd>{v.placeOfSupply} {app.status.states[v.placeOfSupply]}</dd></>}
        {v.reverseCharge && <><dt>Reverse charge</dt><dd>Yes</dd></>}
        {v.narration && <><dt>Narration</dt><dd>{v.narration}</dd></>}
        {/* Order, delivery, dispatch and e-invoice references entered with the voucher. */}
        {Object.entries(INVOICE_LABELS).map(([k, label]) => {
          const val = (v.input?.invoice as Record<string, unknown> | undefined)?.[k];
          return typeof val === 'string' && val ? <span key={k} style={{ display: 'contents' }}><dt>{label}</dt><dd className={k === 'irn' ? 'mono' : undefined}>{/^\d{4}-\d{2}-\d{2}$/.test(val) ? fmtDate(val) : val}</dd></span> : null;
        })}
        {v.input?.invoice?.shipTo?.name && <><dt>Ship to</dt><dd>{[v.input.invoice.shipTo.name, v.input.invoice.shipTo.address].filter(Boolean).join(', ')}</dd></>}
      </dl>

      <Panel title="Ledger entries">
      <table className="list">
        <thead><tr><th>Ledger</th><th>Bill</th><th className="num">Debit ₹</th><th className="num">Credit ₹</th></tr></thead>
        <tbody>
          {v.entries.map((e) => {
            const a = BigInt(e.amountMinor);
            return (
              <tr key={e.lineNo} tabIndex={0} onClick={() => app.go({ screen: 'ledger', params: { ledgerId: e.ledgerId } })}>
                <td>{e.ledgerName}</td>
                <td>{e.billRef ? `${e.billType?.replace('_', ' ').toLowerCase()} ${e.billRef}${e.dueDate ? ` · due ${fmtDate(e.dueDate)}` : ''}` : ''}</td>
                <td className="num">{a > 0n ? inr(a) : ''}</td><td className="num">{a < 0n ? inr(-a) : ''}</td>
              </tr>
            );
          })}
        </tbody>
        <tfoot><tr><td colSpan={2}>Total</td><td className="num">{inr(v.totalMinor)}</td><td className="num">{inr(v.totalMinor)}</td></tr></tfoot>
      </table>
      </Panel>

      {(v.inventory.length > 0 || v.taxes.length > 0) && <div className="tile-grid">
      {v.inventory.length > 0 && <Panel title="Stock movement">
        <table className="list">
          <thead><tr><th>Item</th><th>Godown</th><th className="num">Qty</th><th className="num">Unit cost ₹</th></tr></thead>
          <tbody>{v.inventory.map((m) => <tr key={m.lineNo}><td>{m.itemName}</td><td>{m.godown}</td><td className="num">{Number(m.qty)} {m.uom}</td><td className="num">{m.unitCost ? Number(m.unitCost).toFixed(2) : 'at running cost'}</td></tr>)}</tbody>
        </table>
      </Panel>}

      {v.taxes.length > 0 && <Panel title="GST">
        <table className="list">
          <thead><tr><th>Line</th><th>HSN/SAC</th><th>Tax</th><th className="num">Taxable ₹</th><th className="num">Tax ₹</th></tr></thead>
          <tbody>{v.taxes.map((t, i) => <tr key={i}><td>{t.itemLineNo}</td><td>{t.hsnSac ?? '—'}</td><td>{t.component === 'NONE' ? 'No GST' : `${t.component} ${pct(t.ratePpm)}`}{t.reverseCharge ? ' (RCM)' : ''}{!t.itcEligible ? ' · no ITC' : ''}</td><td className="num">{inr(t.taxableMinor)}</td><td className="num">{inr(t.taxMinor)}</td></tr>)}</tbody>
        </table>
      </Panel>}
      </div>}

      <p className="audit muted small">Audit: chain position {v.chainSeq} · hash <code>{v.rowHash.slice(0, 16)}…</code> · posted {new Date(v.postedAt).toLocaleString('en-IN')} · {TYPE_LABEL[v.voucherType]} vouchers can't be edited in place; Alter posts a reversal plus a corrected voucher in one transaction.</p>
    </div>
  );
}
