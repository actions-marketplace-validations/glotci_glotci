// Quality checks that run on every translation, with or without an LLM.
// Errors block a translation from being written; warnings are only reported.

const PATTERNS = [
  // i18next / Vue: {{name}}, {{ count }} (MediaWiki magic words like {{PLURAL:$1|a|b}} are skipped)
  { kind: "mustache", re: /\{\{\s*([^{}\s|]+)\s*\}\}/g },
  // Ruby / Rails: %{name}
  { kind: "ruby", re: /%\{\s*[A-Za-z_]\w*\s*\}/g },
  // Symfony: %name%
  { kind: "percent", re: /%[A-Za-z_]\w*%/g },
  // printf: %s, %d, %1$s, %@
  { kind: "printf", re: /%(?:\d+\$)?[sdif@]/g },
];

// HTML-like tags used by rich-text helpers: <b>, </b>, <link>, <0>, <br/>, <span class="x">
const TAG = /<(\/?)([A-Za-z0-9][\w-]*)(?:\s[^<>]*?)?(\/?)>/g;
const VOID_TAGS = new Set(["br", "hr", "img", "input", "wbr"]);

/**
 * Tags that are markup: closed somewhere in the text, self-closing, or void HTML elements.
 * An unpaired "<project>" or "<server-or-group>" is literal text shown to the user, not a tag.
 */
function tags(text) {
  const all = [...text.matchAll(TAG)].map((m) => ({ close: m[1] === "/", name: m[2], self: m[3] === "/" }));
  const closed = new Set(all.filter((t) => t.close).map((t) => t.name));
  return all
    .filter((t) => t.close || t.self || closed.has(t.name) || VOID_TAGS.has(t.name.toLowerCase()))
    .map((t) => `tag:<${t.close ? "/" : ""}${t.name}${t.self ? "/" : ""}>`);
}

/**
 * ICU / Paraglide MessageFormat: arguments ({name}, {0}, {count, plural, ...}, {gender, select, ...})
 * and the selectors of every plural/selectordinal. Text inside the branches of a plural or select
 * ("=1 {session} other {sessions}") is message text, not an argument.
 */
export function parseIcu(text) {
  const s = text.replace(/\{\{[^{}]*\}\}/g, "").replace(/%\{[^{}]*\}/g, "");
  const args = [];
  const plurals = [];
  let i = 0;
  const skipBalanced = () => {
    let depth = 1;
    while (i < s.length && depth) {
      if (s[i] === "{") depth++;
      else if (s[i] === "}") depth--;
      i++;
    }
  };
  const message = () => {
    while (i < s.length && s[i] !== "}") {
      if (s[i] === "{") {
        i++;
        argument();
      } else i++;
    }
  };
  const argument = () => {
    const m = /^\s*([A-Za-z_][\w.]*|\d+)\s*(?:,\s*(\w+)\s*)?/.exec(s.slice(i));
    if (!m) return skipBalanced();
    i += m[0].length;
    const [, name, type] = m;
    if (s[i] === "}") {
      i++;
      args.push(type ? `${name},${type}` : name);
      return;
    }
    if (s[i] !== "," || !type) return skipBalanced();
    i++;
    args.push(`${name},${type}`);
    if (!/^(plural|select|selectordinal)$/.test(type)) return skipBalanced();
    const selectors = new Set();
    for (;;) {
      const o = /^\s*(?:offset:\s*\d+\s*)?([^\s{}]+)\s*\{/.exec(s.slice(i));
      if (!o) break;
      i += o[0].length;
      selectors.add(o[1]);
      message();
      if (s[i] === "}") i++;
    }
    while (i < s.length && /\s/.test(s[i])) i++;
    if (s[i] === "}") i++;
    if (type !== "select") plurals.push({ type: type === "selectordinal" ? "ordinal" : "cardinal", selectors });
  };
  while (i < s.length) {
    message();
    i++; // a stray "}" outside any argument
  }
  return { args, plurals };
}

export function placeholders(text) {
  const found = [];
  for (const { kind, re } of PATTERNS) {
    for (const m of text.matchAll(re)) found.push(`${kind}:${m[0].replace(/\s+/g, "")}`);
  }
  found.push(...tags(text));
  // An argument may repeat once per plural branch, and languages have different numbers of branches.
  for (const a of new Set(parseIcu(text).args)) found.push(`icu:${a}`);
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
  let t = text.replace(/<[^>]+>|%\d*\$?\w/g, " ");
  // Strip placeholders from the inside out, so a whole "{n, plural, one {#} other {#}}" goes.
  for (let prev = ""; prev !== t; ) [prev, t] = [t, t.replace(/\{[^{}]*\}/g, " ")];
  return t.split(/\s+/).filter((w) => /\p{L}{2,}/u.test(w));
}

/**
 * Integers 0..1000 by the plural category the locale selects for them. Categories that only occur
 * for numbers like 1,000,000 (the "many" of Spanish, French, Italian and Portuguese) are left out:
 * nobody writes that branch, and ICU falls back to "other".
 */
const RANGE = Array.from({ length: 1001 }, (_, n) => n);
function categoryNumbers(locale, type) {
  const rules = new Intl.PluralRules(locale, { type });
  const byCat = new Map();
  for (const n of RANGE) {
    const c = rules.select(n);
    if (!byCat.has(c)) byCat.set(c, []);
    byCat.get(c).push(n);
  }
  return byCat;
}

/**
 * CLDR plural categories the locale needs that an ICU plural translation does not provide.
 * A category also counts as covered when explicit selectors cover all of its numbers ("=1" for "one" in German).
 */
export function missingPluralCategories(translation, locale) {
  const missing = new Set();
  for (const { type, selectors } of parseIcu(translation).plurals) {
    let byCat;
    try { byCat = categoryNumbers(locale, type); } catch { return []; }
    const gaps = [];
    for (const [cat, numbers] of byCat) {
      if (cat === "other" || selectors.has(cat)) continue;
      if (numbers.every((n) => selectors.has(`=${n}`))) continue;
      gaps.push(cat);
    }
    // In Russian or Polish, whole numbers never select "other", so "one / few / other" with the
    // "many" wording in "other" renders correctly: "other" can stand in for one missing form.
    if (!byCat.has("other") && gaps.length === 1) continue;
    for (const g of gaps) missing.add(g);
  }
  const order = ["zero", "one", "two", "few", "many"];
  return [...missing].sort((x, y) => order.indexOf(x) - order.indexOf(y));
}

/**
 * A message that reads as a sentence rather than a name or a technical label: at least two words,
 * one of them an ordinary lower-case word ("Export finished", not "Adobe RGB" or "Webhook URL").
 */
function isSentence(text) {
  const words = proseWords(text);
  return words.length >= 2 && words.some((w) => /^\p{Ll}{3,}/u.test(w));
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
  // Names and labels like "AWS Builder ID" or "VS Code / Copilot" are often the same in every language.
  const identical = translation.trim() === source.trim() && proseWords(source).length >= 3 && isSentence(source);
  if (identical) {
    errors.push("translation is identical to the source (left untranslated?)");
  }
  if (!identical && /^(ja|zh|ko)\b/i.test(locale) && isSentence(source) && !CJK.test(translation)) {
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
