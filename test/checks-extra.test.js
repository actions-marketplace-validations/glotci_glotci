import { test } from "node:test";
import assert from "node:assert/strict";
import { checkTranslation, missingPluralCategories } from "../src/checks.js";

const has = (r, re) => r.errors.some((e) => re.test(e));

test("Polish ICU plural needs few and many", () => {
  const source = "{count, plural, one {# invoice} other {# invoices}}";
  assert.deepEqual(missingPluralCategories("{count, plural, one {# faktura} other {# faktury}}", "pl"), ["few", "many"]);
  assert.ok(has(checkTranslation({ source, translation: "{count, plural, one {# faktura} other {# faktury}}", locale: "pl" }), /few, many/));
  assert.equal(checkTranslation({ source, translation: "{count, plural, one {# faktura} few {# faktury} many {# faktur} other {# faktury}}", locale: "pl" }).errors.length, 0);
  assert.equal(checkTranslation({ source, translation: "{count, plural, other {# 件の請求書}}", locale: "ja" }).errors.length, 0);
});

test("untranslated copy of the source is an error only for prose", () => {
  assert.ok(has(checkTranslation({ source: "Import a CSV file now.", translation: "Import a CSV file now.", locale: "pl" }), /identical/));
  assert.equal(checkTranslation({ source: "Acme", translation: "Acme", locale: "pl" }).errors.length, 0);
  assert.equal(checkTranslation({ source: "OK", translation: "OK", locale: "de" }).errors.length, 0);
});

test("CJK locales need CJK characters, except for single words", () => {
  assert.ok(has(checkTranslation({ source: "Export finished.", translation: "Export finished.", locale: "ja" }), /script/));
  assert.equal(checkTranslation({ source: "Acme", translation: "Acme", locale: "ja" }).errors.length, 0);
  assert.equal(checkTranslation({ source: "Export finished.", translation: "エクスポートが完了しました。", locale: "ja" }).errors.length, 0);
});

test("notes added by the model are flagged", () => {
  assert.ok(has(checkTranslation({ source: "Export done", translation: "Eksport zakończony (Uwaga: forma nieformalna)", locale: "pl" }), /note/));
  assert.equal(checkTranslation({ source: "Export done", translation: "Eksport zakończony (2 pliki)", locale: "pl" }).errors.length, 0);
});

// False alarms found by running check on 35 public repositories (19.12.2026).
test("text inside plural branches is not a placeholder", () => {
  const source = "{count} total {count, plural, =1 {session} other {sessions}}";
  assert.equal(checkTranslation({ source, translation: "{count} insgesamt {count, plural, =1 {Sitzung} other {Sitzungen}}", locale: "de" }).errors.length, 0);
  const year = "Every {n, plural, one {year} other {# years}}";
  assert.equal(checkTranslation({ source: year, translation: "Vsako {n, plural, one {leto} two {leti} few {leta} other {let}}", locale: "sl" }).errors.length, 0);
  assert.ok(has(checkTranslation({ source: "Hi {name}, {n, plural, one {# item} other {# items}}", translation: "Hallo {n, plural, one {# Element} other {# Elemente}}", locale: "de" }), /missing placeholder\(s\): name/));
});

test("explicit =N selectors cover a category, and million-only categories are not required", () => {
  assert.deepEqual(missingPluralCategories("{y, plural, =0 {} =1 {# año} other {# años}}", "es"), []);
  assert.deepEqual(missingPluralCategories("{n, plural, one {# item} other {# itens}}", "pt"), []);
  assert.deepEqual(missingPluralCategories("{n, plural, =1 {راوٍ} two {راويان} few {رواة} other {راوٍ}}", "ar"), ["zero", "many"]);
  assert.deepEqual(missingPluralCategories("{n, plural, one {# film} other {# filmy}}", "cs"), ["few"]);
});

test("tags with attributes keep their name, unpaired <word> is literal text", () => {
  const source = '{{ start }} <span class="muted">at</span> {{ time }}';
  assert.equal(checkTranslation({ source, translation: '{{ start }} <span class="muted">um</span> {{ time }}', locale: "de" }).errors.length, 0);
  assert.ok(has(checkTranslation({ source, translation: "{{ start }} um {{ time }}", locale: "de" }), /<span>/));
  assert.equal(checkTranslation({ source: "Name, e.g. <server-or-group>", translation: "Nombre, p. ej. <servidor-o-grupo>", locale: "es" }).errors.length, 0);
  assert.equal(checkTranslation({ source: "Line one<br/>line two", translation: "Zeile eins<br/>Zeile zwei", locale: "de" }).errors.length, 0);
});

test("CJK script check skips names and technical labels", () => {
  for (const label of ["Adobe RGB", "Webhook URL", "Microsoft Store"]) {
    assert.equal(checkTranslation({ source: label, translation: label, locale: "zh-CN" }).errors.length, 0, label);
  }
  assert.ok(has(checkTranslation({ source: "Open in a new tab", translation: "Open in a new tab", locale: "ja" }), /identical/));
  assert.equal(checkTranslation({ source: "Open in a new tab", translation: "Open in a new tab", locale: "ja" }).errors.length, 1);
});

test("MediaWiki PLURAL magic words are not compared as placeholders", () => {
  assert.equal(checkTranslation({ source: "$1 more {{PLURAL:$1|entry|entries}}", translation: "$1 weitere {{PLURAL:$1|Eintrag|Einträge}}", locale: "de" }).errors.length, 0);
});

test("positional ICU arguments are checked", () => {
  assert.ok(has(checkTranslation({ source: "Deleted {0} files", translation: "Usunięto pliki", locale: "pl" }), /missing placeholder\(s\): 0/));
});

test("identical copies of names, product labels and bare plurals are not flagged", () => {
  for (const text of ["AWS Builder ID", "VS Code / Copilot", "IAM Identity Center", "{quantity, plural, one {#} other {#}}"]) {
    assert.equal(checkTranslation({ source: text, translation: text, locale: "fr" }).errors.length, 0, text);
  }
});

test("'other' may stand in for one form when whole numbers never select it (ru, pl)", () => {
  assert.deepEqual(missingPluralCategories("{n, plural, one {# задача} few {# задачи} other {# задач}}", "ru"), []);
  assert.deepEqual(missingPluralCategories("{n, plural, one {# faktura} few {# faktury} other {# faktur}}", "pl"), []);
  assert.deepEqual(missingPluralCategories("{n, plural, one {# задача} other {# задач}}", "ru"), ["few", "many"]);
  // Czech: 5 selects "other", so a missing "few" is never covered by it.
  assert.deepEqual(missingPluralCategories("{n, plural, one {# soubor} other {# souborů}}", "cs"), ["few"]);
});
