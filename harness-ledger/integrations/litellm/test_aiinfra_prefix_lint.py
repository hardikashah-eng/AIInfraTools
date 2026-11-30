"""Tests for the LiteLLM prefix linter (standard library only: python3 -m unittest discover -s . -p 'test_*.py')."""
import asyncio
import json
import logging
import os
import tempfile
import unittest

import aiinfra_prefix_lint as L

SYS = "You are a support agent. " * 200
TOOLS = [{"type": "function", "function": {"name": n, "parameters": {"type": "object", "properties": {"a": {"type": "string"}, "b": {"type": "number"}}}}} for n in ("read", "grep")]


def req(session, messages, system=SYS, tools=TOOLS, model="m"):
    body = {"model": model, "messages": [{"role": "system", "content": system}] + messages, "metadata": {"session_id": session}}
    if tools is not None:
        body["tools"] = tools
    return body


class PrefixLintTest(unittest.TestCase):
    def setUp(self):
        logging.getLogger("aiinfra.prefix_lint").setLevel(logging.CRITICAL)
        self.lint = L.PrefixLint(max_sessions=3, log_file="", now=lambda: 1000.0)
        self.lint.metrics = None

    def causes(self, session, a, b):
        self.lint.observe(a)
        return [e.get("cause") for e in self.lint.observe(b) if e["kind"] == "prefix-break"]

    def test_appending_is_a_full_hit(self):
        u = [{"role": "user", "content": "hi"}]
        self.assertEqual(self.causes("s", req("s", u), req("s", u + [{"role": "assistant", "content": "ok"}, {"role": "user", "content": "more"}])), [])

    def test_each_way_a_prefix_breaks(self):
        u = [{"role": "user", "content": "hi"}]
        swapped = [TOOLS[1], TOOLS[0]]
        keyed = [{"function": TOOLS[0]["function"], "type": "function"}, TOOLS[1]]
        keyed[0]["function"] = {"parameters": TOOLS[0]["function"]["parameters"], "name": "read"}
        cases = {
            "tools-reordered": req("a", u, tools=swapped),
            "tools-changed": req("b", u, tools=TOOLS[:1]),
            "json-key-order": req("c", u, tools=keyed),
            "system-dynamic": req("d", u, system=SYS + " Now: 2026-11-29T10:05Z"),
            "system-edited": req("e", u, system="You are terse."),
            "whitespace": req("f", u, system=SYS.replace(". ", ".  ")),
            "model-switch": req("g", u, model="other"),
            "history-edited": req("h", [{"role": "user", "content": "HI"}]),
            "history-truncated": req("i", []),
        }
        for cause, second in cases.items():
            s = second["metadata"]["session_id"]
            first_sys = SYS + " Now: 2026-11-29T10:00Z" if cause == "system-dynamic" else SYS
            first = req(s, u + ([{"role": "assistant", "content": "x"}] if cause == "history-truncated" else []), system=first_sys)
            self.assertEqual(self.causes(s, first, second), [cause], cause)

    def test_system_dynamic_names_the_pattern_and_counts_tokens(self):
        a = req("t", [{"role": "user", "content": "q"}], system="Now 2026-11-29T10:00Z. " + SYS)
        b = req("t", [{"role": "user", "content": "q"}], system="Now 2026-11-29T10:01Z. " + SYS)
        self.lint.observe(a)
        ev = self.lint.observe(b)[0]
        self.assertEqual(ev["patterns"], ["timestamp"])
        self.assertGreater(ev["tokens"], 1000)
        self.assertNotIn("content", json.dumps(ev))

    def test_dynamic_in_prefix_on_a_first_request(self):
        evs = self.lint.observe(req("n", [{"role": "user", "content": "x"}], system="Request req_ab12cd34ef at 2026-11-29T10:00Z. " + SYS))
        self.assertEqual(sorted(e["pattern"] for e in evs), ["id", "timestamp"])
        self.assertTrue(all(e["segment"] == "system" and 0 < e["at"] < 0.2 for e in evs), "the system prompt comes after the tools")
        self.assertEqual(self.lint.observe(req("n2", [], system="Version 1.2.300 at 10:30")), [], "numbers and clock times alone are not flagged")

    def test_sessions_from_metadata_or_user_and_none(self):
        self.assertEqual(L.PrefixLint.session_of({"metadata": {"litellm_session_id": "x"}}), "x")
        self.assertEqual(L.PrefixLint.session_of({"user": "u1"}), "u1")
        self.assertIsNone(L.PrefixLint.session_of({}))
        body = {"model": "m", "messages": [{"role": "user", "content": "a"}]}
        self.assertEqual(self.lint.observe(body), [])
        self.assertEqual(self.lint.observe(dict(body, messages=[])), [], "no session: layout only, never a break")
        self.assertEqual(self.lint.observe("junk"), [])

    def test_bounded_session_memory_and_anthropic_system_field(self):
        for i in range(5):
            self.lint.observe(req(f"s{i}", []))
        self.assertEqual(len(self.lint.sessions), 3)
        a = {"model": "claude", "system": [{"type": "text", "text": SYS}], "messages": [{"role": "user", "content": "q"}], "metadata": {"session_id": "an"}}
        self.lint.observe(a)
        b = dict(a, system=[{"type": "text", "text": "different"}])
        self.assertEqual([e["cause"] for e in self.lint.observe(b)], ["system-edited"])

    def test_events_file_counts_and_one_warning_per_template_and_cause(self):
        with tempfile.TemporaryDirectory() as d:
            f = os.path.join(d, "events.jsonl")
            lint = L.PrefixLint(log_file=f, now=lambda: 5.0)
            lint.metrics = None
            with self.assertLogs("aiinfra.prefix_lint", level=logging.WARNING) as logs:
                for k in range(3):
                    lint.observe(req("w", [], system=SYS + f" Now 2026-11-29T10:0{k}Z"))
            self.assertEqual(len([m for m in logs.output if "system-dynamic" in m]), 1)
            with open(f, encoding="utf-8") as fh:
                rows = [json.loads(x) for x in fh]
            self.assertEqual([r["kind"] for r in rows], ["dynamic-in-prefix", "prefix-break", "prefix-break"])
            self.assertEqual(lint.counts[("prefix-break", "system-dynamic")], 2)

    def test_proxy_hook_returns_the_request_unchanged(self):
        body = req("p", [{"role": "user", "content": "x"}])
        out = asyncio.run(self.lint.async_pre_call_hook(None, None, body, "completion"))
        self.assertIs(out, body)
        self.assertIsInstance(L.proxy_handler_instance, L.PrefixLint)

    def test_found_strips_progressively(self):
        self.assertEqual(L.found("at 2026-11-29T10:00:00Z"), ["timestamp"])
        self.assertEqual(L.found("nothing"), [])


if __name__ == "__main__":
    unittest.main()
