"""dl.new DeepSeek（OSLF 2026-12-31）測試。

預設擺第一（AI_MODEL_ROSTER 首位，OSLF 2026-12-31）：
非圖片、非政治、週額度未鎖先打，政治自動換別人，額度
用完鎖到週一 00:00 UTC 重置不打；m.deepseek／m.大肥魚
等別名可指定。政治加嚴判斷（Kimi 關鍵字＋代號／領導人
／主權／Decision sensitive）只套自動路徑，命中不送 DS；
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
    "_DL_QUOTA_MARKERS",
}
WANT_FUNC = {
    "parse_ai_model_override", "_ai_model_roster",
    "ai_model_display_name", "ai_watermark_version",
    "ai_max_tokens_for_model", "is_political_topic",
    "ds_political_block_reason", "_nimstats_fresh",
    "ai_nim_heavy_jammed", "decision_heavy_ds_should",
    "dl_next_monday_utc_epoch", "dl_quota_exhausted_error",
    "dl_default_ds_should",
}


def build_ns():
    import datetime as _dt
    ns = {"re": re, "os": os, "time": time, "datetime": _dt}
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

    def test_default_first_in_cascade_roster(self):
        # 大肥魚預設擺第一（OSLF 2026-12-31）
        roster = self.ns["AI_MODEL_ROSTER"]
        self.assertEqual(
            roster[0],
            ("dlnew", "deepseek/deepseek-v4.1-flash-1214"))
        models = [m for _, m in roster]
        self.assertEqual(
            models[-3:],
            ["llama-3.3-70b-versatile", "openai/gpt-oss-120b",
             "nvidia/nemotron-3.5-lightning-30b-a3b"])
        self.assertEqual(self.ns["AI_OVERRIDE_ONLY_MODELS"], ())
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
            "DeepSeek V4.1 Flash 1214")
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

    def test_default_first_segment_and_quota_lock_wiring(self):
        self.assertIn('"dlnew": dl_client', SRC)
        self.assertIn("大肥魚預設第一", SRC)
        self.assertIn("dl_default_ds_should(", SRC)
        self.assertIn("dl_quota_locked_until()", SRC)
        self.assertIn("dl_quota_lock_record(ds_err)", SRC)
        # follow-up 同步 DS 第一
        self.assertIn("_fu_candidates.append((dl_client, DL_MODEL_ID))",
                      SRC)

    def test_default_ds_should_and_quota_lock(self):
        should = self.ns["dl_default_ds_should"]
        now = 1_800_000_000.0
        self.assertTrue(should(True, False, None, 0.0, now))
        self.assertFalse(should(False, False, None, 0.0, now))
        self.assertFalse(should(True, True, None, 0.0, now))
        # 政治自動換別人
        self.assertFalse(should(True, False, "keyword", 0.0, now))
        # 額度鎖中不打、到期恢復
        self.assertFalse(should(True, False, None, now + 60, now))
        self.assertTrue(should(True, False, None, now - 60, now))
        # 下週一 00:00 UTC：2026-12-31 週四 -> 2027-01-04 週一
        import datetime as _dt
        thu = _dt.datetime(2026, 12, 31, 14, 0,
                           tzinfo=_dt.timezone.utc).timestamp()
        nxt = self.ns["dl_next_monday_utc_epoch"](thu)
        self.assertEqual(
            _dt.datetime.fromtimestamp(nxt, _dt.timezone.utc),
            _dt.datetime(2027, 1, 4, tzinfo=_dt.timezone.utc))
        # 恰週一 00:00 鎖到下週一
        mon = _dt.datetime(2027, 1, 4,
                           tzinfo=_dt.timezone.utc).timestamp()
        self.assertEqual(
            self.ns["dl_next_monday_utc_epoch"](mon),
            mon + 7 * 86400)
        # 額度錯誤偵測：quota/402 算，一般 429 不誤鎖
        f = self.ns["dl_quota_exhausted_error"]
        self.assertTrue(f(RuntimeError("weekly quota exceeded")))
        self.assertTrue(f(RuntimeError("insufficient balance")))
        e402 = RuntimeError("payment required")
        e402.status_code = 402
        self.assertTrue(f(e402))
        self.assertFalse(f(RuntimeError("429 rate limit")))
        self.assertFalse(f(None))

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
        # 只剩自動路徑（主流程＋follow-up）呼叫，override 不攔截
        self.assertEqual(
            SRC.count("ds_political_block_reason("), 3)
        self.assertIn("手動強打大肥魚不用被政治過濾", SRC)
        self.assertNotIn("不送 DeepSeek", SRC)

    def test_minimal_payload_no_chat_template_kwargs(self):
        # dl.new 端點未實測：只送最小 payload，不走 NV family
        # 的 chat_template_kwargs 關思考（400 會直接 Suck）
        self.assertIn("if m == DL_MODEL_ID:", SRC)


if __name__ == "__main__":
    unittest.main()
