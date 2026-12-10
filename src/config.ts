// The sites to track, from the SITES variable in wrangler.jsonc:
//
//   "vars": { "SITES": [ { "host": "example.com", "zone": "<zone id>" } ] }
//
// `token` names the Worker secret holding an API token that can read that
// zone's analytics. It defaults to CF_ANALYTICS_TOKEN, so one token can serve
// every site it can read; give a site its own when it lives in another
// Cloudflare account.

export type Site = { site: string; zone: string; token: string };

export const DEFAULT_TOKEN = "CF_ANALYTICS_TOKEN";

export class ConfigError extends Error {}

export function parseSites(raw: unknown): Site[] {
  let list = raw;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      throw new ConfigError("SITES is not valid JSON.");
    }
  }
  if (!Array.isArray(list) || !list.length) throw new ConfigError("SITES must list at least one site: [{ \"host\": \"example.com\", \"zone\": \"<zone id>\" }].");
  const seen = new Set<string>();
  return list.map((x, i) => {
    const e = (x ?? {}) as { host?: unknown; zone?: unknown; token?: unknown };
    const host = typeof e.host === "string" ? e.host.trim().toLowerCase() : "";
    const zone = typeof e.zone === "string" ? e.zone.trim().toLowerCase() : "";
    const token = e.token === undefined ? DEFAULT_TOKEN : typeof e.token === "string" ? e.token.trim() : "";
    if (!/^[a-z0-9.-]+$/.test(host)) throw new ConfigError(`SITES[${i}].host must be a host name such as example.com.`);
    if (!/^[0-9a-f]{32}$/.test(zone)) throw new ConfigError(`SITES[${i}].zone must be the zone's 32 character id (Cloudflare dashboard, the site's Overview page).`);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(token)) throw new ConfigError(`SITES[${i}].token must be the name of a Worker secret, such as CF_ANALYTICS_TOKEN.`);
    if (seen.has(host)) throw new ConfigError(`SITES lists ${host} twice.`);
    seen.add(host);
    return { site: host, zone, token };
  });
}
