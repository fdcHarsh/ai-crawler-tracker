// Settings, from the variables in wrangler.jsonc.
//
//   "SITES": [ { "host": "example.com", "zone": "<zone id>" } ]
//
// `token` names the Worker secret holding an API token that can read that
// zone's analytics. It defaults to CF_ANALYTICS_TOKEN, so one token can serve
// every site it can read; give a site its own when it lives in another
// Cloudflare account.
//
// `hosts` (optional) limits a site to those host names within its zone, for
// a zone that serves more than one site. Without it, every host in the zone
// is counted under the site.

export type Site = { site: string; zone: string; token: string; hosts: string[] | null };

export const DEFAULT_TOKEN = "CF_ANALYTICS_TOKEN";

export class ConfigError extends Error {}

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export function parseSites(raw: unknown): Site[] {
  let list = raw;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      throw new ConfigError("SITES is not valid JSON.");
    }
  }
  if (!Array.isArray(list) || !list.length) throw new ConfigError('SITES must list at least one site: [{ "host": "example.com", "zone": "<zone id>" }].');
  const seen = new Set<string>();
  const sites = list.map((x, i) => {
    const e = (x ?? {}) as { host?: unknown; zone?: unknown; token?: unknown; hosts?: unknown };
    const host = typeof e.host === "string" ? e.host.trim().toLowerCase() : "";
    const zone = typeof e.zone === "string" ? e.zone.trim().toLowerCase() : "";
    const token = e.token === undefined ? DEFAULT_TOKEN : typeof e.token === "string" ? e.token.trim() : "";
    if (!HOST.test(host)) throw new ConfigError(`SITES[${i}].host must be a host name such as example.com.`);
    if (!/^[0-9a-f]{32}$/.test(zone)) throw new ConfigError(`SITES[${i}].zone must be the zone's 32 character id (Cloudflare dashboard, the site's Overview page).`);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(token)) throw new ConfigError(`SITES[${i}].token must be the name of a Worker secret, such as CF_ANALYTICS_TOKEN.`);
    let hosts: string[] | null = null;
    if (e.hosts !== undefined) {
      if (!Array.isArray(e.hosts) || !e.hosts.length) throw new ConfigError(`SITES[${i}].hosts must be a list of host names, such as ["example.com", "www.example.com"].`);
      hosts = [...new Set(e.hosts.map((h) => (typeof h === "string" ? h.trim().toLowerCase() : "")))];
      for (const h of hosts) if (!HOST.test(h)) throw new ConfigError(`SITES[${i}].hosts has "${h}", which is not a host name.`);
    }
    if (seen.has(host)) throw new ConfigError(`SITES lists ${host} twice.`);
    seen.add(host);
    return { site: host, zone, token, hosts };
  });
  // Two sites on one zone must each say which hosts are theirs, and not
  // share one, or the same requests would be counted twice.
  for (const a of sites)
    for (const b of sites) {
      if (a === b || a.zone !== b.zone) continue;
      if (!a.hosts || !b.hosts) throw new ConfigError(`${a.site} and ${b.site} share a zone: give each its own "hosts" list, or the same requests are counted under both.`);
      const shared = a.hosts.find((h) => b.hosts!.includes(h));
      if (shared) throw new ConfigError(`${a.site} and ${b.site} both list ${shared} in "hosts".`);
    }
  return sites;
}

// How much one hourly run may do. The defaults suit the Workers Paid plan;
// see the README for the Free plan.
export type Limits = { callsPerRun: number; daysPerRun: number; pagesPerBot: number; pagesKeepDays: number };

export const DEFAULT_LIMITS: Limits = { callsPerRun: 30, daysPerRun: 4, pagesPerBot: 150, pagesKeepDays: 400 };

export function parseLimits(env: Record<string, unknown>): Limits {
  const num = (name: string, fallback: number, min: number, max: number) => {
    const v = env[name];
    if (v === undefined || v === "") return fallback;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be a whole number from ${min} to ${max}.`);
    return n;
  };
  return {
    callsPerRun: num("MAX_ANALYTICS_CALLS_PER_RUN", DEFAULT_LIMITS.callsPerRun, 2, 200),
    daysPerRun: num("DAYS_PER_RUN", DEFAULT_LIMITS.daysPerRun, 1, 30),
    pagesPerBot: num("PAGES_PER_CRAWLER", DEFAULT_LIMITS.pagesPerBot, 0, 1000),
    pagesKeepDays: num("PAGES_KEEP_DAYS", DEFAULT_LIMITS.pagesKeepDays, 1, 3650),
  };
}
