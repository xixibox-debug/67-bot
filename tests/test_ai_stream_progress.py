"""67+AI 串流進度累積清單（OSLF 2026-12-19）測試。

執行中顯示即時 emoji，完成後依結果換 Successful/Fail（Use tool
成功保留 Tool emoji）併入上方 -# 清單，Separator 下方為進行中步驟。
以真 discord.py 抽取 main.py 節點執行並序列化 payload。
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
    "AI_NO_PING_MENTIONS", "AI_LOADING_EMOJI", "AI_PROGRESS_LABEL",
    "AI_EMOJI_SEARCH", "AI_EMOJI_TOOL", "AI_EMOJI_CONNECTOR",
    "AI_CONNECTOR_STEP_LABELS", "AI_EMOJI_ASK",
    "AI_EMOJI_SUCCESS", "AI_EMOJI_FAIL", "AI_MODEL_DISPLAY_NAMES",
}
WANT_FUNC = {
    "_fmt_elapsed", "_ai_timer_suffix", "_fmt_actual_secs", "_ai_step_detail_text",
    "_ai_step_done_line", "_ai_step_complete", "_ai_step_start",
    "_ai_step_fail", "_ai_progress_final_text", "_ai_current_step_line",
    "_ai_progress_view", "_ai_status_connecting", "ai_model_display_name",
}


def build_ns():
    import discord
    from discord import ui
    ns = {"discord": discord, "ui": ui, "time": time, "re": re}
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


def view_text(view):
    texts = []
    stack = list(getattr(view, "children", []) or [])
    while stack:
        item = stack.pop(0)
        content = getattr(item, "content", None)
        if isinstance(content, str):
            texts.append(content)
        stack.extend(getattr(item, "children", []) or [])
    return "\n".join(texts)


class CumulativeProgressTest(unittest.TestCase):
    def setUp(self):
        try:
            import discord  # noqa: F401
        except ImportError:
            self.skipTest("discord.py not installed")
        self.ns = build_ns()
        self.slot = {"phase": "connecting", "t0": time.monotonic(),
                     "chars": 0, "tool": ""}

    def test_full_sequence_accumulates(self):
        ns, slot = self.ns, self.slot
        ns["_ai_status_connecting"](slot)
        self.assertIn("Connecting to model",
                      view_text(ns["_ai_progress_view"](slot=slot)))
        ns["_ai_step_start"](slot, "thinking")
        slot["_cur_step"]["start"] -= 5
        ns["_ai_step_start"](slot, "search", "JR東海 股東優待")
        text = view_text(ns["_ai_progress_view"](slot=slot))
        self.assertIn("-# <:Successful:1583667738428051608> Connected to model", text)
        self.assertIn("-# <:Successful:1583667738428051608> Thinking｜5s", text)
        self.assertIn("<:Search:1583667746980499536> Search `JR東海 股東優待`", text)
        ns["_ai_step_start"](slot, "thinking")
        slot["_cur_step"]["start"] -= 20
        ns["_ai_step_start"](slot, "tool", "read_channel")
        text = view_text(ns["_ai_progress_view"](slot=slot))
        self.assertIn("-# <:Successful:1583667738428051608> Search `JR東海 股東優待`", text)
        self.assertIn("-# <:Successful:1583667738428051608> Thinking｜20s", text)
        self.assertIn("<:Tool:1583667744115662879>Use tool `read_channel`", text)
        ns["_ai_step_start"](slot, "thinking")
        slot["first_token"] = 31.0
        ns["_ai_step_start"](slot, "writing")
        text = view_text(ns["_ai_progress_view"](slot=slot))
        # Use tool 完成保留 Tool emoji（OSLF 範例）
        self.assertIn("-# <:Tool:1583667744115662879> Use tool `read_channel`", text)
        self.assertIn("<a:67_plus_ai_loading_1:1573966502464323645> Generating\n", text)  # 未滿5秒不寫計時器
        self.assertIn("-# ↑ First token in 31s", text)
        final = ns["_ai_progress_final_text"](slot)
        self.assertTrue(final.splitlines()[-1].endswith("Generating｜1s")
                        or "Generating｜" in final.splitlines()[-1])
        # 無模型名的 Connected 行最終清單直接丟掉（OSLF 2026-12-19）
        self.assertNotIn("Connected to model", final)

    def test_fail_and_cascade_accumulate(self):
        ns, slot = self.ns, self.slot
        ns["_ai_status_connecting"](slot)
        ns["_ai_step_start"](slot, "thinking")
        ns["_ai_step_fail"](slot)          # 第一台失敗
        ns["_ai_status_connecting"](slot)  # cascade 換台
        ns["_ai_step_start"](slot, "search", "query `x`\nline")
        slot["tool_failed"] = True
        ns["_ai_step_start"](slot, "thinking")
        text = view_text(ns["_ai_progress_view"](slot=slot))
        self.assertIn("-# <:Fail:1583667741666312394> Thinking｜", text)
        self.assertIn("-# <:Successful:1583667738428051608> Connected to model", text)
        self.assertIn("-# <:Fail:1583667741666312394> Search `query 'x' line`", text)

    def test_nameless_connected_dropped_named_kept(self):
        # 截圖路徑：Gemini native 嘗試沒帶模型名（已修來源）＋
        # 同模型 agent 成功；最終清單不得有無名稱 Connected，
        # 後面有名稱的對應不錯位。
        ns, slot = self.ns, self.slot
        ns["_ai_status_connecting"](slot)  # 舊 native 無名嘗試
        ns["_ai_step_start"](slot, "thinking")
        ns["_ai_status_connecting"](slot, "gemini-2.5-flash")
        ns["_ai_step_start"](slot, "thinking")
        ns["_ai_step_start"](slot, "writing")
        final = ns["_ai_progress_final_text"](slot)
        self.assertNotIn("Connected to model", final)
        self.assertEqual(final.count("Connected to Gemini 2.5 Flash"), 1)

    def test_connector_step_emoji_and_label(self):
        # 🔌 Connector 步驟（OSLF 2026-12-31）：Connector emoji＋
        # 「{站名} Connector: `{url/query}`」，不用 Tool/Use tool；
        # 失敗換 Fail。串流佔位（只有工具名）先顯示標籤無參數，
        # 執行時補 url/query 不重結算。
        ns, slot = self.ns, self.slot
        cases = [
            ("github_lookup", "https://github.com/x/y",
             "GitHub connector"),
            ("youtube_lookup", "lofi beats", "YouTube Connector"),
            ("reddit_lookup", "https://reddit.com/r/x",
             "Reddit Connector"),
            ("wikipedia_lookup", "台灣", "Wikipedia Connector"),
            ("steam_lookup", "Hades", "Steam Connector"),
        ]
        for tool, arg, label in cases:
            slot.clear(); slot.update(
                {"phase": "connecting", "t0": time.monotonic(),
                 "chars": 0, "tool": "", "steps": []})
            ns["_ai_step_start"](slot, "tool", tool)
            cur = ns["_ai_current_step_line"](slot)
            self.assertIn(
                f"<:Connector:1588195632223625286> {label}", cur)
            self.assertNotIn("Use tool", cur)
            ns["_ai_step_start"](slot, "tool", arg, tool=tool)
            cur = ns["_ai_current_step_line"](slot)
            self.assertIn(f"{label}: `{arg}`", cur)
            ns["_ai_step_start"](slot, "thinking")
            done = slot["steps"][-1]
            self.assertIn(
                f"-# <:Connector:1588195632223625286> "
                f"{label}: `{arg}`", done)
        # 失敗：Fail emoji，文字仍 Connector
        slot.clear(); slot.update(
            {"phase": "tool", "t0": time.monotonic(),
             "chars": 0, "tool": "", "steps": []})
        ns["_ai_step_start"](slot, "tool", "q", tool="github_lookup")
        slot["tool_failed"] = True
        ns["_ai_step_start"](slot, "thinking")
        self.assertIn(
            "-# <:Fail:1583667741666312394> GitHub connector: `q`",
            slot["steps"][-1])

    def test_asking_step_success_and_fail(self):
        ns, slot = self.ns, self.slot
        ns["_ai_status_connecting"](slot)
        ns["_ai_step_start"](slot, "thinking")
        ns["_ai_step_start"](slot, "ask", "要用哪個方案？")
        text = view_text(ns["_ai_progress_view"](slot=slot))
        self.assertIn("<:Ask:1583735147813937222> Asking `要用哪個方案？`", text)
        ns["_ai_step_start"](slot, "thinking")  # answered：Successful
        text = view_text(ns["_ai_progress_view"](slot=slot))
        self.assertIn(
            "-# <:Successful:1583667738428051608> Asking `要用哪個方案？`", text)
        # timed_out / error：tool_failed 記 Fail，問題截斷防爆版
        ns["_ai_step_start"](slot, "ask", "長" * 100)
        slot["tool_failed"] = True
        ns["_ai_step_start"](slot, "thinking")
        text = view_text(ns["_ai_progress_view"](slot=slot))
        self.assertIn("-# <:Fail:1583667741666312394> Asking `", text)
        self.assertNotIn("長" * 61, text)

    def test_decision_presearch_line_after_connected(self):
        # OSLF 2026-12-19：Decision 預搜行在 Connected 之後、
        # 第一個 Thinking 之前，串流與最終清單同位置、只一行；
        # 手動 m.search 的一般 Search 行不受影響（其他測試覆蓋）。
        ns, slot = self.ns, self.slot
        slot["decision_presearch_line_ok"] = True
        ns["_ai_status_connecting"](slot, "gemini-2.5-flash")
        # Connecting 中不先出現預搜行
        self.assertNotIn(
            "Search with prompt",
            view_text(ns["_ai_progress_view"](slot=slot)))
        ns["_ai_step_start"](slot, "thinking")
        text = view_text(ns["_ai_progress_view"](slot=slot))
        lines = text.splitlines()
        ci = next(i for i, l in enumerate(lines)
                  if "Connected to model" in l)
        si = next(i for i, l in enumerate(lines)
                  if "Search with prompt" in l)
        ti = next(i for i, l in enumerate(lines) if "Thinking" in l)
        self.assertLess(ci, si)
        self.assertLess(si, ti)
        self.assertIn(
            "-# <:Successful:1583667738428051608> Search with prompt",
            text)
        ns["_ai_step_start"](slot, "writing")
        final = ns["_ai_progress_final_text"](slot, decision_ok=True)
        flines = final.splitlines()
        self.assertEqual(
            sum("Search with prompt" in l for l in flines), 1)
        ci = next(i for i, l in enumerate(flines)
                  if "Connected to Gemini 2.5 Flash" in l)
        si = next(i for i, l in enumerate(flines)
                  if "Search with prompt" in l)
        ti = next(i for i, l in enumerate(flines)
                  if "Thinking｜" in l)
        self.assertLess(ci, si)
        self.assertLess(si, ti)

    def test_decision_presearch_fail_line_and_cascade(self):
        # 預搜失敗顯示 Fail 版；Connecting 失敗不消耗 pending，
        # 等成功那台 Connected 後才插入。
        ns, slot = self.ns, self.slot
        slot["decision_presearch_line_ok"] = False
        ns["_ai_status_connecting"](slot, "model-a")
        ns["_ai_step_fail"](slot)
        self.assertNotIn("Search with prompt",
                         "\n".join(slot.get("steps") or []))
        ns["_ai_status_connecting"](slot, "gemini-2.5-flash")
        ns["_ai_step_start"](slot, "thinking")
        text = view_text(ns["_ai_progress_view"](slot=slot))
        self.assertIn(
            "-# <:Fail:1583667741666312394> Search with prompt", text)
        self.assertEqual(text.count("Search with prompt"), 1)

    def test_payload_serializes_no_empty_text(self):
        ns, slot = self.ns, self.slot
        ns["_ai_status_connecting"](slot)
        ns["_ai_step_start"](slot, "thinking")
        view = ns["_ai_progress_view"](slot=slot)
        payload = view.to_components()
        self.assertTrue(payload)
        blob = str(payload)
        self.assertIn("Connected to model", blob)
        self.assertNotIn("'content': ''", blob)


if __name__ == "__main__":
    unittest.main()
