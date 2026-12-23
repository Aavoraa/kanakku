import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, c } from '../api';
import { useApp } from '../state';
import { ErrorBox, Panel } from './ui';
import { fmtDate } from '../format';

type Role = 'OWNER' | 'ACCOUNTANT' | 'DATA_ENTRY' | 'VIEWER';
export const ROLE_LABEL: Record<Role, string> = { OWNER: 'Owner', ACCOUNTANT: 'Accountant', DATA_ENTRY: 'Data entry', VIEWER: 'Viewer' };
const ROLE_HELP: Record<Role, string> = {
  OWNER: 'Everything, including adding and removing people',
  ACCOUNTANT: 'Everything except managing people',
  DATA_ENTRY: 'Posts new entries, quotations and documents; no reports, no edits or deletes',
  VIEWER: 'Sees entries and reports; changes nothing',
};
interface Member { userId: string; name: string; email: string; role: Role; lastLoginAt: string | null; you: boolean }

/** Settings → People (owners only): who can use this business's books, and what they may do. */
export function People() {
  const app = useApp();
  const [data, setData] = useState<{ members: Member[]; invites: { email: string; role: Role; invitedAt: string }[] } | null>(null);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('DATA_ENTRY');
  const [err, setErr] = useState<{ message: string } | null>(null);
  const load = useCallback(() => api.get<typeof data>(c('/members')).then(setData).catch((e) => setErr({ message: String(e.message) })), []);
  useEffect(() => { void load(); }, [load]);
  const act = async (fn: () => Promise<unknown>, msg: string) => {
    setErr(null);
    try { await fn(); app.toast(msg); await load(); } catch (e) { setErr({ message: e instanceof ApiError ? e.message : String(e) }); }
  };
  return (
    <Panel title="People" wide>
      <p className="muted small">Invite your staff or accountant by email. They create their own login (and password) with that email, and see only this business.
        {app.status.private ? ' On this private site, an invitation is what lets their email sign up.' : ''}</p>
      <form className="inline-form" onSubmit={(e) => { e.preventDefault(); void act(async () => {
        const r = await api.post<{ added: boolean }>(c('/members'), { email, role });
        if (!r.added) app.toast(`Invited. Ask ${email} to open this site and choose Create account with that email.`, 'info');
        setEmail('');
      }, 'Saved'); }}>
        <label className="grow">Email<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" required /></label>
        <label>Role<select value={role} onChange={(e) => setRole(e.target.value as Role)}>
          {(['ACCOUNTANT', 'DATA_ENTRY', 'VIEWER'] as Role[]).map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
        </select></label>
        <button className="primary" type="submit">Invite</button>
      </form>
      <p className="muted small">{ROLE_LABEL[role]}: {ROLE_HELP[role]}.</p>
      <ErrorBox error={err} />
      {data && (
        <table className="list">
          <thead><tr><th>Name</th><th>Role</th><th>Last signed in</th><th /></tr></thead>
          <tbody>
            {data.members.map((m) => (
              <tr key={m.userId}>
                <td>{m.name}{m.you && <span className="tag">you</span>}<div className="muted small">{m.email}</div></td>
                <td>{m.you ? ROLE_LABEL[m.role] : (
                  <select value={m.role} aria-label={`Role of ${m.name}`} onChange={(e) => void act(() => api.patch(c(`/members/${m.userId}`), { role: e.target.value }), `${m.name} is now ${ROLE_LABEL[e.target.value as Role]}`)}>
                    {(['OWNER', 'ACCOUNTANT', 'DATA_ENTRY', 'VIEWER'] as Role[]).map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
                  </select>)}</td>
                <td className="nowrap small">{m.lastLoginAt ? fmtDate(m.lastLoginAt.slice(0, 10)) : <span className="muted">not yet</span>}</td>
                <td className="row-actions">{!m.you && <button className="small danger" onClick={() => { if (window.confirm(`Remove ${m.name} from this business? They will no longer see its books.`)) void act(() => api.delete(c(`/members/${m.userId}`)), `${m.name} removed`); }}>Remove</button>}</td>
              </tr>
            ))}
            {data.invites.map((i) => (
              <tr key={i.email} className="switched-off">
                <td>{i.email}<div className="muted small">invited {fmtDate(i.invitedAt.slice(0, 10))}, has not signed up yet</div></td>
                <td>{ROLE_LABEL[i.role]}</td><td />
                <td className="row-actions"><button className="small" onClick={() => void act(() => api.post(c('/members/revoke-invite'), { email: i.email }), 'Invitation withdrawn')}>Withdraw</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}
