/** Colours and language, remembered on this phone. */
import { setLanguage, detect } from './i18n.js';
import { state } from './store.js';

const dark = matchMedia('(prefers-color-scheme: dark)');
export const theme = () => localStorage.getItem('ct-theme') || 'auto';
export function applyTheme(name = theme()) {
  if (name === 'auto') localStorage.removeItem('ct-theme'); else localStorage.setItem('ct-theme', name);
  const isDark = name === 'auto' ? dark.matches : name === 'dark';
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
  applyAccent(isDark);
  document.querySelector('meta[name="theme-color"]').content = isDark ? '#121110' : '#f6f4ef';
}
dark.addEventListener('change', () => { if (theme() === 'auto') applyTheme('auto'); });

const channels = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
export function luminance(rgb) { const [r, g, b] = rgb.map(value => { const c = value / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; }
export const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
/** The computer's accent, moved just enough to be read on this background. */
export function readable(hex, background) {
  let rgb = channels(hex);
  const towards = luminance(background) > 0.4 ? 0 : 255;
  for (let i = 0; i < 20 && contrast(rgb, background) < 4.5; i++) rgb = rgb.map(value => Math.round(value + (towards - value) * 0.08));
  return rgb;
}
export function applyAccent(isDark = document.documentElement.dataset.theme === 'dark') {
  const hex = /^#[0-9a-f]{6}$/i.test(state.about?.accent || '') ? state.about.accent : '#d97706';
  const rgb = readable(hex, isDark ? [18, 17, 16] : [246, 244, 239]);
  const style = document.documentElement.style;
  style.setProperty('--accent', `rgb(${rgb.join(' ')})`);
  style.setProperty('--on-accent', contrast(rgb, [255, 255, 255]) >= 4.5 ? '#fff' : '#16130d');
}

export const startLanguage = () => setLanguage(localStorage.getItem('ct-language') || detect());
export function changeLanguage(code) { localStorage.setItem('ct-language', code); location.reload(); }
