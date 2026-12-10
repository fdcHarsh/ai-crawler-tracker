// The dashboard: which bots and AI crawlers visit each site, what they read
// and what Cloudflare refused them. The numbers come from collect.ts.

import { html, Html } from "./html";
import { AI_KINDS, KIND_LABELS, type BotKind } from "./classify";
import { botCoverage, botDailyRows, botDays, botPages, botTotals, OTHER_PAGES_PATH, type BotSite, type BotTotal } from "./collect";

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

function change(now: number, before: number | undefined): Html | string {
  if (!before) return now ? html`<span class="help">New</span>` : "";
  const pct = Math.round(((now - before) / before) * 100);
  if (pct === 0) return html`<span class="help">Same</span>`;
  return html`<span class="help">${pct > 0 ? "+" : ""}${pct}%</span>`;
}

function tabs(v: CrawlerView): Html {
  const on = (yes: boolean) => (yes ? new Html(' aria-current="true"') : "");
  return html`<div class="toolbar">${v.sites.length > 1
    ? html`<div class="summary" style="margin:0" aria-label="Website">${v.sites.map((s) => html`<a class="chip" href="${CRAWLERS_PATH}${query(v, { site: s })}"${on(s === v.site)}>${s}</a>`)}</div>`
    : ""}<div class="summary" style="margin:0" aria-label="Which bots">${(Object.keys(CRAWLER_GROUPS) as CrawlerGroup[]).map((g) => html`<a class="chip" href="${CRAWLERS_PATH}${query(v, { group: g })}"${on(g === v.group)}>${CRAWLER_GROUPS[g].label}</a>`)}</div><div class="summary" style="margin:0" aria-label="Period">${CRAWLER_WINDOWS.map((d) => html`<a class="chip" href="${CRAWLERS_PATH}${query(v, { days: d })}"${on(d === v.days)}>${d === 365 ? "Last Year" : `Last ${d} Days`}</a>`)}</div><span class="grow"></span><a class="button secondary" href="${CRAWLERS_PATH}export.csv${query(v)}" download>Download CSV</a></div>`;
}

function botTable(rows: BotTotal[], before: Map<string, BotTotal>): Html {
  if (!rows.length) return html`<p class="card">No visits from these bots in this period.</p>`;
  return html`<div class="table-wrap"><table>
<thead><tr><th scope="col">Crawler</th><th scope="col">Kind</th><th scope="col">Visits</th><th scope="col">Pages Read</th><th scope="col">Blocked</th><th scope="col">Redirected</th><th scope="col">Not Found</th><th scope="col">Fakes</th></tr></thead>
<tbody>
${rows.map(
    (r) =>
      html`<tr><td data-label="Crawler"><strong>${r.bot}</strong>${r.operator ? html`<span class="sub">${r.operator}</span>` : ""}</td><td data-label="Kind">${KIND_LABELS[r.kind] ?? r.kind}</td><td data-label="Visits">${num(r.real)} ${change(r.real, before.get(r.bot)?.real)}</td><td data-label="Pages Read">${num(r.read)}</td><td data-label="Blocked">${r.blocked ? html`<span class="pill pill-off">${num(r.blocked)}</span>` : "0"}</td><td data-label="Redirected">${num(r.redirected)}</td><td data-label="Not Found">${num(r.not_found)}</td><td data-label="Fakes">${r.fake ? num(r.fake) : html`<span class="nil">0</span>`}${r.checked ? "" : html`<span class="sub" title="This crawler's operator publishes no address list, so only scanner requests are counted as fakes">not address checked</span>`}</td></tr>`,
  )}
</tbody></table></div>`;
}

function pagesTable(title: string, note: string, rows: { path: string; n: number; bots: string }[], site: BotSite): Html {
  if (!rows.length) return html``;
  return html`<div class="sechead"><h2>${title}</h2><p>${note}</p></div><div class="table-wrap"><table>
<thead><tr><th scope="col">Page</th><th scope="col">Visits</th><th scope="col">By</th></tr></thead>
<tbody>${rows.map(
    (r) =>
      html`<tr><td data-label="Page">${r.path.startsWith("/") ? html`<a href="https://${site}${r.path}" rel="noopener noreferrer" target="_blank">${r.path}</a>` : r.path === OTHER_PAGES_PATH ? html`<span class="nil">${r.path}</span>` : r.path}</td><td data-label="Visits">${num(r.n)}</td><td data-label="By">${r.bots.split(",").slice(0, 5).join(", ")}${r.bots.split(",").length > 5 ? " and others" : ""}</td></tr>`,
  )}</tbody></table></div>`;
}

export async function crawlersBody(db: D1Database, v: CrawlerView, configured: boolean, now = Date.now()): Promise<Html> {
  const w = windowOf(v.days, now);
  const kinds = CRAWLER_GROUPS[v.group].kinds;
  const [rows, prev, days, read, blocked, cover] = await Promise.all([
    botTotals(db, v.site, w.from, w.to, kinds),
    botTotals(db, v.site, w.prevFrom, w.prevTo, kinds),
    botDays(db, v.site, w.from, w.to, kinds),
    botPages(db, v.site, w.from, w.to, kinds, false),
    botPages(db, v.site, w.from, w.to, kinds, true, 15),
    botCoverage(db, v.site, w.from, w.to),
  ]);
  const sum = (k: "real" | "read" | "blocked" | "fake", list: BotTotal[]) => list.reduce((a, r) => a + (r[k] ?? 0), 0);
  const stat = (n: number, label: string, small: Html | string) => html`<div class="stat"><b>${num(n)}</b><span>${label}</span><small>${small}</small></div>`;
  const byDay = new Map(days.map((d) => [d.day, d]));
  const chartDays = v.days <= 90 ? Array.from({ length: v.days }, (_, i) => new Date(Date.parse(`${w.from}T00:00:00Z`) + i * DAY_MS).toISOString().slice(0, 10)) : [];
  const max = Math.max(1, ...chartDays.map((d) => byDay.get(d)?.real ?? 0));
  const every = Math.ceil(chartDays.length / 10);
  const status = !configured
    ? html`<p class="notice" role="status">Not collecting for ${v.site} yet: the Worker secret with this site's Cloudflare analytics token is not set. See the README's setup steps.</p>`
    : !cover.days
      ? html`<p class="notice" role="status">Collecting has started. The last 30 days are read from Cloudflare over the next few hours.</p>`
      : "";
  const short = cover.short.length
    ? html`<p class="notice" role="status">On ${cover.short.length === 1 ? "one day" : `${num(cover.short.length)} days`} in this period (${cover.short.map(shortDay).join(", ")}) bots sent more different requests in an hour than Cloudflare reports at once, so those days are counted low.</p>`
    : "";
  const coverage = cover.first ? html`<p class="help">Collected for ${num(cover.days)} days, ${shortDay(cover.first)} to ${shortDay(cover.last ?? cover.first)}. Times are UTC days.</p>` : "";
  return html`<h1>Bots and AI Crawlers</h1>
<p class="lede">Which bots visited ${v.site}, how many pages they read and what Cloudflare refused them. AI search and assistant crawlers (ChatGPT, Claude, Perplexity and others) are how AI tools find and quote the site. The numbers are read from Cloudflare each day, including requests Cloudflare blocks before they reach the site, and are Cloudflare's estimates from samples, so small numbers are rough.</p>
${status}
${short}
${tabs(v)}
<div class="stats">
${stat(sum("real", rows), "Visits", change(sum("real", rows), sum("real", prev)))}
${stat(sum("read", rows), "Pages Read", "answered with the page")}
${stat(sum("blocked", rows), "Blocked by Cloudflare", "refused before the site")}
${stat(sum("fake", rows), "Fakes", "others using these names")}
</div>
${chartDays.length
    ? html`<section class="card"><div class="sechead" style="margin:0 0 12px"><h2>Visits per Day</h2><p>${CRAWLER_GROUPS[v.group].label}, not counting fakes</p></div>
<div class="wkchart" style="grid-template-columns:repeat(${chartDays.length},1fr);gap:${chartDays.length > 31 ? 1 : 4}px" role="img" aria-label="${chartDays.map((d) => `${shortDay(d)}: ${byDay.get(d)?.real ?? 0}`).join("; ")}">${chartDays.map((d, i) => {
        const n = byDay.get(d)?.real ?? 0;
        return html`<div class="wkcol"><span class="bar${n ? "" : " zero"}" style="height:${Math.round((n / max) * 80)}%" title="${shortDay(d)}: ${num(n)}"></span><span class="wk">${i % every === 0 ? shortDay(d) : ""}</span></div>`;
      })}</div></section>`
    : ""}
<div class="sechead"><h2>By Crawler</h2><p>Change is against the ${v.days} days before</p></div>
${botTable(rows, new Map(prev.map((r) => [r.bot, r])))}
${pagesTable("Pages They Read Most", "Answered with the page", read.map((r) => ({ path: r.path, n: r.read, bots: r.bots })), v.site)}
${pagesTable("Pages Blocked", "Refused by Cloudflare", blocked.map((r) => ({ path: r.path, n: r.blocked, bots: r.bots })), v.site)}
<details class="card"><summary>How These Are Counted</summary>
<p><strong>Visits</strong> are requests from the crawler itself. Where its company publishes the addresses it crawls from (OpenAI, Anthropic, Perplexity, Google, Microsoft, Apple), only requests from those addresses count. <strong>Fakes</strong> are requests that give a crawler's name from elsewhere, and requests for secret files such as /.env, which only scanners ask for.</p>
<p><strong>AI search</strong> crawlers index pages for AI answers (OAI-SearchBot for ChatGPT search, Claude-SearchBot, PerplexityBot). <strong>AI assistant, for a person</strong> means someone asked ChatGPT, Claude or Perplexity something and it opened the page there and then (ChatGPT-User, Claude-User, Perplexity-User). <strong>AI training</strong> crawlers collect text to train models (GPTBot, ClaudeBot, CCBot); the site's robots.txt asks them not to.</p>
<p><strong>Blocked</strong> means the answer was 403, usually Cloudflare refusing the crawler before it reached the site. <strong>Redirected</strong> means a 3xx answer, such as an old address sent on to its new one.</p>
${coverage}
</details>`;
}

export async function crawlersCsv(db: D1Database, v: CrawlerView, now = Date.now()): Promise<unknown[][]> {
  const w = windowOf(v.days, now);
  const rows = await botDailyRows(db, v.site, w.from, w.to, CRAWLER_GROUPS[v.group].kinds);
  return [
    ["Day (UTC)", "Crawler", "Operator", "Kind", "Visits", "Pages read", "Blocked", "Redirected", "Not found", "Fakes", "Address checked"],
    ...rows.map((r) => [r.day, r.bot, r.operator, KIND_LABELS[r.kind] ?? r.kind, r.real, r.read, r.blocked, r.redirected, r.not_found, r.fake, r.checked ? "yes" : "no"]),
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
.bar{display:block;width:100%;background:var(--bar);border-radius:3px 3px 0 0;min-height:2px}.bar.zero{background:var(--line)}.wk{font-size:10.5px;color:var(--muted);white-space:nowrap;height:16px;margin-top:4px}
@media (max-width:700px){thead{display:none}table,tbody,tr,td{display:block}tr{border-bottom:1px solid var(--line);padding:6px 0}td{border:0;padding:4px 12px}td::before{content:attr(data-label);display:block;font-size:11.5px;color:var(--muted)}}
`;
