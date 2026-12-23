import fs from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { aiApiKey, config } from '../config';
import { AppError } from '../lib/errors';
import { resetClient } from './anthropic';
import { detectProvider, providerById, PROVIDERS, rankModels, type ProviderDef } from './providers';

/**
 * The AI service and its API key, set from the app (top bar → AI). Any service in ai/providers.ts works:
 * the key is checked with that service, then saved to .env in the project folder so it survives restarts,
 * and takes effect at once. The browser only ever sees the last four characters.
 *
 * Anthropic keeps its key in ANTHROPIC_API_KEY; every other service uses LEDGERAI_PROVIDER,
 * LEDGERAI_API_KEY, LEDGERAI_MODEL and (for "Other") LEDGERAI_BASE_URL.
 */

/** Keys are a single token: no spaces, quotes or line breaks can reach .env. */
const KEY_RE = /^[A-Za-z0-9_\-.:+/=]{8,400}$/;
const MODEL_RE = /^[A-Za-z0-9._:/@-]{1,200}$/;
const URL_RE = /^https?:\/\/[^\s'"`<>]+$/;
const ANTHROPIC_DEFAULT = 'claude-opus-5-5';

/** Models the last checked key could use, for the model list in the dialog. */
let lastModels: string[] = [];

function envFileValue(name: string): string | null {
  try {
    const m = fs.readFileSync(config.envFile, 'utf8').match(new RegExp(`^${name}=(.*)$`, 'm'));
    return m?.[1].trim() || null;
  } catch { return null; }
}

const current = (): ProviderDef => providerById(config.aiProvider) ?? providerById('anthropic')!;

export function aiKeyStatus() {
  const p = current();
  const key = p.id === 'anthropic' ? process.env.ANTHROPIC_API_KEY || null : process.env.LEDGERAI_API_KEY || null;
  const envName = p.id === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'LEDGERAI_API_KEY';
  return {
    enabled: config.aiEnabled,
    model: config.model,
    fallbacks: config.aiFallbacks,
    provider: p.id,
    providerLabel: p.label,
    baseUrl: p.id === 'compatible' ? config.aiBaseUrl : null,
    hint: key ? `…${key.slice(-4)}` : null,
    // A key from the shell environment (not .env) can't be changed from the app.
    source: key ? (envFileValue(envName) === key ? 'app' : 'environment')
      : p.id === 'anthropic' && process.env.ANTHROPIC_AUTH_TOKEN ? 'environment' : null,
    models: lastModels,
    providers: PROVIDERS.map(({ id, label, keysUrl, readsPdf }) => ({ id, label, keysUrl: keysUrl ?? null, readsPdf })),
  };
}

/** Sets (string) or removes (null) lines in .env, keeping every other line. */
function updateEnv(changes: Record<string, string | null>) {
  let lines: string[] = [];
  try { lines = fs.readFileSync(config.envFile, 'utf8').split(/\r?\n/); } catch { /* no .env yet */ }
  for (const [name, value] of Object.entries(changes)) {
    const at = lines.findIndex((l) => l.startsWith(`${name}=`));
    if (value === null) { if (at >= 0) lines.splice(at, 1); continue; }
    if (at >= 0) lines[at] = `${name}=${value}`;
    else if (name === 'ANTHROPIC_API_KEY') lines.unshift(`${name}=${value}`);
    else {
      while (lines.length && lines[lines.length - 1] === '') lines.pop();
      lines.push(`${name}=${value}`);
    }
  }
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  // Write a temporary file and rename it over .env, so a crash mid-write cannot leave .env half-written.
  const tmp = `${config.envFile}.tmp`;
  fs.writeFileSync(tmp, `${lines.join('\n')}\n`, { mode: 0o600 });
  fs.renameSync(tmp, config.envFile);
}

function setEnv(name: string, value: string | null) {
  if (value === null) delete process.env[name]; else process.env[name] = value;
}

class KeyCheckHttpError extends Error {
  constructor(public status: number, public detail: string) { super(detail); }
}

async function getJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const j = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      detail = String((typeof j.error === 'string' ? j.error : j.error?.message) ?? j.message ?? detail).slice(0, 200);
    } catch { /* keep the status */ }
    throw new KeyCheckHttpError(res.status, detail);
  }
  return JSON.parse(text);
}

/** Proves a key works and lists the models it can use. Listing models costs nothing. Replaced in tests. */
export const keyCheck = {
  run: async (key: string, p: ProviderDef = providerById('anthropic')!, baseUrl = ''): Promise<string[] | void> => {
    if (p.kind === 'anthropic') {
      const page = await new Anthropic({ apiKey: key, authToken: null, maxRetries: 1, timeout: 20_000 }).models.list({ limit: 100 });
      return page.data.map((m) => m.id);
    }
    if (p.kind === 'gemini') {
      const j = await getJson('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', { 'x-goog-api-key': key }) as
        { models?: { name: string; supportedGenerationMethods?: string[] }[] };
      return (j.models ?? []).filter((m) => m.supportedGenerationMethods?.includes('generateContent')).map((m) => m.name.replace(/^models\//, ''));
    }
    const base = (p.id === 'compatible' ? baseUrl : p.baseUrl ?? '').replace(/\/+$/, '');
    const auth = { authorization: `Bearer ${key}` };
    // OpenRouter lists models to anyone, so check the key itself first.
    if (p.id === 'openrouter') await getJson(`${base}/key`, auth);
    const j = await getJson(`${base}/models`, auth) as { data?: { id: string }[] };
    return (j.data ?? []).map((m) => m.id).sort();
  },
  /** Sends a tiny request to see whether `model` answers on this key right now. Replaced in tests. */
  probe: async (key: string, p: ProviderDef, baseUrl: string, model: string): Promise<ProbeResult> => {
    const req = p.kind === 'gemini'
      ? { url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, headers: { 'x-goog-api-key': key },
          body: { contents: [{ role: 'user', parts: [{ text: 'Reply with the word OK.' }] }], generationConfig: { maxOutputTokens: 256 } } }
      : { url: `${(p.id === 'compatible' ? baseUrl : p.baseUrl ?? '').replace(/\/+$/, '')}/chat/completions`, headers: { authorization: `Bearer ${key}` },
          body: { model, messages: [{ role: 'user', content: 'Reply with the word OK.' }], ...(p.id === 'openai' ? { max_completion_tokens: 256 } : { max_tokens: 256 }) } };
    try {
      const res = await fetch(req.url, { method: 'POST', headers: { 'content-type': 'application/json', ...req.headers }, body: JSON.stringify(req.body), signal: AbortSignal.timeout(45_000) });
      await res.text();
      if (res.ok) return 'ok';
      if (res.status === 404) return 'gone';
      if (res.status === 429) return 'quota';
      if (res.status === 401 || res.status === 403) return 'refused';
      if (res.status >= 500) return 'busy';
      return 'unsupported';
    } catch {
      return 'busy';
    }
  },
};

type ProbeResult = 'ok' | 'gone' | 'quota' | 'refused' | 'busy' | 'unsupported';
const PROBE_WORDS: Record<ProbeResult, string> = {
  ok: 'works', gone: 'not offered to this key', quota: 'no free quota (needs billing)', refused: 'not allowed for this key',
  busy: 'overloaded right now', unsupported: 'rejected the request',
};

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Body: { apiKey, provider?: id or "auto", model?, baseUrl? } (a bare key string also works). */
export async function setAiKey(input: unknown) {
  const b = (input && typeof input === 'object' ? input : { apiKey: input }) as Record<string, unknown>;
  const key = str(b.apiKey);
  const wanted = str(b.provider) || 'auto';
  const model = str(b.model);
  const baseUrl = str(b.baseUrl).replace(/\/+$/, '');

  if (!KEY_RE.test(key)) {
    throw new AppError('BAD_KEY', 400, 'That does not look like an API key. Paste the whole key, with no spaces (for example sk-…, AIza…, gsk_…).');
  }
  const p = wanted === 'auto' ? detectProvider(key) : providerById(wanted);
  if (!p) {
    throw new AppError('BAD_KEY', 400, wanted === 'auto'
      ? 'Could not tell which AI service this key is for. Choose the service in the list above the key.'
      : 'Unknown AI service.');
  }
  if (p.id === 'anthropic' && !key.startsWith('sk-ant-api')) {
    throw new AppError('BAD_KEY', 400, 'This is not an Anthropic API key: those start with sk-ant-api03-. Create one at console.anthropic.com → API keys.');
  }
  if (p.id === 'compatible' && !URL_RE.test(baseUrl)) {
    throw new AppError('BAD_KEY', 400, 'Enter the service\'s address, for example http://localhost:11434/v1 for Ollama.');
  }
  if (model && !MODEL_RE.test(model)) throw new AppError('BAD_KEY', 400, 'That model name has characters a model name cannot have.');

  let models: string[];
  try {
    models = (await keyCheck.run(key, p, baseUrl)) ?? [];
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new AppError('BAD_KEY', 400, 'Anthropic did not accept this key. Check it was copied in full, and that it has not been disabled.');
    if (e instanceof Anthropic.PermissionDeniedError) throw new AppError('BAD_KEY', 400, 'This key is not allowed to use the API. Check the key\'s workspace and billing in the Anthropic console.');
    if (e instanceof Anthropic.APIConnectionError) throw new AppError('NO_CONNECTION', 502, 'Could not reach Anthropic to check the key. Check the internet connection and try again.');
    if (e instanceof KeyCheckHttpError) {
      if ([400, 401, 403].includes(e.status)) throw new AppError('BAD_KEY', 400, `${p.label} did not accept this key (${e.detail}). Check it was copied in full and that the right service is chosen.`);
      throw new AppError('KEY_CHECK_FAILED', 502, `${p.label} could not check the key (${e.detail}). Try again in a moment.`);
    }
    if (e instanceof TypeError || (e as Error)?.name === 'TimeoutError') {
      throw new AppError('NO_CONNECTION', 502, `Could not reach ${p.label}${p.id === 'compatible' ? ` at ${baseUrl}` : ''} to check the key. Check the address and the internet connection.`);
    }
    throw new AppError('KEY_CHECK_FAILED', 502, `Could not check the key: ${e instanceof Error ? e.message : String(e)}`);
  }

  let chosen: string | null;
  let fallbacks: string[] = [];
  if (p.id === 'anthropic') {
    chosen = model || (config.aiProvider === 'anthropic' && config.model.startsWith('claude') ? config.model : ANTHROPIC_DEFAULT);
  } else {
    // Listed is not the same as usable (Google lists models closed to new users, and Pro models with no free
    // quota), so try the best candidates at once and keep the ones that answer, best first.
    const candidates = model ? [model] : rankModels(p, models).slice(0, 10);
    if (!candidates.length) throw new AppError('BAD_KEY', 400, `${p.label} did not list any models. Enter the model name to use.`);
    const results = await Promise.all(candidates.map(async (m) => ({ m, r: await keyCheck.probe(key, p, baseUrl, m) })));
    const working = results.filter((x) => x.r === 'ok').map((x) => x.m);
    const busy = results.filter((x) => x.r === 'busy').map((x) => x.m);
    const usable = [...working, ...busy];
    if (!usable.length) {
      const why = results.slice(0, 4).map((x) => `${x.m}: ${PROBE_WORDS[x.r]}`).join('; ');
      throw new AppError('BAD_KEY', 400, model
        ? `${p.label} won't run "${model}" on this key (${PROBE_WORDS[results[0].r]}). Leave Model empty to let the app pick one that works.`
        : `None of ${p.label}'s models answered on this key (${why}). If they need billing, turn billing on for this key or use another service.`);
    }
    chosen = usable[0];
    fallbacks = usable.slice(1, 4);
  }
  if (!chosen) throw new AppError('BAD_KEY', 400, `${p.label} did not list any models. Enter the model name to use.`);

  if (p.id === 'anthropic') {
    const modelLine = chosen === ANTHROPIC_DEFAULT ? null : chosen;
    updateEnv({
      ANTHROPIC_API_KEY: key,
      ...(envFileValue('LEDGERAI_PROVIDER') !== null ? { LEDGERAI_PROVIDER: null } : {}),
      ...(modelLine !== null || envFileValue('LEDGERAI_MODEL') !== null ? { LEDGERAI_MODEL: modelLine } : {}),
      ...(envFileValue('LEDGERAI_FALLBACK_MODELS') !== null ? { LEDGERAI_FALLBACK_MODELS: null } : {}),
    });
    setEnv('ANTHROPIC_API_KEY', key);
    setEnv('LEDGERAI_PROVIDER', null);
    setEnv('LEDGERAI_MODEL', modelLine);
    setEnv('LEDGERAI_FALLBACK_MODELS', null);
  } else {
    const changes = {
      LEDGERAI_PROVIDER: p.id, LEDGERAI_API_KEY: key, LEDGERAI_MODEL: chosen,
      LEDGERAI_FALLBACK_MODELS: fallbacks.length ? fallbacks.join(',') : null,
      LEDGERAI_BASE_URL: p.id === 'compatible' ? baseUrl : null,
    };
    updateEnv(changes);
    for (const [k, v] of Object.entries(changes)) setEnv(k, v);
  }
  config.aiProvider = p.id;
  config.aiBaseUrl = p.id === 'compatible' ? baseUrl : '';
  config.model = chosen;
  config.aiFallbacks = fallbacks;
  config.aiEnabled = true;
  lastModels = models.slice(0, 500);
  resetClient();
  return aiKeyStatus();
}

export function removeAiKey() {
  if (aiKeyStatus().source === 'environment') {
    throw new AppError('KEY_FROM_ENVIRONMENT', 409, 'This key comes from the computer\'s environment variables, not from the app. Remove it there and restart.');
  }
  if (config.aiProvider === 'anthropic') {
    updateEnv({ ANTHROPIC_API_KEY: '' });
    delete process.env.ANTHROPIC_API_KEY;
  } else {
    // Back to Anthropic (with its key, if one is still set).
    const changes = { LEDGERAI_PROVIDER: null, LEDGERAI_API_KEY: null, LEDGERAI_MODEL: null, LEDGERAI_FALLBACK_MODELS: null, LEDGERAI_BASE_URL: null };
    updateEnv(changes);
    for (const k of Object.keys(changes)) setEnv(k, null);
    config.aiProvider = 'anthropic';
    config.aiBaseUrl = '';
    config.model = ANTHROPIC_DEFAULT;
    config.aiFallbacks = [];
  }
  config.aiEnabled = Boolean(aiApiKey());
  lastModels = [];
  resetClient();
  return aiKeyStatus();
}
