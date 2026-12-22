/** Theme preference. `public/theme.js` applies the same rule before paint. */
export type ThemePreference = 'system' | 'light' | 'dark';

const KEY = 'chatglm-theme';
const DARK = '(prefers-color-scheme: dark)';

export function readTheme(): ThemePreference {
  try {
    const saved = localStorage.getItem(KEY);
    return saved === 'light' || saved === 'dark' ? saved : 'system';
  } catch {
    return 'system';
  }
}

export function applyTheme(preference: ThemePreference): void {
  const dark =
    preference === 'dark' ||
    (preference === 'system' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia(DARK).matches);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
}

export function saveTheme(preference: ThemePreference): void {
  try {
    if (preference === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, preference);
  } catch {
    // Storage disabled: the choice lasts for this page only.
  }
  applyTheme(preference);
}

/** Follows the OS while the preference is "system". */
export function watchSystemTheme(): () => void {
  if (typeof window.matchMedia !== 'function') return () => {};
  const mq = window.matchMedia(DARK);
  const onChange = () => {
    if (readTheme() === 'system') applyTheme('system');
  };
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
}
