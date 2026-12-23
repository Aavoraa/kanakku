import { SaxesParser } from 'saxes';
import { invalid } from '../lib/errors';

/**
 * Reads the XML Tally exports (Display → Export, or Gateway → Day Book / List of Accounts → Export, format XML):
 * groups, ledgers, units, stock items and vouchers. Tally writes UTF-16 by default and sometimes control-character
 * references that strict XML refuses, so both are handled. Amounts in Tally XML are negative for debit.
 */
export interface El { name: string; attrs: Record<string, string>; children: El[]; text: string }

export function parseXml(buf: Buffer): El {
  let xml = buf[0] === 0xff && buf[1] === 0xfe ? buf.toString('utf16le') : buf[0] === 0xfe && buf[1] === 0xff ? Buffer.from(buf).swap16().toString('utf16le') : buf.toString('utf8');
  xml = xml.replace(/^﻿/, '').replace(/&#(x0*[0-8bcef]|x0*1[0-9a-f]|0*[0-8]|0*1[1-2]|0*1[4-9]|0*2[0-9]|0*3[01]);/gi, ' ').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ');
  const root: El = { name: '#root', attrs: {}, children: [], text: '' };
  const stack: El[] = [root];
  const p = new SaxesParser();
  p.on('opentag', (t) => {
    const el: El = { name: t.name.toUpperCase(), attrs: Object.fromEntries(Object.entries(t.attributes as Record<string, string>).map(([k, v]) => [k.toUpperCase(), String(v)])), children: [], text: '' };
    stack[stack.length - 1].children.push(el);
    stack.push(el);
  });
  p.on('closetag', () => { stack.pop(); });
  p.on('text', (t) => { stack[stack.length - 1].text += t; });
  p.on('cdata', (t) => { stack[stack.length - 1].text += t; });
  try { p.write(xml).close(); } catch (e) {
    throw invalid(`This is not a Tally XML file, or it is damaged (${e instanceof Error ? e.message.split('\n')[0].slice(0, 120) : 'unreadable'}). In Tally choose Export, format XML (Data Interchange).`);
  }
  return root;
}

export const kids = (e: El | undefined, name: string) => (e ? e.children.filter((c) => c.name === name) : []);
export const kid = (e: El | undefined, name: string) => e?.children.find((c) => c.name === name);
export const txt = (e: El | undefined, name: string) => (kid(e, name)?.text ?? '').trim();
/** Every element with this name anywhere under e. */
export function all(e: El, name: string, out: El[] = []): El[] {
  for (const c of e.children) { if (c.name === name) out.push(c); all(c, name, out); }
  return out;
}

/** "-45000.00" → -4500000 paise; "₹ 1,200.50 Dr" style values too. Tally: negative is debit. */
export function amountMinor(s: string): bigint {
  const t = s.replace(/[^\d.-]/g, '');
  if (!t || t === '-' || t === '.') return 0n;
  const neg = t.startsWith('-');
  const [r, p = ''] = t.replace('-', '').split('.');
  return (neg ? -1n : 1n) * (BigInt(r || '0') * 100n + BigInt((p + '00').slice(0, 2)));
}

export const tallyDate = (s: string) => (/^\d{8}$/.test(s.trim()) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : null);

export interface TallyLedger { name: string; parent: string; openingMinor: bigint; gstin: string | null; state: string | null; billWise: boolean }
export interface TallyGroup { name: string; parent: string }
export interface TallyItem { name: string; unit: string; hsn: string | null; gstRate: string | null }
export interface TallyEntry { ledger: string; amountMinor: bigint; bills: { name: string; type: string; amountMinor: bigint }[] }
export interface TallyVoucher { guid: string | null; type: string; number: string; date: string | null; party: string | null; narration: string; entries: TallyEntry[]; cancelled: boolean }

export function readTally(buf: Buffer) {
  const root = parseXml(buf);
  const messages = all(root, 'TALLYMESSAGE');
  if (!messages.length && !all(root, 'VOUCHER').length && !all(root, 'LEDGER').length) {
    throw invalid('No Tally data found in this file. Export "List of Accounts" (masters) and/or "Day Book" (vouchers) as XML.');
  }
  const groups: TallyGroup[] = all(root, 'GROUP').filter((g) => g.attrs.NAME).map((g) => ({ name: g.attrs.NAME.trim(), parent: txt(g, 'PARENT') }));
  const ledgers: TallyLedger[] = all(root, 'LEDGER').filter((l) => l.attrs.NAME).map((l) => {
    const reg = kid(l, 'LEDGSTREGDETAILS.LIST');
    const gstin = (txt(l, 'PARTYGSTIN') || txt(reg, 'GSTIN')).toUpperCase() || null;
    const mail = kid(l, 'LEDMAILINGDETAILS.LIST');
    return {
      name: l.attrs.NAME.trim(), parent: txt(l, 'PARENT'), openingMinor: amountMinor(txt(l, 'OPENINGBALANCE')),
      gstin: gstin && /^\d{2}[A-Z0-9]{13}$/.test(gstin) ? gstin : null,
      state: txt(l, 'LEDSTATENAME') || txt(l, 'STATENAME') || txt(mail, 'STATE') || null,
      billWise: txt(l, 'ISBILLWISEON') === 'Yes',
    };
  });
  const units = all(root, 'UNIT').filter((u) => u.attrs.NAME).map((u) => u.attrs.NAME.trim());
  const items: TallyItem[] = all(root, 'STOCKITEM').filter((s) => s.attrs.NAME).map((s) => {
    const hsn = all(s, 'HSNCODE').map((h) => h.text.trim()).find((h) => /^\d{4,8}$/.test(h)) ?? null;
    const rate = all(s, 'RATEDETAILS.LIST').find((r) => /integrated/i.test(txt(r, 'GSTRATEDUTYHEAD')));
    return { name: s.attrs.NAME.trim(), unit: txt(s, 'BASEUNITS') || 'Nos', hsn, gstRate: rate ? txt(rate, 'GSTRATE') || null : null };
  });
  const vouchers: TallyVoucher[] = all(root, 'VOUCHER').map((v) => {
    const lists = [...kids(v, 'ALLLEDGERENTRIES.LIST'), ...kids(v, 'LEDGERENTRIES.LIST')];
    // Item invoices carry their sales / purchase ledger inside the inventory lines.
    for (const inv of [...kids(v, 'ALLINVENTORYENTRIES.LIST'), ...kids(v, 'INVENTORYENTRIES.LIST')]) lists.push(...kids(inv, 'ACCOUNTINGALLOCATIONS.LIST'));
    const entries = lists.map((e) => ({
      ledger: txt(e, 'LEDGERNAME'), amountMinor: amountMinor(txt(e, 'AMOUNT')),
      bills: kids(e, 'BILLALLOCATIONS.LIST').map((b) => ({ name: txt(b, 'NAME'), type: txt(b, 'BILLTYPE'), amountMinor: amountMinor(txt(b, 'AMOUNT')) })).filter((b) => b.name || b.type),
    })).filter((e) => e.ledger && e.amountMinor !== 0n);
    return {
      guid: txt(v, 'GUID') || null, type: (v.attrs.VCHTYPE || txt(v, 'VOUCHERTYPENAME')).trim(), number: txt(v, 'VOUCHERNUMBER'),
      date: tallyDate(txt(v, 'DATE')), party: txt(v, 'PARTYLEDGERNAME') || null, narration: txt(v, 'NARRATION'),
      entries, cancelled: txt(v, 'ISCANCELLED') === 'Yes' || txt(v, 'ISDELETED') === 'Yes',
    };
  });
  return { groups, ledgers, units, items, vouchers };
}
