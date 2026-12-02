"""Free AI: a local chat server for open-source models (via Ollama) that can search the web.

Run:  python server.py            -> http://127.0.0.1:8765
      python server.py --lan      -> also reachable from other devices on your network
"""

import argparse
import datetime as dt
import ipaddress
import json
import os
import re
import socket
import sys
import threading
import urllib.parse
from html.parser import HTMLParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import requests

OLLAMA = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434").rstrip("/")
DEFAULT_MODEL = os.environ.get("FREE_AI_MODEL", "huihui_ai/qwen3-abliterated:8b")
MAX_STEPS = 6  # tool rounds per answer
PAGE_CHARS = 7000  # how much of a web page the model reads
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"
STATIC = Path(__file__).with_name("static")

# ---------------------------------------------------------------- web tools


def web_search(query, n=6, tor=False):
    """DuckDuckGo search. Returns [{title, url, snippet}]. With tor=True the search goes through Tor."""
    query = (query or "").strip()
    if not query:
        return []
    proxies = tor_proxies() if tor else None
    try:
        from ddgs import DDGS

        rows = DDGS(proxy=proxies["https"] if proxies else None, timeout=30 if tor else 10).text(query, max_results=n) or []
        out = [{"title": r.get("title", ""), "url": r.get("href", ""), "snippet": r.get("body", "")} for r in rows]
        if out:
            return out
    except Exception as e:  # library missing or blocked: fall back to the HTML page
        print("ddgs failed, falling back:", e, file=sys.stderr)
    r = requests.post(
        "https://html.duckduckgo.com/html/", data={"q": query}, headers={"User-Agent": UA}, proxies=proxies, timeout=40 if tor else 15
    )
    out = []
    for m in re.finditer(
        r'<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>(.*?)</a>.*?class="result__snippet"[^>]*>(.*?)</a>',
        r.text,
        re.S,
    ):
        href = m.group(1)
        if "uddg=" in href:
            href = urllib.parse.unquote(urllib.parse.parse_qs(urllib.parse.urlparse(href).query).get("uddg", [href])[0])
        strip = lambda s: re.sub(r"<[^>]+>", "", s).strip()
        out.append({"title": strip(m.group(2)), "url": href, "snippet": strip(m.group(3))})
        if len(out) >= n:
            break
    return out


class _TextExtractor(HTMLParser):
    SKIP = {"script", "style", "noscript", "svg", "nav", "footer", "header", "form", "iframe"}
    BLOCK = {"p", "div", "br", "li", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "section", "article", "pre"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.skip, self.title, self._in_title = [], 0, "", False

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.skip += 1
        elif tag == "title":
            self._in_title = True
        elif tag in self.BLOCK:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in self.SKIP and self.skip:
            self.skip -= 1
        elif tag == "title":
            self._in_title = False
        elif tag in self.BLOCK:
            self.parts.append("\n")

    def handle_data(self, data):
        if self._in_title:
            self.title += data
        elif not self.skip:
            self.parts.append(data)

    def text(self):
        t = re.sub(r"[ \t\r\f\v]+", " ", "".join(self.parts))
        return re.sub(r"\n\s*\n+", "\n\n", t).strip()


def _is_public(host):
    """Block localhost / private network addresses so the AI can't be used to poke at your LAN."""
    try:
        infos = socket.getaddrinfo(host, None)
    except socket.gaierror:
        return False
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            return False
    return True


#  ---- Tor (dark web)
# Tor runs as a SOCKS proxy: the "tor" service uses port 9050, Tor Browser uses 9150.
TOR_HOST = os.environ.get("TOR_HOST", "127.0.0.1")
TOR_PORTS = [int(os.environ["TOR_PORT"])] if os.environ.get("TOR_PORT") else [9050, 9150]
TOR_UA = "Mozilla/5.0 (Windows NT 10.0; rv:128.0) Gecko/20100101 Firefox/128.0"  # same as Tor Browser
# Ahmia: a dark web search engine that removes child abuse material from its index.
AHMIA = [
    "http://juhanurmihxlp77nkq76byazcldy2hlmovfu2epvl5ankdibsot4csyd.onion",
    "https://ahmia.fi",
]
_tor_port = None


class TorError(Exception):
    pass


def tor_proxies():
    """Find a running Tor and return requests proxies for it. socks5h = DNS is resolved inside Tor too."""
    global _tor_port
    for port in ([_tor_port] if _tor_port else []) + TOR_PORTS:
        try:
            socket.create_connection((TOR_HOST, port), timeout=1).close()
        except OSError:
            continue
        _tor_port = port
        p = f"socks5h://{TOR_HOST}:{port}"
        return {"http": p, "https": p}
    _tor_port = None
    raise TorError(
        "Tor is not running. Open Tor Browser (and keep it open) or start the tor service, then try again."
    )


def tor_status():
    try:
        r = requests.get("https://check.torproject.org/api/ip", proxies=tor_proxies(), timeout=30)
        d = r.json()
        return {"ok": bool(d.get("IsTor")), "ip": d.get("IP"), "port": _tor_port}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def darkweb_search(query, n=8):
    """Search .onion sites with Ahmia, through Tor."""
    proxies = tor_proxies()
    s = requests.Session()
    s.proxies.update(proxies)
    s.headers.update({"User-Agent": TOR_UA})
    last = None
    for base in AHMIA:
        try:
            # Ahmia's search form carries a hidden anti-bot field that has to be sent back.
            home = s.get(base + "/", timeout=60).text
            params = {"q": query}
            form = re.search(r"<form[^>]*search[^>]*>(.*?)</form>", home, re.S | re.I)
            for name, value in re.findall(
                r'<input[^>]*type="hidden"[^>]*name="([^"]+)"[^>]*value="([^"]*)"', form.group(1) if form else home
            ):
                params[name] = value
            html = s.get(base + "/search/", params=params, timeout=60).text
            out = []
            for block in re.findall(r'<li class="result">(.*?)</li>', html, re.S):
                m = re.search(r"redirect_url=([^\"&]+)", block)
                url = urllib.parse.unquote(m.group(1)) if m else ""
                if not url:
                    c = re.search(r"<cite>(.*?)</cite>", block, re.S)
                    url = re.sub(r"<[^>]+>", "", c.group(1)).strip() if c else ""
                    if url and not url.startswith("http"):
                        url = "http://" + url
                t = re.search(r"<a[^>]*>(.*?)</a>", block, re.S)
                p = re.search(r"<p>(.*?)</p>", block, re.S)
                clean = lambda x: re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", x.group(1) if x else "")).strip()
                if url:
                    out.append({"title": clean(t) or url, "url": url, "snippet": clean(p)})
                if len(out) >= n:
                    break
            return out
        except TorError:
            raise
        except Exception as e:
            last = e
    raise RuntimeError(f"Dark web search failed: {last}")


def open_url(url, tor=False):
    """Download a page and return its readable text. .onion addresses (and everything, in Tor mode) go through Tor."""
    url = (url or "").strip()
    if not re.match(r"^https?://", url):
        url = ("http://" if re.match(r"^[^/]+\.onion\b", url) else "https://") + url
    host = urllib.parse.urlparse(url).hostname or ""
    onion = host.endswith(".onion")
    if onion and not tor:
        return {"url": url, "title": "", "text": "Error: .onion sites need Dark Web mode (🧅) to be turned on."}
    if tor:
        # Inside Tor, DNS is resolved by the exit node, so your home network can't be reached.
        r = requests.get(url, headers={"User-Agent": TOR_UA}, proxies=tor_proxies(), timeout=90, allow_redirects=True)
    else:
        if not _is_public(host):
            return {"url": url, "title": "", "text": "Error: this address is not allowed (local/private network)."}
        r = requests.get(url, headers={"User-Agent": UA, "Accept-Language": "he,en;q=0.8"}, timeout=20, allow_redirects=True)
        if not _is_public(urllib.parse.urlparse(r.url).hostname or ""):
            return {"url": url, "title": "", "text": "Error: redirected to a private address."}
    ctype = r.headers.get("content-type", "")
    if "html" not in ctype and "text" not in ctype and "json" not in ctype:
        return {"url": r.url, "title": "", "text": f"Error: unsupported content type {ctype}."}
    r.encoding = r.encoding if r.encoding and r.encoding.lower() != "iso-8859-1" else r.apparent_encoding
    if "html" in ctype:
        p = _TextExtractor()
        p.feed(r.text)
        title, text = p.title.strip(), p.text()
    else:
        title, text = "", r.text
    if len(text) > PAGE_CHARS:
        text = text[:PAGE_CHARS] + "\n...[truncated]"
    return {"url": r.url, "title": title, "text": text or "(empty page)"}


DARKWEB_TOOL = {
    "type": "function",
    "function": {
        "name": "darkweb_search",
        "description": "Search the dark web (Tor .onion sites) with the Ahmia search engine. "
        "Use when the user asks about the dark web, onion sites or hidden services. Open results with open_url.",
        "parameters": {
            "type": "object",
            "properties": {"query": {"type": "string", "description": "Search query, in English works best"}},
            "required": ["query"],
        },
    },
}

TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "web_search",
            "description": "Search the internet. Use for anything current, factual, or that you are not sure about.",
            "parameters": {
                "type": "object",
                "properties": {"query": {"type": "string", "description": "Search query"}},
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "open_url",
            "description": "Open a web page (including .onion sites when dark web mode is on) and read its text. "
            "Use after a search to read a result in full, or when the user gives a link.",
            "parameters": {
                "type": "object",
                "properties": {"url": {"type": "string", "description": "Full URL"}},
                "required": ["url"],
            },
        },
    },
]


def system_prompt(custom, web, tor=False):
    today = dt.date.today().strftime("%A, %d %B %Y")
    base = custom.strip() if custom and custom.strip() else (
        "You are a helpful, direct assistant. Answer in the same language the user writes in "
        "(if they write Hebrew, answer in fluent Hebrew)."
    )
    s = f"{base}\n\nToday's date is {today}."
    if web:
        s += (
            "\n\nYou have internet access through the tools web_search and open_url. "
            "Use them whenever the question involves current events, prices, news, people, recent facts, "
            "or anything you are not certain about. Search in the language most likely to give good results. "
            "After searching, you may open the most relevant pages to read details. "
            "When you use information from the web, cite sources as [1], [2] matching the order you found them, "
            "and do not invent URLs."
        )
    if web and tor:
        s += (
            "\n\nDark web mode is ON: all your internet traffic goes through Tor, and you also have the tool "
            "darkweb_search, which searches .onion sites. You can open .onion links with open_url. "
            "Onion sites are slow and often offline; if one fails, try another result."
        )
    return s


# Fallback protocol for models without native tool calling.
def text_tools_help(tor):
    return (
        "\n\nTOOLS: to use the internet, reply with ONLY one line in this exact form and nothing else:\n"
        "SEARCH: <query>\n"
        + ("DARKSEARCH: <query>   (searches .onion dark web sites)\n" if tor else "")
        + "OPEN: <url>\n"
        "You will then receive the results and can search again or answer. "
        "When you have enough information, write your final answer normally (without SEARCH/OPEN)."
    )


TEXT_TOOL_RE = re.compile(r"^\s*(DARKSEARCH|SEARCH|OPEN)\s*:\s*(.+?)\s*$", re.I | re.S)
TEXT_TOOL_START = re.compile(r"(DARKSEARCH|SEARCH|OPEN)\s*:", re.I)


# ---------------------------------------------------------------- ollama


class ThinkFilter:
    """Moves <think>...</think> blocks out of streamed text."""

    def __init__(self):
        self.buf, self.inside = "", False

    def feed(self, s):
        self.buf += s
        out, think = "", ""
        while self.buf:
            tag = "</think>" if self.inside else "<think>"
            i = self.buf.find(tag)
            if i >= 0:
                if self.inside:
                    think += self.buf[:i]
                else:
                    out += self.buf[:i]
                self.buf = self.buf[i + len(tag):]
                self.inside = not self.inside
                continue
            # keep a possible partial tag at the end
            keep = 0
            for k in range(1, len(tag)):
                if self.buf.endswith(tag[:k]):
                    keep = k
            chunk, self.buf = self.buf[: len(self.buf) - keep], self.buf[len(self.buf) - keep:]
            if self.inside:
                think += chunk
            else:
                out += chunk
            break
        return out, think


def ollama_stream(model, messages, tools=None, options=None):
    body = {"model": model, "messages": messages, "stream": True, "options": options or {}}
    if tools:
        body["tools"] = tools
    r = requests.post(f"{OLLAMA}/api/chat", json=body, stream=True, timeout=(10, 600))
    if r.status_code != 200:
        try:
            err = r.json().get("error", r.text)
        except Exception:
            err = r.text
        raise OllamaError(err)
    for line in r.iter_lines():
        if line:
            yield json.loads(line)


class OllamaError(Exception):
    pass


def run_chat(req, emit):
    """The agent loop. `emit(dict)` sends an event to the browser."""
    model = req.get("model") or DEFAULT_MODEL
    web = bool(req.get("web", True))
    tor = web and bool(req.get("tor", False))
    tools = TOOLS + [DARKWEB_TOOL] if tor else TOOLS
    if tor:
        tor_proxies()  # fail fast with a clear message if Tor isn't running
    options = {}
    if req.get("temperature") is not None:
        options["temperature"] = float(req["temperature"])
    if req.get("num_ctx"):
        options["num_ctx"] = int(req["num_ctx"])
    history = [m for m in req.get("messages", []) if m.get("role") in ("user", "assistant") and m.get("content")]

    native = web  # try native tool calling first
    sys_msg = {"role": "system", "content": system_prompt(req.get("system"), web, tor)}
    msgs = [sys_msg] + history
    sources = []

    def add_source(url, title):
        for i, s in enumerate(sources):
            if s["url"] == url:
                return i + 1
        sources.append({"url": url, "title": title or url})
        emit({"type": "sources", "items": sources})
        return len(sources)

    def do_tool(name, args):
        try:
            if name == "web_search":
                q = args.get("query", "")
                emit({"type": "status", "text": f"🔎 מחפש{' דרך Tor' if tor else ''}: {q}"})
                res = web_search(q, tor=tor)
                if not res:
                    return "No results."
                lines = []
                for r in res:
                    n = add_source(r["url"], r["title"])
                    lines.append(f"[{n}] {r['title']}\n{r['url']}\n{r['snippet']}")
                return "\n\n".join(lines)
            if name == "darkweb_search" and tor:
                q = args.get("query", "")
                emit({"type": "status", "text": f"🧅 מחפש בדארק ווב: {q}"})
                res = darkweb_search(q)
                if not res:
                    return "No results."
                lines = []
                for r in res:
                    n = add_source(r["url"], r["title"])
                    lines.append(f"[{n}] {r['title']}\n{r['url']}\n{r['snippet']}")
                return "\n\n".join(lines)
            if name == "open_url":
                u = args.get("url", "")
                emit({"type": "status", "text": f"{'🧅' if tor else '📄'} קורא: {u}"})
                page = open_url(u, tor=tor)
                n = add_source(page["url"], page["title"])
                return f"[{n}] {page['title']}\n{page['url']}\n\n{page['text']}"
            return f"Unknown tool {name}"
        except Exception as e:
            return f"Tool error: {e}"

    for step in range(MAX_STEPS + 1):
        last = step == MAX_STEPS
        use_tools = tools if (native and not last) else None
        if web and not native and step == 0:
            msgs[0] = {"role": "system", "content": sys_msg["content"] + text_tools_help(tor)}
        try:
            content, tool_calls = "", []
            tf = ThinkFilter()
            # In text-tool mode, hold output until we know it isn't a SEARCH/OPEN line.
            hold = web and not native and not last
            held = ""
            for chunk in ollama_stream(model, msgs, use_tools, options):
                msg = chunk.get("message", {})
                if msg.get("thinking"):
                    emit({"type": "thinking", "text": msg["thinking"]})
                if msg.get("tool_calls"):
                    tool_calls += msg["tool_calls"]
                text, think = tf.feed(msg.get("content", ""))
                if think:
                    emit({"type": "thinking", "text": think})
                if text:
                    content += text
                    if hold:
                        held += text
                        stripped = held.lstrip()
                        if len(stripped) >= 12 and not TEXT_TOOL_START.match(stripped):
                            emit({"type": "token", "text": held})
                            hold, held = False, ""
                    else:
                        emit({"type": "token", "text": text})
        except OllamaError as e:
            if native and "does not support tools" in str(e):
                native = False
                emit({"type": "status", "text": "המודל לא תומך בכלים מובנים, עובר למצב חיפוש טקסטואלי"})
                msgs[0] = {"role": "system", "content": sys_msg["content"] + text_tools_help(tor)}
                continue
            raise

        if tool_calls:
            msgs.append({"role": "assistant", "content": content, "tool_calls": tool_calls})
            for tc in tool_calls:
                fn = tc.get("function", {})
                args = fn.get("arguments") or {}
                if isinstance(args, str):
                    try:
                        args = json.loads(args)
                    except ValueError:
                        args = {"query": args, "url": args}
                result = do_tool(fn.get("name"), args)
                msgs.append({"role": "tool", "content": result, "tool_name": fn.get("name")})
            emit({"type": "reset"})  # drop any text the model wrote before the tool call
            continue

        m = TEXT_TOOL_RE.match(content) if (web and not native and not last) else None
        if m and "\n" not in m.group(2).strip():
            kind, arg = m.group(1).upper(), m.group(2).strip()
            name = {"SEARCH": "web_search", "DARKSEARCH": "darkweb_search", "OPEN": "open_url"}[kind]
            result = do_tool(name, {"query": arg, "url": arg})
            msgs.append({"role": "assistant", "content": content})
            msgs.append({"role": "user", "content": f"TOOL RESULT ({kind}: {arg}):\n\n{result}\n\nContinue."})
            emit({"type": "reset"})
            continue
        if held:
            emit({"type": "token", "text": held})
        break
    emit({"type": "done"})


# ---------------------------------------------------------------- http


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False)
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path in ("/", "/index.html"):
            return self._send(200, (STATIC / "index.html").read_bytes(), "text/html; charset=utf-8")
        if path == "/api/tor":
            return self._send(200, tor_status())
        if path == "/api/models":
            try:
                tags = requests.get(f"{OLLAMA}/api/tags", timeout=5).json()
                names = sorted(m["name"] for m in tags.get("models", []))
                return self._send(200, {"ok": True, "models": names, "default": DEFAULT_MODEL})
            except Exception as e:
                return self._send(200, {"ok": False, "error": str(e), "models": [], "default": DEFAULT_MODEL})
        self._send(404, {"error": "not found"})

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        length = int(self.headers.get("Content-Length") or 0)
        try:
            req = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            return self._send(400, {"error": "bad json"})

        if path == "/api/pull":
            return self._stream(lambda emit: self._pull(req.get("model") or DEFAULT_MODEL, emit))
        if path == "/api/chat":
            return self._stream(lambda emit: run_chat(req, emit))
        self._send(404, {"error": "not found"})

    def _pull(self, model, emit):
        with requests.post(f"{OLLAMA}/api/pull", json={"model": model, "stream": True}, stream=True, timeout=(10, None)) as r:
            for line in r.iter_lines():
                if line:
                    d = json.loads(line)
                    if d.get("error"):
                        raise OllamaError(d["error"])
                    emit({"type": "pull", **d})
        emit({"type": "done"})

    def _stream(self, fn):
        """Streams newline-delimited JSON events."""
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        lock = threading.Lock()

        def emit(ev):
            data = (json.dumps(ev, ensure_ascii=False) + "\n").encode("utf-8")
            with lock:
                self.wfile.write(f"{len(data):X}\r\n".encode() + data + b"\r\n")
                self.wfile.flush()

        try:
            fn(emit)
        except (BrokenPipeError, ConnectionResetError):
            return  # browser pressed stop
        except TorError as e:
            try:
                emit({"type": "error", "text": "Tor לא פועל. פתח את Tor Browser והשאר אותו פתוח (או הפעל את שירות tor), ונסה שוב."})
            except OSError:
                return
        except requests.ConnectionError:
            try:
                emit({"type": "error", "text": "אין חיבור ל-Ollama. ודא שהוא מותקן ופועל (https://ollama.com)."})
            except OSError:
                return
        except Exception as e:
            try:
                emit({"type": "error", "text": str(e)})
            except OSError:
                return
        try:
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except OSError:
            pass


def main():
    ap = argparse.ArgumentParser(description="Free AI chat server")
    ap.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8765)))
    ap.add_argument("--lan", action="store_true", help="listen on all interfaces (phone / other computers)")
    a = ap.parse_args()
    host = "0.0.0.0" if a.lan else "127.0.0.1"
    srv = ThreadingHTTPServer((host, a.port), Handler)
    print(f"Free AI running: http://127.0.0.1:{a.port}   (Ollama: {OLLAMA}, model: {DEFAULT_MODEL})")
    if a.lan:
        print("LAN mode: open http://<this computer's IP>:%d from your phone" % a.port)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
