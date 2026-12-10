# ai-crawler-tracker

[![CI](https://github.com/fdcHarsh/ai-crawler-tracker/actions/workflows/ci.yml/badge.svg)](https://github.com/fdcHarsh/ai-crawler-tracker/actions/workflows/ci.yml)

**Status: experimental (0.x).** The counts are useful for trends and for spotting crawlers your security rules turn away. Read [what the numbers mean](#what-the-numbers-mean) and [limitations](#limitations) before acting on them.

See which AI crawlers read your website, which pages they read, which ones are stopped before they get there, and which "AI crawlers" are really scanners using a borrowed name.

It runs as one small Cloudflare Worker in your own account. Every hour it reads your sites' bot traffic from Cloudflare's analytics, names the crawler behind each request, checks it against the addresses its operator publishes, and keeps a daily tally in D1. A dashboard shows the result, and a CSV export gives you the raw days.

![The dashboard, with sample data](docs/screenshot.png)

*Sample data. Dark mode and phones are supported: [dark](docs/screenshot-dark.png), [phone](docs/screenshot-phone.png).*

## Why

AI search and assistants (ChatGPT search, Claude, Perplexity, Meta, Amazon and others) find and quote websites through their own crawlers. Page-tag analytics never see them, because crawlers do not run JavaScript. Cloudflare sees them, and its [AI Crawl Control](https://developers.cloudflare.com/ai-crawl-control/) shows AI crawler activity in the Cloudflare dashboard. This project is for when you also want:

- **Your own history**, kept in your D1 database for as long as you choose, beyond the period Cloudflare's analytics cover on your plan.
- **Several sites, and several Cloudflare accounts, in one place**, each with its own read-only token.
- **Independent address checks** against each operator's published list, with visits labelled verified, unverified or suspicious.
- **Your own crawler list and rules**, in one JSON file, and the source to change.
- **Pages per crawler**: which pages each kind of crawler reads, and which are stopped.

## What the numbers mean

Every request under a crawler's name is one of:

| Label | Meaning |
| --- | --- |
| **Verified** | Came from the addresses the crawler's operator publishes (OpenAI, Anthropic, Perplexity, Google, Microsoft, Apple). |
| **Unverified** | The operator publishes no address list (Meta, Amazon and others), or the list could not be read that day. The name is taken on trust. |
| **Suspicious** | Used a verifiable crawler's name from somewhere else, or asked for scanner paths such as `/.env` under a name that cannot be verified. |

**Visits** are verified plus unverified. Each visit's answer is counted as:

| Label | Meaning |
| --- | --- |
| **Successful requests** | 2xx or 304, for pages, images, scripts and styles alike. The dashboard also says how many of them were pages. A page that answers 200 with an error or login screen still counts as successful. |
| **Stopped by Cloudflare** | A Cloudflare security rule blocked the request or showed a challenge (Cloudflare's `securityAction`). Crawlers cannot pass challenges. |
| **Refused by site** | 401 or 403 that did not come from a Cloudflare rule: your server, application or another firewall. |
| **Redirected**, **Not found** | 3xx, and 404 or 410. |

**Change** against the period before is the average per collected day, and is shown only when both periods were read in full on at least 80% of their days. Days counted low, or still holding figures from before an upgrade, do not count toward that. Days not collected show as gaps in the chart, never as zero.

### What a crawler visit does not tell you

A crawler reading a page does not show that the page was indexed by an AI product, used in an answer, cited, or used for training. Googlebot serves both classic search and Google's AI features, and Google-Extended is a robots.txt control, not a separate crawler, so Google's AI use cannot be seen here at all. Treat crawler visits as a sign that a page can be found, not as AI visibility.

Counts are Cloudflare's estimates from sampled requests. Small numbers are rough, and the same query can give slightly different counts.

## How it works

```
Cloudflare GraphQL analytics ──(hourly cron)──> Worker ──> D1 (bot_daily, bot_pages, bot_runs)
                                                   └──> dashboard  /  export.csv
```

- **Two queries per day per site.** One asks for every request whose user agent matches a known crawler or a generic bot word (`bot`, `crawl`, `spider`, `indexer`, `fetcher`). The second asks again, with client IPs, for the crawlers whose operators publish address lists, so each visit can be checked. IPs are used in memory and never stored.
- **Crawler list.** [`src/known-bots.json`](src/known-bots.json) holds about 80 crawlers with their operator, kind and address lists, plus the scanner path rules. First match wins. Add your own; entries with kind `own` (your own tools) are left out of every count. Unknown bots are counted as `Other: <name>`, at most 50 names a day.
- **Busy days.** Cloudflare returns at most 10,000 groups per answer. A full answer is asked again in halves, down to one hour. If an hour is still full, the day is kept and marked "counted low" on the dashboard. A day cut short because the run's calls ran out is also marked counted low, and read again later while Cloudflare still has it; it is replaced only by a full read.
- **Catching up.** The tracker remembers which days it has read. On first deploy it backfills the last 30 days, a few days per site per hour, and it catches up after an outage while Cloudflare still has the data. All sites share one budget of Cloudflare calls per run (`MAX_ANALYTICS_CALLS_PER_RUN`), split equally and never exceeded. A day needs at least two calls, so with more sites than the budget gives two calls each, the rest wait for a later run; each run starts where the last one stopped.
- **Failures.** A site whose token fails does not stop the others. The run is marked failed in the Worker logs, and the day is read again next hour.

## Setup

You need a Cloudflare account with your site(s) on it, Node.js 22.5 or later, and about 15 minutes.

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

   The tables are created (and upgraded) on first use. An upgrade deletes nothing: days that need new figures are read again from Cloudflare and keep their old ones until then. [`schema.sql`](schema.sql) has them if you prefer to create them yourself.

3. **List your sites** in `wrangler.jsonc` under `vars.SITES`. The zone id is on each site's Overview page in the Cloudflare dashboard (right-hand column, "Zone ID").

   ```jsonc
   "SITES": [
     { "host": "example.com", "zone": "0123456789abcdef0123456789abcdef" },
     { "host": "example.org", "zone": "fedcba9876543210fedcba9876543210", "token": "CF_TOKEN_EXAMPLE_ORG" },
     { "host": "shop.example.net", "zone": "00112233445566778899aabbccddeeff", "hosts": ["shop.example.net"] }
   ]
   ```

   - `token` (optional) names the secret holding that site's API token. It defaults to `CF_ANALYTICS_TOKEN`, so one token can cover every site it can read. Give a site its own token when it is in another Cloudflare account.
   - `hosts` (optional) counts only those host names in the zone. Without it, every host in the zone counts as the site. Two sites on the same zone must each list their own hosts.

4. **Create a read-only API token.** In the Cloudflare dashboard go to *My Profile, API Tokens, Create Token, Create Custom Token*:
   - Permissions: **Zone, Analytics, Read**
   - Zone Resources: **Include, Specific zone**, your site (add each site this token should cover)

   Nothing else. The token cannot change anything.

5. **Choose a sign-in** (see [Protecting the dashboard](#protecting-the-dashboard)) and set the secrets.

   ```sh
   npx wrangler secret put CF_ANALYTICS_TOKEN      # the token from step 4
   npx wrangler secret put DASHBOARD_PASSWORD      # for password sign-in
   # and one per extra token named in SITES, e.g.
   # npx wrangler secret put CF_TOKEN_EXAMPLE_ORG
   ```

6. **Deploy.**

   ```sh
   npm run deploy
   ```

   Open the Worker's URL and sign in. The dashboard says "Collecting has started" at first; the last 30 days fill in over the next few hours.

### Workers plan

The default limits suit the **Workers Paid** plan. On the **Free** plan a cron run gets 10 ms of CPU time and 50 outside requests, which a busy site's backfill can exceed: the run is then cut short and the day is read again next hour. On Free, track one quiet site and lower the limits in `wrangler.jsonc`:

```jsonc
"MAX_ANALYTICS_CALLS_PER_RUN": "8",
"DAYS_PER_RUN": "1",
"PAGES_PER_CRAWLER": "50"
```

Check the Worker's logs after the first few runs. See Cloudflare's [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [D1 limits](https://developers.cloudflare.com/d1/platform/limits/).

### Protecting the dashboard

Pick one:

- **Cloudflare Access (recommended).** Put an [Access application](https://developers.cloudflare.com/cloudflare-one/applications/) in front of the Worker, then set `ACCESS_TEAM_DOMAIN` (for example `yourteam.cloudflareaccess.com`) and `ACCESS_AUD` (the application's Audience tag, on its Overview page) in `wrangler.jsonc`. The Worker checks the Access token on every request (signature, issuer, audience and expiry), so a Worker address that Access does not cover, such as workers.dev or a preview URL, stays closed.
- **Password.** Set the `DASHBOARD_PASSWORD` secret and sign in with any user name. Use a long random password.

Either way, the `AUTH_LIMITER` binding in `wrangler.jsonc` limits requests that sign in (with a password or an Access token) to 60 a minute per address. Every dashboard page view and CSV download carries the sign-in, so they count too: 60 leaves room for clicking around while still slowing password guessing. Raise its `limit` if several people share one address. Access keys are read again for an unknown key id at most once a minute in each Worker isolate, so made-up tokens cannot make the Worker fetch them over and over.

With neither set, the dashboard stays locked. The page has no scripts and loads nothing from elsewhere, and its Content-Security-Policy forbids both. It is marked `noindex`.

### Running it locally

```sh
cp .dev.vars.example .dev.vars   # fill in the token and a password
npm run dev                      # then open http://localhost:8787
curl "http://localhost:8787/__scheduled?cron=7+*+*+*+*"   # run one collection now
```

## One-off reports without the Worker

`tools/` has the same rules in plain Python (no dependencies), for a quick look or a monthly report straight from Cloudflare (last 30 days only). It does not split busy hours like the Worker does, and warns when an answer hits Cloudflare's row limit.

```sh
CF_TOKEN=<read-only token> python3 tools/pull.py --zone <zone id> --site example.com --days 30 --out bots.json
python3 tools/summary.py bots.json --kind ai
```

Both read the same `src/known-bots.json`.

## Customizing

- **Add a crawler:** add a line to `src/known-bots.json`, more specific names above more general ones. If its operator publishes an address list in the common `{"prefixes": [{"ipv4Prefix": ...}]}` format, put the URL under `ips`; literal CIDR ranges work too.
- **Scanner paths:** the `probes` list in the same file. Each is a regular expression matched against the path. Keep them narrow: file names and endpoints, not words that can appear in page addresses. They apply only to crawlers that cannot be verified by address.
- **Retention:** `PAGES_KEEP_DAYS` (default 400) for page lists; daily totals are kept until you delete them. See [PRIVACY.md](PRIVACY.md).

## Limitations

- Cloudflare only: the data comes from Cloudflare's zone analytics.
- Crawlers whose operators publish no address list can only be unverified, never verified.
- Address checks use today's published lists, also for the backfilled days of the last month. Operators change their ranges rarely, but it can happen.
- A day whose busiest hour has more than 10,000 different requests is counted low, and marked so.
- If a run takes longer than an hour (unlikely), two runs can read the same day; the later one wins.
- No sampling confidence intervals yet.

## Privacy and security

No telemetry, no third-party scripts, no IP addresses stored. Paths of bot requests are stored for `PAGES_KEEP_DAYS`. Details in [PRIVACY.md](PRIVACY.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Development

```sh
npm run check                # typecheck and tests (Node's built-in SQLite stands in for D1)
python3 test/test_tools.py   # the Python tools
npm run demo                 # renders docs/demo.html with sample data, for the screenshots
```

Contributions: see [CONTRIBUTING.md](CONTRIBUTING.md). Changes: [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
