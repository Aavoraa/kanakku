import { useEffect, useState } from 'react';
import { api, c, ApiError } from '../api';
import { useApp } from '../state';
import { Empty, ErrorBox, ScreenHead, Stat } from '../components/ui';
import { fmtDate, inr } from '../format';

interface Removal {
  voucherId: string; voucherNo: string; date: string; typeName: string; totalMinor: string; party: string | null;
  kind: 'DELETED' | 'EDITED'; reason: string | null; removedAt: string; removedBy: string | null;
  reversalNo: string; replacedById: string | null; replacedByNo: string | null;
}

/** Deleted and edited entries: the audit trail of what left the books, who removed it, when and why. */
export function Removed() {
  const app = useApp();
  const [rows, setRows] = useState<Removal[] | null>(null);
  const [error, setError] = useState<{ message: string } | null>(null);
  useEffect(() => {
    let live = true;
    api.get<Removal[]>(c('/vouchers/removed'))
      .then((r) => { if (live) setRows(r); })
      .catch((e) => { if (live) setError({ message: e instanceof ApiError ? e.message : String(e) }); });
    return () => { live = false; };
  }, [app.dataVersion]);
  const deleted = rows?.filter((r) => r.kind === 'DELETED').length ?? 0;
  return (
    <div>
      <ScreenHead title="Deleted entries" sub="Entries deleted or replaced by an edit. They no longer count anywhere in the books; this list keeps the record." />
      <ErrorBox error={error} />
      {rows && rows.length > 0 && (
        <section className="tiles" aria-label="Summary">
          <Stat label="Deleted" value={deleted} />
          <Stat label="Edited" value={rows.length - deleted} note="old versions replaced" />
        </section>
      )}
      {!rows ? <p className="muted">Loading…</p> : rows.length === 0 ? <Empty>Nothing has been deleted or edited.</Empty> : (
        <table className="list selectable">
          <thead><tr><th>Entry</th><th>Dated</th><th>Party</th><th className="num">Amount ₹</th><th>What happened</th><th>By</th><th>When</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.voucherId} tabIndex={0} onClick={() => app.go({ screen: 'voucher-view', params: { id: r.voucherId } })}
              onKeyDown={(e) => { if (e.key === 'Enter') app.go({ screen: 'voucher-view', params: { id: r.voucherId } }); }}>
              <td>{r.typeName} {r.voucherNo}</td>
              <td>{fmtDate(r.date)}</td>
              <td>{r.party ?? '—'}</td>
              <td className="num">{inr(r.totalMinor)}</td>
              <td>
                {r.kind === 'DELETED'
                  ? <><span className="status cmp-st-overdue">Deleted</span>{r.reason && <div className="muted small">{r.reason}</div>}</>
                  : <><span className="status">Edited</span>{r.replacedById && <div className="small">New version{' '}
                    <button className="link" onClick={(e) => { e.stopPropagation(); app.go({ screen: 'voucher-view', params: { id: r.replacedById! } }); }}>{r.replacedByNo}</button></div>}</>}
                <div className="muted small">Cancelled by {r.reversalNo}</div>
              </td>
              <td>{r.removedBy ?? '—'}</td>
              <td className="nowrap">{new Date(r.removedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </div>
  );
}
