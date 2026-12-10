// Renders the dashboard with made-up sample data to docs/demo.html, for the
// README screenshot: npm run demo
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { handle } from "../src/index";
import { sqliteD1 } from "../test/sqlite-d1";

const { d1, db } = sqliteD1();
db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));

const now = Date.parse("2026-12-10T12:00:00Z");
const DAY = 86_400_000;
const site = "example.com";
// name, operator, kind, checked, visits per day, share blocked, fakes per day
const bots: [string, string, string, number, number, number, number][] = [
  ["OAI-SearchBot", "OpenAI", "ai-search", 1, 210, 0, 6],
  ["Meta-WebIndexer", "Meta", "ai-search", 0, 160, 0, 0],
  ["Claude-SearchBot", "Anthropic", "ai-search", 1, 48, 0, 2],
  ["ChatGPT-User", "OpenAI", "ai-user", 1, 31, 0, 4],
  ["PerplexityBot", "Perplexity", "ai-search", 1, 22, 0.3, 9],
  ["Claude-User", "Anthropic", "ai-user", 1, 14, 0, 0],
  ["Amzn-SearchBot", "Amazon", "ai-search", 0, 12, 0, 0],
  ["GPTBot", "OpenAI", "ai-training", 1, 9, 1, 15],
  ["Amazonbot", "Amazon", "ai-search", 0, 4, 0, 1],
  ["ClaudeBot", "Anthropic", "ai-training", 1, 6, 1, 0],
  ["Perplexity-User", "Perplexity", "ai-user", 1, 5, 0, 3],
  ["KimiBot", "Moonshot AI", "ai-search", 0, 0, 0, 22],
];
const pages = ["/", "/pricing/", "/blog/how-to-choose-a-plan/", "/docs/getting-started/", "/blog/2026-product-update/", "/about/", "/docs/api/", "/contact/"];
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

for (let i = 60; i >= 1; i--) {
  // One day the Worker missed: shown as a gap, not as zero.
  if (i === 12) continue;
  const day = new Date(Math.floor(now / DAY) * DAY - i * DAY).toISOString().slice(0, 10);
  const grow = 0.6 + (60 - i) / 75;
  for (const [name, operator, kind, checked, perDay, blockedShare, fakes] of bots) {
    const real = Math.round(perDay * grow * (0.7 + rnd() * 0.6));
    const blocked = Math.round(real * blockedShare);
    const denied = Math.round((real - blocked) * 0.01);
    const redirected = Math.round((real - blocked) * 0.05);
    const notFound = Math.round((real - blocked) * 0.02);
    const read = real - blocked - denied - redirected - notFound;
    const fake = Math.round(fakes * (0.5 + rnd()));
    if (!real && !fake) continue;
    db.prepare("INSERT INTO bot_daily (site, day, bot, operator, kind, checked, requests, real, read, blocked, redirected, not_found, fake, verified, denied) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(site, day, name, operator, kind, checked, real + fake, real, read, blocked, redirected, notFound, fake, checked ? real : 0, denied);
    let left = read;
    pages.forEach((p, j) => {
      const n = j === pages.length - 1 ? left : Math.round(left * 0.35);
      left -= n;
      if (n > 0) db.prepare("INSERT INTO bot_pages VALUES (?,?,?,?,?,?,?,?)").run(site, day, name, kind, p, n, 0, 0);
    });
    if (blocked) db.prepare("INSERT OR REPLACE INTO bot_pages VALUES (?,?,?,?,?,?,?,?)").run(site, day, name, kind, pages[(i % 3) + 1], 0, blocked, 0);
  }
  db.prepare("INSERT INTO bot_runs (site, day, at, groups, truncated) VALUES (?,?,?,?,?)").run(site, day, now, 400, 0);
}

const env = { DB: d1, SITES: [{ host: site, zone: "0".repeat(32) }, { host: "example.org", zone: "1".repeat(32) }], DASHBOARD_PASSWORD: "demo", CF_ANALYTICS_TOKEN: "sample" };
const res = await handle(new Request("https://tracker.example.net/?days=30&group=ai", { headers: { authorization: `Basic ${btoa("demo:demo")}` } }), env, now);
mkdirSync(new URL("../docs/", import.meta.url), { recursive: true });
writeFileSync(new URL("../docs/demo.html", import.meta.url), await res.text());
console.log("wrote docs/demo.html");
