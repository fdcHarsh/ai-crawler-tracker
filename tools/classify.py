"""Names the crawler behind a user agent, from src/known-bots.json (the same
list the Worker uses), and checks whether a visit came from the addresses
its operator publishes."""
import ipaddress, json, os, re, urllib.request
HERE = os.path.dirname(os.path.abspath(__file__))
LIST = json.load(open(os.path.join(HERE, "..", "src", "known-bots.json")))
BOTS = [dict(b, _m=b["match"].lower()) for b in LIST["bots"]]
URLISH = re.compile(r"robots\.txt|\+?https?://\S+|\S+@\S+|\(\+?[\w.-]+\.(?:com|org|net|ai|io|cz|tech|uk)[^)]*\)", re.I)
GENERIC = re.compile(r"((?:[A-Za-z][\w.-]*)?(?:%s)[\w.-]*)" % "|".join(LIST["generic"]), re.I)
# Cloudflare's "like" is case sensitive: each word as written, in lower case
# and with a capital first letter, from every known crawler plus the generic
# words; a word inside a shorter one is left out (as src/classify.ts).
def spellings(w):
    low = w.lower()
    return list(dict.fromkeys([w, low, low[:1].upper() + low[1:]]))

def like_filters(words, generic=True):
    gen = [v for g in LIST["generic"] for v in spellings(g) + [g.upper()]] if generic else []
    allw = list(dict.fromkeys(gen + [v for w in words for v in spellings(w)]))
    return ["%" + v + "%" for v in allw if not any(o != v and o in v for o in allw)]

UA_FILTERS = like_filters([b["match"] for b in LIST["bots"]])

def classify(ua):
    if not ua: return None
    low = ua.lower()
    for b in BOTS:
        if b["_m"] in low: return b
    m = GENERIC.search(URLISH.sub(" ", ua))
    if m:
        name = m.group(1).strip("._-").split("/")[0][:40] or "Unnamed bot"
        return {"name": "Other: " + name, "operator": "", "kind": "other"}
    return None

_nets = {}
def _load(src):
    """The operator's ranges, or None when the list can't be read or holds none."""
    if src in _nets: return _nets[src]
    try:
        if "://" not in src:
            nets = [ipaddress.ip_network(src)]
        else:
            data = json.loads(urllib.request.urlopen(urllib.request.Request(src, headers={"User-Agent": "ai-crawler-tracker"}), timeout=30).read())
            nets = []
            for p in data.get("prefixes") or []:
                try: nets.append(ipaddress.ip_network(p.get("ipv4Prefix") or p.get("ipv6Prefix")))
                except (ValueError, TypeError): pass
    except Exception:
        nets = []
    _nets[src] = nets or None; return _nets[src]

def from_operator(bot, ip):
    """True / False, or None when it can't be told (no list, or a list that
    could not be read); as fromOperator in src/classify.ts."""
    srcs = bot.get("ips")
    if not srcs: return None
    try: a = ipaddress.ip_address(ip)
    except ValueError: return False
    lists = [_load(s) for s in srcs]
    hit = any(a in n for l in lists if l for n in l if n.version == a.version)
    if any(l is None for l in lists): return True if hit else None
    return hit

# Paths only scanners ask for (secret files, server internals): the "probes"
# list in known-bots.json, the same one the Worker uses.
# Only the first probeMaxPath characters are checked, and a mark at the cut
# keeps rules that end in $ from matching there.
PROBES = [re.compile(p, re.I) for p in LIST["probes"]]
PROBE_MAX_PATH = LIST["probeMaxPath"]

def is_probe(path):
    path = path or ""
    if len(path) > PROBE_MAX_PATH:
        path = path[:PROBE_MAX_PATH] + "\x00"
    return any(p.search(path) for p in PROBES)
