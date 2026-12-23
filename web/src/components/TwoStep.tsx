import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../api';
import { useApp } from '../state';
import { ErrorBox, Panel } from './ui';
import { fmtDate } from '../format';
import { qrMatrix, qrSvgPath } from '../qr';

type Err = { message: string } | null;
const asErr = (e: unknown): Err => ({ message: e instanceof ApiError ? e.message : String(e) });
interface Status { enabled: boolean; enabledAt: string | null; backupCodesLeft: number }

type Stage =
  | { k: 'idle' }
  | { k: 'password' }                                   // turning on: confirm the password first
  | { k: 'scan'; secret: string; uri: string }          // turning on: scan, then type the first code
  | { k: 'codes'; codes: string[]; fresh: boolean }     // ten backup codes, shown once
  | { k: 'renew' }                                      // new backup codes: password
  | { k: 'off' };                                       // turning off: password and a code

/** My profile → Two-step sign-in: a code from an authenticator app after the password. */
export function TwoStepPanel() {
  const app = useApp();
  const [status, setStatus] = useState<Status | null>(null);
  const [stage, setStage] = useState<Stage>({ k: 'idle' });
  const load = useCallback(() => api.get<Status>('/api/v1/account/two-step').then(setStatus).catch(() => setStatus(null)), []);
  useEffect(() => { void load(); }, [load]);
  const done = (msg: string) => { setStage({ k: 'idle' }); void load(); app.toast(msg); };

  return (
    <Panel title="Two-step sign-in" wide>
      {stage.k === 'codes' ? <BackupCodes codes={stage.codes} fresh={stage.fresh} onDone={() => done(stage.fresh ? 'Two-step sign-in is on' : 'New backup codes are ready; the old ones no longer work')} />
        : stage.k === 'password' ? <PasswordStep label="Continue" onCancel={() => setStage({ k: 'idle' })}
          run={async (password) => { const r = await api.post<{ secret: string; uri: string }>('/api/v1/account/two-step/setup', { password }); setStage({ k: 'scan', ...r }); }} />
        : stage.k === 'scan' ? <ScanStep secret={stage.secret} uri={stage.uri} onCancel={() => setStage({ k: 'idle' })}
          onConfirmed={(codes, signedOut) => { setStage({ k: 'codes', codes, fresh: true }); if (signedOut) app.toast(`Signed out ${signedOut} other browser${signedOut === 1 ? '' : 's'}: they sign in again with a code`, 'info'); }} />
        : stage.k === 'renew' ? <PasswordStep label="Make new codes" onCancel={() => setStage({ k: 'idle' })}
          run={async (password) => { const r = await api.post<{ backupCodes: string[] }>('/api/v1/account/two-step/backup-codes', { password }); setStage({ k: 'codes', codes: r.backupCodes, fresh: false }); }} />
        : stage.k === 'off' ? <TurnOff onCancel={() => setStage({ k: 'idle' })} onDone={() => done('Two-step sign-in is off')} />
        : !status ? <p className="muted">Loading…</p>
        : status.enabled ? (
          <>
            <p className="two-step-state on"><span className="pill matched">On</span> since {status.enabledAt ? fmtDate(status.enabledAt) : '—'}.
              After your password, Kannaku AI asks for the 6-digit code from your authenticator app.</p>
            <p className={status.backupCodesLeft <= 2 ? 'warn small' : 'muted small'}>
              {status.backupCodesLeft} backup code{status.backupCodesLeft === 1 ? '' : 's'} left, for when your phone is not with you.
              {status.backupCodesLeft <= 2 && ' Make new ones now.'}</p>
            <div className="form-actions start">
              <button onClick={() => setStage({ k: 'renew' })}>New backup codes</button>
              <button className="danger" onClick={() => setStage({ k: 'off' })}>Turn off</button>
            </div>
          </>
        ) : (
          <>
            <p>Protects your books if your password is ever guessed or leaked: after the password, Kannaku AI also asks for a
              6-digit code that only your phone can make. It changes every 30 seconds.</p>
            <p className="muted small">You need an authenticator app on your phone, such as Google Authenticator, Microsoft
              Authenticator or 2FAS (free in the app stores).</p>
            <div className="form-actions start"><button className="primary" onClick={() => setStage({ k: 'password' })}>Turn on two-step sign-in</button></div>
          </>
        )}
    </Panel>
  );
}

function PasswordStep({ label, run, onCancel }: { label: string; run: (password: string) => Promise<void>; onCancel: () => void }) {
  const [password, setPassword] = useState('');
  const [err, setErr] = useState<Err>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form className="form-grid narrow" onSubmit={async (e) => { e.preventDefault(); setBusy(true); try { await run(password); } catch (x) { setErr(asErr(x)); setBusy(false); } }}>
      <label className="span-2">Your password, to confirm it is you
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" autoFocus />
      </label>
      <ErrorBox error={err} />
      <div className="form-actions"><button type="button" onClick={onCancel}>Cancel</button><button className="primary" type="submit" disabled={busy}>{busy ? 'Checking…' : label}</button></div>
    </form>
  );
}

function ScanStep({ secret, uri, onConfirmed, onCancel }: { secret: string; uri: string; onConfirmed: (codes: string[], signedOut: number) => void; onCancel: () => void }) {
  const qr = useMemo(() => qrSvgPath(qrMatrix(uri)), [uri]);
  const [code, setCode] = useState('');
  const [err, setErr] = useState<Err>(null);
  const [busy, setBusy] = useState(false);
  const grouped = secret.match(/.{1,4}/g)?.join(' ') ?? secret;
  const confirm = async () => {
    setBusy(true);
    try { const r = await api.post<{ backupCodes: string[]; signedOut: number }>('/api/v1/account/two-step/confirm', { code }); onConfirmed(r.backupCodes, r.signedOut); }
    catch (e) { setErr(asErr(e)); setCode(''); setBusy(false); }
  };
  return (
    <div className="two-step-setup">
      <ol className="two-step-steps">
        <li>Open your authenticator app and add an account (often a <strong>+</strong> button), then scan this code.</li>
        <li>The app shows <strong>Kannaku AI</strong> with a 6-digit code. Type it below.</li>
      </ol>
      <div className="two-step-scan">
        <svg className="qr" viewBox={`0 0 ${qr.size} ${qr.size}`} role="img" aria-label="QR code to add Kannaku AI to your authenticator app" shapeRendering="crispEdges">
          <rect width={qr.size} height={qr.size} fill="#fff" /><path d={qr.path} fill="#000" />
        </svg>
        <div className="two-step-key">
          <p className="muted small">Cannot scan? Choose "Enter a setup key" in the app and type this key (time-based):</p>
          <code className="setup-key">{grouped}</code>
          <form className="two-step-confirm" onSubmit={(e) => { e.preventDefault(); void confirm(); }}>
            <label>Code from the app
              <input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" placeholder="123456" required className="code-input" />
            </label>
            <ErrorBox error={err} />
            <div className="form-actions"><button type="button" onClick={onCancel}>Cancel</button><button className="primary" type="submit" disabled={busy || code.length !== 6}>{busy ? 'Checking…' : 'Turn on'}</button></div>
          </form>
        </div>
      </div>
    </div>
  );
}

function BackupCodes({ codes, fresh, onDone }: { codes: string[]; fresh: boolean; onDone: () => void }) {
  const app = useApp();
  const [saved, setSaved] = useState(false);
  const text = `Kannaku AI backup codes for ${app.user.email}\nEach code works once, in place of the code from your phone.\n\n${codes.join('\n')}\n`;
  const download = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    a.download = 'kannaku-backup-codes.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    setSaved(true);
  };
  const copy = async () => { try { await navigator.clipboard.writeText(text); app.toast('Copied'); setSaved(true); } catch { app.toast('Could not copy: select the codes and copy them', 'error'); } };
  return (
    <div className="backup-codes">
      <p className="warn small"><strong>{fresh ? 'Two-step sign-in is on. ' : ''}Save these backup codes now: they are shown only once.</strong> If your
        phone is lost or changed, each one signs you in once instead of the app's code. Keep them somewhere safe, away from this computer.</p>
      <ol className="code-list">{codes.map((c) => <li key={c}><code>{c}</code></li>)}</ol>
      <div className="form-actions start">
        <button onClick={download}>Download as a text file</button>
        <button onClick={() => void copy()}>Copy</button>
        <label className="check"><input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I have saved them</label>
        <button className="primary" disabled={!saved} onClick={onDone}>Done</button>
      </div>
    </div>
  );
}

function TurnOff({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [err, setErr] = useState<Err>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form className="form-grid narrow" onSubmit={async (e) => {
      e.preventDefault(); setBusy(true);
      try { await api.post('/api/v1/account/two-step/disable', { password, code }); onDone(); } catch (x) { setErr(asErr(x)); setBusy(false); }
    }}>
      <p className="span-2 muted small">Without it, your password alone opens your books. To turn it off, confirm with your password and a code.</p>
      <label>Your password<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" autoFocus /></label>
      <label>Code from the app, or a backup code<input value={code} onChange={(e) => setCode(e.target.value)} required autoComplete="one-time-code" className="code-input" /></label>
      <ErrorBox error={err} />
      <div className="form-actions"><button type="button" onClick={onCancel}>Cancel</button><button className="danger" type="submit" disabled={busy}>{busy ? 'Turning off…' : 'Turn off two-step sign-in'}</button></div>
    </form>
  );
}
