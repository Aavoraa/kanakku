import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as z from 'zod/v4';
import { config } from '../src/config';
import { detectProvider, pickModel, providerById, rankModels } from '../src/ai/providers';
import { aiKeyStatus, keyCheck, removeAiKey, setAiKey } from '../src/ai/key';
import { parseJsonText, structuredCall, toolCall } from '../src/ai/model';

// Keys are written to a throwaway .env, never the project's.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kannaku-providers-'));
const envFile = path.join(dir, '.env');
const saved = { ...config };
const ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'LEDGERAI_PROVIDER', 'LEDGERAI_API_KEY', 'LEDGERAI_MODEL', 'LEDGERAI_BASE_URL'];
const savedEnv = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

beforeAll(() => {
  // Every model "answers" unless a test says otherwise; nothing here reaches the internet.
  keyCheck.probe = async () => 'ok';
  config.envFile = envFile;
  fs.writeFileSync(envFile, 'PORT=4000\nANTHROPIC_API_KEY=\n');
  for (const k of ENV) delete process.env[k];
  config.aiProvider = 'anthropic';
  config.model = 'claude-opus-5-5';
  config.aiEnabled = false;
});
afterEach(() => { vi.unstubAllGlobals(); });
afterAll(() => {
  Object.assign(config, saved);
  for (const k of ENV) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  fs.rmSync(dir, { recursive: true, force: true });
});

const OPENAI_KEY = `sk-proj-${'a'.repeat(48)}WXYZ`;
const fakeFetch = (...answers: { status?: number; body: unknown }[]) => {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { body?: string }) => {
    calls.push({ url, body: init?.body ? JSON.parse(init.body) : {} });
    const a = answers.shift() ?? { status: 500, body: {} };
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200 });
  }));
  return calls;
};

describe('which service a key belongs to', () => {
  it.each([
    ['sk-ant-api03-abcdefghijklmnopqrstuvwxyz', 'anthropic'],
    [OPENAI_KEY, 'openai'],
    ['sk-or-v1-0123456789abcdef0123456789abcdef', 'openrouter'],
    ['AIzaSyA1234567890abcdefghijklmnopqrstu', 'gemini'],
    ['gsk_0123456789abcdefghijklmnop', 'groq'],
    ['xai-0123456789abcdefghijklmnop', 'xai'],
    ['sk-0123456789abcdef0123456789abcdef', 'deepseek'],
  ])('%s is %s', (key, id) => { expect(detectProvider(key)?.id).toBe(id); });

  it('cannot tell a key with no known prefix', () => { expect(detectProvider('0123456789abcdefghij')).toBeNull(); });

  it('picks the best model the key can see', () => {
    const openai = providerById('openai')!;
    expect(pickModel(openai, ['gpt-4o', 'gpt-5', 'whisper-1'])).toBe('gpt-5');
    expect(pickModel(openai, [])).toBe('gpt-5.1');
    expect(pickModel(providerById('compatible')!, ['llama3.2-vision', 'qwen2.5'])).toBe('llama3.2-vision');
  });

  it('ranks Gemini models from the live list: Pro, Flash, Flash-Lite; newest and stable first', () => {
    const listed = ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-flash-latest', 'gemini-3-flash-preview', 'gemini-3.1-pro-preview',
      'gemini-3.1-flash-lite', 'gemini-3.5-flash', 'gemini-3.8-flash', 'gemini-embedding-001', 'gemini-3.5-flash-image'];
    expect(rankModels(providerById('gemini')!, listed)).toEqual([
      'gemini-3.1-pro-preview', 'gemini-2.5-pro', 'gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3-flash-preview', 'gemini-2.5-flash',
      'gemini-3.1-flash-lite', 'gemini-flash-latest',
    ]);
  });
});

describe('saving a key for another service', () => {
  it('refuses an Anthropic token that is not an API key, before calling anyone', async () => {
    let called = false;
    keyCheck.run = async () => { called = true; return []; };
    await expect(setAiKey({ apiKey: 'sk-ant-usr-0123456789abcdefghijklmnop' })).rejects.toThrow(/sk-ant-api03/);
    expect(called).toBe(false);
  });

  it('asks for the service when the key has no known prefix', async () => {
    await expect(setAiKey({ apiKey: '0123456789abcdefghijABCDEFGHIJ' })).rejects.toThrow(/Choose the service/);
  });

  it('saves an OpenAI key with the best model and turns AI on', async () => {
    keyCheck.run = async () => ['gpt-4o', 'gpt-5'];
    const st = await setAiKey({ apiKey: OPENAI_KEY });
    expect(st).toMatchObject({ enabled: true, provider: 'openai', model: 'gpt-5', hint: '…WXYZ', source: 'app' });
    expect(fs.readFileSync(envFile, 'utf8')).toBe(`PORT=4000\nANTHROPIC_API_KEY=\nLEDGERAI_PROVIDER=openai\nLEDGERAI_API_KEY=${OPENAI_KEY}\nLEDGERAI_MODEL=gpt-5\nLEDGERAI_FALLBACK_MODELS=gpt-4o\n`);
    expect(JSON.stringify(aiKeyStatus())).not.toContain(OPENAI_KEY);
  });

  it('needs an address for "Other", and saves it', async () => {
    await expect(setAiKey({ apiKey: 'ollama-local', provider: 'compatible' })).rejects.toThrow(/address/);
    keyCheck.run = async () => ['llama3.2-vision'];
    const st = await setAiKey({ apiKey: 'ollama-local', provider: 'compatible', baseUrl: 'http://localhost:11434/v1/' });
    expect(st).toMatchObject({ provider: 'compatible', model: 'llama3.2-vision', baseUrl: 'http://localhost:11434/v1' });
    expect(fs.readFileSync(envFile, 'utf8')).toContain('LEDGERAI_BASE_URL=http://localhost:11434/v1\n');
  });

  it('skips listed models that are closed, out of free quota or busy, and keeps the rest as backups', async () => {
    keyCheck.run = async () => ['gemini-2.5-pro', 'gemini-3.1-pro-preview', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.1-flash-lite'];
    const answers: Record<string, 'ok' | 'gone' | 'quota' | 'busy'> = {
      'gemini-2.5-pro': 'gone', 'gemini-3.1-pro-preview': 'quota', 'gemini-3.7-flash': 'busy', 'gemini-3.6-flash': 'ok', 'gemini-3.1-flash-lite': 'ok',
    };
    keyCheck.probe = async (_k, _p, _b, m) => answers[m];
    const st = await setAiKey({ apiKey: 'AIzaSyA1234567890abcdefghijklmnopqrstu' });
    expect(st).toMatchObject({ provider: 'gemini', model: 'gemini-3.6-flash', fallbacks: ['gemini-3.1-flash-lite', 'gemini-3.7-flash'] });

    // A model the key can't use is refused with the reason, before anything is saved.
    await expect(setAiKey({ apiKey: 'AIzaSyA1234567890abcdefghijklmnopqrstu', model: 'gemini-2.5-pro' })).rejects.toThrow(/not offered to this key/);
    keyCheck.probe = async () => 'quota';
    await expect(setAiKey({ apiKey: 'AIzaSyA1234567890abcdefghijklmnopqrstu' })).rejects.toThrow(/needs billing/);
    keyCheck.probe = async () => 'ok';
  });

  it('removing it goes back to Anthropic and cleans .env', () => {
    const st = removeAiKey();
    expect(st).toMatchObject({ enabled: false, provider: 'anthropic' });
    expect(fs.readFileSync(envFile, 'utf8')).toBe('PORT=4000\nANTHROPIC_API_KEY=\n');
    expect(process.env.LEDGERAI_API_KEY).toBeUndefined();
  });
});

const Answer = z.object({ total: z.string(), lines: z.array(z.string()) });

describe('calling an OpenAI-style service', () => {
  beforeAll(async () => {
    keyCheck.run = async () => ['gpt-5'];
    await setAiKey({ apiKey: OPENAI_KEY });
  });

  it('sends the schema, the photo and the PDF, and reads the JSON answer', async () => {
    const calls = fakeFetch({ body: { choices: [{ finish_reason: 'stop', message: { content: '{"total":"118.00","lines":["a"]}' } }] } });
    const out = await structuredCall({
      schema: Answer, system: 'Read it.', maxTokens: 1000,
      parts: [{ type: 'media', mime: 'image/png', data: Buffer.from('png') }, { type: 'media', mime: 'application/pdf', data: Buffer.from('pdf') }, { type: 'text', text: 'Go' }],
    });
    expect(out).toEqual({ total: '118.00', lines: ['a'] });
    expect(calls[0].url).toBe('https://api.openai.com/v1/chat/completions');
    const body = calls[0].body as { model: string; response_format: { type: string }; max_completion_tokens: number; messages: { content: { type: string }[] }[] };
    expect(body).toMatchObject({ model: 'gpt-5', max_completion_tokens: 1000, response_format: { type: 'json_schema' } });
    expect(body.messages[1].content.map((c) => c.type)).toEqual(['image_url', 'file', 'text']);
  });

  it('falls back to plain JSON when the service rejects JSON schemas', async () => {
    const calls = fakeFetch(
      { status: 400, body: { error: { message: 'response_format json_schema not supported' } } },
      { body: { choices: [{ finish_reason: 'stop', message: { content: '```json\n{"total":"5","lines":[]}\n```' } }] } },
    );
    expect(await structuredCall({ schema: Answer, system: 'Read it.', maxTokens: 100, parts: [{ type: 'text', text: 'x' }] })).toEqual({ total: '5', lines: [] });
    expect((calls[1].body.response_format as { type: string }).type).toBe('json_object');
    expect(JSON.stringify(calls[1].body.messages)).toContain('JSON Schema');
  });

  it('turns tool calls into { name, input }', async () => {
    fakeFetch({ body: { choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ function: { name: 'navigate', arguments: '{"screen":"daybook"}' } }] } }] } });
    const calls = await toolCall({ system: 's', user: 'open day book', maxTokens: 100, tools: [{ name: 'navigate', input_schema: { type: 'object' } }] });
    expect(calls).toEqual([{ name: 'navigate', input: { screen: 'daybook' } }]);
  });

  it('explains a rejected key', async () => {
    fakeFetch({ status: 401, body: { error: { message: 'Incorrect API key provided' } } });
    await expect(structuredCall({ schema: Answer, system: 's', maxTokens: 10, parts: [] })).rejects.toThrow(/OpenAI \(ChatGPT\) rejected the API key/);
  });
});

describe('calling Gemini', () => {
  beforeAll(async () => {
    keyCheck.run = async () => ['gemini-2.5-pro', 'gemini-3.5-flash', 'gemini-3.1-flash-lite'];
    keyCheck.probe = async (_k, _p, _b, m) => (m === 'gemini-2.5-pro' ? 'gone' : 'ok');
    await setAiKey({ apiKey: 'AIzaSyA1234567890abcdefghijklmnopqrstu' });
    keyCheck.probe = async () => 'ok';
  });

  it('moves on to the backup model when the main one is overloaded', async () => {
    const calls = fakeFetch(
      { status: 503, body: { error: { message: 'This model is currently experiencing high demand.' } } },
      { body: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"total":"2","lines":[]}' }] } }] } },
    );
    expect(await structuredCall({ schema: Answer, system: 's', maxTokens: 100, parts: [{ type: 'text', text: 'x' }] })).toEqual({ total: '2', lines: [] });
    expect(calls.map((c) => c.url.split('/models/')[1])).toEqual(['gemini-3.5-flash:generateContent', 'gemini-3.1-flash-lite:generateContent']);
  });

  it('says what to do when every model is gone', async () => {
    fakeFetch(
      { status: 404, body: { error: { message: 'no longer available to new users' } } },
      { status: 404, body: { error: { message: 'no longer available to new users' } } },
    );
    await expect(structuredCall({ schema: Answer, system: 's', maxTokens: 10, parts: [] })).rejects.toThrow(/save the key again/);
  });

  it('sends files inline with a JSON schema, and keeps the key out of the address', async () => {
    const calls = fakeFetch({ body: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"total":"1","lines":["x"]}' }] } }] } });
    const out = await structuredCall({ schema: Answer, system: 'Read it.', maxTokens: 500, parts: [{ type: 'media', mime: 'application/pdf', data: Buffer.from('pdf') }] });
    expect(out).toEqual({ total: '1', lines: ['x'] });
    expect(calls[0].url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent');
    expect(calls[0].body).toMatchObject({ generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 500 } });
    expect(JSON.stringify(calls[0].body)).toContain('"inline_data":{"mime_type":"application/pdf"');
  });

  it('reads function calls', async () => {
    fakeFetch({ body: { candidates: [{ finishReason: 'STOP', content: { parts: [{ functionCall: { name: 'clarify', args: { question: 'Which party?' } } }] } }] } });
    expect(await toolCall({ system: 's', user: 'u', maxTokens: 100, tools: [{ name: 'clarify', input_schema: { type: 'object' } }] }))
      .toEqual([{ name: 'clarify', input: { question: 'Which party?' } }]);
  });

  afterAll(() => { removeAiKey(); });
});

describe('JSON from a model\'s text', () => {
  it('reads fenced or wrapped JSON', () => {
    expect(parseJsonText('Here you go: {"a":1} hope that helps')).toEqual({ a: 1 });
    expect(() => parseJsonText('no json here')).toThrow(/not valid JSON/);
  });
});

describe('Qwen (Alibaba Cloud)', () => {
  it('is offered for international and China accounts, each at its own address', () => {
    expect(providerById('qwen')).toMatchObject({ kind: 'openai', baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' });
    expect(providerById('qwen-cn')).toMatchObject({ kind: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' });
    // Its keys look like DeepSeek's, so a bare key is never taken for Qwen: the user picks it in the AI dialog.
    expect(detectProvider(`sk-${'a1'.repeat(16)}`)?.id).not.toBe('qwen');
  });

  it('ranks the key\'s Qwen models: vision first, newest generation, then max, plus, flash; others left out', () => {
    const live = ['qwen-plus', 'qwen-max', 'qwen3-vl-plus', 'qwen-vl-max', 'qwen3-max', 'text-embedding-v4', 'qwen-tts', 'qwen2.5-coder-32b-instruct', 'qwen-flash'];
    expect(rankModels(providerById('qwen')!, live)).toEqual(['qwen3-vl-plus', 'qwen-vl-max', 'qwen3-max', 'qwen-max', 'qwen-plus', 'qwen-flash']);
    // No list readable: the built-in preferences are tried in order.
    expect(rankModels(providerById('qwen')!, [])).toEqual(['qwen-vl-max', 'qwen-max', 'qwen-plus']);
  });
});
