// Crawler visits to your sites, kept day by day.
//
// Cloudflare sees every request, including the ones it blocks before they
// reach your origin, but keeps its analytics only 31 days on the Free plan.
// The hourly cron (index.ts) reads each finished day from Cloudflare's
// GraphQL analytics, names the crawler behind each request (classify.ts)
// and stores per day:
//   bot_daily  each crawler's visits, pages read, blocked and fakes (kept)
//   bot_pages  the pages each crawler read or was refused (kept 13 months)
//   bot_runs   which days are done, so a missed hour or a new site is caught
//              up, oldest day first, while Cloudflare still has it
// Each site needs an API token that can read its zone's analytics, kept as
// a Worker secret (see config.ts). A site without one is skipped.
//
// Counts are Cloudflare's estimates from sampled requests, so a crawler with
// a handful of visits is rough.

import { AI_KINDS, ALL_SOURCES, CHECKED_FILTERS, UA_FILTERS, classify, fromOperator, isAsset, isProbe, loadNets, type Bot, type BotKind } from "./classify";

import type { Site } from "./config";

export type BotSite = string;
export type BotsEnv = Record<string, unknown>;

const DAY_MS = 86_400_000;
// Cloudflare answers for the last 31 days; the oldest whole day it still has.
export const BACK_DAYS = 30;
// A day is read an hour after it ends, once Cloudflare has all of it.
const SETTLE_MS = 3_600_000;
export const PAGES_KEEP_DAYS = 400;
// Days read per site per run (two Cloudflare calls each, more on a busy day).
const DAYS_PER_RUN = 4;
// Cloudflare calls per site per run at most, so one busy site's backfill
// cannot use up another site's share; days left over are read next hour.
const CALLS_PER_SITE = 30;
// A day with more kinds of request than one answer holds is read again in
// halves, down to this window.
const MIN_WINDOW_MS = 3_600_000;
// Pages kept per crawler per day; the rest are summed into one line.
const PAGES_PER_BOT = 150;
export const ASSETS_PATH = "(images, scripts and styles)";
export const OTHER_PAGES_PATH = "(other pages)";

const TABLES = [
  "CREATE TABLE IF NOT EXISTS bot_daily (site TEXT NOT NULL, day TEXT NOT NULL, bot TEXT NOT NULL, operator TEXT NOT NULL, kind TEXT NOT NULL, checked INTEGER NOT NULL, requests INTEGER NOT NULL, real INTEGER NOT NULL, read INTEGER NOT NULL, blocked INTEGER NOT NULL, redirected INTEGER NOT NULL, not_found INTEGER NOT NULL, fake INTEGER NOT NULL, PRIMARY KEY (site, day, bot)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS bot_pages (site TEXT NOT NULL, day TEXT NOT NULL, bot TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, read INTEGER NOT NULL, blocked INTEGER NOT NULL, other INTEGER NOT NULL, PRIMARY KEY (site, day, bot, path)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS bot_runs (site TEXT NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL, groups INTEGER NOT NULL, truncated INTEGER NOT NULL, PRIMARY KEY (site, day)) WITHOUT ROWID",
];

export async function withBotTables<T>(db: D1Database, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!/no such table/i.test(String(e))) throw e;
    await db.batch(TABLES.map((sql) => db.prepare(sql)));
    return fn();
  }
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

// The finished days Cloudflare still holds, oldest first.
export function daysToRead(now: number): string[] {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const out: string[] = [];
  for (let i = BACK_DAYS; i >= 1; i--) {
    const start = today - i * DAY_MS;
    if (start + DAY_MS + SETTLE_MS <= now) out.push(dayOf(start));
  }
  return out;
}

// ------------------------------------------------------------- Cloudflare

type Group = { count: number; dimensions: { userAgent: string; edgeResponseStatus: number; clientRequestHTTPHost: string; clientRequestPath: string; clientIP?: string } };
const ROW_LIMIT = 10_000;

const QUERY = (withIp: boolean) => `query($zone: String!, $filter: ZoneHttpRequestsAdaptiveGroupsFilter_InputObject) {
  viewer { zones(filter: {zoneTag: $zone}) {
    httpRequestsAdaptiveGroups(limit: ${ROW_LIMIT}, filter: $filter, orderBy: [count_DESC]) {
      count dimensions { userAgent edgeResponseStatus clientRequestHTTPHost clientRequestPath${withIp ? " clientIP" : ""} } } } } }`;

async function groups(token: string, zone: string, filter: Record<string, unknown>, withIp: boolean, fetchImpl: typeof fetch): Promise<Group[]> {
  const res = await fetchImpl("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ query: QUERY(withIp), variables: { zone, filter } }),
  });
  const body = (await res.json().catch(() => null)) as { data?: { viewer?: { zones?: { httpRequestsAdaptiveGroups?: Group[] }[] } }; errors?: { message?: string }[] | null } | null;
  if (!res.ok || !body || body.errors?.length) {
    throw new Error(`Cloudflare analytics ${res.status}: ${(body?.errors ?? []).map((e) => e.message).join("; ").slice(0, 300) || "no answer"}`);
  }
  // An answer without the zone or its list is not a day with no visits: fail,
  // so the day is not marked done and is read again next hour.
  const list = body.data?.viewer?.zones?.[0]?.httpRequestsAdaptiveGroups;
  if (!Array.isArray(list)) throw new Error("Cloudflare analytics: no answer for this site's zone (check the key can read it)");
  return list;
}

// ------------------------------------------------------------- one day

type Tally = { bot: Bot; checked: boolean; requests: number; real: number; read: number; blocked: number; redirected: number; notFound: number; fake: number; pages: Map<string, { read: number; blocked: number; other: number }> };

export type DayResult = { daily: Tally[]; groups: number; truncated: boolean };

// Sums one day's groups. `checked` groups carry the client address and are
// the crawlers whose operators publish theirs; the rest come from `plain`.
export function tallyDay(site: BotSite, plain: Group[], checked: Group[], nets: Awaited<ReturnType<typeof loadNets>>): Map<string, Tally> {
  const out = new Map<string, Tally>();
  const add = (g: Group, bot: Bot, genuine: boolean | null) => {
    const d = g.dimensions;
    let t = out.get(bot.name);
    if (!t) out.set(bot.name, (t = { bot, checked: !!bot.ips?.length, requests: 0, real: 0, read: 0, blocked: 0, redirected: 0, notFound: 0, fake: 0, pages: new Map() }));
    // An address list that could not be read leaves the visit unchecked, and
    // the crawler's day is then not called address checked.
    if (genuine === null) t.checked = false;
    const n = g.count;
    t.requests += n;
    const real = genuine === true || (genuine === null && !isProbe(d.clientRequestPath));
    if (!real) {
      t.fake += n;
      return;
    }
    t.real += n;
    const s = d.edgeResponseStatus;
    const read = (s >= 200 && s < 300) || s === 304;
    if (read) t.read += n;
    else if (s === 403) t.blocked += n;
    else if (s >= 300 && s < 400) t.redirected += n;
    else if (s === 404 || s === 410) t.notFound += n;
    const host = (d.clientRequestHTTPHost || site).toLowerCase();
    const path = isAsset(d.clientRequestPath) ? ASSETS_PATH : `${host === site ? "" : host}${d.clientRequestPath}`.slice(0, 300);
    const p = t.pages.get(path) ?? { read: 0, blocked: 0, other: 0 };
    if (read) p.read += n;
    else if (s === 403) p.blocked += n;
    else p.other += n;
    t.pages.set(path, p);
  };
  for (const g of checked) {
    const bot = classify(g.dimensions.userAgent);
    if (!bot?.ips?.length) continue;
    add(g, bot, fromOperator(bot, g.dimensions.clientIP ?? "", nets));
  }
  for (const g of plain) {
    const bot = classify(g.dimensions.userAgent);
    if (!bot || bot.ips?.length || bot.kind === "own") continue;
    add(g, bot, null);
  }
  return out;
}

// `mayCut`: the day being read is the site's first this run, so if even a
// whole run's calls cannot read it in full it is kept as counted low rather
// than tried again for ever. A later day that runs out is left for next hour.
// `keep`: calls held back for the day's second query.
type Budget = { calls: number; mayCut: boolean; keep: number };
class OutOfCalls extends Error {}
const iso = (ms: number) => new Date(ms).toISOString().replace(".000", "");

// Every group in [from, to). Cloudflare answers at most ROW_LIMIT groups, so
// a full answer is asked again in two halves until each half fits or is an
// hour; `truncated` says an hour was still full and the day is undercounted.
async function allGroups(token: string, zone: string, filter: Record<string, unknown>, from: number, to: number, withIp: boolean, fetchImpl: typeof fetch, budget: Budget): Promise<{ rows: Group[]; truncated: boolean }> {
  const limit = CALLS_PER_SITE - budget.keep;
  if (budget.calls >= limit) {
    if (budget.mayCut) return { rows: [], truncated: true };
    throw new OutOfCalls();
  }
  budget.calls++;
  const rows = await groups(token, zone, { ...filter, datetime_geq: iso(from), datetime_lt: iso(to) }, withIp, fetchImpl);
  if (rows.length < ROW_LIMIT) return { rows, truncated: false };
  if (to - from <= MIN_WINDOW_MS) return { rows, truncated: true };
  // Two more calls at least; without them, the answer so far is all there is.
  if (budget.calls + 2 > limit) {
    if (budget.mayCut) return { rows, truncated: true };
    throw new OutOfCalls();
  }
  const mid = from + Math.ceil((to - from) / 2 / MIN_WINDOW_MS) * MIN_WINDOW_MS;
  const a = await allGroups(token, zone, filter, from, mid, withIp, fetchImpl, budget);
  const b = await allGroups(token, zone, filter, mid, to, withIp, fetchImpl, budget);
  return { rows: [...a.rows, ...b.rows], truncated: a.truncated || b.truncated };
}

async function readDay(token: string, zone: string, site: BotSite, day: string, nets: Awaited<ReturnType<typeof loadNets>>, fetchImpl: typeof fetch, budget: Budget): Promise<DayResult> {
  const from = Date.parse(`${day}T00:00:00Z`);
  const base = { requestSource: "eyeball" };
  budget.keep = 1;
  const plain = await allGroups(token, zone, { ...base, OR: [...UA_FILTERS.map((p) => ({ userAgent_like: p })), { verifiedBotCategory_neq: "" }] }, from, from + DAY_MS, false, fetchImpl, budget);
  budget.keep = 0;
  const checked = await allGroups(token, zone, { ...base, OR: CHECKED_FILTERS.map((p) => ({ userAgent_like: p })) }, from, from + DAY_MS, true, fetchImpl, budget);
  const tally = tallyDay(site, plain.rows, checked.rows, nets);
  return { daily: [...tally.values()], groups: plain.rows.length + checked.rows.length, truncated: plain.truncated || checked.truncated };
}

function statements(db: D1Database, site: BotSite, day: string, r: DayResult, at: number): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [
    db.prepare("DELETE FROM bot_daily WHERE site = ?1 AND day = ?2").bind(site, day),
    db.prepare("DELETE FROM bot_pages WHERE site = ?1 AND day = ?2").bind(site, day),
  ];
  for (const t of r.daily) {
    out.push(
      db
        .prepare("INSERT INTO bot_daily (site, day, bot, operator, kind, checked, requests, real, read, blocked, redirected, not_found, fake) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)")
        .bind(site, day, t.bot.name, t.bot.operator, t.bot.kind, t.checked ? 1 : 0, t.requests, t.real, t.read, t.blocked, t.redirected, t.notFound, t.fake),
    );
    const pages = [...t.pages.entries()].sort((a, b) => b[1].read + b[1].blocked + b[1].other - (a[1].read + a[1].blocked + a[1].other));
    const kept = pages.slice(0, PAGES_PER_BOT);
    const rest = pages.slice(PAGES_PER_BOT).reduce((acc, [, p]) => ({ read: acc.read + p.read, blocked: acc.blocked + p.blocked, other: acc.other + p.other }), { read: 0, blocked: 0, other: 0 });
    if (rest.read + rest.blocked + rest.other) kept.push([OTHER_PAGES_PATH, rest]);
    for (const [path, p] of kept) {
      out.push(
        db
          .prepare("INSERT OR REPLACE INTO bot_pages (site, day, bot, kind, path, read, blocked, other) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)")
          .bind(site, day, t.bot.name, t.bot.kind, path, p.read, p.blocked, p.other),
      );
    }
  }
  out.push(db.prepare("INSERT OR REPLACE INTO bot_runs (site, day, at, groups, truncated) VALUES (?1, ?2, ?3, ?4, ?5)").bind(site, day, at, r.groups, r.truncated ? 1 : 0));
  return out;
}

export type CollectResult = { read: string[]; skipped: string[] };

// Run by the hourly cron. Reads up to DAYS_PER_RUN missing days per site.
export async function collectBotVisits(sites: readonly Site[], env: BotsEnv, db: D1Database, now: number, fetchImpl: typeof fetch = fetch): Promise<CollectResult> {
  const result: CollectResult = { read: [], skipped: [] };
  const wanted = daysToRead(now);
  let nets: Awaited<ReturnType<typeof loadNets>> | null = null;
  const failed: string[] = [];
  for (const s of sites) {
    const token = env[s.token];
    if (typeof token !== "string" || !token) {
      result.skipped.push(`${s.site} (no ${s.token})`);
      continue;
    }
    // One site's key failing does not stop the other site's days.
    try {
      await collectSite(s, token, db, wanted, now, fetchImpl, { calls: 0, mayCut: true, keep: 0 }, async () => (nets ??= await loadNets(ALL_SOURCES, fetchImpl)), result);
    } catch (e) {
      failed.push(`${s.site}: ${String(e).slice(0, 200)}`);
    }
  }
  const cutoff = dayOf(now - PAGES_KEEP_DAYS * DAY_MS);
  await withBotTables(db, () => db.prepare("DELETE FROM bot_pages WHERE day < ?1").bind(cutoff).run());
  // The cron run is marked failed, so the Worker logs show it.
  if (failed.length) throw new Error(failed.join("; "));
  return result;
}

async function collectSite(s: Site, token: string, db: D1Database, wanted: string[], now: number, fetchImpl: typeof fetch, budget: Budget, getNets: () => Promise<Awaited<ReturnType<typeof loadNets>>>, result: CollectResult): Promise<void> {
  const done = await withBotTables(db, async () => {
    const rows = await db.prepare("SELECT day FROM bot_runs WHERE site = ?1 AND day >= ?2").bind(s.site, wanted[0] ?? "9999").all<{ day: string }>();
    return new Set((rows.results ?? []).map((r) => r.day));
  });
  const missing = wanted.filter((d) => !done.has(d)).slice(0, DAYS_PER_RUN);
  if (!missing.length) return;
  const nets = await getNets();
  for (const [i, day] of missing.entries()) {
    budget.mayCut = i === 0;
    let r: DayResult;
    try {
      r = await readDay(token, s.zone, s.site, day, nets, fetchImpl, budget);
    } catch (e) {
      if (e instanceof OutOfCalls) break;
      throw e;
    }
    const all = statements(db, s.site, day, r, now);
    // The day's lines go in batches; bot_runs is last, so a day cut short
    // is read again next hour.
    for (let i = 0; i < all.length; i += 80) await db.batch(all.slice(i, i + 80));
    result.read.push(`${s.site} ${day}`);
  }
}

// ------------------------------------------------------------- reading

export type BotTotal = { bot: string; operator: string; kind: BotKind; checked: number; requests: number; real: number; read: number; blocked: number; redirected: number; not_found: number; fake: number };
export type BotDay = { day: string; real: number; read: number; blocked: number; fake: number };
export type BotPage = { path: string; read: number; blocked: number; other: number; bots: string };

const kindsIn = (kinds: readonly BotKind[]) => kinds.map((k) => `'${k.replace(/[^a-z-]/g, "")}'`).join(",");

export async function botTotals(db: D1Database, site: BotSite, from: string, to: string, kinds: readonly BotKind[]): Promise<BotTotal[]> {
  return withBotTables(db, async () => {
    const r = await db
      .prepare(
        `SELECT bot, MAX(operator) AS operator, MAX(kind) AS kind, MIN(checked) AS checked, SUM(requests) AS requests, SUM(real) AS real, SUM(read) AS read, SUM(blocked) AS blocked, SUM(redirected) AS redirected, SUM(not_found) AS not_found, SUM(fake) AS fake FROM bot_daily WHERE site = ?1 AND day >= ?2 AND day <= ?3 AND kind IN (${kindsIn(kinds)}) GROUP BY bot ORDER BY real DESC, requests DESC`,
      )
      .bind(site, from, to)
      .all<BotTotal>();
    return r.results ?? [];
  });
}

export async function botDays(db: D1Database, site: BotSite, from: string, to: string, kinds: readonly BotKind[]): Promise<BotDay[]> {
  return withBotTables(db, async () => {
    const r = await db
      .prepare(`SELECT day, SUM(real) AS real, SUM(read) AS read, SUM(blocked) AS blocked, SUM(fake) AS fake FROM bot_daily WHERE site = ?1 AND day >= ?2 AND day <= ?3 AND kind IN (${kindsIn(kinds)}) GROUP BY day ORDER BY day`)
      .bind(site, from, to)
      .all<BotDay>();
    return r.results ?? [];
  });
}

export async function botPages(db: D1Database, site: BotSite, from: string, to: string, kinds: readonly BotKind[], blocked: boolean, limit = 25): Promise<BotPage[]> {
  return withBotTables(db, async () => {
    const r = await db
      .prepare(
        `SELECT path, SUM(read) AS read, SUM(blocked) AS blocked, SUM(other) AS other, GROUP_CONCAT(DISTINCT CASE WHEN ${blocked ? "blocked" : "read"} > 0 THEN bot END) AS bots FROM bot_pages WHERE site = ?1 AND day >= ?2 AND day <= ?3 AND kind IN (${kindsIn(kinds)}) AND path <> ?4 GROUP BY path HAVING SUM(${blocked ? "blocked" : "read"}) > 0 ORDER BY SUM(${blocked ? "blocked" : "read"}) DESC LIMIT ?5`,
      )
      .bind(site, from, to, ASSETS_PATH, limit)
      .all<BotPage>();
    return r.results ?? [];
  });
}

export type BotCoverage = { days: number; first: string | null; last: string | null; lastAt: number | null; short: string[] };

// Days collected, and the ones in [from, to] Cloudflare could not give in full.
export async function botCoverage(db: D1Database, site: BotSite, from = "", to = "9999"): Promise<BotCoverage> {
  return withBotTables(db, async () => {
    const r = await db.prepare("SELECT COUNT(*) AS days, MIN(day) AS first, MAX(day) AS last, MAX(at) AS lastAt FROM bot_runs WHERE site = ?1").bind(site).first<Omit<BotCoverage, "short">>();
    const s = await db.prepare("SELECT day FROM bot_runs WHERE site = ?1 AND truncated = 1 AND day >= ?2 AND day <= ?3 ORDER BY day").bind(site, from, to).all<{ day: string }>();
    return { ...(r ?? { days: 0, first: null, last: null, lastAt: null }), short: (s.results ?? []).map((x) => x.day) };
  });
}

// Every day's line per crawler of these kinds, for the CSV download.
export async function botDailyRows(db: D1Database, site: BotSite, from: string, to: string, kinds: readonly BotKind[]): Promise<(BotTotal & { day: string })[]> {
  return withBotTables(db, async () => {
    const r = await db.prepare(`SELECT * FROM bot_daily WHERE site = ?1 AND day >= ?2 AND day <= ?3 AND kind IN (${kindsIn(kinds)}) ORDER BY day, real DESC`).bind(site, from, to).all<BotTotal & { day: string }>();
    return r.results ?? [];
  });
}

export { AI_KINDS };
