"""67+AI 計時顯示 + Step 5 思考自動離線測試。

- 等待中 Thinking/Generating 計時器：量化為完整 5 的倍數（不變）。
- First token / Thought for：實際量測秒數（四捨五入整數，不量化）。
- Thought for：到最終回答首個可見 token 為止，含工具回合、不含 Generating。
- Step 5（stepfun）：不送 reasoning_effort（自動）；MiniMax 維持 low。
以真 discord.py 抽取 main.py 節點執行，stub 串流/工具。
"""
import ast
import asyncio
import json
import logging
import pathlib
import re
import time
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT_ASSIGN = {
    "AI_LOADING_EMOJI", "AI_EMOJI_SEARCH", "AI_EMOJI_TOOL", "AI_EMOJI_CONNECTOR",
    "AI_CONNECTOR_STEP_LABELS", "AI_EMOJI_ASK",
    "AI_EMOJI_SUCCESS", "AI_EMOJI_FAIL", "AI_PROGRESS_LABEL", "AI_TOOL_LABELS",
    "_NV_FAMILY_KEYS", "AGENT_TOOLS", "READ_TOOLS", "MEMORY_TOOLS",
    "SEND_AS_FILE_TOOL", "SEARCH_WEB_TOOL", "AI_READ_TOOL_NAMES",
    "AI_MANAGEMENT_TOOL_NAMES", "AI_MEMORY_TOOL_NAMES",
    "AI_SEARCH_WEB_TOOL_NAME", "AI_FETCH_WEBPAGE_TOOL_NAME",
    "FETCH_WEBPAGE_TOOL", "AI_GITHUB_TOOL_NAME", "AI_GITHUB_MAX_PER_TURN", "AI_GITHUB_TIMEOUT_SEC", "AI_GITHUB_CONTENT_MAX_CHARS", "AI_GITHUB_API_BASE", "AI_GITHUB_SEARCH_TYPES", "AI_GITHUB_PROMPT", "GITHUB_LOOKUP_TOOL", "AI_SITE_TOOL_NAMES", "AI_SITE_MAX_PER_TURN", "AI_SITE_TIMEOUT_SEC", "AI_SITE_CONTENT_MAX_CHARS", "AI_SITE_UA", "AI_SITE_CONNECTORS_PROMPT", "AI_SITE_CONNECTOR_TOOLS", "AI_SITE_TOOL_NAMES", "AI_SITE_MAX_PER_TURN", "AI_SITE_TIMEOUT_SEC", "AI_SITE_CONTENT_MAX_CHARS", "AI_SITE_UA", "AI_SITE_CONNECTORS_PROMPT", "AI_SITE_CONNECTOR_TOOLS",   "AI_FETCH_MAX_PER_TURN", "AI_TOOL_MAX_ROUNDS",
    "AI_REPLY_MAX_CHARS", "AI_FILE_MAX_CHARS", "AI_FILE_SUMMARY_MAX_CHARS",
    "AI_READ_CHANNEL_MAX_LIMIT", "AI_READ_CHANNEL_DEFAULT_LIMIT",
    "AI_SEARCH_MAX_MATCHES", "AI_LIST_CHANNELS_MAX", "AI_SEARCH_MAX_RESULTS", "AI_SEARCH_DEFAULT_RESULTS", "AI_SEARCH_TIME_RANGES",
    "AI_MEMORY_MAX_WRITES_PER_TURN", "AI_MEMORY_MAX_KEY_CHARS",
    "AI_MEMORY_MAX_CHARS_PER_MEMORY", "AI_MEMORY_SEARCH_MAX_RESULTS",
    "AI_READ_RESULT_MAX_CHARS", "AI_SEARCH_SUMMARY_MAX_CHARS",
    "AI_SEARCH_MAX_CITATIONS", "AI_SEARCH_TIMEOUT_SEC", "AI_SEARCH_PROMPT",
    "AI_RUN_CODE_TOOL_NAME", "AI_DESTRUCTIVE_TOOL_NAMES",
    "_THOUGHT_LINE_RE", "_AI_STEP_LINE_RE", "_SEARCH_FAILED_LINE_RE",
    "AI_DETECT_SPAM_TOOL_NAME", "DETECT_SPAM_TOOL_NAME",
    "AI_SPAM_TOOL_NAME", "DETECT_SPAM_TOOL", "AI_DETECT_SPAM_TOOL",
}
WANT_FUNC = {
    "_lookup_tool_schema",
    "_fmt_elapsed", "_ai_timer_suffix", "_fmt_actual_secs", "_fmt_thought_dur",
    "_fmt_thought_secs", "_ai_tool_label", "_ai_progress_view",
    "_ai_step_detail_text", "_ai_step_done_line", "_ai_step_complete",
    "_ai_step_start", "_ai_step_fail", "_ai_progress_final_text",
    "_ai_current_step_line", "_ai_status_connecting", "run_agent_completion",
    "_strip_leading_thought_lines", "execute_detect_spam_tool",
    "_ai_detect_spam", "detect_spam",
}


def build_ns(**overrides):
    import discord
    from discord import ui

    ns = {
        "discord": discord, "ui": ui, "re": re, "json": json,
        "asyncio": asyncio, "time": time,
        "logger": logging.getLogger("test"),
    }
    ns.update(overrides)
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name) \
                and node.targets[0].id in WANT_ASSIGN:
            nodes.append(node)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) \
                and node.name in WANT_FUNC:
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "<extract>", "exec"), ns)
    return ns


def view_text(view):
    texts, stack = [], list(getattr(view, "children", []) or [])
    while stack:
        item = stack.pop(0)
        content = getattr(item, "content", None)
        if isinstance(content, str):
            texts.append(content)
        stack.extend(getattr(item, "children", []) or [])
    return "\n".join(texts)


class FormatterTest(unittest.TestCase):
    def setUp(self):
        try:
            import discord  # noqa: F401
        except ImportError:
            self.skipTest("discord.py not installed")
        self.ns = build_ns()

    def test_waiting_timer_quantized_to_5(self):
        f = self.ns["_fmt_elapsed"]
        self.assertEqual(f(0), "5s")
        self.assertEqual(f(7), "5s")
        self.assertEqual(f(12), "10s")
        self.assertEqual(f(63), "1m0s")
        self.assertEqual(f(110), "1m50s")

    def test_actual_secs_not_quantized(self):
        f = self.ns["_fmt_actual_secs"]
        self.assertEqual(f(7), "7s")
        self.assertEqual(f(7.6), "8s")
        self.assertEqual(f(7.4), "7s")
        self.assertEqual(f(0.4), "1s")   # >0 最小 1s
        self.assertEqual(f(83), "1m23s")
        self.assertEqual(f(None), "0s")

    def test_thought_dur_actual(self):
        f = self.ns["_fmt_thought_dur"]
        self.assertEqual(f(17), "17s")       # 不再量化成 15s
        self.assertEqual(f(17.6), "18s")
        self.assertEqual(f(65), "1m 5s")
        self.assertEqual(f(0.5), "1s")       # <1 秒最小顯示 1s（OSLF 2026-12-19）
        self.assertEqual(f(0), "1s")
        self.assertEqual(f(None), "")
        self.assertEqual(self.ns["_fmt_thought_secs"](17),
                         "-# **Worked for 17s**")

    def test_generating_view_first_token_actual_timer_quantized(self):
        view = self.ns["_ai_progress_view"]("writing", elapsed=12,
                                            first_token=7)
        txt = view_text(view)
        self.assertIn("Generating｜10s", txt)          # 等待計時量化
        self.assertIn("First token in 7s", txt)      # 實際秒數

    def test_thinking_view_timer_quantized(self):
        view = self.ns["_ai_progress_view"]("thinking", elapsed=12)
        self.assertIn("Thinking｜10s", view_text(view))


class Step5AutoTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        try:
            import discord  # noqa: F401
        except ImportError:
            self.skipTest("discord.py not installed")
        self.captured = []

        async def fake_stream(client, kw, first_token_timeout,
                              total_timeout=240.0, status_slot=None, **_kw):
            self.captured.append(kw)
            if status_slot is not None:
                status_slot["phase"] = "writing"
                status_slot["t0"] = time.monotonic()
                status_slot["first_token"] = 7.0
            # 首 token 之後的 Generating 串流時間（不應計入 Thought）
            await asyncio.sleep(0.6)
            return "answer", [], {"role": "assistant", "content": "answer"}, 7.0

        self.ns = build_ns(_stream_once=fake_stream)
        self.run = self.ns["run_agent_completion"]

    async def _call(self, model):
        status = {"phase": "connecting", "t0": time.monotonic(), "tool": ""}
        return await self.run(
            object(), model, [{"role": "user", "content": "hi"}],
            None, object(), use_tools=False, status_slot=status)

    async def test_step5_sends_no_reasoning_effort(self):
        text, _, _, think = await self._call("stepfun-ai/step-5-preview")
        self.assertEqual(text, "answer")
        kw = self.captured[-1]
        self.assertNotIn("reasoning_effort", kw)
        self.assertNotIn("reasoning_effort",
                         kw.get("extra_body") or {})
        # Thought ≈ 首 token 前的 7s，不含 0.6s Generating
        self.assertGreater(think, 6.9)
        self.assertLess(think, 7.3)

    async def test_minimax_stays_low(self):
        await self._call("minimaxai/minimax-m3.1-flash")
        kw = self.captured[-1]
        self.assertEqual((kw.get("extra_body") or {}).get("reasoning_effort"),
                         "low")


class ThoughtToolRoundsTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        try:
            import discord  # noqa: F401
        except ImportError:
            self.skipTest("discord.py not installed")
        self.calls = 0

        async def fake_stream(client, kw, first_token_timeout,
                              total_timeout=240.0, status_slot=None, **_kw):
            self.calls += 1
            if self.calls == 1:
                # 工具回合：思考 0.4s 後回工具呼叫（全算思考）
                await asyncio.sleep(0.4)
                call = {"id": "c1", "name": "memory_search",
                        "arguments": "{}"}
                return None, [call], {"role": "assistant", "content": None,
                                       "tool_calls": []}, 0.4
            if status_slot is not None:
                status_slot["phase"] = "writing"
                status_slot["t0"] = time.monotonic()
                status_slot["first_token"] = 3.0
            await asyncio.sleep(0.3)  # Generating，不計入
            return "final", [], {"role": "assistant", "content": "final"}, 3.0

        self.ns = build_ns(
            _stream_once=fake_stream,
            execute_memory_tool=lambda name, args, invoker: "ok",
        )
        self.run = self.ns["run_agent_completion"]

    async def test_thought_includes_tool_rounds_excludes_generating(self):
        status = {"phase": "connecting", "t0": time.monotonic(), "tool": ""}
        text, _, _, think = await self.run(
            object(), "stepfun-ai/step-5-preview",
            [{"role": "user", "content": "hi"}], None, object(),
            use_tools=False, allow_memory_tools=True, status_slot=status)
        self.assertEqual(text, "final")
        # 0.4s 工具回合 + 最終回合首 token 前 3s ≈ 3.4s；不含 0.3s Generating
        self.assertGreater(think, 3.3)
        self.assertLess(think, 3.65)


class SourceAuditTest(unittest.TestCase):
    def test_stepfun_branch_automatic(self):
        self.assertIn('if "stepfun" in m or "inkling" in m', SRC)
        self.assertIn('elif "minimax" in m:', SRC)
        self.assertNotIn('if "stepfun" in m or "minimax" in m:', SRC)

    def test_no_quantized_thought_or_first_token(self):
        self.assertNotIn("max(5, (int(sec) // 5) * 5)", SRC)
        self.assertNotIn("max(5, (int(_ts) // 5) * 5)", SRC)
        self.assertIn("_fmt_actual_secs(ft", SRC)


if __name__ == "__main__":
    unittest.main()
