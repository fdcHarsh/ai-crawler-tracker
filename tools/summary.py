#!/usr/bin/env python3
"""Sums a pull.py file per crawler, with the Worker's definitions.
verified    = visits from the addresses the crawler's operator publishes
unverified  = visits where there is no list to check (or it could not be
              read) and the request is not a scanner probe
visits      = verified + unverified
read        = visits answered with the page (2xx/304)
stopped     = visits blocked or challenged by a Cloudflare security rule
refused     = 401/403 answers that did not come from a Cloudflare rule
suspicious  = the crawler's name from outside its operator's addresses, plus
              scanner probes under a name that can't be checked
Usage: python3 summary.py bots.json [--kind ai] [--top 6]"""
import collections, json, re, sys

ASSET = (".css", ".js", ".mjs", ".woff2", ".woff", ".ttf", ".ico", ".png", ".jpg", ".jpeg", ".webp", ".svg", ".avif", ".gif", ".map")
STOPPED = re.compile(r"block|challenge|deny|drop|connection_?close", re.I)
NOT_STOPPED = re.compile(r"solved|bypass|allow|skip", re.I)

def stopped(action):
    return bool(action) and bool(STOPPED.search(action)) and not NOT_STOPPED.search(action)

def real(r):
    return r["genuine"] is True or (r["genuine"] is None and not r["probe"])

def summarise(data):
    per = {}
    for r in data["rows"]:
        b = per.setdefault(r["bot"], {"bot": r["bot"], "operator": r["operator"], "kind": r["kind"], "requests": 0,
              "verified": 0, "real": 0, "read": 0, "stopped": 0, "refused": 0, "redirected": 0, "not_found": 0, "fake": 0,
              "checked": True, "pages": collections.Counter(), "stopped_pages": collections.Counter(),
              "days": collections.Counter()})
        if r["genuine"] is None: b["checked"] = False
        n = r["requests"]; b["requests"] += n
        if not real(r): b["fake"] += n; continue
        b["real"] += n; b["days"][r["day"]] += n
        if r["genuine"] is True: b["verified"] += n
        s = r["status"]; cut = stopped(r.get("action", ""))
        if cut: b["stopped"] += n; b["stopped_pages"][r["path"]] += n
        elif 200 <= s < 300 or s == 304:
            b["read"] += n
            if not r["path"].lower().endswith(ASSET): b["pages"][r["path"]] += n
        elif s in (401, 403): b["refused"] += n
        elif 300 <= s < 400: b["redirected"] += n
        elif s in (404, 410): b["not_found"] += n
    return sorted(per.values(), key=lambda b: -b["real"])

if __name__ == "__main__":
    if len(sys.argv) < 2 or sys.argv[1] in ("-h", "--help"):
        print(__doc__); sys.exit(0)
    data = json.load(open(sys.argv[1])); kind = None; top = 6
    if "--kind" in sys.argv: kind = sys.argv[sys.argv.index("--kind") + 1]
    if "--top" in sys.argv: top = int(sys.argv[sys.argv.index("--top") + 1])
    print(data["site"], data["from"], "to", data["to"])
    for b in summarise(data):
        if kind and not b["kind"].startswith(kind): continue
        print(f'{b["bot"]:<24} {b["operator"]:<12} {b["kind"]:<11} visits {b["real"]:>6} (verified {b["verified"]:>6}) read {b["read"]:>6} '
              f'stopped {b["stopped"]:>5} refused {b["refused"]:>5} redir {b["redirected"]:>5} 404 {b["not_found"]:>4} | suspicious {b["fake"]:>5}')
        if kind:
            if b["pages"]: print("    read:", ", ".join(f"{p} ({n})" for p, n in b["pages"].most_common(top)))
            if b["stopped_pages"]: print("    stopped:", ", ".join(f"{p} ({n})" for p, n in b["stopped_pages"].most_common(3)))
