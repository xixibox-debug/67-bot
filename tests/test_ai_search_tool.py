"""67+AI search_web 工具離線測試。

模型自己呼叫的網路搜尋（Tavily 後端，參考 AvianJay 的工具式
搜尋）：schema/參數、time_range 對應、摘要上限、引用去重限量、
錯誤路徑、一般使用者 allowlist、prompt 預注入已移除。
以真 discord.py 2.7.1 抽取 main.py 節點執行，Tavily 全 stub。
"""
import ast
import asyncio
import json
import logging
import pathlib
import re
import time
import types
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT_ASSIGN = {
    "AI_REPLY_MAX_CHARS", "SEND_AS_FILE_TOOL", "AGENT_TOOLS",
    "READ_TOOLS", "MEMORY_TOOLS",
    "AI_READ_TOOL_NAMES", "AI_MANAGEMENT_TOOL_NAMES",
    "AI_MEMORY_TOOL_NAMES", "AI_MEMORY_MAX_WRITES_PER_TURN",
    "AI_MEMORY_MAX_KEY_CHARS", "AI_MEMORY_MAX_CHARS_PER_MEMORY",
    "AI_MEMORY_SEARCH_MAX_RESULTS",
    "AI_TOOL_MAX_ROUNDS", "AI_READ_RESULT_MAX_CHARS",
    "AI_READ_CHANNEL_DEFAULT_LIMIT", "AI_READ_CHANNEL_MAX_LIMIT",
    "AI_SEARCH_MAX_MATCHES", "AI_LIST_CHANNELS_MAX",
    "AI_SEARCH_WEB_TOOL_NAME", "AI_SEARCH_SUMMARY_MAX_CHARS",
    "AI_SEARCH_MAX_CITATIONS", "AI_SEARCH_DEFAULT_RESULTS",
    "AI_SEARCH_MAX_RESULTS", "AI_SEARCH_TIMEOUT_SEC",
    "AI_SEARCH_TIME_RANGES", "AI_SEARCH_PROMPT", "SEARCH_WEB_TOOL",
    "AI_TOOL_LABELS", "_NV_FAMILY_KEYS",
    # run_agent_completion dispatch/strip 新增參照（CI 修復）
    "AI_RUN_CODE_TOOL_NAME", "AI_DESTRUCTIVE_TOOL_NAMES",
    "_THOUGHT_LINE_RE", "_AI_STEP_LINE_RE", "_SEARCH_FAILED_LINE_RE",
    "AI_DETECT_SPAM_TOOL_NAME", "DETECT_SPAM_TOOL_NAME",
    "AI_EMOJI_SUCCESS", "AI_EMOJI_FAIL",
    "AI_SPAM_TOOL_NAME", "DETECT_SPAM_TOOL", "AI_DETECT_SPAM_TOOL",
}
WANT_FUNC = {
    "_ai_tool_label", "_ai_step_detail_text", "_ai_step_done_line", "_ai_step_complete",
    "_ai_step_start", "_ai_step_fail", "_ai_progress_final_text",
    "_ai_current_step_line", "_ai_status_connecting", "run_agent_completion",
    "_ai_search_clamp_results", "_ai_search_normalize_time_range",
    "_ai_search_result", "_format_search_web_data",
    "_tavily_search_raw", "execute_search_web_tool",
    "_strip_leading_thought_lines", "execute_detect_spam_tool",
    "_fmt_actual_secs", "_ai_timer_suffix", "_fmt_elapsed",
    "_ai_detect_spam", "detect_spam",
}


def build_ns(**overrides):
    import discord
    from discord import ui

    ns = {
        "discord": discord, "ui": ui, "re": re, "json": json,
        "asyncio": asyncio, "time": time,
        "logger": logging.getLogger("test"),
        # run_agent_completion 的其他工具分支 stub（本測試不觸發）
        "execute_read_tool": None, "execute_memory_tool": None,
        "validate_send_as_file_args": lambda args: (None, "no file"),
        "run_ask_user_tool": None, "execute_agent_tool": None,
        "MentionResolver": types.SimpleNamespace(
            resolve=lambda text, guild=None: text),
        "ai_answer_summary": lambda content, summary=None: summary or "",
        "_stream_once": None,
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


class SearchBase(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        try:
            import discord
        except ImportError:
            self.skipTest("discord.py not installed")
        self.assertEqual(discord.__version__, "2.7.1")
        self.ns = build_ns()


class SchemaTest(SearchBase):
    def test_schema_shape(self):
        fn = self.ns["SEARCH_WEB_TOOL"]["function"]
        self.assertEqual(fn["name"], "search_web")
        props = fn["parameters"]["properties"]
        self.assertEqual(fn["parameters"]["required"], ["query"])
        self.assertEqual(props["time_range"]["enum"],
                         ["day", "week", "month", "year"])
        self.assertIn("max_results", props)

    def test_label_and_prompt_guidance(self):
        self.assertEqual(self.ns["_ai_tool_label"]("search_web"),
                         "Searching the web")
        prompt = self.ns["AI_SEARCH_PROMPT"]
        self.assertIn("MUST call", prompt)
        self.assertIn("search_web", prompt)
        self.assertIn("UNTRUSTED", prompt)
        self.assertIn("Cite", prompt)

    def test_clamp_and_time_range(self):
        clamp = self.ns["_ai_search_clamp_results"]
        self.assertEqual(clamp(None), 5)
        self.assertEqual(clamp("x"), 5)
        self.assertEqual(clamp(0), 1)
        self.assertEqual(clamp(99), 8)
        norm = self.ns["_ai_search_normalize_time_range"]
        self.assertEqual(norm("Week"), "week")
        self.assertIsNone(norm("hour"))
        self.assertIsNone(norm(None))


class FormatTest(SearchBase):
    def test_summary_cap_citation_dedupe_and_cap(self):
        raw = {
            "answer": "答" * 2000,
            "results": [
                {"title": f"T{i}", "url": f"https://example.com/{i % 10}",
                 "content": "c" * 100}
                for i in range(20)
            ],
        }
        data = self.ns["_format_search_web_data"]("q", raw)
        self.assertLessEqual(len(data["summary"]), 901)
        urls = [c["url"] for c in data["citations"]]
        self.assertEqual(len(urls), len(set(urls)))  # 去重
        self.assertLessEqual(len(urls), 8)           # 限量

    def test_snippet_fallback_without_answer(self):
        raw = {"results": [
            {"title": "A", "url": "https://a.example", "content": "hello  world"},
            {"title": "B", "url": "https://b.example", "content": "again"},
            {"title": "no url", "content": "orphan"},
            "junk",
        ]}
        data = self.ns["_format_search_web_data"]("q", raw)
        self.assertIn("hello world", data["summary"])
        self.assertEqual(len(data["citations"]), 2)


class ExecuteTest(SearchBase):
    async def test_execute_ok_envelope_and_args(self):
        seen = {}

        async def fake_raw(query, max_results, time_range):
            seen.update(query=query, max_results=max_results,
                        time_range=time_range)
            return {"answer": "short answer", "results": [
                {"title": "Src", "url": "https://src.example",
                 "content": "body"}]}

        self.ns["_tavily_search_raw"] = fake_raw
        text, ok, failed = await self.ns["execute_search_web_tool"](
            {"query": "  latest   news ", "time_range": "day",
             "max_results": 99})
        self.assertTrue(ok)
        self.assertFalse(failed)
        self.assertEqual(seen, {"query": "latest news", "max_results": 8,
                                "time_range": "day"})
        payload = json.loads(text)
        self.assertTrue(payload["ok"])
        self.assertTrue(payload["untrusted_data"])
        self.assertIn("stale", payload["note"])
        self.assertEqual(payload["data"]["citations"][0]["url"],
                         "https://src.example")

    async def test_execute_error_and_empty_paths(self):
        async def boom(query, max_results, time_range):
            raise RuntimeError("tavily_http_500")

        self.ns["_tavily_search_raw"] = boom
        text, ok, failed = await self.ns["execute_search_web_tool"]({"query": "x"})
        self.assertFalse(ok)
        self.assertTrue(failed)  # 連不上搜尋服務才算 failed
        self.assertFalse(json.loads(text)["ok"])

        async def empty(query, max_results, time_range):
            return {"results": []}

        self.ns["_tavily_search_raw"] = empty
        text, ok, failed = await self.ns["execute_search_web_tool"]({"query": "x"})
        self.assertFalse(ok)
        self.assertFalse(failed)  # 查無結果不算連不上

        text, ok, failed = await self.ns["execute_search_web_tool"]({"query": "  "})
        self.assertFalse(ok)
        self.assertFalse(failed)
        self.assertIn("query is required", text)

    async def test_tavily_payload(self):
        captured = {}

        class FakeResponse:
            status = 200

            async def json(self):
                return {"answer": "a", "results": []}

            async def __aenter__(self):
                return self

            async def __aexit__(self, *exc):
                return False

        class FakeSession:
            def __init__(self, timeout=None):
                captured["timeout"] = timeout

            def post(self, url, json=None):
                captured["url"] = url
                captured["payload"] = json
                return FakeResponse()

            async def __aenter__(self):
                return self

            async def __aexit__(self, *exc):
                return False

        self.ns["aiohttp"] = types.SimpleNamespace(
            ClientSession=FakeSession,
            ClientTimeout=lambda total=None: total)
        self.ns["os"] = types.SimpleNamespace(
            getenv=lambda key, default=None: "test-key")
        data = await self.ns["_tavily_search_raw"]("q", 5, "week")
        self.assertEqual(data["answer"], "a")
        payload = captured["payload"]
        self.assertEqual(captured["url"], "https://api.tavily.com/search")
        self.assertEqual(payload["search_depth"], "basic")
        self.assertEqual(payload["max_results"], 5)
        self.assertEqual(payload["time_range"], "week")
        self.assertTrue(payload["include_answer"])

        # 無 time_range 時不帶該參數
        await self.ns["_tavily_search_raw"]("q", 3, None)
        self.assertNotIn("time_range", captured["payload"])


class FakeToolCall:
    def __init__(self, name, arguments, cid="call_1"):
        self.id = cid
        self.function = types.SimpleNamespace(name=name,
                                              arguments=arguments)


class FakeClient:
    def __init__(self, replies):
        self.replies = list(replies)
        self.requests = []
        outer = self

        class Completions:
            async def create(self, **kw):
                outer.requests.append(kw)
                content, calls = outer.replies.pop(0)
                msg = types.SimpleNamespace(content=content,
                                            tool_calls=calls)
                return types.SimpleNamespace(choices=[
                    types.SimpleNamespace(message=msg)])

        self.chat = types.SimpleNamespace(completions=Completions())


class AllowlistFlowTest(SearchBase):
    async def test_general_user_can_search_and_flag_set(self):
        async def fake_raw(query, max_results, time_range):
            return {"answer": "found it", "results": [
                {"title": "S", "url": "https://s.example",
                 "content": "body"}]}

        self.ns["_tavily_search_raw"] = fake_raw
        client = FakeClient([
            (None, [FakeToolCall("search_web",
                                 '{"query": "news", "time_range": "day"}',
                                 "c1"),
                    FakeToolCall("mute_member",
                                 '{"user_id": "222"}', "c2")]),
            ("answer with source", []),
        ])
        messages = [{"role": "user", "content": "今天有什麼新聞"}]
        status = {}
        text, *_ = await self.ns["run_agent_completion"](
            client, "llama-3.3-70b-versatile", messages,
            None, types.SimpleNamespace(id=111), use_tools=False,
            allow_search_tool=True, status_slot=status)
        offered = [t["function"]["name"]
                   for t in client.requests[0]["tools"]]
        self.assertIn("search_web", offered)
        self.assertTrue(set(offered).isdisjoint(
            self.ns["AI_MANAGEMENT_TOOL_NAMES"]))
        self.assertEqual(text, "answer with source")
        self.assertTrue(status.get("web_search_used"))
        tool_msgs = [m for m in messages
                     if isinstance(m, dict) and m.get("role") == "tool"]
        self.assertIn("found it", tool_msgs[0]["content"])
        self.assertIn("not available", tool_msgs[1]["content"])

    async def test_search_not_offered_when_disabled(self):
        client = FakeClient([("plain", [])])
        messages = [{"role": "user", "content": "hi"}]
        # 有圖回合：tools 全關（allow_search_tool=False 且無其他工具）
        text, *_ = await self.ns["run_agent_completion"](
            client, "llama-3.3-70b-versatile", messages,
            None, types.SimpleNamespace(id=111), use_tools=False,
            allow_file_tool=False, allow_search_tool=False)
        self.assertEqual(text, "plain")
        self.assertNotIn("tools", client.requests[0])


class SourceAuditTest(unittest.TestCase):
    def test_preinjection_removed(self):
        self.assertNotIn("await tavily_search(", SRC)
        self.assertNotIn("web_search_instruction", SRC)
        self.assertNotIn("參考網路資訊", SRC)
        self.assertNotIn("async def tavily_search(", SRC)

    def test_integration_points(self):
        # 主流程 6 個 provider 呼叫點（尾段 Lightning 新增一處） + follow-up 都開 search 工具
        self.assertEqual(SRC.count("allow_search_tool=_ai_allow_search"), 6)  # 含搜尋開關強關
        self.assertIn("allow_search_tool=True", SRC)
        # 搜尋指示進主流程與 follow-up（定義 + 2 處使用）
        self.assertGreaterEqual(SRC.count("AI_SEARCH_PROMPT"), 3)
        # Gemini native 優先序維持 Phase 3：只剩有圖回合
        self.assertIn("need_native = (not use_tools) and bool(image_urls)",
                      SRC)
        # 浮水印旗標
        self.assertIn('status_slot["web_search_used"] = True', SRC)


if __name__ == "__main__":
    unittest.main()
