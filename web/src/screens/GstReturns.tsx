import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, c } from '../api';
import { useApp } from '../state';
import { Empty, ErrorBox, Panel, ScreenHead, Stat } from '../components/ui';
import { fmtDate, inr } from '../format';

type Tab = 'gstr1' | 'gstr3b' | 'gstr2b';
interface Check { level: 'error' | 'warning' | 'info'; message: string }

const monthEnd = (ym: string) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).toISOString().slice(0, 10);
const prevMonth = (today: string) => { const d = new Date(`${today.slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); };

/** GST returns: GSTR-1 and GSTR-3B files for the portal, and GSTR-2B matching against purchases. */
export function GstReturns({ params }: { params?: { tab?: Tab } }) {
  const app = useApp();
  const tab: Tab = params?.tab ?? 'gstr1';
  const [month, setMonth] = useState(prevMonth(app.status.today));   // returns are filed for the month gone by
  const [quarter, setQuarter] = useState(false);
  const to = monthEnd(month);
  const from = quarter ? (() => { const d = new Date(`${month}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 2); return d.toISOString().slice(0, 10); })() : `${month}-01`;
  const tabs: [Tab, string][] = [['gstr1', 'GSTR-1'], ['gstr3b', 'GSTR-3B'], ['gstr2b', 'GSTR-2B matching']];
  return (
    <div>
      <ScreenHead title="GST returns" sub="Files for the GST portal, made from your books">
        {tab !== 'gstr2b' && <>
          <label>{quarter ? 'Quarter ending' : 'Month'}<input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} /></label>
          <label className="check"><input type="checkbox" checked={quarter} onChange={(e) => setQuarter(e.target.checked)} /> Quarterly (QRMP)</label>
        </>}
      </ScreenHead>
      <div className="tabs" role="tablist">
        {tabs.map(([t, l]) => <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => app.replace({ screen: 'gst-returns', params: { tab: t } })}>{l}</button>)}
      </div>
      {app.company.gstin ? (tab === 'gstr2b' ? <TwoB /> : <Outward kind={tab} from={from} to={to} />)
        : <Empty>GST returns need the business GSTIN. <button className="link" onClick={() => app.go({ screen: 'settings' })}>Add it in Company settings</button>.</Empty>}
    </div>
  );
}

function Checks({ checks }: { checks: Check[] }) {
  if (!checks.length) return null;
  return (
    <ul className="issues">{checks.map((x, i) => <li key={i} className={x.level}><strong>{x.level === 'error' ? 'Fix' : x.level === 'warning' ? 'Check' : 'Note'}:</strong> {x.message}</li>)}</ul>
  );
}

function Outward({ kind, from, to }: { kind: 'gstr1' | 'gstr3b'; from: string; to: string }) {
  const app = useApp();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState<{ message: string } | null>(null);
  useEffect(() => {
    let live = true; setData(null); setErr(null);
    api.get(c(`/gst/${kind}?from=${from}&to=${to}`)).then((d) => { if (live) setData(d); }).catch((e) => { if (live) setErr({ message: e instanceof ApiError ? e.message : String(e) }); });
    return () => { live = false; };
  }, [kind, from, to, app.dataVersion]);
  const download = () => { window.location.href = c(`/gst/${kind}?from=${from}&to=${to}&download=1`); };
  if (err) return <ErrorBox error={err} />;
  if (!data) return <p className="muted">Working it out…</p>;
  const errors = (data.checks as Check[]).filter((x) => x.level === 'error').length;
  const s = data.summary;
  return (
    <>
      {kind === 'gstr1' ? (
        <section className="tiles" aria-label="GSTR-1">
          <Stat label="B2B invoices" value={s.b2b.invoices} note={`₹${inr(s.b2b.taxableMinor)} taxable`} />
          <Stat label="B2C large (B2CL)" value={s.b2cl.invoices} note="inter-state, above ₹1 lakh" />
          <Stat label="Credit notes" value={s.creditNotes.count} note={s.cancelled ? `${s.cancelled} cancelled invoice${s.cancelled === 1 ? '' : 's'} left out` : undefined} />
          <Stat label="Taxable value" value={`₹${inr(s.taxableMinor)}`} note={`tax ₹${inr(s.taxMinor)}`} />
        </section>
      ) : (
        <section className="tiles" aria-label="GSTR-3B">
          <Stat label="Outward taxable (3.1a)" value={`₹${inr(s.outwardTaxableMinor)}`} />
          <Stat label="Output tax" value={`₹${inr(s.outputTaxMinor)}`} />
          <Stat label="Input credit (4A)" value={`₹${inr(s.itcMinor)}`} />
          <Stat label="Reverse charge tax" value={`₹${inr(s.rcmTaxMinor)}`} />
        </section>
      )}
      <Panel title={`${kind === 'gstr1' ? 'GSTR-1' : 'GSTR-3B'} for ${data.fp.slice(0, 2)}/${data.fp.slice(2)}`}
        action={<button className="primary" onClick={download} disabled={errors > 0} title={errors ? 'Fix the problems listed first' : undefined}>Download JSON for the portal</button>}>
        <Checks checks={data.checks} />
        <p className="muted small">{kind === 'gstr1'
          ? 'On the portal: Returns → GSTR-1 → Prepare offline → Upload, choose this file, then check the summary before submitting.'
          : 'On the portal: Returns → GSTR-3B → Prepare offline → choose this file. You can upload again; the last upload counts.'}</p>
        <details className="json-peek"><summary>See the file</summary><pre>{JSON.stringify(data.json, null, 2)}</pre></details>
      </Panel>
    </>
  );
}

interface TwoBDoc { kind: string; ctin: string; supplier: string; number: string; date: string | null; valueMinor: string; taxableMinor: string; taxMinor: string; itcAvailable: boolean }
interface BookDoc { id: string; voucherNo: string; date: string; ctin: string; supplier: string; ref: string | null; taxableMinor: string; taxMinor: string; itcMinor: string }

function TwoB() {
  const app = useApp();
  const [periods, setPeriods] = useState<{ rtnprd: string; fileName: string | null; uploadedAt: string }[] | null>(null);
  const [pick, setPick] = useState<string>('');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [res, setRes] = useState<any>(null);
  const [err, setErr] = useState<{ message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const loadList = useCallback(() => api.get<typeof periods>(c('/gst/gstr2b')).then((p) => { setPeriods(p); setPick((cur) => cur || p?.[0]?.rtnprd || ''); }), []);
  useEffect(() => { void loadList(); }, [loadList]);
  useEffect(() => {
    if (!pick) return;
    let live = true; setRes(null);
    api.get(c(`/gst/gstr2b/${pick}`)).then((r) => { if (live) setRes(r); }).catch((e) => { if (live) setErr({ message: e instanceof ApiError ? e.message : String(e) }); });
    return () => { live = false; };
  }, [pick, app.dataVersion]);
  const upload = async (f: File) => {
    setBusy(true); setErr(null);
    try {
      let file: unknown;
      try { file = JSON.parse(await f.text()); } catch { throw new Error('That file is not JSON. Download GSTR-2B as JSON from the portal (Returns → GSTR-2B → Download JSON).'); }
      const r = await api.post<{ rtnprd: string; documents: number }>(c('/gst/gstr2b'), { file, fileName: f.name });
      app.toast(`GSTR-2B for ${r.rtnprd.slice(0, 2)}/${r.rtnprd.slice(2)}: ${r.documents} documents read`);
      await loadList(); setPick(r.rtnprd); app.bumpData();
    } catch (e) { setErr({ message: e instanceof ApiError || e instanceof Error ? e.message : String(e) }); }
    finally { setBusy(false); if (fileRef.current) fileRef.current.value = ''; }
  };
  const s = res?.summary;
  return (
    <>
      <Panel title="GSTR-2B from the portal" action={<>
        <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); }} />
        <button className="primary" disabled={busy} onClick={() => fileRef.current?.click()}>{busy ? 'Reading…' : 'Upload GSTR-2B (JSON)'}</button>
      </>}>
        <ErrorBox error={err} />
        {periods && periods.length === 0 && <p className="muted">Download GSTR-2B as JSON from the portal (Returns → GSTR-2B → Download), then upload it here. Each supplier invoice in it is matched to your purchases by GSTIN and bill number.</p>}
        {periods && periods.length > 0 && (
          <label>Period<select value={pick} onChange={(e) => setPick(e.target.value)}>{periods.map((p) => <option key={p.rtnprd} value={p.rtnprd}>{p.rtnprd.slice(0, 2)}/{p.rtnprd.slice(2)} · uploaded {fmtDate(p.uploadedAt.slice(0, 10))}</option>)}</select></label>
        )}
      </Panel>
      {res && <>
        <section className="tiles" aria-label="Matching">
          <Stat label="Matched" value={s.matched} note={`of ${s.twoBDocs} in 2B`} />
          <Stat label="Amounts differ" value={s.different} warn={s.different > 0} />
          <Stat label="In 2B, not in your books" value={s.missing} note={s.missing ? `₹${inr(s.missingTaxMinor)} tax` : undefined} warn={s.missing > 0} />
          <Stat label="Credit at risk" value={`₹${inr(s.atRiskItcMinor)}`} note={`${s.notIn2b} purchase${s.notIn2b === 1 ? '' : 's'} not in 2B`} bad={BigInt(s.atRiskItcMinor) > 0n} />
        </section>
        {res.different.length > 0 && (
          <Panel title="Amounts differ" wide>
            <table className="list"><thead><tr><th>Supplier</th><th>Bill</th><th>Your entry</th><th className="num">Taxable (books / 2B) ₹</th><th className="num">Tax (books / 2B) ₹</th><th>Differs in</th></tr></thead>
              <tbody>{res.different.map((r: { twoB: TwoBDoc; books: BookDoc; diffs: string[] }, i: number) => (
                <tr key={i}><td>{r.books.supplier}</td><td>{r.twoB.number}</td>
                  <td><button className="link" onClick={() => app.go({ screen: 'voucher-view', params: { id: r.books.id } })}>{r.books.voucherNo}</button></td>
                  <td className="num">{inr(r.books.taxableMinor)} / {inr(r.twoB.taxableMinor)}</td><td className="num">{inr(r.books.taxMinor)} / {inr(r.twoB.taxMinor)}</td><td>{r.diffs.join(', ')}</td></tr>
              ))}</tbody></table>
          </Panel>
        )}
        {res.missing.length > 0 && (
          <Panel title="In GSTR-2B but not in your books" wide>
            <p className="muted small">Book these purchases (with the supplier's bill number) to claim the credit, or ask the supplier if they are not yours.</p>
            <table className="list"><thead><tr><th>Supplier</th><th>GSTIN</th><th>Bill</th><th>Date</th><th className="num">Value ₹</th><th className="num">Tax ₹</th><th>Credit</th></tr></thead>
              <tbody>{res.missing.map((d: TwoBDoc & { reasonText: string | null }, i: number) => (
                <tr key={i}><td>{d.supplier}</td><td className="mono">{d.ctin}</td><td>{d.number}{d.kind !== 'INVOICE' && <span className="tag">{d.kind === 'CREDIT_NOTE' ? 'credit note' : 'debit note'}</span>}</td>
                  <td className="nowrap">{d.date ? fmtDate(d.date) : ''}</td><td className="num">{inr(d.valueMinor)}</td><td className="num">{inr(d.taxMinor)}</td>
                  <td className={d.itcAvailable ? '' : 'bad small'}>{d.itcAvailable ? 'available' : d.reasonText}</td></tr>
              ))}</tbody></table>
          </Panel>
        )}
        {res.notIn2b.length > 0 && (
          <Panel title="In your books but not in GSTR-2B: credit at risk" wide>
            <p className="muted small">The supplier has not reported these yet. Credit can be claimed only once they appear in your GSTR-2B: remind the supplier to file.</p>
            <table className="list"><thead><tr><th>Supplier</th><th>Bill</th><th>Your entry</th><th>Date</th><th className="num">Input credit ₹</th></tr></thead>
              <tbody>{res.notIn2b.map((b: BookDoc) => (
                <tr key={b.id}><td>{b.supplier}</td><td>{b.ref ?? <span className="muted">no bill number</span>}</td>
                  <td><button className="link" onClick={() => app.go({ screen: 'voucher-view', params: { id: b.id } })}>{b.voucherNo}</button></td>
                  <td className="nowrap">{fmtDate(b.date)}</td><td className="num">{inr(b.itcMinor)}</td></tr>
              ))}</tbody></table>
          </Panel>
        )}
        {res.matched.length > 0 && (
          <Panel title={`Matched (${res.matched.length})`} wide>
            <table className="list"><thead><tr><th>Supplier</th><th>Bill</th><th>Your entry</th><th className="num">Tax ₹</th><th>Note</th></tr></thead>
              <tbody>{res.matched.map((r: { twoB: TwoBDoc; books: BookDoc; diffs: string[] }, i: number) => (
                <tr key={i}><td>{r.books.supplier}</td><td>{r.twoB.number}</td>
                  <td><button className="link" onClick={() => app.go({ screen: 'voucher-view', params: { id: r.books.id } })}>{r.books.voucherNo}</button></td>
                  <td className="num">{inr(r.twoB.taxMinor)}</td><td className="muted small">{r.diffs.includes('date') ? 'dates differ' : ''}{!r.twoB.itcAvailable ? ' credit not available' : ''}</td></tr>
              ))}</tbody></table>
          </Panel>
        )}
      </>}
    </>
  );
}
