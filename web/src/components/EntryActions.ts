import { api, c, ApiError, type VoucherInput } from '../api';
import type { useApp } from '../state';

type App = ReturnType<typeof useApp>;
const message = (e: unknown) => (e instanceof ApiError ? e.message : String(e));

/**
 * Delete an entry: the server posts an exact reversal on the same date, so the books read as if it was never posted,
 * and both leave the Day Book. Deleted entries keeps who deleted it, when and why. One question (the reason) also
 * serves as the confirmation: Cancel stops it.
 */
export async function deleteEntry(app: App, v: { id: string; voucherNo: string; typeName: string }): Promise<boolean> {
  const reason = window.prompt(
    `Delete ${v.typeName} No. ${v.voucherNo}?\n\nIt disappears from the Day Book, ledgers, GST and every report. Deleted entries keeps a record of it.\n\nReason (optional):`, '');
  if (reason === null) return false;
  try {
    await api.post(c(`/vouchers/${v.id}/delete`), { reason });
    app.toast(`Deleted ${v.typeName} No. ${v.voucherNo}`);
    app.bumpData();
    return true;
  } catch (e) {
    app.toast(message(e), 'error');
    return false;
  }
}

/** Edit an entry: opens it in the voucher form; saving replaces it (the old version moves to Deleted entries). */
export async function editEntry(app: App, id: string) {
  try {
    const v = await api.get<{ input: VoucherInput | null; voucherNo: string }>(c(`/vouchers/${id}`));
    if (!v.input) { app.toast('This entry was not made in the voucher form, so it can be deleted but not edited.', 'error'); return; }
    app.go({ screen: 'voucher', params: { input: v.input, alterOf: id, alterNo: v.voucherNo } });
  } catch (e) {
    app.toast(message(e), 'error');
  }
}

/** Delete a party, ledger, item or group that was never used; used ones are switched off instead (the server says so). */
export async function deleteMaster(app: App, kind: 'parties' | 'ledgers' | 'items' | 'groups', id: string, name: string): Promise<boolean> {
  if (!window.confirm(`Delete ${name}? This can't be undone. Only masters never used in an entry can be deleted.`)) return false;
  try {
    await api.delete(c(`/${kind}/${id}`));
    app.toast(`Deleted ${name}`);
    await app.refreshMasters();
    app.bumpData();
    return true;
  } catch (e) {
    app.toast(message(e), 'error');
    return false;
  }
}
