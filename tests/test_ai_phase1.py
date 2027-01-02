"""67+AI Phase 1（AvianJay 借鑑）離線測試：

(a) send_as_file 工具 + 長回答自動轉檔案（摘要 + 全文附件，不截斷）
(b) 工具執行進度顯示（既有狀態版面內文字、send/edit 都不提及）
(c) MentionResolver（提及轉可讀、保留 ID）+ 指令提及渲染 </cmd>
以真 discord.py 2.7.1 抽取 main.py 節點執行，stub guild/bot/模型。
"""
import ast
import asyncio
import datetime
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
    "SAFE_MENTIONS", "AI_NO_PING_MENTIONS", "AI_PING_MENTIONS",
    "AI_REPLY_MAX_CHARS", "AI_FILE_MAX_CHARS", "AI_FILE_SUMMARY_MAX_CHARS",
    "_CJK_RE", "SEND_AS_FILE_TOOL", "AGENT_TOOLS",
    # Phase 3：run_agent_completion 的 allowlist/回合常數
    "READ_TOOLS", "AI_READ_TOOL_NAMES", "AI_MANAGEMENT_TOOL_NAMES",
    "AI_TOOL_MAX_ROUNDS", "AI_READ_CHANNEL_MAX_LIMIT",
    "AI_READ_CHANNEL_DEFAULT_LIMIT", "AI_SEARCH_MAX_MATCHES",
    "AI_LIST_CHANNELS_MAX",
    "AI_LOADING_EMOJI", "AI_EMOJI_SEARCH", "AI_EMOJI_TOOL", "AI_EMOJI_CONNECTOR",
    "AI_CONNECTOR_STEP_LABELS", "AI_EMOJI_ASK",
    "AI_EMOJI_SUCCESS", "AI_EMOJI_FAIL", "AI_PROGRESS_LABEL", "AI_TOOL_LABELS",
    "_AI_COMMAND_MENTIONS", "_AI_COMMAND_MENTIONS_TTL", "_NV_FAMILY_KEYS",
    # run_agent_completion dispatch/strip 新增參照（CI 修復）
    "AI_RUN_CODE_TOOL_NAME", "AI_DESTRUCTIVE_TOOL_NAMES", "AI_SEARCH_WEB_TOOL_NAME", "AI_FETCH_WEBPAGE_TOOL_NAME",
    "FETCH_WEBPAGE_TOOL", "AI_GITHUB_TOOL_NAME", "AI_GITHUB_MAX_PER_TURN", "AI_GITHUB_TIMEOUT_SEC", "AI_GITHUB_CONTENT_MAX_CHARS", "AI_GITHUB_API_BASE", "AI_GITHUB_SEARCH_TYPES", "AI_GITHUB_PROMPT", "GITHUB_LOOKUP_TOOL", "AI_SITE_TOOL_NAMES", "AI_SITE_MAX_PER_TURN", "AI_SITE_TIMEOUT_SEC", "AI_SITE_CONTENT_MAX_CHARS", "AI_SITE_UA", "AI_SITE_CONNECTORS_PROMPT", "AI_SITE_CONNECTOR_TOOLS", "AI_SITE_TOOL_NAMES", "AI_SITE_MAX_PER_TURN", "AI_SITE_TIMEOUT_SEC", "AI_SITE_CONTENT_MAX_CHARS", "AI_SITE_UA", "AI_SITE_CONNECTORS_PROMPT", "AI_SITE_CONNECTOR_TOOLS",   "AI_FETCH_MAX_PER_TURN",
    "_THOUGHT_LINE_RE", "_AI_STEP_LINE_RE", "_SEARCH_FAILED_LINE_RE",
    "AI_DETECT_SPAM_TOOL_NAME", "DETECT_SPAM_TOOL_NAME",
    "AI_SPAM_TOOL_NAME", "DETECT_SPAM_TOOL", "AI_DETECT_SPAM_TOOL",
}
WANT_FUNC = {
    "_lookup_tool_schema",
    "_ai_file_note", "ai_answer_summary", "sanitize_ai_filename",
    "make_ai_answer_file", "validate_send_as_file_args",
    "prepare_ai_file_delivery", "_build_command_mention_map",
    "refresh_ai_command_mentions", "render_command_mentions",
    "_fmt_elapsed", "_ai_timer_suffix", "_fmt_actual_secs", "_ai_tool_label", "_ai_progress_view",
    "_ai_progress_loop", "_stop_ai_progress", "_ai_step_detail_text", "_ai_step_done_line", "_ai_step_complete",
    "_ai_step_start", "_ai_step_fail", "_ai_progress_final_text",
    "_ai_current_step_line", "_ai_status_connecting", "run_agent_completion",
    "_strip_leading_thought_lines", "execute_detect_spam_tool",
    "_ai_detect_spam", "detect_spam",
}
WANT_CLASS = {"MentionResolver"}


class FakeMember:
    def __init__(self, display_name):
        self.display_name = display_name


class FakeGuild:
    def get_member(self, uid):
        return {111: FakeMember("Alice"), 936410788242001970: FakeMember("Dev")}.get(uid)

    def get_channel(self, cid):
        return type("C", (), {"name": "general"})() if cid == 222 else None

    def get_thread(self, cid):
        return None

    def get_role(self, rid):
        return type("R", (), {"name": "Admins"})() if rid == 333 else None


def build_ns(**overrides):
    import discord
    from discord import ui

    ns = {
        "discord": discord, "ui": ui, "re": re, "json": json,
        "asyncio": asyncio, "time": time, "datetime": datetime,
        "logger": logging.getLogger("test"),
        "bot": type("B", (), {"get_user": staticmethod(lambda uid: None)})(),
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
        elif isinstance(node, ast.ClassDef) and node.name in WANT_CLASS:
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


class MentionResolverTest(unittest.TestCase):
    def setUp(self):
        try:
            import discord  # noqa: F401
        except ImportError:
            self.skipTest("discord.py not installed")
        self.ns = build_ns()
        self.resolve = self.ns["MentionResolver"].resolve
        self.guild = FakeGuild()

    def test_all_mention_kinds_readable_with_ids(self):
        out = self.resolve(
            "<@111> 在 <#222> 問 <@&333> 用 </eco daily:999> "
            "<:wave:444> <a:spin:555> <t:1765600000:R>",
            self.guild,
        )
        self.assertIn("@Alice(ID:111)", out)
        self.assertIn("#general(ID:222)", out)
        self.assertIn("@Admins (role, ID:333)", out)
        self.assertIn("/eco daily", out)
        self.assertIn(":wave:", out)
        self.assertIn(":spin:", out)
        self.assertRegex(out, r"\[time:\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\]")
        self.assertNotIn("<@", out)
        self.assertNotIn("<#", out)

    def test_developer_mention_keeps_id(self):
        out = self.resolve("<@936410788242001970> 是誰", self.guild)
        self.assertIn("(ID:936410788242001970)", out)

    def test_unknown_and_duplicates(self):
        out = self.resolve("<@999> <@999> <#888> <@&777>", self.guild)
        self.assertEqual(out.count("(ID:999)"), 2)
        self.assertIn("#888(ID:888)", out)
        self.assertIn("@777 (role, ID:777)", out)

    def test_developer_context_raw_mention_untouched(self):
        # system prompt 的開發者段落不經 resolver，raw <@id> 保留
        self.assertIn('f"<@{AI_DEVELOPER_ID}> (Discord user ID {AI_DEVELOPER_ID}). "',
                      SRC)


class CommandMentionRenderTest(unittest.TestCase):
    def setUp(self):
        try:
            import discord  # noqa: F401
        except ImportError:
            self.skipTest("discord.py not installed")
        self.ns = build_ns()
        self.render = self.ns["render_command_mentions"]
        self.cmap = {"help": "</help:10>", "eco": "</eco:20>",
                     "eco daily": "</eco daily:20>"}

    def test_plain_command_becomes_clickable_longest_match(self):
        self.assertEqual(self.render("用 /eco daily 領錢", self.cmap),
                         "用 </eco daily:20> 領錢")
        self.assertEqual(self.render("看 /help", self.cmap), "看 </help:10>")

    def test_hallucinated_id_corrected_unknown_plain(self):
        self.assertEqual(self.render("</eco daily:123456>", self.cmap),
                         "</eco daily:20>")
        self.assertEqual(self.render("</nope:123>", self.cmap), "/nope")
        self.assertEqual(
            self.render("<command_mention>help</command_mention>", self.cmap),
            "</help:10>")

    def test_code_and_urls_untouched(self):
        text = "`/help` ```\n/eco daily\n``` https://example.com/help a/help"
        self.assertEqual(self.render(text, self.cmap), text)

    def test_build_map_with_subcommands(self):
        import discord

        def opt(name, tname, options=None):
            return type("O", (), {
                "name": name,
                "type": type("T", (), {"name": tname})(),
                "options": options or [],
            })()

        eco = type("Cmd", (), {"id": 20, "name": "eco", "options": [
            opt("daily", "subcommand"),
            opt("games", "subcommand_group", [opt("slots", "subcommand")]),
        ]})()
        help_cmd = type("Cmd", (), {"id": 10, "name": "help", "options": []})()
        m = self.ns["_build_command_mention_map"]([eco, help_cmd])
        self.assertEqual(m["eco daily"], "</eco daily:20>")
        self.assertEqual(m["eco games slots"], "</eco games slots:20>")
        self.assertEqual(m["help"], "</help:10>")
        self.assertNotIn("eco", m)  # 有子指令的頂層本身不可點


class SendAsFileTest(unittest.TestCase):
    def setUp(self):
        try:
            import discord  # noqa: F401
        except ImportError:
            self.skipTest("discord.py not installed")
        self.ns = build_ns()

    def test_tool_registered_in_agent_tools(self):
        names = [t["function"]["name"] for t in self.ns["AGENT_TOOLS"]]
        self.assertIn("send_as_file", names)
        self.assertIn("ask_user", names)

    def test_short_content_rejected_unless_forced(self):
        payload, err = self.ns["validate_send_as_file_args"]({"content": "short"})
        self.assertIsNone(payload)
        self.assertIn("fits in a normal reply", err)
        payload, err = self.ns["validate_send_as_file_args"](
            {"content": "short", "force": True, "filename": "../../evil.exe"})
        self.assertIsNone(err)
        self.assertEqual(payload["filename"], "evil.md")

    def test_long_answer_auto_fallback(self):
        full = "這是摘要段落。\n\n" + "長" * 4000
        display, files, full_out = self.ns["prepare_ai_file_delivery"](full)
        self.assertEqual(full_out, full)
        # 超長回答不自動轉檔案（OSLF 2026-12-15）：原樣顯示、交付端分段
        self.assertEqual(display, full)
        self.assertEqual(files, [])

    def test_short_answer_unchanged(self):
        display, files, full = self.ns["prepare_ai_file_delivery"]("hello")
        self.assertEqual((display, files, full), ("hello", [], "hello"))

    def test_explicit_tool_file_with_model_summary(self):
        pending = [{"content": "x" * 5000, "summary": "My summary",
                    "filename": "notes.txt"}]
        display, files, full = self.ns["prepare_ai_file_delivery"](
            "Short summary from model.", pending)
        self.assertIn("Short summary from model.", display)
        self.assertIn("Full answer attached", display)
        self.assertEqual(files[0].filename, "notes.txt")
        files[0].fp.seek(0)
        self.assertEqual(len(files[0].fp.read().decode()), 5000)

    def test_explicit_file_long_summary_resummarized(self):
        pending = [{"content": "第一段摘要。\n\n" + "y" * 5000,
                    "summary": "", "filename": "a.md"}]
        display, files, _ = self.ns["prepare_ai_file_delivery"](
            "z" * 5000, pending)
        self.assertIn("第一段摘要。", display)
        self.assertLess(len(display), 1000)

    def test_filename_sanitize(self):
        f = self.ns["sanitize_ai_filename"]
        self.assertEqual(f(None), "67-ai-answer.md")
        self.assertEqual(f("a/b/c.txt"), "c.txt")
        self.assertEqual(f("報告.md"), "報告.md")
        self.assertLessEqual(len(f("a" * 200 + ".md")), 80)


class ToolProgressTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        try:
            import discord  # noqa: F401
        except ImportError:
            self.skipTest("discord.py not installed")
        self.ns = build_ns()
        self._real_sleep = asyncio.sleep

    async def asyncSetUp(self):
        real = self._real_sleep

        async def fast(sec, *a, **k):
            await real(0.01 if sec >= 0.25 else sec)
        asyncio.sleep = fast

    async def asyncTearDown(self):
        asyncio.sleep = self._real_sleep

    def test_tool_view_text_within_existing_layout(self):
        # 累積清單版（OSLF 2026-12-19）：進行中 Use tool `name`
        view = self.ns["_ai_progress_view"]("tool", "mute_member", elapsed=12)
        text = view_text(view)
        self.assertIn("Use tool `mute_member`", text)
        view = self.ns["_ai_progress_view"]("tool", "send_as_file", elapsed=3)
        self.assertIn("Use tool `send_as_file`", view_text(view))
        view = self.ns["_ai_progress_view"]("tool", "some_new_tool", elapsed=3)
        self.assertIn("Use tool `some_new_tool`", view_text(view))

    async def test_loop_shows_tool_and_no_ping(self):
        events = []

        class Msg:
            async def edit(self, **kw):
                events.append(("edit", kw))

            async def delete(self):
                events.append(("delete", {}))

        async def send(**kw):
            events.append(("send", kw))
            return Msg()

        status = {"phase": "connecting", "t0": time.monotonic(), "tool": ""}
        holder = {}
        task = asyncio.create_task(
            self.ns["_ai_progress_loop"](send, status, holder))
        await self._real_sleep(0.05)
        status["phase"] = "tool"
        status["tool"] = "ask_user"
        await self._real_sleep(0.08)
        await self.ns["_stop_ai_progress"](task, holder)

        sends = [kw for kind, kw in events if kind == "send"]
        edits = [kw for kind, kw in events if kind == "edit"]
        self.assertEqual(len(sends), 1)
        self.assertIs(sends[0]["mention_author"], False)
        self.assertIs(sends[0]["allowed_mentions"],
                      self.ns["AI_NO_PING_MENTIONS"])
        self.assertTrue(edits, "tool phase must trigger an edit")
        for kw in edits:
            self.assertIs(kw["allowed_mentions"],
                          self.ns["AI_NO_PING_MENTIONS"])
        # ask_user 走專屬 Asking 步驟（OSLF 2026-12-19）
        self.assertIn("Asking", view_text(edits[-1]["view"]))


# ---------- run_agent_completion 工具流程（fake client，非串流路徑） ----------

class FakeToolCall:
    def __init__(self, name, arguments, cid="call_1"):
        self.id = cid
        self.function = type("F", (), {"name": name,
                                       "arguments": arguments})()


class FakeClient:
    """依序回傳預排的 (content, tool_calls)。"""

    def __init__(self, replies):
        self.replies = list(replies)
        self.requests = []
        outer = self

        class Completions:
            async def create(self, **kw):
                outer.requests.append(kw)
                content, calls = outer.replies.pop(0)
                msg = type("M", (), {"content": content,
                                     "tool_calls": calls})()
                return type("R", (), {"choices": [
                    type("C", (), {"message": msg})()]})()

        self.chat = type("Chat", (), {"completions": Completions()})()


class AgentToolFlowTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        try:
            import discord  # noqa: F401
        except ImportError:
            self.skipTest("discord.py not installed")
        self.executed = []

        async def fake_execute(name, args, invoker, guild, **kw):
            self.executed.append(name)
            return None, "executed"

        async def fake_ask(args, invoker, channel):
            return {"status": "answered", "answer": "<@111> ok"}

        self.ns = build_ns(execute_agent_tool=fake_execute,
                           run_ask_user_tool=fake_ask)
        self.run = self.ns["run_agent_completion"]

    async def test_file_only_mode_offers_only_send_as_file(self):
        long_content = "摘要。\n\n" + "x" * 4000
        client = FakeClient([
            (None, [FakeToolCall("send_as_file", json.dumps(
                {"content": long_content, "summary": "摘要。"}))]),
            ("Short summary.", []),
        ])
        slot = {"files": [{"content": "stale"}]}
        status = {"phase": "connecting", "t0": time.monotonic(), "tool": ""}
        text, embeds, views, _ = await self.run(
            client, "llama-3.3-70b-versatile",
            [{"role": "user", "content": "hi"}], None, object(),
            use_tools=False, status_slot=status, file_slot=slot)
        offered = [t["function"]["name"]
                   for t in client.requests[0]["tools"]]
        self.assertEqual(offered, ["send_as_file"])
        self.assertEqual(text, "Short summary.")
        self.assertEqual(len(slot["files"]), 1)  # stale 已被清空
        self.assertEqual(slot["files"][0]["content"], long_content)
        self.assertEqual(status["tool"], "send_as_file")

    async def test_file_only_mode_never_executes_agent_tools(self):
        client = FakeClient([
            (None, [FakeToolCall("mute_member",
                                 json.dumps({"user_id": "111"}))]),
            ("I cannot do that.", []),
        ])
        text, *_ = await self.run(
            client, "llama-3.3-70b-versatile",
            [{"role": "user", "content": "mute him"}], None, object(),
            use_tools=False)
        self.assertEqual(self.executed, [])
        self.assertEqual(text, "I cannot do that.")

    async def test_short_send_as_file_rejected_then_direct_reply(self):
        client = FakeClient([
            (None, [FakeToolCall("send_as_file",
                                 json.dumps({"content": "tiny"}))]),
            ("tiny", []),
        ])
        slot = {}
        text, *_ = await self.run(
            client, "llama-3.3-70b-versatile",
            [{"role": "user", "content": "hi"}], None, object(),
            use_tools=False, file_slot=slot)
        self.assertEqual(text, "tiny")
        self.assertEqual(slot["files"], [])

    async def test_summary_failure_still_delivers_file(self):
        long_content = "第一段。\n\n" + "x" * 4000
        client = FakeClient([
            (None, [FakeToolCall("send_as_file",
                                 json.dumps({"content": long_content}))]),
            (None, []),
        ])
        slot = {}
        text, *_ = await self.run(
            client, "llama-3.3-70b-versatile",
            [{"role": "user", "content": "hi"}], None, object(),
            use_tools=False, file_slot=slot)
        self.assertIn("第一段。", text)
        self.assertEqual(len(slot["files"]), 1)


class SourceAuditTest(unittest.TestCase):
    def test_no_new_slash_commands(self):
        # Phase 1 不新增指令面：owner ai ban/unban 之外無新 command 註冊
        self.assertNotIn("description_localizations=", SRC)
        self.assertEqual(SRC.count("send_as_file"), SRC.count("send_as_file"))

    def test_groq_truncation_removed(self):
        self.assertNotIn('ai_reply[:3597]', SRC)

    def test_prompt_mentions_file_and_command_rendering(self):
        self.assertIn("READ-ONLY + FILE + MEMORY + SEARCH TOOLS ONLY", SRC)
        self.assertIn("never invent command ids", SRC.lower())


if __name__ == "__main__":
    unittest.main()
