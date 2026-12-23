import { AppError } from '../lib/errors';
import { loadPrompt } from './anthropic';
import { structuredCall } from './model';
import * as z from 'zod/v4';
import { Evidence, ParsedBill } from './bill-schema';
import { fromWire, toWire, type Simplify } from './wire';

/**
 * What the model fills: the bill schema without nullable fields (API union limit), and with each
 * evidence field as one string (the full schema compiles to a grammar the API rejects as too large).
 */
const SIMPLIFY: Simplify = new Map([[Evidence as z.ZodType, {
  wire: z.string().describe('As printed, normalised (dates YYYY-MM-DD, amounts 1234.50); "" if not printed'),
  from: (v: unknown) => { const s = typeof v === 'string' && v.trim() ? v.trim() : null; return { value: s, raw: s, page: null }; },
}]]);
export const BillWire = toWire(ParsedBill, SIMPLIFY);
export const billFromWire = (out: unknown) => ParsedBill.parse(fromWire(ParsedBill, out, SIMPLIFY));

export const BILL_PROMPT = 'bill_extraction.v3';

export type BillMedia = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' | 'application/pdf';
export const BILL_MEDIA = new Set<string>(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf']);

/** role: the company RECEIVED the document (purchase side) or ISSUED it (sales side). */
export async function extractBill(file: Buffer, mime: BillMedia, company: { name: string; gstin: string | null; state_code: string }, vendorHints?: string | null, role: 'received' | 'issued' = 'received'): Promise<ParsedBill> {
  const system = loadPrompt(BILL_PROMPT);
  let context = `Company: ${company.name}, GSTIN ${company.gstin ?? 'not registered'}, state code ${company.state_code}. The company ${role === 'issued' ? 'ISSUED' : 'RECEIVED'} this document.`;
  if (vendorHints) context += `\n<layout_notes_from_past_corrections>\n${vendorHints}\n</layout_notes_from_past_corrections>`;

  const out = await structuredCall({
    schema: BillWire,
    system: system.text,
    parts: [{ type: 'media', mime, data: file }, { type: 'text', text: `${context}\nExtract this document.` }],
    maxTokens: 16000,
  });
  try {
    return billFromWire(out);
  } catch {
    throw new AppError('AI_BAD_ANSWER', 502, 'The AI\'s answer did not have the shape of a bill. Try again, or choose a stronger model in the AI settings.');
  }
}
