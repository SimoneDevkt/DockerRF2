// UI language: Italian (default) and English.
// - t('key', { param }) returns the text in the chosen language; {param} in the text is replaced.
//   Key missing in the chosen language: Italian is used, then the key itself.
// - In the HTML: data-i18n (text), data-i18n-ph (placeholder), data-i18n-title (tooltip).
// - Server messages already come in two languages (fields error/errorEn, line/lineEn, …): loc().
// - Choice saved in the browser; on the first visit the browser language, otherwise Italian.
import it from './i18n/it.js';
import en from './i18n/en.js';

export const LANGS = { it: 'Italiano', en: 'English' };
const DICTS = { it, en };
const KEY = 'rf2manager.lang';

function initialLang() {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved && DICTS[saved]) return saved;
  } catch { /* storage not available */ }
  const browser = (navigator.language ?? '').slice(0, 2).toLowerCase();
  return DICTS[browser] ? browser : 'it';
}

let lang = initialLang();
const listeners = new Set();

export const getLang = () => lang;
export const locale = () => (lang === 'it' ? 'it-IT' : 'en-GB');

export function t(key, params) {
  let s = DICTS[lang][key] ?? DICTS.it[key] ?? key;
  if (params) s = s.replace(/\{(\w+)\}/g, (m, k) => (params[k] ?? m));
  return s;
}

// Text of a server message in the chosen language: obj[field] is Italian, obj[field + 'En'] English
export const loc = (obj, field) => (obj == null ? '' : (lang === 'en' && obj[`${field}En`]) || obj[field] || '');

export function applyStatic(root = document) {
  document.documentElement.lang = lang;
  for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of root.querySelectorAll('[data-i18n-ph]')) el.placeholder = t(el.dataset.i18nPh);
  for (const el of root.querySelectorAll('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle);
}

export function setLang(l) {
  if (!DICTS[l] || l === lang) return;
  lang = l;
  try { localStorage.setItem(KEY, l); } catch { /* storage not available */ }
  applyStatic();
  for (const fn of listeners) fn(l);
}

export const onLangChange = fn => listeners.add(fn);

// for the tests: all the keys of both languages
export const dictionaries = DICTS;
