import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkTranslation, placeholders } from "../src/checks.js";
import { collectStrings, buildTarget } from "../src/formats.js";
import { runTranslate, runCheck } from "../src/run.js";
import { fromLingoConfig, fromInlangSettings, detectLayout } from "../src/migrate.js";
import { translateItems } from "../src/translate.js";

function tmpProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glotci-"));
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(dir, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  }
  return dir;
}

const read = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));

/** Fake provider: "translates" by prefixing the locale, keeping placeholders. Records every request. */
function fakeProvider(transform = (text, locale) => `[${locale}] ${text}`) {
  const calls = [];
  return {
    name: "fake",
    calls,
    async complete({ system, user }) {
      const locale = system.match(/to locale "([^"]+)"/)[1];
      const items = JSON.parse(user.slice(user.indexOf("[")));
      calls.push({ locale, keys: items.map((i) => i.key), items });
      return { translations: items.map((i) => ({ key: i.key, text: transform(i.text, locale, i) })) };
    },
  };
}

test("placeholders cover mustache, printf, ICU and tags", () => {
  assert.deepEqual(placeholders("Hi {{name}}, you have %d <b>new</b> {count, plural, one {# item} other {# items}}"), [
    "icu:count,plural",
    "mustache:{{name}}",
    "printf:%d",
    "tag:</b>",
    "tag:<b>",
  ]);
});

test("checks catch lost placeholders, missing plural other, and glossary", () => {
  const glossary = { Acme: "*", invoice: { de: "Rechnung" } };
  assert.deepEqual(checkTranslation({ source: "Hello {name}", translation: "Hallo {Name}", locale: "de" }).errors, [
    "missing placeholder(s): icu:name",
    "unexpected placeholder(s): icu:Name",
  ].map((e) => e.replace(/icu:/g, "")));
  assert.ok(
    checkTranslation({ source: "{n, plural, one {# file} other {# files}}", translation: "{n, plural, one {# Datei}}", locale: "de" }).errors.some((e) =>
      e.includes('"other"'),
    ),
  );
  const g = checkTranslation({ source: "Send the Acme invoice", translation: "Sende die Acme-Faktura", locale: "de", glossary });
  assert.deepEqual(g.errors, ['glossary: "invoice" must be rendered as "Rechnung"']);
  assert.deepEqual(checkTranslation({ source: "Send the Acme invoice", translation: "Acme-Rechnung senden", locale: "de", glossary }).errors, []);
});

test("nested structure and key order follow the source; removed keys are pruned", () => {
  const source = { $schema: "x", home: { title: "Home", cta: "Go" }, n: 5 };
  const target = { home: { old: "alt", title: "Start" }, n: 7 };
  const out = buildTarget(source, target, new Map([["home.title", "Start"], ["home.cta", "Los"]]));
  assert.deepEqual(out, { $schema: "x", home: { title: "Start", cta: "Los" }, n: 7 });
  assert.deepEqual(collectStrings(source).strings.map((s) => s.id), ["home.title", "home.cta"]);
});

test("run translates missing keys, adopts existing ones, and re-translates only changed keys", async () => {
  const dir = tmpProject({
    "glotci.json": { sourceLocale: "en", targetLocales: ["de", "pl"], files: [{ path: "locales/[locale].json" }] },
    "locales/en.json": { home: { title: "Welcome {name}", cta: "Start" } },
    "locales/de.json": { home: { title: "Willkommen {name}" } },
  });
  const p1 = fakeProvider();
  const r1 = await runTranslate(dir, { provider: p1, log: () => {} });
  assert.equal(r1.failed.length, 0);
  assert.deepEqual(read(dir, "locales/de.json"), { home: { title: "Willkommen {name}", cta: "[de] Start" } });
  assert.deepEqual(read(dir, "locales/pl.json"), { home: { title: "[pl] Welcome {name}", cta: "[pl] Start" } });
  assert.deepEqual(runCheck(dir), []);

  // Nothing changed: no model calls.
  const p2 = fakeProvider();
  await runTranslate(dir, { provider: p2, log: () => {} });
  assert.equal(p2.calls.length, 0);

  // Change one source string and remove another.
  fs.writeFileSync(path.join(dir, "locales/en.json"), JSON.stringify({ home: { title: "Hello {name}" } }));
  assert.ok(runCheck(dir).some((p) => p.includes("out of date")));
  const p3 = fakeProvider();
  await runTranslate(dir, { provider: p3, log: () => {} });
  assert.deepEqual(p3.calls.map((c) => [c.locale, c.keys]), [["de", ["home.title"]], ["pl", ["home.title"]]]);
  assert.deepEqual(read(dir, "locales/de.json"), { home: { title: "[de] Hello {name}" } });
  assert.deepEqual(runCheck(dir), []);
});

test("a translation that keeps failing checks is reported and retried on the next run", async () => {
  const dir = tmpProject({
    "glotci.json": { sourceLocale: "en", targetLocales: ["de"], files: [{ path: "m/[locale].json" }] },
    "m/en.json": { a: "Hi {name}", b: "Bye" },
  });
  const broken = fakeProvider((text) => text.replace("{name}", "{Name}"));
  const r = await runTranslate(dir, { provider: broken, log: () => {} });
  assert.deepEqual(r.failed.map((f) => f.id), ["a"]);
  assert.equal(broken.calls.length, 2, "failed key is retried once with feedback");
  assert.ok(broken.calls[1].items[0].previous_attempt_problems[0].includes("missing placeholder"));
  assert.deepEqual(read(dir, "m/de.json"), { b: "Bye" });
  assert.ok(runCheck(dir).some((p) => p.includes("a is missing")));
  const fixed = fakeProvider();
  await runTranslate(dir, { provider: fixed, log: () => {} });
  assert.deepEqual(fixed.calls[0].keys, ["a"]);
});

test("lockedKeys copy the source; ignoredKeys keep whatever the target has", async () => {
  const dir = tmpProject({
    "glotci.json": {
      sourceLocale: "en",
      targetLocales: ["fr"],
      files: [{ path: "[locale].json", lockedKeys: ["brand.*"], ignoredKeys: ["legal"] }],
    },
    "en.json": { brand: { name: "Acme" }, legal: "Terms", hi: "Hi" },
    "fr.json": { legal: "Conditions (relu par un juriste)" },
  });
  await runTranslate(dir, { provider: fakeProvider(), log: () => {} });
  assert.deepEqual(read(dir, "fr.json"), { brand: { name: "Acme" }, legal: "Conditions (relu par un juriste)", hi: "[fr] Hi" });
});

test("provider errors mark the batch failed instead of crashing", async () => {
  const provider = { name: "down", complete: async () => { throw new Error("HTTP 503"); } };
  const r = await translateItems(provider, { items: [{ id: "x", source: "Hello" }], sourceLocale: "en", targetLocale: "de" });
  assert.deepEqual(r.failed, [{ id: "x", errors: ["HTTP 503"] }]);
});

test("migrates Lingo.dev i18n.json (v1.x buckets and legacy path->type form)", () => {
  const modern = fromLingoConfig({
    version: 1.8,
    locale: { source: "en", targets: ["es", "pt-BR"] },
    buckets: {
      json: { include: ["locales/[locale].json", { path: "app/[locale]/common.json", delimiter: "_" }, "docs/**/[locale].json"], lockedKeys: ["brand"] },
      markdown: { include: ["content/[locale]/*.md"] },
    },
    provider: { id: "openai", model: "gpt-x", prompt: "Translate from {source} to {target}, keep it short." },
  });
  assert.deepEqual(modern.config.files, [
    { path: "locales/[locale].json", localeDelimiter: null, lockedKeys: ["brand"], ignoredKeys: [] },
    { path: "app/[locale]/common.json", localeDelimiter: "_", lockedKeys: ["brand"], ignoredKeys: [] },
  ]);
  assert.deepEqual(modern.config.provider, { id: "openai", model: "gpt-x" });
  assert.ok(modern.notes.some((n) => n.includes("glob")));
  assert.ok(modern.notes.some((n) => n.includes("markdown")));

  const legacy = fromLingoConfig({ version: 1, locale: { source: "en", targets: ["de"] }, buckets: { "i18n/[locale].json": "json" } });
  assert.deepEqual(legacy.config.files.map((f) => f.path), ["i18n/[locale].json"]);
  assert.equal(legacy.config.provider.id, "anthropic");
});

test("migrates inlang / Paraglide settings", () => {
  const { config } = fromInlangSettings({
    baseLocale: "en",
    locales: ["en", "de", "ja"],
    "plugin.inlang.messageFormat": { pathPattern: "./messages/{locale}.json" },
  });
  assert.deepEqual(config.files, [{ path: "messages/[locale].json" }]);
  assert.deepEqual(config.targetLocales, ["de", "ja"]);
});

test("locale delimiter rewrites the code in file paths", async () => {
  const dir = tmpProject({
    "glotci.json": { sourceLocale: "en-US", targetLocales: ["pt-BR"], files: [{ path: "l/[locale].json", localeDelimiter: "_" }] },
    "l/en_US.json": { a: "Hi" },
  });
  await runTranslate(dir, { provider: fakeProvider(), log: () => {} });
  assert.deepEqual(read(dir, "l/pt_BR.json"), { a: "[pt-BR] Hi" });
});

test("glossary check tolerates inflection but keeps protected terms exact", () => {
  const glossary = { Acme: "*", invoice: { pl: "faktura", de: "Rechnung" } };
  const ok = (source, translation, locale) => checkTranslation({ source, translation, locale, glossary }).errors;
  assert.deepEqual(ok("You have # invoices", "Masz # faktur", "pl"), []);
  assert.deepEqual(ok("Send the invoice", "Wyślij fakturę", "pl"), []);
  assert.deepEqual(ok("Your invoices", "Deine Rechnungen", "de"), []);
  assert.equal(ok("Send the invoice", "Wyślij rachunek", "pl").length, 1);
  assert.equal(ok("Open Acme", "Otwórz Akme", "pl").length, 1);
});

test("per-locale instructions reach only their locale", async () => {
  const seen = [];
  const provider = { name: "spy", complete: async ({ system, user }) => {
    seen.push(system);
    const items = JSON.parse(user.slice(user.indexOf("[")));
    return { translations: items.map((i) => ({ key: i.key, text: i.text })) };
  } };
  await translateItems(provider, { items: [{ id: "a", source: "Hi" }], sourceLocale: "en", targetLocale: "ja-JP",
    instructions: { "*": "ALL", ja: "JAPANESE", de: "GERMAN" } });
  assert.ok(seen[0].includes("ALL") && seen[0].includes("JAPANESE") && !seen[0].includes("GERMAN"));
});

test("--all re-translates existing strings; changed instructions are detected until refreshed", async () => {
  const { staleContexts } = await import("../src/run.js");
  const { loadConfig, loadLock } = await import("../src/config.js");
  const dir = tmpProject({
    "glotci.json": { sourceLocale: "en", targetLocales: ["de", "ja"], files: [{ path: "[locale].json" }], instructions: { ja: "casual" } },
    "en.json": { a: "Hi", b: "Bye" },
  });
  await runTranslate(dir, { provider: fakeProvider(), log: () => {} });
  assert.deepEqual(staleContexts(loadConfig(dir), loadLock(dir)), []);

  const cfg = read(dir, "glotci.json");
  cfg.instructions.ja = "polite";
  fs.writeFileSync(path.join(dir, "glotci.json"), JSON.stringify(cfg));
  assert.deepEqual(staleContexts(loadConfig(dir), loadLock(dir)), ["ja"]);

  const plain = fakeProvider();
  const r = await runTranslate(dir, { provider: plain, log: () => {} });
  assert.equal(plain.calls.length, 0, "a normal run does not re-translate");
  assert.deepEqual(r.staleContexts, ["ja"]);

  const forced = fakeProvider((t, l) => `(${l}) ${t}`);
  // Add a new source string too: --refresh ja must still translate it for de.
  fs.writeFileSync(path.join(dir, "en.json"), JSON.stringify({ a: "Hi", b: "Bye", c: "New" }));
  const r2 = await runTranslate(dir, { provider: forced, refresh: ["ja"], log: () => {} });
  assert.deepEqual(forced.calls.map((c) => [c.locale, c.keys]), [["de", ["c"]], ["ja", ["a", "b", "c"]]]);
  assert.deepEqual(read(dir, "ja.json"), { a: "(ja) Hi", b: "(ja) Bye", c: "(ja) New" });
  assert.deepEqual(read(dir, "de.json"), { a: "[de] Hi", b: "[de] Bye", c: "(de) New" });
  assert.deepEqual(r2.staleContexts, []);
  assert.deepEqual(runCheck(dir), []);
  await assert.rejects(runTranslate(dir, { provider: forced, refresh: ["fr"], log: () => {} }), /Not a target locale/);
});

test("review: approval is stored per key and lapses when the source or the text changes", async () => {
  const { reviewItems, saveReview, unreviewedProblems } = await import("../src/review.js");
  const dir = tmpProject({
    "glotci.json": { sourceLocale: "en", targetLocales: ["de"], files: [{ path: "[locale].json" }] },
    "en.json": { nav: { home: "Home {name}" }, bye: "Bye" },
  });
  await runTranslate(dir, { provider: fakeProvider(), log: () => {} });
  assert.deepEqual(reviewItems(dir).items.map((i) => [i.id, i.status]), [["nav.home", "needs-review"], ["bye", "needs-review"]]);
  assert.equal(unreviewedProblems(dir).length, 2);

  // An edit that breaks a placeholder is refused and nothing is written.
  const bad = saveReview(dir, { file: "[locale].json", locale: "de", id: "nav.home", text: "Start {nom}" });
  assert.equal(bad.ok, false);
  assert.equal(read(dir, "de.json").nav.home, "[de] Home {name}");

  assert.equal(saveReview(dir, { file: "[locale].json", locale: "de", id: "nav.home", text: "Start {name}" }).ok, true);
  assert.deepEqual(read(dir, "de.json"), { nav: { home: "Start {name}" }, bye: "[de] Bye" });
  assert.deepEqual(reviewItems(dir).items.map((i) => i.status), ["reviewed", "needs-review"]);
  assert.deepEqual(runCheck(dir), [], "a reviewer's edit keeps the string up to date");

  // A later translation run must keep the review state.
  await runTranslate(dir, { provider: fakeProvider(), log: () => {} });
  assert.equal(reviewItems(dir).items[0].status, "reviewed");

  // Changing the source makes the key outdated; re-translating it makes it need review again.
  fs.writeFileSync(path.join(dir, "en.json"), JSON.stringify({ nav: { home: "Go home {name}" }, bye: "Bye" }));
  assert.equal(reviewItems(dir).items[0].status, "outdated");
  await runTranslate(dir, { provider: fakeProvider(), log: () => {} });
  assert.equal(reviewItems(dir).items[0].status, "needs-review");

  // Saving without approving removes an earlier approval.
  saveReview(dir, { file: "[locale].json", locale: "de", id: "bye", text: "Tschüss" });
  saveReview(dir, { file: "[locale].json", locale: "de", id: "bye", text: "Tschüss!", approve: false });
  assert.equal(reviewItems(dir).items[1].status, "needs-review");
});

test("review server: token and host are required; free tier stops approvals at the limit", async () => {
  const { startReviewServer } = await import("../src/review-server.js");
  const { FREE_REVIEWS } = await import("../src/license.js");
  const strings = Object.fromEntries(Array.from({ length: FREE_REVIEWS + 1 }, (_, n) => [`k${n}`, `Text ${n}`]));
  const dir = tmpProject({
    "glotci.json": { sourceLocale: "en", targetLocales: ["de"], files: [{ path: "[locale].json" }] },
    "en.json": strings,
  });
  await runTranslate(dir, { provider: fakeProvider(), log: () => {} });
  const srv = await startReviewServer(dir, { license: { licensed: false, reason: "no license key" } });
  try {
    const base = new URL(srv.url).origin;
    assert.equal((await fetch(`${base}/api/state`)).status, 403);
    const h = { "x-glotci-token": srv.token, "content-type": "application/json" };
    const state = await (await fetch(`${base}/api/state`, { headers: h })).json();
    assert.equal(state.items.length, FREE_REVIEWS + 1);
    assert.equal(state.license.freeLeft, FREE_REVIEWS);
    let last;
    for (const i of state.items) {
      last = await fetch(`${base}/api/save`, { method: "POST", headers: h, body: JSON.stringify({ file: i.file, locale: i.locale, id: i.id, text: i.translation }) });
      if (last.status !== 200) break;
    }
    assert.equal(last.status, 402);
    assert.match((await last.json()).errors[0], /free tier/i);
  } finally {
    await srv.close();
  }
});

test("license: Polar responses map to licensed / not licensed, with an offline grace period", async () => {
  const { getLicense } = await import("../src/license.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "glotci-home-"));
  const env = { GLOTCI_LICENSE_KEY: "GLOTCI-TEST" };
  process.env.XDG_CONFIG_HOME = home;
  const respond = (status, body) => async (url, init) => {
    assert.equal(JSON.parse(init.body).key, "GLOTCI-TEST");
    return { status, json: async () => body };
  };
  assert.equal((await getLicense({ env, fetchImpl: respond(200, { status: "granted" }) })).licensed, true);
  assert.equal((await getLicense({ env, fetchImpl: respond(404, {}) })).licensed, false);
  assert.equal((await getLicense({ env: {}, fetchImpl: respond(200, { status: "granted" }) })).reason, "no license key");

  // Stored key validated recently keeps working when Polar is unreachable, but not after 7 days.
  const { activateLicense } = await import("../src/license.js");
  await activateLicense("GLOTCI-TEST", { fetchImpl: respond(200, { status: "granted" }), now: 1_000 });
  const down = async () => { throw new Error("offline"); };
  assert.deepEqual((await getLicense({ env: {}, fetchImpl: down, now: 2_000 })).offline, true);
  assert.equal((await getLicense({ env: {}, fetchImpl: down, now: 1_000 + 8 * 86_400_000 })).licensed, false);
  delete process.env.XDG_CONFIG_HOME;
});

test("YAML: Rails files keep their locale root, Ruby placeholders are checked, plural gaps are reported", async () => {
  const en = [
    "# English",
    "en:",
    "  greeting: \"Hello, %{name}!\"",
    "  billing:",
    "    invoices:",
    "      one: \"%{count} invoice\"",
    "      other: \"%{count} invoices\"",
    "    note: |",
    "      Line one",
    "      line two",
    "",
  ].join("\n");
  const dir = tmpProject({
    "glotci.json": { sourceLocale: "en", targetLocales: ["de", "pt-BR", "pl"], files: [{ path: "config/locales/[locale].yml" }] },
    "config/locales/en.yml": en,
    // An existing German file whose translation is adopted as is.
    "config/locales/de.yml": "de:\n  greeting: \"Hallo, %{name}!\"\n",
  });
  const provider = fakeProvider();
  const report = await runTranslate(dir, { provider, log: () => {} });
  const YAML = (await import("yaml")).default;
  const de = YAML.parse(fs.readFileSync(path.join(dir, "config/locales/de.yml"), "utf8"));
  assert.deepEqual(Object.keys(de), ["de"]);
  assert.equal(de.de.greeting, "Hallo, %{name}!");
  assert.equal(de.de.billing.invoices.other, "[de] %{count} invoices");
  assert.equal(de.de.billing.note, "[de] Line one\nline two\n");
  const pt = YAML.parse(fs.readFileSync(path.join(dir, "config/locales/pt-BR.yml"), "utf8"));
  assert.deepEqual(Object.keys(pt), ["pt-BR"]);
  // Polish needs few and many forms that the English group does not have.
  const gap = report.warnings.find((w) => w.file === "config/locales/pl.yml" && w.id === "billing.invoices");
  assert.match(gap.warnings[0], /few, many/);
  assert.ok(!report.warnings.some((w) => w.file === "config/locales/de.yml"));
  assert.deepEqual(runCheck(dir), []);

  // A lost Ruby placeholder is refused.
  const broken = fakeProvider((t) => t.replace("%{name}", "%{nom}"));
  fs.writeFileSync(path.join(dir, "config/locales/en.yml"), en.replace("Hello, %{name}!", "Hi, %{name}!"));
  const r2 = await runTranslate(dir, { provider: broken, log: () => {} });
  assert.ok(r2.failed.some((f) => f.id === "greeting" && f.errors.some((e) => e.includes("%{name}"))));
});

test("YAML: flat files without a locale root (Symfony) stay flat", async () => {
  const dir = tmpProject({
    "glotci.json": { sourceLocale: "en", targetLocales: ["fr"], files: [{ path: "translations/messages.[locale].yaml" }] },
    "translations/messages.en.yaml": "welcome: 'Welcome, %name%'\nnav.home: Home\n",
  });
  await runTranslate(dir, { provider: fakeProvider(), log: () => {} });
  const text = fs.readFileSync(path.join(dir, "translations/messages.fr.yaml"), "utf8");
  const YAML = (await import("yaml")).default;
  assert.deepEqual(YAML.parse(text), { welcome: "[fr] Welcome, %name%", "nav.home": "[fr] Home" });
  assert.deepEqual(runCheck(dir), []);
});

test("migrate-from-lingo carries over yaml and yaml-root-key buckets", () => {
  const { config, notes } = fromLingoConfig({
    locale: { source: "en", targets: ["de"] },
    buckets: { "yaml-root-key": { include: ["config/locales/[locale].yml"] }, markdown: { include: ["docs/[locale]/*.md"] } },
  });
  assert.deepEqual(config.files.map((f) => f.path), ["config/locales/[locale].yml"]);
  assert.ok(notes.some((n) => n.includes('"markdown"')));
});

test("init finds common message layouts and the locales already present", () => {
  const nextIntl = tmpProject({ "messages/en.json": { a: "Hi" }, "messages/de.json": {}, "messages/pt-BR.json": {}, "messages/README.json": {} });
  assert.deepEqual(detectLayout(nextIntl), { sourceLocale: "en", targetLocales: ["de", "pt-BR"], files: [{ path: "messages/[locale].json" }], found: "messages/en.json" });
  const i18next = tmpProject({ "public/locales/en/common.json": {}, "public/locales/en/home.json": {}, "public/locales/fr/common.json": {} });
  const l = detectLayout(i18next);
  assert.deepEqual(l.files.map((f) => f.path), ["public/locales/[locale]/common.json", "public/locales/[locale]/home.json"]);
  assert.deepEqual(l.targetLocales, ["fr"]);
  const symfony = tmpProject({ "translations/messages.en.yaml": "a: b\n", "translations/messages.fr.yaml": "" });
  assert.deepEqual(detectLayout(symfony).targetLocales, ["fr"]);
  assert.equal(detectLayout(tmpProject({ "src/app.js": "" })), null);
});

test("a fatal provider error (no credentials) stops the run with one message", async () => {
  const dir = tmpProject({ "glotci.json": { sourceLocale: "en", targetLocales: ["de", "fr"], files: [{ path: "m/[locale].json" }] }, "m/en.json": { a: "Hi", b: "Bye" } });
  let calls = 0;
  const provider = { name: "x", async complete() { calls++; const e = new Error("No credentials"); e.fatal = true; throw e; } };
  await assert.rejects(runTranslate(dir, { provider, log: () => {} }), /No credentials/);
  assert.equal(calls, 1);
});

test("migrate-from-lingo drops the source locale from targets (Lingo allows it)", () => {
  const { config, notes } = fromLingoConfig({
    locale: { source: "en", targets: ["de", "en", "pt_PT"] },
    buckets: { json: { include: ["translations/[locale].json"] } },
  });
  assert.deepEqual(config.targetLocales, ["de", "pt_PT"]);
  assert.ok(notes.some((n) => n.includes("source locale")));
});
