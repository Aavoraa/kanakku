import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, c } from '../api';
import { useApp } from '../state';
import { Empty, ErrorBox, Modal, Panel, ScreenHead } from '../components/ui';
import { fmtDate, inr, TYPE_LABEL } from '../format';

export const FREQUENCIES = [['MONTHLY', 'Every month'], ['QUARTERLY', 'Every 3 months'], ['HALF_YEARLY', 'Every 6 months'], ['YEARLY', 'Every year'], ['WEEKLY', 'Every week']] as const;
const FREQ_LABEL: Record<string, string> = Object.fromEntries(FREQUENCIES);

interface Row {
  id: string; name: string; frequency: string; nextDate: string; endDate: string | null; active: boolean; voucherType: string;
  amountMinor: string | null; party: string | null; posted: number;
  lastRun: { date: string; status: 'POSTED' | 'FAILED'; error: string | null; voucherId: string | null; voucherNo: string | null } | null;
}

/** "Repeat" on a posted entry: how often, from when, until when. */
export function RepeatDialog({ voucherId, onClose }: { voucherId: string; onClose: () => void }) {
  const app = useApp();
  const [f, setF] = useState({ name: '', frequency: 'MONTHLY', nextDate: '', endDate: '' });
  const [err, setErr] = useState<{ message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await api.post(c('/recurring'), { voucherId, ...f, nextDate: f.nextDate || undefined, endDate: f.endDate || null, name: f.name || undefined });
      app.toast('Repeating entry set up');
      onClose();
      app.go({ screen: 'recurring' });
    } catch (e) { setErr({ message: e instanceof ApiError ? e.message : String(e) }); setBusy(false); }
  };
  return (
    <Modal title="Repeat this entry" onClose={onClose}>
      <form className="form-grid" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label className="span-2">Name <span className="opt">optional</span><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. Shop rent" maxLength={120} /></label>
        <label>How often<select value={f.frequency} onChange={(e) => setF({ ...f, frequency: e.target.value })}>{FREQUENCIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
        <label>Next date <span className="opt">blank: same day next time</span><input type="date" value={f.nextDate} onChange={(e) => setF({ ...f, nextDate: e.target.value })} /></label>
        <label>Stop after <span className="opt">optional</span><input type="date" value={f.endDate} onChange={(e) => setF({ ...f, endDate: e.target.value })} /></label>
        <p className="span-2 muted small">Kannaku AI posts it on each date by itself, with the same amounts and ledgers. Supplier bill numbers are left
          blank. If a posting is stopped (a locked period, a warning), it waits on the Repeating entries page for you.</p>
        <ErrorBox error={err} />
        <div className="form-actions"><button type="button" onClick={onClose}>Cancel</button><button className="primary" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Set up'}</button></div>
      </form>
    </Modal>
  );
}

export function Recurring() {
  const app = useApp();
  const [rows, setRows] = useState<Row[] | null>(null);
  const load = useCallback(() => api.get<Row[]>(c('/recurring')).then(setRows), []);
  useEffect(() => { void load(); }, [load, app.dataVersion]);
  const act = async (fn: () => Promise<unknown>, msg: string) => {
    try { await fn(); app.toast(msg); app.bumpData(); } catch (e) { app.toast(e instanceof ApiError ? e.message : String(e), 'error'); }
  };
  const runNow = (r: Row, confirmWarnings = false) => act(async () => {
    const res = await api.post<{ posted: number; failed: number }>(c(`/recurring/${r.id}/run`), { confirmWarnings });
    if (res.failed) throw new Error('It could not be posted: see the reason on the row');
  }, 'Posted');
  return (
    <div>
      <ScreenHead title="Repeating entries" sub="Posted by themselves on each date: rent, retainer invoices, EMIs" />
      {rows && rows.length === 0 && (
        <Empty>Nothing repeats yet. Open any posted entry (from the Day Book) and choose <strong>Repeat</strong> to post it every month, quarter or year.</Empty>
      )}
      {rows && rows.length > 0 && (
        <Panel wide>
          <table className="list">
            <thead><tr><th>Name</th><th>Type</th><th className="num">Amount ₹</th><th>Repeats</th><th>Next</th><th>Last</th><th /></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.id} className={r.active ? '' : 'switched-off'}>
                <td>{r.name}{r.party && <div className="muted small">{r.party}</div>}</td>
                <td>{TYPE_LABEL[r.voucherType] ?? r.voucherType}</td>
                <td className="num">{r.amountMinor ? inr(r.amountMinor) : ''}</td>
                <td>{FREQ_LABEL[r.frequency] ?? r.frequency}{r.endDate && <div className="muted small">until {fmtDate(r.endDate)}</div>}</td>
                <td className="nowrap">{r.active ? fmtDate(r.nextDate) : <span className="muted">{r.endDate && r.nextDate > r.endDate ? 'Finished' : 'Paused'}</span>}</td>
                <td>{!r.lastRun ? <span className="muted small">{r.posted} posted</span>
                  : r.lastRun.status === 'POSTED' ? <button className="link" onClick={() => app.go({ screen: 'voucher-view', params: { id: r.lastRun!.voucherId } })}>{r.lastRun.voucherNo} · {fmtDate(r.lastRun.date)}</button>
                  : <span className="bad small">Not posted on {fmtDate(r.lastRun.date)}: {r.lastRun.error}</span>}</td>
                <td className="row-actions">
                  {r.active && r.lastRun?.status === 'FAILED' && <><button className="small" onClick={() => void runNow(r)}>Try again</button>
                    {/warn|confirm/i.test(r.lastRun.error ?? '') && <button className="small" onClick={() => void runNow(r, true)}>Post anyway</button>}</>}
                  {r.active && r.nextDate <= app.status.today && r.lastRun?.status !== 'FAILED' && <button className="small" onClick={() => void runNow(r)}>Post now</button>}
                  {(r.active || !(r.endDate && r.nextDate > r.endDate)) && <button className="small" onClick={() => void act(() => api.patch(c(`/recurring/${r.id}`), { active: !r.active }), r.active ? 'Paused' : 'Resumed')}>{r.active ? 'Pause' : 'Resume'}</button>}
                  <button className="small danger" onClick={() => { if (window.confirm(`Stop repeating "${r.name}"? Entries already posted stay in the books.`)) void act(() => api.delete(c(`/recurring/${r.id}`)), 'Removed'); }}>Remove</button>
                </td>
              </tr>
            ))}</tbody>
          </table>
        </Panel>
      )}
    </div>
  );
}
