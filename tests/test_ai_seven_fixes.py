"""67+AI 七項修復（OSLF 2026-12-19 實測截圖）測試。

1. 爭議/質疑/型號存在性必搜 prompt；2. info 按鈕 edit 保留
reply 提及；3. 1 小時逾期 disabled（OSLF 2026-12-31）；4. Thought 最小 1s；
5. Nemotron 開思考 variants；6. Connected 不寫 model；
7. 即時計時器未滿 5 秒不顯示。
"""
import ast
import asyncio
import pathlib
import random
import re
import time
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT_ASSIGN = {
    "AI_NO_PING_MENTIONS", "AI_PING_MENTIONS", "AI_LOADING_EMOJI",
    "AI_EMOJI_SEARCH", "AI_EMOJI_TOOL", "AI_EMOJI_CONNECTOR",
    "AI_CONNECTOR_STEP_LABELS", "AI_EMOJI_ASK",
    "AI_EMOJI_SUCCESS", "AI_EMOJI_FAIL", "AI_MODEL_DISPLAY_NAMES",
    "AI_INFO_EMOJI_ID", "AI_UP_EMOJI_ID", "AI_ANSWER_BUTTON_TTL",
    "AI_SEARCH_PROMPT", "SEARCH_WEB_TOOL",
    "AI_SEARCH_MAX_RESULTS", "AI_SEARCH_DEFAULT_RESULTS",
    "AI_SEARCH_TIME_RANGES",
}
WANT_FUNC = {
    "_fmt_elapsed", "_ai_timer_suffix", "_fmt_actual_secs",
    "_fmt_thought_dur", "_fmt_thought_secs", "_ai_step_detail_text",
    "_ai_step_done_line", "_ai_step_complete", "_ai_step_start",
    "_ai_step_fail", "_ai_progress_final_text", "_ai_current_step_line",
    "_ai_status_connecting", "ai_model_display_name",
    "_ai_answer_state", "_ai_answer_header_items",
    "_ai_bind_answer_view", "ai_max_tokens_for_model", "_ai_edit_mentions",
}
WANT_CLASS = {"_AIAnswerInfoButton", "AIAnswerLayoutView"}


def build_ns():
    import discord
    from discord import ui
    ns = {"discord": discord, "ui": ui, "time": time,
          "random": random, "re": re}
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name) \
                and node.targets[0].id in WANT_ASSIGN:
            nodes.append(node)
        elif isinstance(node, ast.FunctionDef) and node.name in WANT_FUNC:
            nodes.append(node)
        elif isinstance(node, ast.ClassDef) and node.name in WANT_CLASS:
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), ns)
    return ns


def view_buttons(view):
    out, stack = [], list(getattr(view, "children", []) or [])
    while stack:
        item = stack.pop(0)
        if item.__class__.__name__.endswith("Button"):
            out.append(item)
        stack.extend(getattr(item, "children", []) or [])
        acc = getattr(item, "accessory", None)
        if acc is not None:
            stack.append(acc)
    return out


class SevenFixesTest(unittest.TestCase):
    def setUp(self):
        try:
            import discord  # noqa: F401
        except ImportError:
            self.skipTest("discord.py not installed")
        self.ns = build_ns()

    def test_search_prompt_dispute_must_search(self):
        prompt = self.ns["AI_SEARCH_PROMPT"]
        self.assertIn("disputes, corrects or challenges", prompt)
        self.assertIn("never refuse to search", prompt)
        self.assertIn("never assert that something does not exist", prompt)
        desc = self.ns["SEARCH_WEB_TOOL"]["function"]["description"]
        self.assertIn("never refuse to search", desc)

    def test_thought_min_one_second(self):
        f = self.ns["_fmt_thought_dur"]
        self.assertEqual(f(0.2), "1s")
        self.assertEqual(f(0), "1s")
        self.assertEqual(f(None), "")
        self.assertEqual(self.ns["_fmt_thought_secs"](0.2),
                         "-# **Worked for 1s**")

    def test_timer_hidden_before_five_seconds(self):
        f = self.ns["_ai_timer_suffix"]
        self.assertEqual(f(0), "")
        self.assertEqual(f(4.9), "")
        self.assertEqual(f(5), "｜5s")
        self.assertEqual(f(12), "｜10s")
        slot = {"steps": [], "t0": time.monotonic()}
        self.ns["_ai_step_start"](slot, "thinking")
        line = self.ns["_ai_current_step_line"](slot)
        self.assertTrue(line.endswith("Thinking"), line)
        slot["_cur_step"]["start"] -= 7
        line = self.ns["_ai_current_step_line"](slot)
        self.assertTrue(line.endswith("Thinking｜5s"), line)

    def test_connected_without_model_suffix(self):
        slot = {"steps": [], "t0": time.monotonic()}
        self.ns["_ai_status_connecting"](
            slot, "nvidia/nemotron-3.5-super-vl-120b-a12b")
        self.ns["_ai_step_start"](slot, "thinking")
        final = self.ns["_ai_progress_final_text"](slot)
        self.assertIn("Connected to Nemotron 3.5 Super VL\n", final + "\n")
        self.assertNotIn("Super VL model", final)

    def test_nemotron_thinking_variants_and_budget(self):
        self.assertIn('"reasoning_effort": "high"', SRC)
        self.assertIn('"reasoning_budget": 4096', SRC)
        self.assertIn('{"enable_thinking": True}', SRC)
        self.assertEqual(
            self.ns["ai_max_tokens_for_model"](
                "nvidia/nemotron-3.5-super-vl-120b-a12b"), 8000)
        self.assertEqual(
            self.ns["ai_max_tokens_for_model"](
                "nvidia/nemotron-3.5-lightning-30b-a3b"), 8000)

    def _make_answer_view(self, state):
        ns = self.ns

        def render(idx):
            view = ns["AIAnswerLayoutView"](42, state, render, idx)
            for item in ns["_ai_answer_header_items"](
                    state, render, idx, "-# **Worked for 1s**",
                    "-# Connected to Step 5", owner_id=42):
                view.add_item(item)
            return view

        return render(0), render

    def test_info_edit_no_chip_and_binds_message(self):
        ns = self.ns
        state = ns["_ai_answer_state"]()
        view, _render = self._make_answer_view(state)
        btn = view_buttons(view)[0]
        btn._view = view
        edits = []

        class Resp:
            async def edit_message(self, **kw):
                edits.append(kw)

        class Msg:
            id = 123

        class Interaction:
            response = Resp()
            message = Msg()

        asyncio.run(btn.callback(Interaction()))
        self.assertEqual(len(edits), 1)
        # edit 明確帶原作者 id 保留 reply 黃底（OSLF 2026-12-29）
        am = edits[0]["allowed_mentions"]
        self.assertEqual([u.id for u in am.users], [42])
        self.assertTrue(am.replied_user)
        blob = str(edits[0]["view"].to_components())
        self.assertNotIn("<@42>", blob)
        # 新 view 已綁訊息，on_timeout edit 得到
        self.assertIs(edits[0]["view"].message, Interaction.message)
        self.assertTrue(state["expanded"])

    def test_button_ttl_one_hour(self):
        # 按鈕逾時一小時（OSLF 2026-12-31）
        self.assertEqual(self.ns["AI_ANSWER_BUTTON_TTL"], 3600)
        self.assertIn("timeout=AI_ANSWER_BUTTON_TTL", SRC)

    def test_expired_info_click_locks_disabled(self):
        ns = self.ns
        state = ns["_ai_answer_state"]()
        state["deadline"] = time.monotonic() - 1
        view, _render = self._make_answer_view(state)
        btn = view_buttons(view)[0]
        btn._view = view
        edits = []

        class Resp:
            async def edit_message(self, **kw):
                edits.append(kw)

        class Interaction:
            response = Resp()
            message = object()

        asyncio.run(btn.callback(Interaction()))
        self.assertTrue(state["expired"])
        self.assertFalse(state["expanded"])
        new_btn = view_buttons(edits[0]["view"])[0]
        self.assertTrue(new_btn.disabled)

    def test_on_timeout_edits_disabled_with_mention(self):
        ns = self.ns
        state = ns["_ai_answer_state"]()
        view, _render = self._make_answer_view(state)
        edits = []

        class Msg:
            async def edit(self, **kw):
                edits.append(kw)

        ns["_ai_bind_answer_view"](view, Msg())
        asyncio.run(view.on_timeout())
        self.assertTrue(state["expired"])
        self.assertEqual(len(edits), 1)
        self.assertEqual(
            [u.id for u in edits[0]["allowed_mentions"].users], [42])
        self.assertTrue(view_buttons(edits[0]["view"])[0].disabled)


if __name__ == "__main__":
    unittest.main()


class SearchSwitchTest(unittest.TestCase):
    """搜尋手動開關（OSLF 2026-12-19 追加）：與 m.{model} 共存、
    不可疊加取第一個、content 逗號分隔最多 3 個。"""

    def setUp(self):
        ns = {"re": re}
        want_assign = {"_AI_SEARCH_TOKEN_RE", "AI_SEARCH_FORCED_MAX",
                       "_AI_MODEL_TOKEN_RE"}
        for node in TREE.body:
            if isinstance(node, ast.Assign) \
                    and isinstance(node.targets[0], ast.Name) \
                    and node.targets[0].id in want_assign:
                exec(compile(ast.Module([node], []), "m", "exec"), ns)
            if isinstance(node, ast.FunctionDef) and node.name in (
                    "parse_ai_search_switch", "ai_search_directive_prompt"):
                exec(compile(ast.Module([node], []), "m", "exec"), ns)
        self.parse = ns["parse_ai_search_switch"]
        self.prompt = ns["ai_search_directive_prompt"]

    def test_on_off(self):
        clean, d = self.parse("問題\nm.search_on")
        self.assertEqual((clean, d["mode"]), ("問題", "on"))
        clean, d = self.parse("問題 m.search_off")
        self.assertEqual((clean, d["mode"]), ("問題", "off"))

    def test_forced_content_variants(self):
        _, d = self.parse("問題\nm.search.737 MAX 8-200_on")
        self.assertEqual(d, {"mode": "forced_on",
                             "queries": ["737 MAX 8-200"]})
        _, d = self.parse("問題 m.search.737MAX8200")  # _on 可不標
        self.assertEqual(d["mode"], "forced_on")
        _, d = self.parse("問題\nm.search.台中天氣_off")
        self.assertEqual(d, {"mode": "forced_off",
                             "queries": ["台中天氣"]})

    def test_comma_max_three_drop_rest(self):
        _, d = self.parse("問題\nm.search.甲,乙，丙,丁_off")
        self.assertEqual(d["queries"], ["甲", "乙", "丙"])
        self.assertEqual(d["mode"], "forced_off")

    def test_no_stacking_first_wins(self):
        clean, d = self.parse("問題\nm.search_on\nm.search_off")
        self.assertEqual(d["mode"], "on")
        self.assertNotIn("m.search", clean)

    def test_coexists_with_model_token(self):
        for text in ("問題 m.step-5-preview m.search_on",
                     "問題 m.search_on m.step-5-preview",
                     "問題\nm.search.台中天氣,台股_on m.step-5-preview"):
            clean, d = self.parse(text)
            self.assertIsNotNone(d, text)
            self.assertIn("m.step-5-preview", clean, text)
            self.assertNotIn("m.search", clean, text)

    def test_inline_mention_not_token(self):
        clean, d = self.parse("一般內文提到 m.search_on 這個詞而已")
        self.assertIsNone(d)
        self.assertIn("m.search_on", clean)

    def test_directive_prompts(self):
        self.assertIn("MUST call search_web",
                      self.prompt({"mode": "on", "queries": []}))
        self.assertIn("do not pretend you searched",
                      self.prompt({"mode": "off", "queries": []}))
        self.assertIn("forced results only",
                      self.prompt({"mode": "forced_off", "queries": ["x"]}))
        self.assertEqual(self.prompt(None), "")
