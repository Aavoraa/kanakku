import { useEffect, useRef, useState } from 'react';
import { useApp } from '../state';
import { Kbd } from './ui';
import type { VoucherType } from '../api';

/** Every kind of entry, with the key that opens it from anywhere. */
const ENTRIES: [VoucherType, string, string, string][] = [
  ['SALES', 'Sales', 'F8', 'Invoice to a customer'],
  ['PURCHASE', 'Purchase', 'F9', 'Bill from a supplier'],
  ['RECEIPT', 'Receipt', 'F6', 'Money received'],
  ['PAYMENT', 'Payment', 'F5', 'Money paid'],
  ['JOURNAL', 'Journal', 'F7', 'Adjustments, Dr/Cr lines'],
  ['CONTRA', 'Contra', 'F4', 'Cash ↔ bank, bank ↔ bank'],
  ['CREDIT_NOTE', 'Credit Note', 'Alt+F6', 'Sales return or discount'],
  ['DEBIT_NOTE', 'Debit Note', 'Alt+F5', 'Purchase return'],
];

/** "+ New entry": opens any voucher form by click, for those who don't use the function keys (or are on a phone). */
export function NewEntryMenu({ label = 'New entry', primary = true }: { label?: string; primary?: boolean }) {
  const app = useApp();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', esc, true);
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('keydown', esc, true); };
  }, [open]);
  return (
    <div className="new-entry" ref={box}>
      <button className={primary ? 'primary' : ''} onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open}>+ {label}</button>
      {open && (
        <div className="menu-pop right" role="menu">
          {ENTRIES.map(([type, name, key, hint]) => (
            <button key={type} role="menuitem" onClick={() => { setOpen(false); app.go({ screen: 'voucher', params: { type } }); }}>
              <span><strong>{name}</strong><Kbd>{key}</Kbd></span>
              <small>{hint}</small>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
