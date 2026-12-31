"""Gemini Hydrogen/Helium 400：跨模型 tool 歷史缺 thought_signature。

cascade 先跑 NIM 執行工具、再切 Gemini 時，舊 tool call 沒有
簽名，Gemini 4 直接 400。補 Google 文件的
skip_thought_signature_validator；非 Gemini 剝 extra_content。
"""
import ast
import pathlib
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)


def _extract(name):
    nodes = [n for n in TREE.body
             if isinstance(n, ast.FunctionDef) and n.name == name]
    g = {}
    exec(compile(ast.Module(body=nodes, type_ignores=[]),
                 str(MAIN), "exec"), g)
    return g[name]


class SanitizeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.f = staticmethod(_extract("ai_sanitize_tool_call_history"))

    def _msgs(self):
        return [
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": None, "tool_calls": [
                {"id": "c1", "type": "function",
                 "function": {"name": "search_web", "arguments": "{}"}}]},
            {"role": "tool", "tool_call_id": "c1", "content": "ok"},
        ]

    def test_gemini_gets_skip_validator(self):
        for m in ("gemini-helium", "gemini-4-hydrogen"):
            out = self.f(self._msgs(), m)
            sig = out[1]["tool_calls"][0]["extra_content"]["google"][
                "thought_signature"]
            self.assertEqual(sig, "skip_thought_signature_validator", m)

    def test_real_signature_preserved(self):
        msgs = self._msgs()
        msgs[1]["tool_calls"][0]["extra_content"] = {
            "google": {"thought_signature": "real-sig"}}
        out = self.f(msgs, "gemini-helium")
        self.assertEqual(
            out[1]["tool_calls"][0]["extra_content"]["google"]
            ["thought_signature"], "real-sig")

    def test_non_gemini_strips_extra_content(self):
        msgs = self._msgs()
        msgs[1]["tool_calls"][0]["extra_content"] = {
            "google": {"thought_signature": "real-sig"}}
        out = self.f(msgs, "qwen/qwen4-35b-a3b")
        self.assertNotIn("extra_content", out[1]["tool_calls"][0])

    def test_original_untouched_and_wired(self):
        msgs = self._msgs()
        self.f(msgs, "gemini-helium")
        self.assertNotIn("extra_content", msgs[1]["tool_calls"][0])
        self.assertIn("ai_sanitize_tool_call_history(\n"
                      "                    kw2[\"messages\"], model)", SRC)
        self.assertIn("[ai-400] model=%s", SRC)


if __name__ == "__main__":
    unittest.main()


class DirectSuckTest(unittest.TestCase):
    def test_400_aborts_without_variant_downgrade(self):
        self.assertIn("raise AiProviderBadRequest(", SRC)
        self.assertIn('status_slot["ai_400_abort"] = True', SRC)
        self.assertIn("if extra and status == 422:", SRC)
        self.assertNotIn("if extra and status in (400, 422):", SRC)
        # cascade 各段都看 abort 旗標，不換下一台
        self.assertGreaterEqual(SRC.count('ai_status.get("ai_400_abort")'), 8)

    def test_override_failure_is_suck_not_cascade(self):
        # m. override 段後所有 cascade 段都以 override is None 為前提，
        # 失敗 ai_reply=None 落到 AI_ERROR_TEXT
        self.assertIn('AI_ERROR_TEXT = "❌ 67+AI suck. Try again later."', SRC)
        self.assertGreaterEqual(
            SRC.count("ai_model_override is None and not ai_status"), 5)
