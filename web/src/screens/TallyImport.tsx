import { useEffect, useRef, useState } from 'react';
import { c } from '../api';
import { useApp } from '../state';
import { ErrorBox, Panel, ScreenHead, Stat } from '../components/ui';
import { fmtDate } from '../format';

interface Preview {
  groups: number; ledgers: number; newLedgers: number; units: number; items: number; vouchers: number; cancelled: number;
  from: string | null; to: string | null; byType: Record<string, number>; beforeBooks: number; booksFrom: string; inLockedPeriod: number;
  missingLedgers: string[]; missingCount: number;
}
interface Result { groups: number; ledgers: number; parties: number; items: number; units: number; openings: number; posted: number; alreadyIn: number; skipped: { reason: string; count: number; examples: string[] }[] }

async function send(url: string, file: File, fields: Record<string, string> = {}) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append('file', file);
  const r = await fetch(url, { method: 'POST', body: fd });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(j?.message ?? `Failed (${r.status})`);
  return j;
}

/** Import from Tally: masters and vouchers from Tally's XML export. */
export function TallyImport() {
  const app = useApp();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [withVouchers, setWithVouchers] = useState(true);
  const [job, setJob] = useState<{ id: string; done: number; total: number } | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [err, setErr] = useState<{ message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const pick = async (f: File) => {
    setFile(f); setPreview(null); setResult(null); setErr(null); setBusy(true);
    try { setPreview(await send(c('/tally/preview'), f)); } catch (e) { setErr({ message: (e as Error).message }); } finally { setBusy(false); }
  };
  const start = async () => {
    if (!file) return;
    setErr(null); setBusy(true);
    try { const r = await send(c('/tally/import'), file, { vouchers: String(withVouchers) }); setJob({ id: r.jobId, done: 0, total: preview?.vouchers ?? 0 }); }
    catch (e) { setErr({ message: (e as Error).message }); setBusy(false); }
  };
  useEffect(() => {
    if (!job) return;
    const t = setInterval(async () => {
      const r = await fetch(c(`/tally/jobs/${job.id}`)).then((x) => x.json()).catch(() => null);
      if (!r) return;
      if (r.status === 'RUNNING') setJob((j) => (j ? { ...j, done: r.done, total: r.total || j.total } : j));
      else {
        clearInterval(t); setJob(null); setBusy(false);
        if (r.status === 'DONE') { setResult(r.result); app.bumpData(); void app.refreshMasters(); app.toast('Tally import finished'); }
        else setErr({ message: r.error ?? 'The import stopped' });
      }
    }, 1500);
    return () => clearInterval(t);
  }, [job?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div>
      <ScreenHead title="Import from Tally" sub="Masters and vouchers from Tally's XML export" />
      <Panel title="1. Export from Tally">
        <ol className="two-step-steps">
          <li>In Tally, open the company and go to <strong>Display → List of Accounts</strong>, then <strong>Export</strong> (Alt+E) with format <strong>XML (Data Interchange)</strong>. This brings groups, ledgers, parties with GSTIN, units and stock items.</li>
          <li>For entries, open <strong>Display → Day Book</strong>, set the period (F2), then <strong>Export</strong> as XML.</li>
          <li>Upload the masters file first, then the Day Book file. Uploading a file again never doubles anything.</li>
        </ol>
        <input ref={input} type="file" accept=".xml,text/xml,application/xml" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void pick(f); e.target.value = ''; }} />
        <div className="form-actions start"><button className="primary" disabled={busy} onClick={() => input.current?.click()}>{busy && !job ? 'Reading…' : 'Choose the Tally XML file'}</button>{file && <span className="muted small">{file.name}</span>}</div>
        <ErrorBox error={err} />
      </Panel>

      {preview && !result && (
        <Panel title="2. What is in the file" wide>
          <section className="tiles" aria-label="Contents">
            <Stat label="Ledgers" value={preview.ledgers} note={`${preview.newLedgers} new here`} />
            <Stat label="Stock items" value={preview.items} />
            <Stat label="Vouchers" value={preview.vouchers} note={preview.from ? `${fmtDate(preview.from)} to ${fmtDate(preview.to!)}` : undefined} />
            <Stat label="Groups" value={preview.groups} />
          </section>
          {Object.keys(preview.byType).length > 0 && <p className="muted small">{Object.entries(preview.byType).map(([k, v]) => `${k}: ${v}`).join(' · ')}{preview.cancelled ? ` · ${preview.cancelled} cancelled (left out)` : ''}</p>}
          <ul className="issues">
            {preview.beforeBooks > 0 && <li className="warning"><strong>Check:</strong> {preview.beforeBooks} voucher{preview.beforeBooks === 1 ? ' is' : 's are'} dated before this company's books start ({fmtDate(preview.booksFrom)}) and will be left out. For older years, change "Books from" in Company settings, or import into a separate company for those years.</li>}
            {preview.inLockedPeriod > 0 && <li className="warning"><strong>Check:</strong> {preview.inLockedPeriod} voucher{preview.inLockedPeriod === 1 ? ' falls' : 's fall'} in the locked period and will be left out.</li>}
            {preview.missingCount > 0 && <li className="error"><strong>Fix:</strong> {preview.missingCount} ledger{preview.missingCount === 1 ? ' is' : 's are'} used by vouchers but not in this file or company ({preview.missingLedgers.slice(0, 5).join(', ')}{preview.missingCount > 5 ? '…' : ''}). Import the List of Accounts first; those vouchers are otherwise left out.</li>}
            <li className="info"><strong>Note:</strong> Vouchers come in with every amount, ledger, date, narration and bill reference (so balances and reports match Tally), as Payment, Receipt, Contra or Journal entries. Item quantities and GST invoice details are not carried over: GST returns for those periods are taken as already filed. Tally's voucher number is kept in the narration.</li>
          </ul>
          <label className="check"><input type="checkbox" checked={withVouchers} onChange={(e) => setWithVouchers(e.target.checked)} /> Import the vouchers too (untick for masters only)</label>
          <div className="form-actions start"><button className="primary" disabled={busy} onClick={() => void start()}>{job ? `Importing… ${job.done} of ${job.total}` : 'Import'}</button></div>
          {job && job.total > 0 && <progress className="import-progress" max={job.total} value={job.done} />}
        </Panel>
      )}

      {result && (
        <Panel title="Done" wide>
          <section className="tiles" aria-label="Imported">
            <Stat label="Ledgers added" value={result.ledgers + result.parties} note={`${result.parties} parties, ${result.groups} groups`} />
            <Stat label="Stock items added" value={result.items} note={result.units ? `${result.units} units` : undefined} />
            <Stat label="Opening balances set" value={result.openings} />
            <Stat label="Vouchers posted" value={result.posted} note={result.alreadyIn ? `${result.alreadyIn} were already in` : undefined} />
          </section>
          {result.skipped.length > 0 && (
            <ul className="issues">{result.skipped.map((s) => (
              <li key={s.reason} className="warning"><strong>{s.count} left out:</strong> {s.reason}.{s.examples.length > 0 && <div className="muted small">{s.examples.join(' · ')}</div>}</li>
            ))}</ul>
          )}
          <div className="form-actions start">
            <button onClick={() => app.go({ screen: 'tb' })}>Check the Trial Balance</button>
            <button onClick={() => { setResult(null); setPreview(null); setFile(null); }}>Import another file</button>
          </div>
        </Panel>
      )}
    </div>
  );
}
