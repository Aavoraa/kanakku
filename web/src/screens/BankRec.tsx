import { useEffect, useMemo, useState } from 'react';
import { api, ApiError, c } from '../api';
import { useApp } from '../state';
import { Empty, ErrorBox, Panel, ScreenHead, Stat } from '../components/ui';
import { fmtDate, inr } from '../format';
import { DateField, useReport } from './Reports';

interface Entry { id: string; date: string; voucherId: string; voucherNo: string; type: string; party: string | null; narration: string | null; amountMinor: string; clearedOn: string | null; how: string | null; suggestedOn: string | null }
interface Rec {
  asOf: string; booksMinor: string; depositsPendingMinor: string; paymentsPendingMinor: string; expectedBankMinor: string;
  statementMinor: string | null; differenceMinor: string | null; pending: Entry[]; recentlyCleared: Entry[]; suggestions: number;
}
const TYPE: Record<string, string> = { SALES: 'Sales', PURCHASE: 'Purchase', RECEIPT: 'Receipt', PAYMENT: 'Payment', JOURNAL: 'Journal', CONTRA: 'Contra', CREDIT_NOTE: 'Credit note', DEBIT_NOTE: 'Debit note', OPENING: 'Opening' };
const rupees = (minor: string | null) => (minor === null ? '' : (Number(BigInt(minor)) / 100).toFixed(2));

/** Bank reconciliation: tick off book entries as they appear in the bank statement, and explain the difference. */
export function BankRec() {
  const app = useApp();
  const [accounts, setAccounts] = useState<{ id: string; name: string }[] | null>(null);
  const [ledgerId, setLedgerId] = useState('');
  const [asOf, setAsOf] = useState(app.status.today);
  useEffect(() => {
    void api.get<{ id: string; name: string }[]>(c('/bank-reconciliation/accounts')).then((a) => { setAccounts(a); setLedgerId((cur) => cur || a[0]?.id || ''); });
  }, [app.dataVersion]);
  const { data } = useReport<Rec>(ledgerId ? `/bank-reconciliation/${ledgerId}?asOf=${asOf}` : null, [ledgerId, asOf]);

  return (
    <div>
      <ScreenHead exportable title="Bank reconciliation" sub={`As at ${fmtDate(asOf)} · mark entries as they appear in the bank statement`}>
        {accounts && accounts.length > 0 && (
          <label>Bank account
            <select value={ledgerId} onChange={(e) => setLedgerId(e.target.value)}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select>
          </label>
        )}
        <DateField label="As at" value={asOf} onChange={setAsOf} hotkey />
      </ScreenHead>
      {accounts && accounts.length === 0 && <Empty>No bank accounts yet. Add one in Masters under the Bank Accounts group.</Empty>}
      {data && ledgerId && <Body key={`${ledgerId}:${asOf}`} rec={data} ledgerId={ledgerId} />}
    </div>
  );
}

function Body({ rec, ledgerId }: { rec: Rec; ledgerId: string }) {
  const app = useApp();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [on, setOn] = useState(rec.asOf);
  const [statement, setStatement] = useState(rupees(rec.statementMinor));
  const [err, setErr] = useState<{ message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const R = `/bank-reconciliation/${ledgerId}`;
  const run = async (fn: () => Promise<unknown>, msg: string) => {
    setBusy(true); setErr(null);
    try { await fn(); app.toast(msg); setPicked(new Set()); app.bumpData(); }
    catch (e) { setErr({ message: e instanceof ApiError ? e.message : String(e) }); }
    finally { setBusy(false); }
  };
  const clear = (ids: string[], date: string) => run(() => api.post(c(`${R}/clear`), { entryIds: ids, clearedOn: date }), `Marked ${ids.length} as in the bank`);
  const allPicked = rec.pending.length > 0 && picked.size === rec.pending.length;
  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const diff = rec.differenceMinor === null ? null : BigInt(rec.differenceMinor);
  const pickedSummary = useMemo(() => {
    const sel = rec.pending.filter((p) => picked.has(p.id)).map((p) => BigInt(p.amountMinor));
    const dep = sel.filter((a) => a > 0n).reduce((s, a) => s + a, 0n), wd = sel.filter((a) => a < 0n).reduce((s, a) => s - a, 0n);
    return [dep > 0n && `₹${inr(dep)} in`, wd > 0n && `₹${inr(wd)} out`].filter(Boolean).join(' · ');
  }, [picked, rec.pending]);

  return (
    <>
      <section className="tiles" aria-label="Reconciliation">
        <Stat label="Balance as per books" value={`₹${inr(rec.booksMinor)}`} />
        <Stat label="Deposits not yet in bank" value={`₹${inr(rec.depositsPendingMinor)}`} note="less" />
        <Stat label="Payments not yet in bank" value={`₹${inr(rec.paymentsPendingMinor)}`} note="add" />
        <Stat label="Balance as per bank should be" value={`₹${inr(rec.expectedBankMinor)}`}
          note={diff === null ? 'Type the statement balance to compare' : diff === 0n ? 'Matches the statement' : `Statement differs by ₹${inr(diff < 0n ? -diff : diff)}`}
          warn={diff !== null && diff !== 0n} />
      </section>

      <Panel title="Statement balance">
        <form className="inline-form" onSubmit={(e) => { e.preventDefault(); void run(() => api.put(c(`${R}/statement-balance`), { asOn: rec.asOf, amount: statement.trim() || null }), 'Statement balance saved'); }}>
          <label className="grow">Closing balance on the bank statement for {fmtDate(rec.asOf)} (minus for an overdraft)
            <input value={statement} onChange={(e) => setStatement(e.target.value)} inputMode="decimal" placeholder="e.g. 565000.00" />
          </label>
          <button type="submit" disabled={busy}>Save</button>
        </form>
        {diff !== null && diff !== 0n && (
          <p className="warn small">₹{inr(diff < 0n ? -diff : diff)} is not explained yet. Look for bank charges, interest or payments that are
            in the statement but not in your books (enter them as Payment or Receipt), or entries below that the bank has already shown.</p>
        )}
      </Panel>

      <Panel title={`Not yet in the bank (${rec.pending.length})`} wide
        action={rec.suggestions > 0 && <button disabled={busy} onClick={() => void run(() => api.post(c(`${R}/clear-from-statements`), { asOf: rec.asOf }), 'Used the dates from your imported statements')}>Use dates from imported statements ({rec.suggestions})</button>}>
        <ErrorBox error={err} />
        {rec.pending.length === 0 ? <Empty>Everything up to {fmtDate(rec.asOf)} is in the bank.</Empty> : (
          <>
            <div className="inline-form bank-clear-bar">
              <label>Bank date<input type="date" value={on} onChange={(e) => setOn(e.target.value)} /></label>
              <button className="primary" disabled={busy || picked.size === 0} onClick={() => void clear([...picked], on)}>
                Mark {picked.size || ''} as in the bank</button>
              {picked.size > 0 && <span className="muted small">{pickedSummary}</span>}
            </div>
            <table className="list">
              <thead><tr>
                <th><input type="checkbox" aria-label="Pick all" checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(rec.pending.map((p) => p.id)))} /></th>
                <th>Date</th><th>Entry</th><th>Party / narration</th><th className="num">Deposit ₹</th><th className="num">Withdrawal ₹</th><th>In the bank</th>
              </tr></thead>
              <tbody>{rec.pending.map((p) => {
                const amt = BigInt(p.amountMinor);
                return (
                  <tr key={p.id} className={picked.has(p.id) ? 'sel' : ''}>
                    <td><input type="checkbox" aria-label={`Pick ${p.voucherNo}`} checked={picked.has(p.id)} onChange={() => toggle(p.id)} /></td>
                    <td className="nowrap">{fmtDate(p.date)}</td>
                    <td className="nowrap"><button className="link" onClick={() => app.go({ screen: 'voucher-view', params: { id: p.voucherId } })}>{p.voucherNo}</button> <span className="muted small">{TYPE[p.type] ?? p.type}</span></td>
                    <td>{p.party ?? <span className="muted">{p.narration ?? ''}</span>}</td>
                    <td className="num">{amt > 0n ? inr(amt) : ''}</td>
                    <td className="num">{amt < 0n ? inr(-amt) : ''}</td>
                    <td className="nowrap">{p.clearedOn ? <span className="muted small">on {fmtDate(p.clearedOn)}</span>
                      : p.suggestedOn ? <button className="small" disabled={busy} onClick={() => void clear([p.id], p.suggestedOn!)}>Statement: {fmtDate(p.suggestedOn)}</button> : ''}</td>
                  </tr>
                );
              })}</tbody>
            </table>
          </>
        )}
      </Panel>

      {rec.recentlyCleared.length > 0 && (
        <Panel title="Recently marked as in the bank" wide>
          <table className="list">
            <thead><tr><th>Date</th><th>Entry</th><th>Party / narration</th><th className="num">Deposit ₹</th><th className="num">Withdrawal ₹</th><th>Bank date</th><th /></tr></thead>
            <tbody>{rec.recentlyCleared.map((p) => (
              <tr key={p.id}>
                <td className="nowrap">{fmtDate(p.date)}</td><td>{p.voucherNo}</td><td>{p.party ?? <span className="muted">{p.narration ?? ''}</span>}</td>
                <td className="num">{BigInt(p.amountMinor) > 0n ? inr(p.amountMinor) : ''}</td><td className="num">{BigInt(p.amountMinor) < 0n ? inr(-BigInt(p.amountMinor)) : ''}</td><td className="nowrap">{fmtDate(p.clearedOn!)}{p.how === 'STATEMENT' && <span className="muted small"> · statement</span>}</td>
                <td className="row-actions"><button className="small" disabled={busy} onClick={() => void run(() => api.post(c(`${R}/unclear`), { entryIds: [p.id] }), 'Moved back to not yet in the bank')}>Undo</button></td>
              </tr>
            ))}</tbody>
          </table>
        </Panel>
      )}
    </>
  );
}
