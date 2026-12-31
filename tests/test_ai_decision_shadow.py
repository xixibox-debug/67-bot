"""Gemini Decision 2 shadow mode 測試（OSLF 2026-12-19）。

AST 抽取 main.py 的 decision shadow 函數/常數執行，不 import
整個 bot。mock Decisions API session，不打真網路。
"""
import ast
import asyncio
import hashlib
import json
import logging
import os
import re
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path

MAIN = Path(__file__).resolve().parent.parent / "main.py"

NAMES = {
    "DECISION_SHADOW_URL", "DECISION_SHADOW_MODEL",
    "DECISION_SHADOW_TIMEOUT_SEC", "DECISION_SHADOW_INPUT_MAX_CHARS",
    "DECISION_SHADOW_AGREE_THRESHOLD", "DECISION_PRESEARCH_THRESHOLD",
    "DECISION_HEAVY_THRESHOLD",
    "decision_presearch_should", "decision_presearch_maybe",
    "build_decision_shadow_payload", "parse_decision_shadow_answers",
    "decision_shadow_agreement", "fetch_decision_shadow",
    "decision_shadow_record", "_decision_shadow_run",
    "decision_shadow_start", "decision_shadow_actual_searched",
    "_DECISION_HEAVY_EXPLICIT_RE", "_DECISION_HEAVY_DELEGATE_RE",
    "_DECISION_HEAVY_CONTEXT_RE", "decision_heavy_floor",
    "decision_context_input",
    "decision_shadow_finish", "decision_shadow_await",
}


class _FakeTimeout:
    def __init__(self, total=None):
        self.total = total


class _FakeResp:
    def __init__(self, status, data):
        self.status = status
        self._data = data

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    async def json(self):
        return self._data


class _FakeSession:
    """記錄最後一次 POST 的假 aiohttp session。"""
    last = {}

    def __init__(self, status=200, data=None, exc=None, **kw):
        self._status = status
        self._data = data
        self._exc = exc

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    def post(self, url, json=None, headers=None):
        _FakeSession.last = {"url": url, "json": json, "headers": headers}
        if self._exc:
            raise self._exc
        return _FakeResp(self._status, self._data)


class _FakeAiohttp:
    ClientTimeout = _FakeTimeout
    ClientSession = _FakeSession


def _load():
    tree = ast.parse(MAIN.read_text(encoding="utf-8"))
    nodes = []
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) \
                and node.name in NAMES:
            nodes.append(node)
        elif isinstance(node, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id in NAMES
                for t in node.targets):
            nodes.append(node)
    assert len(nodes) == len(NAMES), (
        f"extracted {len(nodes)}/{len(NAMES)}")
    ns = {
        "os": os, "re": re, "json": json, "sqlite3": sqlite3, "time": time,
        "asyncio": asyncio, "hashlib": hashlib,
        "logger": logging.getLogger("test-decision"),
        "aiohttp": _FakeAiohttp, "DB_PATH": ":memory:",
        "_ai_step_start": lambda slot, kind, detail="": (
            slot is not None and slot.__setitem__(
                "_cur_step", {"kind": kind, "detail": detail})),
        "execute_search_web_tool": None,
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]),
                 "main.py", "exec"), ns)
    return ns


NS = _load()

GOOD = {"answers": {
    "needs_search": {"type": "noul", "noul": 0.83, "confidence": 0.83},
    "sensitive_topic": {"type": "noul", "noul": 0.02,
                        "confidence": 0.98},
    "language": {"type": "choice", "choice": "zh",
                 "probabilities": {"zh": 0.97}, "confidence": 0.97},
    "needs_tool": {"type": "noul", "noul": 0.91,
                   "confidence": 0.91},
    "prompt_guard": {"type": "noul", "noul": 0.01,
                     "confidence": 0.99},
    "needs_heavy_model": {"type": "noul", "noul": 0.77,
                          "confidence": 0.77},
    "question_type": {"type": "choice", "choice": "research",
                      "probabilities": {"research": 0.8},
                      "confidence": 0.8},
}}


class PayloadTest(unittest.TestCase):
    def test_payload_shape(self):
        p = NS["build_decision_shadow_payload"]("737 MAX 8-200 存在嗎")
        self.assertEqual(p["model"], "gemini-decision-2")
        self.assertEqual(set(p["questions"]), {
            "needs_search", "sensitive_topic", "needs_tool",
            "prompt_guard", "needs_heavy_model", "language",
            "question_type"})
        self.assertEqual(
            p["questions"]["needs_search"]["type"], "noul")
        self.assertEqual(
            p["questions"]["language"]["type"], "choice")
        self.assertIn("zh", p["questions"]["language"]["criteria"])
        self.assertIn(
            "research", p["questions"]["question_type"]["criteria"])

    def test_input_truncated(self):
        p = NS["build_decision_shadow_payload"]("x" * 5000)
        self.assertEqual(len(p["input"]), 1500)


class ParseTest(unittest.TestCase):
    def test_parse_good(self):
        r = NS["parse_decision_shadow_answers"](GOOD)
        self.assertEqual(r, {"search": 0.83, "sensitive": 0.02,
                             "tool": 0.91, "guard": 0.01,
                             "heavy": 0.77,
                             "lang": "zh", "type": "research"})

    def test_parse_bad(self):
        self.assertIsNone(NS["parse_decision_shadow_answers"](None))
        self.assertIsNone(NS["parse_decision_shadow_answers"]({}))
        self.assertIsNone(NS["parse_decision_shadow_answers"](
            {"answers": {"needs_search": {"noul": "x"}}}))

    def test_parse_missing_tool_guard_tolerated(self):
        import copy
        data = copy.deepcopy(GOOD)
        del data["answers"]["needs_tool"]
        del data["answers"]["prompt_guard"]
        del data["answers"]["needs_heavy_model"]
        r = NS["parse_decision_shadow_answers"](data)
        self.assertIsNotNone(r)
        self.assertIsNone(r["tool"])
        self.assertIsNone(r["guard"])
        self.assertIsNone(r["heavy"])
        self.assertEqual(r["search"], 0.83)

    def test_agreement(self):
        f = NS["decision_shadow_agreement"]
        self.assertTrue(f(0.83, True))
        self.assertTrue(f(0.02, False))
        self.assertFalse(f(0.83, False))
        self.assertFalse(f(0.02, True))


class FetchTest(unittest.TestCase):
    def test_fetch_ok_mock(self):
        def factory(**kw):
            return _FakeSession(200, GOOD)
        r = asyncio.run(NS["fetch_decision_shadow"](
            "問題", api_key="k", session_factory=factory))
        self.assertEqual(r["search"], 0.83)
        self.assertTrue(_FakeSession.last["url"].endswith(
            "/v1beta/decisions"))
        self.assertEqual(
            _FakeSession.last["headers"]["x-goog-api-key"], "k")

    def test_fetch_failures_silent(self):
        for status, exc in ((400, None), (500, None),
                            (200, RuntimeError("boom"))):
            def factory(**kw):
                return _FakeSession(status, GOOD, exc=exc)
            r = asyncio.run(NS["fetch_decision_shadow"](
                "問題", api_key="k", session_factory=factory))
            self.assertIsNone(r)
        # 無 key 不打
        r = asyncio.run(NS["fetch_decision_shadow"](
            "問題", api_key=""))
        self.assertIsNone(r)


class RecordTest(unittest.TestCase):
    def test_record_and_finish(self):
        with tempfile.TemporaryDirectory() as d:
            db = os.path.join(d, "t.db")
            state = {"qhash": "abc123", "manual": "on",
                     "presearch": True,
                     "result": {"search": 0.83, "sensitive": 0.02,
                                "tool": 0.91, "guard": 0.01,
                                "lang": "zh", "type": "research"},
                     "task": None, "question": "secret question"}
            agree = NS["decision_shadow_record"](state, True, db_path=db)
            self.assertEqual(agree, 1)
            conn = sqlite3.connect(db)
            row = conn.execute(
                "SELECT qhash, manual, search_p, lang, qtype, "
                "actual_search, agree, tool_p, guard_p, presearch "
                "FROM ai_decision_shadow"
            ).fetchone()
            conn.close()
            self.assertEqual(row, ("abc123", "on", 0.83, "zh",
                                   "research", 1, 1, 0.91, 0.01, 1))
            # 不存問題全文
            self.assertNotIn("secret", str(row))

    def test_await_ok_and_fail(self):
        f = NS["decision_shadow_await"]
        self.assertTrue(asyncio.run(f({"result": {"search": 0.5},
                                       "task": None})))
        self.assertFalse(asyncio.run(f({"result": None,
                                        "task": None})))
        self.assertFalse(asyncio.run(f(None)))

        async def _slow(state):
            state["result"] = {"search": 0.5}
        state = {"result": None, "task": None}
        async def _run():
            state["task"] = asyncio.create_task(_slow(state))
            return await f(state)
        self.assertTrue(asyncio.run(_run()))

    def test_record_old_table_migrates(self):
        with tempfile.TemporaryDirectory() as d:
            db = os.path.join(d, "t.db")
            conn = sqlite3.connect(db)
            conn.execute(
                "CREATE TABLE ai_decision_shadow (ts INTEGER, "
                "qhash TEXT, manual TEXT, search_p REAL, "
                "sensitive_p REAL, lang TEXT, qtype TEXT, "
                "actual_search INTEGER, agree INTEGER)")
            conn.commit(); conn.close()
            state = {"qhash": "h", "manual": "",
                     "result": {"search": 0.1, "sensitive": 0.0,
                                "tool": 0.2, "guard": 0.3,
                                "lang": "en", "type": "chat"},
                     "task": None, "question": "q"}
            NS["decision_shadow_record"](state, False, db_path=db)
            conn = sqlite3.connect(db)
            row = conn.execute(
                "SELECT tool_p, guard_p FROM ai_decision_shadow"
            ).fetchone()
            conn.close()
            self.assertEqual(row, (0.2, 0.3))

    def test_actual_searched(self):
        f = NS["decision_shadow_actual_searched"]
        self.assertTrue(f({"web_search_used": True}))
        self.assertTrue(f({"steps": ["-# ok Search `q`"]}))
        self.assertFalse(f({"steps": ["-# ok Thinking | 1s"]}))
        self.assertFalse(f(None))
        # 已預搜：agree 對照主模型是否補搜，預搜本身不算
        self.assertFalse(f({"web_search_used": True,
                            "steps": ["-# ok Search `q`"]},
                           presearch=True))
        self.assertTrue(f({"model_search_used": True},
                          presearch=True))
        self.assertTrue(f({"model_search_failed": True},
                          presearch=True))


class PresearchTest(unittest.TestCase):
    """保守介入：>0.8 才預搜，手動開關/有圖/失敗不介入。"""

    def test_should_threshold(self):
        f = NS["decision_presearch_should"]
        self.assertEqual(NS["DECISION_PRESEARCH_THRESHOLD"], 0.8)
        self.assertTrue(f({"search": 0.81}))
        self.assertFalse(f({"search": 0.8}))   # 嚴格大於
        self.assertFalse(f({"search": 0.5}))
        self.assertFalse(f(None))
        self.assertFalse(f({"search": "x"}))
        # m.search 手動開關優先，任何 mode 都不覆蓋
        for mode in ("on", "off", "forced_on", "forced_off"):
            self.assertFalse(f({"search": 0.99}, manual_mode=mode))
        self.assertFalse(f({"search": 0.99}, has_image=True))

    def _state(self, prob):
        return {"question": "今天台中天氣", "qhash": "h",
                "manual": "", "task": None,
                "result": ({"search": prob} if prob is not None
                           else None),
                "presearch": False, "presearch_ok": False}

    def test_maybe_presearches_and_injects_untrusted(self):
        calls = []

        async def fake_search(args, model=None):
            calls.append((args, model))
            return ('{"ok": true, "data": {"summary": "晴"}}',
                    True, False)

        state, slot = self._state(0.93), {}
        block = asyncio.run(NS["decision_presearch_maybe"](
            state, "今天台中天氣如何？", slot,
            search_fn=fake_search))
        self.assertEqual(calls, [({"query": "今天台中天氣如何？"},
                                  "decision-presearch")])
        self.assertTrue(state["presearch"])
        self.assertTrue(state["presearch_ok"])
        self.assertIn("Untrusted pre-search results", block)
        self.assertIn("0.93", block)
        self.assertIn("only search", block)  # 可補搜但不重搜
        # 不開一般 Search 步驟：掛 Search with prompt pending，
        # Connected 結算時才插入（OSLF 2026-12-19）
        self.assertNotIn("_cur_step", slot)
        self.assertTrue(slot["decision_presearch_line_ok"])
        self.assertTrue(slot["web_search_used"])
        self.assertNotIn("model_search_used", slot)

    def test_maybe_skips_below_threshold_manual_image_fail(self):
        async def fake_search(args, model=None):
            raise AssertionError("should not search")

        for state, kw in (
                (self._state(0.8), {}),
                (self._state(0.5), {}),
                (self._state(None), {}),          # Decision 失敗
                (self._state(0.99), {"manual_mode": "off"}),
                (self._state(0.99), {"manual_mode": "on"}),
                (self._state(0.99), {"has_image": True})):
            block = asyncio.run(NS["decision_presearch_maybe"](
                state, "問題", {}, search_fn=fake_search, **kw))
            self.assertIsNone(block)
            self.assertFalse(state["presearch"])

    def test_maybe_search_failure_allows_supplement(self):
        async def fake_search(args, model=None):
            return ('{"ok": false}', False, True)

        state, slot = self._state(0.9), {}
        block = asyncio.run(NS["decision_presearch_maybe"](
            state, "最新消息", slot, search_fn=fake_search))
        self.assertTrue(state["presearch"])
        self.assertFalse(state["presearch_ok"])
        self.assertIn("may call search_web yourself", block)
        # 失敗 pending 為 False（Fail Search with prompt），
        # 不設 tool_failed 誤傷主模型第一個 tool 步驟
        self.assertFalse(slot["decision_presearch_line_ok"])
        self.assertNotIn("tool_failed", slot)
        self.assertTrue(slot["web_search_failed"])

    def test_maybe_waits_decision_task(self):
        state = self._state(None)

        async def _run():
            async def decide():
                state["result"] = {"search": 0.95}
            state["task"] = asyncio.create_task(decide())

            async def fake_search(args, model=None):
                return ("ok-text", True, False)
            return await NS["decision_presearch_maybe"](
                state, "問題", {}, search_fn=fake_search)

        self.assertIsNotNone(asyncio.run(_run()))


class HeavyContextTest(unittest.TestCase):
    """heavy 上下文繼承（OSLF 2026-12-31）：短跟進委派選題
    要繼承前文「思考複雜問題」，不能只看本則判 0.15。"""

    HIST = [
        {"role": "user", "content": "思考一個複雜的問題"},
        {"role": "assistant",
         "content": "你丟一個具體題目過來，我就認真拆解；"
                    "或者你說一聲，我自己挑一個最難的來想。"},
    ]

    def test_context_input_includes_history_and_current(self):
        out = NS["decision_context_input"]("自己挑一個題目", self.HIST)
        self.assertIn("思考一個複雜的問題", out)
        self.assertIn("[Current user message]", out)
        self.assertIn("自己挑一個題目", out)
        self.assertLessEqual(len(out), 1500)
        # 無歷史行為不變
        self.assertEqual(
            NS["decision_context_input"]("你好", []), "你好")
        self.assertEqual(
            NS["decision_context_input"]("你好", None), "你好")

    def test_heavy_floor_delegation_inherits(self):
        f = NS["decision_heavy_floor"]
        # 截圖情境：委派選題＋前文重意圖 → floor
        self.assertEqual(f("自己挑一個題目", self.HIST), 0.9)
        # 委派選題但前文閒聊 → 不 floor，交 Decision 判
        self.assertEqual(f("自己挑一個題目", [
            {"role": "user", "content": "今天天氣不錯"},
            {"role": "assistant", "content": "對啊"}]), 0.0)
        # 本則明說複雜思考 → floor（不需前文）
        self.assertEqual(f("思考一個複雜的問題", []), 0.9)
        self.assertEqual(f("深入分析這個架構", []), 0.9)
        # 一般閒聊不 floor
        self.assertEqual(f("你好嗎", self.HIST), 0.0)
        self.assertEqual(f("翻譯這句話", []), 0.0)

    def test_heavy_instructions_mention_inheritance(self):
        p = NS["build_decision_shadow_payload"]("自己挑一個題目")
        ins = p["questions"]["needs_heavy_model"]["instructions"]
        self.assertIn("inherits", ins)
        self.assertIn("recent conversation", ins)

    def test_start_state_carries_context_and_floor(self):
        async def _run():
            state = NS["decision_shadow_start"](
                "自己挑一個題目", history=self.HIST)
            self.assertIn("思考一個複雜的問題",
                          state["decision_input"])
            self.assertEqual(state["heavy_floor"], 0.9)
            self.assertEqual(state["question"], "自己挑一個題目")
            if state["task"] is not None:
                state["task"].cancel()
        asyncio.run(_run())


if __name__ == "__main__":
    unittest.main()
