"""67+AI 最終答案 Thought 資料按鈕（OSLF 2026-12-19）測試。

預設收合：Thought 行＋info 按鈕；展開顯示累積步驟清單（Connected
to {display name}）＋large Separator、按鈕 emoji 換 up；
逾期 disabled。以真 discord.py 抽取 main.py 節點序列化 payload。
"""
import ast
import pathlib
import random
import re
import time
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT_ASSIGN = {
    "AI_NO_PING_MENTIONS", "AI_PING_MENTIONS", "AI_LOADING_EMOJI", "AI_EMOJI_SEARCH",
    "AI_EMOJI_TOOL", "AI_EMOJI_CONNECTOR",
    "AI_CONNECTOR_STEP_LABELS", "AI_EMOJI_ASK", "AI_EMOJI_SUCCESS", "AI_EMOJI_FAIL",
    "AI_MODEL_DISPLAY_NAMES", "AI_INFO_EMOJI_ID", "AI_UP_EMOJI_ID",
    "AI_ANSWER_BUTTON_TTL",
}
WANT_FUNC = {
    "_fmt_elapsed", "_ai_timer_suffix", "_fmt_actual_secs", "_fmt_thought_dur",
    "_ai_step_detail_text", "_ai_step_done_line", "_ai_step_complete",
    "_ai_step_start", "_ai_step_fail", "_ai_progress_final_text",
    "_ai_status_connecting", "ai_model_display_name",
    "_ai_answer_state", "_ai_answer_header_items",
    "_ai_bind_answer_view",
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


class AnswerHeaderTest(unittest.TestCase):
    def setUp(self):
        try:
            import discord  # noqa: F401
        except ImportError:
            self.skipTest("discord.py not installed")
        self.ns = build_ns()

    def _render_factory(self, state, progress):
        ns = self.ns

        def render(idx):
            from discord import ui
            view = ns["AIAnswerLayoutView"](123, state, render, idx)
            for item in ns["_ai_answer_header_items"](
                    state, render, idx, "-# **Thought for 17s**", progress,
                    owner_id=123):
                view.add_item(item)
            view.add_item(ui.TextDisplay("answer body"))
            return view
        return render

    def test_collapsed_default_info_button(self):
        ns = self.ns
        state = ns["_ai_answer_state"]()
        progress = "-# <:Successful:1583667738428051608> Connected to Step 5"
        view = self._render_factory(state, progress)(0)
        blob = str(view.to_components())
        self.assertIn("Thought for 17s", blob)
        self.assertNotIn("<@123>", blob)  # 無 chip（OSLF 放棄 mention 方案）
        self.assertIn("1583735143724613755", blob)  # info emoji
        self.assertNotIn("Connected to Step 5", blob)
        self.assertNotIn("'content': ''", blob)

    def test_expanded_steps_large_separator_up_emoji(self):
        ns = self.ns
        state = ns["_ai_answer_state"]()
        state["expanded"] = True
        progress = "-# <:Successful:1583667738428051608> Connected to Step 5"
        view = self._render_factory(state, progress)(0)
        payload = view.to_components()
        blob = str(payload)
        self.assertIn("Connected to Step 5", blob)
        self.assertIn("1583737390172995656", blob)  # up emoji
        self.assertIn("'spacing': 2", blob)  # SeparatorSpacing.large

    def test_expired_button_disabled(self):
        ns = self.ns
        state = ns["_ai_answer_state"]()
        state["expired"] = True
        view = self._render_factory(state, "steps")(0)
        self.assertIn("'disabled': True", str(view.to_components()))

    def test_display_names_roster(self):
        ns = self.ns
        expect = {
            "stepfun-ai/step-5-preview": "Step 5",
            "minimaxai/minimax-m3.1-flash": "MiniMax M3.1 Flash",
            "nvidia/nemotron-3.5-super-vl-120b-a12b": "Nemotron 3.5 Super VL",
            "gemini-2.5-flash": "Gemini 2.5 Flash",
            "gemini-3.8-flash": "Gemini 3.8 Flash",
            "gemini-3.6-flash": "Gemini 3.6 Flash",
            "gemini-3.5-flash-lite": "Gemini 3.5 Flash-Lite",
            "gemini-3.1-flash-lite": "Gemini 3.1 Flash-Lite",
            "llama-3.3-70b-versatile": "Llama 3.3 70B",
            "gemini-4-hydrogen": "Gemini Hydrogen",
            "gemini-helium": "Gemini Helium",
        }
        for model, name in expect.items():
            self.assertEqual(ns["ai_model_display_name"](model), name)
        self.assertNotIn("-120b-a12b",
                         ns["ai_model_display_name"](
                             "nvidia/nemotron-3.5-super-vl-120b-a12b"))

    def test_final_text_connected_display_name_cascade(self):
        ns = self.ns
        slot = {"phase": "connecting", "t0": time.monotonic(),
                "chars": 0, "tool": ""}
        ns["_ai_status_connecting"](slot, "stepfun-ai/step-5-preview")
        ns["_ai_step_start"](slot, "thinking")
        ns["_ai_step_fail"](slot)
        ns["_ai_status_connecting"](
            slot, "nvidia/nemotron-3.5-super-vl-120b-a12b")
        ns["_ai_step_start"](slot, "thinking")
        ns["_ai_step_start"](slot, "writing")
        final = ns["_ai_progress_final_text"](slot)
        self.assertIn("Connected to Step 5", final)
        self.assertIn("Connected to Nemotron 3.5 Super VL", final)
        self.assertNotIn("120b-a12b", final)


if __name__ == "__main__":
    unittest.main()
