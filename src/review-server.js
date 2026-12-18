// `glotci review`: a local web page for reviewing translations. It listens on 127.0.0.1 only,
// and every API call must carry a random per-session token, so other sites open in the same
// browser cannot read or change the project.

import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { reviewItems, saveReview, countReviewed } from "./review.js";
import { loadLock } from "./config.js";
import { getLicense, FREE_REVIEWS } from "./license.js";

const UI_FILE = fileURLToPath(new URL("./review-ui.html", import.meta.url));
const MAX_BODY = 1024 * 1024;

function send(res, status, body, type = "application/json; charset=utf-8") {
  res.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  res.end(type.startsWith("application/json") ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("Request body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sameToken(a, b) {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Starts the server. Returns { url, server, close }. `license` can be injected for tests. */
export async function startReviewServer(cwd, { port = 0, license = null, log = console.log } = {}) {
  const token = crypto.randomBytes(18).toString("base64url");
  const lic = license ?? (await getLicense());
  const html = fs.readFileSync(UI_FILE, "utf8");

  const licenseState = () => {
    const used = countReviewed(loadLock(cwd));
    return { licensed: lic.licensed, offline: !!lic.offline, reason: lic.reason ?? null, freeLimit: FREE_REVIEWS, freeLeft: Math.max(0, FREE_REVIEWS - used) };
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      // Reject requests whose Host is not this server (DNS rebinding).
      const host = req.headers.host ?? "";
      if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) return send(res, 403, { error: "Forbidden host" });

      if (req.method === "GET" && url.pathname === "/") return send(res, 200, html, "text/html; charset=utf-8");
      if (!url.pathname.startsWith("/api/")) return send(res, 404, { error: "Not found" });
      if (!sameToken(req.headers["x-glotci-token"], token)) return send(res, 403, { error: "Missing or wrong session token" });

      if (req.method === "GET" && url.pathname === "/api/state") {
        return send(res, 200, { ...reviewItems(cwd), license: licenseState() });
      }
      if (req.method === "POST" && url.pathname === "/api/save") {
        const body = await readBody(req);
        const state = licenseState();
        if (body.approve !== false && !state.licensed && state.freeLeft <= 0) {
          return send(res, 402, {
            ok: false,
            errors: [`The free tier covers ${FREE_REVIEWS} approved strings. Add a glotci Team license key to keep reviewing.`],
          });
        }
        const result = saveReview(cwd, body);
        return send(res, result.ok ? 200 : 422, { ...result, license: licenseState() });
      }
      return send(res, 404, { error: "Not found" });
    } catch (err) {
      return send(res, 400, { ok: false, errors: [err.message] });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/#token=${token}`;
  return { url, token, server, close: () => new Promise((r) => server.close(r)) };
}

export function openBrowser(url) {
  const cmd = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url.replace(/&/g, "^&")] : [url];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {
    // Opening a browser is a convenience; the URL is printed either way.
  }
}
