import type { Route } from './state';
import type { IconName } from './components/Icon';

/** One place for where everything lives: the sidebar, the Ctrl+K palette and the Home letter keys all read this. */
export interface NavItem { label: string; route: Route; icon: IconName; key?: string; badge?: 'documents' | 'alerts' }
export interface NavGroup { title: string | null; items: NavItem[] }

export const NAV: NavGroup[] = [
  { title: null, items: [{ label: 'Home', route: { screen: 'gateway' }, icon: 'home', key: 'Alt+H' }] },
  {
    title: 'Transactions', items: [
      { label: 'Sales', route: { screen: 'voucher', params: { type: 'SALES' } }, icon: 'sales', key: 'F8' },
      { label: 'Quotations & orders', route: { screen: 'sales-docs', params: { kind: 'QUOTATION' } }, icon: 'doc', key: 'Q' },
      { label: 'Purchase', route: { screen: 'voucher', params: { type: 'PURCHASE' } }, icon: 'purchase', key: 'F9' },
      { label: 'Receipt', route: { screen: 'voucher', params: { type: 'RECEIPT' } }, icon: 'receipt', key: 'F6' },
      { label: 'Payment', route: { screen: 'voucher', params: { type: 'PAYMENT' } }, icon: 'payment', key: 'F5' },
      { label: 'Journal', route: { screen: 'voucher', params: { type: 'JOURNAL' } }, icon: 'journal', key: 'F7' },
      { label: 'Day Book', route: { screen: 'daybook' }, icon: 'daybook', key: 'D' },
      { label: 'Documents', route: { screen: 'review' }, icon: 'upload', key: 'R', badge: 'documents' },
      { label: 'Petty cash', route: { screen: 'petty-cash' }, icon: 'petty', key: 'E' },
      { label: 'Bank reconciliation', route: { screen: 'bank-rec' }, icon: 'bank', key: 'K' },
      { label: 'Repeating entries', route: { screen: 'recurring' }, icon: 'clock', key: 'W' },
      { label: 'Payroll', route: { screen: 'payroll' }, icon: 'users', key: 'Z' },
    ],
  },
  {
    title: 'Reports', items: [
      { label: 'Trial Balance', route: { screen: 'tb' }, icon: 'scale', key: 'T' },
      { label: 'Profit & Loss', route: { screen: 'pl' }, icon: 'trend', key: 'P' },
      { label: 'Balance Sheet', route: { screen: 'bs' }, icon: 'building', key: 'B' },
      { label: 'Cash flow', route: { screen: 'cash-flow' }, icon: 'cash', key: 'I' },
      { label: 'Budget vs actual', route: { screen: 'budget' }, icon: 'scale', key: 'J' },
      { label: 'Cost centres', route: { screen: 'cost-centres' }, icon: 'building', key: 'V' },
      { label: 'Receivables', route: { screen: 'ageing', params: { side: 'receivable' } }, icon: 'arrowIn', key: 'A' },
      { label: 'Payables', route: { screen: 'ageing', params: { side: 'payable' } }, icon: 'arrowOut', key: 'Y' },
      { label: 'Ledger', route: { screen: 'ledger' }, icon: 'ledger', key: 'L' },
      { label: 'Stock', route: { screen: 'stock' }, icon: 'box', key: 'S' },
    ],
  },
  {
    title: 'GST & compliance', items: [
      { label: 'GST Summary', route: { screen: 'gst' }, icon: 'percent', key: 'G' },
      { label: 'GST returns', route: { screen: 'gst-returns' }, icon: 'upload', key: 'N' },
      { label: 'Compliance calendar', route: { screen: 'compliance' }, icon: 'calendar', key: 'C', badge: 'alerts' },
    ],
  },
  {
    title: 'Masters & tools', items: [
      { label: 'Masters', route: { screen: 'masters' }, icon: 'users', key: 'M' },
      { label: 'Assets & upkeep', route: { screen: 'assets' }, icon: 'tool', key: 'F' },
      { label: 'Import from Tally', route: { screen: 'tally' }, icon: 'upload', key: 'X' },
      { label: 'Upkeep', route: { screen: 'upkeep' }, icon: 'shield', key: 'U' },
      { label: 'Settings', route: { screen: 'settings' }, icon: 'settings', key: 'O' },
    ],
  },
];

/** The menu for a role: data entry sees the entry screens only, viewers everything but the entry forms and settings. */
const DATA_ENTRY_SCREENS = new Set(['gateway', 'voucher', 'daybook', 'review', 'petty-cash', 'sales-docs', 'masters']);
export function navFor(role: string | undefined): NavGroup[] {
  const keep = (i: NavItem) => role === 'DATA_ENTRY' ? DATA_ENTRY_SCREENS.has(i.route.screen)
    : role === 'VIEWER' ? !['voucher', 'settings', 'upkeep'].includes(i.route.screen) : true;
  return NAV.map((g) => ({ ...g, items: g.items.filter(keep) })).filter((g) => g.items.length > 0);
}

/** Single letters that open a page from Home (as on the old Gateway). */
export const LETTER_KEYS = NAV.flatMap((g) => g.items).filter((i) => i.key && /^[A-Z]$/.test(i.key));

/** Is this nav item the page being shown? (Vouchers match on their type too.) */
export function isActive(item: NavItem, route: Route): boolean {
  if (item.route.screen !== route.screen) {
    return item.route.screen === 'review' && route.screen === 'review-doc';
  }
  if (route.screen === 'voucher') return (route.params?.type ?? route.params?.input?.voucherType) === item.route.params?.type;
  if (route.screen === 'ageing') return (route.params?.side ?? 'receivable') === item.route.params?.side;
  return true;
}
