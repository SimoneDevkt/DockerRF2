// Texts in two languages (Italian and English) of the messages the manager sends to the UI:
// API errors, the instance's last error and log lines. Italian stays the main text (console, error
// message); English travels alongside and the browser picks the one of its language. The fixed UI
// texts are in the dictionaries in public/i18n/ instead.

// Bilingual text: { it, en }
export const L = (it, en) => ({ it, en });

// Italian / English text of a message: plain string (same in both languages) or { it, en }
export const textIt = m => (m == null ? '' : typeof m === 'string' ? m : m.it);
export const textEn = m => (m == null ? '' : typeof m === 'string' ? m : (m.en ?? m.it));

// Error with bilingual text; extra: other properties (e.g. { status: 404 })
export function E(it, en, extra) {
  const e = new Error(it);
  e.en = en;
  return extra ? Object.assign(e, extra) : e;
}

// English text of any error: Node's and external programs' errors are already in English
export const errEn = e => e?.en ?? e?.message ?? String(e);

// Bilingual message built from an error: fn(errorText) for each language
export const fromErr = (e, it, en) => L(it(e?.message ?? String(e)), en(errEn(e)));
