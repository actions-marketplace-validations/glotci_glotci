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
