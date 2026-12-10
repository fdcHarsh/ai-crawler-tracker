// Checks the token Cloudflare Access puts on each request it lets through
// (the Cf-Access-Jwt-Assertion header): signed by your team's Access keys,
// for this application (audience), from your team (issuer) and not expired.
// Without that check, a Worker URL that Access does not cover (workers.dev,
// preview or version URLs) would be open to anyone.

type Jwk = JsonWebKey & { kid?: string };
type Keys = { at: number; keys: Jwk[] };

const cache = new Map<string, Keys>();
const KEYS_TTL_MS = 60 * 60 * 1000;

const b64url = (s: string): Uint8Array => {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "="));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};
const json = (s: string): Record<string, unknown> => JSON.parse(new TextDecoder().decode(b64url(s)));

export function teamOrigin(team: string): string {
  const bare = team.trim().replace(/^https?:\/\//, "");
  const slash = bare.indexOf("/");
  const t = (slash < 0 ? bare : bare.slice(0, slash)).toLowerCase();
  const host = t.includes(".") ? t : `${t}.cloudflareaccess.com`;
  if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(host)) throw new Error("ACCESS_TEAM_DOMAIN must be your team name or <team>.cloudflareaccess.com");
  return `https://${host}`;
}

async function keysFor(origin: string, fetchImpl: typeof fetch, now: number, refresh = false): Promise<Jwk[]> {
  const hit = cache.get(origin);
  if (hit && !refresh && now - hit.at < KEYS_TTL_MS) return hit.keys;
  const res = await fetchImpl(`${origin}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Access keys: ${res.status}`);
  const body = (await res.json()) as { keys?: Jwk[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  cache.set(origin, { at: now, keys });
  return keys;
}

// The signed-in email (or "" when the token carries none), or null when the
// token is missing or not valid.
export async function verifyAccess(token: string | null, team: string, aud: string, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<string | null> {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  let head: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    head = json(parts[0]);
    claims = json(parts[1]);
  } catch {
    return null;
  }
  if (head.alg !== "RS256" || typeof head.kid !== "string") return null;
  const origin = teamOrigin(team);
  if (claims.iss !== origin) return null;
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.includes(aud)) return null;
  const sec = now / 1000;
  if (typeof claims.exp !== "number" || claims.exp < sec) return null;
  if (typeof claims.nbf === "number" && claims.nbf > sec + 60) return null;
  let keys = await keysFor(origin, fetchImpl, now);
  let jwk = keys.find((k) => k.kid === head.kid);
  // Access rotates its keys: an unknown kid means read them again once.
  if (!jwk) {
    keys = await keysFor(origin, fetchImpl, now, true);
    jwk = keys.find((k) => k.kid === head.kid);
  }
  if (!jwk) return null;
  const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) return null;
  return typeof claims.email === "string" ? claims.email : "";
}
