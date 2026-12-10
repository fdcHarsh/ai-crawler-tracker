// Bot and AI crawler visits.
import { describe, expect, it } from "vitest";
import { CHECKED_FILTERS, UA_FILTERS, classify, fromOperator, inNets, isProbe, loadNets, parseNet } from "../src/classify";
import known from "../src/known-bots.json";
import { botTotals, collectBotVisits as collect, daysToRead, botPages, type BotsEnv } from "../src/collect";
import { parseSites } from "../src/config";
import { crawlerView, crawlersBody, crawlersCsv, windowOf } from "../src/dashboard";
import { sqliteD1 } from "./sqlite-d1";

// Two sites: one in the default token's account, one with its own token.
const SITES = parseSites([
  { host: "example.com", zone: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
  { host: "example.org", zone: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", token: "CF_TOKEN_ORG" },
]);
const collectBotVisits = (env: BotsEnv, db: D1Database, now: number, f?: typeof fetch) => collect(SITES, env, db, now, f);

const UA = {
  oaiSearch: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.4; +https://openai.com/searchbot",
  gptbot: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.3; +https://openai.com/gptbot",
  claudeUser: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)",
  meta: "Mozilla/5.0 (Windows NT 10.0) Chrome/145.0.0.0 Safari/537.36 (compatible; meta-webindexer/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler))",
  kimi: "Mozilla/5.0 (compatible; KimiBot/1.0)",
  tphoto: "tphotobot/0.1 (+https://crawler.estidraft.com/bot)",
  browser: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

describe("classify", () => {
  it("names crawlers by user agent, specific names first", () => {
    expect(classify(UA.oaiSearch)?.name).toBe("OAI-SearchBot");
    expect(classify(UA.gptbot)?.name).toBe("GPTBot");
    expect(classify(UA.claudeUser)).toMatchObject({ name: "Claude-User", operator: "Anthropic", kind: "ai-user" });
    expect(classify(UA.meta)).toMatchObject({ name: "Meta-WebIndexer", kind: "ai-search" });
    expect(classify(UA.tphoto)?.name).toBe("Other: tphotobot");
    expect(classify(UA.browser)).toBeNull();
    expect(classify("")).toBeNull();
  });

  it("does not name a bot from words in its contact link", () => {
    expect(classify("Mozilla/5.0 (compatible; Kaupr/1.0; +https://kaupr.com/about/crawler)")).toBeNull();
    expect(classify("SomeAgent/2.0 (respects robots.txt)")).toBeNull();
  });

  it("tells scanner probes from pages", () => {
    for (const p of ["/graphql", "/secrets.json", "/config/database.yml", "/.aws/credentials", "/.env", "/app/.env.production", "/settings%2F.env", "/wp-config.php.old", "/actuator/env", "/.git/HEAD", "/docker-compose.yaml", "/private_key.pem", "/keys/private-key", "/id_private_key.json"]) expect(isProbe(p), p).toBe(true);
    for (const p of ["/blog/how-to-use-supabase/", "/blog/graphql-vs-rest/", "/docs/credentials-and-secrets/", "/openapi.json", "/wp-json/wp/v2/posts", "/guides/firebase-hosting/", "/", "/blog/tax-update-october-2026/", "/services/transfer-pricing/", "/wp-content/uploads/2025/06/annual-report-2024.pdf", "/robots.txt", "/sitemap.xml", "/docs/private_key_rotation/", "/docs/private-key-handling"]) expect(isProbe(p), p).toBe(false);
  });

  it("stays quick on very long paths, and does not match at the cut", () => {
    const t0 = performance.now();
    for (const p of ["/" + ".env".repeat(4000) + "/", "/" + ".env.x".repeat(3000) + "/", "/" + "a".repeat(20_000) + ".env"]) isProbe(p);
    expect(performance.now() - t0).toBeLessThan(50);
    // Cut right after ".env": not a probe, because the path goes on.
    expect(isProbe("/" + "a".repeat(295) + ".env" + "-guide/")).toBe(false);
    expect(isProbe("/.env" + "/x".repeat(500))).toBe(true);
  });

  it("matches IPv4 and IPv6 ranges", () => {
    const nets = ["18.97.9.96/29", "2001:4860:4801:10::/64"].map((c) => parseNet(c)!);
    expect(inNets("18.97.9.99", nets)).toBe(true);
    expect(inNets("18.97.9.104", nets)).toBe(false);
    expect(inNets("2001:4860:4801:10::1a", nets)).toBe(true);
    expect(inNets("2001:4860:4801:11::1", nets)).toBe(false);
    expect(inNets("not an ip", nets)).toBe(false);
  });

  it("checks a visit against the operator's list, and says unknown when the list could not be read", () => {
    const bot = classify(UA.oaiSearch)!;
    const nets = new Map([["https://openai.com/searchbot.json", [parseNet("104.210.140.128/28")!]]]);
    expect(fromOperator(bot, "104.210.140.130", nets)).toBe(true);
    expect(fromOperator(bot, "1.2.3.4", nets)).toBe(false);
    expect(fromOperator(bot, "1.2.3.4", new Map([["https://openai.com/searchbot.json", null]]))).toBeNull();
    expect(fromOperator(classify(UA.kimi)!, "1.2.3.4", nets)).toBeNull();
  });
});

describe("Cloudflare filters", () => {
  it("ask for every known crawler, in the spellings its user agent uses", () => {
    const hit = (ua: string, filters: string[]) => filters.some((f) => ua.includes(f.slice(1, -1)));
    for (const b of known.bots) expect(hit(`Mozilla/5.0 (compatible; ${b.match}/1.0)`, UA_FILTERS), b.match).toBe(true);
    expect(hit("MistralAI-User/1.0", UA_FILTERS)).toBe(true);
    expect(hit("Mozilla/5.0 Gemini-Deep-Research", UA_FILTERS)).toBe(true);
    expect(hit("Mozilla/5.0 (compatible; ExampleCrawler/2)", UA_FILTERS)).toBe(true);
    expect(hit(UA.browser, UA_FILTERS)).toBe(false);
    for (const b of known.bots.filter((x) => "ips" in x)) expect(hit(`x ${b.match}/1`, CHECKED_FILTERS), b.match).toBe(true);
  });
});

describe("daysToRead", () => {
  it("lists the finished days Cloudflare still has, oldest first, once settled", () => {
    const days = daysToRead(Date.parse("2026-12-09T00:30:00Z"));
    expect(days[0]).toBe("2026-11-09");
    expect(days.at(-1)).toBe("2026-12-07"); // 8 Dec is read after 01:00 UTC
    expect(daysToRead(Date.parse("2026-12-09T01:30:00Z")).at(-1)).toBe("2026-12-08");
  });
});

// A stand-in for Cloudflare: the GraphQL answers by query shape, and the
// address lists.
function fakeCloudflare(log: string[] = []) {
  const plain = [
    { count: 40, dimensions: { userAgent: UA.meta, edgeResponseStatus: 200, clientRequestHTTPHost: "example.com", clientRequestPath: "/services/" } },
    { count: 10, dimensions: { userAgent: UA.kimi, edgeResponseStatus: 403, clientRequestHTTPHost: "example.com", clientRequestPath: "/.env" } },
    // Counted from the address query, not here.
    { count: 99, dimensions: { userAgent: UA.oaiSearch, edgeResponseStatus: 200, clientRequestHTTPHost: "example.com", clientRequestPath: "/" } },
  ];
  const checked = [
    { count: 20, dimensions: { userAgent: UA.oaiSearch, clientIP: "104.210.140.130", edgeResponseStatus: 200, clientRequestHTTPHost: "example.com", clientRequestPath: "/blog/a/" } },
    { count: 5, dimensions: { userAgent: UA.oaiSearch, clientIP: "104.210.140.131", edgeResponseStatus: 200, clientRequestHTTPHost: "example.com", clientRequestPath: "/_next/static/x.js" } },
    { count: 3, dimensions: { userAgent: UA.oaiSearch, clientIP: "9.9.9.9", edgeResponseStatus: 200, clientRequestHTTPHost: "example.com", clientRequestPath: "/" } },
    { count: 8, dimensions: { userAgent: UA.gptbot, clientIP: "132.196.86.5", edgeResponseStatus: 403, clientRequestHTTPHost: "example.com", clientRequestPath: "/", securityAction: "block" } },
    { count: 4, dimensions: { userAgent: UA.gptbot, clientIP: "132.196.86.6", edgeResponseStatus: 403, clientRequestHTTPHost: "example.com", clientRequestPath: "/members/" } },
  ];
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    log.push(url);
    if (url.endsWith("/searchbot.json")) return Response.json({ prefixes: [{ ipv4Prefix: "104.210.140.128/28" }] });
    if (url.endsWith("/gptbot.json")) return Response.json({ prefixes: [{ ipv4Prefix: "132.196.86.0/24" }] });
    if (url.includes("graphql")) {
      const body = JSON.parse(String(init?.body)) as { query: string };
      const groups = body.query.includes("clientIP") ? checked : plain;
      return Response.json({ data: { viewer: { zones: [{ httpRequestsAdaptiveGroups: groups }] } }, errors: null });
    }
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
}

describe("collectBotVisits", () => {
  const now = Date.parse("2026-12-09T03:00:00Z");

  it("skips a site without its key and reads the missing days of one with", async () => {
    const { d1 } = sqliteD1();
    const log: string[] = [];
    const r = await collectBotVisits({ CF_ANALYTICS_TOKEN: "t" }, d1, now, fakeCloudflare(log));
    expect(r.skipped).toEqual(["example.org (no CF_TOKEN_ORG)"]);
    expect(r.read).toEqual(["example.com 2026-11-09", "example.com 2026-11-10", "example.com 2026-11-11", "example.com 2026-11-12"]);
    // Next run carries on where this one stopped.
    const r2 = await collectBotVisits({ CF_ANALYTICS_TOKEN: "t" }, d1, now, fakeCloudflare());
    expect(r2.read[0]).toBe("example.com 2026-11-13");
  });

  it("counts real visits, pages read, blocks and fakes per crawler", async () => {
    const { d1 } = sqliteD1();
    await collectBotVisits({ CF_ANALYTICS_TOKEN: "t" }, d1, now, fakeCloudflare());
    const all = await botTotals(d1, "example.com", "2026-11-09", "2026-11-09", ["ai-search", "ai-user", "ai-training", "search", "seo", "preview", "other", "own"]);
    const by = Object.fromEntries(all.map((r) => [r.bot, r]));
    expect(by["OAI-SearchBot"]).toMatchObject({ real: 25, verified: 25, read: 25, fake: 3, checked: 1 });
    // A Cloudflare block and the site's own 403 are told apart.
    expect(by.GPTBot).toMatchObject({ real: 12, verified: 12, blocked: 8, denied: 4, fake: 0 });
    // No address list: counted, but unverified.
    expect(by["Meta-WebIndexer"]).toMatchObject({ real: 40, verified: 0, read: 40, checked: 0 });
    expect(by.KimiBot).toMatchObject({ real: 0, fake: 10 });
    const pages = await botPages(d1, "example.com", "2026-11-09", "2026-11-09", ["ai-search"], false);
    expect(pages.map((p) => p.path)).toEqual(["/services/", "/blog/a/"]);
  });

  it("gives each site its own calls, and leaves a day it cannot finish for the next run", async () => {
    const { d1 } = sqliteD1();
    const calls = { com: 0, ae: 0 };
    // Every example.com window is full; example.org is quiet.
    const full = Array.from({ length: 10_000 }, (_, i) => ({ count: 1, dimensions: { userAgent: UA.meta, edgeResponseStatus: 200, clientRequestHTTPHost: "example.com", clientRequestPath: `/p${i}` } }));
    const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).includes("graphql")) return new Response("nope", { status: 404 });
      const b = JSON.parse(String(init?.body)) as { variables: { zone: string } };
      const com = b.variables.zone === SITES[0].zone;
      calls[com ? "com" : "ae"]++;
      return Response.json({ data: { viewer: { zones: [{ httpRequestsAdaptiveGroups: com ? full : [] }] } }, errors: null });
    }) as typeof fetch;
    const r = await collectBotVisits({ CF_ANALYTICS_TOKEN: "t", CF_TOKEN_ORG: "t" }, d1, now, fake);
    expect(calls.com).toBeLessThanOrEqual(30);
    // The first example.com day is kept as counted low; the next waits for the next run.
    expect(r.read.filter((x) => x.startsWith("example.com"))).toEqual(["example.com 2026-11-09"]);
    expect(r.read.filter((x) => x.startsWith("example.org"))).toHaveLength(4);
    const short = await d1.prepare("SELECT truncated FROM bot_runs WHERE site = 'example.com'").all<{ truncated: number }>();
    expect(short.results.map((x) => x.truncated)).toEqual([1]);
  });

  it("does not mark a day done when Cloudflare leaves out the zone", async () => {
    const { d1 } = sqliteD1();
    const noZone = (async (input: RequestInfo | URL) =>
      String(input).includes("graphql") ? Response.json({ data: { viewer: { zones: [] } }, errors: null }) : new Response("nope", { status: 404 })) as typeof fetch;
    await expect(collectBotVisits({ CF_ANALYTICS_TOKEN: "t" }, d1, now, noZone)).rejects.toThrow(/no answer for this site's zone/);
    const runs = await d1.prepare("SELECT COUNT(*) AS n FROM bot_runs").first<{ n: number }>();
    expect(runs?.n).toBe(0);
  });

  it("does not call a crawler address checked when its list could not be read", async () => {
    const { d1 } = sqliteD1();
    const base = fakeCloudflare();
    const noGptList = (async (input: RequestInfo | URL, init?: RequestInit) => (String(input).endsWith("/gptbot.json") ? new Response("down", { status: 503 }) : base(input, init))) as typeof fetch;
    await collectBotVisits({ CF_ANALYTICS_TOKEN: "t" }, d1, now, noGptList);
    const all = await botTotals(d1, "example.com", "2026-11-09", "2026-11-09", ["ai-search", "ai-training"]);
    const by = Object.fromEntries(all.map((r) => [r.bot, r]));
    expect(by.GPTBot).toMatchObject({ real: 12, verified: 0, checked: 0 });
    // A later day with the list read does not hide the unchecked one.
    await collectBotVisits({ CF_ANALYTICS_TOKEN: "t" }, d1, now, base);
    const two = await botTotals(d1, "example.com", "2026-11-09", "2026-11-13", ["ai-training"]);
    expect(two.find((r) => r.bot === "GPTBot")).toMatchObject({ checked: 0 });
    expect(by["OAI-SearchBot"]).toMatchObject({ checked: 1 });
  });

  it("keeps reading one site when the other's key fails, and reports the failure", async () => {
    const { d1 } = sqliteD1();
    const base = fakeCloudflare();
    const comDown = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("authorization");
      if (String(input).includes("graphql") && auth === "Bearer ae") return Response.json({ data: null, errors: [{ message: "Authentication error" }] }, { status: 403 });
      return base(input, init);
    }) as typeof fetch;
    // The example.com key fails; example.org is still read.
    await expect(collectBotVisits({ CF_ANALYTICS_TOKEN: "ae", CF_TOKEN_ORG: "t" }, d1, now, comDown)).rejects.toThrow(/example\.com: .*Authentication error/);
    const ae = await botTotals(d1, "example.org", "2026-11-09", "2026-11-09", ["ai-search"]);
    expect(ae.length).toBeGreaterThan(0);
  });

  it("renders the dashboard and its CSV", async () => {
    const { d1 } = sqliteD1();
    await collectBotVisits({ CF_ANALYTICS_TOKEN: "t" }, d1, now, fakeCloudflare());
    const v = crawlerView(new URL("https://tracker.example.net/?site=example.org&days=30"), ["example.com"]);
    expect(v).toMatchObject({ site: "example.com", days: 30, group: "ai" });
    const body = (await crawlersBody(d1, v, true, now)).value;
    expect(body).toContain("Bots and AI Crawlers");
    expect(body).toContain("OAI-SearchBot");
    expect(body).toContain("/blog/a/");
    expect(body).not.toContain("<script");
    const off = (await crawlersBody(d1, { ...v, site: "example.org", sites: SITES.map((s) => s.site) }, false, now)).value;
    expect(off).toContain("Not collecting for example.org yet");
    const csv = await crawlersCsv(d1, v, now);
    expect(csv[0][0]).toBe("Day (UTC)");
    expect(csv.length).toBeGreaterThan(1);
    // The CSV holds only the chosen group's crawlers.
    expect(csv.slice(1).map((r) => r[1])).not.toContain("Other: tphotobot");
    expect(new Set(csv.slice(1).map((r) => r[3]))).not.toContain("Search engine");
  });

  it("reads a busy day again in smaller windows and says when an hour is still too full", async () => {
    const { d1 } = sqliteD1();
    const windows: string[] = [];
    const full = Array.from({ length: 10_000 }, (_, i) => ({ count: 1, dimensions: { userAgent: UA.meta, edgeResponseStatus: 200, clientRequestHTTPHost: "example.com", clientRequestPath: `/p${i}` } }));
    const one = [{ count: 2, dimensions: { userAgent: UA.meta, edgeResponseStatus: 200, clientRequestHTTPHost: "example.com", clientRequestPath: "/one" } }];
    const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).includes("graphql")) return new Response("nope", { status: 404 });
      const b = JSON.parse(String(init?.body)) as { query: string; variables: { filter: { datetime_geq: string; datetime_lt: string } } };
      const f = b.variables.filter;
      const hours = (Date.parse(f.datetime_lt) - Date.parse(f.datetime_geq)) / 3_600_000;
      if (!b.query.includes("clientIP")) windows.push(`${f.datetime_geq.slice(0, 13)}+${hours}`);
      // The day's first hour is always full; any longer window that holds it is too.
      const groups = b.query.includes("clientIP") ? [] : f.datetime_geq.endsWith("T00:00:00Z") ? full : one;
      return Response.json({ data: { viewer: { zones: [{ httpRequestsAdaptiveGroups: groups }] } }, errors: null });
    }) as typeof fetch;
    const now = Date.parse("2026-12-09T03:00:00Z");
    const r = await collectBotVisits({ CF_ANALYTICS_TOKEN: "t" }, d1, now, fake);
    // 12 calls a day: two fit in a run's 30, the third waits for the next.
    expect(r.read).toEqual(["example.com 2026-11-09", "example.com 2026-11-10"]);
    expect(windows.slice(0, 7)).toEqual(["2026-11-09T00+24", "2026-11-09T00+12", "2026-11-09T00+6", "2026-11-09T00+3", "2026-11-09T00+2", "2026-11-09T00+1", "2026-11-09T01+1"]);
    const day = await botTotals(d1, "example.com", "2026-11-09", "2026-11-09", ["ai-search"]);
    // The full hour, plus 2 for each of the other five windows.
    expect(day[0].real).toBe(10_000 + 2 * 5);
    const v = crawlerView(new URL("https://tracker.example.net/?days=30"), ["example.com"]);
    const body = (await crawlersBody(d1, v, true, now)).value;
    expect(body).toContain("those days are counted low");
    expect(body).toContain("(9 Nov, 10 Nov)");
  });

  it("names only the crawlers that were refused a blocked page, and only readers for a read one", async () => {
    const { d1, db } = sqliteD1();
    await botPages(d1, "example.com", "2026-11-09", "2026-11-09", ["ai-search"], true);
    db.exec("INSERT INTO bot_runs (site, day, at, groups, truncated) VALUES ('example.com', '2026-11-09', 0, 1, 0)");
    const ins = db.prepare("INSERT INTO bot_pages (site, day, bot, kind, path, read, blocked, other) VALUES (?, '2026-11-09', ?, 'ai-search', '/p/', ?, ?, 0)");
    ins.run("example.com", "OAI-SearchBot", 5, 0);
    ins.run("example.com", "PerplexityBot", 0, 3);
    const [blocked] = await botPages(d1, "example.com", "2026-11-09", "2026-11-09", ["ai-search"], true);
    expect(blocked).toMatchObject({ path: "/p/", blocked: 3, bots: "PerplexityBot" });
    const [read] = await botPages(d1, "example.com", "2026-11-09", "2026-11-09", ["ai-search"], false);
    expect(read).toMatchObject({ path: "/p/", read: 5, bots: "OAI-SearchBot" });
  });

  it("windows are whole UTC days ending yesterday", () => {
    expect(windowOf(7, Date.parse("2026-12-09T10:00:00Z"))).toEqual({ from: "2026-12-02", to: "2026-12-08", prevFrom: "2026-11-25", prevTo: "2026-12-01" });
  });

  it("loads literal ranges without fetching", async () => {
    const nets = await loadNets(["160.79.104.0/21"], (() => { throw new Error("no fetch"); }) as unknown as typeof fetch);
    expect(nets.get("160.79.104.0/21")?.length).toBe(1);
  });
});
