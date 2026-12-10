#!/usr/bin/env python3
"""Pulls crawler visits for one Cloudflare zone from its GraphQL analytics.
Cloudflare keeps these numbers 31 days on the Free plan, so this reads up
to 30 whole days back. Counts are Cloudflare's estimates from
sampled requests, so small numbers are rough.

Usage:
  CF_TOKEN=... python3 pull.py --zone <zone id> --site example.com --days 30 --out bots.json

Needs a token that can read the zone's analytics. Writes one row per
day, crawler, status, host and path."""
import argparse, datetime, json, os, sys, time, urllib.request, urllib.error
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from classify import classify, from_operator, is_probe, like_filters, BOTS, UA_FILTERS

def gql(token, query, variables):
    time.sleep(2)  # stay well under Cloudflare's GraphQL rate limit
    body = json.dumps({"query": query, "variables": variables}).encode()
    for attempt in range(10):
        req = urllib.request.Request("https://api.cloudflare.com/client/v4/graphql", data=body,
              headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
        try:
            out = json.loads(urllib.request.urlopen(req, timeout=60).read())
        except urllib.error.HTTPError as e:
            if e.code == 429: time.sleep(30 * (attempt + 1)); continue
            raise
        if out.get("errors"):
            msg = json.dumps(out["errors"])
            if "rate" in msg.lower() or "429" in msg or "limit" in msg.lower(): time.sleep(30 * (attempt + 1)); continue
            raise SystemExit("Cloudflare said: " + msg)
        return out["data"]
    raise SystemExit("Cloudflare kept refusing (rate limit)")

IP_QUERY = """query($zone: String!, $filter: ZoneHttpRequestsAdaptiveGroupsFilter_InputObject) {
  viewer { zones(filter: {zoneTag: $zone}) {
    httpRequestsAdaptiveGroups(limit: 10000, filter: $filter, orderBy: [count_DESC]) {
      count dimensions { userAgent clientIP edgeResponseStatus clientRequestHTTPHost clientRequestPath securityAction } } } } }"""

def checked_day(token, zone, day, hosts=None):
    """Crawlers whose operator publishes its addresses, with each visit
    marked genuine (from those addresses) or not."""
    a = f"{day}T00:00:00Z"; b = f"{day + datetime.timedelta(days=1)}T00:00:00Z"
    names = sorted({x["match"] for x in BOTS if x.get("ips")})
    flt = {"datetime_geq": a, "datetime_lt": b, "requestSource": "eyeball",
           "OR": [{"userAgent_like": p} for p in like_filters(names, generic=False)]}
    if hosts: flt["clientRequestHTTPHost_in"] = hosts
    groups = gql(token, IP_QUERY, {"zone": zone, "filter": flt})["viewer"]["zones"][0]["httpRequestsAdaptiveGroups"]
    if len(groups) >= 10000: print(f"warning: {day} address check hit the 10,000 row limit", file=sys.stderr)
    rows = {}
    for g in groups:
        d = g["dimensions"]; bot = classify(d["userAgent"])
        if not bot or not bot.get("ips"): continue
        ok = from_operator(bot, d["clientIP"])
        add(rows, day, bot, d, g["count"], ok)
    return rows

def add(rows, day, bot, d, n, genuine):
    key = (bot["name"], d["edgeResponseStatus"], d.get("securityAction") or "", d["clientRequestHTTPHost"], d["clientRequestPath"], genuine)
    r = rows.setdefault(key, {"day": str(day), "bot": bot["name"], "operator": bot["operator"], "kind": bot["kind"],
          "genuine": genuine, "status": d["edgeResponseStatus"], "action": d.get("securityAction") or "", "host": d["clientRequestHTTPHost"],
          "path": d["clientRequestPath"], "probe": is_probe(d["clientRequestPath"]), "requests": 0})
    r["requests"] += n

QUERY = """query($zone: String!, $filter: ZoneHttpRequestsAdaptiveGroupsFilter_InputObject) {
  viewer { zones(filter: {zoneTag: $zone}) {
    httpRequestsAdaptiveGroups(limit: 10000, filter: $filter, orderBy: [count_DESC]) {
      count
      dimensions { userAgent edgeResponseStatus clientRequestHTTPHost clientRequestPath securityAction }
    } } } }"""

def pull_day(token, zone, day, hosts=None):
    a = f"{day}T00:00:00Z"; b = f"{day + datetime.timedelta(days=1)}T00:00:00Z"
    flt = {"datetime_geq": a, "datetime_lt": b, "requestSource": "eyeball",
           "OR": [{"userAgent_like": p} for p in UA_FILTERS] + [{"verifiedBotCategory_neq": ""}]}
    if hosts: flt["clientRequestHTTPHost_in"] = hosts
    data = gql(token, QUERY, {"zone": zone, "filter": flt})
    groups = data["viewer"]["zones"][0]["httpRequestsAdaptiveGroups"]
    if len(groups) >= 10000: print(f"warning: {day} hit the 10,000 row limit", file=sys.stderr)
    rows = checked_day(token, zone, day, hosts)
    for g in groups:
        d = g["dimensions"]; bot = classify(d["userAgent"])
        if not bot or bot.get("ips") or bot["kind"] == "own": continue
        add(rows, day, bot, d, g["count"], None)
    return list(rows.values())

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--zone", required=True); ap.add_argument("--site", required=True)
    ap.add_argument("--days", type=int, default=30); ap.add_argument("--out", required=True)
    ap.add_argument("--token-env", default="CF_TOKEN")
    ap.add_argument("--hosts", default="", help="comma separated host names to keep (default: the whole zone)")
    a = ap.parse_args(); token = os.environ[a.token_env]
    today = datetime.datetime.now(datetime.timezone.utc).date()
    rows = []
    for i in range(a.days, 0, -1):
        day = today - datetime.timedelta(days=i)
        got = pull_day(token, a.zone, day, [h.strip().lower() for h in a.hosts.split(",") if h.strip()] or None); rows += got
        print(day, len(got), "rows", sum(r["requests"] for r in got), "requests", file=sys.stderr)
    json.dump({"site": a.site, "zone": a.zone, "pulled_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
               "from": str(today - datetime.timedelta(days=a.days)), "to": str(today - datetime.timedelta(days=1)), "rows": rows},
              open(a.out, "w"), indent=0)

if __name__ == "__main__": main()
