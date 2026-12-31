"""dl.new DeepSeek 只手動 m.（OSLF 2026-12-31）測試。

不進 cascade 輪巡（AI_MODEL_ROSTER 無它、無 cascade 段），
只在 AI_OVERRIDE_ONLY_MODELS，m.deepseek／m.大肥魚 等別名
可指定。DL_API_KEY 缺 key 時 dl_client=None，override 跳過。
AST 抽取，不 import 整支 bot。
"""
import ast
import os
import pathlib
import re
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT_ASSIGN = {
    "AI_MODEL_ROSTER", "AI_OVERRIDE_ONLY_MODELS", "AI_MODEL_ALIASES",
    "AI_MODEL_DISPLAY_NAMES", "AI_GEMINI_DEFAULT_THINKING_MODELS",
    "_AI_MODEL_TOKEN_RE", "DL_MODEL_ID",
}
WANT_FUNC = {
    "parse_ai_model_override", "_ai_model_roster",
    "ai_model_display_name", "ai_watermark_version",
    "ai_max_tokens_for_model",
}


def build_ns():
    ns = {"re": re, "os": os}
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name) \
                and node.targets[0].id in WANT_ASSIGN:
            nodes.append(node)
        elif isinstance(node, ast.FunctionDef) and node.name in WANT_FUNC:
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]),
                 "main.py", "exec"), ns)
    return ns


class DlNewDeepSeekTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ns = build_ns()

    def test_override_only_not_in_cascade_roster(self):
        roster = self.ns["AI_MODEL_ROSTER"]
        models = [m for _, m in roster]
        self.assertNotIn("deepseek/deepseek-v4.1-flash-1214", models)
        self.assertEqual(
            models[-3:],
            ["llama-3.3-70b-versatile", "openai/gpt-oss-120b",
             "nvidia/nemotron-3.5-lightning-30b-a3b"])
        self.assertEqual(
            self.ns["AI_OVERRIDE_ONLY_MODELS"],
            (("dlnew", "deepseek/deepseek-v4.1-flash-1214"),))
        self.assertEqual(self.ns["DL_MODEL_ID"],
                         "deepseek/deepseek-v4.1-flash-1214")

    def test_override_alias_short_and_full(self):
        for typed in ("m.deepseek", "m.deepseek-v4.1-flash",
                      "m.deepseek-v4.1-flash-1214", "m.大肥魚",
                      "m.deepseek/deepseek-v4.1-flash-1214"):
            _, _, hit = self.ns["parse_ai_model_override"](
                f"hi\n{typed}")
            self.assertEqual(
                hit, ("dlnew", "deepseek/deepseek-v4.1-flash-1214"),
                typed)

    def test_display_watermark_max_tokens(self):
        self.assertEqual(
            self.ns["ai_model_display_name"](
                "deepseek/deepseek-v4.1-flash-1214"),
            "DeepSeek V4.1 Flash")
        # 浮水印一樣 (3 PRVW Patch 7)（OSLF 2026-12-31）
        self.assertEqual(
            self.ns["ai_watermark_version"](
                "dlnew", "deepseek/deepseek-v4.1-flash-1214"),
            "3 PRVW Patch 7")
        # thinking 模型 max_tokens 放寬，避免思考吃光 visible
        self.assertEqual(
            self.ns["ai_max_tokens_for_model"](
                "deepseek/deepseek-v4.1-flash-1214"), 8000)

    def test_client_gated_on_key_and_endpoint(self):
        self.assertIn('os.getenv("DL_API_KEY")', SRC)
        self.assertIn('base_url="https://api.dl.new/v1"', SRC)
        self.assertIn("dl_client = None", SRC)
        # override 缺 key 跳過（client 為 None 不呼叫）
        self.assertIn('"dlnew": dl_client', SRC)

    def test_no_cascade_segment(self):
        # cascade 無 dl.new 段：Groq 後直接 Lightning 最後手段，
        # DeepSeek 只剩 m. override 分派一處呼叫
        self.assertNotIn("【dl.new DeepSeek", SRC)
        self.assertIn('"dlnew": dl_client', SRC)

    def test_minimal_payload_no_chat_template_kwargs(self):
        # dl.new 端點未實測：只送最小 payload，不走 NV family
        # 的 chat_template_kwargs 關思考（400 會直接 Suck）
        self.assertIn("if m == DL_MODEL_ID:", SRC)


if __name__ == "__main__":
    unittest.main()
