import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, c } from '../api';
import { useApp } from '../state';
import { Empty, ErrorBox, Modal, Panel, ScreenHead, Stat } from '../components/ui';
import { inr } from '../format';

interface Employee {
  id: string; name: string; code: string | null; designation: string | null; pan: string | null; uan: string | null; esicNo: string | null; bankAccount: string | null; ifsc: string | null;
  joinedOn: string | null; leftOn: string | null; active: boolean; basicMinor: string; hraMinor: string; specialMinor: string; otherMinor: string;
  pfOn: boolean; pfFullBasic: boolean; esiOn: boolean; ptMode: 'AUTO' | 'FIXED' | 'NONE'; ptFixedMinor: string; tdsMinor: string;
}
interface Slip { employeeId: string; name: string; code: string | null; paidDays: number; daysInMonth: number; grossMinor: string; pfEmployeeMinor: string; esiEmployeeMinor: string; ptMinor: string; tdsMinor: string; otherDeductionMinor: string; netMinor: string }
interface Run { id: string; month: string; status: 'DRAFT' | 'POSTED'; voucherId: string | null; voucherNo: string | null; paymentId: string | null; paymentNo: string | null; slips: Slip[]; totals: Record<string, string> }
const rupees = (m: string | null | undefined) => (!m || m === '0' ? '' : (Number(BigInt(m)) / 100).toString());
const sum = (e: Employee) => BigInt(e.basicMinor) + BigInt(e.hraMinor) + BigInt(e.specialMinor) + BigInt(e.otherMinor);

/** Payroll: employees and the monthly run (PF, ESI, PT, TDS), posted to the books, paid, with payslips. */
export function Payroll({ params }: { params?: { tab?: 'employees' | 'month' } }) {
  const app = useApp();
  const tab = params?.tab ?? 'month';
  return (
    <div>
      <ScreenHead title="Payroll" sub="Salaries with PF, ESI, professional tax and TDS">
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected={tab === 'month'} className={tab === 'month' ? 'on' : ''} onClick={() => app.replace({ screen: 'payroll', params: { tab: 'month' } })}>Monthly pay</button>
          <button role="tab" aria-selected={tab === 'employees'} className={tab === 'employees' ? 'on' : ''} onClick={() => app.replace({ screen: 'payroll', params: { tab: 'employees' } })}>Employees</button>
        </div>
      </ScreenHead>
      {tab === 'employees' ? <Employees /> : <Month />}
    </div>
  );
}

function Employees() {
  const app = useApp();
  const [list, setList] = useState<Employee[] | null>(null);
  const [edit, setEdit] = useState<Employee | 'new' | null>(null);
  const load = useCallback(() => api.get<Employee[]>(c('/payroll/employees')).then(setList), []);
  useEffect(() => { void load(); }, [load, app.dataVersion]);
  return (
    <>
      <div className="form-actions start"><button className="primary" onClick={() => setEdit('new')}>Add employee</button></div>
      {list && list.length === 0 && <Empty>No employees yet. Add each person with their monthly salary (basic, HRA and allowances).</Empty>}
      {list && list.length > 0 && (
        <Panel wide>
          <table className="list">
            <thead><tr><th>Name</th><th>PAN / UAN</th><th className="num">Monthly gross ₹</th><th>PF / ESI / PT</th><th /></tr></thead>
            <tbody>{list.map((e) => (
              <tr key={e.id} className={e.active ? '' : 'switched-off'}>
                <td>{e.name}{e.code && <span className="tag">{e.code}</span>}<div className="muted small">{e.designation ?? ''}{!e.active && ' · left'}</div></td>
                <td className="small mono">{e.pan ?? '—'}<br />{e.uan ?? ''}</td>
                <td className="num">{inr(sum(e))}</td>
                <td className="small">{e.pfOn ? (e.pfFullBasic ? 'PF on full basic' : 'PF') : 'no PF'} · {e.esiOn ? 'ESI' : 'no ESI'} · PT {e.ptMode === 'AUTO' ? 'by state' : e.ptMode === 'FIXED' ? `₹${inr(e.ptFixedMinor)}` : 'none'}</td>
                <td className="row-actions"><button className="small" onClick={() => setEdit(e)}>Edit</button></td>
              </tr>
            ))}</tbody>
          </table>
        </Panel>
      )}
      {edit && <EmployeeForm employee={edit === 'new' ? null : edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); void load(); }} />}
    </>
  );
}

function EmployeeForm({ employee, onClose, onSaved }: { employee: Employee | null; onClose: () => void; onSaved: () => void }) {
  const app = useApp();
  const e = employee;
  const [f, setF] = useState({
    name: e?.name ?? '', code: e?.code ?? '', designation: e?.designation ?? '', pan: e?.pan ?? '', uan: e?.uan ?? '', esicNo: e?.esicNo ?? '',
    bankAccount: e?.bankAccount ?? '', ifsc: e?.ifsc ?? '', joinedOn: e?.joinedOn ?? '', leftOn: e?.leftOn ?? '', active: e?.active ?? true,
    basic: rupees(e?.basicMinor), hra: rupees(e?.hraMinor), special: rupees(e?.specialMinor), other: rupees(e?.otherMinor),
    pfOn: e?.pfOn ?? true, pfFullBasic: e?.pfFullBasic ?? false, esiOn: e?.esiOn ?? true, ptMode: e?.ptMode ?? 'AUTO', ptFixed: rupees(e?.ptFixedMinor), tds: rupees(e?.tdsMinor),
  });
  const [err, setErr] = useState<{ message: string } | null>(null);
  const set = (k: keyof typeof f) => (ev: { target: { value: string } }) => setF({ ...f, [k]: ev.target.value });
  const save = async () => {
    try { if (e) await api.put(c(`/payroll/employees/${e.id}`), f); else await api.post(c('/payroll/employees'), f); app.toast(`${f.name} saved`); onSaved(); }
    catch (x) { setErr({ message: x instanceof ApiError ? x.message : String(x) }); }
  };
  return (
    <Modal title={e ? `Edit ${e.name}` : 'Add employee'} onClose={onClose} wide>
      <form className="form-grid" onSubmit={(ev) => { ev.preventDefault(); void save(); }}>
        <label>Name<input value={f.name} onChange={set('name')} required maxLength={120} /></label>
        <label>Employee code <span className="opt">optional</span><input value={f.code} onChange={set('code')} maxLength={30} /></label>
        <label>Designation<input value={f.designation} onChange={set('designation')} maxLength={80} /></label>
        <label>PAN<input value={f.pan} onChange={set('pan')} maxLength={10} placeholder="ABCDE1234F" /></label>
        <label>UAN (PF)<input value={f.uan} onChange={set('uan')} maxLength={20} /></label>
        <label>ESIC number<input value={f.esicNo} onChange={set('esicNo')} maxLength={20} /></label>
        <label>Bank account<input value={f.bankAccount} onChange={set('bankAccount')} maxLength={34} /></label>
        <label>IFSC<input value={f.ifsc} onChange={set('ifsc')} maxLength={11} /></label>
        <label>Joined on<input type="date" value={f.joinedOn} onChange={set('joinedOn')} /></label>
        <label>Left on <span className="opt">if left</span><input type="date" value={f.leftOn} onChange={set('leftOn')} /></label>
        <fieldset className="span-2 payroll-structure"><legend>Monthly salary ₹ (for a full month)</legend>
          <label>Basic<input value={f.basic} onChange={set('basic')} inputMode="decimal" /></label>
          <label>HRA<input value={f.hra} onChange={set('hra')} inputMode="decimal" /></label>
          <label>Special allowance<input value={f.special} onChange={set('special')} inputMode="decimal" /></label>
          <label>Other allowance<input value={f.other} onChange={set('other')} inputMode="decimal" /></label>
        </fieldset>
        <div className="span-2 check-row">
          <label className="check"><input type="checkbox" checked={f.pfOn} onChange={(x) => setF({ ...f, pfOn: x.target.checked })} /> PF</label>
          {f.pfOn && <label className="check"><input type="checkbox" checked={f.pfFullBasic} onChange={(x) => setF({ ...f, pfFullBasic: x.target.checked })} /> PF on full basic (not capped at ₹15,000)</label>}
          <label className="check"><input type="checkbox" checked={f.esiOn} onChange={(x) => setF({ ...f, esiOn: x.target.checked })} /> ESI (applies while gross is ₹21,000 or less)</label>
        </div>
        <label>Professional tax<select value={f.ptMode} onChange={set('ptMode')}>
          <option value="AUTO">By state slab (Maharashtra, Karnataka)</option><option value="FIXED">Fixed amount each month</option><option value="NONE">None</option>
        </select></label>
        {f.ptMode === 'FIXED' ? <label>PT each month ₹<input value={f.ptFixed} onChange={set('ptFixed')} inputMode="decimal" /></label> : <span />}
        <label>TDS on salary each month ₹ <span className="opt">as worked out for them</span><input value={f.tds} onChange={set('tds')} inputMode="decimal" /></label>
        {e && <label className="check"><input type="checkbox" checked={f.active} onChange={(x) => setF({ ...f, active: x.target.checked })} /> Still employed</label>}
        <ErrorBox error={err} />
        <div className="form-actions"><button type="button" onClick={onClose}>Cancel</button><button className="primary" type="submit">Save</button></div>
      </form>
    </Modal>
  );
}

function Month() {
  const app = useApp();
  const lastMonth = (() => { const d = new Date(`${app.status.today.slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); })();
  const [month, setMonth] = useState(app.status.today.slice(8, 10) > '20' ? app.status.today.slice(0, 7) : lastMonth);
  const [run, setRun] = useState<Run | null>(null);
  const [err, setErr] = useState<{ message: string } | null>(null);
  const [banks, setBanks] = useState<{ id: string; name: string }[]>([]);
  const [bank, setBank] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { void api.get<{ id: string; name: string }[]>(c('/bank-reconciliation/accounts')).then((b) => { setBanks(b); setBank(b[0]?.id ?? ''); }).catch(() => setBanks([])); }, []);
  useEffect(() => {
    let live = true; setRun(null); setErr(null);
    api.post<Run>(c('/payroll/runs'), { month }).then((r) => { if (live) setRun(r); }).catch((e) => { if (live) setErr({ message: e instanceof ApiError ? e.message : String(e) }); });
    return () => { live = false; };
  }, [month, app.dataVersion]);
  const act = async (fn: () => Promise<Run>, msg: string) => {
    setBusy(true); setErr(null);
    try { setRun(await fn()); app.toast(msg); } catch (e) { setErr({ message: e instanceof ApiError ? e.message : String(e) }); } finally { setBusy(false); }
  };
  const editSlip = (s: Slip, body: Record<string, unknown>) => act(() => api.put<Run>(c(`/payroll/runs/${run!.id}/slips/${s.employeeId}`), body), `${s.name} updated`);
  const draft = run?.status === 'DRAFT';
  const t = run?.totals;
  return (
    <>
      <div className="inline-form">
        <label>Month<input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} /></label>
      </div>
      <ErrorBox error={err} />
      {run && run.slips.length === 0 && <Empty>No one to pay for this month. <button className="link" onClick={() => app.replace({ screen: 'payroll', params: { tab: 'employees' } })}>Add employees</button> first.</Empty>}
      {run && run.slips.length > 0 && t && <>
        <section className="tiles" aria-label="Totals">
          <Stat label="Gross salaries" value={`₹${inr(t.grossMinor)}`} />
          <Stat label="Net pay" value={`₹${inr(t.netMinor)}`} note={`${run.slips.length} employee${run.slips.length === 1 ? '' : 's'}`} />
          <Stat label="PF + ESI to deposit" value={`₹${inr(BigInt(t.pfEmployeeMinor) + BigInt(t.employerPfMinor) + BigInt(t.esiEmployeeMinor) + BigInt(t.esiEmployerMinor))}`} note="by the 15th of next month" />
          <Stat label="Cost to the business" value={`₹${inr(t.employerCostMinor)}`} />
        </section>
        <Panel wide title={draft ? 'Check paid days, then post' : `Posted · Journal ${run.voucherNo}${run.paymentNo ? ` · paid by Payment ${run.paymentNo}` : ''}`}
          action={<a className="button-link" href={c(`/payroll/runs/${run.id}/payslips.pdf`)}>All payslips (PDF)</a>}>
          <table className="list payroll-month">
            <thead><tr><th>Employee</th><th className="num">Paid days</th><th className="num">Gross ₹</th><th className="num">PF ₹</th><th className="num">ESI ₹</th><th className="num">PT ₹</th><th className="num">TDS ₹</th><th className="num">Other ₹</th><th className="num">Net pay ₹</th><th /></tr></thead>
            <tbody>{run.slips.map((s) => (
              <tr key={s.employeeId}>
                <td>{s.name}{s.code && <span className="tag">{s.code}</span>}</td>
                <td className="num">{draft
                  ? <input className="w-days" type="number" min={0} max={s.daysInMonth} step={0.5} defaultValue={s.paidDays} aria-label={`Paid days for ${s.name}`}
                      onBlur={(e) => { if (Number(e.target.value) !== s.paidDays) void editSlip(s, { paidDays: Number(e.target.value) }); }} />
                  : s.paidDays}<span className="muted small"> / {s.daysInMonth}</span></td>
                <td className="num">{inr(s.grossMinor)}</td><td className="num">{inr(s.pfEmployeeMinor, { blankZero: true })}</td><td className="num">{inr(s.esiEmployeeMinor, { blankZero: true })}</td>
                <td className="num">{inr(s.ptMinor, { blankZero: true })}</td><td className="num">{inr(s.tdsMinor, { blankZero: true })}</td>
                <td className="num">{draft
                  ? <input className="w-amt" inputMode="decimal" defaultValue={rupees(s.otherDeductionMinor)} placeholder="0" aria-label={`Other deduction for ${s.name}`}
                      onBlur={(e) => { if (e.target.value !== rupees(s.otherDeductionMinor)) void editSlip(s, { otherDeduction: e.target.value }); }} />
                  : inr(s.otherDeductionMinor, { blankZero: true })}</td>
                <td className="num"><strong>{inr(s.netMinor)}</strong></td>
                <td className="row-actions"><a className="button-link small" href={c(`/payroll/runs/${run.id}/payslips.pdf?employee=${s.employeeId}`)}>Payslip</a></td>
              </tr>
            ))}</tbody>
            <tfoot><tr><td>Total</td><td /><td className="num">{inr(t.grossMinor)}</td><td className="num">{inr(t.pfEmployeeMinor)}</td><td className="num">{inr(t.esiEmployeeMinor)}</td><td className="num">{inr(t.ptMinor)}</td><td className="num">{inr(t.tdsMinor)}</td><td className="num">{inr(t.otherDeductionMinor)}</td><td className="num">{inr(t.netMinor)}</td><td /></tr></tfoot>
          </table>
          {draft ? (
            <div className="form-actions start">
              <button className="primary" disabled={busy} onClick={() => { if (window.confirm(`Post ${month} salaries to the books? A posted month cannot be changed.`)) void act(() => api.post<Run>(c(`/payroll/runs/${run.id}/post`), {}), 'Salaries posted'); }}>Post to the books</button>
              <span className="muted small">One journal on the last day of the month: salaries and employer PF/ESI against Salary, PF, ESI, PT and TDS payable. "Other" deductions reduce Salary Advances.</span>
            </div>
          ) : !run.paymentId && (
            <form className="inline-form" onSubmit={(e) => { e.preventDefault(); void act(() => api.post<Run>(c(`/payroll/runs/${run.id}/pay`), { bankLedgerId: bank, date: app.status.today }), 'Salaries paid'); }}>
              <label>Pay ₹{inr(t.netMinor)} from<select value={bank} onChange={(e) => setBank(e.target.value)}>{banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
              <button className="primary" type="submit" disabled={busy || !bank}>Record salary payment (today)</button>
            </form>
          )}
        </Panel>
      </>}
    </>
  );
}
