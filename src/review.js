// Human review of translations. The review state lives in glotci.lock ("reviewed"), so it is
// committed with the translations and survives in CI. A translation counts as reviewed only
// while both its source text and its translated text are unchanged since approval.

import { loadConfig, loadLock, saveLock, hashText, reviewHash, matchesKey } from "./config.js";
import { readJsonFile, writeJsonFile, detectIndent, collectStrings, buildTarget } from "./formats.js";
import { checkTranslation } from "./checks.js";
import { planWork } from "./run.js";
import path from "node:path";

function rel(cwd, p) {
  return path.relative(cwd, p).split(path.sep).join("/");
}

/**
 * Every translatable (file, locale, key) with its status:
 * reviewed | needs-review | outdated (source changed since translation) | missing.
 */
export function reviewItems(cwd) {
  const cfg = loadConfig(cwd);
  const lock = loadLock(cwd);
  const units = planWork(cwd, cfg, lock);
  const items = [];
  for (const u of units) {
    const reviewed = lock.reviewed?.[u.file.path]?.[u.locale] ?? {};
    const todo = new Map(u.todo.map((t) => [t.id, t]));
    for (const s of u.strings) {
      if (matchesKey(s.id, u.file.lockedKeys) || matchesKey(s.id, u.file.ignoredKeys)) continue;
      const pending = todo.get(s.id);
      const translation = pending ? pending.previous ?? null : u.keep.get(s.id) ?? null;
      let status;
      if (translation === null) status = "missing";
      else if (pending) status = "outdated";
      else if (reviewed[s.id] === reviewHash(s.value, translation)) status = "reviewed";
      else status = "needs-review";
      const { errors, warnings } =
        translation === null
          ? { errors: [], warnings: [] }
          : checkTranslation({ source: s.value, translation, locale: u.locale, glossary: cfg.glossary, maxLengthRatio: cfg.maxLengthRatio });
      items.push({
        file: u.file.path,
        target: rel(cwd, u.targetPath),
        locale: u.locale,
        id: s.id,
        source: s.value,
        translation,
        status,
        errors,
        warnings,
      });
    }
  }
  return { sourceLocale: cfg.sourceLocale, locales: cfg.targetLocales, items };
}

export function countReviewed(lock) {
  let n = 0;
  for (const byLocale of Object.values(lock.reviewed ?? {})) for (const keys of Object.values(byLocale)) n += Object.keys(keys).length;
  return n;
}

/**
 * Saves a reviewer's decision for one key: writes the (possibly edited) text into the target
 * file and, when approve is true, records it as reviewed. Edited text must pass the same
 * checks as machine translations; on errors nothing is written.
 */
export function saveReview(cwd, { file, locale, id, text, approve = true }) {
  const cfg = loadConfig(cwd);
  const lock = loadLock(cwd);
  const unit = planWork(cwd, cfg, lock, { locales: [locale] }).find((u) => u.file.path === file);
  if (!unit) throw new Error(`Unknown file or locale: ${file} (${locale})`);
  const s = unit.strings.find((x) => x.id === id);
  if (!s) throw new Error(`Unknown key: ${id}`);
  if (typeof text !== "string" || !text.trim()) return { ok: false, errors: ["Translation is empty."] };
  const { errors, warnings } = checkTranslation({ source: s.value, translation: text, locale, glossary: cfg.glossary, maxLengthRatio: cfg.maxLengthRatio });
  if (errors.length) return { ok: false, errors, warnings };

  // Current translations of this unit, with the edited key replaced.
  const target = readJsonFile(unit.targetPath) ?? {};
  const current = new Map(collectStrings(target).strings.map((x) => [x.id, x.value]));
  current.set(id, text);
  const sourceIds = new Set(unit.strings.map((x) => x.id));
  for (const k of [...current.keys()]) if (!sourceIds.has(k)) current.delete(k);
  writeJsonFile(unit.targetPath, buildTarget(unit.source, target, current), detectIndent(unit.targetPath));

  // The text now matches the current source, so the translation is up to date.
  ((lock.files[file] ??= {})[locale] ??= {})[id] = hashText(s.value);
  if (approve) ((lock.reviewed ??= {})[file] ??= {})[locale] ??= {};
  if (approve) lock.reviewed[file][locale][id] = reviewHash(s.value, text);
  else if (lock.reviewed?.[file]?.[locale]) delete lock.reviewed[file][locale][id];
  saveLock(cwd, lock);
  return { ok: true, errors: [], warnings };
}

/** Problems for `glotci check --require-review`: translations nobody has approved yet. */
export function unreviewedProblems(cwd) {
  return reviewItems(cwd)
    .items.filter((i) => i.status === "needs-review")
    .map((i) => `${i.target}: ${i.id} has not been reviewed`);
}
