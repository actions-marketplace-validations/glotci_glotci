import fs from "node:fs";
import path from "node:path";
import { CONFIG_FILE, loadConfig, validateConfig } from "./config.js";
import { runTranslate, runCheck, staleContexts } from "./run.js";
import { loadLock } from "./config.js";
import { unreviewedProblems } from "./review.js";
import { startReviewServer, openBrowser } from "./review-server.js";
import { getLicense, activateLicense, removeStoredLicense, FREE_REVIEWS } from "./license.js";
import { createProvider } from "./providers.js";
import { fromLingoConfig, fromInlangSettings, detectExisting, detectLayout } from "./migrate.js";

const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const PER_FILE = 10;

const HELP = `glotci - a CI gate for translations, whoever wrote them (check makes no LLM calls)

Usage:
  glotci init                  create glotci.json: reads project.inlang/settings.json or i18n.json, or finds
                               message files in the usual places (messages/, locales/, config/locales/, ...)
  glotci migrate-from-lingo    convert a Lingo.dev CLI v0 i18n.json into glotci.json
  glotci run [--dry-run]       translate missing and changed strings, then check them
  glotci run --refresh <ja,de> re-translate existing strings in these locales (after changing instructions
                               or glossary); missing and changed strings are still translated everywhere
  glotci run --all             same as --refresh for every target locale
  glotci check                 fail if any string is missing, out of date or breaks a check (no LLM calls)
  glotci check --require-review  also fail on translations nobody has approved in glotci review
  glotci check --verbose       list every problem (by default at most ${PER_FILE} per file, plus a summary)
  glotci review                open a local page to review, edit and approve translations
                               (free for ${FREE_REVIEWS} approvals per repository; unlimited with a Team license)
  glotci license <key>         save your glotci Team license key for this computer
  glotci license status | remove

Options:
  --cwd <dir>                  project directory (default: current directory)
  --force                      overwrite an existing glotci.json (init, migrate-from-lingo)
  --locale <de,pl>             limit the whole run to these locales (local use; CI should cover all locales)
  --port <n>                   port for glotci review (default: a free port)
  --no-open                    do not open the browser (glotci review)

Keys are read from the environment: ANTHROPIC_API_KEY (or \`ant auth login\`), OPENAI_API_KEY,
OPENROUTER_API_KEY, MISTRAL_API_KEY, or GLOTCI_API_KEY for any OpenAI-compatible endpoint.
A Team license key can also come from GLOTCI_LICENSE_KEY.`;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--cwd") args.cwd = argv[++i];
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--force") args.force = true;
    else if (a === "--all") args.refresh = true;
    else if (a === "--refresh") args.refresh = (argv[++i] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    else if (a === "--locale") args.locales = (argv[++i] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    else if (a === "--require-review") args.requireReview = true;
    else if (a === "--port") args.port = Number(argv[++i]);
    else if (a === "--no-open") args.noOpen = true;
    else if (a === "--verbose") args.verbose = true;
    else if (a === "-v" || a === "--version") args.version = true;
    else if (a === "-h" || a === "--help") args.help = true;
    else args._.push(a);
  }
  return args;
}

function writeConfig(cwd, config, force) {
  const file = path.join(cwd, CONFIG_FILE);
  if (fs.existsSync(file) && !force) throw new Error(`${CONFIG_FILE} already exists. Use --force to overwrite it.`);
  validateConfig(config);
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n", "utf8");
  return file;
}

function stepSummary(markdown) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) fs.appendFileSync(file, markdown + "\n");
}

const KINDS = [
  ["missing", / is missing$/],
  ["out of date", /out of date/],
  ["no longer in the source", /no longer exists/],
  ["not reviewed", /has not been reviewed$/],
  ["placeholders", /placeholder/],
  ["plural forms", /plural message/],
  ["left untranslated", /identical to the source/],
  ["wrong script", /script characters/],
  ["model notes", /note from the model/],
  ["glossary", /glossary:/],
  ["empty", /is empty$/],
];

/** At most PER_FILE problems per file unless verbose, then a count per kind, so a first run on a big project stays readable. */
function printProblems(problems, verbose) {
  const byFile = new Map();
  for (const p of problems) {
    const file = p.split(": ")[0];
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(p);
  }
  let hidden = 0;
  for (const [file, list] of byFile) {
    const shown = verbose ? list : list.slice(0, PER_FILE);
    for (const p of shown) console.error(`  ${p}`);
    if (shown.length < list.length) {
      console.error(`  ... and ${list.length - shown.length} more in ${file}`);
      hidden += list.length - shown.length;
    }
  }
  if (problems.length > PER_FILE) {
    const counts = new Map();
    for (const p of problems) {
      const kind = KINDS.find(([, re]) => re.test(p))?.[0] ?? "other";
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    console.error(`  by kind: ${[...counts].map(([k, n]) => `${n} ${k}`).join(", ")}`);
  }
  if (hidden) console.error(`  (glotci check --verbose lists all ${problems.length})`);
}

function printStaleContexts(locales) {
  if (!locales?.length) return;
  const msg = `Instructions or glossary changed for ${locales.join(", ")} since those translations were made. Existing strings keep the old wording; run "glotci run --refresh ${locales.join(",")}" to refresh them.`;
  console.log(`  note: ${msg}`);
  stepSummary(`> **Note:** ${msg}\n`);
}

export async function main(argv) {
  const args = parseArgs(argv);
  const cwd = path.resolve(args.cwd ?? process.cwd());
  const cmd = args._[0];
  if (args.version || cmd === "version") {
    console.log(VERSION);
    return 0;
  }
  if (args.help || !cmd) {
    console.log(HELP);
    return cmd || args.help ? 0 : 1;
  }

  if (cmd === "init") {
    const existing = detectExisting(cwd);
    let result;
    if (existing?.kind === "inlang") result = fromInlangSettings(JSON.parse(fs.readFileSync(existing.file, "utf8")));
    else if (existing?.kind === "lingo") result = fromLingoConfig(JSON.parse(fs.readFileSync(existing.file, "utf8")));
    else {
      const layout = detectLayout(cwd);
      const targets = layout?.targetLocales.length ? layout.targetLocales : ["de", "fr"];
      const notes = [];
      if (!layout) notes.push('no message files found in the usual places; set "files" in glotci.json to your source file, with [locale] for the language code');
      else {
        notes.push(`found ${layout.found}`);
        notes.push(layout.targetLocales.length ? `target locales from existing files: ${targets.join(", ")}` : `no other locales next to it yet; edit "targetLocales" (now ${targets.join(", ")})`);
      }
      result = {
        config: {
          sourceLocale: "en",
          targetLocales: targets,
          files: layout?.files ?? [{ path: "locales/[locale].json" }],
          provider: { id: "anthropic" },
          instructions: "",
          glossary: {},
        },
        notes,
      };
    }
    const file = writeConfig(cwd, result.config, args.force);
    console.log(`Created ${path.relative(cwd, file)}${existing ? ` from ${path.relative(cwd, existing.file)}` : ""}`);
    for (const n of result.notes) console.log(`  note: ${n}`);
    return 0;
  }

  if (cmd === "migrate-from-lingo") {
    const lingoFile = path.join(cwd, "i18n.json");
    if (!fs.existsSync(lingoFile)) throw new Error(`No i18n.json found in ${cwd}`);
    const { config, notes } = fromLingoConfig(JSON.parse(fs.readFileSync(lingoFile, "utf8")));
    const file = writeConfig(cwd, config, args.force);
    console.log(`Created ${path.relative(cwd, file)} from i18n.json (${config.files.length} file pattern(s), ${config.targetLocales.length} target locale(s)).`);
    for (const n of notes) console.log(`  note: ${n}`);
    console.log(`Existing translations are kept as they are. Next: set your API key and run "glotci run".`);
    return 0;
  }

  if (cmd === "run") {
    const cfg = loadConfig(cwd);
    const provider = args.dryRun ? null : await createProvider(cfg.provider);
    const report = await runTranslate(cwd, { provider, dryRun: args.dryRun, refresh: args.refresh ?? [], locales: args.locales });
    printStaleContexts(report.staleContexts);
    if (args.dryRun) return 0;
    console.log(`Translated ${report.translated} string(s) with ${provider.name}.`);
    for (const w of report.warnings) console.log(`  warning ${w.file} ${w.id}: ${w.warnings.join("; ")}`);
    for (const f of report.failed) console.error(`  FAILED ${f.file} ${f.id}: ${f.errors.join("; ")}`);
    const rows = report.files.map((f) => `| ${f.file} | ${f.translated} | ${f.failed} | ${f.removed} |`).join("\n");
    stepSummary(`### glotci\n\n| File | Translated | Failed | Removed |\n|---|---|---|---|\n${rows || "| (no changes) | 0 | 0 | 0 |"}\n`);
    return report.failed.length ? 1 : 0;
  }

  if (cmd === "check") {
    const cfg = loadConfig(cwd);
    const problems = runCheck(cwd);
    if (args.requireReview || cfg.review?.required) problems.push(...unreviewedProblems(cwd));
    printStaleContexts(staleContexts(loadConfig(cwd), loadLock(cwd)));
    if (!problems.length) {
      console.log("All translations are present, up to date and pass the checks.");
      return 0;
    }
    printProblems(problems, args.verbose);
    const unreviewed = problems.filter((p) => p.endsWith("has not been reviewed")).length;
    const hints = [];
    if (problems.length > unreviewed) hints.push(`"glotci run" fixes missing and out-of-date strings`);
    if (unreviewed) hints.push(`"glotci review" approves the ${unreviewed} unreviewed one(s)`);
    console.error(`${problems.length} problem(s). ${hints.join("; ")}.`);
    stepSummary(`### glotci check: ${problems.length} problem(s)\n\n${problems.slice(0, 50).map((p) => `- ${p}`).join("\n")}\n`);
    return 1;
  }

  if (cmd === "review") {
    loadConfig(cwd);
    const { url, close } = await startReviewServer(cwd, { port: Number.isFinite(args.port) ? args.port : 0 });
    console.log(`glotci review is running at\n  ${url}\nPress Ctrl+C to stop.`);
    if (!args.noOpen) openBrowser(url);
    await new Promise((resolve) => {
      const stop = () => close().then(resolve);
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
    return 0;
  }

  if (cmd === "license") {
    const sub = args._[1];
    if (!sub || sub === "status") {
      const lic = await getLicense();
      if (lic.licensed) console.log(`Licensed (${lic.source})${lic.offline ? ", validated offline" : ""}.`);
      else console.log(`No valid license: ${lic.reason}. Free tier: ${FREE_REVIEWS} approvals per repository.`);
      return 0;
    }
    if (sub === "remove") {
      removeStoredLicense();
      console.log("Removed the stored license key.");
      return 0;
    }
    const file = await activateLicense(sub);
    console.log(`License key is valid and saved to ${file}.`);
    return 0;
  }

  console.error(`Unknown command "${cmd}".\n\n${HELP}`);
  return 1;
}
