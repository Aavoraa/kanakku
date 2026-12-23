import { useMemo, useState } from 'react';
import { api, ApiError, c } from '../api';
import { useApp } from '../state';
import { Empty, ErrorBox, Modal, Panel, ScreenHead, Stat } from '../components/ui';
import { Picker } from '../components/Picker';
import { fmtDate, fyStart, inr } from '../format';
import { DateField, useReport } from './Reports';

interface Flow { activity: 'OPERATING' | 'INVESTING' | 'FINANCING'; rows: { head: string; inMinor: string; outMinor: string; netMinor: string }[]; netMinor: string }
interface CashFlowData { openingMinor: string; closingMinor: string; netMinor: string; sections: Flow[]; balanced: boolean }
const ACT: Record<Flow['activity'], string> = { OPERATING: 'From running the business', INVESTING: 'From assets and investments', FINANCING: 'From loans and capital' };
const signed = (m: string | bigint) => { const v = BigInt(m); return `${v < 0n ? '−' : ''}${inr(v < 0n ? -v : v)}`; };

/** Cash flow statement (direct method): where the cash and bank money came from and went. */
export function CashFlow() {
  const app = useApp();
  const [to, setTo] = useState(app.status.today);
  const [from, setFrom] = useState(fyStart(app.status.today, app.company.fyStartMonth));
  const { data } = useReport<CashFlowData>(`/reports/cash-flow?from=${from}&to=${to}`, []);
  return (
    <div>
      <ScreenHead exportable title="Cash flow" sub={`${fmtDate(from)} to ${fmtDate(to)} · cash and bank together`}>
        <DateField label="From" value={from} onChange={setFrom} hotkey /><DateField label="To" value={to} onChange={setTo} />
      </ScreenHead>
      {data && <>
        <section className="tiles" aria-label="Cash flow">
          <Stat label="Cash and bank at the start" value={`₹${signed(data.openingMinor)}`} />
          <Stat label="Came in, net" value={`₹${signed(data.netMinor)}`} bad={BigInt(data.netMinor) < 0n} />
          <Stat label="Cash and bank at the end" value={`₹${signed(data.closingMinor)}`} />
        </section>
        {data.sections.map((s) => (
          <Panel key={s.activity} title={ACT[s.activity]} wide>
            {s.rows.length === 0 ? <p className="muted small">Nothing in this period.</p> : (
              <table className="list">
                <thead><tr><th>For</th><th className="num">Money in ₹</th><th className="num">Money out ₹</th><th className="num">Net ₹</th></tr></thead>
                <tbody>{s.rows.map((r) => <tr key={r.head}><td>{r.head}</td><td className="num">{inr(r.inMinor, { blankZero: true })}</td><td className="num">{inr(r.outMinor, { blankZero: true })}</td><td className="num">{signed(r.netMinor)}</td></tr>)}</tbody>
                <tfoot><tr><td colSpan={3}>Net</td><td className="num">{signed(s.netMinor)}</td></tr></tfoot>
              </table>
            )}
          </Panel>
        ))}
        <p className="muted small">Transfers between cash and bank are not counted as money in or out. Bank overdrafts count as bank.</p>
      </>}
    </div>
  );
}

interface BudgetRow { ledgerId: string; name: string; nature: 'INCOME' | 'EXPENSE'; group: string; budget: string[]; actual: string[] }
interface BudgetData { fy: number; months: string[]; rows: BudgetRow[]; ledgers: { id: string; name: string; nature: string; group: string }[] }
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Budget vs actual for income and expense ledgers, by financial year. */
export function Budget() {
  const app = useApp();
  const thisFy = Number(fyStart(app.status.today, app.company.fyStartMonth).slice(0, 4)) + (app.company.fyStartMonth === 1 ? 0 : 1);
  const [fy, setFy] = useState(thisFy);
  const [view, setView] = useState<'ytd' | 'year' | string>('ytd');
  const [editing, setEditing] = useState<{ ledgerId: string; name: string; amounts: string[] } | null>(null);
  const [adding, setAdding] = useState(false);
  const { data } = useReport<BudgetData>(`/budgets?fy=${fy}`, [fy]);
  const thisMonth = `${app.status.today.slice(0, 7)}-01`;
  const idx = useMemo(() => {
    if (!data) return [] as number[];
    if (view === 'year') return data.months.map((_, i) => i);
    if (view === 'ytd') return data.months.map((m, i) => (m <= thisMonth ? i : -1)).filter((i) => i >= 0);
    return [data.months.indexOf(view)];
  }, [data, view, thisMonth]);
  const sum = (xs: string[]) => idx.reduce((s, i) => s + BigInt(xs[i] ?? '0'), 0n);
  const fyLabel = (y: number) => `FY ${y - 1}-${String(y).slice(2)}`;
  const section = (nature: 'INCOME' | 'EXPENSE') => data!.rows.filter((r) => r.nature === nature);
  const totals = (rows: BudgetRow[]) => rows.reduce((t, r) => ({ b: t.b + sum(r.budget), a: t.a + sum(r.actual) }), { b: 0n, a: 0n });
  const table = (nature: 'INCOME' | 'EXPENSE') => {
    const rows = section(nature);
    if (!rows.length) return <p className="muted small">No {nature === 'INCOME' ? 'income' : 'expense'} budgets or entries in this year.</p>;
    const t = totals(rows);
    return (
      <table className="list">
        <thead><tr><th>Ledger</th><th className="num">Budget ₹</th><th className="num">Actual ₹</th><th className="num">Better / worse ₹</th><th className="num">Used</th><th /></tr></thead>
        <tbody>{rows.map((r) => {
          const b = sum(r.budget), a = sum(r.actual);
          const v = nature === 'INCOME' ? a - b : b - a;     // positive is good either way
          return (
            <tr key={r.ledgerId}>
              <td>{r.name}<div className="muted small">{r.group}</div></td>
              <td className="num">{inr(b, { blankZero: true })}</td><td className="num">{inr(a)}</td>
              <td className={`num ${b === 0n ? '' : v < 0n ? 'bad' : 'ok'}`}>{b === 0n ? '' : signed(v)}</td>
              <td className="num">{b === 0n ? '' : `${Math.round(Number((a * 1000n) / b) / 10)}%`}</td>
              <td className="row-actions"><button className="small" onClick={() => setEditing({ ledgerId: r.ledgerId, name: r.name, amounts: r.budget.map((x) => (x === '0' ? '' : (Number(x) / 100).toString())) })}>Set budget</button></td>
            </tr>
          );
        })}</tbody>
        <tfoot><tr><td>Total</td><td className="num">{inr(t.b)}</td><td className="num">{inr(t.a)}</td><td className="num">{signed(nature === 'INCOME' ? t.a - t.b : t.b - t.a)}</td><td /><td /></tr></tfoot>
      </table>
    );
  };
  return (
    <div>
      <ScreenHead exportable title="Budget vs actual" sub={`${fyLabel(fy)} · ${view === 'ytd' ? 'year to date' : view === 'year' ? 'whole year' : fmtDate(view).slice(3)}`}>
        <label>Year<select value={fy} onChange={(e) => setFy(Number(e.target.value))}>{[thisFy + 1, thisFy, thisFy - 1, thisFy - 2].map((y) => <option key={y} value={y}>{fyLabel(y)}</option>)}</select></label>
        <label>Show<select value={view} onChange={(e) => setView(e.target.value)}>
          <option value="ytd">Year to date</option><option value="year">Whole year</option>
          {data?.months.map((m) => <option key={m} value={m}>{MON[Number(m.slice(5, 7)) - 1]} {m.slice(0, 4)}</option>)}
        </select></label>
        <button className="primary" onClick={() => setAdding(true)}>Add a budget</button>
      </ScreenHead>
      {data && data.rows.length === 0 && <Empty>No budgets yet. <strong>Add a budget</strong> for a sales, expense or income ledger, month by month.</Empty>}
      {data && data.rows.length > 0 && <>
        <Panel title="Income" wide>{table('INCOME')}</Panel>
        <Panel title="Expenses" wide>{table('EXPENSE')}</Panel>
      </>}
      {adding && data && <AddBudget ledgers={data.ledgers} onPick={(l) => { setAdding(false); setEditing({ ledgerId: l.id, name: l.name, amounts: Array(12).fill('') }); }} onClose={() => setAdding(false)} />}
      {editing && data && <EditBudget fy={fy} months={data.months} {...editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); app.bumpData(); }} />}
    </div>
  );
}

function AddBudget({ ledgers, onPick, onClose }: { ledgers: BudgetData['ledgers']; onPick: (l: { id: string; name: string }) => void; onClose: () => void }) {
  const options = ledgers.map((l) => ({ id: l.id, label: l.name, sub: `${l.group} · ${l.nature === 'INCOME' ? 'income' : 'expense'}` }));
  return (
    <Modal title="Budget for which ledger?" onClose={onClose}>
      <label>Ledger<Picker options={options} value={null} onChange={(id) => { const l = ledgers.find((x) => x.id === id); if (l) onPick(l); }} placeholder="Type a sales, expense or income ledger" autoFocus /></label>
    </Modal>
  );
}

function EditBudget({ fy, months, ledgerId, name, amounts, onClose, onSaved }: { fy: number; months: string[]; ledgerId: string; name: string; amounts: string[]; onClose: () => void; onSaved: () => void }) {
  const app = useApp();
  const [a, setA] = useState(amounts);
  const [each, setEach] = useState('');
  const [err, setErr] = useState<{ message: string } | null>(null);
  const save = async () => {
    try { await api.put(c('/budgets'), { ledgerId, fy, amounts: a }); app.toast(`Budget saved for ${name}`); onSaved(); }
    catch (e) { setErr({ message: e instanceof ApiError ? e.message : String(e) }); }
  };
  return (
    <Modal title={`Budget · ${name}`} onClose={onClose} wide>
      <div className="inline-form">
        <label className="grow">Same amount every month ₹<input value={each} onChange={(e) => setEach(e.target.value)} inputMode="decimal" placeholder="e.g. 25000" /></label>
        <button type="button" onClick={() => setA(Array(12).fill(each))} disabled={!each}>Fill all months</button>
      </div>
      <div className="budget-months">
        {months.map((m, i) => (
          <label key={m}>{MON[Number(m.slice(5, 7)) - 1]} {m.slice(2, 4)}<input value={a[i]} inputMode="decimal" onChange={(e) => setA(a.map((x, j) => (j === i ? e.target.value : x)))} /></label>
        ))}
      </div>
      <ErrorBox error={err} />
      <div className="form-actions"><button onClick={onClose}>Cancel</button><button className="primary" onClick={() => void save()}>Save</button></div>
    </Modal>
  );
}
