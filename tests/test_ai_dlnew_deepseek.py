"""dl.new DeepSeek 接進 cascade 尾段（OSLF 2026-12-31）測試。

定位：Groq（Llama → GPT-OSS）後、NIM Lightning 最後手段前，
免費週額度先量實際扣額。DL_API_KEY 缺 key 時 dl_client=None
整段跳過；m.deepseek 別名可指定。AST 抽取，不 import 整支 bot。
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

    def test_roster_tail_position_and_provider(self):
        roster = self.ns["AI_MODEL_ROSTER"]
        models = [m for _, m in roster]
        self.assertEqual(
            models[-4:],
            ["llama-3.3-70b-versatile", "openai/gpt-oss-120b",
             "deepseek/deepseek-v4.1-flash-1214",
             "nvidia/nemotron-3.5-lightning-30b-a3b"])
        self.assertEqual(
            dict((m, p) for p, m in roster)
            ["deepseek/deepseek-v4.1-flash-1214"], "dlnew")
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
        # 尾段浮水印比照 Groq (1)
        self.assertEqual(
            self.ns["ai_watermark_version"](
                "dlnew", "deepseek/deepseek-v4.1-flash-1214"), "1")
        # thinking 模型 max_tokens 放寬，避免思考吃光 visible
        self.assertEqual(
            self.ns["ai_max_tokens_for_model"](
                "deepseek/deepseek-v4.1-flash-1214"), 8000)

    def test_client_gated_on_key_and_endpoint(self):
        self.assertIn('os.getenv("DL_API_KEY")', SRC)
        self.assertIn('base_url="https://api.dl.new/v1"', SRC)
        self.assertIn("dl_client = None", SRC)
        # cascade 段與 override 都要能缺 key 跳過
        self.assertIn("dl_client is not None", SRC)
        self.assertIn('"dlnew": dl_client', SRC)

    def test_cascade_segment_order(self):
        tail = SRC.split("【Groq：Llama → GPT-OSS】")[1]
        self.assertLess(tail.index("openai/gpt-oss-120b"),
                        tail.index("【dl.new DeepSeek"))
        self.assertLess(tail.index("【dl.new DeepSeek"),
                        tail.index("【尾段最後手段"))
        # 圖片回合跳過（非 vision）、400 直接 Suck 不換最後手段
        seg = tail.split("【dl.new DeepSeek")[1] \
            .split("【尾段最後手段")[0]
        self.assertIn("not image_urls", seg)
        self.assertIn('ai_400_abort', seg)

    def test_minimal_payload_no_chat_template_kwargs(self):
        # dl.new 端點未實測：只送最小 payload，不走 NV family
        # 的 chat_template_kwargs 關思考（400 會直接 Suck）
        self.assertIn("if m == DL_MODEL_ID:", SRC)


if __name__ == "__main__":
    unittest.main()
