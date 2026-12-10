// Fixes from the 0.1.0 review: Access tokens, verification labels, budgets,
// coverage, caps and the schema upgrade.
import { afterEach, describe, expect, it, vi } from "vitest";
import { teamOrigin, verifyAccess } from "../src/access";
import { loadNets } from "../src/classify";
import { botCoverage, botTotals, collectBotVisits, ensureSchema, MORE_OTHER_BOTS, SCHEMA_VERSION, stoppedByCloudflare, tallyDay } from "../src/collect";
import { parseLimits, parseSites } from "../src/config";
import { compareOf, crawlerView, crawlersBody } from "../src/dashboard";
import { guard, type Env } from "../src/index";
import { sqliteD1 } from "./sqlite-d1";

// The same database under a new handle, so ensureSchema runs again.
const sqliteD1Wrap = (d1: D1Database) => ({ prepare: d1.prepare.bind(d1), batch: d1.batch.bind(d1) }) as unknown as D1Database;

const enc = (o: unknown) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");

// Each fixture has its own team, so the Access key cache, kept per team,
// never hands one test another test's key.
let teams = 0;
async function accessFixture() {
  const team = `team${++teams}`;
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1" };
  const sign = async (claims: Record<string, unknown>, kid = "k1") => {
    const head = enc({ alg: "RS256", kid, typ: "JWT" });
    const body = enc(claims);
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(`${head}.${body}`));
    return `${head}.${body}.${Buffer.from(sig).toString("base64url")}`;
  };
  let certCalls = 0;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    if (String(input) === `https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`) {
      certCalls++;
      return Response.json({ keys: [jwk] });
    }
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  return { team, iss: `https://${team}.cloudflareaccess.com`, sign, fetchImpl, calls: () => certCalls };
}

describe("Cloudflare Access sign-in", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const goodFor = (iss: string) => ({ iss, aud: ["aud-tag"], exp: now / 1000 + 600, email: "me@example.com" });

  it("accepts a valid token and refuses forged, foreign, expired or missing ones", async () => {
    const f = await accessFixture();
    const good = goodFor(f.iss);
    expect(await verifyAccess(await f.sign(good), f.team, "aud-tag", f.fetchImpl, now)).toBe("me@example.com");
    expect(await verifyAccess(await f.sign({ ...good, aud: ["other-app"] }), f.team, "aud-tag", f.fetchImpl, now)).toBeNull();
    expect(await verifyAccess(await f.sign({ ...good, iss: "https://evil.cloudflareaccess.com" }), f.team, "aud-tag", f.fetchImpl, now)).toBeNull();
    expect(await verifyAccess(await f.sign({ ...good, exp: now / 1000 - 1 }), f.team, "aud-tag", f.fetchImpl, now)).toBeNull();
    expect(await verifyAccess(await f.sign(good, "unknown-kid"), f.team, "aud-tag", f.fetchImpl, now)).toBeNull();
    const t = await f.sign(good);
    const forged = `${t.split(".")[0]}.${enc({ ...good, email: "attacker@example.com" })}.${t.split(".")[2]}`;
    expect(await verifyAccess(forged, f.team, "aud-tag", f.fetchImpl, now)).toBeNull();
    expect(await verifyAccess(null, f.team, "aud-tag", f.fetchImpl, now)).toBeNull();
    expect(await verifyAccess("not.a.jwt", f.team, "aud-tag", f.fetchImpl, now)).toBeNull();
  });

  it("guards the dashboard with Access when it is set, whatever the password", async () => {
    const f = await accessFixture();
    const good = goodFor(f.iss);
    const env = { DB: sqliteD1().d1, SITES: [], ACCESS_TEAM_DOMAIN: `${f.team}.cloudflareaccess.com`, ACCESS_AUD: "aud-tag", DASHBOARD_PASSWORD: "pw" } as Env;
    const req = (h: Record<string, string>) => new Request("https://tracker.example.workers.dev/", { headers: h });
    expect((await guard(req({ authorization: `Basic ${btoa("x:pw")}` }), env, f.fetchImpl))?.status).toBe(403);
    const token = await f.sign({ ...good, exp: Date.now() / 1000 + 600 });
    expect(await guard(req({ "cf-access-jwt-assertion": token }), env, f.fetchImpl)).toBeNull();
    expect((await guard(req({}), { ...env, ACCESS_AUD: "" }, f.fetchImpl))?.status).toBe(500);
  });
});

describe("verification and status", () => {
  it("treats an address list with no usable range as unreadable, not as empty", async () => {
    const f = (async () => Response.json({ prefixes: [] })) as unknown as typeof fetch;
    const nets = await loadNets(["https://openai.com/gptbot.json"], f);
    expect(nets.get("https://openai.com/gptbot.json")).toBeNull();
  });

  it("tells Cloudflare's own blocks and challenges from other answers", () => {
    for (const a of ["block", "managed_challenge", "jschallenge", "challenge"]) expect(stoppedByCloudflare(a), a).toBe(true);
    for (const a of ["unknown", "", undefined, "challenge_solved", "skip", "allow", "log"]) expect(stoppedByCloudflare(a), String(a)).toBe(false);
  });

  it("sums made-up bot names past the daily cap into one line", () => {
    const plain = Array.from({ length: 80 }, (_, i) => ({ count: 100 - i, dimensions: { userAgent: `Madeup${i}Bot/1.0`, edgeResponseStatus: 200, clientRequestHTTPHost: "example.com", clientRequestPath: "/" } }));
    const out = tallyDay("example.com", plain, [], new Map());
    expect(out.size).toBe(51);
    const more = out.get(MORE_OTHER_BOTS)!;
    expect(more.requests).toBe(plain.slice(50).reduce((a, g) => a + g.count, 0));
  });
});

describe("collecting", () => {
  const now = Date.parse("2026-12-09T03:00:00Z");
  const empty = (log: { zone: string; filter: Record<string, unknown> }[]) =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).includes("graphql")) return Response.json({ prefixes: [{ ipv4Prefix: "1.1.1.0/24" }] });
      const b = JSON.parse(String(init?.body)) as { variables: { zone: string; filter: Record<string, unknown> } };
      log.push(b.variables);
      return Response.json({ data: { viewer: { zones: [{ httpRequestsAdaptiveGroups: [] }] } }, errors: null });
    }) as typeof fetch;

  it("asks only for the hosts a site lists", async () => {
    const log: { zone: string; filter: Record<string, unknown> }[] = [];
    const sites = parseSites([{ host: "example.com", zone: "a".repeat(32), hosts: ["example.com", "www.example.com"] }]);
    await collectBotVisits(sites, { CF_ANALYTICS_TOKEN: "t" }, sqliteD1().d1, now, empty(log), { ...parseLimits({}), daysPerRun: 1 });
    expect(log.length).toBe(2);
    for (const v of log) expect(v.filter.clientRequestHTTPHost_in).toEqual(["example.com", "www.example.com"]);
  });

  it("shares one call budget between all sites", async () => {
    const log: { zone: string; filter: Record<string, unknown> }[] = [];
    const full = Array.from({ length: 10_000 }, (_, i) => ({ count: 1, dimensions: { userAgent: "x", edgeResponseStatus: 200, clientRequestHTTPHost: "example.com", clientRequestPath: `/p${i}` } }));
    const busy = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).includes("graphql")) return Response.json({ prefixes: [{ ipv4Prefix: "1.1.1.0/24" }] });
      log.push(JSON.parse(String(init?.body)).variables);
      return Response.json({ data: { viewer: { zones: [{ httpRequestsAdaptiveGroups: full }] } }, errors: null });
    }) as typeof fetch;
    const sites = parseSites([{ host: "a.example.com", zone: "a".repeat(32) }, { host: "b.example.com", zone: "b".repeat(32) }, { host: "c.example.com", zone: "c".repeat(32) }]);
    await collectBotVisits(sites, { CF_ANALYTICS_TOKEN: "t" }, sqliteD1().d1, now, busy, { ...parseLimits({}), callsPerRun: 30 });
    expect(log.length).toBeLessThanOrEqual(30);
    for (const z of ["a", "b", "c"]) expect(log.filter((v) => v.zone === z.repeat(32)).length).toBeLessThanOrEqual(10);
  });

  it("keeps to the run's budget with more sites than it can give two calls each, and turns which go first", async () => {
    const log: { zone: string; filter: Record<string, unknown> }[] = [];
    const hex = (i: number) => i.toString(16).padStart(32, "0");
    const sites = parseSites(Array.from({ length: 20 }, (_, i) => ({ host: `s${i}.example.com`, zone: hex(i) })));
    const d1 = sqliteD1().d1;
    const r = await collectBotVisits(sites, { CF_ANALYTICS_TOKEN: "t" }, d1, now, empty(log), { ...parseLimits({}), callsPerRun: 30 });
    expect(log.length).toBeLessThanOrEqual(30);
    expect(r.waiting).toHaveLength(5);
    // The next hour starts with another site, so the ones left wait no longer than a few runs.
    const r2 = await collectBotVisits(sites, { CF_ANALYTICS_TOKEN: "t" }, d1, now + 3_600_000, empty([]), { ...parseLimits({}), callsPerRun: 30 });
    expect(r2.waiting).not.toEqual(r.waiting);
    const served = new Set([...r.read, ...r2.read].map((x) => x.split(" ")[0]));
    expect(served.size).toBe(20);
  });

  it("rejects limits out of range", () => {
    expect(() => parseLimits({ MAX_ANALYTICS_CALLS_PER_RUN: "0" })).toThrow(/from 2/);
    expect(parseLimits({ DAYS_PER_RUN: "2", PAGES_KEEP_DAYS: "90" })).toMatchObject({ daysPerRun: 2, pagesKeepDays: 90 });
  });
});

describe("schema upgrade", () => {
  it("adds the new columns to a 0.1.0 database and keeps its rows", async () => {
    const { d1, db } = sqliteD1();
    db.exec("CREATE TABLE bot_daily (site TEXT NOT NULL, day TEXT NOT NULL, bot TEXT NOT NULL, operator TEXT NOT NULL, kind TEXT NOT NULL, checked INTEGER NOT NULL, requests INTEGER NOT NULL, real INTEGER NOT NULL, read INTEGER NOT NULL, blocked INTEGER NOT NULL, redirected INTEGER NOT NULL, not_found INTEGER NOT NULL, fake INTEGER NOT NULL, PRIMARY KEY (site, day, bot)) WITHOUT ROWID");
    db.exec("INSERT INTO bot_daily VALUES ('example.com','2020-01-01','GPTBot','OpenAI','ai-training',1,5,5,5,0,0,0,0)");
    db.exec("CREATE TABLE bot_runs (site TEXT NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL, groups INTEGER NOT NULL, truncated INTEGER NOT NULL, PRIMARY KEY (site, day)) WITHOUT ROWID");
    const recent = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    db.prepare("INSERT INTO bot_runs VALUES ('example.com', ?, 0, 1, 0), ('example.com', '2020-01-01', 0, 1, 0)").run(recent);
    db.prepare("INSERT INTO bot_daily VALUES ('example.com', ?, 'GPTBot', 'OpenAI', 'ai-training', 1, 9, 9, 9, 9, 0, 0, 0)").run(recent);
    db.exec("CREATE TABLE bot_pages (site TEXT NOT NULL, day TEXT NOT NULL, bot TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, read INTEGER NOT NULL, blocked INTEGER NOT NULL, other INTEGER NOT NULL, PRIMARY KEY (site, day, bot, path)) WITHOUT ROWID");
    db.prepare("INSERT INTO bot_pages VALUES ('example.com', ?, 'GPTBot', 'ai-training', '/', 0, 9, 0)").run(recent);
    // 31 days back is past what the collector reads again: it stays.
    const kept = new Date(Date.now() - 31 * 86_400_000).toISOString().slice(0, 10);
    db.prepare("INSERT INTO bot_runs VALUES ('example.com', ?, 0, 1, 0)").run(kept);
    db.prepare("INSERT INTO bot_daily VALUES ('example.com', ?, 'GPTBot', 'OpenAI', 'ai-training', 1, 7, 7, 7, 0, 0, 0, 0)").run(kept);
    await ensureSchema(d1);
    // Nothing is deleted. Days Cloudflare still has are marked to be read
    // again for the new columns; older ones stay complete.
    const days = (t: string) => db.prepare(`SELECT day FROM ${t} ORDER BY day`).all().map((r) => (r as { day: string }).day);
    expect(days("bot_runs")).toEqual(["2020-01-01", kept, recent]);
    expect(days("bot_daily")).toEqual(["2020-01-01", kept, recent]);
    expect(days("bot_pages")).toEqual([recent]);
    // Days too old to read again are kept as legacy: not counted as read in full.
    const states = db.prepare("SELECT day, state FROM bot_runs ORDER BY day").all().map((r) => (r as { state: string }).state);
    expect(states).toEqual(["legacy", "legacy", "stale"]);
    expect((await botCoverage(d1, "example.com", "2020-01-01", "2020-01-01")).full).toEqual([]);
    expect(db.prepare("SELECT value FROM tracker_meta WHERE key = 'schema_version'").get()).toEqual({ value: String(SCHEMA_VERSION) });
    // A second upgrade finds the version and does nothing.
    await ensureSchema(sqliteD1Wrap(d1));
    const rows = await botTotals(d1, "example.com", "2020-01-01", "2020-01-01", ["ai-training"]);
    expect(rows[0]).toMatchObject({ bot: "GPTBot", real: 5, verified: 0, denied: 0 });
  });
});

describe("coverage", () => {
  it("compares only when both periods were mostly collected", () => {
    expect(compareOf(30, 30, 5).ok).toBe(false);
    expect(compareOf(30, 30, 24).ok).toBe(true);
    expect(compareOf(30, 23, 30).ok).toBe(false);
  });

  it("shows missing days as gaps and leaves out growth it cannot back", async () => {
    const { d1, db } = sqliteD1();
    await ensureSchema(d1);
    const now = Date.parse("2026-12-10T12:00:00Z");
    // 30 days now at 20 a day; only 5 days collected before, also at 20.
    const add = (day: string) => {
      db.prepare("INSERT INTO bot_daily (site, day, bot, operator, kind, checked, requests, real, read, blocked, redirected, not_found, fake, verified, denied) VALUES ('example.com', ?, 'OAI-SearchBot', 'OpenAI', 'ai-search', 1, 20, 20, 20, 0, 0, 0, 0, 20, 0)").run(day);
      db.prepare("INSERT INTO bot_runs (site, day, at, groups, truncated) VALUES ('example.com', ?, 0, 1, 0)").run(day);
    };
    for (let i = 1; i <= 30; i++) if (i !== 3) add(new Date(now - i * 86_400_000).toISOString().slice(0, 10));
    for (let i = 31; i <= 35; i++) add(new Date(now - i * 86_400_000).toISOString().slice(0, 10));
    const v = crawlerView(new URL("https://t.example/?days=30"), ["example.com"]);
    const body = (await crawlersBody(d1, v, true, now)).value;
    expect(body).toContain("Collected on 29 of the 30 days");
    expect(body).toContain("not collected");
    expect(body).not.toMatch(/\+\d+%/);
    expect(body).toContain("not enough collected days to compare");
    const cover = await botCoverage(d1, "example.com", "2026-11-10", "2026-12-09");
    expect(cover.collected.length).toBe(29);
  });
});

describe("schema upgrade, at once", () => {
  it("upgrades once when many queries arrive together", async () => {
    const { d1, db } = sqliteD1();
    db.exec("CREATE TABLE bot_daily (site TEXT NOT NULL, day TEXT NOT NULL, bot TEXT NOT NULL, operator TEXT NOT NULL, kind TEXT NOT NULL, checked INTEGER NOT NULL, requests INTEGER NOT NULL, real INTEGER NOT NULL, read INTEGER NOT NULL, blocked INTEGER NOT NULL, redirected INTEGER NOT NULL, not_found INTEGER NOT NULL, fake INTEGER NOT NULL, PRIMARY KEY (site, day, bot)) WITHOUT ROWID");
    const v = crawlerView(new URL("https://t.example/?days=30"), ["example.com"]);
    await expect(Promise.all([crawlersBody(d1, v, true), crawlersBody(d1, v, true)])).resolves.toHaveLength(2);
  });
});

describe("Access team name", () => {
  it("takes a team name, a host or a URL, and stays quick on odd input", () => {
    expect(teamOrigin("myteam")).toBe("https://myteam.cloudflareaccess.com");
    expect(teamOrigin("https://MyTeam.cloudflareaccess.com/cdn-cgi/access/certs")).toBe("https://myteam.cloudflareaccess.com");
    const t0 = Date.now();
    expect(() => teamOrigin("/".repeat(100_000))).toThrow();
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe("days read again", () => {
  const now = Date.parse("2026-12-09T03:00:00Z");
  const day = "2026-11-20";
  const oneBot = [{ count: 6, dimensions: { userAgent: "Mozilla/5.0 (compatible; Meta-WebIndexer/1.0)", edgeResponseStatus: 200, clientRequestHTTPHost: "example.com", clientRequestPath: "/a" } }];
  const cloudflare = (answer: () => Response) =>
    (async (input: RequestInfo | URL) => (String(input).includes("graphql") ? answer() : Response.json({ prefixes: [{ ipv4Prefix: "1.1.1.0/24" }] }))) as typeof fetch;
  const ok = cloudflare(() => Response.json({ data: { viewer: { zones: [{ httpRequestsAdaptiveGroups: oneBot }] } }, errors: null }));
  const down = cloudflare(() => Response.json({ data: null, errors: [{ message: "Authentication error" }] }, { status: 403 }));
  const sites = parseSites([{ host: "example.com", zone: "a".repeat(32) }]);

  // One clock for the fixture, the upgrade's cutoff and the collection.
  afterEach(() => vi.useRealTimers());
  async function upgraded() {
    vi.useFakeTimers({ now, toFake: ["Date"] });
    const { d1, db } = sqliteD1();
    db.exec("CREATE TABLE bot_daily (site TEXT NOT NULL, day TEXT NOT NULL, bot TEXT NOT NULL, operator TEXT NOT NULL, kind TEXT NOT NULL, checked INTEGER NOT NULL, requests INTEGER NOT NULL, real INTEGER NOT NULL, read INTEGER NOT NULL, blocked INTEGER NOT NULL, redirected INTEGER NOT NULL, not_found INTEGER NOT NULL, fake INTEGER NOT NULL, PRIMARY KEY (site, day, bot)) WITHOUT ROWID");
    db.exec("CREATE TABLE bot_runs (site TEXT NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL, groups INTEGER NOT NULL, truncated INTEGER NOT NULL, PRIMARY KEY (site, day)) WITHOUT ROWID");
    // Every day Cloudflare holds was collected by 0.1.0.
    for (let i = 1; i <= 30; i++) {
      const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
      db.prepare("INSERT INTO bot_runs VALUES ('example.com', ?, 0, 1, 0)").run(d);
    }
    db.prepare("INSERT OR IGNORE INTO bot_runs VALUES ('example.com', ?, 0, 1, 0)").run(day);
    db.prepare("INSERT INTO bot_daily VALUES ('example.com', ?, 'Meta-WebIndexer', 'Meta', 'ai-search', 0, 9, 9, 9, 0, 0, 0, 0)").run(day);
    await ensureSchema(d1);
    // Only the day under test is left to read again.
    db.prepare("UPDATE bot_runs SET state = 'complete' WHERE day <> ?").run(day);
    return { d1, db };
  }
  const state = (db: ReturnType<typeof sqliteD1>["db"], d: string) => (db.prepare("SELECT state FROM bot_runs WHERE day = ?").get(d) as { state: string } | undefined)?.state;

  it("keeps a stale day's old figures until it is read again, then replaces them", async () => {
    const { d1, db } = await upgraded();
    expect(state(db, day)).toBe("stale");
    await expect(collectBotVisits(sites, { CF_ANALYTICS_TOKEN: "t" }, d1, now, down)).rejects.toThrow(/Authentication error/);
    expect((await botTotals(d1, "example.com", day, day, ["ai-search"]))[0]).toMatchObject({ real: 9 });
    expect(state(db, day)).toBe("stale");
    await collectBotVisits(sites, { CF_ANALYTICS_TOKEN: "t" }, d1, now, ok, { ...parseLimits({}), daysPerRun: 30 });
    expect((await botTotals(d1, "example.com", day, day, ["ai-search"]))[0]).toMatchObject({ real: 6 });
    expect(state(db, day)).toBe("complete");
  });

  it("reads a day cut short by calls again later, and leaves it be while it cannot be read in full", async () => {
    const { d1, db } = sqliteD1();
    let full = true;
    const rows = Array.from({ length: 10_000 }, (_, i) => ({ count: 1, dimensions: { userAgent: "Mozilla/5.0 (compatible; Meta-WebIndexer/1.0)", edgeResponseStatus: 200, clientRequestHTTPHost: "example.com", clientRequestPath: `/p${i}` } }));
    const busy = cloudflare(() => Response.json({ data: { viewer: { zones: [{ httpRequestsAdaptiveGroups: full ? rows : oneBot }] } }, errors: null }));
    const limits = { ...parseLimits({}), callsPerRun: 4, daysPerRun: 1 };
    const r = await collectBotVisits(sites, { CF_ANALYTICS_TOKEN: "t" }, d1, now, busy, limits);
    const first = r.read[0].split(" ")[1];
    expect(state(db, first)).toBe("partial");
    // Every day is read once; the partial one is tried again after RETRY_MS.
    const fill = db.prepare("INSERT OR IGNORE INTO bot_runs (site, day, at, groups, truncated) VALUES ('example.com', ?, ?, 0, 0)");
    for (let i = 1; i <= 30; i++) fill.run(new Date(now - i * 86_400_000).toISOString().slice(0, 10), now);
    const soon = await collectBotVisits(sites, { CF_ANALYTICS_TOKEN: "t" }, d1, now + 3_600_000, busy, limits);
    expect(soon.read).toEqual([]);
    // Still too busy for a whole share: it stays partial, and waits again.
    const later = now + 7 * 3_600_000;
    expect((await collectBotVisits(sites, { CF_ANALYTICS_TOKEN: "t" }, d1, later, busy, limits)).read).toEqual([]);
    expect(state(db, first)).toBe("partial");
    expect((db.prepare("SELECT at FROM bot_runs WHERE day = ?").get(first) as { at: number }).at).toBe(later);
    full = false;
    const done = await collectBotVisits(sites, { CF_ANALYTICS_TOKEN: "t" }, d1, later + 7 * 3_600_000, busy, limits);
    expect(done.read).toEqual([`example.com ${first}`]);
    expect(state(db, first)).toBe("complete");
  });

  it("compares periods only on days read in full", () => {
    expect(compareOf(30, 30, 30, 20, 30).ok).toBe(false);
    expect(compareOf(30, 30, 30, 24, 24).ok).toBe(true);
  });
});

describe("Access keys under made-up tokens", () => {
  it("reads the keys again at most once a minute, and once for requests that arrive together", async () => {
    const f = await accessFixture();
    let calls = 0;
    const certs = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      return f.fetchImpl(input, init);
    }) as typeof fetch;
    const now = Date.parse("2026-12-10T12:00:00Z");
    const claims = { iss: f.iss, aud: ["aud-tag"], exp: now / 1000 + 600 };
    const forged = await Promise.all(Array.from({ length: 20 }, (_, i) => f.sign(claims, `made-up-${i}`)));
    const results = await Promise.all(forged.map((t) => verifyAccess(t, f.team, "aud-tag", certs, now)));
    expect(results.every((r) => r === null)).toBe(true);
    expect(calls).toBeLessThanOrEqual(2);
    for (const t of forged) await verifyAccess(t, f.team, "aud-tag", certs, now + 30_000);
    expect(calls).toBeLessThanOrEqual(2);
    await verifyAccess(forged[0], f.team, "aud-tag", certs, now + 61_000);
    expect(calls).toBeLessThanOrEqual(3);
  });

  it("limits Access sign-in tries per address when a limiter is bound", async () => {
    const f = await accessFixture();
    const env = { DB: sqliteD1().d1, SITES: [], ACCESS_TEAM_DOMAIN: f.team, ACCESS_AUD: "aud-tag", AUTH_LIMITER: { limit: async () => ({ success: false }) } } as unknown as Env;
    const req = new Request("https://t.example/", { headers: { "cf-access-jwt-assertion": "a.b.c" } });
    expect((await guard(req, env, f.fetchImpl))?.status).toBe(429);
  });
});

describe("successful requests and pages", () => {
  it("counts pages apart from images, scripts and styles, even with no page lines kept", async () => {
    const { d1 } = sqliteD1();
    const ua = "Mozilla/5.0 (compatible; Meta-WebIndexer/1.0)";
    const groups = [
      { count: 5, dimensions: { userAgent: ua, edgeResponseStatus: 200, clientRequestHTTPHost: "example.com", clientRequestPath: "/a/" } },
      { count: 7, dimensions: { userAgent: ua, edgeResponseStatus: 200, clientRequestHTTPHost: "example.com", clientRequestPath: "/x.png" } },
    ];
    const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).includes("graphql")) return Response.json({ prefixes: [{ ipv4Prefix: "1.1.1.0/24" }] });
      const withIp = JSON.parse(String(init?.body)).query.includes("clientIP");
      return Response.json({ data: { viewer: { zones: [{ httpRequestsAdaptiveGroups: withIp ? [] : groups }] } }, errors: null });
    }) as typeof fetch;
    const now = Date.parse("2026-12-09T03:00:00Z");
    const sites = parseSites([{ host: "example.com", zone: "a".repeat(32) }]);
    await collectBotVisits(sites, { CF_ANALYTICS_TOKEN: "t" }, d1, now, fake, { ...parseLimits({}), daysPerRun: 1, pagesPerBot: 0 });
    const v = crawlerView(new URL("https://t.example/?days=30&group=all"), ["example.com"]);
    const body = (await crawlersBody(d1, v, true, now)).value;
    expect(body).toContain("Successful Requests");
    expect(body).not.toContain("Pages Read");
    expect(body).toContain("5 of them pages");
    // A period longer than page lines are kept gives no page figure.
    expect((await crawlersBody(d1, v, true, now, 7)).value).toContain("including images, scripts and styles");
    // A period as long as page lines are kept still has them all.
    expect((await crawlersBody(d1, v, true, now, 30)).value).toContain("5 of them pages");
  });
});

describe("counts and coverage agree", () => {
  it("leaves out a day whose write was cut short, as coverage does", async () => {
    const { d1, db } = sqliteD1();
    await ensureSchema(d1);
    const ins = db.prepare("INSERT INTO bot_daily (site, day, bot, operator, kind, checked, requests, real, read, blocked, redirected, not_found, fake, verified, denied) VALUES ('example.com', ?, 'Meta-WebIndexer', 'Meta', 'ai-search', 0, 200, 200, 200, 0, 0, 0, 0, 0, 0)");
    ins.run("2026-11-01");
    ins.run("2026-11-02");
    db.exec("INSERT INTO bot_runs (site, day, at, groups, truncated) VALUES ('example.com', '2026-11-01', 0, 1, 0)");
    const rows = await botTotals(d1, "example.com", "2026-11-01", "2026-11-02", ["ai-search"]);
    expect(rows[0].real).toBe(200);
    expect((await botCoverage(d1, "example.com", "2026-11-01", "2026-11-02")).collected).toEqual(["2026-11-01"]);
  });
});

describe("writing a big day", () => {
  it("keeps a day's old figures when a later batch of its new ones fails", async () => {
    const { d1, db } = sqliteD1();
    await ensureSchema(d1);
    const now = Date.parse("2026-12-09T03:00:00Z");
    const day = "2026-11-09";
    db.prepare("INSERT INTO bot_runs (site, day, at, groups, truncated, state) VALUES ('example.com', ?, 0, 1, 0, 'stale')").run(day);
    db.prepare("INSERT INTO bot_daily (site, day, bot, operator, kind, checked, requests, real, read, blocked, redirected, not_found, fake, verified, denied) VALUES ('example.com', ?, 'Meta-WebIndexer', 'Meta', 'ai-search', 0, 9, 9, 9, 0, 0, 0, 0, 0, 0)").run(day);
    // 300 pages: more lines than one batch holds.
    const groups = Array.from({ length: 300 }, (_, i) => ({ count: 1, dimensions: { userAgent: "Mozilla/5.0 (compatible; Meta-WebIndexer/1.0)", edgeResponseStatus: 200, clientRequestHTTPHost: "example.com", clientRequestPath: `/p${i}/` } }));
    const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).includes("graphql")) return Response.json({ prefixes: [{ ipv4Prefix: "1.1.1.0/24" }] });
      const withIp = JSON.parse(String(init?.body)).query.includes("clientIP");
      return Response.json({ data: { viewer: { zones: [{ httpRequestsAdaptiveGroups: withIp ? [] : groups }] } }, errors: null });
    }) as typeof fetch;
    let batches = 0;
    const failing = { prepare: d1.prepare.bind(d1), batch: async (b: D1PreparedStatement[]) => { if (++batches === 3) throw new Error("D1 went away"); return d1.batch(b); } } as unknown as D1Database;
    const sites = parseSites([{ host: "example.com", zone: "a".repeat(32) }]);
    const limits = { ...parseLimits({}), daysPerRun: 1, pagesPerBot: 1000 };
    // Mark every other day read, so this one is the run's only day.
    const fill = db.prepare("INSERT OR IGNORE INTO bot_runs (site, day, at, groups, truncated) VALUES ('example.com', ?, 0, 1, 0)");
    for (let i = 1; i <= 30; i++) fill.run(new Date(now - i * 86_400_000).toISOString().slice(0, 10));
    await expect(collectBotVisits(sites, { CF_ANALYTICS_TOKEN: "t" }, failing, now, fake, limits)).rejects.toThrow(/D1 went away/);
    expect((await botTotals(d1, "example.com", day, day, ["ai-search"]))[0]).toMatchObject({ real: 9 });
    expect((db.prepare("SELECT state FROM bot_runs WHERE day = ?").get(day) as { state: string }).state).toBe("stale");
    // The next run writes the whole day and swaps it in.
    await collectBotVisits(sites, { CF_ANALYTICS_TOKEN: "t" }, d1, now, fake, limits);
    expect((await botTotals(d1, "example.com", day, day, ["ai-search"]))[0]).toMatchObject({ real: 300 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM bot_pages WHERE site <> 'example.com'").get()).toEqual({ n: 0 });
  });
});

describe("Access key rotation", () => {
  it("lets requests that arrive during a key read use the new keys", async () => {
    const team = "rotation";
    const iss = `https://${team}.cloudflareaccess.com`;
    const gen = () => crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;
    const [a, b] = await Promise.all([gen(), gen()]);
    const jwk = async (k: CryptoKeyPair, kid: string) => ({ ...(await crypto.subtle.exportKey("jwk", k.publicKey)), kid });
    let keys = [await jwk(a, "A")];
    let calls = 0;
    const certs = (async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      return Response.json({ keys });
    }) as unknown as typeof fetch;
    const now = Date.parse("2026-12-10T12:00:00Z");
    const sign = async (k: CryptoKeyPair, kid: string) => {
      const head = enc({ alg: "RS256", kid });
      const body = enc({ iss, aud: ["aud-tag"], exp: now / 1000 + 600, email: "me@example.com" });
      const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", k.privateKey, new TextEncoder().encode(`${head}.${body}`));
      return `${head}.${body}.${Buffer.from(sig).toString("base64url")}`;
    };
    expect(await verifyAccess(await sign(a, "A"), team, "aud-tag", certs, now)).toBe("me@example.com");
    keys = [await jwk(a, "A"), await jwk(b, "B")];
    const t = await sign(b, "B");
    const both = await Promise.all([verifyAccess(t, team, "aud-tag", certs, now + 1000), verifyAccess(t, team, "aud-tag", certs, now + 1000)]);
    expect(both).toEqual(["me@example.com", "me@example.com"]);
    expect(calls).toBe(2);
  });
});
