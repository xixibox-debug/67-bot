"""Gemini 提前＋雙 Key 輪替（OSLF 2026-12-23）測試。

Helium → Hydrogen 排 cascade 第一（Bot 專用 Key 與 Kortix
分開、額度不互吃）；GEMINI_API_KEY_2 選填第二組 Bot 專用，
429 換另一組重試同一請求，冷卻以 (model, key) 為單位。
"""
import ast
import asyncio
import datetime
import logging
import os
import pathlib
import re
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
MAIN = ROOT / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT = {
    "_AI_MODEL_COOLDOWN", "AI_COOLDOWN_429_DEFAULT_SEC",
    "AI_COOLDOWN_429_MAX_SEC", "AI_COOLDOWN_503_SEC",
    "AI_COOLDOWN_SAFETY_503_SEC", "AI_COOLDOWN_STALL_SEC",
    "_AI_RPD_MARKERS", "_ai_next_pacific_midnight",
    "_ai_retry_after_secs", "ai_cooldown_record",
    "ai_cooldown_clear", "ai_cooldown_ordered",
    "ai_gemini_available", "ai_gemini_key_values",
    "ai_is_429_error", "_ai_gemini_cooldown_key",
    "ai_gemini_key_cooling_until",
    "ai_gemini_model_cooling_until",
    "ai_gemini_cooldown_ordered", "ai_gemini_key_order",
    "ai_gemini_clients", "ai_gemini_record_key_429",
    "AI_MODEL_ROSTER",
}


def build_ns():
    ns = {"re": re, "time": time, "datetime": datetime,
          "asyncio": asyncio, "os": os,
          "logger": logging.getLogger("t"),
          "gemini_client": "client-1",
          "gemini_client_2": "client-2"}
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id in WANT
                for t in node.targets):
            nodes.append(node)
        elif isinstance(node, ast.AnnAssign) and isinstance(
                node.target, ast.Name) and node.target.id in WANT:
            nodes.append(node)
        elif isinstance(node, ast.FunctionDef) and node.name in WANT:
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]),
                 "main.py", "exec"), ns)
    return ns


class FakeErr(Exception):
    def __init__(self, status, msg=""):
        super().__init__(msg)
        self.status_code = status


class DualKeyTest(unittest.TestCase):
    def setUp(self):
        self.ns = build_ns()
        self._saved = {k: os.environ.get(k) for k in
                       ("GEMINI_API_KEY", "GEMINI_API_KEY_2")}
        os.environ["GEMINI_API_KEY"] = "bot-key-1"
        os.environ["GEMINI_API_KEY_2"] = "bot-key-2"

    def tearDown(self):
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def test_roster_gemini_front(self):
        # 2026-12-24 改回 NIM 先、Gemini 後
        ids = [m for _, m in self.ns["AI_MODEL_ROSTER"]]
        # 大肥魚預設第一（OSLF 2026-12-31），其後 NIM
        self.assertEqual(ids[0], "deepseek/deepseek-v4.1-flash-1214")
        self.assertEqual(ids[1], "minimaxai/minimax-m3.1-flash")
        self.assertLess(ids.index("poolside/laguna-xs-2.1"),
                        ids.index("gemini-helium"))
        self.assertLess(ids.index("gemini-helium"),
                        ids.index("gemini-4-hydrogen"))
        # 其餘 Gemini 在 NIM 段之後、Groq 之前
        self.assertLess(ids.index("poolside/laguna-xs-2.1"),
                        ids.index("gemini-3.8-flash"))
        self.assertLess(ids.index("gemini-3.1-flash-lite"),
                        ids.index("llama-3.3-70b-versatile"))

    def test_available_either_key_and_dedupe(self):
        self.assertTrue(self.ns["ai_gemini_available"]())
        self.assertEqual(self.ns["ai_gemini_key_values"](),
                         [(1, "bot-key-1"), (2, "bot-key-2")])
        os.environ.pop("GEMINI_API_KEY")
        self.assertTrue(self.ns["ai_gemini_available"]())
        self.assertEqual(self.ns["ai_gemini_key_values"](),
                         [(2, "bot-key-2")])
        os.environ.pop("GEMINI_API_KEY_2")
        self.assertFalse(self.ns["ai_gemini_available"]())
        os.environ["GEMINI_API_KEY"] = "same"
        os.environ["GEMINI_API_KEY_2"] = "same"
        self.assertEqual(self.ns["ai_gemini_key_values"](),
                         [(1, "same")])

    def test_429_one_key_other_key_first(self):
        self.ns["ai_gemini_record_key_429"](
            "gemini-helium", 1, FakeErr(429, "RESOURCE_EXHAUSTED"))
        # Key1 冷卻、Key2 可用：模型整體不算冷卻，Key2 排前面
        self.assertEqual(
            self.ns["ai_gemini_model_cooling_until"]("gemini-helium"),
            0.0)
        self.assertEqual(
            self.ns["ai_gemini_key_order"]("gemini-helium"), [2, 1])
        self.assertEqual(
            self.ns["ai_gemini_clients"]("gemini-helium"),
            [(2, "client-2"), (1, "client-1")])
        ordered, cooling = self.ns["ai_gemini_cooldown_ordered"](
            ["gemini-helium", "gemini-4-hydrogen"])
        self.assertEqual(ordered,
                         ["gemini-helium", "gemini-4-hydrogen"])
        self.assertEqual(cooling, [])

    def test_both_keys_cooling_demotes_model(self):
        for idx in (1, 2):
            self.ns["ai_gemini_record_key_429"](
                "gemini-helium", idx, FakeErr(429, "rate limit"))
        self.assertGreater(
            self.ns["ai_gemini_model_cooling_until"]("gemini-helium"),
            time.time())
        ordered, cooling = self.ns["ai_gemini_cooldown_ordered"](
            ["gemini-helium", "gemini-4-hydrogen"])
        self.assertEqual(ordered,
                         ["gemini-4-hydrogen", "gemini-helium"])
        self.assertEqual(cooling, ["gemini-helium"])

    def test_is_429(self):
        f = self.ns["ai_is_429_error"]
        self.assertTrue(f(FakeErr(429)))
        self.assertTrue(f(RuntimeError("RESOURCE_EXHAUSTED")))
        self.assertFalse(f(FakeErr(503, "UNAVAILABLE")))
        self.assertFalse(f(RuntimeError("boom")))

    def test_wiring(self):
        # cascade：前段呼叫在 NIM 清單之前、後段在之後
        nim = SRC.index("nvidia_models.extend(")
        back = SRC.index("Gemini 段（NIM 後")
        self.assertLess(nim, back)
        # compat 與 native 兩處都有換 Key 重試
        self.assertIn("換 Key %d", SRC)
        self.assertIn("ai_gemini_record_key_429", SRC)
        self.assertIn("GEMINI_API_KEY_2", SRC)
        env = (ROOT / ".env.example").read_text(encoding="utf-8")
        self.assertIn("GEMINI_API_KEY_2", env)
        self.assertIn("Kortix", env)


if __name__ == "__main__":
    unittest.main()
