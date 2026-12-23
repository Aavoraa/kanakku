import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, c } from '../api';
import { useApp } from '../state';
import { ErrorBox, Panel } from './ui';
import { fmtDate, inr } from '../format';

interface Pay { on: boolean; afterDays: number; everyDays: number; minAmount: string; email: boolean; whatsapp: boolean; template: string }
interface View { config: { sendAt: string; payments: Pay; canEmail: boolean; canWhatsapp: boolean }; templates: { paymentWhatsapp: string } }
interface Due { counterpartyId: string; party: string; email: string | null; phone: string | null; optedOut: boolean; overdueMinor: string; oldestDue: string | null; lastSentAt: string | null; bills: unknown[] }
interface Sent { channel: string; recipient: string; status: string; error: string | null; amountMinor: string; auto: boolean; sentAt: string; party: string }

/** Sends one customer's reminder now (by hand). Shared by the ageing rows. */
export async function sendReminder(app: ReturnType<typeof useApp>, counterpartyId: string, party: string) {
  try {
    const r = await api.post<{ results: { channel: string; to: string; ok: boolean; error?: string }[] }>(c(`/payment-reminders/${counterpartyId}`), {});
    const ok = r.results.filter((x) => x.ok), bad = r.results.filter((x) => !x.ok);
    if (ok.length) app.toast(`Reminder sent to ${party} by ${ok.map((x) => (x.channel === 'EMAIL' ? `email (${x.to})` : `WhatsApp (${x.to})`)).join(' and ')}`);
    if (bad.length) app.toast(`Not sent by ${bad.map((x) => x.channel.toLowerCase()).join(', ')}: ${bad[0].error}`, 'error');
    app.bumpData();
  } catch (e) { app.toast(e instanceof ApiError ? e.message : String(e), 'error'); }
}

/** Receivables → Payment reminders: the settings, who is due one, and what was sent. */
export function PaymentReminders() {
  const app = useApp();
  const [v, setV] = useState<View | null>(null);
  const [f, setF] = useState<Pay | null>(null);
  const [o, setO] = useState<{ due: Due[]; recent: Sent[] } | null>(null);
  const [err, setErr] = useState<{ message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const [nv, ov] = await Promise.all([api.get<View>(c('/notifications')), api.get<{ due: Due[]; recent: Sent[] }>(c('/payment-reminders'))]);
    setV(nv); setF(nv.config.payments); setO(ov);
  }, []);
  useEffect(() => { void load().catch((e) => setErr({ message: String(e.message) })); }, [load, app.dataVersion]);
  if (!v || !f || !o) return <ErrorBox error={err} />;
  const save = async () => {
    setBusy(true); setErr(null);
    try { await api.put(c('/notifications'), { payments: f }); app.toast('Payment reminder settings saved'); await load(); }
    catch (e) { setErr({ message: e instanceof ApiError ? e.message : String(e) }); }
    finally { setBusy(false); }
  };
  const { canEmail, canWhatsapp } = v.config;
  return (
    <div className="tile-grid">
      <Panel title="Payment reminders to customers">
        {!canEmail && !canWhatsapp && (
          <p className="warn small">Set up your email (or WhatsApp) account first, under Compliance calendar → Email / WhatsApp / SMS reminders.
            Reminders go out from that account.</p>
        )}
        <form className="form-grid" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <label className="check span-2"><input type="checkbox" checked={f.on} onChange={(e) => setF({ ...f, on: e.target.checked })} /> Send them by themselves every day (after {v.config.sendAt} IST)</label>
          <label>Start, days after the due date<input type="number" min={0} max={365} value={f.afterDays} onChange={(e) => setF({ ...f, afterDays: Number(e.target.value) })} /></label>
          <label>Then again every (days)<input type="number" min={1} max={90} value={f.everyDays} onChange={(e) => setF({ ...f, everyDays: Number(e.target.value) })} /></label>
          <label>Only when they owe at least ₹<input value={f.minAmount} onChange={(e) => setF({ ...f, minAmount: e.target.value })} inputMode="decimal" /></label>
          <div className="span-2 check-row">
            <label className="check"><input type="checkbox" checked={f.email} disabled={!canEmail} onChange={(e) => setF({ ...f, email: e.target.checked })} /> Email, with a PDF statement</label>
            <label className="check"><input type="checkbox" checked={f.whatsapp} disabled={!canWhatsapp} onChange={(e) => setF({ ...f, whatsapp: e.target.checked })} /> WhatsApp</label>
          </div>
          {canWhatsapp && <label className="span-2">WhatsApp template name<input value={f.template} onChange={(e) => setF({ ...f, template: e.target.value })} />
            <span className="field-note">Create it in WhatsApp Manager (category Utility) with this text: <code>{v.templates.paymentWhatsapp}</code></span></label>}
          <p className="span-2 muted small">Each customer gets one message listing all their overdue invoices, at the email and mobile number on their party record.
            Tick "No payment reminders" on a party to leave them out.</p>
          <ErrorBox error={err} />
          <div className="form-actions"><button className="primary" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button></div>
        </form>
      </Panel>
      <Panel title={`Due a reminder (${o.due.length})`}>
        {o.due.length === 0 ? <p className="muted">No customer has overdue bills above your minimum.</p> : (
          <table className="list">
            <thead><tr><th>Customer</th><th className="num">Overdue ₹</th><th>Last sent</th><th /></tr></thead>
            <tbody>{o.due.map((d) => (
              <tr key={d.counterpartyId}>
                <td>{d.party}<div className="muted small">{[d.email, d.phone].filter(Boolean).join(' · ') || <span className="bad">no email or mobile</span>}{d.optedOut && ' · no reminders'}</div></td>
                <td className="num">{inr(d.overdueMinor)}</td>
                <td className="nowrap small">{d.lastSentAt ? fmtDate(d.lastSentAt.slice(0, 10)) : <span className="muted">never</span>}</td>
                <td className="row-actions"><button className="small" disabled={!canEmail && !canWhatsapp} onClick={() => void sendReminder(app, d.counterpartyId, d.party)}>Send now</button></td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </Panel>
      {o.recent.length > 0 && (
        <Panel title="Sent" wide>
          <table className="list">
            <thead><tr><th>When</th><th>Customer</th><th>How</th><th className="num">Amount ₹</th><th>Result</th></tr></thead>
            <tbody>{o.recent.map((r, i) => (
              <tr key={i}><td className="nowrap">{fmtDate(r.sentAt.slice(0, 10))} {r.sentAt.slice(11, 16)}</td><td>{r.party}</td>
                <td>{r.channel === 'EMAIL' ? 'Email' : 'WhatsApp'} · {r.recipient}{r.auto ? '' : <span className="muted small"> · by hand</span>}</td>
                <td className="num">{inr(r.amountMinor)}</td><td className={r.status === 'SENT' ? 'ok' : 'bad small'}>{r.status === 'SENT' ? 'Sent' : r.error}</td></tr>
            ))}</tbody>
          </table>
        </Panel>
      )}
    </div>
  );
}
