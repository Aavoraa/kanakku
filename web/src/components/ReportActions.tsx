import { useRef, useState } from 'react';
import { c } from '../api';
import { useApp } from '../state';
import { Icon } from './Icon';

/** The text of each row of a table section, cell by cell (a cell spanning columns is repeated as blanks after it). */
function rows(section: HTMLTableSectionElement | null): string[][] {
  if (!section) return [];
  return [...section.rows].map((tr) => [...tr.cells].flatMap((td) => {
    // Checkboxes and buttons are not data.
    if (td.querySelector('input[type=checkbox]') && !td.textContent?.trim()) return [''];
    const text = (td.innerText || td.textContent || '').replace(/\s+/g, ' ').trim();
    return [text, ...Array.from({ length: Math.max(0, td.colSpan - 1) }, () => '')];
  }));
}

/**
 * "Excel" and "Print / PDF" for a report screen. Excel takes the tables on the page as shown (the server turns amounts
 * into numbers); Print uses the browser, whose "Save as PDF" makes the PDF. Rendered by ScreenHead when exportable.
 */
export function ReportActions() {
  const app = useApp();
  const ref = useRef<HTMLSpanElement>(null);
  const [busy, setBusy] = useState(false);
  const excel = async () => {
    const page = ref.current?.closest('.page') ?? document.querySelector('.page');
    const head = ref.current?.closest('.screen-head');
    if (!page) return;
    const tables = [...page.querySelectorAll('table')].filter((t) => !t.closest('.no-export')).map((t) => ({
      title: t.closest('.panel')?.querySelector(':scope > .panel-head h3')?.textContent?.trim() ?? '',
      head: rows(t.tHead), body: [...t.tBodies].flatMap((b) => rows(b)), foot: rows(t.tFoot),
    })).filter((t) => t.body.length + t.head.length > 0);
    // Figure tiles above the tables go in too, as a small two-column table.
    const tiles = [...page.querySelectorAll('.tiles .tile')].map((t) => [t.querySelector('.tile-label')?.textContent?.trim() ?? '', t.querySelector('.tile-value')?.textContent?.trim() ?? '']);
    if (tiles.length) tables.unshift({ title: 'Summary', head: [], body: tiles, foot: [] });
    if (!tables.length) { app.toast('There is no table on this page to export', 'error'); return; }
    setBusy(true);
    try {
      const res = await fetch(c('/export/xlsx'), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: head?.querySelector('h1')?.textContent ?? document.title, subtitle: head?.querySelector('.sub')?.textContent ?? '', company: app.company.name, tables }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.message ?? `Export failed (${res.status})`);
      const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'report.xlsx';
      const a = document.createElement('a');
      a.href = URL.createObjectURL(await res.blob());
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    } catch (e) { app.toast(e instanceof Error ? e.message : String(e), 'error'); }
    finally { setBusy(false); }
  };
  return (
    <span ref={ref} className="report-actions no-print">
      <button type="button" onClick={() => void excel()} disabled={busy} title="Download this report as an Excel file"><Icon name="doc" size={15} /> {busy ? 'Preparing…' : 'Excel'}</button>
      <button type="button" onClick={() => window.print()} title="Print, or choose Save as PDF in the print window"><Icon name="doc" size={15} /> Print / PDF</button>
    </span>
  );
}
