// Translation providers. Each provider exposes complete({ system, user, schema }) -> parsed JSON object.
// Keys stay with the user: they are read from environment variables, never from the config file.

/** An error that no retry or other batch can fix, such as missing credentials: stops the run. */
export function fatal(message) {
  const err = new Error(message);
  err.fatal = true;
  return err;
}

export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";

const OPENAI_COMPATIBLE = {
  openai: { baseUrl: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY" },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY" },
  mistral: { baseUrl: "https://api.mistral.ai/v1", keyEnv: "MISTRAL_API_KEY" },
  ollama: { baseUrl: "http://localhost:11434/v1", keyEnv: null },
  "openai-compatible": { baseUrl: null, keyEnv: "GLOTCI_API_KEY" },
};

export const PROVIDER_IDS = ["anthropic", ...Object.keys(OPENAI_COMPATIBLE)];

export async function createProvider(cfg = {}) {
  const id = cfg.id ?? "anthropic";
  if (id === "anthropic") return createAnthropicProvider(cfg);
  if (OPENAI_COMPATIBLE[id]) return createOpenAICompatibleProvider(id, cfg);
  throw new Error(`Unknown provider "${id}". Use one of: ${PROVIDER_IDS.join(", ")}`);
}

async function createAnthropicProvider(cfg) {
  let Anthropic;
  try {
    ({ default: Anthropic } = await import("@anthropic-ai/sdk"));
  } catch {
    throw new Error(`The Anthropic provider needs the "@anthropic-ai/sdk" package. Run "npm install" in the glotci folder.`);
  }
  // Credentials come from ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or an `ant auth login` profile.
  const client = new Anthropic(cfg.baseUrl ? { baseURL: cfg.baseUrl } : {});
  const model = cfg.model ?? DEFAULT_ANTHROPIC_MODEL;
  const useFallbacks = cfg.fallbacks !== false;
  return {
    name: `anthropic/${model}`,
    async complete({ system, user, schema }) {
      const params = {
        model,
        max_tokens: 16000,
        system,
        messages: [{ role: "user", content: user }],
        // Translation is a short, well-specified task; low effort keeps cost and latency down.
        output_config: { effort: cfg.effort ?? "low", format: { type: "json_schema", schema } },
      };
      let response;
      try {
        response = useFallbacks
          ? await client.beta.messages.create({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" })
          : await client.messages.create(params);
      } catch (error) {
        if (error instanceof Anthropic.AuthenticationError) {
          throw fatal("Anthropic rejected the credentials. Check ANTHROPIC_API_KEY (or run `ant auth login` again).");
        } else if (/Could not resolve authentication method/i.test(error?.message ?? "")) {
          throw fatal('No Anthropic credentials found. Set ANTHROPIC_API_KEY, run `ant auth login`, or choose another provider in glotci.json.');
        } else if (error instanceof Anthropic.RateLimitError) {
          throw new Error("Anthropic rate limit reached after retries. Try again later or lower batchSize.");
        } else if (error instanceof Anthropic.APIError) {
          throw new Error(`Anthropic API error ${error.status}: ${error.message}`);
        }
        throw error;
      }
      if (response.stop_reason === "refusal") throw new Error("The model declined this batch (stop_reason: refusal).");
      if (response.stop_reason === "max_tokens") throw new Error("The response was cut off (max_tokens). Lower batchSize.");
      const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
      return parseJson(text);
    },
  };
}

function createOpenAICompatibleProvider(id, cfg) {
  const preset = OPENAI_COMPATIBLE[id];
  const baseUrl = (cfg.baseUrl ?? preset.baseUrl)?.replace(/\/$/, "");
  if (!baseUrl) throw new Error(`Provider "${id}" needs "baseUrl" in glotci.json.`);
  if (!cfg.model) throw new Error(`Provider "${id}" needs "model" in glotci.json.`);
  const keyEnv = cfg.apiKeyEnv ?? preset.keyEnv;
  const apiKey = keyEnv ? process.env[keyEnv] : undefined;
  if (keyEnv && !apiKey && id !== "openai-compatible") throw new Error(`Set ${keyEnv} to use the "${id}" provider.`);
  return {
    name: `${id}/${cfg.model}`,
    async complete({ system, user }) {
      const res = await fetchWithRetry(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({
          model: cfg.model,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          response_format: { type: "json_object" },
        }),
      });
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content;
      if (typeof text !== "string") throw new Error(`${id} returned no message content`);
      return parseJson(text);
    },
  };
}

async function fetchWithRetry(url, init, attempts = 3) {
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, init);
      if (res.ok) return res;
      if (res.status !== 429 && res.status < 500) {
        throw Object.assign(new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`), { fatal: true });
      }
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      if (err.fatal) throw err;
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
  }
  throw lastError;
}

export function parseJson(text) {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error(`The model did not return valid JSON: ${trimmed.slice(0, 200)}`);
  }
}
