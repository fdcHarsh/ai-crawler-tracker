# ai-crawler-tracker

[![CI](https://github.com/fdcHarsh/ai-crawler-tracker/actions/workflows/ci.yml/badge.svg)](https://github.com/fdcHarsh/ai-crawler-tracker/actions/workflows/ci.yml)

See which AI crawlers read your website, which pages they read, which ones your firewall turns away, and which "AI crawlers" are really scanners wearing a borrowed name.

It runs as one small Cloudflare Worker on your own account. Every hour it reads your sites' traffic from Cloudflare's analytics, names the crawler behind each request, checks it against the addresses its company publishes, and keeps a daily tally in D1. A dashboard shows the result, and a CSV export gives you the raw days.

![The dashboard, with sample data](docs/screenshot.png)

*Sample data. Dark mode and phones are supported: [dark](docs/screenshot-dark.png), [phone](docs/screenshot-phone.png).*

## Why

AI search and assistants (ChatGPT search, Claude, Perplexity, Meta, Amazon and others) now find and quote websites through their own crawlers. Your normal analytics never see them, because crawlers do not run JavaScript. Cloudflare does see them, but it keeps request-level analytics for only about a month, does not tell you which visits are real, and does not show you which pages each crawler reads.

This tracker answers:

- **Who is reading the site?** Visits per crawler and per day, grouped as AI search, AI assistant fetching a page for a person, AI training, search engines, SEO tools and link previews.
- **What are they reading?** The pages each group reads most.
- **What are they refused?** Requests answered 403, usually Cloudflare's bot rules blocking a crawler you may actually want (a common surprise).
- **Which are fake?** Many scanners call themselves GPTBot or PerplexityBot. Where the operator publishes its crawler addresses (OpenAI, Anthropic, Perplexity, Google, Microsoft, Apple), a visit from anywhere else is counted as a fake. Requests for secret files such as `/.env` are counted as fakes whatever name they use.
- **What changed?** Each number is compared with the period before.

Data is kept for as long as you like (page-level detail for 13 months), so you build up history Cloudflare does not keep.

## How it works

```
Cloudflare GraphQL analytics ──(hourly cron)──> Worker ──> D1 (bot_daily, bot_pages, bot_runs)
                                                   └──> dashboard  /  export.csv
```

- **Two queries per day per site.** One asks for every request whose user agent matches a known crawler or a generic bot word (`bot`, `crawl`, `spider`, `indexer`, `fetcher`). The second asks again, with client IPs, for the crawlers whose operators publish address lists, so each visit can be checked.
- **Crawler list.** [`src/known-bots.json`](src/known-bots.json) holds about 80 crawlers with their operator, kind and address lists. First match wins. Add your own; entries with kind `own` (your own tools) are left out of every count. Unknown bots are still counted as `Other: <name>`.
- **Busy days.** Cloudflare returns at most 10,000 groups per answer. A full answer is asked again in halves, down to one hour. If an hour is still full, the day is kept and marked "counted low" on the dashboard.
- **Catching up.** The tracker remembers which days it has read. On first deploy it backfills the last 30 days, four days per site per hour, and it catches up after any outage while Cloudflare still has the data. Each site gets its own budget of Cloudflare calls per run, so one busy site cannot starve another.
- **Failures.** A site whose token fails does not stop the others. The run is marked failed in the Worker logs, and the day is read again next hour.

Counts are Cloudflare's estimates from sampled requests, so very small numbers are rough.

## Setup

You need a Cloudflare account with your site(s) on it (the Free plan works), Node.js 22.5 or later, and about 15 minutes.

1. **Get the code.**

   ```sh
   git clone https://github.com/fdcHarsh/ai-crawler-tracker.git
   cd ai-crawler-tracker
   npm install
   npx wrangler login
   ```

2. **Create the database** and paste the `database_id` it prints into `wrangler.jsonc`:

   ```sh
   npx wrangler d1 create ai-crawler-tracker
   ```

   The tables are created on first use. [`schema.sql`](schema.sql) has them if you prefer to create them yourself.

3. **List your sites** in `wrangler.jsonc` under `vars.SITES`. The zone id is on each site's Overview page in the Cloudflare dashboard (right-hand column, "Zone ID").

   ```jsonc
   "SITES": [
     { "host": "example.com", "zone": "0123456789abcdef0123456789abcdef" },
     { "host": "example.org", "zone": "fedcba9876543210fedcba9876543210", "token": "CF_TOKEN_EXAMPLE_ORG" }
   ]
   ```

   `token` is optional. It names the secret holding that site's API token and defaults to `CF_ANALYTICS_TOKEN`, so one token can cover every site it can read. Give a site its own token when it is in another Cloudflare account.

4. **Create a read-only API token.** In the Cloudflare dashboard go to *My Profile, API Tokens, Create Token, Create Custom Token*:
   - Permissions: **Zone, Analytics, Read**
   - Zone Resources: **Include, Specific zone**, your site (add each site this token should cover)

   Nothing else. The token cannot change anything.

5. **Set the secrets.**

   ```sh
   npx wrangler secret put CF_ANALYTICS_TOKEN      # the token from step 4
   npx wrangler secret put DASHBOARD_PASSWORD      # a long password for the dashboard
   # and one per extra token named in SITES, e.g.
   # npx wrangler secret put CF_TOKEN_EXAMPLE_ORG
   ```

6. **Deploy.**

   ```sh
   npm run deploy
   ```

   Open the Worker's URL, sign in with any user name and the password. The dashboard says "Collecting has started" at first; the last 30 days fill in over the next few hours.

### Protecting the dashboard

By default the dashboard uses HTTP Basic sign-in with `DASHBOARD_PASSWORD`, and stays locked if that secret is missing. If you would rather put [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/applications/) in front of the Worker, leave the password unset and set the variable `DASHBOARD_PUBLIC` to `"true"`. Do not set `DASHBOARD_PUBLIC` without something else guarding the Worker.

The page has no scripts and loads nothing from elsewhere, and its Content-Security-Policy forbids both. It is marked `noindex`.

### Running it locally

```sh
cp .dev.vars.example .dev.vars   # fill in the token and a password
npm run dev                      # then open http://localhost:8787
curl "http://localhost:8787/__scheduled?cron=7+*+*+*+*"   # run one collection now
```

## One-off reports without the Worker

`tools/` has the same logic in plain Python (no dependencies), for a quick look or a monthly report straight from Cloudflare (last 30 days only):

```sh
CF_TOKEN=<read-only token> python3 tools/pull.py --zone <zone id> --site example.com --days 30 --out bots.json
python3 tools/summary.py bots.json --kind ai
```

Both read the same `src/known-bots.json`.

## Customizing

- **Add a crawler:** add a line to `src/known-bots.json`, more specific names above more general ones. If its operator publishes an address list in the common `{"prefixes": [{"ipv4Prefix": ...}]}` format, put the URL under `ips`; literal CIDR ranges work too.
- **Scanner paths:** the `PROBE` pattern in `src/classify.ts` lists the paths only scanners ask for. It includes WordPress paths such as `/wp-admin`; remove those if your site is WordPress and you want crawler visits there counted.

## Limitations

- Cloudflare only: the data comes from Cloudflare's zone analytics.
- Crawlers whose operators publish no address list (Meta, Amazon and others) cannot be checked, so only scanner-style requests under their names count as fake. The dashboard marks them "not address checked".
- On the Free plan, Cloudflare's own `verifiedBotCategory` field is often empty even for verified crawlers, which is why the tracker does its own address checks.
- Counts are sampled estimates. They are good for trends and comparisons, not for billing.

## Development

```sh
npm run check   # typecheck and tests (Node's built-in SQLite stands in for D1)
npm run demo    # renders docs/demo.html with sample data, for the screenshots
```

## License

[MIT](LICENSE)
