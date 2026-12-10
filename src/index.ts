// The Worker: an hourly cron reads yesterday's (and any missing) crawler
// visits from Cloudflare into D1, and a small dashboard, behind a password
// or Cloudflare Access, shows them.
//
//   GET /             the dashboard (?site=&days=&group=)
//   GET /export.csv   the same period, one line per day and crawler

import { verifyAccess } from "./access";
import { collectBotVisits } from "./collect";
import { ConfigError, parseLimits, parseSites, type Limits, type Site } from "./config";
import { configuredSites, crawlerView, crawlersBody, crawlersCsv, page } from "./dashboard";
import { html } from "./html";

export interface Env {
  DB: D1Database;
  SITES: unknown;
  // Sign-in, one of:
  //   ACCESS_TEAM_DOMAIN + ACCESS_AUD: Cloudflare Access guards the Worker,
  //     and every request's Access token is checked here too.
  //   DASHBOARD_PASSWORD: HTTP Basic sign-in with this password.
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  DASHBOARD_PASSWORD?: string;
  // Optional Workers rate limiting binding: limits sign-in tries (password
  // or Access token) per address.
  AUTH_LIMITER?: RateLimit;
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

// With AUTH_LIMITER bound, sign-ins (a password or an Access token) are
// limited per address: the answer to send when there were too many.
async function tooMany(request: Request, env: Env): Promise<Response | null> {
  if (!env.AUTH_LIMITER) return null;
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  const { success } = await env.AUTH_LIMITER.limit({ key: `auth:${ip}` });
  return success ? null : message(429, "Too Many Tries", "Wait a minute and try again.", { "retry-after": "60" });
}

// null: let the request in; otherwise the answer to send.
export async function guard(request: Request, env: Env, fetchImpl: typeof fetch = fetch): Promise<Response | null> {
  const team = typeof env.ACCESS_TEAM_DOMAIN === "string" ? env.ACCESS_TEAM_DOMAIN.trim() : "";
  const aud = typeof env.ACCESS_AUD === "string" ? env.ACCESS_AUD.trim() : "";
  if (team || aud) {
    if (!team || !aud) return message(500, "Check the Settings", "Cloudflare Access sign-in needs both ACCESS_TEAM_DOMAIN and ACCESS_AUD.");
    const token = request.headers.get("cf-access-jwt-assertion");
    if (token) {
      const slow = await tooMany(request, env);
      if (slow) return slow;
    }
    try {
      if ((await verifyAccess(token, team, aud, fetchImpl)) !== null) return null;
    } catch (e) {
      console.error("Access check failed", String(e).slice(0, 200));
      return message(503, "Sign-in Unavailable", "The Cloudflare Access keys could not be read. Try again in a minute.");
    }
    return message(403, "Not Signed In", "Open this dashboard through its Cloudflare Access address and sign in there.");
  }
  const password = typeof env.DASHBOARD_PASSWORD === "string" ? env.DASHBOARD_PASSWORD : "";
  if (!password) {
    const old = env.DASHBOARD_PUBLIC === "true" ? " DASHBOARD_PUBLIC is no longer supported: it turned sign-in off without checking that Cloudflare Access let the request through." : "";
    return message(503, "Dashboard Locked", `Set the DASHBOARD_PASSWORD secret, or set ACCESS_TEAM_DOMAIN and ACCESS_AUD to check Cloudflare Access sign-ins. See the README.${old}`);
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
  if (given) {
    const slow = await tooMany(request, env);
    if (slow) return slow;
    if (await sameSecret(given, password)) return null;
  }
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
  let limits: Limits;
  try {
    sites = parseSites(env.SITES);
    limits = parseLimits(env);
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
  const body = await crawlersBody(env.DB, v, configuredSites(sites, env).has(v.site), now, limits.pagesKeepDays);
  return respond(page(`Bots and AI Crawlers: ${v.site}`, body), 200);
}

export default {
  fetch: (request: Request, env: Env) => handle(request, env),
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    const r = await collectBotVisits(parseSites(env.SITES), env, env.DB, Date.now(), fetch, parseLimits(env));
    console.log(JSON.stringify({ read: r.read, skipped: r.skipped, waiting: r.waiting }));
  },
} satisfies ExportedHandler<Env>;
