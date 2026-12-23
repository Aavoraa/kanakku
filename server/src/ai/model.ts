import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import * as z from 'zod/v4';
import { aiApiKey, config } from '../config';
import { AppError } from '../lib/errors';
import { claude, FALLBACK, ModelStopped, wrapApiError } from './anthropic';
import { providerById, type ProviderDef } from './providers';

/**
 * One way to ask the chosen AI service (ai/providers.ts) for structured answers and tool calls, whichever
 * service it is. Anthropic goes through its SDK as before; Gemini and OpenAI-style services are plain HTTPS.
 */

export type Part = { type: 'text'; text: string } | { type: 'media'; mime: string; data: Buffer };

/** A tool in Anthropic's shape ({ name, description, input_schema }); translated for the other services. */
export interface ToolDef { name: string; description?: string; input_schema: unknown; strict?: boolean }

const TIMEOUT_MS = 10 * 60 * 1000;

export function activeProvider(): ProviderDef {
  return providerById(config.aiProvider) ?? providerById('anthropic')!;
}

/** Anthropic's own client (claude()) checks this itself, as it always has. */
function requireAi(p: ProviderDef) {
  if (p.kind !== 'anthropic' && !config.aiEnabled) {
    throw new AppError('AI_DISABLED', 503, 'AI is off. Click "AI off" in the top bar and enter an API key (Anthropic, OpenAI, Gemini, Groq, OpenRouter and others work).');
  }
  return p;
}

// ------------------------------------------------------------------------------------------ public calls

/** Asks for JSON matching `schema` about the parts (text, PDFs, images). Returns the parsed JSON, unchecked. */
export async function structuredCall(o: {
  schema: z.ZodType; system: string; parts: Part[]; maxTokens: number; effort?: 'low' | 'medium' | 'high'; stream?: boolean;
}): Promise<unknown> {
  const p = requireAi(activeProvider());
  if (p.kind === 'anthropic') return anthropicStructured(o);
  const jsonSchema = toJsonSchema(o.schema);
  return withFallbacks((m) => (p.kind === 'gemini' ? geminiStructured(p, m, o, jsonSchema) : openaiStructured(p, m, o, jsonSchema)));
}

/** Lets the model pick tools for one user message. Returns the calls it made (possibly none). */
export async function toolCall(o: {
  system: string; user: string; tools: ToolDef[]; maxTokens: number;
}): Promise<{ name: string; input: unknown }[]> {
  const p = requireAi(activeProvider());
  if (p.kind === 'anthropic') return anthropicTools(o);
  return withFallbacks((m) => (p.kind === 'gemini' ? geminiTools(p, m, o) : openaiTools(p, m, o)));
}

/** Errors that another model may not have: model withdrawn, out of quota, or overloaded. */
const TRY_ANOTHER = new Set(['AI_MODEL_GONE', 'AI_RATE_LIMITED', 'AI_BUSY']);

/** Runs with the chosen model, then each fallback model (LEDGERAI_FALLBACK_MODELS) when that one can't answer now. */
async function withFallbacks<T>(run: (model: string) => Promise<T>): Promise<T> {
  const models = [config.model, ...config.aiFallbacks.filter((m) => m !== config.model)];
  let last: unknown;
  for (const m of models) {
    try {
      return await run(m);
    } catch (e) {
      last = e;
      if (!(e instanceof AppError) || !TRY_ANOTHER.has(e.code)) throw e;
      if (models.length > 1) console.warn(`AI: model ${m} could not answer (${e.code}); trying the next one.`);
    }
  }
  throw last;
}

// ------------------------------------------------------------------------------------------ Anthropic

const anthropicContent = (parts: Part[]) => parts.map((part) => {
  if (part.type === 'text') return { type: 'text' as const, text: part.text };
  const data = part.data.toString('base64');
  return part.mime === 'application/pdf'
    ? { type: 'document' as const, source: { type: 'base64' as const, media_type: 'application/pdf' as const, data } }
    : { type: 'image' as const, source: { type: 'base64' as const, media_type: part.mime as 'image/png', data } };
});

async function anthropicStructured(o: Parameters<typeof structuredCall>[0]): Promise<unknown> {
  try {
    const params = {
      model: config.model,
      max_tokens: o.maxTokens,
      ...FALLBACK,
      output_config: { format: zodOutputFormat(o.schema), ...(o.effort ? { effort: o.effort } : {}) },
      system: [{ type: 'text' as const, text: o.system, cache_control: { type: 'ephemeral' as const } }],
      messages: [{ role: 'user' as const, content: anthropicContent(o.parts) }],
    };
    // Long outputs stream so large statements don't hit request timeouts.
    const resp = o.stream ? await claude().beta.messages.stream(params).finalMessage() : await claude().beta.messages.create(params);
    if (resp.stop_reason === 'refusal' || resp.stop_reason === 'max_tokens') throw new ModelStopped(resp.stop_reason);
    return JSON.parse(resp.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(''));
  } catch (e) {
    wrapApiError(e);
  }
}

async function anthropicTools(o: Parameters<typeof toolCall>[0]) {
  try {
    const resp = await claude().beta.messages.create({
      model: config.model,
      max_tokens: o.maxTokens,
      ...FALLBACK,
      output_config: { effort: 'low' },
      system: [{ type: 'text', text: o.system, cache_control: { type: 'ephemeral' } }],
      tools: o.tools as Anthropic.Beta.BetaTool[],
      tool_choice: { type: 'auto' },
      messages: [{ role: 'user', content: o.user }],
    });
    if (resp.stop_reason === 'refusal' || resp.stop_reason === 'max_tokens') throw new ModelStopped(resp.stop_reason);
    return resp.content.flatMap((b) => (b.type === 'tool_use' ? [{ name: b.name, input: b.input }] : []));
  } catch (e) {
    wrapApiError(e);
  }
}

// ------------------------------------------------------------------------------------------ OpenAI-style

const baseUrlOf = (p: ProviderDef) => (p.id === 'compatible' ? config.aiBaseUrl : p.baseUrl ?? '').replace(/\/+$/, '');

function openaiContent(p: ProviderDef, parts: Part[]) {
  return parts.map((part) => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    const url = `data:${part.mime};base64,${part.data.toString('base64')}`;
    return part.mime === 'application/pdf'
      ? { type: 'file', file: { filename: 'document.pdf', file_data: url } }
      : { type: 'image_url', image_url: { url } };
  });
}

/** Newer OpenAI models take max_completion_tokens; most other services still take max_tokens. */
const tokenLimit = (p: ProviderDef, n: number) => (p.id === 'openai' ? { max_completion_tokens: n } : { max_tokens: n });
/** OpenAI's reasoning models think less (and answer faster) when asked to. */
const reasoning = (p: ProviderDef, model: string, effort?: string) =>
  (effort && p.id === 'openai' && /^(gpt-5|o\d)/.test(model) ? { reasoning_effort: effort } : {});

interface ChatResponse {
  choices?: { finish_reason?: string; message?: { content?: string | null; refusal?: string | null; tool_calls?: { function: { name: string; arguments: string } }[] } }[];
}

async function chat(p: ProviderDef, model: string, body: Record<string, unknown>, hasPdf: boolean): Promise<ChatResponse> {
  return httpJson(p, model, `${baseUrlOf(p)}/chat/completions`, { authorization: `Bearer ${aiApiKey()}` }, { model, ...body }, hasPdf) as Promise<ChatResponse>;
}

async function openaiStructured(p: ProviderDef, model: string, o: Parameters<typeof structuredCall>[0], jsonSchema: object): Promise<unknown> {
  const hasPdf = o.parts.some((x) => x.type === 'media' && x.mime === 'application/pdf');
  const base = {
    ...tokenLimit(p, o.maxTokens),
    ...reasoning(p, model, o.effort),
    messages: [
      { role: 'system', content: o.system },
      { role: 'user', content: openaiContent(p, o.parts) },
    ],
  };
  let resp: ChatResponse;
  try {
    resp = await chat(p, model, { ...base, response_format: { type: 'json_schema', json_schema: { name: 'answer', schema: jsonSchema, strict: false } } }, hasPdf);
  } catch (e) {
    // Not every service supports JSON schemas: ask for plain JSON, with the schema in the instructions.
    if (!(e instanceof AppError) || e.code !== 'AI_BAD_REQUEST') throw e;
    resp = await chat(p, model, {
      ...base,
      messages: [{ role: 'system', content: withSchema(o.system, jsonSchema) }, base.messages[1]],
      response_format: { type: 'json_object' },
    }, hasPdf);
  }
  const choice = resp.choices?.[0];
  if (choice?.message?.refusal) throw new ModelStopped('refusal');
  if (choice?.finish_reason === 'length') throw new ModelStopped('max_tokens');
  return parseJsonText(choice?.message?.content ?? '');
}

async function openaiTools(p: ProviderDef, model: string, o: Parameters<typeof toolCall>[0]) {
  const resp = await chat(p, model, {
    ...tokenLimit(p, o.maxTokens),
    ...reasoning(p, model, 'low'),
    messages: [{ role: 'system', content: o.system }, { role: 'user', content: o.user }],
    tools: o.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description ?? '', parameters: t.input_schema, ...(p.id === 'openai' && t.strict ? { strict: true } : {}) },
    })),
    tool_choice: 'auto',
  }, false);
  const choice = resp.choices?.[0];
  if (choice?.message?.refusal) throw new ModelStopped('refusal');
  if (choice?.finish_reason === 'length') throw new ModelStopped('max_tokens');
  return (choice?.message?.tool_calls ?? []).map((c) => ({ name: c.function.name, input: parseJsonText(c.function.arguments || '{}') }));
}

// ------------------------------------------------------------------------------------------ Gemini

const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';

interface GeminiResponse {
  candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean; functionCall?: { name: string; args?: unknown } }[] } }[];
  promptFeedback?: { blockReason?: string };
}

const geminiParts = (parts: Part[]) => parts.map((part) => (part.type === 'text'
  ? { text: part.text }
  : { inline_data: { mime_type: part.mime, data: part.data.toString('base64') } }));

async function generate(p: ProviderDef, model: string, body: Record<string, unknown>, hasPdf: boolean): Promise<GeminiResponse> {
  const url = `${GEMINI}/models/${encodeURIComponent(model.replace(/^models\//, ''))}:generateContent`;
  const resp = await httpJson(p, model, url, { 'x-goog-api-key': aiApiKey() }, body, hasPdf) as GeminiResponse;
  if (resp.promptFeedback?.blockReason) throw new ModelStopped('refusal');
  const c = resp.candidates?.[0];
  if (c?.finishReason === 'MAX_TOKENS') throw new ModelStopped('max_tokens');
  if (c?.finishReason && /SAFETY|BLOCKLIST|PROHIBITED|RECITATION/.test(c.finishReason)) throw new ModelStopped('refusal');
  return resp;
}

async function geminiStructured(p: ProviderDef, model: string, o: Parameters<typeof structuredCall>[0], jsonSchema: object): Promise<unknown> {
  const hasPdf = o.parts.some((x) => x.type === 'media' && x.mime === 'application/pdf');
  const body = (schema: boolean) => ({
    systemInstruction: { parts: [{ text: schema ? o.system : withSchema(o.system, jsonSchema) }] },
    contents: [{ role: 'user', parts: geminiParts(o.parts) }],
    generationConfig: { maxOutputTokens: o.maxTokens, responseMimeType: 'application/json', ...(schema ? { responseJsonSchema: jsonSchema } : {}) },
  });
  let resp: GeminiResponse;
  try {
    resp = await generate(p, model, body(true), hasPdf);
  } catch (e) {
    if (!(e instanceof AppError) || e.code !== 'AI_BAD_REQUEST') throw e;
    resp = await generate(p, model, body(false), hasPdf);
  }
  const text = (resp.candidates?.[0]?.content?.parts ?? []).filter((x) => !x.thought).map((x) => x.text ?? '').join('');
  return parseJsonText(text);
}

async function geminiTools(p: ProviderDef, model: string, o: Parameters<typeof toolCall>[0]) {
  const resp = await generate(p, model, {
    systemInstruction: { parts: [{ text: o.system }] },
    contents: [{ role: 'user', parts: [{ text: o.user }] }],
    tools: [{ functionDeclarations: o.tools.map((t) => ({ name: t.name, description: t.description ?? '', parametersJsonSchema: t.input_schema })) }],
    toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
    generationConfig: { maxOutputTokens: o.maxTokens },
  }, false);
  return (resp.candidates?.[0]?.content?.parts ?? []).flatMap((x) => (x.functionCall ? [{ name: x.functionCall.name, input: x.functionCall.args ?? {} }] : []));
}

// ------------------------------------------------------------------------------------------ helpers

function toJsonSchema(schema: z.ZodType): object {
  const s = z.toJSONSchema(schema, { unrepresentable: 'any' }) as Record<string, unknown>;
  delete s.$schema;
  return s;
}

const withSchema = (system: string, schema: object) =>
  `${system}\n\nAnswer with one JSON object only (no other text) that matches this JSON Schema:\n${JSON.stringify(schema)}`;

/** JSON from a model's text answer, allowing for ```json fences or a sentence around it. */
export function parseJsonText(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(t); } catch { /* look for the object inside */ }
  const start = t.search(/[{[]/);
  const end = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
  if (start >= 0 && end > start) {
    try { return JSON.parse(t.slice(start, end + 1)); } catch { /* fall through */ }
  }
  throw new AppError('AI_BAD_ANSWER', 502, 'The AI answered with something that is not valid JSON. Try again, or choose a stronger model in the AI settings.');
}

/** POSTs JSON to an AI service and turns its errors into messages the UI can show. */
async function httpJson(p: ProviderDef, model: string, url: string, headers: Record<string, string>, body: unknown, hasPdf: boolean): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new AppError('AI_UNREACHABLE', 503, `Could not reach ${p.label}${p.id === 'compatible' ? ` at ${config.aiBaseUrl}` : ''}. (${(e as Error).message})`);
  }
  const text = await res.text();
  if (res.ok) {
    try { return JSON.parse(text); } catch { throw new AppError('AI_ERROR', 502, `${p.label} sent an answer that is not JSON.`); }
  }
  const detail = errorMessage(text) ?? `HTTP ${res.status}`;
  // Gemini answers a revoked or wrong key with 400 API_KEY_INVALID, not 401.
  const badKey = res.status === 400 && /API_KEY_INVALID|API key (not valid|expired)|invalid api key/i.test(text);
  if (res.status === 401 || res.status === 403 || badKey) throw new AppError('AI_AUTH', 503, `${p.label} rejected the API key (${detail}). Click "AI on" in the top bar to enter a new one.`);
  if (res.status === 429) throw new AppError('AI_RATE_LIMITED', 429, `${p.label}: model "${model}" is rate limited or needs billing on this key (${detail}). Try again in a moment, or open the AI settings and save the key again to pick a model that works.`);
  if (res.status === 404) throw new AppError('AI_MODEL_GONE', 502, `${p.label} does not offer the model "${model}" to this key (${detail}). Open the AI settings and save the key again (leave Model empty) to pick a model that works.`);
  if (res.status === 400 || res.status === 422) {
    if (hasPdf && !p.readsPdf) {
      throw new AppError('AI_NO_PDF', 400, `${p.label} could not read this PDF (${detail}). Upload a photo or screenshot of the bill instead, or use Anthropic, OpenAI, Gemini or OpenRouter for PDFs.`);
    }
    throw new AppError('AI_BAD_REQUEST', 502, `${p.label} could not handle the request with model "${model}" (${detail}).`);
  }
  if (res.status >= 500) throw new AppError('AI_BUSY', 503, `${p.label} is busy or having trouble with model "${model}" (${detail}). Try again in a minute.`);
  throw new AppError('AI_ERROR', 502, `${p.label} error: ${detail}`);
}

function errorMessage(text: string): string | null {
  try {
    const j = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
    const m = typeof j.error === 'string' ? j.error : j.error?.message ?? j.message;
    return m ? String(m).slice(0, 300) : null;
  } catch { return text ? text.slice(0, 300) : null; }
}
