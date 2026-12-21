"""Gemini 完整串流＋浮水印分流＋Worked for（OSLF 2026-12-19）。

- OpenAI 相容端點 include_thoughts 串思考摘要（<thought> 標籤
  當進度不進正文）、stream_options.include_usage、
  tool_calls extra_content.thought_signature 原樣帶回下一輪。
- native 圖回合改 streamGenerateContent SSE + includeThoughts。
- 浮水印：Hydrogen/Helium 跟 NIM 同一個 (3 PRVW Patch 7，
  正式版 3 未出，OSLF 2026-12-21 修正)，其他 Gemini (2.8 loop)；
  follow-up 照實際模型，不寫 (follow-up)。
- header Thought for → Worked for 總時間，舊行仍可剝除。
"""
import ast
import os
import pathlib
import re
import time
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)


def _extract(names):
    nodes = []
    for node in TREE.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) \
                and node.name in names:
            nodes.append(node)
        elif isinstance(node, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id in names
                for t in node.targets):
            nodes.append(node)
    g = {"re": re, "os": os, "time": time}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(MAIN), "exec"), g)
    return g


class WatermarkTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.g = _extract({"AI_GEMINI_DEFAULT_THINKING_MODELS",
                          "ai_watermark_version"})
        cls.ver = staticmethod(cls.g["ai_watermark_version"])

    def test_hydrogen_helium_are_3_prvw_patch_7(self):
        # 正式版 3 未出，跟 NIM 同一個 preview 浮水印（OSLF 2026-12-21）
        self.assertEqual(self.ver("gemini", "gemini-4-hydrogen"),
                         "3 PRVW Patch 7")
        self.assertEqual(self.ver("gemini", "gemini-helium"),
                         "3 PRVW Patch 7")
        self.assertEqual(self.ver("gemini_lite", "gemini-4-helium"),
                         "3 PRVW Patch 7")

    def test_other_gemini_are_28_loop(self):
        for m in ("gemini-3.8-flash", "gemini-3.6-flash",
                  "gemini-2.5-flash", "gemini-3.5-flash-lite",
                  "gemini-3.1-flash-lite"):
            self.assertEqual(self.ver("gemini", m), "2.8 loop", m)

    def test_followup_watermark_uses_actual_model(self):
        # follow-up 不寫 (follow-up)，依實際 provider/model 同主回合
        # 規則（OSLF 2026-12-21）：NIM/Hydrogen 都是 preview 標示。
        self.assertNotIn("**67+AI** (follow-up)", SRC)
        self.assertIn("_fu_ver = ai_watermark_version(_fu_provider, model",
                      SRC)
        self.assertIn("**67+AI** ({_fu_ver})", SRC)
        self.assertEqual(self.ver("nvidia", "qwen/qwen4-35b-a3b"),
                         "3 PRVW Patch 7")
        self.assertEqual(self.ver("gemini", "gemini-4-hydrogen"),
                         "3 PRVW Patch 7")

    def test_other_providers_unchanged(self):
        self.assertEqual(self.ver("nvidia", "qwen/qwen4-35b-a3b"),
                         "3 PRVW Patch 7")
        self.assertEqual(self.ver("groq", "openai/gpt-oss-120b"), "1")
        self.assertEqual(self.ver("", ""), "?")
        self.assertIn("used_model = _ov_model", SRC)
        self.assertIn("ai_watermark_version(", SRC)


class StreamCompletenessTest(unittest.TestCase):
    def test_include_thoughts_and_usage_variants(self):
        self.assertIn('"include_thoughts": True', SRC)
        self.assertIn('"_stream_options": {"include_usage": True}', SRC)
        self.assertIn('kw2["stream_options"] = _so', SRC)

    def test_thought_tag_is_progress_not_visible(self):
        g = _extract({"_has_visible_text"})
        f = g["_has_visible_text"]
        self.assertFalse(f("<thought>thinking…</thought>"))
        self.assertFalse(f("<thought>still thinking"))
        self.assertTrue(f("<thought>x</thought>answer"))
        self.assertIn('"<thought>" in text', SRC)

    def test_thought_signature_round_trip(self):
        self.assertIn('slot["extra_content"] = _extra', SRC)
        self.assertIn('**({"extra_content": c["extra_content"]}', SRC)
        self.assertIn("_call[\"extra_content\"] = _extra", SRC)

    def test_native_streaming(self):
        self.assertIn(":streamGenerateContent?alt=sse&key={key}", SRC)
        self.assertIn('"includeThoughts": True', SRC)
        self.assertIn('part.get("thought")', SRC)
        self.assertIn("status_slot=ai_status", SRC)
        self.assertNotIn(":generateContent?key={key}", SRC)


class WorkedForTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.g = _extract({"_fmt_thought_dur", "_fmt_thought_secs",
                          "_THOUGHT_LINE_RE", "_ai_worked_secs"})

    def test_header_text_and_min_1s(self):
        self.assertEqual(self.g["_fmt_thought_secs"](0.2),
                         "-# **Worked for 1s**")
        self.assertEqual(self.g["_fmt_thought_secs"](65),
                         "-# **Worked for 1m 5s**")
        self.assertNotIn('f"**Thought for', SRC)
        self.assertNotIn('f"-# **Thought for', SRC)

    def test_old_and_new_lines_strippable(self):
        rx = self.g["_THOUGHT_LINE_RE"]
        self.assertTrue(rx.match("-# **Thought for 11s**"))
        self.assertTrue(rx.match("-# **Worked for 11s**"))
        self.assertTrue(rx.match(
            "-# [Jump Back](https://x)｜****Worked for 11s****"))

    def test_total_time_from_first_connecting(self):
        slot = {"turn_t0": time.monotonic() - 30}
        self.assertGreaterEqual(self.g["_ai_worked_secs"](slot, 1), 29)
        self.assertEqual(self.g["_ai_worked_secs"]({}, 7), 7)
        self.assertIn('status_slot.setdefault("turn_t0", now)', SRC)
        self.assertIn("_worked_secs = _ai_worked_secs(ai_status, think_secs)",
                      SRC)
        self.assertIn("_ts_fu = _ai_worked_secs(ai_status, _ts_fu)", SRC)


if __name__ == "__main__":
    unittest.main()
