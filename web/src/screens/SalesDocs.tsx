import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, c, type VoucherInput } from '../api';
import { useApp } from '../state';
import { Empty, Panel, ScreenHead } from '../components/ui';
import { fmtDate, inr } from '../format';

type Kind = 'QUOTATION' | 'SALES_ORDER';
interface Row {
  id: string; kind: Kind; docNo: string; date: string; validUntil: string | null; status: 'OPEN' | 'ACCEPTED' | 'CONVERTED' | 'CANCELLED';
  totalMinor: string; party: string | null; invoiceNo: string | null; voucherId: string | null; fromDocNo: string | null; orderNo: string | null;
}
const STATUS: Record<Row['status'], [string, string]> = {
  OPEN: ['Open', 'st-ready'], ACCEPTED: ['Accepted', 'st-needs_review'], CONVERTED: ['Invoiced', 'st-posted'], CANCELLED: ['Cancelled', 'st-skipped'],
};

/** Quotations and sales orders: offers and orders that become a sales invoice in one step. */
export function SalesDocs({ params }: { params?: { kind?: Kind } }) {
  const app = useApp();
  const kind: Kind = params?.kind ?? 'QUOTATION';
  const [rows, setRows] = useState<Row[] | null>(null);
  const load = useCallback(() => api.get<Row[]>(c(`/sales-docs?kind=${kind}`)).then(setRows), [kind]);
  useEffect(() => { setRows(null); void load(); }, [load, app.dataVersion]);
  const label = kind === 'QUOTATION' ? 'quotation' : 'sales order';
  const act = async (fn: () => Promise<unknown>, msg: string) => {
    try { await fn(); app.toast(msg); app.bumpData(); } catch (e) { app.toast(e instanceof ApiError ? e.message : String(e), 'error'); }
  };
  const open = async (r: Row, then: 'edit' | 'convert') => {
    const d = await api.get<{ input: VoucherInput; validUntil: string | null }>(c(`/sales-docs/${r.id}`));
    if (then === 'edit') app.go({ screen: 'voucher', params: { input: d.input, salesDoc: { kind: r.kind, id: r.id, no: r.docNo, validUntil: d.validUntil } } });
    // The invoice is dated today; everything else as quoted, to check before posting.
    else app.go({ screen: 'voucher', params: { input: { ...d.input, voucherType: 'SALES', date: app.status.today }, convertFrom: { id: r.id, no: r.docNo } } });
  };
  return (
    <div>
      <ScreenHead title="Quotations & orders" sub="Not in the books until they become a sales invoice">
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected={kind === 'QUOTATION'} className={kind === 'QUOTATION' ? 'on' : ''} onClick={() => app.replace({ screen: 'sales-docs', params: { kind: 'QUOTATION' } })}>Quotations</button>
          <button role="tab" aria-selected={kind === 'SALES_ORDER'} className={kind === 'SALES_ORDER' ? 'on' : ''} onClick={() => app.replace({ screen: 'sales-docs', params: { kind: 'SALES_ORDER' } })}>Sales orders</button>
        </div>
        <button className="primary" onClick={() => app.go({ screen: 'voucher', params: { type: 'SALES', salesDoc: { kind } } })}>New {label}</button>
      </ScreenHead>
      {rows && rows.length === 0 && <Empty>No {label}s yet. <strong>New {label}</strong> uses the same item and tax entry as a sales invoice.</Empty>}
      {rows && rows.length > 0 && (
        <Panel wide>
          <table className="list">
            <thead><tr><th>No.</th><th>Date</th><th>Customer</th><th className="num">Amount ₹</th><th>Status</th><th /></tr></thead>
            <tbody>{rows.map((r) => {
              const closed = r.status === 'CONVERTED' || r.status === 'CANCELLED';
              const expired = !closed && r.validUntil && r.validUntil < app.status.today;
              return (
                <tr key={r.id} className={r.status === 'CANCELLED' ? 'switched-off' : ''}>
                  <td className="nowrap"><button className="link" onClick={() => app.go({ screen: 'invoice-print', params: { salesDocId: r.id } })}>{r.docNo}</button>
                    {r.fromDocNo && <div className="muted small">from {r.fromDocNo}</div>}</td>
                  <td className="nowrap">{fmtDate(r.date)}{r.validUntil && <div className={expired ? 'bad small' : 'muted small'}>{expired ? 'expired' : 'valid until'} {fmtDate(r.validUntil)}</div>}</td>
                  <td>{r.party ?? <span className="muted">Cash customer</span>}</td>
                  <td className="num">{inr(r.totalMinor)}</td>
                  <td><span className={`status ${STATUS[r.status][1]}`}>{STATUS[r.status][0]}</span>
                    {r.invoiceNo && <div className="small"><button className="link" onClick={() => app.go({ screen: 'voucher-view', params: { id: r.voucherId } })}>Invoice {r.invoiceNo}</button></div>}
                    {r.orderNo && !r.invoiceNo && <div className="muted small">Order {r.orderNo}</div>}</td>
                  <td className="row-actions">
                    {!closed && <button className="small primary" onClick={() => void open(r, 'convert')}>Make invoice</button>}
                    {!closed && kind === 'QUOTATION' && !r.orderNo && <button className="small" onClick={() => void act(() => api.post(c(`/sales-docs/${r.id}/to-order`), { date: app.status.today }), 'Sales order made')}>Make order</button>}
                    {!closed && <button className="small" onClick={() => void open(r, 'edit')}>Edit</button>}
                    {!closed && <button className="small danger" onClick={() => { if (window.confirm(`Cancel ${r.docNo}?`)) void act(() => api.post(c(`/sales-docs/${r.id}/status`), { status: 'CANCELLED' }), 'Cancelled'); }}>Cancel</button>}
                    {r.status === 'CANCELLED' && <button className="small" onClick={() => void act(() => api.post(c(`/sales-docs/${r.id}/status`), { status: 'OPEN' }), 'Reopened')}>Reopen</button>}
                  </td>
                </tr>
              );
            })}</tbody>
          </table>
        </Panel>
      )}
    </div>
  );
}
