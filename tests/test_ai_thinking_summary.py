"""67+AI 串流思考標籤（OSLF 2027-01-02 Discoflow 設計）測試。

思考標籤直接取代 Thinking 字樣：即時行 loading emoji＋標籤＋
計時，結算行 -# Successful 標籤｜秒數（失敗 Fail），不再有
-# · 標籤副標行。同一段 Thinking 換真標題時前一標籤段先
結算成一行、各自秒數；每段最多 4 個標籤段。沒抓到真標題
就維持 Thinking，不用關鍵字猜標籤（OSLF 2027-01-02）。
只萃取 reasoning
標題式短句（**標題** / # 標題），原始思考鏈不顯示，敏感
字眼標題丟棄；結算行複誦進正文開頭時剝掉，正文正常提及不剝。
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
    "_AI_THINKING_SUMMARY_BLOCK",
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

SUCCESS = "<:Successful:1583667738428051608>"
FAIL = "<:Fail:1583667741666312394>"
TOOL = "<:Tool:1583667744115662879>"
LOADING_THINKING = "<a:67_plus_ai_loading_2:1573968876671336469>"
LOADING_WRITING = "<a:67_plus_ai_loading_1:1573966502464323645>"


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

    def test_label_replaces_thinking_live_and_settled(self):
        ns, slot = self.ns, self.slot
        slot["_cur_step"]["start"] = time.monotonic() - 10
        ns["_ai_thinking_feed"](slot, "先看題目。**分析計算過程**\n把數字代入")
        cur = ns["_ai_current_step_line"](slot)
        self.assertEqual(cur, f"{LOADING_THINKING} 分析計算過程｜10s")
        self.assertNotIn("Thinking", cur)
        self.assertNotIn("-# ·", cur)
        ns["_ai_step_start"](slot, "writing")
        self.assertEqual(slot["steps"],
                         [f"-# {SUCCESS} 分析計算過程｜10s"])
        self.assertNotIn("-# ·", "\n".join(slot["steps"]))
        # 結算後即時狀態清掉
        self.assertNotIn("_thinking_current", slot)
        self.assertNotIn("_thinking_buf", slot)

    def test_live_label_no_timer_under_five_seconds(self):
        ns, slot = self.ns, self.slot
        ns["_ai_thinking_feed"](slot, "**分析計算過程**")
        self.assertEqual(ns["_ai_current_step_line"](slot),
                         f"{LOADING_THINKING} 分析計算過程")

    def test_new_heading_settles_previous_segment_own_secs(self):
        ns, slot = self.ns, self.slot
        ns["_ai_thinking_feed"](slot, "**分析計算過程**")
        # 第一段已跑 5 秒時換真標題：先結算成一行，新段起算
        slot["_cur_step"]["summary_segments"][-1]["start"] = \
            time.monotonic() - 5
        ns["_ai_thinking_feed"](slot, "再驗算。**重新計算**")
        self.assertEqual(slot["steps"],
                         [f"-# {SUCCESS} 分析計算過程｜5s"])
        self.assertEqual(ns["_ai_current_step_line"](slot).split(" ", 1)[1]
                         .split("｜")[0], "重新計算")
        slot["_cur_step"]["summary_segments"][-1]["start"] = \
            time.monotonic() - 20
        ns["_ai_step_start"](slot, "writing")
        self.assertEqual(slot["steps"], [
            f"-# {SUCCESS} 分析計算過程｜5s",
            f"-# {SUCCESS} 重新計算｜20s",
        ])

    def test_keyword_content_without_heading_keeps_thinking(self):
        # 關鍵字內容（計算/公式/問題/需求…）不再猜標籤：
        # 沒真標題就維持 Thinking，即時與結算都是
        ns, slot = self.ns, self.slot
        slot["_cur_step"]["start"] = time.monotonic() - 12
        ns["_ai_thinking_feed"](
            slot, "使用者問的問題要先把公式列出來慢慢計算，"
                  "比較各個方案的資料再規劃步驟處理翻譯需求" * 6)
        self.assertNotIn("_thinking_current", slot)
        self.assertEqual(ns["_ai_current_step_line"](slot),
                         f"{LOADING_THINKING} Thinking｜10s")
        ns["_ai_step_start"](slot, "writing")
        self.assertEqual(slot["steps"],
                         [f"-# {SUCCESS} Thinking｜12s"])
        self.assertNotIn("理解問題需求", chr(10).join(slot["steps"]))
        self.assertNotIn("分析計算過程", chr(10).join(slot["steps"]))

    def test_first_heading_segment_starts_at_thinking_start(self):
        # 第一個真標題出現時，標籤段起算 = Thinking 步驟起點
        ns, slot = self.ns, self.slot
        start = time.monotonic() - 12
        slot["_cur_step"]["start"] = start
        ns["_ai_thinking_feed"](slot, "先想很久都沒有標題" * 10)
        self.assertNotIn("_thinking_current", slot)
        ns["_ai_thinking_feed"](slot, "**整理已知條件**")
        segments = slot["_cur_step"]["summary_segments"]
        self.assertEqual(len(segments), 1)
        self.assertEqual(segments[0]["start"], start)
        ns["_ai_step_start"](slot, "writing")
        self.assertEqual(slot["steps"],
                         [f"-# {SUCCESS} 整理已知條件｜12s"])

    def test_no_label_keeps_thinking(self):
        ns, slot = self.ns, self.slot
        slot["_cur_step"]["start"] = time.monotonic() - 5
        ns["_ai_thinking_feed"](slot, "短短想一下")  # 無真標題
        self.assertEqual(ns["_ai_current_step_line"](slot),
                         f"{LOADING_THINKING} Thinking｜5s")
        ns["_ai_step_start"](slot, "search", "content")
        self.assertEqual(slot["steps"],
                         [f"-# {SUCCESS} Thinking｜5s"])

    def test_failed_thinking_label_uses_fail_emoji(self):
        ns, slot = self.ns, self.slot
        slot["_cur_step"]["start"] = time.monotonic() - 7
        ns["_ai_thinking_feed"](slot, "**分析計算過程**")
        ns["_ai_step_complete"](slot, ok=False)
        self.assertEqual(slot["steps"],
                         [f"-# {FAIL} 分析計算過程｜7s"])

    def test_sensitive_and_long_headings_dropped(self):
        ns, slot = self.ns, self.slot
        ns["_ai_thinking_feed"](
            slot, "**回想 system prompt 的 persona 設定**"
                  "**這是一個超過三十六個字元而且應該被丟棄的超長標題測試文字繼續加長再加長還要更長一點點**"
                  "**看 https://example.com**")
        # 敏感/超長/連結標題全丟棄，不猜標籤、維持 Thinking
        self.assertNotIn("_thinking_current", slot)
        self.assertNotIn("system", slot.get("_thinking_current") or "")
        self.assertNotIn("超長", slot.get("_thinking_current") or "")
        self.assertNotIn("http", slot.get("_thinking_current") or "")

    def test_cap_four_segments_and_dedupe(self):
        ns, slot = self.ns, self.slot
        for i in range(6):
            ns["_ai_thinking_feed"](slot, f"**步驟標籤{i}**")
        ns["_ai_thinking_feed"](slot, "**步驟標籤0**")  # 重複不切段
        ns["_ai_step_start"](slot, "writing")
        self.assertEqual(len(slot["steps"]), 4)
        joined = "\n".join(slot["steps"])
        for i in range(4):
            self.assertIn(f"步驟標籤{i}｜", joined)
        self.assertNotIn("步驟標籤4", joined)
        self.assertNotIn("步驟標籤5", joined)
        self.assertNotIn("-# ·", joined)

    def test_feed_ignored_when_not_thinking(self):
        ns, slot = self.ns, self.slot
        ns["_ai_step_start"](slot, "tool", "read_channel")
        ns["_ai_thinking_feed"](slot, "**分析計算過程**")
        self.assertNotIn("_thinking_current", slot)

    def test_label_lines_stripped_from_echoed_reply(self):
        strip = self.ns["_strip_leading_thought_lines"]
        text = (f"-# {SUCCESS} Connected to model\n"
                f"-# {SUCCESS} 分析計算過程｜5s\n"
                f"-# {SUCCESS} Search `content`\n"
                f"-# {SUCCESS} 重新計算｜20s\n"
                f"-# {FAIL} 檢查單位換算｜1m23s\n"
                "-# · 分析計算過程\n"
                "答案是 42。")
        self.assertEqual(strip(text), "答案是 42。")
        # 本文正常提及不剝（無 -#＋結果 emoji＋秒數形狀）
        self.assertIn("分析計算過程｜5s 是重點",
                      strip("分析計算過程｜5s 是重點\n答案如下"))
        self.assertIn("· 分析計算過程",
                      strip("說明如下\n· 分析計算過程是重點"))

    def test_oslf_card_with_labels(self):
        # OSLF JSON 第一張：Connected／標籤／Search／標籤，
        # 下方進行中 Use tool 行 emoji 後無空格
        ns = self.ns
        slot = {"steps": [], "t0": time.monotonic()}
        ns["_ai_step_start"](slot, "connecting")
        ns["_ai_step_start"](slot, "thinking")
        slot["_cur_step"]["start"] = time.monotonic() - 5
        ns["_ai_thinking_feed"](slot, "**分析計算過程**")
        ns["_ai_step_start"](slot, "search", "content")
        ns["_ai_step_start"](slot, "thinking")
        slot["_cur_step"]["start"] = time.monotonic() - 20
        ns["_ai_thinking_feed"](slot, "**重新計算**")
        ns["_ai_step_start"](slot, "tool", "tools")
        self.assertEqual(slot["steps"], [
            f"-# {SUCCESS} Connected to model",
            f"-# {SUCCESS} 分析計算過程｜5s",
            f"-# {SUCCESS} Search `content`",
            f"-# {SUCCESS} 重新計算｜20s",
        ])
        self.assertEqual(ns["_ai_current_step_line"](slot),
                         f"{TOOL}Use tool `tools`")

    def test_oslf_card_without_labels(self):
        # OSLF JSON 第二張：Thinking／Search／Thinking／結算
        # Use tool 行有空格，下方 Generating＋First token
        ns = self.ns
        slot = {"steps": [], "t0": time.monotonic()}
        ns["_ai_step_start"](slot, "connecting")
        ns["_ai_step_start"](slot, "thinking")
        slot["_cur_step"]["start"] = time.monotonic() - 5
        ns["_ai_step_start"](slot, "search", "content")
        ns["_ai_step_start"](slot, "thinking")
        slot["_cur_step"]["start"] = time.monotonic() - 20
        ns["_ai_step_start"](slot, "tool", "tools")
        ns["_ai_step_start"](slot, "writing")
        slot["_cur_step"]["start"] = time.monotonic() - 20
        slot["first_token"] = 3
        self.assertEqual(slot["steps"], [
            f"-# {SUCCESS} Connected to model",
            f"-# {SUCCESS} Thinking｜5s",
            f"-# {SUCCESS} Search `content`",
            f"-# {SUCCESS} Thinking｜20s",
            f"-# {TOOL} Use tool `tools`",
        ])
        self.assertEqual(ns["_ai_current_step_line"](slot),
                         f"{LOADING_WRITING} Generating｜20s\n"
                         "-# ↑ First token in 3s")

    def test_wiring_sources_feed_summary(self):
        # 三個 reasoning 來源都接上萃取：OpenAI 相容串流、
        # <thought> 標籤片段、Gemini native thought parts
        self.assertIn("_ai_thinking_feed(status_slot, str(reasoning))", SRC)
        self.assertIn("_ai_thinking_feed(status_slot, _seg[:_m.start()])", SRC)
        self.assertIn("_ai_thinking_feed(status_slot, txt)", SRC)


if __name__ == "__main__":
    unittest.main()
