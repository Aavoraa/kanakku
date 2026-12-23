import * as z from 'zod/v4';
import { invalid } from '../lib/errors';
import { isValidGstin, STATES } from '../lib/gstin';

/**
 * Details that are printed on an invoice but do not change the books: the business's own address, contact, bank
 * account, logo and terms (companies.profile), a party's legal name, address and usual ship-to (counterparties.contact),
 * and per voucher the order, delivery, dispatch and e-invoice references (VoucherInput.invoice).
 */

const text = (max: number) => z.string().trim().max(max).transform((s) => s || undefined).optional().nullable()
  .transform((s) => s ?? undefined);
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');
const date = z.union([IsoDate, z.literal('')]).optional().nullable().transform((s) => s || undefined);

/** A logo small enough to keep in the database and print sharply: PNG, JPEG, WebP or SVG, under about 300 KB. */
const LOGO_RE = /^data:image\/(png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/;
const MAX_LOGO_CHARS = 400_000;

export const CompanyProfile = z.object({
  address: text(300),
  city: text(80),
  pincode: text(12),
  phone: text(40),
  email: text(120),
  website: text(120),
  logo: z.string().optional().nullable().transform((s) => s || undefined)
    .refine((s) => !s || s.length <= MAX_LOGO_CHARS, 'The logo must be under 300 KB')
    .refine((s) => !s || LOGO_RE.test(s), 'The logo must be a PNG, JPEG, WebP or SVG image'),
  bankAccountName: text(120),
  bankName: text(120),
  bankBranch: text(120),
  bankAccountNo: z.string().trim().max(34).regex(/^[0-9A-Za-z -]*$/, 'Account number: letters and digits only').optional().nullable()
    .transform((s) => s || undefined),
  bankIfsc: z.string().trim().toUpperCase().regex(/^([A-Z]{4}0[A-Z0-9]{6})?$/, 'IFSC looks like HDFC0001234').optional().nullable()
    .transform((s) => s || undefined),
  /** Printed under the totals, e.g. "Retainer due between the 1st and 5th of the month". */
  invoiceNote: text(600),
  /** Printed at the foot: terms and conditions. */
  declaration: text(1200),
  /** Printed above "Authorised Signatory"; the business name when empty. */
  signatory: text(120),
  /** One line at the very bottom, e.g. "Thank you for the opportunity to partner with your business." */
  footer: text(200),
});
export type CompanyProfile = z.infer<typeof CompanyProfile>;

/** A ship-to (consignee) address that differs from the bill-to party. */
export const ShipTo = z.object({
  name: text(160),
  address: text(300),
  pincode: text(12),
  gstin: z.string().trim().toUpperCase().optional().nullable().transform((s) => s || undefined)
    .refine((g) => !g || isValidGstin(g), 'Ship-to GSTIN is not valid'),
  stateCode: z.string().optional().nullable().transform((s) => s || undefined)
    .refine((s) => !s || Boolean(STATES[s]), 'Unknown ship-to state'),
});
export type ShipTo = z.infer<typeof ShipTo>;

export const PartyContact = z.object({
  /** The registered name when the party trades under another (Marudham Silks / Marudham Knits Private Limited). */
  legalName: text(160),
  address: text(300),
  pincode: text(12),
  email: text(120),
  /** Never send this party automatic payment reminders. */
  noReminders: z.boolean().optional(),
  shipTo: ShipTo.optional().nullable().transform((s) => (s && Object.values(s).some(Boolean) ? s : undefined)),
});
export type PartyContact = z.infer<typeof PartyContact>;

/** Per-voucher references printed in the invoice header (the boxes of a Tally-style GST invoice), all optional. */
export const InvoiceDetails = z.object({
  buyerOrderNo: text(60), buyerOrderDate: date,
  deliveryNote: text(60), deliveryNoteDate: text(60),
  dispatchDocNo: text(60), dispatchedThrough: text(80), destination: text(80),
  paymentTerms: text(120), deliveryTerms: text(200),
  irn: z.string().trim().regex(/^([0-9a-fA-F-]{64,70})?$/, 'IRN is a 64-character code').optional().nullable().transform((s) => s || undefined),
  ackNo: text(30), ackDate: date,
  /** This invoice's ship-to, when it differs from the party's usual one. */
  shipTo: ShipTo.optional().nullable().transform((s) => (s && Object.values(s).some(Boolean) ? s : undefined)),
  note: text(600),
});
export type InvoiceDetails = z.infer<typeof InvoiceDetails>;

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const r = schema.safeParse(value ?? {});
  if (!r.success) throw invalid(`${what}: ${r.error.issues[0]?.message ?? 'not valid'}`);
  return r.data;
}
const compact = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

export const cleanProfile = (v: unknown) => compact(parse(CompanyProfile, v, 'Invoice details'));
export const cleanContact = (v: unknown) => compact(parse(PartyContact, v, 'Party address'));
