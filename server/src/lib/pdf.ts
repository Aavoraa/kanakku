/**
 * A very small PDF writer for plain documents (statements, slips): A4 pages of text in the three fonts every PDF
 * reader has built in (Helvetica, Helvetica-Bold, Courier for columns that must line up), with thin rules. No images,
 * no embedded fonts, so no extra package. Text is Latin-1: "₹" is written as "Rs." and other characters outside it
 * become "?", since the built-in fonts cannot show them.
 */
export type Font = 'F1' | 'F2' | 'F3';   // Helvetica, Helvetica-Bold, Courier
export interface PdfLine { text?: string; font?: Font; size?: number; x?: number; gapBefore?: number; rule?: boolean; pageBreak?: boolean }

const W = 595.28, H = 841.89, MARGIN = 50;

function latin1(s: string) {
  return s.replace(/₹\s?/g, 'Rs. ').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
}
const esc = (s: string) => latin1(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

export function pdfDocument(lines: PdfLine[], title = 'Document'): Buffer {
  const pages: string[] = [];
  let ops: string[] = [];
  let y = H - MARGIN;
  const newPage = () => { if (ops.length) pages.push(ops.join('\n')); ops = []; y = H - MARGIN; };
  for (const l of lines) {
    if (l.pageBreak) { if (ops.length) newPage(); continue; }
    const size = l.size ?? 10;
    const step = size * 1.35 + (l.gapBefore ?? 0);
    if (y - step < MARGIN) newPage();
    y -= step;
    if (l.rule) { ops.push(`0.6 w 0.75 G ${MARGIN} ${(y + size * 0.6).toFixed(2)} m ${W - MARGIN} ${(y + size * 0.6).toFixed(2)} l S`); continue; }
    if (l.text) ops.push(`BT /${l.font ?? 'F1'} ${size} Tf ${(MARGIN + (l.x ?? 0)).toFixed(2)} ${y.toFixed(2)} Td (${esc(l.text)}) Tj ET`);
  }
  newPage();
  if (!pages.length) pages.push('');

  const objs: string[] = [];
  const add = (s: string) => { objs.push(s); return objs.length; };
  const catalog = add('');                     // filled in below, once the pages object number is known
  const pagesObj = add('');
  const fonts = ['Helvetica', 'Helvetica-Bold', 'Courier'].map((f) => add(`<< /Type /Font /Subtype /Type1 /BaseFont /${f} /Encoding /WinAnsiEncoding >>`));
  const kids: number[] = [];
  for (const content of pages) {
    const stream = add(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${W} ${H}] /Contents ${stream} 0 R /Resources << /Font << /F1 ${fonts[0]} 0 R /F2 ${fonts[1]} 0 R /F3 ${fonts[2]} 0 R >> >> >>`));
  }
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  const info = add(`<< /Title (${esc(title)}) /Producer (Kannaku AI) >>`);

  let out = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(Buffer.byteLength(out, 'latin1')); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
