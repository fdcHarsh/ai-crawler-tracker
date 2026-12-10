# Changelog

## 0.1.1

Fixes from the first independent review. On upgrade, the days Cloudflare still holds (about the last month) are read again so they get the new figures; until they are, they keep their 0.1.0 figures, so nothing is lost if they cannot be read again. Older days collected by 0.1.0 keep their totals, with verified and refused-by-site left at zero, and are not counted as read in full when comparing periods. A day's new figures are written out of sight and swapped in by one transaction, so a write cut short leaves the old ones in place.

**Accuracy**
- Visits are now split into **verified** (from the operator's published addresses), **unverified** (no list to check against, so the name is taken on trust) and **suspicious** (wrong addresses, or scanner requests under a name that cannot be verified by address; a verified address asking for a scanner path still counts as verified). 0.1.0 showed verified and unverified together as real.
- **Stopped by Cloudflare** now means a Cloudflare security rule blocked or challenged the request (Cloudflare's `securityAction`). A 401 or 403 from the site itself is shown separately as **Refused by site**. 0.1.0 called every 403 a Cloudflare block.
- Change against the period before is now the average per collected day, and is shown only when both periods were read in full on at least 80% of their days (days counted low, or still holding figures from before the upgrade, do not count). Days not collected show as gaps in the chart, not as zero.
- An operator address list that reads but holds no usable range is treated as unavailable (visits stay unverified), not as an empty list that would make every visit suspicious.
- **Pages read** is now **Successful requests**: 2xx and 304 answers, which include images, scripts and styles. The dashboard says how many of them were pages, from the page lines (within `PAGES_KEEP_DAYS`). The CSV column is renamed to match.
- The scanner path rule now matches file names and endpoints only. Pages such as `/blog/how-to-use-supabase/` no longer count as scanner requests.

**Security**
- `DASHBOARD_PUBLIC` is removed. Cloudflare Access sign-in is now checked by the Worker itself (`ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`): the token's signature, issuer, audience and expiry. A Worker URL that Access does not cover stays closed.
- Optional rate limit on sign-in, by password or Access token (`AUTH_LIMITER` binding, on in the default `wrangler.jsonc`, 60 requests a minute per address so normal browsing is not cut off). Access keys are read again for an unknown key id at most once a minute per Worker isolate, and requests that arrive together in an isolate share one read (isolates do not share this state).

**Robustness**
- `hosts` per site, for a zone that serves more than one site; two sites on one zone must split its hosts.
- One budget of Cloudflare calls per run, shared by all sites (`MAX_ANALYTICS_CALLS_PER_RUN`), plus `DAYS_PER_RUN`, `PAGES_PER_CRAWLER` and `PAGES_KEEP_DAYS` settings.
- Timeouts on every outside call. Made-up bot names are capped at 50 a day. Index for the daily clean-up. The schema upgrades itself, in one transaction, with a schema version in `tracker_meta`. Days are complete, partial (the run's Cloudflare calls ran out; read again later) or stale (collected before the upgrade; read again).
- The Python tools now share the scanner rules with the Worker and report the same splits.

**Project**
- SECURITY.md, PRIVACY.md, CONTRIBUTING.md, issue templates, Dependabot, CodeQL, secret scanning and `npm audit` in CI.

## 0.1.0

First release.
