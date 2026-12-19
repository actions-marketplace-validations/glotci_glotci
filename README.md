# glotci

**A CI gate for translations, whoever wrote them.** `glotci check` fails the build on renamed placeholders, missing plural forms, sentences left in English, notes from a model and glossary violations, in the message files you already have. No LLM calls, no account, no API key. Translations from a person, a TMS or a coding agent are checked the same way.

If you want, `glotci run` also fills in missing and changed strings with **your own LLM key** and runs every result through the same checks before writing it.

```bash
npx glotci init        # finds your message files (next-intl, i18next, Rails, ...) or reads inlang / Lingo.dev configs
npx glotci check       # CI gate: fails on missing, stale or broken translations (no LLM calls)

# optional: translate missing and changed strings with your own key
export ANTHROPIC_API_KEY=...   # or use OpenAI, OpenRouter, Mistral, or a local Ollama model
npx glotci run
```

## What it checks

`check` runs these on every translation in your files. `run` runs them on each new translation before writing it, and retries a failed string once with the problems sent back to the model.

- Placeholders survive exactly: `{name}`, `{{count}}`, `%{name}`, `%name%`, `%s`, `%1$s`, `<b>…</b>`, `<0>…</0>`
- ICU plurals keep their argument and include every form the target language needs for counts up to 1000 (`other`, plus e.g. `few`/`many` for Polish), taken from `Intl.PluralRules`; explicit selectors such as `=1` count
- Not left in English: a translation that is an unchanged copy of a sentence fails; Japanese, Chinese and Korean translations must actually use that script
- No model chatter: notes such as `(Note: …)` or a leading `Translation:` fail
- Glossary terms: keep `"Acme": "*"` untranslated, or force `"budget": { "de": "Budget" }`
- Length warning when a translation is much longer than the source (UI overflow)

## Only what changed

`glotci.lock` records the source text each translation was made from. Edit an English string and only that key is re-translated in every language; delete it and it disappears from the target files. Existing translations are adopted as-is on the first run, so switching costs nothing.

Changed your `instructions` or `glossary`? Existing strings keep their old wording, and `run` and `check` tell you which locales are affected. Refresh them with:

```bash
npx glotci run --refresh ja
```

## GitHub Action

As a pull-request check (no key needed):

```yaml
# .github/workflows/translation-check.yml
on: pull_request
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: glotci/glotci@v0
        with:
          mode: check
```

To translate new strings with your own key and open a pull request:

```yaml
# .github/workflows/translations.yml
on:
  push:
    branches: [main]
    paths: ["messages/en.json"]   # your source file
permissions:
  contents: write
  pull-requests: write
  statuses: write
jobs:
  translate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: glotci/glotci@v0
        with:
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
```

The repository needs **Settings → Actions → General → Workflow permissions: "Read and write" and "Allow GitHub Actions to create and approve pull requests"** for `mode: pr`.

**Checks on the translation PR.** GitHub does not start other workflows for commits pushed with the default `GITHUB_TOKEN`, so a separate `glotci check` job won't run on the translation PR. The Action runs the check itself and reports it as a `glotci` commit status (needs `statuses: write`); you can require that status in branch protection. To have your other workflows run on the PR too, pass a GitHub App or fine-grained personal access token as `token`.

Pass `args: "--refresh ja"` to refresh a locale after changing its instructions.

Use `mode: commit` to commit translations straight to the branch instead of opening a pull request.

## With Crowdin, Weblate or Transifex

If translators work in a TMS, its sync opens pull requests with translation files, and those are where placeholders get renamed or plural forms go missing. Check them before they merge. Limit the check to pull requests that touch target files, so that a feature PR that only adds English strings isn't blocked while the translations are still on their way:

```yaml
# .github/workflows/translation-check.yml
on:
  pull_request:
    paths:
      - "messages/*.json"
      - "!messages/en.json"   # your source file
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: glotci/glotci@v0
        with:
          mode: check
```

The check has to actually run on those PRs:

- **Crowdin GitHub integration** adds `[ci skip]` to its commit messages by default, which stops GitHub Actions for that commit. Turn that option off for the check to run.
- **Crowdin GitHub Action** opens its pull request with the token you give it. With the default `GITHUB_TOKEN`, GitHub doesn't start other workflows for it; use a personal access token or a GitHub App token, as Crowdin's own example does.
- **Transifex** can prefix its commit messages to keep them out of workflow runs. Leave that off.
- **Weblate** pushes through a fork unless you set a push branch. Pull requests from forks run `pull_request` workflows without secrets, which `mode: check` doesn't need; depending on your repository settings, a maintainer may have to approve the first run.

A string the TMS hasn't delivered yet counts as missing, so a sync PR with only some languages done fails until the rest arrive.

## Configuration

```json
{
  "sourceLocale": "en",
  "targetLocales": ["de", "pl", "ja"],
  "files": [{ "path": "messages/[locale].json", "lockedKeys": ["brand.*"], "ignoredKeys": [] }],
  "provider": { "id": "anthropic" },
  "instructions": "Informal tone. Acme is a budgeting app for freelancers.",
  "glossary": { "Acme": "*", "invoice": { "de": "Rechnung", "pl": "faktura" } }
}
```

| Provider `id` | Key | Notes |
|---|---|---|
| `anthropic` (default) | `ANTHROPIC_API_KEY` or `ant auth login` | default model `claude-opus-5-5`; set `"model"` to change it |
| `openai` | `OPENAI_API_KEY` | `"model"` required |
| `openrouter` | `OPENROUTER_API_KEY` | `"model"` required |
| `mistral` | `MISTRAL_API_KEY` | `"model"` required |
| `ollama` | none | local models, `"model"` required |
| `openai-compatible` | `GLOTCI_API_KEY` | `"baseUrl"` and `"model"` required |

`instructions` can also be set per locale, which helps with tone: an informal "du / ty" makes sense in German and Polish but reads oddly in Japanese.

```json
"instructions": {
  "*": "Acme is a budgeting app for freelancers.",
  "de": "Informal: use du.",
  "pl": "Informal: use ty.",
  "ja": "Polite but friendly (です/ます)."
}
```

Works with nested JSON (i18next, next-intl, vue-i18n) and flat JSON (Paraglide / inlang message format). Paraglide variant messages are left untouched.

YAML works too (`.yml`, `.yaml`): Rails `config/locales/[locale].yml` files keep their `en:` / `de:` root key, and flat Symfony `messages.[locale].yaml` files stay flat. Rails plural groups (`one:` / `other:`) are translated form by form; when a target language needs forms the source does not have (Polish and Russian need `few` and `many`), glotci prints a warning so you can add them. Comments in generated target files are not kept.

PO, XLIFF and mobile formats are not supported yet: open an issue with your format.

## Moving from the `lingo.dev` v0 CLI

The `lingo.dev` npm package is deprecated and its V1 API stops on **29 January 2027**. If you want to keep translating in your own CI with your own key:

```bash
npx glotci migrate-from-lingo   # reads i18n.json, keeps your files and existing translations
npx glotci run
```

JSON buckets, `lockedKeys`, `ignoredKeys` and provider settings are carried over; anything that is not is listed. glotci is an independent project and is not affiliated with Lingo.dev.

## Review translations

```bash
npx glotci review
```

Opens a local page (127.0.0.1 only, protected by a per-session token) where a translator, PM or developer reads each string next to its source, edits it and approves it. Edits go through the same checks as machine translations, so a broken placeholder is refused. Approvals are stored in `glotci.lock`:

![glotci review: source and translation side by side; an edit that renames {{email}} is refused](https://raw.githubusercontent.com/glotci/glotci/main/docs/review.png)

- an approval lapses when the source text or the translation changes;
- `glotci check --require-review` (or `"review": { "required": true }` in `glotci.json`) fails CI until every translation is approved.

In the [demo repository](https://github.com/glotci/demo), review is required: [pull request #2](https://github.com/glotci/demo/pull/2) carries machine translations nobody has approved yet, so its `glotci` status fails until someone approves them with `glotci review`.

The free tier covers 25 approvals per repository. A [glotci Team license](https://glotci.github.io/glotci/#pricing) ($29/month) unlocks unlimited approvals:

```bash
npx glotci license <your-key>      # or set GLOTCI_LICENSE_KEY
```

The key is validated against Polar, the payment provider, and keeps working offline for 7 days. The CLI is MIT-licensed, so the check is an honour system: if your team relies on `glotci review`, a license keeps the project going.

## License

MIT
