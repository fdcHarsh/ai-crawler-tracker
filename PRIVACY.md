# Privacy

The tracker runs entirely in your own Cloudflare account. It sends nothing to the authors or to any third party, and the dashboard loads no outside scripts, fonts or analytics.

## What it reads

Once an hour it asks Cloudflare's GraphQL analytics, with your token, for requests to your zones whose user agent looks like a bot, crawler or spider. For each group of requests it reads the user agent, host, path (without the query string), HTTP status, Cloudflare's security action, and, for crawlers whose operators publish address lists, the client IP address.

It also downloads the published address lists of crawler operators (OpenAI, Anthropic, Perplexity, Google, Microsoft, Apple), at most once a day.

## What it stores

In your D1 database:

- `bot_daily`: per site, day and crawler name, counts only (visits, verified, read, stopped, refused, redirected, not found, suspicious). Kept until you delete it.
- `bot_pages`: per site, day and crawler, the paths requested and their counts. Kept for `PAGES_KEEP_DAYS` (default 400).
- `bot_runs`: which days were collected.

It does **not** store IP addresses, query strings, cookies, request headers other than the user agent, or anything about human visitors. Client IP addresses are used only in memory during collection, to check whether a request came from the crawler operator's published addresses, and are then discarded.

## Things to know

- Paths can carry personal or confidential details if your site puts them in URLs (for example `/users/jane-doe/` or `/invoice/12345/`). Only requests from bot user agents are recorded, but scanners and crawlers can request such paths. If your URLs carry such details, lower `PAGES_KEEP_DAYS` or set `PAGES_PER_CRAWLER` to `0` to keep counts only.
- Crawler names that are not in the known list are stored as `Other: <name>` from the user agent, capped at 50 a day.

## Deleting data

To delete one site's data:

```sh
npx wrangler d1 execute ai-crawler-tracker --remote --command "DELETE FROM bot_daily WHERE site = 'example.com'; DELETE FROM bot_pages WHERE site = 'example.com'; DELETE FROM bot_runs WHERE site = 'example.com';"
```

To delete everything, delete the D1 database (`npx wrangler d1 delete ai-crawler-tracker`).
