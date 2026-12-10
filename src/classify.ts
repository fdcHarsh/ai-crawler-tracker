// Which crawler a request came from. The list is known-bots.json, shared
// with tools/ (the same report run by hand). A crawler is named by its user
// agent; where its operator publishes the addresses it crawls from, a visit
// from anywhere else is someone borrowing the name, and a request for a
// secret file (/.env and the like) is a scanner whatever name it gives.

import list from "./known-bots.json";

export type BotKind = "ai-search" | "ai-user" | "ai-training" | "search" | "seo" | "preview" | "other" | "own";
export type Bot = { name: string; operator: string; kind: BotKind; ips?: string[] };

type Entry = Bot & { match: string };
const BOTS: (Entry & { low: string })[] = (list.bots as Entry[]).map((b) => ({ ...b, low: b.match.toLowerCase() }));
const URLISH = /robots\.txt|\+?https?:\/\/\S+|\S+@\S+|\(\+?[\w.-]+\.(?:com|org|net|ai|io|cz|tech|uk)[^)]*\)/gi;
const GENERIC = new RegExp(`((?:[A-Za-z][\\w.-]*)?(?:${list.generic.join("|")})[\\w.-]*)`, "i");

export const KIND_LABELS: Record<BotKind, string> = {
  "ai-search": "AI search",
  "ai-user": "AI assistant, for a person",
  "ai-training": "AI training",
  search: "Search engine",
  seo: "SEO tool",
  preview: "Link preview",
  other: "Other bot",
  own: "Your own tools",
};

export const AI_KINDS: readonly BotKind[] = ["ai-search", "ai-user", "ai-training"];

// Cloudflare's "like" filter is case sensitive, so each word is asked for as
// written, in lower case and with a capital first letter. The list is built
// from every crawler in known-bots.json plus the generic words, so a crawler
// added there is read without a second list to keep in step. A word already
// inside a shorter one (GPTBot inside %Bot%) is left out to keep the query short.
export const spellings = (w: string): string[] => {
  const low = w.toLowerCase();
  return [...new Set([w, low, low.charAt(0).toUpperCase() + low.slice(1)])];
};
const GENERIC_LIKE = [...new Set(list.generic.flatMap((g) => [...spellings(g), g.toUpperCase()]))];
export const likeFilters = (words: readonly string[], generic = true): string[] => {
  const all = [...new Set([...(generic ? GENERIC_LIKE : []), ...words.flatMap(spellings)])];
  return all.filter((v) => !all.some((o) => o !== v && v.includes(o))).map((v) => `%${v}%`);
};
export const UA_FILTERS: string[] = likeFilters(BOTS.map((b) => b.match));

// The user-agent words of crawlers whose operators publish their addresses.
export const CHECKED_MATCHES: string[] = [...new Set(BOTS.filter((b) => b.ips?.length).map((b) => b.match))].sort();
export const CHECKED_FILTERS: string[] = likeFilters(CHECKED_MATCHES, false);

export function classify(ua: string | null | undefined): Bot | null {
  if (!ua) return null;
  const low = ua.toLowerCase();
  for (const b of BOTS) if (low.includes(b.low)) return { name: b.name, operator: b.operator, kind: b.kind, ...(b.ips ? { ips: b.ips } : {}) };
  const m = GENERIC.exec(ua.replace(URLISH, " "));
  if (!m) return null;
  const name = m[1].replace(/^[._-]+|[._-]+$/g, "").split("/")[0].slice(0, 40) || "Unnamed bot";
  return { name: `Other: ${name}`, operator: "", kind: "other" };
}

// Paths only scanners ask for: secret files and server internals.
const PROBE = new RegExp(
  [
    "(^|/|%2f)\\.(env|git|aws|docker|vercel|netlify|terraform|firebaserc|amplifyrc|dev\\.vars|bashrc|ssh|npmrc|htpasswd)",
    "\\.env\\b|env\\.|wp-config|\\.(key|pem|bak|old|sql|tfstate)$|secret|credential|service-account|sa\\.json|gc-service",
    "actuator|/proc/|phpinfo|info\\.php|docker-compose|compose\\.ya?ml|fly\\.toml|railway\\.toml|vercel\\.json|nuxt\\.config",
    "local_settings|settings\\.py|settings\\.local|/debug/|_profiler|telescope|graphql|/v1/auth|jwks|lookup-self|litellm",
    "nacos|userfiles|fileview|\\.\\./|\\.\\.\\.\\.|config\\.(json|toml|ya?ml|php|js)|/config/|/conf/|prerender-manifest",
    "required-server-files|private-key|/api/(v\\d/)?(config|env|account|console|system)|openapi\\.json|_payload\\.json",
    "/wp-json|/wp-admin|/wp-login|xmlrpc|cgi-bin|/admin%2f|supabase|prisma|firebase|\\.ya?ml$|\\.toml$",
  ].join("|"),
  "i",
);

export const isProbe = (path: string): boolean => PROBE.test(path);

// Images, styles, scripts and fonts: counted, but not listed as pages.
export const isAsset = (path: string): boolean => /\.(css|js|mjs|woff2?|ttf|ico|png|jpe?g|webp|avif|gif|svg|map)$/i.test(path) || path.startsWith("/_next/");

// ------------------------------------------------------------ addresses

type Net = { v6: boolean; bits: bigint; mask: bigint };

function toBig(ip: string): { v6: boolean; n: bigint } | null {
  if (ip.includes(":")) {
    const [head, tail = ""] = ip.split("::");
    const h = head ? head.split(":") : [];
    const t = tail ? tail.split(":") : [];
    if (ip.includes("::") ? h.length + t.length > 7 : h.length !== 8) return null;
    const parts = [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
    let n = 0n;
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/i.test(p)) return null;
      n = (n << 16n) + BigInt(parseInt(p, 16));
    }
    return { v6: true, n };
  }
  const q = ip.split(".");
  if (q.length !== 4 || q.some((x) => !/^\d{1,3}$/.test(x) || Number(x) > 255)) return null;
  return { v6: false, n: q.reduce((acc, x) => (acc << 8n) + BigInt(Number(x)), 0n) };
}

export function parseNet(cidr: string): Net | null {
  const [ip, len] = cidr.trim().split("/");
  const a = toBig(ip);
  if (!a) return null;
  const width = a.v6 ? 128n : 32n;
  const prefix = len === undefined ? width : BigInt(Number(len));
  if (prefix < 0n || prefix > width) return null;
  const mask = prefix === 0n ? 0n : ((1n << prefix) - 1n) << (width - prefix);
  return { v6: a.v6, bits: a.n & mask, mask };
}

export function inNets(ip: string, nets: Net[]): boolean {
  const a = toBig(ip);
  if (!a) return false;
  return nets.some((n) => n.v6 === a.v6 && (a.n & n.mask) === n.bits);
}

// Each operator's published list, read at most once a day (the fetch is
// cached), and kept for the run. A list that can't be read leaves its
// crawlers unchecked for that day rather than calling them fake.
export async function loadNets(sources: string[], fetchImpl: typeof fetch = fetch): Promise<Map<string, Net[] | null>> {
  const out = new Map<string, Net[] | null>();
  await Promise.all(
    [...new Set(sources)].map(async (src) => {
      if (!src.includes("://")) return out.set(src, [parseNet(src)].filter((n): n is Net => !!n));
      try {
        const res = await fetchImpl(src, { headers: { "user-agent": "ai-crawler-tracker" }, cf: { cacheTtl: 86400, cacheEverything: true } } as RequestInit);
        if (!res.ok) return out.set(src, null);
        const data = (await res.json()) as { prefixes?: { ipv4Prefix?: string; ipv6Prefix?: string }[] };
        out.set(src, (data.prefixes ?? []).map((p) => parseNet(p.ipv4Prefix ?? p.ipv6Prefix ?? "")).filter((n): n is Net => !!n));
      } catch {
        out.set(src, null);
      }
    }),
  );
  return out;
}

// true: from the operator's addresses; false: not; null: can't tell.
export function fromOperator(bot: Bot, ip: string, nets: Map<string, Net[] | null>): boolean | null {
  if (!bot.ips?.length) return null;
  const lists = bot.ips.map((s) => nets.get(s));
  if (lists.some((l) => l === null || l === undefined)) {
    // One list missing: a match in the others still counts, no match is unknown.
    return lists.some((l) => l && inNets(ip, l)) ? true : null;
  }
  return lists.some((l) => l && inNets(ip, l));
}

export const ALL_SOURCES: string[] = [...new Set(BOTS.flatMap((b) => b.ips ?? []))];
