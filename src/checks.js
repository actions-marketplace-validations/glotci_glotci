// Quality checks that run on every translation, with or without an LLM.
// Errors block a translation from being written; warnings are only reported.

const PATTERNS = [
  // i18next / Vue: {{name}}, {{ count }}
  { kind: "mustache", re: /\{\{\s*([^{}\s]+)\s*\}\}/g },
  // Ruby / Rails: %{name}
  { kind: "ruby", re: /%\{\s*[A-Za-z_]\w*\s*\}/g },
  // Symfony: %name%
  { kind: "percent", re: /%[A-Za-z_]\w*%/g },
  // printf: %s, %d, %1$s, %@
  { kind: "printf", re: /%(?:\d+\$)?[sdif@]/g },
  // HTML-like tags used by rich-text helpers: <b>, </b>, <link>, <0>
  { kind: "tag", re: /<\/?([A-Za-z0-9][\w-]*)[^<>]*?\/?>/g },
];

/** ICU / Paraglide arguments: {name}, {count, plural, ...}, {gender, select, ...} */
function icuArguments(text) {
  const withoutMustache = text.replace(/\{\{[^{}]*\}\}/g, "").replace(/%\{[^{}]*\}/g, "");
  const args = [];
  const re = /\{\s*([A-Za-z_][\w.]*)\s*(?:,\s*(\w+))?\s*[,}]/g;
  let m;
  while ((m = re.exec(withoutMustache))) args.push(m[2] ? `${m[1]},${m[2]}` : m[1]);
  return args;
}

export function placeholders(text) {
  const found = [];
  for (const { kind, re } of PATTERNS) {
    for (const m of text.matchAll(re)) found.push(`${kind}:${m[0].replace(/\s+/g, "")}`.replace(/^tag:<(\/?)([\w-]+).*$/, "tag:<$1$2>"));
  }
  for (const a of icuArguments(text)) found.push(`icu:${a}`);
  return found.sort();
}

function diffMultiset(a, b) {
  const counts = new Map();
  for (const x of a) counts.set(x, (counts.get(x) ?? 0) + 1);
  for (const x of b) counts.set(x, (counts.get(x) ?? 0) - 1);
  const missing = [];
  const extra = [];
  for (const [k, n] of counts) {
    if (n > 0) missing.push(k);
    if (n < 0) extra.push(k);
  }
  return { missing, extra };
}

function pretty(p) {
  return p.replace(/^(mustache|ruby|percent|printf|tag|icu):/, "");
}

/** Glossary entries: "Term": "*" keeps the term untranslated; "term": { "de": "Begriff" } enforces a translation. */
export function glossaryFor(glossary, sourceText, locale) {
  const hits = [];
  for (const [term, rule] of Object.entries(glossary ?? {})) {
    const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(term)}($|[^\\p{L}\\p{N}])`, "iu");
    if (!re.test(sourceText)) continue;
    if (rule === "*") hits.push({ term, expected: term, keep: true });
    else if (rule && typeof rule === "object" && typeof rule[locale] === "string") hits.push({ term, expected: rule[locale] });
  }
  return hits;
}

/**
 * Glossary match that tolerates inflection (Polish "faktura" -> "fakturę", "faktur";
 * German "Rechnung" -> "Rechnungen"): each word of the expected term must appear with
 * at least its first ~70% of letters. Words of 4 letters or fewer must match exactly.
 * Kept-as-is terms ("*") are compared exactly.
 */
export function containsTerm(translation, expected, exact = false) {
  const text = translation.toLowerCase();
  if (exact) return text.includes(expected.toLowerCase());
  return expected
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => {
      const letters = [...word];
      const stem = letters.length <= 4 ? word : letters.slice(0, Math.max(4, Math.ceil(letters.length * 0.7))).join("");
      return text.includes(stem);
    });
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const MODEL_NOTE = /\((note|uwaga|hinweis|remarque|nota)\s*:|^\s*(translation|tłumaczenie|übersetzung|traduction)\s*:/iu;

/** Words of prose in a message, ignoring placeholders and tags. */
function proseWords(text) {
  return text.replace(/\{[^{}]*\}|<[^>]+>|%\d*\$?\w/g, " ").split(/\s+/).filter((w) => /\p{L}{2,}/u.test(w)).length;
}

/** CLDR plural categories the locale needs that an ICU plural translation does not provide. */
export function missingPluralCategories(translation, locale) {
  let needed;
  try { needed = new Intl.PluralRules(locale).resolvedOptions().pluralCategories; } catch { return []; }
  const have = new Set([...translation.matchAll(/\b(zero|one|two|few|many|other)\s*\{/g)].map((m) => m[1]));
  return needed.filter((c) => !have.has(c));
}

export function checkTranslation({ source, translation, locale, glossary, maxLengthRatio = 2.5 }) {
  const errors = [];
  const warnings = [];
  if (typeof translation !== "string" || translation.trim() === "") {
    if (source.trim() !== "") errors.push("translation is empty");
    return { errors, warnings };
  }
  const { missing, extra } = diffMultiset(placeholders(source), placeholders(translation));
  if (missing.length) errors.push(`missing placeholder(s): ${missing.map(pretty).join(", ")}`);
  if (extra.length) errors.push(`unexpected placeholder(s): ${extra.map(pretty).join(", ")}`);
  if (/\{\s*\w+\s*,\s*plural\s*,/.test(source) && !/\bother\s*\{/.test(translation)) {
    errors.push(`plural message is missing the required "other" case`);
  }
  if (/\{\s*\w+\s*,\s*plural\s*,/.test(source) && /\bother\s*\{/.test(translation)) {
    const missingCats = missingPluralCategories(translation, locale);
    if (missingCats.length) errors.push(`plural message is missing the ${locale} case(s): ${missingCats.join(", ")}`);
  }
  if (translation.trim() === source.trim() && proseWords(source) >= 3) {
    errors.push("translation is identical to the source (left untranslated?)");
  }
  if (/^(ja|zh|ko)\b/i.test(locale) && proseWords(source) >= 2 && !CJK.test(translation)) {
    errors.push(`translation has no ${locale} script characters`);
  }
  if (MODEL_NOTE.test(translation) && !MODEL_NOTE.test(source)) {
    errors.push("translation contains a note from the model");
  }
  for (const { term, expected, keep } of glossaryFor(glossary, source, locale)) {
    if (!containsTerm(translation, expected, keep)) {
      errors.push(`glossary: "${term}" must be rendered as "${expected}"`);
    }
  }
  if (source.length >= 8 && translation.length / source.length > maxLengthRatio) {
    warnings.push(`translation is ${(translation.length / source.length).toFixed(1)}x longer than the source`);
  }
  return { errors, warnings };
}
