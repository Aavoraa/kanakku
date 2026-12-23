/**
 * The AI services Kannaku can use. The key's prefix usually says which one it is; the AI dialog also lets
 * the administrator pick the service, the model and (for "Other") the address.
 *
 * - anthropic: Anthropic's own API (Claude), through the Anthropic SDK.
 * - gemini: Google's Gemini API (generateContent), called directly.
 * - openai: anything that speaks the OpenAI Chat Completions API: OpenAI itself, Groq, OpenRouter,
 *   DeepSeek, xAI, Mistral, and local servers such as Ollama or LM Studio ("compatible").
 */
export type ProviderKind = 'anthropic' | 'gemini' | 'openai';

export interface ProviderDef {
  id: string;
  label: string;
  kind: ProviderKind;
  /** Chat Completions base address (kind "openai"). */
  baseUrl?: string;
  /** Recognises this service's keys. Tried in the order of PROVIDERS. */
  detect?: RegExp;
  /** Models to use when none is chosen, best first; the first one the key can see wins. */
  prefer: string[];
  /** Where to create a key. */
  keysUrl?: string;
  /** Reads PDF files itself (otherwise only photos and Excel/CSV work for bills). */
  readsPdf: boolean;
}

export const PROVIDERS: ProviderDef[] = [
  { id: 'anthropic', label: 'Anthropic (Claude)', kind: 'anthropic', detect: /^sk-ant-/, prefer: ['claude-opus-5-5'],
    keysUrl: 'https://console.anthropic.com/settings/keys', readsPdf: true },
  { id: 'openrouter', label: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', detect: /^sk-or-/,
    prefer: ['openrouter/auto'], keysUrl: 'https://openrouter.ai/settings/keys', readsPdf: true },
  { id: 'openai', label: 'OpenAI (ChatGPT)', kind: 'openai', baseUrl: 'https://api.openai.com/v1', detect: /^sk-(proj|svcacct|admin)-|^sk-[A-Za-z0-9]{40,}$/,
    prefer: ['gpt-5.1', 'gpt-5', 'gpt-4.1', 'gpt-4o'], keysUrl: 'https://platform.openai.com/api-keys', readsPdf: true },
  { id: 'deepseek', label: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', detect: /^sk-[a-f0-9]{32}$/,
    prefer: ['deepseek-chat'], keysUrl: 'https://platform.deepseek.com/api_keys', readsPdf: false },
  // Gemini models come and go quickly (2.5 closed to new users in 2026), so they are ranked from the live list
  // (rankModels) and tried in turn; this list is only the fallback when the list can't be read.
  { id: 'gemini', label: 'Google Gemini', kind: 'gemini', detect: /^AIza[0-9A-Za-z_-]{30,}$/,
    prefer: ['gemini-flash-latest', 'gemini-flash-lite-latest'], keysUrl: 'https://aistudio.google.com/apikey', readsPdf: true },
  { id: 'groq', label: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', detect: /^gsk_/,
    prefer: ['meta-llama/llama-4-maverick-17b-128e-instruct', 'meta-llama/llama-4-scout-17b-16e-instruct', 'llama-3.3-70b-versatile'],
    keysUrl: 'https://console.groq.com/keys', readsPdf: false },
  { id: 'xai', label: 'xAI (Grok)', kind: 'openai', baseUrl: 'https://api.x.ai/v1', detect: /^xai-/,
    prefer: ['grok-4', 'grok-3'], keysUrl: 'https://console.x.ai', readsPdf: false },
  { id: 'mistral', label: 'Mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1',
    prefer: ['mistral-medium-latest', 'mistral-large-latest', 'pixtral-large-latest'], keysUrl: 'https://console.mistral.ai/api-keys', readsPdf: false },
  // Qwen on Alibaba Cloud Model Studio (DashScope), OpenAI-compatible. Its keys look like DeepSeek's (sk- and 32 hex
  // characters), so it is picked from the list, never detected. International and mainland-China accounts have their own
  // addresses, and a key works only on its own. Model names change often, so they are ranked from the live list (rankModels).
  { id: 'qwen', label: 'Qwen (Alibaba Cloud, international)', kind: 'openai', baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    prefer: ['qwen-vl-max', 'qwen-max', 'qwen-plus'], keysUrl: 'https://modelstudio.console.alibabacloud.com/', readsPdf: false },
  { id: 'qwen-cn', label: 'Qwen (Alibaba Cloud, China mainland)', kind: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    prefer: ['qwen-vl-max', 'qwen-max', 'qwen-plus'], keysUrl: 'https://bailian.console.aliyun.com/', readsPdf: false },
  { id: 'compatible', label: 'Other (OpenAI-compatible, e.g. Ollama, LM Studio, Together)', kind: 'openai', prefer: [], readsPdf: false },
];

export const providerById = (id: string | undefined | null): ProviderDef | undefined => PROVIDERS.find((p) => p.id === id);

/** The service a key belongs to, from its prefix (null when it can't be told). */
export const detectProvider = (key: string): ProviderDef | null => PROVIDERS.find((p) => p.detect?.test(key)) ?? null;

const GEMINI_MODEL = /^gemini-(\d+(?:\.\d+)?)-(pro|flash|flash-lite)(-preview)?$/;
const GEMINI_ALIAS = /^gemini-(pro|flash|flash-lite)-latest$/;
const TIER: Record<string, number> = { pro: 0, flash: 1, 'flash-lite': 2 };

/**
 * Models worth trying, best first. Gemini: Pro, then Flash, then Flash-Lite; newest version first, stable before
 * preview, then the "-latest" aliases. (Pro needs billing; free keys fall through to Flash when it is tried.)
 * Other services: their preferred models the key can see, in order.
 */
export function rankModels(p: ProviderDef, available: string[]): string[] {
  if (p.kind === 'gemini' && available.length) {
    const versioned = available.flatMap((id) => {
      const m = GEMINI_MODEL.exec(id);
      return m ? [{ id, tier: TIER[m[2]], version: Number(m[1]), preview: m[3] ? 1 : 0 }] : [];
    }).sort((a, b) => a.tier - b.tier || b.version - a.version || a.preview - b.preview).map((x) => x.id);
    const aliases = available.filter((id) => GEMINI_ALIAS.test(id))
      .sort((a, b) => TIER[GEMINI_ALIAS.exec(a)![1]] - TIER[GEMINI_ALIAS.exec(b)![1]]);
    const ranked = [...versioned, ...aliases];
    if (ranked.length) return ranked;
  }
  if (p.id.startsWith('qwen') && available.length) {
    const ranked = rankQwen(available);
    if (ranked.length) return ranked;
  }
  const have = new Set(available);
  const listed = p.prefer.filter((m) => have.has(m));
  if (listed.length) return listed;
  if (!p.prefer.length) return available.slice(0, 5);
  return [...p.prefer];
}

/** The model to use when nothing can be tried: the best ranked one. */
export function pickModel(p: ProviderDef, available: string[]): string | null {
  return rankModels(p, available)[0] ?? null;
}

/** Qwen chat models from the key's list, best first: vision models (they read photos of bills), then max, plus, flash /
 *  turbo; newer generations (qwen3 before qwen2.5 before plain qwen) first. Audio, embedding, coder and similar are left out. */
export function rankQwen(available: string[]): string[] {
  const skip = /embed|rerank|tts|asr|audio|realtime|omni|coder|math|mt-|image|wan|ocr|livetranslate|deep-research|-character/i;
  const gen = (id: string) => { const m = /qwen(\d+(?:\.\d+)?)/i.exec(id); return m ? Number(m[1]) : 1; };
  const tier = (id: string) => (/max/i.test(id) ? 0 : /plus/i.test(id) ? 1 : /flash|turbo/i.test(id) ? 2 : 3);
  return available.filter((id) => /^qwen/i.test(id) && !skip.test(id))
    .sort((a, b) => Number(/-vl-/i.test(b)) - Number(/-vl-/i.test(a)) || gen(b) - gen(a) || tier(a) - tier(b) || a.length - b.length);
}
