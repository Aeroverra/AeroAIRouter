#!/usr/bin/env python3
# Camoufox MCP server — full, PERSISTENT browser control (anti-detect Firefox via
# Playwright's surface). Speaks MCP over stdio (newline-delimited JSON-RPC 2.0).
# Runs inside the camoufox venv the plugin's Install button creates.
#
# One browser + a set of tabs are kept alive ACROSS tool calls (lazy-launched on the
# first navigate/interaction), so the model can navigate -> click -> fill -> evaluate
# as one real session. Everything is synchronous (Playwright sync API) — no asyncio.
# The browser stays open until `browser_close` or the process exits (bot restart);
# it uses ~200-400MB while open, so close it when done.
#
# Config (env vars): CAMOUFOX_HEADLESS ("1"/"0"), CAMOUFOX_WAIT_MS, CAMOUFOX_MAXLEN.
import os, sys, json, re, time

HEADLESS = os.environ.get("CAMOUFOX_HEADLESS", "1") != "0"
WAIT_MS = int(os.environ.get("CAMOUFOX_WAIT_MS", "3500") or 3500)
MAXLEN = int(os.environ.get("CAMOUFOX_MAXLEN", "20000") or 20000)
# Session persistence: a real on-disk Firefox profile, so cookies/localStorage
# (i.e. logins) survive a browser_close AND a bot restart.
PROFILE_DIR = (os.environ.get("CAMOUFOX_PROFILE_DIR", "") or "").strip()
# Egress: "host:port", "http://host:port", or "socks5://user:pass@host:port".
PROXY_URL = (os.environ.get("CAMOUFOX_PROXY", "") or "").strip()
# geoip=True makes Camoufox derive locale/timezone/lat-long FROM the exit IP,
# which is the whole point of using a residential proxy. Default on when proxied.
GEOIP = (os.environ.get("CAMOUFOX_GEOIP", "") or "").strip().lower()
# geoip picks a random locale valid for the exit country (it gave es-US for a South
# Carolina DSL line, which is a needlessly odd fingerprint). Pin it instead.
LOCALE = (os.environ.get("CAMOUFOX_LOCALE", "") or "").strip()
# FINGERPRINT PIN. Without this, BrowserForge rolls a NEW device (UA, platform,
# screen, fonts) on EVERY launch, so one stable sessionid would arrive from a
# browser that reshapes itself constantly — a louder flag than any datacenter IP.
# CAMOUFOX_OS: windows|macos|linux. CAMOUFOX_UA: exact navigator.userAgent.
# CAMOUFOX_SCREEN: "WxH" (e.g. 1920x1080). CAMOUFOX_FP_SEED: any string; same
# seed => same generated fingerprint across restarts.
FP_OS = (os.environ.get("CAMOUFOX_OS", "") or "").strip().lower()
FP_UA = (os.environ.get("CAMOUFOX_UA", "") or "").strip()
FP_SCREEN = (os.environ.get("CAMOUFOX_SCREEN", "") or "").strip().lower()
FP_SEED = (os.environ.get("CAMOUFOX_FP_SEED", "") or "").strip()


def _screen_wh():
    m = re.match(r"^(\d{3,5})\s*[x*]\s*(\d{3,5})$", FP_SCREEN)
    if not m:
        return None
    return int(m.group(1)), int(m.group(2))


def _fingerprint_opts(opts):
    """Pin the device so it is IDENTICAL on every launch."""
    if FP_OS in ("windows", "macos", "linux"):
        opts["os"] = FP_OS
    cfg = {}
    wh = _screen_wh()
    if wh:
        w, h = wh
        opts["window"] = (w, h)
        cfg.update({"screen.width": w, "screen.height": h,
                    "screen.availWidth": w, "screen.availHeight": h,
                    "window.outerWidth": w, "window.outerHeight": h})
    if FP_UA:
        cfg["navigator.userAgent"] = FP_UA
        low = FP_UA.lower()
        if "windows" in low:
            cfg["navigator.platform"] = "Win32"
            cfg.setdefault("navigator.oscpu", "Windows NT 10.0; Win64; x64")
        elif "mac os" in low or "macintosh" in low:
            cfg["navigator.platform"] = "MacIntel"
        elif "linux" in low or "x11" in low:
            cfg["navigator.platform"] = "Linux x86_64"
    if FP_SEED:
        # deterministic fingerprint generation across restarts
        import random as _r
        _r.seed(FP_SEED)
    if cfg:
        opts["config"] = cfg
        # Camoufox refuses raw property overrides without this ack.
        opts["i_know_what_im_doing"] = True
    return opts


def _reachable(host, port, timeout=3.0):
    import socket
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except Exception:
        return False


def _proxy_opt():
    """Parse CAMOUFOX_PROXY into Playwright's proxy dict, or None.

    Falls back to a DIRECT connection if the proxy is unreachable, so a proxy
    that lives on a home DSL line can never take the whole browser down.
    """
    if not PROXY_URL:
        return None
    u = PROXY_URL
    if "://" not in u:
        u = "http://" + u
    from urllib.parse import urlparse
    pr = urlparse(u)
    if not pr.hostname:
        return None
    port = pr.port or (1080 if pr.scheme.startswith("socks") else 8080)
    if not _reachable(pr.hostname, port):
        sys.stderr.write("camoufox: proxy %s:%d unreachable, going direct\n" % (pr.hostname, port))
        return None
    opt = {"server": "%s://%s%s" % (pr.scheme, pr.hostname, ":%d" % pr.port if pr.port else "")}
    if pr.username:
        opt["username"] = pr.username
    if pr.password:
        opt["password"] = pr.password
    return opt

S = {"cm": None, "browser": None, "pages": [], "active": 0, "console": [], "network": []}


def clean_html(html):
    html = re.sub(r"(?is)<script[^>]*>.*?</script>", " ", html)
    html = re.sub(r"(?is)<style[^>]*>.*?</style>", " ", html)
    html = re.sub(r"(?s)<[^>]+>", " ", html)
    html = (html.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<")
            .replace("&gt;", ">").replace("&quot;", '"'))
    return re.sub(r"\s+", " ", html).strip()


def _wire(page):
    # Capture console + network into bounded ring buffers for the read tools.
    def on_console(msg):
        S["console"].append(str(getattr(msg, "type", "")) + ": " + str(getattr(msg, "text", "")))
        del S["console"][:-300]
    def on_request(req):
        try:
            S["network"].append(req.method + " " + req.url)
            del S["network"][:-300]
        except Exception:
            pass
    try:
        page.on("console", on_console)
        page.on("request", on_request)
    except Exception:
        pass
    return page


def ensure_page():
    if S["browser"] is None:
        from camoufox.sync_api import Camoufox
        opts = {"headless": HEADLESS}
        prox = _proxy_opt()
        if prox:
            opts["proxy"] = prox
            # match fingerprint locale/timezone to the exit IP unless told otherwise
            opts["geoip"] = GEOIP not in ("0", "false", "off", "no")
        elif GEOIP in ("1", "true", "on", "yes"):
            opts["geoip"] = True
        if LOCALE:
            opts["locale"] = LOCALE
        elif prox:
            opts["locale"] = "en-US"
        _fingerprint_opts(opts)
        if PROFILE_DIR:
            os.makedirs(PROFILE_DIR, exist_ok=True)
            opts["persistent_context"] = True
            opts["user_data_dir"] = PROFILE_DIR
        cm = Camoufox(**opts)
        browser = cm.__enter__()
        S["cm"] = cm
        S["browser"] = browser
        # A persistent context comes back with its own page already open; reuse it
        # instead of stacking a second blank tab on every launch.
        existing = []
        try:
            existing = list(getattr(browser, "pages", []) or [])
        except Exception:
            existing = []
        S["pages"] = [_wire(p) for p in existing] or [_wire(browser.new_page())]
        S["active"] = 0
    if not S["pages"]:
        S["pages"] = [_wire(S["browser"].new_page())]
        S["active"] = 0
    S["active"] = max(0, min(S["active"], len(S["pages"]) - 1))
    return S["pages"][S["active"]]


def close_browser():
    if S["cm"] is not None:
        try:
            S["cm"].__exit__(None, None, None)
        except Exception:
            pass
    S["cm"] = None; S["browser"] = None; S["pages"] = []; S["active"] = 0
    S["console"] = []; S["network"] = []


def _text(page, full_html=False, maxlen=None):
    html = page.content()
    body = html if full_html else clean_html(html)
    ml = MAXLEN if maxlen is None else int(maxlen)
    trunc = ml and len(body) > ml
    if trunc:
        body = body[:ml]
    return body + ("\n\n…(truncated)" if trunc else "")


# ----------------------------------------------------------------- tools -----
def t_navigate(a):
    page = ensure_page()
    page.goto(a["url"], wait_until=a.get("wait_until", "domcontentloaded"), timeout=int(a.get("timeout_ms", 45000)))
    if a.get("wait_ms", WAIT_MS):
        page.wait_for_timeout(int(a.get("wait_ms", WAIT_MS)))
    return "Navigated to %s\nTITLE: %s" % (page.url, _safe(lambda: page.title(), ""))

def t_get_text(a):
    return _text(ensure_page(), bool(a.get("full_html")), a.get("max_length"))

def t_fetch_url(a):
    # One-shot: navigate + return rendered text. The anti-bot fallback web_fetch points at.
    page = ensure_page()
    page.goto(a["url"], wait_until="domcontentloaded", timeout=int(a.get("timeout_ms", 45000)))
    page.wait_for_timeout(int(a.get("wait_ms", WAIT_MS)))
    header = "URL: %s\nTITLE: %s\n\n" % (page.url, _safe(lambda: page.title(), ""))
    return header + _text(page, bool(a.get("full_html")), a.get("max_length"))

def t_current(a):
    page = ensure_page()
    return "URL: %s\nTITLE: %s" % (page.url, _safe(lambda: page.title(), ""))

def t_snapshot(a):
    page = ensure_page()
    snap = page.accessibility.snapshot()
    s = json.dumps(snap, ensure_ascii=False)
    return s[:MAXLEN] + ("…(truncated)" if len(s) > MAXLEN else "")

def t_screenshot(a):
    page = ensure_page()
    if a.get("wait_ms"):
        page.wait_for_timeout(int(a["wait_ms"]))
    path = "/tmp/camoufox-shot-%d.png" % int(time.time() * 1000)
    page.screenshot(path=path, full_page=bool(a.get("full_page")))
    return "Saved screenshot to %s (use view_image to see it)." % path

def t_click(a):
    ensure_page().click(a["selector"], timeout=int(a.get("timeout_ms", 15000)))
    return "clicked " + a["selector"]

def t_fill(a):
    ensure_page().fill(a["selector"], a.get("value", ""), timeout=int(a.get("timeout_ms", 15000)))
    return "filled " + a["selector"]

def t_type(a):
    ensure_page().type(a["selector"], a.get("text", ""), delay=int(a.get("delay_ms", 20)))
    return "typed into " + a["selector"]

def t_press(a):
    ensure_page().keyboard.press(a["key"])
    return "pressed " + a["key"]

def t_hover(a):
    ensure_page().hover(a["selector"], timeout=int(a.get("timeout_ms", 15000)))
    return "hovered " + a["selector"]

def t_select(a):
    ensure_page().select_option(a["selector"], a.get("value"))
    return "selected on " + a["selector"]

def t_wait_for(a):
    page = ensure_page()
    if a.get("selector"):
        page.wait_for_selector(a["selector"], timeout=int(a.get("timeout_ms", 30000)))
        return "found " + a["selector"]
    page.wait_for_timeout(int(a.get("ms", 1000)))
    return "waited %s ms" % a.get("ms", 1000)

def t_evaluate(a):
    page = ensure_page()
    result = page.evaluate(a["js"])
    try:
        return json.dumps(result, ensure_ascii=False)[:MAXLEN]
    except Exception:
        return str(result)[:MAXLEN]

def t_back(a):
    ensure_page().go_back()
    return "went back"

def t_console(a):
    return "\n".join(S["console"][-int(a.get("limit", 80)):]) or "(no console output)"

def t_network(a):
    return "\n".join(S["network"][-int(a.get("limit", 80)):]) or "(no requests captured)"

def t_new_tab(a):
    ensure_page()
    S["pages"].append(_wire(S["browser"].new_page()))
    S["active"] = len(S["pages"]) - 1
    if a.get("url"):
        S["pages"][S["active"]].goto(a["url"], timeout=45000)
    return "opened tab %d (%d total)" % (S["active"], len(S["pages"]))

def t_list_tabs(a):
    ensure_page()
    return "\n".join("%d%s %s" % (i, " *" if i == S["active"] else "", _safe(lambda: p.url, "?")) for i, p in enumerate(S["pages"]))

def t_switch_tab(a):
    ensure_page()
    S["active"] = max(0, min(int(a["index"]), len(S["pages"]) - 1))
    return "switched to tab %d" % S["active"]

def t_close_tab(a):
    i = int(a["index"])
    if 0 <= i < len(S["pages"]):
        try: S["pages"][i].close()
        except Exception: pass
        del S["pages"][i]
        S["active"] = min(S["active"], max(0, len(S["pages"]) - 1))
    return "closed tab %d (%d left)" % (i, len(S["pages"]))

def t_close(a):
    close_browser()
    return "browser closed"


def _safe(fn, default):
    try: return fn()
    except Exception: return default


TOOLS = [
    ("fetch_url", "Fetch a page through the stealth browser and return its rendered text — use this when the normal web_fetch is blocked by anti-bot protection (Cloudflare / JS challenge / 403). One-shot; for interactive control use navigate + the other tools.", {"type": "object", "properties": {"url": {"type": "string"}, "wait_ms": {"type": "number"}, "full_html": {"type": "boolean"}, "max_length": {"type": "number"}, "timeout_ms": {"type": "number"}}, "required": ["url"]}, t_fetch_url),
    ("navigate", "Open a URL in the persistent stealth browser (lazy-launches it). Args: url, wait_until?, wait_ms?, timeout_ms?.", {"type": "object", "properties": {"url": {"type": "string"}, "wait_until": {"type": "string", "enum": ["load", "domcontentloaded", "networkidle"]}, "wait_ms": {"type": "number"}, "timeout_ms": {"type": "number"}}, "required": ["url"]}, t_navigate),
    ("get_text", "Get the current page's rendered text (or full_html=true for raw HTML).", {"type": "object", "properties": {"full_html": {"type": "boolean"}, "max_length": {"type": "number"}}}, t_get_text),
    ("current", "Current page URL + title.", {"type": "object", "properties": {}}, t_current),
    ("snapshot", "Accessibility-tree snapshot of the page (roles/names) — good for finding elements to act on.", {"type": "object", "properties": {}}, t_snapshot),
    ("screenshot", "Screenshot the page to a PNG file on disk; returns the path (view_image it). full_page? wait_ms?.", {"type": "object", "properties": {"full_page": {"type": "boolean"}, "wait_ms": {"type": "number"}}}, t_screenshot),
    ("click", "Click an element by CSS/text selector.", {"type": "object", "properties": {"selector": {"type": "string"}, "timeout_ms": {"type": "number"}}, "required": ["selector"]}, t_click),
    ("fill", "Fill an input (clears then sets value).", {"type": "object", "properties": {"selector": {"type": "string"}, "value": {"type": "string"}, "timeout_ms": {"type": "number"}}, "required": ["selector"]}, t_fill),
    ("type", "Type text into an element key-by-key.", {"type": "object", "properties": {"selector": {"type": "string"}, "text": {"type": "string"}, "delay_ms": {"type": "number"}}, "required": ["selector", "text"]}, t_type),
    ("press_key", "Press a keyboard key (e.g. Enter, Tab, ArrowDown).", {"type": "object", "properties": {"key": {"type": "string"}}, "required": ["key"]}, t_press),
    ("hover", "Hover over an element.", {"type": "object", "properties": {"selector": {"type": "string"}, "timeout_ms": {"type": "number"}}, "required": ["selector"]}, t_hover),
    ("select_option", "Select an <option> by value/label in a <select>.", {"type": "object", "properties": {"selector": {"type": "string"}, "value": {"type": "string"}}, "required": ["selector"]}, t_select),
    ("wait_for", "Wait for a selector to appear, or a fixed number of ms.", {"type": "object", "properties": {"selector": {"type": "string"}, "ms": {"type": "number"}, "timeout_ms": {"type": "number"}}}, t_wait_for),
    ("evaluate", "Run arbitrary JavaScript in the page and return the JSON result. Powerful — use for scraping, clicking by JS, reading state.", {"type": "object", "properties": {"js": {"type": "string"}}, "required": ["js"]}, t_evaluate),
    ("go_back", "Navigate back in history.", {"type": "object", "properties": {}}, t_back),
    ("console_logs", "Recent browser console messages captured this session.", {"type": "object", "properties": {"limit": {"type": "number"}}}, t_console),
    ("network_requests", "Recent network requests captured this session.", {"type": "object", "properties": {"limit": {"type": "number"}}}, t_network),
    ("new_tab", "Open a new tab (optionally at a url) and make it active.", {"type": "object", "properties": {"url": {"type": "string"}}}, t_new_tab),
    ("list_tabs", "List open tabs (the active one is marked *).", {"type": "object", "properties": {}}, t_list_tabs),
    ("switch_tab", "Switch the active tab by index.", {"type": "object", "properties": {"index": {"type": "number"}}, "required": ["index"]}, t_switch_tab),
    ("close_tab", "Close a tab by index.", {"type": "object", "properties": {"index": {"type": "number"}}, "required": ["index"]}, t_close_tab),
    ("browser_close", "Close the whole browser session and free its memory. Do this when finished.", {"type": "object", "properties": {}}, t_close),
]
BY_NAME = {name: (desc, schema, fn) for (name, desc, schema, fn) in TOOLS}


# ---- minimal MCP stdio runtime (synchronous — Playwright sync API needs it) ----
def send(msg):
    sys.stdout.write(json.dumps(msg) + "\n"); sys.stdout.flush()

def handle(line):
    try: msg = json.loads(line)
    except Exception: return
    mid = msg.get("id"); method = msg.get("method"); params = msg.get("params") or {}
    if method == "initialize":
        return send({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": "2024-11-05", "capabilities": {"tools": {}}, "serverInfo": {"name": "aero-camoufox-mcp", "version": "2.0.0"}}})
    if method == "notifications/initialized":
        return
    if method == "ping":
        return send({"jsonrpc": "2.0", "id": mid, "result": {}})
    if method == "tools/list":
        return send({"jsonrpc": "2.0", "id": mid, "result": {"tools": [{"name": n, "description": d, "inputSchema": s} for (n, d, s, _f) in TOOLS]}})
    if method == "tools/call":
        name = params.get("name"); entry = BY_NAME.get(name)
        if not entry:
            return send({"jsonrpc": "2.0", "id": mid, "result": {"isError": True, "content": [{"type": "text", "text": "unknown tool: %s" % name}]}})
        try:
            out = entry[2](params.get("arguments") or {})
            return send({"jsonrpc": "2.0", "id": mid, "result": {"content": [{"type": "text", "text": str(out)}]}})
        except Exception as e:
            return send({"jsonrpc": "2.0", "id": mid, "result": {"isError": True, "content": [{"type": "text", "text": "camoufox error: %s" % e}]}})
    if mid is not None:
        send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "method not found: %s" % method}})


def main():
    try:
        for line in sys.stdin:
            line = line.strip()
            if line:
                handle(line)
    finally:
        close_browser()


if __name__ == "__main__":
    main()
