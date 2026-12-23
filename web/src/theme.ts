/** Light, dark, or follow the computer (Auto). One design, "clean professional", in a light and a dark version.
 * Remembered per browser; applied before the first paint (main.tsx). Light until someone picks another; anyone who had
 * picked a look that no longer exists (Max) gets Light. */
export type Theme = 'system' | 'light' | 'dark';
const KEY = 'kannaku.look';

export function loadTheme(): Theme {
  try { const t = localStorage.getItem(KEY); return t === 'dark' || t === 'system' ? t : 'light'; } catch { return 'light'; }
}

export function applyTheme(t: Theme) {
  const root = document.documentElement;
  if (t === 'system') delete root.dataset.theme; else root.dataset.theme = t;
  try { localStorage.setItem(KEY, t); } catch { /* storage blocked */ }
}
