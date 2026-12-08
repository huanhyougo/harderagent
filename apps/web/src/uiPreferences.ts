export type ThemeMode = 'system' | 'daylight' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';
export type ScalePreference = 'auto' | number;

const THEME_KEY = 'harder.theme';
const SCALE_KEY = 'harder.uiScale';

export const UI_SCALE_MIN = 80;
export const UI_SCALE_MAX = 120;

export function readThemeMode(): ThemeMode {
  try {
    const raw = localStorage.getItem(THEME_KEY);
    if (raw === 'system' || raw === 'daylight' || raw === 'light' || raw === 'dark') return raw;
  } catch {}
  return 'system';
}

export function writeThemeMode(mode: ThemeMode) {
  try { localStorage.setItem(THEME_KEY, mode); } catch {}
}

export function resolveTheme(mode: ThemeMode, now = new Date()): ResolvedTheme {
  if (mode === 'light' || mode === 'dark') return mode;
  if (mode === 'daylight') {
    const minutes = now.getHours() * 60 + now.getMinutes();
    return minutes >= 6 * 60 + 30 && minutes < 18 * 60 + 30 ? 'light' : 'dark';
  }
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return 'dark';
}

export function readScalePreference(): ScalePreference {
  try {
    const raw = localStorage.getItem(SCALE_KEY);
    if (!raw || raw === 'auto') return 'auto';
    const num = Number(raw);
    if (Number.isFinite(num)) return Math.max(UI_SCALE_MIN, Math.min(UI_SCALE_MAX, Math.round(num)));
  } catch {}
  return 'auto';
}

export function writeScalePreference(pref: ScalePreference) {
  try { localStorage.setItem(SCALE_KEY, String(pref)); } catch {}
}

export function computeAutoUiScalePct(width: number, height: number): number {
  if (width >= 1760 && height >= 980) return 105;
  if (width >= 1400 && height >= 840) return 100;
  if (width >= 1100 && height >= 700) return 94;
  if (width <= 760) return 95;
  return 90;
}

export function resolveScalePct(pref: ScalePreference, width = typeof window !== 'undefined' ? window.innerWidth : 1440, height = typeof window !== 'undefined' ? window.innerHeight : 900): number {
  if (pref === 'auto') return computeAutoUiScalePct(width, height);
  return Math.max(UI_SCALE_MIN, Math.min(UI_SCALE_MAX, Math.round(pref)));
}

export function applyUiPreferencesToDom(themeMode: ThemeMode, scalePref: ScalePreference): { resolvedTheme: ResolvedTheme; scalePct: number } {
  const resolvedTheme = resolveTheme(themeMode);
  const scalePct = resolveScalePct(scalePref);
  const root = document.documentElement;
  root.dataset.theme = resolvedTheme;
  root.dataset.themeMode = themeMode;
  root.style.setProperty('--ui-scale', (scalePct / 100).toFixed(2));
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', resolvedTheme === 'light' ? '#ffffff' : '#000000');
  return { resolvedTheme, scalePct };
}
