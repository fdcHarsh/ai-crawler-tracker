// Crawler visits to your sites, kept day by day.
//
// Cloudflare sees every request, including the ones it stops before they
// reach your origin, but keeps its analytics only about a month on the Free
// plan. The hourly cron (index.ts) reads each finished day from Cloudflare's
// GraphQL analytics, names the crawler behind each request (classify.ts)
// and stores per day:
//   bot_daily  each crawler's visits, successful requests, stopped and
//              suspicious
//   bot_pages  the pages each crawler read or was refused (PAGES_KEEP_DAYS)
//   bot_runs   which days are read, so a missed hour or a new site is caught
//              up, oldest day first, while Cloudflare still has it. A day is
//              complete; partial (the run's calls ran out, so it is read
//              again later); or stale (collected before an upgrade that
//              added figures, so it is read again, its old figures kept
//              until then), or legacy (collected before an upgrade, too old to
//              be read again; kept, but not counted as read in full)
// Each site needs an API token that can read its zone's analytics, kept as
// a Worker secret (see config.ts). A site without one is skipped.
//
// Every visit under a crawler's name is one of:
//   verified    from the addresses its operator publishes
//   unverified  its operator publishes no list (or the list could not be
//               read), so the name is taken on trust
//   suspicious  from outside the operator's addresses, or a scanner request
//               (secret files and the like) under a name that can't be checked
//
// Counts are Cloudflare's estimates from sampled requests, so a crawler with
// a handful of visits is rough.

import { AI_KINDS, ALL_SOURCES, CHECKED_FILTERS, UA_FILTERS, classify, fromOperator, isAsset, isProbe, loadNets, type Bot, type BotKind } from "./classify";
import { DEFAULT_LIMITS, type Limits, type Site } from "./config";

export type BotSite = string;
export type BotsEnv = Record<string, unknown>;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
// Cloudflare answers for about the last month; the oldest whole day read.
export const BACK_DAYS = 30;
// A day is read an hour after it ends, once Cloudflare has all of it.
const SETTLE_MS = 3_600_000;
// A day with more kinds of request than one answer holds is read again in
// halves, down to this window.
const MIN_WINDOW_MS = 3_600_000;
// Crawlers named only by a generic word ("Other: ...") kept per day; the rest
// are summed into one line, so made-up user agents cannot fill the database.
const OTHER_BOTS_PER_DAY = 50;
export const MORE_OTHER_BOTS = "Other: (more bots)";
export const ASSETS_PATH = "(images, scripts and styles)";
export const OTHER_PAGES_PATH = "(other pages)";
// A partial or stale day is tried again at most this often.
const RETRY_MS = 6 * HOUR_MS;
// Statements per D1 batch.
const BATCH = 200;
const CALL_TIMEOUT_MS = 25_000;

// ------------------------------------------------------------- tables

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS bot_daily (site TEXT NOT NULL, day TEXT NOT NULL, bot TEXT NOT NULL, operator TEXT NOT NULL, kind TEXT NOT NULL, checked INTEGER NOT NULL, requests INTEGER NOT NULL, real INTEGER NOT NULL, read INTEGER NOT NULL, blocked INTEGER NOT NULL, redirected INTEGER NOT NULL, not_found INTEGER NOT NULL, fake INTEGER NOT NULL, verified INTEGER NOT NULL DEFAULT 0, denied INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (site, day, bot)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS bot_pages (site TEXT NOT NULL, day TEXT NOT NULL, bot TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, read INTEGER NOT NULL, blocked INTEGER NOT NULL, other INTEGER NOT NULL, PRIMARY KEY (site, day, bot, path)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS bot_runs (site TEXT NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL, groups INTEGER NOT NULL, truncated INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'complete', PRIMARY KEY (site, day)) WITHOUT ROWID",
  "CREATE INDEX IF NOT EXISTS bot_pages_day ON bot_pages (day)",
  "CREATE TABLE IF NOT EXISTS tracker_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID",
];
// 1: 0.1.0. 2: 0.1.1, with verified and denied, and day states.
export const SCHEMA_VERSION = 2;
// Columns added after 0.1.0, for databases made by it.
const ADDED_DAILY = [
  ["verified", "ALTER TABLE bot_daily ADD COLUMN verified INTEGER NOT NULL DEFAULT 0"],
  ["denied", "ALTER TABLE bot_daily ADD COLUMN denied INTEGER NOT NULL DEFAULT 0"],
] as const;

const ready = new WeakMap<D1Database, Promise<void>>();

// Creates or brings up to date the tables, once per database per isolate.
// Callers that arrive together (the dashboard's parallel queries) share one
// run; a failed run is tried again by the next caller.
export function ensureSchema(db: D1Database): Promise<void> {
  let p = ready.get(db);
  if (!p) {
    p = upgrade(db).catch((e) => {
      ready.delete(db);
      throw e;
    });
    ready.set(db, p);
  }
  return p;
}

async function schemaVersion(db: D1Database): Promise<number> {
  const r = await db.prepare("SELECT value FROM tracker_meta WHERE key = 'schema_version'").first<{ value: string }>();
  return Number(r?.value ?? 0);
}

async function columns(db: D1Database, table: string): Promise<Set<string>> {
  const r = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  return new Set((r.results ?? []).map((c) => c.name));
}

// Brings the tables up to SCHEMA_VERSION in one batch, which D1 runs as one
// transaction: an upgrade cut short leaves the database as it was. No rows
// are deleted. Days that 0.1.0 collected and Cloudflare still holds are
// marked stale, to be read again for the new figures; until they are, their
// old figures stay, so a day that cannot be read again loses nothing.
async function upgrade(db: D1Database): Promise<void> {
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  if ((await schemaVersion(db)) >= SCHEMA_VERSION) return;
  const daily = await columns(db, "bot_daily");
  const runs = await columns(db, "bot_runs");
  const steps: D1PreparedStatement[] = [];
  for (const [c, sql] of ADDED_DAILY) if (!daily.has(c)) steps.push(db.prepare(sql));
  if (!runs.has("state")) steps.push(db.prepare("ALTER TABLE bot_runs ADD COLUMN state TEXT NOT NULL DEFAULT 'complete'"));
  const from = daysToRead(Date.now())[0];
  // 0.1.0's days: stale where Cloudflare still has them (read again), legacy
  // before that (kept as they are, but not counted as read in full).
  if (!daily.has("verified")) steps.push(db.prepare("UPDATE bot_runs SET state = CASE WHEN day >= ?1 THEN 'stale' ELSE 'legacy' END").bind(from ?? "9999"));
  steps.push(db.prepare("INSERT OR REPLACE INTO tracker_meta (key, value) VALUES ('schema_version', ?1)").bind(String(SCHEMA_VERSION)));
  try {
    await db.batch(steps);
  } catch (e) {
    // Another isolate upgraded first.
    if (/duplicate column/i.test(String(e)) && (await schemaVersion(db)) >= SCHEMA_VERSION) return;
    throw e;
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

type Group = { count: number; dimensions: { userAgent: string; edgeResponseStatus: number; clientRequestHTTPHost: string; clientRequestPath: string; securityAction?: string; clientIP?: string } };
const ROW_LIMIT = 10_000;

const QUERY = (withIp: boolean) => `query($zone: String!, $filter: ZoneHttpRequestsAdaptiveGroupsFilter_InputObject) {
  viewer { zones(filter: {zoneTag: $zone}) {
    httpRequestsAdaptiveGroups(limit: ${ROW_LIMIT}, filter: $filter, orderBy: [count_DESC]) {
      count dimensions { userAgent edgeResponseStatus clientRequestHTTPHost clientRequestPath securityAction${withIp ? " clientIP" : ""} } } } } }`;

async function groups(token: string, zone: string, filter: Record<string, unknown>, withIp: boolean, fetchImpl: typeof fetch): Promise<Group[]> {
  const res = await fetchImpl("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ query: QUERY(withIp), variables: { zone, filter } }),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => null)) as { data?: { viewer?: { zones?: { httpRequestsAdaptiveGroups?: Group[] }[] } }; errors?: { message?: string }[] | null } | null;
  if (!res.ok || !body || body.errors?.length) {
    throw new Error(`Cloudflare analytics ${res.status}: ${(body?.errors ?? []).map((e) => e.message).join("; ").slice(0, 300) || "no answer"}`);
  }
  // An answer without the zone or its list is not a day with no visits: fail,
  // so the day is not marked done and is read again next hour.
  const list = body.data?.viewer?.zones?.[0]?.httpRequestsAdaptiveGroups;
  if (!Array.isArray(list)) throw new Error("Cloudflare analytics: no answer for this site's zone (check the token can read it)");
  return list;
}

// Cloudflare's own security rules stopped the request (blocked it or showed
// a challenge a crawler cannot pass), as opposed to the site answering 403.
export const stoppedByCloudflare = (action: string | undefined): boolean => !!action && /block|challenge|deny|drop|connection_?close/i.test(action) && !/solved|bypass|allow|skip/i.test(action);

// ------------------------------------------------------------- one day

type PageTally = { read: number; blocked: number; other: number };
type Tally = { bot: Bot; checked: boolean; requests: number; verified: number; real: number; read: number; blocked: number; denied: number; redirected: number; notFound: number; fake: number; pages: Map<string, PageTally> };

// `truncated`: the day is counted low. `cut`: because the run's calls ran
// out, so it can be read in full later (otherwise an hour was still full,
// which reading again does not change).
export type DayResult = { daily: Tally[]; groups: number; truncated: boolean; cut: boolean };

const newTally = (bot: Bot): Tally => ({ bot, checked: !!bot.ips?.length, requests: 0, verified: 0, real: 0, read: 0, blocked: 0, denied: 0, redirected: 0, notFound: 0, fake: 0, pages: new Map() });

// Sums one day's groups. `checked` groups carry the client address and are
// the crawlers whose operators publish theirs; the rest come from `plain`.
export function tallyDay(site: BotSite, plain: Group[], checked: Group[], nets: Awaited<ReturnType<typeof loadNets>>): Map<string, Tally> {
  const out = new Map<string, Tally>();
  const add = (g: Group, bot: Bot, genuine: boolean | null) => {
    const d = g.dimensions;
    let t = out.get(bot.name);
    if (!t) out.set(bot.name, (t = newTally(bot)));
    // An address list that could not be read leaves the visit unverified,
    // and the crawler's day is then not called address checked.
    if (genuine === null) t.checked = false;
    const n = g.count;
    t.requests += n;
    const real = genuine === true || (genuine === null && !isProbe(d.clientRequestPath));
    if (!real) {
      t.fake += n;
      return;
    }
    t.real += n;
    if (genuine === true) t.verified += n;
    const s = d.edgeResponseStatus;
    const stopped = stoppedByCloudflare(d.securityAction);
    const read = !stopped && ((s >= 200 && s < 300) || s === 304);
    if (stopped) t.blocked += n;
    else if (read) t.read += n;
    else if (s === 401 || s === 403) t.denied += n;
    else if (s >= 300 && s < 400) t.redirected += n;
    else if (s === 404 || s === 410) t.notFound += n;
    const host = (d.clientRequestHTTPHost || site).toLowerCase();
    const path = isAsset(d.clientRequestPath) ? ASSETS_PATH : `${host === site ? "" : host}${d.clientRequestPath}`.slice(0, 300);
    const p = t.pages.get(path) ?? { read: 0, blocked: 0, other: 0 };
    if (stopped) p.blocked += n;
    else if (read) p.read += n;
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
  return capOthers(out);
}

// Keeps the busiest OTHER_BOTS_PER_DAY generic names and sums the rest.
function capOthers(all: Map<string, Tally>): Map<string, Tally> {
  const others = [...all.values()].filter((t) => t.bot.name.startsWith("Other: ")).sort((a, b) => b.requests - a.requests);
  if (others.length <= OTHER_BOTS_PER_DAY) return all;
  const more = newTally({ name: MORE_OTHER_BOTS, operator: "", kind: "other" });
  for (const t of others.slice(OTHER_BOTS_PER_DAY)) {
    all.delete(t.bot.name);
    for (const k of ["requests", "verified", "real", "read", "blocked", "denied", "redirected", "notFound", "fake"] as const) more[k] += t[k];
    for (const [path, p] of t.pages) {
      const q = more.pages.get(path) ?? { read: 0, blocked: 0, other: 0 };
      q.read += p.read;
      q.blocked += p.blocked;
      q.other += p.other;
      more.pages.set(path, q);
    }
  }
  more.checked = false;
  all.set(MORE_OTHER_BOTS, more);
  return all;
}

// `calls`/`limit`: Cloudflare calls used and allowed for this site this run.
// `mayCut`: the day being read is the site's first this run, so if even a
// whole run's calls cannot read it in full it is kept and marked counted low
// rather than tried again for ever. A later day that runs out is left for
// next hour. `keep`: calls held back for the day's second query.
type Budget = { calls: number; limit: number; mayCut: boolean; keep: number };
class OutOfCalls extends Error {}
const iso = (ms: number) => new Date(ms).toISOString().replace(".000", "");

// Every group in [from, to). Cloudflare answers at most ROW_LIMIT groups, so
// a full answer is asked again in two halves until each half fits or is an
// hour; `truncated` says an hour was still full, or (`cut`) the calls ran
// out, and the day is undercounted.
type Part = { rows: Group[]; truncated: boolean; cut: boolean };
async function allGroups(token: string, zone: string, filter: Record<string, unknown>, from: number, to: number, withIp: boolean, fetchImpl: typeof fetch, budget: Budget): Promise<Part> {
  const limit = budget.limit - budget.keep;
  if (budget.calls >= limit) {
    if (budget.mayCut) return { rows: [], truncated: true, cut: true };
    throw new OutOfCalls();
  }
  budget.calls++;
  const rows = await groups(token, zone, { ...filter, datetime_geq: iso(from), datetime_lt: iso(to) }, withIp, fetchImpl);
  if (rows.length < ROW_LIMIT) return { rows, truncated: false, cut: false };
  if (to - from <= MIN_WINDOW_MS) return { rows, truncated: true, cut: false };
  // Two more calls at least; without them, the answer so far is all there is.
  if (budget.calls + 2 > limit) {
    if (budget.mayCut) return { rows, truncated: true, cut: true };
    throw new OutOfCalls();
  }
  const mid = from + Math.ceil((to - from) / 2 / MIN_WINDOW_MS) * MIN_WINDOW_MS;
  const a = await allGroups(token, zone, filter, from, mid, withIp, fetchImpl, budget);
  const b = await allGroups(token, zone, filter, mid, to, withIp, fetchImpl, budget);
  return { rows: [...a.rows, ...b.rows], truncated: a.truncated || b.truncated, cut: a.cut || b.cut };
}

async function readDay(token: string, s: Site, day: string, nets: Awaited<ReturnType<typeof loadNets>>, fetchImpl: typeof fetch, budget: Budget): Promise<DayResult> {
  const from = Date.parse(`${day}T00:00:00Z`);
  const base: Record<string, unknown> = { requestSource: "eyeball", ...(s.hosts ? { clientRequestHTTPHost_in: s.hosts } : {}) };
  budget.keep = 1;
  const plain = await allGroups(token, s.zone, { ...base, OR: [...UA_FILTERS.map((p) => ({ userAgent_like: p })), { verifiedBotCategory_neq: "" }] }, from, from + DAY_MS, false, fetchImpl, budget);
  budget.keep = 0;
  const checked = await allGroups(token, s.zone, { ...base, OR: CHECKED_FILTERS.map((p) => ({ userAgent_like: p })) }, from, from + DAY_MS, true, fetchImpl, budget);
  const tally = tallyDay(s.site, plain.rows, checked.rows, nets);
  return { daily: [...tally.values()], groups: plain.rows.length + checked.rows.length, truncated: plain.truncated || checked.truncated, cut: plain.cut || checked.cut };
}

// A day's new lines are first written under this name for the site, which no
// query asks for (a host name has no "#"), then swapped in by one last batch,
// which D1 runs as one transaction. Until then the day's old lines stay as
// they are, so a write cut short loses nothing: the next run starts again.
export const STAGED = "#new";

// The statements that write a day: `stage` (in batches of BATCH) then `swap`
// (one batch).
function statements(db: D1Database, site: BotSite, day: string, r: DayResult, at: number, pagesPerBot: number): { stage: D1PreparedStatement[]; swap: D1PreparedStatement[] } {
  const real = site;
  site = `${real}${STAGED}`;
  const out: D1PreparedStatement[] = [
    db.prepare("DELETE FROM bot_daily WHERE site = ?1 AND day = ?2").bind(site, day),
    db.prepare("DELETE FROM bot_pages WHERE site = ?1 AND day = ?2").bind(site, day),
  ];
  for (const t of r.daily) {
    out.push(
      db
        .prepare("INSERT INTO bot_daily (site, day, bot, operator, kind, checked, requests, real, read, blocked, redirected, not_found, fake, verified, denied) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)")
        .bind(site, day, t.bot.name, t.bot.operator, t.bot.kind, t.checked ? 1 : 0, t.requests, t.real, t.read, t.blocked, t.redirected, t.notFound, t.fake, t.verified, t.denied),
    );
    // Images, scripts and styles keep their own line, outside the cap, so
    // the pages read can be told from them.
    const pages = [...t.pages.entries()].filter(([path]) => path !== ASSETS_PATH).sort((a, b) => b[1].read + b[1].blocked + b[1].other - (a[1].read + a[1].blocked + a[1].other));
    const kept = pages.slice(0, pagesPerBot);
    const rest = pages.slice(pagesPerBot).reduce((acc, [, p]) => ({ read: acc.read + p.read, blocked: acc.blocked + p.blocked, other: acc.other + p.other }), { read: 0, blocked: 0, other: 0 });
    if (rest.read + rest.blocked + rest.other) kept.push([OTHER_PAGES_PATH, rest]);
    const assets = t.pages.get(ASSETS_PATH);
    if (assets) kept.push([ASSETS_PATH, assets]);
    for (const [path, p] of kept) {
      out.push(
        db
          .prepare("INSERT OR REPLACE INTO bot_pages (site, day, bot, kind, path, read, blocked, other) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)")
          .bind(site, day, t.bot.name, t.bot.kind, path, p.read, p.blocked, p.other),
      );
    }
  }
  const swap = [
    db.prepare("DELETE FROM bot_daily WHERE site = ?1 AND day = ?2").bind(real, day),
    db.prepare("DELETE FROM bot_pages WHERE site = ?1 AND day = ?2").bind(real, day),
    db.prepare("UPDATE bot_daily SET site = ?1 WHERE site = ?2 AND day = ?3").bind(real, site, day),
    db.prepare("UPDATE bot_pages SET site = ?1 WHERE site = ?2 AND day = ?3").bind(real, site, day),
    db.prepare("INSERT OR REPLACE INTO bot_runs (site, day, at, groups, truncated, state) VALUES (?1, ?2, ?3, ?4, ?5, ?6)").bind(real, day, at, r.groups, r.truncated ? 1 : 0, r.cut ? "partial" : "complete"),
  ];
  return { stage: out, swap };
}

// `waiting`: sites left for a later run because this run's calls ran out.
export type CollectResult = { read: string[]; skipped: string[]; waiting: string[] };

// Run by the hourly cron. Reads up to `daysPerRun` missing days per site,
// within one budget of Cloudflare calls (`callsPerRun`) for all sites.
export async function collectBotVisits(sites: readonly Site[], env: BotsEnv, db: D1Database, now: number, fetchImpl: typeof fetch = fetch, limits: Limits = DEFAULT_LIMITS): Promise<CollectResult> {
  await ensureSchema(db);
  const result: CollectResult = { read: [], skipped: [], waiting: [] };
  const wanted = daysToRead(now);
  let nets: Awaited<ReturnType<typeof loadNets>> | null = null;
  const failed: string[] = [];
  const keyed = sites.filter((s) => {
    const ok = typeof env[s.token] === "string" && !!env[s.token];
    if (!ok) result.skipped.push(`${s.site} (no ${s.token})`);
    return ok;
  });
  // One budget for the whole run. Each site gets an equal share of it, so
  // one busy site cannot use up another's, but never more than is left: with
  // more sites than the budget can give two calls each (a day's least), the
  // sites past it wait, and each hour starts where the last one stopped, so
  // every site gets its turn.
  const share = Math.max(2, Math.floor(limits.callsPerRun / Math.max(1, keyed.length)));
  const perRun = Math.max(1, Math.floor(limits.callsPerRun / share));
  let used = 0;
  const first = keyed.length ? (Math.floor(now / HOUR_MS) * perRun) % keyed.length : 0;
  for (const s of [...keyed.slice(first), ...keyed.slice(0, first)]) {
    const left = limits.callsPerRun - used;
    if (left < 2) {
      result.waiting.push(s.site);
      continue;
    }
    const limit = Math.min(share, left);
    // Cut a day short only with a full share: with less, it waits for a run
    // that can read it in full.
    const budget: Budget = { calls: 0, limit, mayCut: true, keep: 0 };
    // One site's token failing does not stop the other sites' days.
    try {
      await collectSite(s, env[s.token] as string, db, wanted, now, fetchImpl, budget, limit === share, async () => (nets ??= await loadNets(ALL_SOURCES, fetchImpl)), result, limits);
    } catch (e) {
      failed.push(`${s.site}: ${String(e).slice(0, 200)}`);
    }
    used += budget.calls;
  }
  const cutoff = dayOf(now - limits.pagesKeepDays * DAY_MS);
  await db.prepare("DELETE FROM bot_pages WHERE day < ?1").bind(cutoff).run();
  // Staged lines left by a write cut short, for days no longer read.
  if (wanted[0]) await db.batch(["bot_daily", "bot_pages"].map((t) => db.prepare(`DELETE FROM ${t} WHERE day < ?1 AND site LIKE ?2`).bind(wanted[0], `%${STAGED}`)));
  // The cron run is marked failed, so the Worker logs show it.
  if (failed.length) throw new Error(failed.join("; "));
  return result;
}

async function collectSite(s: Site, token: string, db: D1Database, wanted: string[], now: number, fetchImpl: typeof fetch, budget: Budget, fullShare: boolean, getNets: () => Promise<Awaited<ReturnType<typeof loadNets>>>, result: CollectResult, limits: Limits): Promise<void> {
  const rows = await db.prepare("SELECT day, state, at FROM bot_runs WHERE site = ?1 AND day >= ?2").bind(s.site, wanted[0] ?? "9999").all<{ day: string; state: string; at: number }>();
  const have = new Map((rows.results ?? []).map((r) => [r.day, r]));
  // Missing days first; then partial and stale days, read again while
  // Cloudflare still has them, at most every RETRY_MS. Those are replaced
  // only by a full read: if the calls run out, they stay as they are.
  const missing = wanted.filter((d) => !have.has(d)).map((day) => ({ day, again: false }));
  const again = wanted.filter((d) => {
    const r = have.get(d);
    return !!r && r.state !== "complete" && now - r.at >= RETRY_MS;
  }).map((day) => ({ day, again: true }));
  const todo = [...missing, ...again].slice(0, limits.daysPerRun);
  if (!todo.length) return;
  const nets = await getNets();
  for (const [i, { day, again }] of todo.entries()) {
    budget.mayCut = i === 0 && !again && fullShare;
    const before = budget.calls;
    let r: DayResult;
    try {
      r = await readDay(token, s, day, nets, fetchImpl, budget);
    } catch (e) {
      if (!(e instanceof OutOfCalls)) throw e;
      // A try that made calls and still ran out waits RETRY_MS before the
      // next one; a day that got no call at all is tried next run.
      if (again && budget.calls > before) await db.prepare("UPDATE bot_runs SET at = ?3 WHERE site = ?1 AND day = ?2").bind(s.site, day, now).run();
      break;
    }
    const { stage, swap } = statements(db, s.site, day, r, now, limits.pagesPerBot);
    // A small day goes in one batch; a big one is staged in batches first.
    if (stage.length + swap.length <= BATCH) await db.batch([...stage, ...swap]);
    else {
      for (let j = 0; j < stage.length; j += BATCH) await db.batch(stage.slice(j, j + BATCH));
      await db.batch(swap);
    }
    result.read.push(`${s.site} ${day}`);
  }
}

// ------------------------------------------------------------- reading

export type BotTotal = { bot: string; operator: string; kind: BotKind; checked: number; requests: number; verified: number; real: number; read: number; blocked: number; denied: number; redirected: number; not_found: number; fake: number };
export type BotDay = { day: string; real: number; read: number; blocked: number; fake: number };
export type BotPage = { path: string; read: number; blocked: number; other: number; bots: string };

const kindsIn = (kinds: readonly BotKind[]) => kinds.map((k) => `'${k.replace(/[^a-z-]/g, "")}'`).join(",");
// Only days marked read count: a day whose write was cut short has some
// lines but no mark, and is left out of counts as it is of coverage.
const marked = (t: string) => `EXISTS (SELECT 1 FROM bot_runs r WHERE r.site = ${t}.site AND r.day = ${t}.day)`;

export async function botTotals(db: D1Database, site: BotSite, from: string, to: string, kinds: readonly BotKind[]): Promise<BotTotal[]> {
  await ensureSchema(db);
  const r = await db
    .prepare(
      `SELECT bot, MAX(operator) AS operator, MAX(kind) AS kind, MIN(checked) AS checked, SUM(requests) AS requests, SUM(verified) AS verified, SUM(real) AS real, SUM(read) AS read, SUM(blocked) AS blocked, SUM(denied) AS denied, SUM(redirected) AS redirected, SUM(not_found) AS not_found, SUM(fake) AS fake FROM bot_daily WHERE site = ?1 AND day >= ?2 AND day <= ?3 AND kind IN (${kindsIn(kinds)}) AND ${marked("bot_daily")} GROUP BY bot ORDER BY real DESC, requests DESC`,
    )
    .bind(site, from, to)
    .all<BotTotal>();
  return r.results ?? [];
}

export async function botDays(db: D1Database, site: BotSite, from: string, to: string, kinds: readonly BotKind[]): Promise<BotDay[]> {
  await ensureSchema(db);
  const r = await db
    .prepare(`SELECT day, SUM(real) AS real, SUM(read) AS read, SUM(blocked) AS blocked, SUM(fake) AS fake FROM bot_daily WHERE site = ?1 AND day >= ?2 AND day <= ?3 AND kind IN (${kindsIn(kinds)}) AND ${marked("bot_daily")} GROUP BY day ORDER BY day`)
    .bind(site, from, to)
    .all<BotDay>();
  return r.results ?? [];
}

export async function botPages(db: D1Database, site: BotSite, from: string, to: string, kinds: readonly BotKind[], blocked: boolean, limit = 25): Promise<BotPage[]> {
  await ensureSchema(db);
  const col = blocked ? "blocked" : "read";
  const r = await db
    .prepare(
      `SELECT path, SUM(read) AS read, SUM(blocked) AS blocked, SUM(other) AS other, GROUP_CONCAT(DISTINCT CASE WHEN ${col} > 0 THEN bot END) AS bots FROM bot_pages WHERE site = ?1 AND day >= ?2 AND day <= ?3 AND kind IN (${kindsIn(kinds)}) AND path <> ?4 AND ${marked("bot_pages")} GROUP BY path HAVING SUM(${col}) > 0 ORDER BY SUM(${col}) DESC LIMIT ?5`,
    )
    .bind(site, from, to, ASSETS_PATH, limit)
    .all<BotPage>();
  return r.results ?? [];
}

// Successful requests for pages, not images, scripts or styles. bot_pages
// keeps PAGES_KEEP_DAYS, so this is whole only for periods within it.
export async function botPagesRead(db: D1Database, site: BotSite, from: string, to: string, kinds: readonly BotKind[]): Promise<number> {
  await ensureSchema(db);
  const r = await db
    .prepare(`SELECT SUM(read) AS n FROM bot_pages WHERE site = ?1 AND day >= ?2 AND day <= ?3 AND kind IN (${kindsIn(kinds)}) AND path <> ?4 AND ${marked("bot_pages")}`)
    .bind(site, from, to, ASSETS_PATH)
    .first<{ n: number | null }>();
  return r?.n ?? 0;
}

export type BotCoverage = { days: number; first: string | null; last: string | null; lastAt: number | null; short: string[]; collected: string[]; full: string[]; stale: string[]; legacy: string[] };

// Days collected in all, and in [from, to]: which ones; which of those
// Cloudflare could not give in full (short); which are complete and in full
// (full); and which still hold figures from before an upgrade (stale, to be
// read again; legacy, too old to be).
export async function botCoverage(db: D1Database, site: BotSite, from = "", to = "9999"): Promise<BotCoverage> {
  await ensureSchema(db);
  const r = await db.prepare("SELECT COUNT(*) AS days, MIN(day) AS first, MAX(day) AS last, MAX(at) AS lastAt FROM bot_runs WHERE site = ?1").bind(site).first<Omit<BotCoverage, "short" | "collected">>();
  const s = await db.prepare("SELECT day, truncated, state FROM bot_runs WHERE site = ?1 AND day >= ?2 AND day <= ?3 ORDER BY day").bind(site, from, to).all<{ day: string; truncated: number; state: string }>();
  const rows = s.results ?? [];
  return {
    ...(r ?? { days: 0, first: null, last: null, lastAt: null }),
    short: rows.filter((x) => x.truncated).map((x) => x.day),
    collected: rows.map((x) => x.day),
    full: rows.filter((x) => !x.truncated && x.state === "complete").map((x) => x.day),
    stale: rows.filter((x) => x.state === "stale").map((x) => x.day),
    legacy: rows.filter((x) => x.state === "legacy").map((x) => x.day),
  };
}

// Every day's line per crawler of these kinds, for the CSV download.
export async function botDailyRows(db: D1Database, site: BotSite, from: string, to: string, kinds: readonly BotKind[]): Promise<(BotTotal & { day: string })[]> {
  await ensureSchema(db);
  const r = await db.prepare(`SELECT * FROM bot_daily WHERE site = ?1 AND day >= ?2 AND day <= ?3 AND kind IN (${kindsIn(kinds)}) AND ${marked("bot_daily")} ORDER BY day, real DESC`).bind(site, from, to).all<BotTotal & { day: string }>();
  return r.results ?? [];
}

export { AI_KINDS };
