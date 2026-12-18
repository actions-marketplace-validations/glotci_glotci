import { checkTranslation, glossaryFor } from "./checks.js";

const SCHEMA = {
  type: "object",
  properties: {
    translations: {
      type: "array",
      items: {
        type: "object",
        properties: { key: { type: "string" }, text: { type: "string" } },
        required: ["key", "text"],
        additionalProperties: false,
      },
    },
  },
  required: ["translations"],
  additionalProperties: false,
};

export function resolveInstructions(instructions, locale) {
  if (!instructions) return "";
  if (typeof instructions === "string") return instructions;
  // Per-locale form: { "*": "applies to all", "ja": "only for Japanese" }
  return [instructions["*"], instructions[locale] ?? instructions[locale.split(/[-_]/)[0]]].filter(Boolean).join("\n");
}

function systemPrompt({ sourceLocale, targetLocale, instructions }) {
  instructions = resolveInstructions(instructions, targetLocale);
  return [
    `You translate user-interface strings of a software product from locale "${sourceLocale}" to locale "${targetLocale}".`,
    "Each string is shown to end users in the product, so write natural, idiomatic text a native speaker would expect in an app, and keep it about as short as the source.",
    "Keep every placeholder exactly as written, character for character: {name}, {{name}}, %{name}, %name%, %s, %1$s, and tags such as <b> or <0>.",
    "In ICU messages such as {count, plural, one {...} other {...}}, keep the argument name and the keyword plural or select unchanged, translate only the text inside the cases, and use the plural categories the target language needs; always include other.",
    "When a glossary term is listed for a string, use exactly the given rendering.",
    'Reply with JSON only: {"translations":[{"key":"<key>","text":"<translation>"}]}, one entry for every key you were given, with the keys unchanged.',
    instructions ? `Product-specific instructions from the team:\n${instructions}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function userPrompt(items, glossary, targetLocale, feedback) {
  const payload = items.map(({ id, source }) => {
    const entry = { key: id, text: source };
    const terms = glossaryFor(glossary, source, targetLocale);
    if (terms.length) entry.glossary = Object.fromEntries(terms.map((t) => [t.term, t.expected]));
    if (feedback?.has(id)) entry.previous_attempt_problems = feedback.get(id);
    return entry;
  });
  return `Translate these strings:\n${JSON.stringify(payload, null, 2)}`;
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * Translates items [{ id, source }] into one target locale.
 * Every result is checked; failed keys are retried once with the problems listed.
 * Returns { translated: Map<id, text>, failed: [{ id, errors }], warnings: [{ id, warnings }] }.
 */
export async function translateItems(provider, { items, sourceLocale, targetLocale, instructions, glossary, maxLengthRatio, batchSize = 40 }) {
  const translated = new Map();
  const warnings = [];
  let pending = items;
  let feedback = null;
  let failed = [];
  for (let attempt = 0; attempt < 2 && pending.length; attempt++) {
    failed = [];
    const nextFeedback = new Map();
    for (const batch of chunk(pending, batchSize)) {
      let result;
      try {
        result = await provider.complete({
          system: systemPrompt({ sourceLocale, targetLocale, instructions }),
          user: userPrompt(batch, glossary, targetLocale, feedback),
          schema: SCHEMA,
        });
      } catch (err) {
        if (err.fatal) throw err;
        for (const item of batch) failed.push({ ...item, errors: [err.message] });
        continue;
      }
      const byKey = new Map((result?.translations ?? []).filter((t) => t && typeof t.key === "string").map((t) => [t.key, t.text]));
      for (const item of batch) {
        if (!byKey.has(item.id)) {
          failed.push({ ...item, errors: ["the model returned no translation for this key"] });
          nextFeedback.set(item.id, ["you did not return this key"]);
          continue;
        }
        const text = byKey.get(item.id);
        const check = checkTranslation({ source: item.source, translation: text, locale: targetLocale, glossary, maxLengthRatio });
        if (check.errors.length) {
          failed.push({ ...item, errors: check.errors });
          nextFeedback.set(item.id, check.errors);
        } else {
          translated.set(item.id, text);
          if (check.warnings.length) warnings.push({ id: item.id, warnings: check.warnings });
        }
      }
    }
    pending = failed.map(({ id, source }) => ({ id, source }));
    feedback = nextFeedback;
  }
  return { translated, failed: failed.map(({ id, errors }) => ({ id, errors })), warnings };
}
