// Builds a glotci.json from configs people already have:
//  - Lingo.dev CLI v0 "i18n.json" (the `lingo.dev` npm package, whose V1 API stops on 2027-01-29)
//  - inlang / Paraglide "project.inlang/settings.json"
// Only the user's own files are read. Nothing is sent anywhere.

import fs from "node:fs";
import path from "node:path";

const LINGO_PROVIDER_MAP = {
  anthropic: "anthropic",
  openai: "openai",
  ollama: "ollama",
  openrouter: "openrouter",
  mistral: "mistral",
};

export function fromLingoConfig(lingo) {
  const notes = [];
  const sourceLocale = lingo?.locale?.source;
  const rawTargets = lingo?.locale?.targets;
  if (!sourceLocale || !Array.isArray(rawTargets)) throw new Error(`i18n.json has no "locale.source" / "locale.targets"`);
  // Lingo accepts the source locale in the target list; glotci does not translate a locale into itself.
  const targetLocales = [...new Set(rawTargets)].filter((l) => l !== sourceLocale);
  if (targetLocales.length < rawTargets.length) notes.push(`"${sourceLocale}" is the source locale, so it was left out of targetLocales`);

  // Versions before 1.1 map "path" -> "type"; later versions map "type" -> { include, exclude, lockedKeys, ignoredKeys }.
  const buckets = [];
  for (const [k, v] of Object.entries(lingo.buckets ?? {})) {
    if (typeof v === "string") buckets.push({ type: v, include: [k] });
    else if (v && typeof v === "object") buckets.push({ type: k, ...v });
  }

  const files = [];
  for (const b of buckets) {
    // "yaml-root-key" is Rails style (en: at the top); glotci detects the root key itself.
    if (!["json", "yaml", "yaml-root-key"].includes(b.type)) {
      notes.push(`skipped "${b.type}" bucket: only JSON and YAML message files are supported so far`);
      continue;
    }
    for (const item of b.include ?? []) {
      const p = typeof item === "string" ? item : item?.path;
      const delimiter = typeof item === "object" ? (item.delimiter ?? null) : null;
      if (!p) continue;
      if (p.includes("*")) {
        notes.push(`skipped "${p}": glob patterns are not supported yet, list each file`);
        continue;
      }
      if (!p.includes("[locale]")) {
        notes.push(`skipped "${p}": the path has no [locale] placeholder`);
        continue;
      }
      files.push({
        path: p,
        localeDelimiter: delimiter,
        lockedKeys: b.lockedKeys ?? [],
        ignoredKeys: b.ignoredKeys ?? [],
      });
    }
    if (b.exclude?.length) notes.push(`"exclude" patterns were not carried over: ${b.exclude.map((e) => (typeof e === "string" ? e : e.path)).join(", ")}`);
    if (b.lockedPatterns?.length) notes.push(`"lockedPatterns" were not carried over`);
  }
  if (!files.length) throw new Error(`No JSON or YAML files with a [locale] placeholder found in i18n.json.\n  ${notes.join("\n  ")}`);

  let provider = { id: "anthropic" };
  let instructions;
  if (lingo.provider) {
    const mapped = LINGO_PROVIDER_MAP[lingo.provider.id];
    if (mapped) {
      provider = { id: mapped, ...(lingo.provider.model ? { model: lingo.provider.model } : {}) };
      if (lingo.provider.baseUrl) provider.baseUrl = lingo.provider.baseUrl;
    } else {
      notes.push(`provider "${lingo.provider.id}" is not supported; defaulting to anthropic`);
    }
    if (lingo.provider.prompt) instructions = lingo.provider.prompt.replace(/\{source\}|\{target\}/g, "the requested locale");
  } else {
    notes.push(`your i18n.json used the Lingo.dev hosted engine; glotci uses your own key instead (default: Anthropic)`);
  }

  return {
    config: {
      sourceLocale,
      targetLocales,
      files,
      provider,
      ...(instructions ? { instructions } : {}),
      glossary: {},
    },
    notes,
  };
}

export function fromInlangSettings(settings) {
  const notes = [];
  const sourceLocale = settings.baseLocale ?? settings.sourceLanguageTag;
  const locales = settings.locales ?? settings.languageTags;
  if (!sourceLocale || !Array.isArray(locales)) throw new Error(`project.inlang/settings.json has no baseLocale / locales`);
  const plugin = settings["plugin.inlang.messageFormat"];
  let pattern = plugin?.pathPattern;
  if (Array.isArray(pattern)) {
    if (pattern.length > 1) notes.push(`using the first of ${pattern.length} pathPattern entries`);
    pattern = pattern[0];
  }
  if (typeof pattern !== "string") throw new Error(`Only the inlang message-format plugin (plugin.inlang.messageFormat.pathPattern) is supported`);
  const p = pattern.replace(/^\.\//, "").replace(/\{locale\}|\{languageTag\}/g, "[locale]");
  return {
    config: {
      sourceLocale,
      targetLocales: locales.filter((l) => l !== sourceLocale),
      files: [{ path: p }],
      provider: { id: "anthropic" },
      glossary: {},
    },
    notes,
  };
}

export function detectExisting(cwd) {
  const lingo = path.join(cwd, "i18n.json");
  const inlang = path.join(cwd, "project.inlang", "settings.json");
  if (fs.existsSync(inlang)) return { kind: "inlang", file: inlang };
  if (fs.existsSync(lingo)) return { kind: "lingo", file: lingo };
  return null;
}

// Common places for message files, most specific first. [locale] marks the locale code.
const LAYOUTS = [
  "messages/[locale].json", // next-intl
  "src/messages/[locale].json",
  "locales/[locale].json",
  "src/locales/[locale].json",
  "src/i18n/locales/[locale].json",
  "src/i18n/[locale].json",
  "src/lang/[locale].json",
  "lang/[locale].json", // Laravel JSON
  "public/locales/[locale]/*.json", // i18next-http-backend, next-i18next
  "locales/[locale]/*.json",
  "src/locales/[locale]/*.json",
  "config/locales/[locale].yml", // Rails
  "config/locales/[locale].yaml",
  "translations/messages.[locale].yaml", // Symfony
  "translations/messages.[locale].yml",
];

const LOCALE_RE = /^[a-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/;

function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Looks for message files in the usual places when there is no inlang or Lingo config.
 * Returns { sourceLocale, targetLocales, files, found } or null. Target locales are the
 * other locale codes next to the source file; nothing is guessed beyond that.
 */
export function detectLayout(cwd, sourceLocale = "en") {
  for (const layout of LAYOUTS) {
    const [prefix, rest] = layout.split("[locale]");
    const base = path.join(cwd, prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/")) : ".");
    const filePrefix = prefix.slice(prefix.lastIndexOf("/") + 1); // "messages." for Symfony, "" otherwise
    let files;
    if (rest.startsWith("/*")) {
      // One folder per locale with several namespace files.
      const ext = rest.slice(2);
      const names = listDir(path.join(base, sourceLocale)).filter((e) => e.isFile() && e.name.endsWith(ext)).map((e) => e.name).sort();
      if (!names.length) continue;
      files = names.map((n) => ({ path: `${prefix}[locale]/${n}` }));
    } else {
      if (!fs.existsSync(path.join(base, `${filePrefix}${sourceLocale}${rest}`))) continue;
      files = [{ path: layout }];
    }
    const others = new Set();
    for (const e of listDir(base)) {
      let code = null;
      if (rest.startsWith("/*")) code = e.isDirectory() ? e.name : null;
      else if (e.isFile() && e.name.startsWith(filePrefix) && e.name.endsWith(rest)) code = e.name.slice(filePrefix.length, e.name.length - rest.length);
      if (code && code !== sourceLocale && LOCALE_RE.test(code)) others.add(code);
    }
    return { sourceLocale, targetLocales: [...others].sort(), files, found: files[0].path.replace("[locale]", sourceLocale) };
  }
  return null;
}
