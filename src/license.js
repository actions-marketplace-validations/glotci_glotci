// License keys for glotci Team, issued by Polar (https://polar.sh) when a subscription starts
// and revoked when it ends. The CLI is MIT-licensed and this check is an honour system: it
// exists so paying teams can unlock `glotci review` without an account, not as DRM.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const POLAR_ORGANIZATION_ID = "b9319e0f-3a78-4895-ad20-b3288e42ffc5";
export const FREE_REVIEWS = 25;
const VALIDATE_URL = "https://api.polar.sh/v1/customer-portal/license-keys/validate";
const OFFLINE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export function licenseFile() {
  const base = process.env.XDG_CONFIG_HOME || (process.platform === "win32" ? process.env.APPDATA : null) || path.join(os.homedir(), ".config");
  return path.join(base, "glotci", "license.json");
}

function readStored() {
  try {
    return JSON.parse(fs.readFileSync(licenseFile(), "utf8"));
  } catch {
    return null;
  }
}

function writeStored(data) {
  const file = licenseFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
}

export function removeStoredLicense() {
  fs.rmSync(licenseFile(), { force: true });
}

/** Calls Polar. Returns { valid: true, data } | { valid: false, reason } | throws on network errors. */
export async function validateWithPolar(key, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(VALIDATE_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key, organization_id: POLAR_ORGANIZATION_ID }),
  });
  if (res.status === 200) {
    const data = await res.json();
    return data.status === "granted" ? { valid: true, data } : { valid: false, reason: `license key is ${data.status}` };
  }
  if (res.status === 404) return { valid: false, reason: "license key not found, expired or revoked" };
  if (res.status === 422) return { valid: false, reason: "license key has an invalid format" };
  throw new Error(`Polar returned HTTP ${res.status}`);
}

/**
 * Resolves the license from GLOTCI_LICENSE_KEY or the stored file and validates it.
 * A key validated within the last 7 days keeps working offline.
 * Returns { licensed, source, reason?, offline? }.
 */
export async function getLicense({ env = process.env, fetchImpl = fetch, now = Date.now() } = {}) {
  const stored = readStored();
  const key = env.GLOTCI_LICENSE_KEY || stored?.key;
  if (!key) return { licensed: false, reason: "no license key" };
  const source = env.GLOTCI_LICENSE_KEY ? "GLOTCI_LICENSE_KEY" : licenseFile();
  try {
    const result = await validateWithPolar(key, { fetchImpl });
    if (result.valid && !env.GLOTCI_LICENSE_KEY) writeStored({ key, validatedAt: now });
    return result.valid ? { licensed: true, source } : { licensed: false, source, reason: result.reason };
  } catch (err) {
    if (stored?.key === key && now - (stored.validatedAt ?? 0) < OFFLINE_GRACE_MS) {
      return { licensed: true, source, offline: true };
    }
    return { licensed: false, source, reason: `could not reach Polar to validate the key (${err.message})` };
  }
}

/** `glotci license <key>`: validates and stores the key for this user. */
export async function activateLicense(key, { fetchImpl = fetch, now = Date.now() } = {}) {
  const result = await validateWithPolar(key.trim(), { fetchImpl });
  if (!result.valid) throw new Error(`That key did not validate: ${result.reason}.`);
  writeStored({ key: key.trim(), validatedAt: now });
  return licenseFile();
}
