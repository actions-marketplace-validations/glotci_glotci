// Reading and writing JSON message files.
// Keys are handled as paths (arrays of segments) so nested files (i18next, next-intl)
// and flat files (Paraglide/inlang) both round-trip without changing their structure.

import fs from "node:fs";
import path from "node:path";

export const META_KEYS = new Set(["$schema"]);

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

/** Detects the indentation of an existing file so rewrites keep the diff small. */
export function detectIndent(file) {
  if (!fs.existsSync(file)) return 2;
  const m = fs.readFileSync(file, "utf8").match(/\n([ \t]+)"/);
  if (!m) return 2;
  return m[1].startsWith("\t") ? "\t" : m[1].length;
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

export function resolvePattern(pattern, locale, delimiter) {
  let code = locale;
  if (delimiter === "_" || delimiter === "-") code = locale.replace(/[-_]/g, delimiter);
  return pattern.split("[locale]").join(code);
}
