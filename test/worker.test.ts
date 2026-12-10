// The Worker's settings, password and pages.
import { describe, expect, it } from "vitest";
import { parseSites } from "../src/config";
import { csvCell, guard, handle, type Env } from "../src/index";
import { sqliteD1 } from "./sqlite-d1";

const SITES = [{ host: "example.com", zone: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }];
const basic = (pw: string) => ({ authorization: `Basic ${btoa(`any:${pw}`)}` });
const env = (more: Partial<Env> = {}): Env => ({ DB: sqliteD1().d1, SITES, DASHBOARD_PASSWORD: "s3cret pass", CF_ANALYTICS_TOKEN: "t", ...more });

describe("parseSites", () => {
  it("reads a list or its JSON, with the default token name", () => {
    expect(parseSites(SITES)).toEqual([{ site: "example.com", zone: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", token: "CF_ANALYTICS_TOKEN", hosts: null }]);
    expect(parseSites(JSON.stringify([{ host: "Example.ORG", zone: "B".repeat(32), token: "OTHER", hosts: ["Example.org", "www.example.org"] }]))).toEqual([{ site: "example.org", zone: "b".repeat(32), token: "OTHER", hosts: ["example.org", "www.example.org"] }]);
  });

  it("refuses settings that cannot work", () => {
    expect(() => parseSites([])).toThrow(/at least one site/);
    expect(() => parseSites("nope")).toThrow(/not valid JSON/);
    expect(() => parseSites([{ host: "example.com", zone: "123" }])).toThrow(/32 character id/);
    expect(() => parseSites([{ host: "https://example.com/", zone: "a".repeat(32) }])).toThrow(/host name/);
    expect(() => parseSites([{ host: "example.com", zone: "a".repeat(32), token: "bad name" }])).toThrow(/Worker secret/);
    expect(() => parseSites([...SITES, ...SITES])).toThrow(/twice/);
    // Two sites on one zone must split its hosts between them.
    const z = "c".repeat(32);
    expect(() => parseSites([{ host: "a.example.com", zone: z }, { host: "b.example.com", zone: z }])).toThrow(/share a zone/);
    expect(() => parseSites([{ host: "a.example.com", zone: z, hosts: ["a.example.com"] }, { host: "b.example.com", zone: z, hosts: ["a.example.com"] }])).toThrow(/both list/);
    expect(parseSites([{ host: "a.example.com", zone: z, hosts: ["a.example.com"] }, { host: "b.example.com", zone: z, hosts: ["b.example.com"] }])).toHaveLength(2);
  });
});

describe("guard", () => {
  const req = (headers: Record<string, string> = {}) => new Request("https://tracker.example.net/", { headers });

  it("asks for the password, and lets the right one in", async () => {
    expect((await guard(req(), env()))?.status).toBe(401);
    expect((await guard(req(basic("wrong")), env()))?.status).toBe(401);
    expect((await guard(req({ authorization: "Basic !!!" }), env()))?.status).toBe(401);
    expect(await guard(req(basic("s3cret pass")), env())).toBeNull();
  });

  it("stays locked with no sign-in set, and no longer accepts DASHBOARD_PUBLIC", async () => {
    expect((await guard(req(), env({ DASHBOARD_PASSWORD: undefined })))?.status).toBe(503);
    const res = await guard(req(), env({ DASHBOARD_PASSWORD: undefined, DASHBOARD_PUBLIC: "true" }));
    expect(res?.status).toBe(503);
    expect(await res!.text()).toContain("no longer supported");
  });

  it("slows password guessing when a rate limiter is bound", async () => {
    let n = 0;
    const AUTH_LIMITER = { limit: async () => ({ success: ++n <= 2 }) } as unknown as RateLimit;
    expect((await guard(req(basic("wrong")), env({ AUTH_LIMITER })))?.status).toBe(401);
    expect((await guard(req(basic("wrong")), env({ AUTH_LIMITER })))?.status).toBe(401);
    expect((await guard(req(basic("s3cret pass")), env({ AUTH_LIMITER })))?.status).toBe(429);
  });
});

describe("handle", () => {
  it("serves the dashboard with strict headers", async () => {
    const res = await handle(new Request("https://tracker.example.net/?days=7", { headers: basic("s3cret pass") }), env());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const body = await res.text();
    expect(body).toContain("Bots and AI Crawlers");
    expect(body).toContain("Collecting has started");
    expect(body).not.toContain("<script");
  });

  it("serves the CSV and refuses other paths and methods", async () => {
    const csv = await handle(new Request("https://tracker.example.net/export.csv", { headers: basic("s3cret pass") }), env());
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect((await csv.text()).startsWith("Day (UTC),Crawler")).toBe(true);
    expect((await handle(new Request("https://tracker.example.net/.env"), env())).status).toBe(404);
    expect((await handle(new Request("https://tracker.example.net/", { method: "POST" }), env())).status).toBe(405);
  });

  it("explains a settings mistake", async () => {
    const res = await handle(new Request("https://tracker.example.net/", { headers: basic("s3cret pass") }), env({ SITES: "[]" }));
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("SITES must list");
  });
});

describe("csvCell", () => {
  it("quotes and defuses formulas", () => {
    expect(csvCell("GPTBot")).toBe("GPTBot");
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell(12)).toBe("12");
  });
});
