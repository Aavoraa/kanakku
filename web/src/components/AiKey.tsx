import { useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../api';
import { useApp } from '../state';
import { ErrorBox, Modal } from './ui';
import { AiDataNotice } from './Privacy';

interface Provider { id: string; label: string; keysUrl: string | null; readsPdf: boolean }
interface KeyStatus {
  enabled: boolean; model: string; fallbacks?: string[]; provider?: string; providerLabel?: string; baseUrl?: string | null;
  hint: string | null; source: 'app' | 'environment' | null; canChange?: boolean; setIn?: string | null;
  models?: string[]; providers?: Provider[];
}

/** The same prefixes the server uses (ai/providers.ts), so the dialog can say which service a key is for. */
const DETECT: [RegExp, string][] = [
  [/^sk-ant-/, 'anthropic'], [/^sk-or-/, 'openrouter'], [/^sk-(proj|svcacct|admin)-|^sk-[A-Za-z0-9]{40,}$/, 'openai'],
  [/^sk-[a-f0-9]{32}$/, 'deepseek'], [/^AIza[0-9A-Za-z_-]{30,}$/, 'gemini'], [/^gsk_/, 'groq'], [/^xai-/, 'xai'],
];

/** Enter, replace or remove the AI service's API key. The server checks it with that service before saving. */
export function AiKeyDialog({ onClose }: { onClose: () => void }) {
  const app = useApp();
  const [st, setSt] = useState<KeyStatus | null>(null);
  const [key, setKey] = useState('');
  const [provider, setProvider] = useState('auto');
  const [model, setModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<{ message: string } | null>(null);
  // The key serves every company on this computer, so only the administrator (the first account) changes it.
  const [canChange, setCanChange] = useState(false);

  useEffect(() => { void api.get<KeyStatus>('/api/v1/settings/ai-key').then((s) => { setSt(s); setCanChange(Boolean(s.canChange)); }).catch(() => {}); }, []);

  const providers = st?.providers ?? [];
  const detected = useMemo(() => DETECT.find(([re]) => re.test(key.trim()))?.[1] ?? null, [key]);
  const effective = provider === 'auto' ? detected : provider;
  const chosen = providers.find((p) => p.id === effective) ?? null;
  // Models the saved key can use, offered when the same service is chosen again.
  const knownModels = st?.provider === effective ? st?.models ?? [] : [];

  const fail = (e: unknown) => setErr({ message: e instanceof ApiError ? e.message : String(e) });
  const save = async () => {
    if (!key.trim() || busy) return;
    setBusy(true); setErr(null);
    try {
      const s = await api.put<KeyStatus>('/api/v1/settings/ai-key', { apiKey: key.trim(), provider, model: model.trim(), baseUrl: baseUrl.trim() });
      setSt(s);
      setKey('');
      await app.refreshStatus();
      app.toast(`AI is on with ${s.providerLabel ?? 'your AI service'} (model ${s.model})`);
      onClose();
    } catch (e) { fail(e); } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!window.confirm('Remove the API key? Bill reading from PDFs and photos, and voice, will stop until a key is added again.')) return;
    setBusy(true); setErr(null);
    try {
      setSt(await api.delete<KeyStatus>('/api/v1/settings/ai-key'));
      await app.refreshStatus();
      app.toast('API key removed; AI is off', 'info');
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  return (
    <Modal title="AI" onClose={onClose}>
      <div className="ai-key">
        {st?.enabled
          ? <p className="ok">AI is on with {st.providerLabel ?? 'Anthropic'}{st.hint ? `, key ${st.hint}` : ''} (model {st.model}
              {st.fallbacks?.length ? `; if it is busy or unavailable: ${st.fallbacks.join(', ')}` : ''}).</p>
          : <p>AI reads PDF and photo bills, invoices, bank statements and free-form workings, and understands voice. Excel and CSV files work without it.
              Use a key from any of: Anthropic (Claude), OpenAI (ChatGPT), Google Gemini, Groq, OpenRouter, DeepSeek, Qwen (Alibaba Cloud), xAI (Grok), Mistral, or a local
              OpenAI-compatible server such as Ollama.</p>}

        {st?.setIn ? (
          // On Vercel the key is a project setting, not something the app can save.
          <p className="muted">{st.setIn}</p>
        ) : st?.source === 'environment' ? (
          <p className="muted">This key is set in the computer's environment variables, so it is changed there, not here.</p>
        ) : !canChange ? (
          <p className="muted">Only the administrator ({app.status.private ? "the first email on the private site's list" : 'the first account created on this computer'}) can change the API key.</p>
        ) : (
          <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <label>AI service
              <select value={provider} onChange={(e) => { setProvider(e.target.value); setModel(''); }}>
                <option value="auto">Recognise from the key{provider === 'auto' && detected ? ` (${providers.find((p) => p.id === detected)?.label ?? detected})` : ''}</option>
                {providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
              </select>
            </label>

            <label>{st?.enabled ? 'New API key' : 'API key'}
              <span className="key-input">
                <input type={show ? 'text' : 'password'} value={key} onChange={(e) => setKey(e.target.value)} placeholder="sk-…, AIza…, gsk_…"
                  autoComplete="off" spellCheck={false} autoFocus />
                <button type="button" className="ghost" onClick={() => setShow((v) => !v)}>{show ? 'Hide' : 'Show'}</button>
              </span>
            </label>
            {provider === 'auto' && key.trim().length > 8 && !detected && (
              <p className="muted small">This key's service can't be recognised from it. Choose the service in the list above.</p>
            )}

            {effective === 'compatible' && (
              <label>Service address (OpenAI-compatible)
                <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="http://localhost:11434/v1" spellCheck={false} />
              </label>
            )}

            <label>Model <span className="muted small">(optional: leave empty to use the service's best available model)</span>
              <input value={model} onChange={(e) => setModel(e.target.value)} list="ai-models" spellCheck={false}
                placeholder={effective === 'anthropic' ? 'claude-opus-5-5' : 'Automatic: the best model that answers on this key'} />
              <datalist id="ai-models">{knownModels.map((m) => <option key={m} value={m} />)}</datalist>
            </label>

            <p className="muted small">
              {chosen?.keysUrl
                ? <>Create a key at <a href={chosen.keysUrl} target="_blank" rel="noreferrer">{new URL(chosen.keysUrl).host}</a>. </>
                : null}
              The key is checked with the service, then saved in the <code>.env</code> file in the project folder on this computer. The browser never gets it back.
              {chosen && !chosen.readsPdf && <> <strong>{chosen.label} can't read PDF files</strong>: upload bills as photos or screenshots, or use Anthropic, OpenAI, Gemini or OpenRouter for PDFs.</>}
            </p>
            <AiDataNotice />
            <ErrorBox error={err} />
            <div className="form-actions">
              {st?.enabled && st.source === 'app' && <button type="button" className="danger" onClick={() => void remove()} disabled={busy}>Remove key</button>}
              <button type="submit" className="primary" disabled={busy || !key.trim()}>{busy ? 'Checking the key and models (up to a minute)…' : st?.enabled ? 'Replace key' : 'Turn AI on'}</button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
