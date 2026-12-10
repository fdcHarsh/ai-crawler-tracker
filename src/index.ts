// The Worker: an hourly cron reads yesterday's (and any missing) crawler
// visits from Cloudflare into D1, and a small password-protected dashboard
// shows them.
//
//   GET /             the dashboard (?site=&days=&group=)
//   GET /export.csv   the same period, one line per day and crawler

import { collectBotVisits } from "./collect";
import { ConfigError, parseSites, type Site } from "./config";
import { configuredSites, crawlerView, crawlersBody, crawlersCsv, page } from "./dashboard";
import { html } from "./html";

export interface Env {
  DB: D1Database;
  SITES: unknown;
  // HTTP Basic password for the dashboard. Leave it unset only when
  // Cloudflare Access (or similar) guards the Worker, and set DASHBOARD_PUBLIC.
  DASHBOARD_PASSWORD?: string;
  DASHBOARD_PUBLIC?: string;
  [secret: string]: unknown;
}

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
  "cache-control": "private, no-store",
};

const respond = (body: BodyInit, status: number, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8", ...headers } });

const message = (status: number, title: string, text: string, headers: Record<string, string> = {}) =>
  respond(page(title, html`<h1>${title}</h1><p class="lede">${text}</p>`), status, headers);

// Compares two strings in time that does not depend on where they differ.
async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  const u = new Uint8Array(x);
  const v = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

// null: let the request in; otherwise the answer to send.
export async function guard(request: Request, env: Env): Promise<Response | null> {
  const password = typeof env.DASHBOARD_PASSWORD === "string" ? env.DASHBOARD_PASSWORD : "";
  if (!password) {
    if (env.DASHBOARD_PUBLIC === "true") return null;
    return message(503, "Dashboard Locked", "Set the DASHBOARD_PASSWORD secret (wrangler secret put DASHBOARD_PASSWORD), or put Cloudflare Access in front of this Worker and set DASHBOARD_PUBLIC to \"true\".");
  }
  const auth = request.headers.get("authorization") ?? "";
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(auth);
  let given = "";
  if (m) {
    try {
      const decoded = atob(m[1]);
      given = decoded.slice(decoded.indexOf(":") + 1);
    } catch {
      given = "";
    }
  }
  if (given && (await sameSecret(given, password))) return null;
  return message(401, "Sign In", "This dashboard needs its password.", { "www-authenticate": 'Basic realm="AI crawler tracker", charset="UTF-8"' });
}

// A cell that starts like a formula is opened as text by spreadsheets.
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function handle(request: Request, env: Env, now = Date.now()): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== "GET" && request.method !== "HEAD") return message(405, "Not Allowed", "Only GET is answered here.", { allow: "GET, HEAD" });
  if (url.pathname !== "/" && url.pathname !== "/export.csv") return message(404, "Not Found", "Nothing here.");
  const blocked = await guard(request, env);
  if (blocked) return blocked;
  let sites: Site[];
  try {
    sites = parseSites(env.SITES);
  } catch (e) {
    if (e instanceof ConfigError) return message(500, "Check the Settings", e.message);
    throw e;
  }
  const v = crawlerView(url, sites.map((s) => s.site));
  if (url.pathname === "/export.csv") {
    const rows = await crawlersCsv(env.DB, v, now);
    const csv = rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
    const name = `crawler-visits-${v.site.replace(/[^a-z0-9.-]/g, "")}-${v.days}d.csv`;
    return new Response(csv, { headers: { ...SECURITY_HEADERS, "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"` } });
  }
  const body = await crawlersBody(env.DB, v, configuredSites(sites, env).has(v.site), now);
  return respond(page(`Bots and AI Crawlers: ${v.site}`, body), 200);
}

export default {
  fetch: (request: Request, env: Env) => handle(request, env),
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    const r = await collectBotVisits(parseSites(env.SITES), env, env.DB, Date.now());
    console.log(JSON.stringify({ read: r.read, skipped: r.skipped }));
  },
} satisfies ExportedHandler<Env>;
