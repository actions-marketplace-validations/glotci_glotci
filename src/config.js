import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const CONFIG_FILE = "glotci.json";
export const LOCK_FILE = "glotci.lock";

export const DEFAULTS = {
  maxLengthRatio: 2.5,
  batchSize: 40,
};

/**
 * Config shape:
 * {
 *   "sourceLocale": "en",
 *   "targetLocales": ["de", "pl"],
 *   "files": [{ "path": "locales/[locale].json", "localeDelimiter": null,
 *               "lockedKeys": [], "ignoredKeys": [] }],
 *   "provider": { "id": "anthropic", "model": "claude-opus-5-5" },
 *   "instructions": "Informal tone. Product: Acme, a budgeting app.",
 *   "glossary": { "Acme": "*", "budget": { "de": "Budget", "pl": "budżet" } },
 *   "maxLengthRatio": 2.5
 * }
 */
export function loadConfig(cwd) {
  const file = path.join(cwd, CONFIG_FILE);
  if (!fs.existsSync(file)) {
    throw new Error(`No ${CONFIG_FILE} found in ${cwd}. Run "glotci init" first.`);
  }
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`Cannot parse ${CONFIG_FILE}: ${err.message}`);
  }
  return validateConfig(cfg);
}

export function validateConfig(cfg) {
  const problems = [];
  if (typeof cfg.sourceLocale !== "string" || !cfg.sourceLocale) problems.push(`"sourceLocale" must be a locale code such as "en"`);
  if (!Array.isArray(cfg.targetLocales) || cfg.targetLocales.length === 0) problems.push(`"targetLocales" must list at least one locale`);
  else if (cfg.targetLocales.includes(cfg.sourceLocale)) problems.push(`"targetLocales" must not include the source locale`);
  if (!Array.isArray(cfg.files) || cfg.files.length === 0) problems.push(`"files" must list at least one file pattern`);
  else {
    for (const f of cfg.files) {
      if (typeof f?.path !== "string" || !f.path.includes("[locale]")) problems.push(`each file needs a "path" containing [locale], got ${JSON.stringify(f?.path)}`);
      else if (!/\.(json|ya?ml)$/i.test(f.path)) problems.push(`only .json, .yml and .yaml message files are supported for now: ${f.path}`);
      else if (f.path.includes("*")) problems.push(`glob patterns are not supported yet, list each file: ${f.path}`);
    }
  }
  if (problems.length) throw new Error(`Invalid ${CONFIG_FILE}:\n  - ${problems.join("\n  - ")}`);
  return {
    ...DEFAULTS,
    ...cfg,
    provider: cfg.provider ?? { id: "anthropic" },
    glossary: cfg.glossary ?? {},
    files: cfg.files.map((f) => ({ lockedKeys: [], ignoredKeys: [], localeDelimiter: null, ...f })),
  };
}

export function hashText(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

// Lock shape: { version: 1, files: { "<pattern>": { "<targetLocale>": { "<keyId>": "<hash of source text>" } } } }
// A target key is up to date when its recorded hash equals the hash of the current source text.
export function loadLock(cwd) {
  const file = path.join(cwd, LOCK_FILE);
  if (!fs.existsSync(file)) return { version: 1, files: {} };
  const lock = JSON.parse(fs.readFileSync(file, "utf8"));
  lock.files ??= {};
  return lock;
}

function sortTwoLevels(tree) {
  const out = {};
  for (const pattern of Object.keys(tree).sort()) {
    out[pattern] = {};
    for (const locale of Object.keys(tree[pattern]).sort()) {
      const entries = tree[pattern][locale];
      out[pattern][locale] = Object.fromEntries(Object.keys(entries).sort().map((k) => [k, entries[k]]));
    }
  }
  return out;
}

// lock.reviewed: { "<pattern>": { "<locale>": { "<keyId>": reviewHash(source, translation) } } }
// A translation counts as reviewed only while both its source and its text are unchanged.
export function reviewHash(source, translation) {
  return hashText(`${source}\u0000${translation}`);
}

export function saveLock(cwd, lock) {
  const sorted = { version: 1, files: {} };
  if (lock.context && Object.keys(lock.context).length) {
    sorted.context = Object.fromEntries(Object.keys(lock.context).sort().map((k) => [k, lock.context[k]]));
  }
  sorted.files = sortTwoLevels(lock.files);
  if (lock.reviewed && Object.keys(lock.reviewed).length) sorted.reviewed = sortTwoLevels(lock.reviewed);
  fs.writeFileSync(path.join(cwd, LOCK_FILE), JSON.stringify(sorted, null, 2) + "\n", "utf8");
}

export function matchesKey(id, patterns) {
  return patterns.some((p) => {
    if (p.endsWith("*")) return id.startsWith(p.slice(0, -1));
    return id === p;
  });
}
