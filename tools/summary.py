#!/usr/bin/env python3
"""Sums a pull.py file per crawler.
real    = visits that are really this crawler: from its operator's published
          addresses where it publishes them, otherwise any visit that is not
          a scanner probe
read    = real visits answered with the page (2xx/304)
blocked = real visits refused by Cloudflare (403)
fake    = someone else using the crawler's name (wrong addresses), plus
          secret-file probes under the name
Usage: python3 summary.py bots.json [--kind ai] [--top 6]"""
import collections, json, sys

ASSET = (".css", ".js", ".woff2", ".woff", ".ico", ".png", ".jpg", ".jpeg", ".webp", ".svg", ".avif", ".gif", ".map")

def real(r):
    return r["genuine"] is True or (r["genuine"] is None and not r["probe"])

def summarise(data):
    per = {}
    for r in data["rows"]:
        b = per.setdefault(r["bot"], {"bot": r["bot"], "operator": r["operator"], "kind": r["kind"], "requests": 0,
              "real": 0, "read": 0, "blocked": 0, "redirected": 0, "not_found": 0, "fake": 0,
              "checked": r["genuine"] is not None, "pages": collections.Counter(), "blocked_pages": collections.Counter(),
              "days": collections.Counter()})
        n = r["requests"]; b["requests"] += n
        if not real(r): b["fake"] += n; continue
        b["real"] += n; b["days"][r["day"]] += n
        s = r["status"]
        if 200 <= s < 300 or s == 304:
            b["read"] += n
            if not r["path"].lower().endswith(ASSET): b["pages"][r["path"]] += n
        elif s == 403: b["blocked"] += n; b["blocked_pages"][r["path"]] += n
        elif 300 <= s < 400: b["redirected"] += n
        elif s in (404, 410): b["not_found"] += n
    return sorted(per.values(), key=lambda b: -b["real"])

if __name__ == "__main__":
    data = json.load(open(sys.argv[1])); kind = None; top = 6
    if "--kind" in sys.argv: kind = sys.argv[sys.argv.index("--kind") + 1]
    if "--top" in sys.argv: top = int(sys.argv[sys.argv.index("--top") + 1])
    print(data["site"], data["from"], "to", data["to"])
    for b in summarise(data):
        if kind and not b["kind"].startswith(kind): continue
        print(f'{b["bot"]:<24} {b["operator"]:<12} {b["kind"]:<11} real {b["real"]:>6} read {b["read"]:>6} blocked {b["blocked"]:>5} redir {b["redirected"]:>5} 404 {b["not_found"]:>4} | fake {b["fake"]:>5}{" (address checked)" if b["checked"] else ""}')
        if kind:
            if b["pages"]: print("    read:", ", ".join(f"{p} ({n})" for p, n in b["pages"].most_common(top)))
            if b["blocked_pages"]: print("    blocked:", ", ".join(f"{p} ({n})" for p, n in b["blocked_pages"].most_common(3)))
