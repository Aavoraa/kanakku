import { useRef, useState } from 'react';
import { api, c, ApiError } from '../api';
import { useApp } from '../state';
import { ErrorBox, Panel } from './ui';
import { inr } from '../format';

/** A filed return or challan kept as proof on a compliance item. */
export interface Filing { id: string; key: string | null; fileName: string; mime: string; sizeBytes: number; createdAt: string; read: { summary?: string } | null }
interface Candidate { key: string; title: string; periodLabel: string; status: string }
interface UploadResult {
  fileName: string;
  error?: { code: string; message: string };
  filing?: Filing;
  read?: { form: string; summary: string; reference: string | null; filed_on: string | null } | null;
  matched?: { key: string; title: string; periodLabel: string } | null;
  markedDone?: boolean; alreadyDone?: boolean;
  check?: { returnMinor: string; booksMinor: string; differenceMinor: string } | null;
  candidates?: Candidate[];
}

const fileUrl = (id: string) => c(`/compliance/filings/${id}/file`);
const asText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));

/** Links to the proof files of one item (open in a new tab). */
export function FilingLinks({ files }: { files: Filing[] }) {
  if (!files.length) return null;
  return (
    <div className="filing-links">
      {files.map((f) => <a key={f.id} href={fileUrl(f.id)} target="_blank" rel="noreferrer" title={f.read?.summary ?? f.fileName}>📎 {f.fileName}</a>)}
    </div>
  );
}

/** "Attach": adds a proof file to one item as is (no AI). */
export function AttachFiling({ itemKey, onDone }: { itemKey: string; onDone: () => Promise<void> }) {
  const app = useApp();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const send = async (file?: File) => {
    if (!file) return;
    setBusy(true);
    const fd = new FormData();
    fd.append('key', itemKey);
    fd.append('file', file, file.name);
    try {
      const [r] = await api.post<UploadResult[]>(c('/compliance/filings'), fd);
      if (r?.error) app.toast(r.error.message, 'error'); else { app.toast(`Attached ${file.name}`); await onDone(); }
    } catch (e) { app.toast(asText(e), 'error'); } finally { setBusy(false); if (input.current) input.current.value = ''; }
  };
  return (
    <>
      <input ref={input} type="file" hidden accept="application/pdf,image/jpeg,image/png,image/webp" onChange={(e) => void send(e.target.files?.[0])} />
      <button disabled={busy} onClick={() => input.current?.click()} title="Attach the filed copy, acknowledgement or challan">{busy ? 'Attaching…' : 'Attach proof'}</button>
    </>
  );
}

/**
 * "Upload filed returns": one or many filed returns, acknowledgements or challans. Each is read by AI, matched to its
 * calendar item and marked done; anything that does not match waits here for the user to pick its item.
 */
export function UploadFilings({ onDone }: { onDone: () => Promise<void> }) {
  const app = useApp();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<UploadResult[] | null>(null);
  const [err, setErr] = useState<{ message: string } | null>(null);
  const send = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true); setErr(null);
    const all: UploadResult[] = [];
    // One file per request: each is read by the AI, which takes a few seconds, and progress shows as they land.
    for (const f of Array.from(files)) {
      const fd = new FormData();
      fd.append('file', f, f.name);
      try { all.push(...await api.post<UploadResult[]>(c('/compliance/filings'), fd)); }
      catch (e) { all.push({ fileName: f.name, error: { code: 'HTTP', message: asText(e) } }); }
      setResults([...all]);
    }
    setBusy(false);
    if (input.current) input.current.value = '';
    const done = all.filter((r) => r.markedDone).length;
    if (done) app.toast(`${done} return${done === 1 ? '' : 's'} marked done from the uploaded files`);
    await onDone();
  };
  return (
    <>
      <input ref={input} type="file" hidden multiple accept="application/pdf,image/jpeg,image/png,image/webp" onChange={(e) => void send(e.target.files)} />
      <button className="primary" disabled={busy} onClick={() => input.current?.click()}>{busy ? 'Reading the returns…' : 'Upload filed returns'}</button>
      {(results || err) && (
        <div className="filing-results">
          <Panel title="Uploaded returns" action={<button className="link" onClick={() => setResults(null)}>Close</button>}>
            <ErrorBox error={err} />
            {results?.map((r, i) => <ResultRow key={i} r={r} onDone={onDone} />)}
            {busy && <p className="muted small">Reading the next file…</p>}
          </Panel>
        </div>
      )}
    </>
  );
}

function ResultRow({ r, onDone }: { r: UploadResult; onDone: () => Promise<void> }) {
  const app = useApp();
  const [pick, setPick] = useState(r.candidates?.[0]?.key ?? '');
  const [attached, setAttached] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const attach = async () => {
    if (!r.filing || !pick) return;
    setBusy(true);
    try {
      const a = await api.post<{ markedDone: boolean }>(c(`/compliance/filings/${r.filing.id}/attach`), { key: pick, markDone: true });
      setAttached(r.candidates?.find((x) => x.key === pick)?.title ?? pick);
      app.toast(a.markedDone ? 'Attached and marked done' : 'Attached');
      await onDone();
    } catch (e) { app.toast(asText(e), 'error'); } finally { setBusy(false); }
  };
  const diff = r.check ? BigInt(r.check.differenceMinor) : 0n;
  return (
    <div className="filing-result">
      <div className="inv-strong">{r.fileName}</div>
      {r.error ? <div className="bad small">{r.error.message}</div> : <>
        {r.read?.summary && <div className="muted small">Read as: {r.read.summary}{r.read.reference ? ` · ${r.read.reference}` : ''}</div>}
        {r.matched ? (
          <div className="small">
            {r.markedDone ? <span className="ok">✓ Marked done:</span> : r.alreadyDone ? <span>Already marked done; file attached to</span> : <span>Attached to</span>}
            {' '}{r.matched.title} · {r.matched.periodLabel}
          </div>
        ) : attached ? <div className="small ok">✓ Attached to {attached}</div> : (
          <div className="filing-pick">
            <span className="small warn-text">No matching return on the calendar.</span>
            {r.candidates?.length ? <>
              <select value={pick} onChange={(e) => setPick(e.target.value)} aria-label="Return this file belongs to">
                {r.candidates.map((x) => <option key={x.key} value={x.key}>{x.title} · {x.periodLabel}{x.status === 'DONE' ? ' (done)' : ''}</option>)}
              </select>
              <button disabled={busy} onClick={() => void attach()}>Attach and mark done</button>
            </> : <span className="muted small"> Use Earlier / Later to find the period, then Attach proof on its row.</span>}
          </div>
        )}
        {r.check && (
          <div className={`small ${diff === 0n ? 'ok' : 'warn-text'}`}>
            GSTR-3B tax ₹{inr(r.check.returnMinor)} · in your books ₹{inr(r.check.booksMinor)}
            {diff !== 0n && <> · difference ₹{inr(diff < 0n ? -diff : diff)} {diff > 0n ? '(more on the return)' : '(more in the books)'}</>}
            {diff === 0n && ' · matches'}
          </div>
        )}
      </>}
    </div>
  );
}
