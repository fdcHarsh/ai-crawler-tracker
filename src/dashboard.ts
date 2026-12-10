// The dashboard: which bots and AI crawlers visit each site, what they read
// and what was refused them. The numbers come from collect.ts.

import { html, Html } from "./html";
import { AI_KINDS, KIND_LABELS, type BotKind } from "./classify";
import { botCoverage, botDailyRows, botDays, botPages, botPagesRead, botTotals, OTHER_PAGES_PATH, type BotSite, type BotTotal } from "./collect";
import { DEFAULT_LIMITS } from "./config";

export const CRAWLERS_PATH = "/";
const DAY_MS = 86_400_000;

export const CRAWLER_GROUPS = {
  ai: { label: "AI Crawlers", kinds: AI_KINDS },
  search: { label: "Search Engines", kinds: ["search"] as BotKind[] },
  all: { label: "All Bots", kinds: ["ai-search", "ai-user", "ai-training", "search", "seo", "preview", "other"] as BotKind[] },
} as const;
export type CrawlerGroup = keyof typeof CRAWLER_GROUPS;
export const CRAWLER_WINDOWS = [7, 30, 90, 365] as const;

export type CrawlerView = { site: BotSite; days: number; group: CrawlerGroup; sites: readonly BotSite[] };

export function crawlerView(url: URL, sites: readonly BotSite[]): CrawlerView {
  const site = sites.find((s) => s === url.searchParams.get("site")) ?? sites[0];
  const n = Number(url.searchParams.get("days"));
  const days = (CRAWLER_WINDOWS as readonly number[]).includes(n) ? n : 30;
  const g = url.searchParams.get("group");
  const group: CrawlerGroup = g === "search" || g === "all" ? g : "ai";
  return { site, days, group, sites };
}

const query = (v: CrawlerView, change: Partial<CrawlerView> = {}) => {
  const x = { ...v, ...change };
  return `?site=${encodeURIComponent(x.site)}&days=${x.days}&group=${x.group}`;
};

// The window: the last `days` finished days, and the same length before it.
export function windowOf(days: number, now: number): { from: string; to: string; prevFrom: string; prevTo: string } {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const d = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return { from: d(today - days * DAY_MS), to: d(today - DAY_MS), prevFrom: d(today - 2 * days * DAY_MS), prevTo: d(today - (days + 1) * DAY_MS) };
}

const num = (n: number) => n.toLocaleString("en-US");
const shortDay = (day: string) => {
  const [, m, d] = day.split("-");
  return `${Number(d)} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(m) - 1]}`;
};

// Change from the period before, from the average per collected day, and
// only when both periods were read in full on most of their days. Without
// that, a period that is mostly missing, counted low or still holding old
// figures would look like growth or decline.
export type Compare = { ok: boolean; need: number; curDays: number; prevDays: number; curFull: number; prevFull: number };
export const MIN_COVERAGE = 0.8;

export function compareOf(days: number, curDays: number, prevDays: number, curFull = curDays, prevFull = prevDays): Compare {
  const need = Math.ceil(days * MIN_COVERAGE);
  return { ok: curFull >= need && prevFull >= need, need, curDays, prevDays, curFull, prevFull };
}

function change(now: number, before: number | undefined, c: Compare): Html | string {
  if (!c.ok) return "";
  if (!before) return now ? html`<span class="help">New</span>` : "";
  const rate = now / c.curDays;
  const prev = before / c.prevDays;
  const pct = Math.round(((rate - prev) / prev) * 100);
  if (pct === 0) return html`<span class="help">Same</span>`;
  return html`<span class="help" title="Average per collected day, against the period before">${pct > 0 ? "+" : ""}${pct}%</span>`;
}

function tabs(v: CrawlerView): Html {
  const on = (yes: boolean) => (yes ? new Html(' aria-current="true"') : "");
  return html`<div class="toolbar">${v.sites.length > 1
    ? html`<div class="summary" style="margin:0" aria-label="Website">${v.sites.map((s) => html`<a class="chip" href="${CRAWLERS_PATH}${query(v, { site: s })}"${on(s === v.site)}>${s}</a>`)}</div>`
    : ""}<div class="summary" style="margin:0" aria-label="Which bots">${(Object.keys(CRAWLER_GROUPS) as CrawlerGroup[]).map((g) => html`<a class="chip" href="${CRAWLERS_PATH}${query(v, { group: g })}"${on(g === v.group)}>${CRAWLER_GROUPS[g].label}</a>`)}</div><div class="summary" style="margin:0" aria-label="Period">${CRAWLER_WINDOWS.map((d) => html`<a class="chip" href="${CRAWLERS_PATH}${query(v, { days: d })}"${on(d === v.days)}>${d === 365 ? "Last Year" : `Last ${d} Days`}</a>`)}</div><span class="grow"></span><a class="button secondary" href="${CRAWLERS_PATH}export.csv${query(v)}" download>Download CSV</a></div>`;
}

const NA = html`<span class="nil" title="Its operator publishes no address list, so its visits cannot be verified">n/a</span>`;
const zero = (n: number) => (n ? num(n) : html`<span class="nil">0</span>`);

function botTable(rows: BotTotal[], before: Map<string, BotTotal>, c: Compare): Html {
  if (!rows.length) return html`<p class="card">No visits from these bots in this period.</p>`;
  return html`<div class="table-wrap"><table>
<thead><tr><th scope="col">Crawler</th><th scope="col">Kind</th><th scope="col">Visits</th><th scope="col" title="From the addresses its operator publishes">Verified</th><th scope="col" title="Name taken on trust: no address list to check against">Unverified</th><th scope="col" title="2xx and 304 answers, for pages, images, scripts and styles alike">Successful Requests</th><th scope="col" title="Blocked or challenged by Cloudflare security rules">Stopped by Cloudflare</th><th scope="col" title="401 or 403 from the site, not from a Cloudflare rule">Refused by Site</th><th scope="col">Redirected</th><th scope="col">Not Found</th><th scope="col" title="A crawler's name from outside its operator's addresses, or scanner requests">Suspicious</th></tr></thead>
<tbody>
${rows.map((r) => {
    const unverified = r.real - r.verified;
    return html`<tr><td data-label="Crawler"><strong>${r.bot}</strong>${r.operator ? html`<span class="sub">${r.operator}</span>` : ""}</td><td data-label="Kind">${KIND_LABELS[r.kind] ?? r.kind}</td><td data-label="Visits">${num(r.real)} ${change(r.real, before.get(r.bot)?.real, c)}</td><td data-label="Verified">${r.verified || r.checked ? zero(r.verified) : NA}</td><td data-label="Unverified">${zero(unverified)}</td><td data-label="Successful Requests">${num(r.read)}</td><td data-label="Stopped by Cloudflare">${r.blocked ? html`<span class="pill pill-off">${num(r.blocked)}</span>` : zero(0)}</td><td data-label="Refused by Site">${zero(r.denied)}</td><td data-label="Redirected">${zero(r.redirected)}</td><td data-label="Not Found">${zero(r.not_found)}</td><td data-label="Suspicious">${zero(r.fake)}</td></tr>`;
  })}
</tbody></table></div>`;
}

function pagesTable(title: string, note: string, rows: { path: string; n: number; bots: string }[], site: BotSite): Html {
  if (!rows.length) return html``;
  return html`<div class="sechead"><h2>${title}</h2><p>${note}</p></div><div class="table-wrap"><table>
<thead><tr><th scope="col">Page</th><th scope="col">Visits</th><th scope="col">By</th></tr></thead>
<tbody>${rows.map((r) => {
    const bots = (r.bots ?? "").split(",").filter(Boolean);
    return html`<tr><td data-label="Page">${r.path.startsWith("/") ? html`<a href="https://${site}${r.path}" rel="noopener noreferrer" target="_blank">${r.path}</a>` : r.path === OTHER_PAGES_PATH ? html`<span class="nil">${r.path}</span>` : r.path}</td><td data-label="Visits">${num(r.n)}</td><td data-label="By">${bots.slice(0, 5).join(", ")}${bots.length > 5 ? " and others" : ""}</td></tr>`;
  })}</tbody></table></div>`;
}

// `pagesKeepDays`: how long page lines are kept (PAGES_KEEP_DAYS); the pages
// read are shown only for periods within it.
export async function crawlersBody(db: D1Database, v: CrawlerView, configured: boolean, now = Date.now(), pagesKeepDays = DEFAULT_LIMITS.pagesKeepDays): Promise<Html> {
  const w = windowOf(v.days, now);
  const kinds = CRAWLER_GROUPS[v.group].kinds;
  const [rows, prev, days, read, blocked, cover, prevCover, pagesRead] = await Promise.all([
    botTotals(db, v.site, w.from, w.to, kinds),
    botTotals(db, v.site, w.prevFrom, w.prevTo, kinds),
    botDays(db, v.site, w.from, w.to, kinds),
    botPages(db, v.site, w.from, w.to, kinds, false),
    botPages(db, v.site, w.from, w.to, kinds, true, 15),
    botCoverage(db, v.site, w.from, w.to),
    botCoverage(db, v.site, w.prevFrom, w.prevTo),
    v.days <= pagesKeepDays ? botPagesRead(db, v.site, w.from, w.to, kinds) : Promise.resolve(null),
  ]);
  const c = compareOf(v.days, cover.collected.length, prevCover.collected.length, cover.full.length, prevCover.full.length);
  const sum = (k: "real" | "verified" | "read" | "blocked" | "denied" | "fake", list: BotTotal[]) => list.reduce((a, r) => a + (r[k] ?? 0), 0);
  const stat = (n: number, label: string, small: Html | string) => html`<div class="stat"><b>${num(n)}</b><span>${label}</span><small>${small}</small></div>`;
  const byDay = new Map(days.map((d) => [d.day, d]));
  const collected = new Set(cover.collected);
  const chartDays = v.days <= 90 ? Array.from({ length: v.days }, (_, i) => new Date(Date.parse(`${w.from}T00:00:00Z`) + i * DAY_MS).toISOString().slice(0, 10)) : [];
  const max = Math.max(1, ...chartDays.map((d) => byDay.get(d)?.real ?? 0));
  const every = Math.ceil(chartDays.length / 10);
  const status = !configured
    ? html`<p class="notice" role="status">Not collecting for ${v.site} yet: the Worker secret with this site's Cloudflare analytics token is not set. See the README's setup steps.</p>`
    : !cover.days
      ? html`<p class="notice" role="status">Collecting has started. The last 30 days are read from Cloudflare over the next few hours.</p>`
      : "";
  const short = cover.short.length
    ? html`<p class="notice" role="status">On ${cover.short.length === 1 ? "one day" : `${num(cover.short.length)} days`} in this period (${cover.short.map(shortDay).join(", ")}) not every request could be read from Cloudflare (too many different requests in an hour, or the run's calls ran out), so those days are counted low. Days cut short by calls are read again while Cloudflare still has them.</p>`
    : "";
  const stale = cover.stale.length
    ? html`<p class="notice" role="status">${cover.stale.length === 1 ? "One day" : `${num(cover.stale.length)} days`} in this period still ${cover.stale.length === 1 ? "shows" : "show"} figures collected before the upgrade, with verified and refused by site at zero. They are being read again from Cloudflare.</p>`
    : "";
  const legacy = cover.legacy.length
    ? html`<p class="help">${cover.legacy.length === 1 ? "One day" : `${num(cover.legacy.length)} days`} in this period ${cover.legacy.length === 1 ? "was" : "were"} collected before the upgrade and ${cover.legacy.length === 1 ? "is" : "are"} too old to read again: verified and refused by site are zero there, and ${cover.legacy.length === 1 ? "it does" : "they do"} not count toward comparing periods.</p>`
    : "";
  const gaps = cover.days
    ? html`${cover.collected.length < v.days ? html`<p class="help">Collected on ${num(cover.collected.length)} of the ${num(v.days)} days in this period. Days not collected are shown as gaps, not as zero.</p>` : ""}${c.ok ? "" : html`<p class="help">Change is not shown: it needs ${num(c.need)} days read in full in this period (there are ${num(c.curFull)}) and in the one before (${num(c.prevFull)}).</p>`}`
    : "";
  const total = sum("real", rows);
  const verified = sum("verified", rows);
  const coverage = cover.first ? html`<p class="help">Collected for ${num(cover.days)} days, ${shortDay(cover.first)} to ${shortDay(cover.last ?? cover.first)}. Times are UTC days.</p>` : "";
  return html`<h1>Bots and AI Crawlers</h1>
<p class="lede">Which bots visited ${v.site}, how many pages they read and what was refused them. Visits are verified against the addresses each crawler's operator publishes where there is a list. The numbers are read from Cloudflare each day, including requests Cloudflare stops before they reach the site, and are Cloudflare's estimates from samples, so small numbers are rough. A crawler reading a page does not show that the page was indexed, quoted or used by an AI.</p>
${status}
${short}
${stale}
${legacy}
${tabs(v)}
${gaps}
<div class="stats">
${stat(total, "Visits", html`${num(verified)} verified, ${num(total - verified)} unverified ${change(total, sum("real", prev), c)}`)}
${stat(sum("read", rows), "Successful Requests", pagesRead === null ? "2xx and 304, including images, scripts and styles" : html`2xx and 304; ${num(pagesRead)} of them pages, the rest images, scripts and styles`)}
${stat(sum("blocked", rows), "Stopped by Cloudflare", html`blocked or challenged; ${num(sum("denied", rows))} more refused by the site`)}
${stat(sum("fake", rows), "Suspicious", "borrowed names and scanner requests")}
</div>
${chartDays.length
    ? html`<section class="card"><div class="sechead" style="margin:0 0 12px"><h2>Visits per Day</h2><p>${CRAWLER_GROUPS[v.group].label}, not counting suspicious requests</p></div>
<div class="wkchart" style="grid-template-columns:repeat(${chartDays.length},1fr);gap:${chartDays.length > 31 ? 1 : 4}px" role="img" aria-label="${chartDays.map((d) => `${shortDay(d)}: ${collected.has(d) ? byDay.get(d)?.real ?? 0 : "not collected"}`).join("; ")}">${chartDays.map((d, i) => {
        const n = byDay.get(d)?.real ?? 0;
        const bar = collected.has(d)
          ? html`<span class="bar${n ? "" : " zero"}" style="height:${Math.round((n / max) * 80)}%" title="${shortDay(d)}: ${num(n)}"></span>`
          : html`<span class="bar gap" style="height:80%" title="${shortDay(d)}: not collected"></span>`;
        return html`<div class="wkcol">${bar}<span class="wk">${i % every === 0 ? shortDay(d) : ""}</span></div>`;
      })}</div></section>`
    : ""}
<div class="sechead"><h2>By Crawler</h2><p>${c.ok ? html`Change is the average per collected day against the ${v.days} days before` : "No change shown: not enough collected days to compare"}</p></div>
${botTable(rows, new Map(prev.map((r) => [r.bot, r])), c)}
${pagesTable("Pages They Read Most", "Answered with the page", read.map((r) => ({ path: r.path, n: r.read, bots: r.bots })), v.site)}
${pagesTable("Pages Stopped by Cloudflare", "Blocked or challenged by Cloudflare security rules", blocked.map((r) => ({ path: r.path, n: r.blocked, bots: r.bots })), v.site)}
<details class="card"><summary>How These Are Counted</summary>
<p><strong>Verified</strong> visits come from the addresses the crawler's operator publishes (OpenAI, Anthropic, Perplexity, Google, Microsoft, Apple). <strong>Unverified</strong> visits use a crawler's name where there is no list to check against (or the list could not be read that day), so the name is taken on trust. <strong>Suspicious</strong> requests give a crawler's name from outside its operator's addresses, or ask for secret files such as /.env, which only scanners do. Visits are verified plus unverified.</p>
<p><strong>AI search</strong> crawlers index pages for AI answers (OAI-SearchBot for ChatGPT search, Claude-SearchBot, PerplexityBot). <strong>AI assistant, for a person</strong> means someone asked ChatGPT, Claude or Perplexity something and it opened the page there and then (ChatGPT-User, Claude-User, Perplexity-User). <strong>AI training</strong> crawlers collect text to train models (GPTBot, ClaudeBot, CCBot).</p>
<p><strong>Stopped by Cloudflare</strong> means a Cloudflare security rule blocked the request or showed a challenge, which crawlers cannot pass. <strong>Refused by site</strong> means a 401 or 403 that did not come from a Cloudflare rule: your server, application or another firewall said no. <strong>Successful requests</strong> are 2xx and 304 answers, for pages, images, scripts and styles alike; of them, <strong>pages</strong> leave out images, scripts and styles. A page that answers 200 with an error or login screen still counts as successful. <strong>Redirected</strong> means a 3xx answer.</p>
${coverage}
</details>`;
}

export async function crawlersCsv(db: D1Database, v: CrawlerView, now = Date.now()): Promise<unknown[][]> {
  const w = windowOf(v.days, now);
  const rows = await botDailyRows(db, v.site, w.from, w.to, CRAWLER_GROUPS[v.group].kinds);
  return [
    ["Day (UTC)", "Crawler", "Operator", "Kind", "Visits", "Verified", "Unverified", "Successful requests", "Stopped by Cloudflare", "Refused by site", "Redirected", "Not found", "Suspicious", "Address checked"],
    ...rows.map((r) => [r.day, r.bot, r.operator, KIND_LABELS[r.kind] ?? r.kind, r.real, r.verified, r.real - r.verified, r.read, r.blocked, r.denied, r.redirected, r.not_found, r.fake, r.checked ? "yes" : "no"]),
  ];
}

export const configuredSites = (sites: readonly { site: string; token: string }[], env: Record<string, unknown>): Set<BotSite> =>
  new Set(sites.filter((s) => typeof env[s.token] === "string" && !!env[s.token]).map((s) => s.site));

// The whole page: no scripts, no outside files, so the Content-Security-Policy
// can forbid both.
export function page(title: string, body: Html): string {
  return html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>${title}</title><style>${new Html(CSS)}</style></head>
<body><main>${body}</main></body></html>`.value;
}

const CSS = `
:root{--bg:#f6f7f9;--card:#fff;--ink:#17202b;--muted:#5d6b7a;--line:#e2e6eb;--accent:#2f5bea;--accent-soft:#e8eeff;--bad:#b42318;--bad-soft:#fdecea;--bar:#2f5bea;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#0f1318;--card:#171c23;--ink:#e6eaef;--muted:#9aa6b2;--line:#2a313a;--accent:#7f9cff;--accent-soft:#1e2740;--bad:#ff8a80;--bad-soft:#3a1d1b;--bar:#7f9cff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:1180px;margin:0 auto;padding:28px 20px 60px}h1{font-size:26px;margin:0 0 6px}h2{font-size:17px;margin:0}
a{color:var(--accent)}.lede{color:var(--muted);max-width:80ch;margin:0 0 18px}.help,.sub{color:var(--muted);font-size:12.5px}.sub{display:block}
.notice{background:var(--accent-soft);border:1px solid var(--line);border-radius:10px;padding:10px 14px}
.toolbar{display:flex;flex-wrap:wrap;gap:10px 18px;align-items:center;margin:16px 0}.summary{display:flex;flex-wrap:wrap;gap:6px}.grow{flex:1}
.chip{display:inline-block;padding:5px 12px;border:1px solid var(--line);border-radius:999px;background:var(--card);color:var(--ink);text-decoration:none;font-size:13.5px}
.chip[aria-current=true]{background:var(--accent);border-color:var(--accent);color:#fff}
.button{display:inline-block;padding:7px 14px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--ink);text-decoration:none;font-size:13.5px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin:0 0 16px}
.stat,.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px}.stat b{display:block;font-size:26px}.stat span{display:block;font-weight:600}.stat small{color:var(--muted)}
.card{margin:0 0 16px}details.card summary{cursor:pointer;font-weight:600}
.sechead{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 12px;margin:24px 0 8px}.sechead p{margin:0;color:var(--muted);font-size:13px}
.table-wrap{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:12px}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:9px 12px;border-bottom:1px solid var(--line);vertical-align:top}th{font-size:12.5px;color:var(--muted);font-weight:600}tr:last-child td{border-bottom:0}
td a{word-break:break-all}.nil{color:var(--muted)}.pill{display:inline-block;padding:1px 8px;border-radius:999px;font-size:13px}.pill-off{background:var(--bad-soft);color:var(--bad)}
.wkchart{display:grid;align-items:end;height:170px}.wkcol{display:flex;flex-direction:column;justify-content:flex-end;align-items:center;height:100%;min-width:0}
.bar{display:block;width:100%;background:var(--bar);border-radius:3px 3px 0 0;min-height:2px}.bar.zero{background:var(--line)}.bar.gap{background:repeating-linear-gradient(135deg,var(--line) 0 3px,transparent 3px 7px);opacity:.7}.wk{font-size:10.5px;color:var(--muted);white-space:nowrap;height:16px;margin-top:4px}
@media (max-width:700px){thead{display:none}table,tbody,tr,td{display:block}tr{border-bottom:1px solid var(--line);padding:6px 0}td{border:0;padding:4px 12px}td::before{content:attr(data-label);display:block;font-size:11.5px;color:var(--muted)}}
`;
