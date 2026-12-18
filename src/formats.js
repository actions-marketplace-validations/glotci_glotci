// Reading and writing message files: JSON (i18next, next-intl, Paraglide/inlang) and
// YAML (Rails, Symfony, vue-i18n).
// Keys are handled as paths (arrays of segments) so nested and flat files both
// round-trip without changing their structure.

import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";

export const META_KEYS = new Set(["$schema"]);
export const MESSAGE_EXTENSIONS = [".json", ".yml", ".yaml"];

export function isYaml(file) {
  return /\.ya?ml$/i.test(file);
}

export function readJsonFile(file) {
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, "utf8");
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new Error(`Cannot parse JSON in ${file}: ${err.message}`);
  }
}

export function writeJsonFile(file, data, indent = 2) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, indent) + "\n", "utf8");
}

function readYamlFile(file) {
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  let doc;
  try {
    doc = YAML.parse(raw, { merge: true, uniqueKeys: false });
  } catch (err) {
    throw new Error(`Cannot parse YAML in ${file}: ${err.message}`);
  }
  if (doc == null) return {};
  if (typeof doc !== "object" || Array.isArray(doc)) throw new Error(`Expected a mapping of keys at the top of ${file}`);
  return doc;
}

const sameLocale = (a, b) => String(a).toLowerCase().replace(/_/g, "-") === String(b).toLowerCase().replace(/_/g, "-");

/**
 * Rails-style YAML files wrap all messages in a key named after the locale ("en:").
 * Returns that key when `data` is wrapped this way, otherwise null.
 */
export function localeRoot(data, locale) {
  if (!data || typeof data !== "object") return null;
  const keys = Object.keys(data);
  if (keys.length !== 1 || !sameLocale(keys[0], locale)) return null;
  const inner = data[keys[0]];
  return inner && typeof inner === "object" && !Array.isArray(inner) ? keys[0] : null;
}

/**
 * Reads a message file and returns { data, rooted, indent }. For YAML files wrapped in
 * a locale key, `data` is the inner mapping and `rooted` is true. Returns null when the
 * file does not exist.
 */
export function readMessages(file, locale) {
  if (!isYaml(file)) {
    const data = readJsonFile(file);
    return data === null ? null : { data, rooted: false, indent: detectIndent(file) };
  }
  const doc = readYamlFile(file);
  if (doc === null) return null;
  const root = localeRoot(doc, locale);
  return { data: root ? doc[root] : doc, rooted: Boolean(root), indent: detectIndent(file) };
}

/** Writes messages; `rooted` wraps YAML output in a key named after `locale`. */
export function writeMessages(file, data, { locale, rooted = false, indent = 2 } = {}) {
  if (!isYaml(file)) return writeJsonFile(file, data, indent);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const doc = rooted ? { [locale]: data } : data;
  const text = YAML.stringify(doc, { indent: typeof indent === "number" ? indent : 2, lineWidth: 0, minContentWidth: 0 });
  fs.writeFileSync(file, text, "utf8");
}

/** Detects the indentation of an existing file so rewrites keep the diff small. */
export function detectIndent(file) {
  if (!fs.existsSync(file)) return 2;
  const text = fs.readFileSync(file, "utf8");
  if (isYaml(file)) {
    const m = text.match(/\n( +)[^\s#-]/);
    return m ? m[1].length : 2;
  }
  const m = text.match(/\n([ \t]+)"/);
  if (!m) return 2;
  return m[1].startsWith("\t") ? "\t" : m[1].length;
}

/**
 * Plural categories a locale uses for whole numbers (CLDR, via Intl), e.g. pl -> one, few,
 * many, other. Categories used only for decimals or compact millions (French "many") are
 * left out, because Rails and vue-i18n do not ask for them.
 */
export function pluralCategories(locale) {
  try {
    const rules = new Intl.PluralRules(locale);
    const found = new Set(["other"]);
    for (let n = 0; n <= 1000; n++) found.add(rules.select(n));
    return rules.resolvedOptions().pluralCategories.filter((c) => found.has(c));
  } catch {
    return ["one", "other"];
  }
}

const PLURAL_KEYS = new Set(["zero", "one", "two", "few", "many", "other"]);

/**
 * Finds Rails/vue-style plural groups (a mapping whose keys are only CLDR categories
 * and include "other") and returns those the target locale needs more forms for.
 */
export function incompletePluralGroups(source, locale) {
  const needed = pluralCategories(locale);
  const found = [];
  const walk = (node, segments) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    const keys = Object.keys(node);
    if (keys.length && keys.includes("other") && keys.every((k) => PLURAL_KEYS.has(k))) {
      const missing = needed.filter((c) => !keys.includes(c));
      if (missing.length) found.push({ id: keyId(segments), missing });
      return;
    }
    for (const [k, v] of Object.entries(node)) walk(v, [...segments, k]);
  };
  walk(source, []);
  return found;
}

export function keyId(segments) {
  return segments.join(".");
}

/**
 * Returns the string leaves of a message object as [{ id, segments, value }].
 * Non-string leaves (numbers, arrays, Paraglide variant objects) are not translatable
 * by this tool and are reported separately as `opaque`.
 */
export function collectStrings(obj) {
  const strings = [];
  const opaque = [];
  const walk = (node, segments) => {
    for (const [k, v] of Object.entries(node)) {
      if (segments.length === 0 && META_KEYS.has(k)) continue;
      const seg = [...segments, k];
      if (typeof v === "string") strings.push({ id: keyId(seg), segments: seg, value: v });
      else if (v && typeof v === "object" && !Array.isArray(v) && !isVariantMessage(v)) walk(v, seg);
      else opaque.push({ id: keyId(seg), segments: seg, value: v });
    }
  };
  if (obj) walk(obj, []);
  return { strings, opaque };
}

// inlang message format stores pluralised messages as arrays of variants; we leave them alone.
function isVariantMessage(v) {
  return Array.isArray(v?.variants) || Array.isArray(v?.selectors);
}

export function getAt(obj, segments) {
  let node = obj;
  for (const s of segments) {
    if (!node || typeof node !== "object") return undefined;
    node = node[s];
  }
  return node;
}

/**
 * Builds the target file by walking the source structure, so key order and nesting
 * follow the source. Keys no longer in the source are dropped (pruned).
 * `translated` maps key id -> string. Opaque values keep the target's existing value
 * when there is one, otherwise the source value is copied.
 */
export function buildTarget(source, existingTarget, translated) {
  const walk = (src, segments) => {
    const out = {};
    for (const [k, v] of Object.entries(src)) {
      if (segments.length === 0 && META_KEYS.has(k)) {
        out[k] = v;
        continue;
      }
      const seg = [...segments, k];
      const id = keyId(seg);
      if (typeof v === "string") {
        if (translated.has(id)) out[k] = translated.get(id);
      } else if (v && typeof v === "object" && !Array.isArray(v) && !isVariantMessage(v)) {
        const child = walk(v, seg);
        if (Object.keys(child).length) out[k] = child;
      } else {
        const existing = getAt(existingTarget, seg);
        out[k] = existing !== undefined ? existing : v;
      }
    }
    return out;
  };
  return walk(source, []);
}

/** The locale as written in file names (and Rails root keys): "pt-BR" or "pt_BR". */
export function localeCode(locale, delimiter) {
  if (delimiter === "_" || delimiter === "-") return locale.replace(/[-_]/g, delimiter);
  return locale;
}

export function resolvePattern(pattern, locale, delimiter) {
  return pattern.split("[locale]").join(localeCode(locale, delimiter));
}
