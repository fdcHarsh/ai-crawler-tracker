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
    if src in _nets: return _nets[src]
    if "://" not in src:
        nets = [ipaddress.ip_network(src)]
    else:
        data = json.loads(urllib.request.urlopen(urllib.request.Request(src, headers={"User-Agent": "ai-crawler-tracker"}), timeout=30).read())
        nets = [ipaddress.ip_network(p.get("ipv4Prefix") or p.get("ipv6Prefix")) for p in data["prefixes"]]
    _nets[src] = nets; return nets

def from_operator(bot, ip):
    """True / False, or None when the operator publishes no list."""
    srcs = bot.get("ips")
    if not srcs: return None
    a = ipaddress.ip_address(ip)
    return any(a in n for s in srcs for n in _load(s) if n.version == a.version)

# Paths that only scanners ask for (secret files, server internals). Many
# scanners borrow AI crawler names, so these are counted apart.
PROBE = re.compile(r"(^|/|%2f)\.(env|git|aws|docker|vercel|netlify|terraform|firebaserc|amplifyrc|dev\.vars|bashrc|ssh|npmrc|htpasswd)"
                   r"|\.env\b|env\.|wp-config|\.(key|pem|bak|old|sql|tfstate)$|secret|credential|service-account|sa\.json|gc-service"
                   r"|actuator|/proc/|phpinfo|info\.php|docker-compose|compose\.ya?ml|fly\.toml|railway\.toml|vercel\.json|nuxt\.config"
                   r"|local_settings|settings\.py|settings\.local|/debug/|_profiler|telescope|graphql|/v1/auth|jwks|lookup-self|litellm"
                   r"|nacos|userfiles|fileview|\.\./|\.\.\.\.|config\.(json|toml|ya?ml|php|js)|/config/|/conf/|prerender-manifest"
                   r"|required-server-files|private-key|/api/(v\d/)?(config|env|account|console|system)|openapi\.json|_payload\.json"
                   r"|/wp-json|/wp-admin|/wp-login|xmlrpc|cgi-bin|/admin%2f|supabase|prisma|firebase|\.ya?ml$|\.toml$", re.I)

def is_probe(path):
    return bool(PROBE.search(path or ""))
