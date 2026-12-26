/** The page's texts, in the phone's language or the one picked in its settings. */
import en from './locales/en.js';

export const LANGUAGES = { fr: 'Français', en: 'English', es: 'Español', 'pt-BR': 'Português (Brasil)', id: 'Bahasa Indonesia', 'zh-CN': '简体中文' };
const LOADERS = {
  fr: () => import('./locales/fr.js'), es: () => import('./locales/es.js'), id: () => import('./locales/id.js'),
  'zh-CN': () => import('./locales/zh-CN.js'), 'pt-BR': () => import('./locales/pt-BR.js'),
};
let texts = en;
export let language = 'en';

export function detect(wanted = navigator.languages || [navigator.language]) {
  for (const tag of wanted) {
    const base = String(tag).toLowerCase().split('-')[0];
    const match = Object.keys(LANGUAGES).find(code => code.toLowerCase() === String(tag).toLowerCase()) || Object.keys(LANGUAGES).find(code => code.toLowerCase().split('-')[0] === base);
    if (match) return match;
  }
  return 'en';
}

export async function setLanguage(code) {
  language = LANGUAGES[code] ? code : 'en';
  texts = en;
  if (LOADERS[language]) {
    try { texts = (await LOADERS[language]()).default; } catch (err) { console.warn('[i18n]', err); language = 'en'; }
  }
  document.documentElement.lang = language;
}

/** `{count}` picks between `key.one` and `key.other`. */
export function t(key, values) {
  let text = texts[key] ?? en[key];
  if (values && 'count' in values) {
    const form = new Intl.PluralRules(language).select(values.count) === 'one' ? 'one' : 'other';
    text = texts[`${key}.${form}`] ?? texts[`${key}.other`] ?? en[`${key}.${form}`] ?? text;
  }
  if (text === undefined) return key;
  return values ? text.replace(/\{(\w+)\}/g, (whole, name) => (name in values ? values[name] : whole)) : text;
}
export const has = key => key in en;
