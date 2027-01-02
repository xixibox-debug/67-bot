"""67+AI 串流思考摘要試作（OSLF 2027-01-02）測試。

Thinking 期間顯示「正在想什麼」短標籤：只萃取 reasoning 的
標題式短句（**標題** / # 標題），無標題依關鍵字給活動標籤；
原始思考鏈不顯示，敏感字眼（system prompt/persona/記憶來源
等）標題丟棄。完成後標籤併入步驟清單，複誦進正文時剝掉。
"""
import ast
import pathlib
import re
import time
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT_ASSIGN = {
    "AI_LOADING_EMOJI", "AI_EMOJI_SEARCH", "AI_EMOJI_TOOL",
    "AI_EMOJI_CONNECTOR", "AI_CONNECTOR_STEP_LABELS", "AI_EMOJI_ASK",
    "AI_EMOJI_SUCCESS", "AI_EMOJI_FAIL",
    "_AI_THINKING_SUMMARY_BLOCK", "_AI_THINKING_ACTIVITY",
    "_THOUGHT_LINE_RE", "_AI_STEP_LINE_RE", "_SEARCH_FAILED_LINE_RE",
    "AI_SEARCH_FAILED_LINE",
}
WANT_FUNC = {
    "_fmt_elapsed", "_ai_timer_suffix", "_fmt_actual_secs",
    "_ai_step_detail_text", "_ai_thinking_summary_clean",
    "_ai_thinking_feed", "_ai_step_done_line", "_ai_step_complete",
    "_ai_step_start", "_ai_current_step_line",
    "_strip_leading_thought_lines",
}


def build_ns():
    ns = {"time": time, "re": re}
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name) \
                and node.targets[0].id in WANT_ASSIGN:
            nodes.append(node)
        elif isinstance(node, ast.FunctionDef) and node.name in WANT_FUNC:
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), ns)
    return ns


class ThinkingSummaryTest(unittest.TestCase):
    def setUp(self):
        self.ns = build_ns()
        self.slot = {"steps": [], "t0": time.monotonic()}
        self.ns["_ai_step_start"](self.slot, "thinking")

    def test_bold_heading_extracted_live_and_final(self):
        ns, slot = self.ns, self.slot
        ns["_ai_thinking_feed"](slot, "先看題目。**分析計算過程**\n把數字代入")
        ns["_ai_thinking_feed"](slot, "再驗算。**檢查單位換算**\n完成")
        cur = ns["_ai_current_step_line"](slot)
        self.assertIn("Thinking", cur)
        self.assertIn("-# · 檢查單位換算", cur)
        ns["_ai_step_start"](slot, "writing")
        self.assertIn("-# · 分析計算過程", slot["steps"])
        self.assertIn("-# · 檢查單位換算", slot["steps"])
        # 結算後即時狀態清掉
        self.assertNotIn("_thinking_current", slot)
        self.assertNotIn("_thinking_buf", slot)

    def test_keyword_fallback_then_heading_replaces(self):
        ns, slot = self.ns, self.slot
        ns["_ai_thinking_feed"](slot, "這題要先把公式列出來慢慢計算" * 6)
        self.assertEqual(slot["_thinking_current"], "分析計算過程")
        ns["_ai_thinking_feed"](slot, "**整理已知條件**")
        self.assertEqual(slot["_thinking_current"], "整理已知條件")
        ns["_ai_step_start"](slot, "writing")
        self.assertIn("-# · 整理已知條件", slot["steps"])
        self.assertNotIn("-# · 分析計算過程", slot["steps"])

    def test_sensitive_and_long_headings_dropped(self):
        ns, slot = self.ns, self.slot
        ns["_ai_thinking_feed"](
            slot, "**回想 system prompt 的 persona 設定**"
                  "**這是一個超過三十六個字元而且應該被丟棄的超長標題測試文字繼續加長再加長還要更長一點點**"
                  "**看 https://example.com**")
        # 敏感/超長/連結標題全丟棄，只剩關鍵字活動標籤
        self.assertNotIn("system", slot.get("_thinking_current") or "")
        self.assertNotIn("超長", slot.get("_thinking_current") or "")
        self.assertNotIn("http", slot.get("_thinking_current") or "")

    def test_cap_four_and_dedupe(self):
        ns, slot = self.ns, self.slot
        for i in range(6):
            ns["_ai_thinking_feed"](slot, f"**步驟標籤{i}**")
        ns["_ai_thinking_feed"](slot, "**步驟標籤0**")
        ns["_ai_step_start"](slot, "writing")
        labels = [s for s in slot["steps"] if s.startswith("-# ·")]
        self.assertEqual(len(labels), 4)

    def test_feed_ignored_when_not_thinking(self):
        ns, slot = self.ns, self.slot
        ns["_ai_step_start"](slot, "tool", "read_channel")
        ns["_ai_thinking_feed"](slot, "**分析計算過程**")
        self.assertNotIn("_thinking_current", slot)

    def test_summary_line_stripped_from_echoed_reply(self):
        strip = self.ns["_strip_leading_thought_lines"]
        text = ("-# <:Successful:1583667738428051608> Thinking｜6s\n"
                "-# · 分析計算過程\n"
                "答案是 42。")
        self.assertEqual(strip(text), "答案是 42。")
        # 本文正常提及不剝
        self.assertIn("· 分析計算過程",
                      strip("說明如下\n· 分析計算過程是重點"))

    def test_wiring_sources_feed_summary(self):
        # 三個 reasoning 來源都接上萃取：OpenAI 相容串流、
        # <thought> 標籤片段、Gemini native thought parts
        self.assertIn("_ai_thinking_feed(status_slot, str(reasoning))", SRC)
        self.assertIn("_ai_thinking_feed(status_slot, _seg[:_m.start()])", SRC)
        self.assertIn("_ai_thinking_feed(status_slot, txt)", SRC)


if __name__ == "__main__":
    unittest.main()
