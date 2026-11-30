"""A prefix-cache linter for the LiteLLM proxy: watches requests as they pass and reports, live, every request that
breaks its session's prompt prefix and why, and every prompt that carries a changing value near its front.

It never changes or blocks a request. It keeps, per session, only hashes of the previous request's parts (tools,
system prompt, each message) and their estimated token counts; no prompt text is stored or logged.

What it reports (the same causes as `harness-ledger doctor --requests`):
  model-switch, tools-changed, tools-reordered, json-key-order, whitespace, system-dynamic (a timestamp, date, id or
  number changed in the system prompt), system-edited, history-edited, history-truncated
  dynamic-in-prefix: a timestamp, date, UUID or request id in the tools or system prompt of a session's first request

Where it reports:
  Prometheus (when prometheus_client is installed; the proxy's /metrics):
    aiinfra_prefix_breaks_total{cause, model}         requests that broke their session's prefix
    aiinfra_prefix_broken_tokens_total{cause, model}  tokens re-prefilled because of it
    aiinfra_dynamic_in_prefix_total{kind, model}      first requests with a changing value in their prefix
  the log (logger "aiinfra.prefix_lint"): one warning per prompt template and cause, not one per request
  a JSON-lines file of events, counts and hashes only, when AIINFRA_PREFIX_LINT_LOG names one

LiteLLM proxy config:
  litellm_settings:
    callbacks: aiinfra_prefix_lint.proxy_handler_instance
(with this file on the proxy's Python path, e.g. next to config.yaml). The session comes from the request's
metadata.session_id (or litellm_session_id, or the "user" field); requests with none are linted for layout only.
"""
import hashlib
import json
import logging
import os
import re
import threading
import time
from collections import OrderedDict

try:  # the proxy provides it; the tests run without LiteLLM installed
    from litellm.integrations.custom_logger import CustomLogger
except ImportError:  # pragma: no cover - exercised only when LiteLLM is absent
    class CustomLogger:  # type: ignore
        pass

try:
    from prometheus_client import Counter
except ImportError:  # pragma: no cover
    Counter = None

LOG = logging.getLogger("aiinfra.prefix_lint")
DYNAMIC = [
    ("timestamp", re.compile(r"\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b")),
    ("date", re.compile(r"\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}/\d{1,2}/\d{2,4}|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,? \w+ \d{1,2})\b")),
    ("time", re.compile(r"\b\d{1,2}:\d{2}(?::\d{2})?\s?(?:[AaPp][Mm])?\b")),
    ("uuid", re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.I)),
    ("id", re.compile(r"\b(?:req|msg|run|sess|trace|span|call|chatcmpl)[-_][A-Za-z0-9]{6,}\b|\b[0-9a-f]{16,}\b", re.I)),
    ("number", re.compile(r"\b\d{3,}\b")),
]


def _h(s):
    return hashlib.sha256(s.encode("utf-8")).hexdigest()[:12]


def _j(v):
    return v if isinstance(v, str) else json.dumps(v, ensure_ascii=False, separators=(",", ":"))


def _canon(v):
    if isinstance(v, list):
        return [_canon(x) for x in v]
    if isinstance(v, dict):
        return {k: _canon(v[k]) for k in sorted(v)}
    return v


def _strip(s):
    for _, rx in DYNAMIC:
        s = rx.sub("∎", s)
    return s


def _ws(s):
    return re.sub(r"\s+", " ", s).strip()


def found(s):
    """The kinds of changing value in a text; each match is removed before the next kind is looked for."""
    out = []
    for kind, rx in DYNAMIC:
        if rx.search(s):
            out.append(kind)
            s = rx.sub("∎", s)
    return out


def segments(req):
    """A request's parts in the order a prompt cache sees them: tools, system, messages."""
    segs = []

    def add(kind, v, names=None):
        raw = _j(v)
        segs.append({"kind": kind, "raw": _h(raw), "canon": _h(_j(_canon(v))), "ws": _h(_ws(raw)), "dyn": _h(_ws(_strip(raw))),
                     "tokens": (len(raw) + 3) // 4, "dynamic": found(raw) if kind != "message" else [], "names": names})

    tools = req.get("tools") or req.get("functions")
    if isinstance(tools, list) and tools:
        add("tools", tools, [t.get("name") or (t.get("function") or {}).get("name") or "?" for t in tools if isinstance(t, dict)])
    msgs = req.get("messages") if isinstance(req.get("messages"), list) else []
    system, i0 = req.get("system"), 0
    if system is None:
        parts = []
        while i0 < len(msgs) and isinstance(msgs[i0], dict) and msgs[i0].get("role") in ("system", "developer"):
            parts.append(msgs[i0].get("content"))
            i0 += 1
        if parts:
            system = parts[0] if len(parts) == 1 else parts
    if system is not None:
        add("system", system)
    for m in msgs[i0:]:
        add("message", m)
    return segs


def diverge(prev_model, prev, model, cur):
    """Where and why this request stops matching the previous one, or None when the previous one is its prefix."""
    if prev_model and model and prev_model != model:
        return {"cause": "model-switch", "stable": 0, "patterns": []}
    stable = 0
    for i, a in enumerate(prev):
        b = cur[i] if i < len(cur) else None
        if b is None:
            return {"cause": "history-truncated", "stable": stable, "patterns": []}
        if a["kind"] != b["kind"]:
            k = "tools-changed" if "tools" in (a["kind"], b["kind"]) else "system-edited" if "system" in (a["kind"], b["kind"]) else "history-edited"
            return {"cause": k, "stable": stable, "patterns": []}
        if a["raw"] == b["raw"]:
            stable += a["tokens"]
            continue
        if a["canon"] == b["canon"]:
            cause = "json-key-order"
        elif a["ws"] == b["ws"]:
            cause = "whitespace"
        elif a["kind"] == "tools":
            same = len(a["names"]) == len(b["names"]) and sorted(a["names"]) == sorted(b["names"]) and a["names"] != b["names"]
            cause = "tools-reordered" if same else "tools-changed"
        elif a["dyn"] == b["dyn"]:
            cause = "system-dynamic" if a["kind"] == "system" else "history-edited"
        else:
            cause = "system-edited" if a["kind"] == "system" else "history-edited"
        pats = sorted(set(a["dynamic"]) | set(b["dynamic"])) if cause == "system-dynamic" else []
        return {"cause": cause, "stable": stable, "patterns": pats}
    return None


class PrefixLint(CustomLogger):
    def __init__(self, max_sessions=20000, log_file=None, now=time.time):
        self.sessions = OrderedDict()
        self.max_sessions = max_sessions
        self.warned = set()
        self.lock = threading.Lock()
        self.log_file = log_file if log_file is not None else os.environ.get("AIINFRA_PREFIX_LINT_LOG")
        self.now = now
        self.counts = {}
        self.metrics = None
        if Counter is not None:
            try:
                self.metrics = {
                    "breaks": Counter("aiinfra_prefix_breaks_total", "Requests that broke their session's prompt prefix", ["cause", "model"]),
                    "tokens": Counter("aiinfra_prefix_broken_tokens_total", "Tokens re-prefilled after a broken prefix", ["cause", "model"]),
                    "dynamic": Counter("aiinfra_dynamic_in_prefix_total", "First requests with a changing value in their prefix", ["kind", "model"]),
                }
            except ValueError:  # already registered (a second instance in one process): count locally only
                self.metrics = None

    @staticmethod
    def session_of(data):
        md = data.get("metadata") or {}
        for v in (md.get("session_id"), md.get("litellm_session_id"), data.get("litellm_session_id"), data.get("user")):
            if v:
                return str(v)
        return None

    def _event(self, ev):
        key = (ev["kind"], ev.get("cause") or ev.get("pattern"))
        self.counts[key] = self.counts.get(key, 0) + 1
        if self.log_file:
            try:
                with open(self.log_file, "a", encoding="utf-8") as f:
                    f.write(json.dumps(ev) + "\n")
            except OSError:
                pass

    def observe(self, data):
        """Lint one request body. Returns the events it produced (also counted, logged once per template and cause)."""
        if not isinstance(data, dict):
            return []
        model, session = str(data.get("model") or ""), self.session_of(data)
        segs = segments(data)
        prefix = [s for s in segs if s["kind"] != "message"]
        template = _h("|".join(s["canon"] if s["kind"] == "tools" else s["dyn"] for s in prefix))
        events, t = [], round(self.now(), 3)
        with self.lock:
            prev = self.sessions.pop(session, None) if session else None
            if session:
                self.sessions[session] = (model, segs)
                while len(self.sessions) > self.max_sessions:
                    self.sessions.popitem(last=False)
        if prev is None:
            total, pos = sum(s["tokens"] for s in prefix), 0
            for s in prefix:
                for kind in s["dynamic"]:
                    if kind in ("number", "time"):
                        continue
                    events.append({"t": t, "kind": "dynamic-in-prefix", "pattern": kind, "segment": s["kind"], "at": round(pos / total, 3) if total else 0, "template": template, "model": model, "session": session})
                pos += s["tokens"]
        else:
            d = diverge(prev[0], prev[1], model, segs)
            if d:
                prev_total = sum(s["tokens"] for s in prev[1])
                lost = max(0, min(prev_total, sum(s["tokens"] for s in segs)) - d["stable"])
                events.append({"t": t, "kind": "prefix-break", "cause": d["cause"], "tokens": lost, "patterns": d["patterns"], "template": template, "model": model, "session": session})
        for ev in events:
            self._event(ev)
            if self.metrics:
                if ev["kind"] == "prefix-break":
                    self.metrics["breaks"].labels(ev["cause"], model).inc()
                    self.metrics["tokens"].labels(ev["cause"], model).inc(ev["tokens"])
                else:
                    self.metrics["dynamic"].labels(ev["pattern"], model).inc()
            wkey = (template, ev.get("cause") or ev.get("pattern"))
            if wkey not in self.warned:
                self.warned.add(wkey)
                if ev["kind"] == "prefix-break":
                    LOG.warning("aiinfra prefix lint: %s broke the prompt prefix (%s tokens re-prefilled%s; template %s, model %s)",
                                ev["cause"], ev["tokens"], ", " + "/".join(ev["patterns"]) if ev["patterns"] else "", template, model)
                else:
                    LOG.warning("aiinfra prefix lint: a %s in the %s, %d%% into the prefix, will break the cache on every request (template %s, model %s)",
                                ev["pattern"], "system prompt" if ev["segment"] == "system" else "tool definitions", int(100 * ev["at"]), template, model)
        return events

    # LiteLLM proxy hook: called with the request body before it is sent; returned unchanged
    async def async_pre_call_hook(self, user_api_key_dict, cache, data, call_type):
        try:
            self.observe(data)
        except Exception as e:  # pragma: no cover - a linter must never fail a request
            LOG.debug("aiinfra prefix lint skipped a request: %s", e)
        return data


proxy_handler_instance = PrefixLint()
