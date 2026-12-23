import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, c } from '../api';
import { useApp } from '../state';
import { Empty, ErrorBox, Panel, ScreenHead, Stat } from '../components/ui';
import { fmtDate, fyStart, inr } from '../format';
import { DateField, useReport } from './Reports';

interface Centre { id: string | null; name: string; active: boolean; incomeMinor: string; expenseMinor: string; profitMinor: string; lines: { ledgerId: string; ledger: string; nature: string; amountMinor: string }[] }
interface Report { centres: Centre[]; unassigned: Centre }
const signed = (m: string | bigint) => { const v = BigInt(m); return `${v < 0n ? '−' : ''}${inr(v < 0n ? -v : v)}`; };

/** On a posted entry: which cost centre it belongs to (changeable; the books are not touched). */
export function CostCentreTag({ voucherId, value }: { voucherId: string; value: string | null }) {
  const app = useApp();
  const [centres, setCentres] = useState<{ id: string; name: string; active: boolean }[] | null>(null);
  const [cur, setCur] = useState(value ?? '');
  useEffect(() => { void api.get<{ id: string; name: string; active: boolean }[]>(c('/cost-centres')).then(setCentres).catch(() => setCentres([])); }, []);
  useEffect(() => setCur(value ?? ''), [value]);
  if (!centres || centres.length === 0) return null;
  const change = async (id: string) => {
    const before = cur; setCur(id);
    try { await api.put(c(`/vouchers/${voucherId}/cost-centre`), { costCentreId: id || null }); app.toast(id ? `Moved to ${centres.find((x) => x.id === id)?.name}` : 'Cost centre removed'); }
    catch (e) { setCur(before); app.toast(e instanceof ApiError ? e.message : String(e), 'error'); }
  };
  return (
    <div className="cc-tag no-print">
      <label>Cost centre
        <select value={cur} onChange={(e) => void change(e.target.value)}>
          <option value="">None</option>
          {centres.filter((x) => x.active || x.id === cur).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
        </select>
      </label>
    </div>
  );
}

/** Cost centres: profit and loss per project, branch or site, and the list of centres. */
export function CostCentres() {
  const app = useApp();
  const [to, setTo] = useState(app.status.today);
  const [from, setFrom] = useState(fyStart(app.status.today, app.company.fyStartMonth));
  const [open, setOpen] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [err, setErr] = useState<{ message: string } | null>(null);
  const { data } = useReport<Report>(`/reports/cost-centres?from=${from}&to=${to}`, []);
  const act = useCallback(async (fn: () => Promise<unknown>, msg: string) => {
    setErr(null);
    try { await fn(); app.toast(msg); app.bumpData(); } catch (e) { setErr({ message: e instanceof ApiError ? e.message : String(e) }); }
  }, [app]);
  const all = data ? [...data.centres, data.unassigned] : [];
  return (
    <div>
      <ScreenHead exportable title="Cost centres" sub={`Profit by project, branch or site · ${fmtDate(from)} to ${fmtDate(to)}`}>
        <DateField label="From" value={from} onChange={setFrom} hotkey /><DateField label="To" value={to} onChange={setTo} />
      </ScreenHead>
      <Panel title="Add a cost centre">
        <form className="inline-form" onSubmit={(e) => { e.preventDefault(); void act(() => api.post(c('/cost-centres'), { name }), `Added ${name}`).then(() => setName('')); }}>
          <label className="grow">Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Site: Hinjewadi tower, Branch: Pune, Project: Mall fit-out" maxLength={80} /></label>
          <button className="primary" type="submit" disabled={!name.trim()}>Add</button>
        </form>
        <ErrorBox error={err} />
        <p className="muted small">Choose the cost centre on an entry when you post it, or later on the entry itself. Its income and expense lines then count here.</p>
      </Panel>
      {data && data.centres.length === 0 && <Empty>No cost centres yet.</Empty>}
      {data && data.centres.length > 0 && <>
        <section className="tiles" aria-label="Totals">
          {data.centres.filter((x) => x.active).slice(0, 4).map((x) => <Stat key={x.id} label={x.name} value={`₹${signed(x.profitMinor)}`} note="profit" bad={BigInt(x.profitMinor) < 0n} />)}
        </section>
        <Panel wide>
          <table className="list">
            <thead><tr><th>Cost centre</th><th className="num">Income ₹</th><th className="num">Expenses ₹</th><th className="num">Profit ₹</th><th /></tr></thead>
            <tbody>{all.map((x) => (
              <FragmentRows key={x.id ?? 'none'}>
                <tr className={x.active ? 'clickable' : 'clickable switched-off'} onClick={() => setOpen(open === (x.id ?? 'none') ? null : (x.id ?? 'none'))}>
                  <td>{open === (x.id ?? 'none') ? '▾' : '▸'} {x.name}{!x.active && <span className="tag">closed</span>}</td>
                  <td className="num">{inr(x.incomeMinor, { blankZero: true })}</td><td className="num">{inr(x.expenseMinor, { blankZero: true })}</td>
                  <td className={`num ${BigInt(x.profitMinor) < 0n ? 'bad' : ''}`}>{signed(x.profitMinor)}</td>
                  <td className="row-actions" onClick={(e) => e.stopPropagation()}>{x.id && <button className="small" onClick={() => void act(() => api.patch(c(`/cost-centres/${x.id}`), { active: !x.active }), x.active ? 'Closed' : 'Reopened')}>{x.active ? 'Close' : 'Reopen'}</button>}</td>
                </tr>
                {open === (x.id ?? 'none') && x.lines.map((l) => (
                  <tr key={l.ledgerId} className="sub-row"><td>{l.ledger} <span className="muted small">{l.nature === 'INCOME' ? 'income' : 'expense'}</span></td>
                    <td className="num">{l.nature === 'INCOME' ? inr(l.amountMinor) : ''}</td><td className="num">{l.nature === 'EXPENSE' ? inr(l.amountMinor) : ''}</td><td /><td /></tr>
                ))}
              </FragmentRows>
            ))}</tbody>
          </table>
        </Panel>
      </>}
    </div>
  );
}
const FragmentRows = ({ children }: { children: React.ReactNode }) => <>{children}</>;
