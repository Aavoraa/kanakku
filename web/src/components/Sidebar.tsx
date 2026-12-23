import { useEffect, useState } from 'react';
import { api, c } from '../api';
import { useApp } from '../state';
import { navFor, isActive } from '../nav';
import { Icon } from './Icon';

const MINI_KEY = 'kannaku.nav';
const loadMini = () => { try { return localStorage.getItem(MINI_KEY) === 'mini'; } catch { return false; } };

/**
 * Left navigation: every page, grouped, with its shortcut key and live counts. On a computer it can be minimized to
 * a strip of icons (remembered per browser; each icon keeps its name as a tooltip). On a phone it slides in as a drawer.
 */
export function Sidebar({ open, onClose }: { open: boolean; onClose: () => void }) {
  const app = useApp();
  const [mini, setMini] = useState(loadMini);
  const toggleMini = () => setMini((m) => {
    try { localStorage.setItem(MINI_KEY, m ? 'full' : 'mini'); } catch { /* storage blocked */ }
    return !m;
  });
  const [counts, setCounts] = useState<{ pendingDocuments: number; overdue: number; dueSoon: number } | null>(null);
  useEffect(() => {
    let live = true;
    void api.get<typeof counts>(c('/counts')).then((x) => { if (live) setCounts(x); }).catch(() => {});
    return () => { live = false; };
  }, [app.dataVersion, app.company.id]);
  const badge = (b?: 'documents' | 'alerts') => {
    if (!counts || !b) return null;
    if (b === 'documents' && counts.pendingDocuments) return <span className="nav-badge">{counts.pendingDocuments}</span>;
    if (b === 'alerts' && counts.overdue + counts.dueSoon) return <span className={`nav-badge ${counts.overdue ? 'bad' : ''}`}>{counts.overdue + counts.dueSoon}</span>;
    return null;
  };
  return (
    <>
      <div className={`sidebar-scrim ${open ? 'show' : ''}`} onClick={onClose} aria-hidden />
      <nav className={`sidebar ${open ? 'open' : ''} ${mini ? 'mini' : ''}`} aria-label="Main">
        <button className="brand" onClick={() => { app.open({ screen: 'gateway' }); onClose(); }} title="Home (Alt+H)">
          <span className="brand-mark" aria-hidden>K</span>
          <span className="brand-name">Kannaku <b>AI</b></span>
        </button>
        <div className="nav-scroll">
          {navFor(app.company.role).map((g) => (
            <div key={g.title ?? 'top'} className="nav-group">
              {g.title && <div className="nav-title">{g.title}</div>}
              {g.items.map((it) => {
                const active = isActive(it, app.route);
                return (
                  <button key={it.label} className={`nav-item ${active ? 'active' : ''}`} aria-current={active ? 'page' : undefined}
                    onClick={() => { app.open(it.route); onClose(); }} title={it.key ? `${it.label} (${it.key})` : it.label}>
                    <Icon name={it.icon} />
                    <span className="nav-label">{it.label}</span>
                    {badge(it.badge)}
                    {it.key && <kbd className="nav-key">{it.key}</kbd>}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        <div className="sidebar-foot muted small">
          <span className="foot-tip">Letters open pages from Home · <kbd>Ctrl+K</kbd> finds anything</span>
          <button className="ghost mini-toggle" onClick={toggleMini} aria-pressed={mini}
            aria-label={mini ? 'Expand the menu' : 'Minimize the menu'} title={mini ? 'Expand the menu' : 'Minimize the menu to icons'}>
            <Icon name={mini ? 'expand' : 'collapse'} size={18} /><span className="mini-label">Minimize</span>
          </button>
        </div>
      </nav>
    </>
  );
}
