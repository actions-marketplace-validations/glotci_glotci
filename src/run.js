import path from "node:path";
import fs from "node:fs";
import { loadConfig, loadLock, saveLock, hashText, matchesKey } from "./config.js";
import { readJsonFile, writeJsonFile, detectIndent, collectStrings, getAt, buildTarget, resolvePattern } from "./formats.js";
import { checkTranslation } from "./checks.js";
import { translateItems } from "./translate.js";

/**
 * Compares the source file with each target file and the lock.
 * For every (file, target locale) it returns which keys must be translated and why.
 */
export function planWork(cwd, cfg, lock) {
  const units = [];
  for (const file of cfg.files) {
    const sourcePath = path.join(cwd, resolvePattern(file.path, cfg.sourceLocale, file.localeDelimiter));
    const source = readJsonFile(sourcePath);
    if (!source) throw new Error(`Source file not found: ${path.relative(cwd, sourcePath)}`);
    const { strings } = collectStrings(source);
    for (const locale of cfg.targetLocales) {
      const targetPath = path.join(cwd, resolvePattern(file.path, locale, file.localeDelimiter));
      const target = readJsonFile(targetPath) ?? {};
      const fileLock = lock.files[file.path]?.[locale] ?? {};
      const keep = new Map();
      const todo = [];
      const reasons = { missing: 0, changed: 0 };
      for (const s of strings) {
        const existing = getAt(target, s.segments);
        const hash = hashText(s.value);
        if (matchesKey(s.id, file.lockedKeys)) {
          keep.set(s.id, s.value);
        } else if (matchesKey(s.id, file.ignoredKeys)) {
          if (typeof existing === "string") keep.set(s.id, existing);
        } else if (typeof existing !== "string") {
          todo.push({ id: s.id, source: s.value, hash });
          reasons.missing++;
        } else if (fileLock[s.id] === undefined || fileLock[s.id] === hash) {
          // No lock entry yet: adopt the existing translation as up to date.
          keep.set(s.id, existing);
        } else {
          todo.push({ id: s.id, source: s.value, hash, previous: existing });
          reasons.changed++;
        }
      }
      const { strings: targetStrings } = collectStrings(target);
      const sourceIds = new Set(strings.map((s) => s.id));
      const stale = targetStrings.filter((t) => !sourceIds.has(t.id)).map((t) => t.id);
      units.push({ file, locale, source, target, targetPath, sourcePath, strings, keep, todo, reasons, stale });
    }
  }
  return units;
}

function rel(cwd, p) {
  return path.relative(cwd, p).split(path.sep).join("/");
}

export async function runTranslate(cwd, { provider, dryRun = false, log = console.log } = {}) {
  const cfg = loadConfig(cwd);
  const lock = loadLock(cwd);
  const units = planWork(cwd, cfg, lock);
  const report = { translated: 0, failed: [], warnings: [], files: [] };

  for (const u of units) {
    const label = `${rel(cwd, u.targetPath)}`;
    const upToDate = u.todo.length === 0 && u.stale.length === 0 && fs.existsSync(u.targetPath);
    if (upToDate) {
      // Nothing to translate, but record adopted translations so later source edits are detected.
      if (!dryRun) {
        const fileLock = ((lock.files[u.file.path] ??= {})[u.locale] = {});
        for (const s of u.strings) if (u.keep.has(s.id)) fileLock[s.id] = hashText(s.value);
      }
      continue;
    }
    log(`${label}: ${u.reasons.missing} missing, ${u.reasons.changed} changed, ${u.stale.length} removed`);
    if (dryRun) {
      for (const t of u.todo) log(`  ~ ${t.id}`);
      continue;
    }
    let result = { translated: new Map(), failed: [], warnings: [] };
    if (u.todo.length) {
      if (!provider) throw new Error("No translation provider configured.");
      result = await translateItems(provider, {
        items: u.todo,
        sourceLocale: cfg.sourceLocale,
        targetLocale: u.locale,
        instructions: cfg.instructions,
        glossary: cfg.glossary,
        maxLengthRatio: cfg.maxLengthRatio,
        batchSize: cfg.batchSize,
      });
    }
    const merged = new Map(u.keep);
    for (const [id, text] of result.translated) merged.set(id, text);
    // A changed string whose new translation failed keeps its previous translation; the lock
    // still records the old source hash, so the next run tries it again.
    for (const t of u.todo) if (!merged.has(t.id) && t.previous !== undefined) merged.set(t.id, t.previous);

    writeJsonFile(u.targetPath, buildTarget(u.source, u.target, merged), detectIndent(u.targetPath));

    const previousLock = lock.files[u.file.path]?.[u.locale] ?? {};
    const fileLock = ((lock.files[u.file.path] ??= {})[u.locale] = {});
    const failedIds = new Set(result.failed.map((f) => f.id));
    for (const s of u.strings) {
      if (!merged.has(s.id)) continue;
      if (failedIds.has(s.id)) {
        if (previousLock[s.id] !== undefined) fileLock[s.id] = previousLock[s.id];
        continue;
      }
      fileLock[s.id] = hashText(s.value);
    }
    report.translated += result.translated.size;
    for (const f of result.failed) report.failed.push({ file: label, ...f });
    for (const w of result.warnings) report.warnings.push({ file: label, ...w });
    report.files.push({ file: label, translated: result.translated.size, failed: result.failed.length, removed: u.stale.length });
  }
  if (!dryRun) saveLock(cwd, lock);
  return report;
}

/** CI gate without any LLM call: every key translated, up to date, and passing the checks. */
export function runCheck(cwd) {
  const cfg = loadConfig(cwd);
  const lock = loadLock(cwd);
  const units = planWork(cwd, cfg, lock);
  const problems = [];
  for (const u of units) {
    const label = rel(cwd, u.targetPath);
    for (const t of u.todo) problems.push(`${label}: ${t.id} is ${t.previous === undefined ? "missing" : "out of date (source changed)"}`);
    for (const id of u.stale) problems.push(`${label}: ${id} no longer exists in the source`);
    for (const s of u.strings) {
      const text = u.keep.get(s.id);
      if (text === undefined || matchesKey(s.id, u.file.lockedKeys) || matchesKey(s.id, u.file.ignoredKeys)) continue;
      const { errors } = checkTranslation({ source: s.value, translation: text, locale: u.locale, glossary: cfg.glossary, maxLengthRatio: cfg.maxLengthRatio });
      for (const e of errors) problems.push(`${label}: ${s.id}: ${e}`);
    }
  }
  return problems;
}
