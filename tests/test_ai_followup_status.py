"""Follow-up 按鈕狀態流程 + Jump Back -# 前綴測試。

- 按下 follow-up 按鈕後跟主流程一樣跳 Connecting→Thinking→Generating
  狀態訊息（共用 _ai_progress_loop，send/edit 都不提及），回答送出前
  狀態訊息被刪掉；生成失敗也不留孤兒狀態訊息。
- 被 ban 者只收到一般 AI 錯誤，不跳狀態訊息。
- 回答開頭 Jump Back 行為 '-# [Jump Back](url)｜****Thought for {dur}****'。
以真 discord.py 2.7.1 抽取 main.py 節點執行，stub 訊息/互動/模型。
"""
import ast
import asyncio
import logging
import os
import pathlib
import time
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT_ASSIGN = {
    "SAFE_MENTIONS", "AI_NO_PING_MENTIONS", "AI_PING_MENTIONS",
    "AI_ERROR_TEXT", "AI_REPLY_MAX_CHARS",
    "AI_LOADING_EMOJI", "AI_EMOJI_SEARCH", "AI_EMOJI_TOOL", "AI_EMOJI_CONNECTOR",
    "AI_CONNECTOR_STEP_LABELS", "AI_EMOJI_ASK",
    "AI_EMOJI_SUCCESS", "AI_EMOJI_FAIL", "AI_PROGRESS_LABEL", "AI_LANGUAGE_PROMPT",
    "AI_TOOL_LABELS", "AI_FILE_MAX_CHARS", "AI_FILE_SUMMARY_MAX_CHARS",
    "AI_READ_TOOLS_PROMPT",  # Phase 3 follow-up prompt
    "AI_MEMORY_PROMPT",  # Phase 5 follow-up prompt
    "AI_BOT_DOCS_PROMPT",  # search_bot_docs follow-up prompt（知識層暫緩）
    "AI_SEARCH_PROMPT",  # search_web follow-up prompt
    "AI_RUN_CODE_PROMPT", "AI_SEARCH_FAILED_LINE",
    "_CJK_RE",
}
WANT_FUNC = {
    "_fmt_elapsed", "_ai_timer_suffix", "_fmt_actual_secs", "_ai_progress_view", "_ai_progress_loop",
    "_ai_step_detail_text", "_ai_step_done_line", "_ai_step_complete",
    "_ai_step_start", "_ai_step_fail", "_ai_progress_final_text",
    "_ai_current_step_line", "_ai_status_connecting",
    "_stop_ai_progress", "_fmt_thought_dur", "_fmt_thought_secs",
    "_ai_tool_label", "_ai_file_note", "ai_answer_summary",
    "sanitize_ai_filename", "make_ai_answer_file",
    "prepare_ai_file_delivery", "render_command_mentions",
    "_ai_untrusted_context_message", "_ai_worked_secs",
    "ai_model_display_name", "ai_watermark_version",
}
WANT_CLASS = {"MentionResolver"}


def _view_text(view):
    texts = []
    stack = list(getattr(view, "children", []) or [])
    while stack:
        item = stack.pop(0)
        content = getattr(item, "content", None)
        if isinstance(content, str):
            texts.append(content)
        stack.extend(getattr(item, "children", []) or [])
    return "\n".join(texts)


class FakeMsg:
    def __init__(self, events, name, author_id=999, reference=None):
        self.events = events
        self.name = name
        self.id = abs(hash(name)) % 10**9 + 1000
        self.author = type("A", (), {"id": author_id})()
        self.reference = reference

    async def reply(self, content=None, **kw):
        self.events.append((f"{self.name}.reply", content, kw))
        return FakeMsg(self.events, f"{self.name}-reply")

    async def edit(self, **kw):
        self.events.append((f"{self.name}.edit", None, kw))

    async def delete(self):
        self.events.append((f"{self.name}.delete", None, {}))


class FakeChannel:
    def __init__(self, events, messages):
        self.events = events
        self.id = 555
        self._messages = messages

    async def fetch_message(self, mid):
        if mid in self._messages:
            return self._messages[mid]
        raise RuntimeError("not found")

    async def send(self, content=None, **kw):
        self.events.append(("channel.send", content, kw))
        return FakeMsg(self.events, "channel-sent")


def _build_namespace(events, *, banned=False, run_impl=None):
    import discord
    from discord import ui

    import datetime as _dt
    import re as _re

    async def _refresh_mentions():
        return {}

    ns = {
        "discord": discord, "ui": ui, "asyncio": asyncio, "time": time,
        "os": os, "re": _re, "datetime": _dt,
        "logger": logging.getLogger("test"),
        "bot": type("B", (), {"get_user": staticmethod(lambda uid: None)})(),
        "refresh_ai_command_mentions": _refresh_mentions,
        "ai_ban_is_banned": lambda uid: banned,
        "ai_developer_context": lambda uid: "",
        "ai_language_prompt": lambda uid=None: "",
        "ai_first_token_timeout": lambda provider, **k: 90.0,
        "nvidia_client": object(), "gemini_client": None,
        "ai_gemini_available": lambda: False,
        "parse_ai_followups": lambda text: (text, []),
        "_cache_bot_message": lambda *a, **k: events.append(("cache", None, {})),
        "_mark_ai_followup_clicked": lambda view, btn: events.append(("mark", None, {})),
        # Phase 2 持久歷史 stub：記錄讀/存，ban 時不應被呼叫
        "ai_conv_build_prompt_messages": lambda gid, uid, **k: (
            events.append(("conv_load", (gid, uid), {})),
            [{"role": "assistant", "content": "persistent history"}],
        )[1],
        "ai_conv_append_turn": lambda *a, **k: events.append(
            ("conv_append", a, k)),
        "ai_conv_assistant_text": lambda text, **k: text,
        # new_conversation 上下文 stub：一般追問回 None
        "_ai_new_conv_context": lambda msg_id, uid: None,
        "_ai_new_conv_remember": lambda *a, **k: None,
        # Phase 5 個人記憶 stub：記錄注入查詢，ban 時不應被呼叫
        "ai_memory_prompt_block": lambda uid, query="": (
            events.append(("memory_load", (uid,), {})), "")[1],
        # 知識層注入 stub（暫緩期間不應被呼叫；保留 stub 驗證停用）
        "ai_guild_knowledge_prompt_block": lambda gid, query="": (
            events.append(("knowledge_load", (gid,), {})), "")[1],
        # nimstats/冷卻/模型參數 stub：原順序直通
        "ai_nim_ordered_models": lambda ms: (list(ms), []),
        "ai_cooldown_ordered": lambda ms: (list(ms), []),
        "ai_cooldown_clear": lambda model: None,
        "ai_cooldown_record": lambda model, *a, **k: None,
        "ai_max_tokens_for_model": lambda model: 8000,
        "ai_stall_timeout": lambda provider, **k: 90.0,
        "ai_gemini_reasoning_effort": lambda model: None,
    }

    async def _edit_clicked(interaction, view, allowed_mentions=None):
        events.append(("edit_clicked", None, {}))
    ns["_edit_ai_followup_clicked_message"] = _edit_clicked
    ns["_ai_bind_answer_view"] = lambda view, msg: setattr(view, "message", msg)

    def build_view(body, wm, think_text=None, progress_text="",
                   think_secs=None, jump_back_url="", **kw):
        # 比照 build_ai_reply_views 的 Thought 行組法（progress 路徑）
        if not think_text and progress_text:
            _dur = ns["_fmt_thought_dur"](think_secs)
            _core = f"**Worked for {_dur}**" if _dur else "**Worked**"
            _jump = f"[Jump Back]({jump_back_url})｜" if jump_back_url else ""
            think_text = f"-# {_jump}{_core}"
        events.append(("build_view", think_text, {}))
        v = ui.LayoutView(timeout=None)
        v.add_item(ui.TextDisplay(think_text or ""))
        v.add_item(ui.TextDisplay(body))
        return [(v, [])]
    ns["build_ai_reply_views"] = build_view
    ns["build_ai_reply_view_and_files"] = build_view
    ns["run_agent_completion"] = run_impl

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
        elif isinstance(node, ast.ClassDef) and node.name == "AIFollowupButton":
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "<extract>", "exec"), ns)
    return ns


def _make_interaction(events, channel, author_id=111):
    class Resp:
        async def defer(self):
            events.append(("defer", None, {}))

        async def send_message(self, *a, **k):
            events.append(("resp.send", a[0] if a else None, k))

    class Followup:
        async def send(self, content=None, **kw):
            events.append(("followup.send", content, kw))
            return FakeMsg(events, "followup")

    return type("I", (), {
        "id": 3003,
        "response": Resp(), "followup": Followup(),
        "guild": type("G", (), {"id": 777})(),
        "channel": channel,
        "user": type("U", (), {"id": author_id})(),
    })()


def _make_button(ns, source_id):
    btn = object.__new__(ns["AIFollowupButton"])
    btn.follow_label = "Tell me more"
    btn._view = type("V", (), {
        "source_message_id": source_id,
        "stop": lambda self: None,
    })()
    return btn


class FollowupStatusFlowTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        try:
            import discord  # noqa: F401
        except ImportError:
            self.skipTest("discord.py not installed")
        self._real_sleep = asyncio.sleep

    async def asyncSetUp(self):
        # 狀態迴圈的 5 秒輪詢加速：立刻回來，讓 phase edit 有機會發生
        real_sleep = self._real_sleep

        async def fast_sleep(sec, *a, **k):
            await real_sleep(0.01 if sec >= 0.25 else sec)
        asyncio.sleep = fast_sleep

    async def asyncTearDown(self):
        asyncio.sleep = self._real_sleep

    def _setup_msgs(self, events):
        question = FakeMsg(events, "question", author_id=111)
        question.id = 1001
        ref = type("R", (), {"resolved": question, "message_id": 1001})()
        answer = FakeMsg(events, "answer", author_id=999, reference=ref)
        answer.id = 2002
        channel = FakeChannel(events, {2002: answer, 1001: question})
        return question, answer, channel

    async def test_status_flow_and_jump_back(self):
        events = []
        question, answer, channel = self._setup_msgs(events)

        seen_messages = []

        async def run_impl(client, model, messages, guild, author, **kw):
            seen_messages.extend(messages)
            slot = kw.get("status_slot")
            assert slot is not None, "follow-up must pass status_slot"
            await asyncio.sleep(0.03)  # Connecting 先顯示，開流後才 Thinking
            slot["phase"] = "thinking"
            await asyncio.sleep(0.05)
            slot["phase"] = "writing"
            slot["first_token"] = 7
            await asyncio.sleep(0.05)
            return "Follow-up answer", [], [], 17

        ns = _build_namespace(events, run_impl=run_impl)
        btn = _make_button(ns, 2002)
        await btn.callback(_make_interaction(events, channel))
        await asyncio.sleep(0.05)

        kinds = [e[0] for e in events]
        # 持久歷史在 system 之後、追問標籤之前；成功後存一輪
        self.assertEqual(seen_messages[0]["role"], "system")
        self.assertEqual(seen_messages[1]["content"], "persistent history")
        self.assertIn("Tell me more", seen_messages[2]["content"])
        self.assertIn("conv_append", kinds)
        # 狀態訊息：回覆提問者原訊息、Connecting、不提及
        status_send = next(e for e in events if e[0] == "question.reply")
        self.assertIn("Connecting to model", _view_text(status_send[2]["view"]))
        self.assertIs(status_send[2]["mention_author"], False)
        self.assertIs(status_send[2]["allowed_mentions"], ns["AI_NO_PING_MENTIONS"])
        # phase edits：Thinking / Generating，edit 一樣不提及
        edits = [e for e in events if e[0].endswith(".edit")]
        edit_texts = [_view_text(e[2]["view"]) for e in edits]
        self.assertTrue(any("Thinking" in t for t in edit_texts), edit_texts)
        self.assertTrue(any("Generating" in t for t in edit_texts), edit_texts)
        for e in edits:
            self.assertIs(e[2]["allowed_mentions"], ns["AI_NO_PING_MENTIONS"])
        # 狀態訊息在回答送出前被刪掉
        delete_idx = kinds.index("question-reply.delete")
        answer_idx = max(i for i, k in enumerate(kinds) if k == "question.reply")
        self.assertLess(delete_idx, answer_idx)
        # 回答仍 ping 提問者
        answer_send = events[answer_idx]
        self.assertIs(answer_send[2]["mention_author"], True)
        self.assertIs(answer_send[2]["allowed_mentions"], ns["AI_PING_MENTIONS"])
        # Jump Back 行：-# 前綴、實際秒數（17 -> 17s，不量化）
        think = next(e[1] for e in events if e[0] == "build_view")
        self.assertEqual(
            think,
            "-# [Jump Back](https://discord.com/channels/777/555/2002)"
            "｜**Worked for 17s**",
        )

    async def test_banned_no_status(self):
        events = []
        question, answer, channel = self._setup_msgs(events)

        async def run_impl(*a, **k):  # pragma: no cover - must not be called
            raise AssertionError("model must not be called for banned user")

        ns = _build_namespace(events, banned=True, run_impl=run_impl)
        btn = _make_button(ns, 2002)
        await btn.callback(_make_interaction(events, channel))
        await asyncio.sleep(0.05)
        replies = [e for e in events if e[0] == "question.reply"]
        self.assertEqual(len(replies), 1)
        self.assertEqual(replies[0][1], ns["AI_ERROR_TEXT"])
        self.assertFalse(any("Connecting" in _view_text(e[2].get("view"))
                             for e in replies if e[2].get("view")))
        # ban 先擋：不讀也不存持久歷史
        self.assertNotIn("conv_load", [e[0] for e in events])
        self.assertNotIn("conv_append", [e[0] for e in events])

    async def test_error_cleans_up_status(self):
        events = []
        question, answer, channel = self._setup_msgs(events)

        async def run_impl(client, model, messages, guild, author, **kw):
            kw["status_slot"]["phase"] = "thinking"
            await asyncio.sleep(0.03)
            raise RuntimeError("model down")

        ns = _build_namespace(events, run_impl=run_impl)
        btn = _make_button(ns, 2002)
        await btn.callback(_make_interaction(events, channel))
        await asyncio.sleep(0.05)
        kinds = [e[0] for e in events]
        self.assertIn("question.reply", kinds)          # Connecting 有跳
        self.assertIn("question-reply.delete", kinds)   # 失敗也清掉
        self.assertIn("followup.send", kinds)           # 錯誤回覆


class JumpBackSourceTest(unittest.TestCase):
    def test_jump_back_line_has_dash_prefix(self):
        self.assertIn(
            '_think_line = f"-# [Jump Back]({_jump_url})'
            '｜****Worked for {_dur}****"',
            SRC,
        )
        self.assertNotIn('_think_line = f"[Jump Back]', SRC)

    def test_callback_wiring(self):
        """ban 檢查在狀態訊息建立之前；status_slot 有傳入生成。"""
        cb = None
        for node in ast.walk(TREE):
            if isinstance(node, ast.ClassDef) and node.name == "AIFollowupButton":
                cb = next(n for n in node.body
                          if isinstance(n, ast.AsyncFunctionDef)
                          and n.name == "callback")
        ban_line = next(n.lineno for n in ast.walk(cb)
                        if isinstance(n, ast.Call)
                        and isinstance(n.func, ast.Name)
                        and n.func.id == "ai_ban_is_banned")
        loop_line = next(n.lineno for n in ast.walk(cb)
                         if isinstance(n, ast.Call)
                         and isinstance(n.func, ast.Name)
                         and n.func.id == "_ai_progress_loop")
        self.assertLess(ban_line, loop_line)
        self.assertIn("status_slot=ai_status", SRC)


if __name__ == "__main__":
    unittest.main()
