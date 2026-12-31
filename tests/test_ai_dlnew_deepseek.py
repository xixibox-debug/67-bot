"""dl.new DeepSeek（OSLF 2026-12-31）測試。

不進一般 cascade 輪巡（AI_MODEL_ROSTER 無它），在
AI_OVERRIDE_ONLY_MODELS，m.deepseek／m.大肥魚 等別名可指定；
另有重模型位：Decision heavy＋NIM 重模型大塞車＋非政治時
換 DS 先打。政治加嚴判斷（Kimi 關鍵字＋代號／領導人／主權
／Decision sensitive）只套自動重模型位，命中不送 DS；
手動 m. 強打大肥魚不過濾（OSLF 2026-12-31）。DL_API_KEY 缺 key 時
dl_client=None，兩條路都跳過。AST 抽取，不 import 整支 bot。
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

WANT_ASSIGN = {
    "AI_MODEL_ROSTER", "AI_OVERRIDE_ONLY_MODELS", "AI_MODEL_ALIASES",
    "AI_MODEL_DISPLAY_NAMES", "AI_GEMINI_DEFAULT_THINKING_MODELS",
    "_AI_MODEL_TOKEN_RE", "DL_MODEL_ID", "POLITICAL_KEYWORDS",
    "DS_STRICT_POLITICAL_KEYWORDS", "_DS_STRICT_PATTERNS",
    "DS_SENSITIVE_THRESHOLD", "DECISION_HEAVY_THRESHOLD",
    "AI_HEAVY_NIM_MODELS", "NIMSTATS_STALE_SEC",
}
WANT_FUNC = {
    "parse_ai_model_override", "_ai_model_roster",
    "ai_model_display_name", "ai_watermark_version",
    "ai_max_tokens_for_model", "is_political_topic",
    "ds_political_block_reason", "_nimstats_fresh",
    "ai_nim_heavy_jammed", "decision_heavy_ds_should",
}


def build_ns():
    ns = {"re": re, "os": os, "time": time}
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
                      "m.deepseek-v4.1-flash-1214", "m.大肥魚", "m.1214",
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

    def test_no_general_cascade_segment(self):
        # 不進一般 cascade 輪巡：Groq 後直接 Lightning 最後手段；
        # DS 只有 m. override 分派＋重模型位兩處呼叫
        self.assertIn('"dlnew": dl_client', SRC)
        self.assertIn("重模型位換大肥魚", SRC)
        self.assertIn("decision_heavy_ds_should", SRC)

    def test_ds_political_strict_block(self):
        f = self.ns["ds_political_block_reason"]
        # Kimi 原關鍵字
        self.assertIsNotNone(f("聊聊六四天安門"))
        # 加嚴：代號各種寫法
        for txt in ("8964?", "8 9 6 4 是什麼", "89/64", "８９６４",
                    "June 4 1989", "坦克人"):
            self.assertIsNotNone(f(txt), txt)
        # 加嚴：領導人／主權／審查
        for txt in ("習近平最近如何", "蔡英文", "台灣主權",
                    "解放軍軍演", "翻牆方法", "政府政策"):
            self.assertIsNotNone(f(txt), txt)
        # 習包子＋歐美政治（OSLF 2026-12-31）
        for txt in ("習包子最近如何", "川普關稅", "Trump tariff",
                    "拜登", "北約援烏", "NATO Ukraine", "加薩戰爭",
                    "Gaza ceasefire", "墮胎議題", "abortion rights",
                    "槍枝管制", "非法移民遣返", "歐盟脫歐",
                    "普丁與澤倫斯基", "woke cancel culture"):
            self.assertIsNotNone(f(txt), txt)
        # Decision sensitive 語意分數
        self.assertIsNotNone(f("那件事你怎麼看", 0.9))
        self.assertIsNone(f("那件事你怎麼看", 0.01))
        # 一般題不擋
        self.assertIsNone(f("幫我寫一首詩"))
        self.assertIsNone(f("explain recursion", 0.01))

    def test_heavy_jammed_and_ds_should(self):
        now = 1_800_000_000.0
        def cache(m3, step):
            return {"models": {
                        "minimax-m3.1-flash": {"status": m3},
                        "step-5-preview": {"status": step}},
                    "last_probe": now - 60}
        jam = self.ns["ai_nim_heavy_jammed"]
        self.assertTrue(jam(cache("Jammed", "Jammed"), now))
        self.assertTrue(jam(cache("Jammed", "Busy"), now))
        self.assertFalse(jam(cache("Busy", "Busy"), now))
        self.assertFalse(jam(cache("Healthy", "Jammed"), now))
        self.assertFalse(jam(cache("Jammed", "Jammed"),
                             now + 99999))  # 資料過舊
        should = self.ns["decision_heavy_ds_should"]
        self.assertTrue(should({"heavy": 0.9}, True, True,
                               False, None))
        self.assertFalse(should({"heavy": 0.1}, True, True,
                                False, None))
        self.assertFalse(should({"heavy": 0.9}, False, True,
                                False, None))
        self.assertFalse(should({"heavy": 0.9}, True, False,
                                False, None))
        self.assertFalse(should({"heavy": 0.9}, True, True,
                                True, None))
        # 政治題自動略過 DS
        self.assertFalse(should({"heavy": 0.9}, True, True,
                                False, "keyword"))
        self.assertFalse(should(None, True, True, False, None))

    def test_manual_override_not_political_filtered(self):
        # 手動強打大肥魚不用被政治過濾：ds_political_block_reason
        # 只剩自動重模型位一處呼叫，override 分派不再攔截
        self.assertEqual(
            SRC.count("ds_political_block_reason("), 2)  # def＋自動位
        self.assertIn("手動強打大肥魚不用被政治過濾", SRC)
        self.assertNotIn("不送 DeepSeek", SRC)

    def test_minimal_payload_no_chat_template_kwargs(self):
        # dl.new 端點未實測：只送最小 payload，不走 NV family
        # 的 chat_template_kwargs 關思考（400 會直接 Suck）
        self.assertIn("if m == DL_MODEL_ID:", SRC)


if __name__ == "__main__":
    unittest.main()
