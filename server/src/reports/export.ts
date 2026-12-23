import ExcelJS from 'exceljs';
import { invalid } from '../lib/errors';

/**
 * Any report as an Excel file. The browser sends the report's tables as text (exactly what is on screen); amounts
 * become real numbers so they can be added up, with "Dr"/"Cr" kept in the number format. Text is always stored as
 * text, never as a formula, so a cell that starts with "=" cannot run anything when the file is opened.
 */
export interface ExportTable { title?: string; head: string[][]; body: string[][]; foot: string[][] }
export interface ExportInput { title: string; subtitle?: string; company: string; tables: ExportTable[] }

const MAX_ROWS = 20_000, MAX_COLS = 40, MAX_CELL = 2_000;
const AMOUNT = /^(-)?₹?\s?((?:\d{1,3})(?:,\d{2,3})*(?:\.\d+)?|\d+(?:\.\d+)?)(?:\s?(Dr|Cr))?$/;
const PCT = /^(-?\d+(?:\.\d+)?)%$/;

function clean(input: unknown): ExportInput {
  const o = (input ?? {}) as Record<string, unknown>;
  const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
  const grid = (v: unknown): string[][] => (Array.isArray(v) ? v.slice(0, MAX_ROWS).map((r) => (Array.isArray(r) ? r.slice(0, MAX_COLS).map((c) => str(c, MAX_CELL)) : [])) : []);
  if (!Array.isArray(o.tables) || o.tables.length === 0) throw invalid('Nothing to export');
  const tables = o.tables.slice(0, 20).map((t) => {
    const x = (t ?? {}) as Record<string, unknown>;
    return { title: str(x.title), head: grid(x.head), body: grid(x.body), foot: grid(x.foot) };
  });
  if (tables.reduce((n, t) => n + t.body.length + t.head.length + t.foot.length, 0) > MAX_ROWS) throw invalid('That report is too long to export');
  return { title: str(o.title) || 'Report', subtitle: str(o.subtitle, 300), company: str(o.company), tables };
}

/** "1,23,456.00 Dr" → 123456 with a Dr format; "18%" → 0.18; anything else stays text. */
function cellValue(text: string): { value: string | number; numFmt?: string } {
  const t = text.trim();
  const m = AMOUNT.exec(t);
  if (m && /\d/.test(m[2])) {
    const n = Number(m[2].replace(/,/g, '')) * (m[1] ? -1 : 1);
    const decimals = m[2].includes('.') ? '0.00' : '0';
    return { value: n, numFmt: m[3] ? `#,##${decimals} "${m[3]}"` : `#,##${decimals};-#,##${decimals}` };
  }
  const p = PCT.exec(t);
  if (p) return { value: Number(p[1]) / 100, numFmt: '0.##%' };
  return { value: t };
}

export async function reportXlsx(raw: unknown): Promise<{ file: Buffer; name: string }> {
  const r = clean(raw);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Kannaku AI';
  const ws = wb.addWorksheet(r.title.replace(/[\\/*?:[\]]/g, ' ').slice(0, 31) || 'Report', { views: [{ state: 'frozen', ySplit: 0 }] });
  ws.addRow([r.company]).font = { bold: true, size: 13 };
  ws.addRow([r.title]).font = { bold: true, size: 12 };
  if (r.subtitle) ws.addRow([r.subtitle]).font = { italic: true, color: { argb: 'FF667085' } };
  const widths: number[] = [];
  const put = (cells: string[], style: 'head' | 'body' | 'foot') => {
    const row = ws.addRow([]);
    cells.forEach((text, i) => {
      const cell = row.getCell(i + 1);
      const v = style === 'head' ? { value: text } : cellValue(text);
      cell.value = v.value;                       // a string here is plain text, never a formula
      if (v.numFmt) { cell.numFmt = v.numFmt; cell.alignment = { horizontal: 'right' }; }
      if (style !== 'body') cell.font = { bold: true };
      if (style === 'head') cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F2F6' } };
      widths[i] = Math.max(widths[i] ?? 8, Math.min(60, text.length + 2));
    });
  };
  for (const t of r.tables) {
    ws.addRow([]);
    if (t.title) ws.addRow([t.title]).font = { bold: true };
    t.head.forEach((h) => put(h, 'head'));
    t.body.forEach((b) => put(b, 'body'));
    t.foot.forEach((f) => put(f, 'foot'));
  }
  widths.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  const file = Buffer.from(await wb.xlsx.writeBuffer());
  const name = `${r.title} ${r.subtitle ?? ''}`.replace(/[^\w\- ]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'report';
  return { file, name: `${name}.xlsx` };
}
