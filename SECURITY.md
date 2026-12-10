# Security

## Reporting a vulnerability

Please report security problems privately through GitHub: on this repository, open **Security**, then **Report a vulnerability**. Do not open a public issue.

Include what you found, how to reproduce it, and the commit or version. You should get a first answer within a week. Fixes are released as a new version with a note in the [changelog](CHANGELOG.md).

## Scope

In scope: the Worker (`src/`), its sign-in (password and Cloudflare Access checks), the dashboard and CSV output, and the Python tools (`tools/`).

Out of scope: Cloudflare's own services, and deployments that changed the code or turned sign-in off.

## How it is meant to be deployed

- Use a Cloudflare API token with **Zone, Analytics, Read** only, for only the zones you track.
- Protect the dashboard with Cloudflare Access (`ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`, which the Worker checks on every request) or a long `DASHBOARD_PASSWORD`. Keep the `AUTH_LIMITER` rate limit binding in place: it limits sign-in by password and by Access token.
- Keep secrets in Worker secrets (`wrangler secret put`), never in `wrangler.jsonc` or the repository.
