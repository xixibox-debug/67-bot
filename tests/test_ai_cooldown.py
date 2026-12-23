"""本地失敗冷卻＋429 學習（OSLF 2026-12-19 追加）測試。"""
import ast
import asyncio
import datetime
import logging
import pathlib
import re
import time
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT = {
    "_AI_MODEL_COOLDOWN", "AI_COOLDOWN_429_DEFAULT_SEC",
    "AI_COOLDOWN_429_MAX_SEC", "AI_COOLDOWN_503_SEC",
    "AI_COOLDOWN_SAFETY_503_SEC",
    "AI_COOLDOWN_STALL_SEC", "_AI_RPD_MARKERS",
    "_ai_next_pacific_midnight", "_ai_retry_after_secs",
    "ai_cooldown_record", "ai_cooldown_clear", "ai_cooldown_ordered",
}


def build_ns():
    ns = {"re": re, "time": time, "datetime": datetime,
          "asyncio": asyncio, "logger": logging.getLogger("t")}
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
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), ns)
    return ns


class FakeErr(Exception):
    def __init__(self, status, msg="", headers=None):
        super().__init__(msg)
        self.status_code = status
        self.response = type("R", (), {"status_code": status,
                                       "headers": headers or {}})()


class CooldownTest(unittest.TestCase):
    def setUp(self):
        self.ns = build_ns()
        self.now = 1_800_000_000.0

    def test_429_retry_after_short(self):
        until, reason = self.ns["ai_cooldown_record"](
            "gemini-4-hydrogen",
            FakeErr(429, "RESOURCE_EXHAUSTED", {"retry-after": "37"}),
            now_epoch=self.now)
        self.assertEqual(reason, "429")
        self.assertAlmostEqual(until - self.now, 37.0)

    def test_429_default_and_body_retry_delay(self):
        until, _ = self.ns["ai_cooldown_record"](
            "gemini-helium", FakeErr(429, "rate limit"), now_epoch=self.now)
        self.assertAlmostEqual(until - self.now, 120.0)
        until, _ = self.ns["ai_cooldown_record"](
            "gemini-3.8-flash",
            FakeErr(429, "quota; retryDelay: 52s"), now_epoch=self.now)
        self.assertAlmostEqual(until - self.now, 52.0)

    def test_429_rpd_until_pacific_midnight(self):
        until, reason = self.ns["ai_cooldown_record"](
            "gemini-2.5-flash",
            FakeErr(429, "Quota exceeded ... GenerateRequestsPerDayPerProject"),
            now_epoch=self.now)
        self.assertEqual(reason, "429-rpd")
        self.assertEqual(until, self.ns["_ai_next_pacific_midnight"](self.now))
        self.assertGreater(until, self.now)
        self.assertLessEqual(until - self.now, 25 * 3600)

    def test_503_stall_empty_and_400(self):
        until, reason = self.ns["ai_cooldown_record"](
            "gemini-3.6-flash", FakeErr(503, "UNAVAILABLE"),
            now_epoch=self.now)
        self.assertEqual((reason, until - self.now), ("503", 600.0))
        until, reason = self.ns["ai_cooldown_record"](
            "gemini-3.5-flash-lite", TimeoutError("stall"),
            now_epoch=self.now)
        self.assertEqual(until - self.now, 300.0)
        until, reason = self.ns["ai_cooldown_record"](
            "gemini-3.1-flash-lite", kind="empty", now_epoch=self.now)
        self.assertEqual((reason, until - self.now), ("empty", 300.0))
        # 400 請求本身問題不冷卻
        self.assertIsNone(self.ns["ai_cooldown_record"](
            "gemini-4-hydrogen", FakeErr(400, "invalid argument"),
            now_epoch=self.now))

    def test_safety_screening_503_short_cooldown(self):
        # NIM content safety screening 暫時不可用（2026-12-21）：
        # 審查服務問題不是模型壞，短冷卻 120s 不比照一般 503
        until, reason = self.ns["ai_cooldown_record"](
            "nvidia/nemotron-3.5-super-vl-120b-a12b",
            FakeErr(503, "content safety screening is "
                         "temporarily unavailable"),
            now_epoch=self.now)
        self.assertEqual((reason, until - self.now),
                         ("503-safety", 120.0))

    def test_ordered_demotes_cooling_not_skip(self):
        rec = self.ns["ai_cooldown_record"]
        rec("gemini-4-hydrogen", FakeErr(503), now_epoch=self.now)
        rec("gemini-helium", FakeErr(429, "", {"retry-after": "30"}),
            now_epoch=self.now)
        models = ["gemini-4-hydrogen", "gemini-helium", "gemini-3.8-flash"]
        ordered, cooling = self.ns["ai_cooldown_ordered"](
            models, now_epoch=self.now)
        # 健康的先，冷卻依到期先後降尾，一台不少
        self.assertEqual(ordered, ["gemini-3.8-flash", "gemini-helium",
                                   "gemini-4-hydrogen"])
        self.assertEqual(set(cooling), {"gemini-4-hydrogen", "gemini-helium"})
        # 全段冷卻照試（依到期排）
        rec("gemini-3.8-flash", FakeErr(503), now_epoch=self.now)
        ordered, _ = self.ns["ai_cooldown_ordered"](
            models, now_epoch=self.now)
        self.assertEqual(len(ordered), 3)
        self.assertEqual(ordered[0], "gemini-helium")

    def test_success_clears_and_expiry(self):
        rec = self.ns["ai_cooldown_record"]
        rec("gemini-helium", FakeErr(503), now_epoch=self.now)
        self.ns["ai_cooldown_clear"]("gemini-helium")
        ordered, cooling = self.ns["ai_cooldown_ordered"](
            ["gemini-helium", "gemini-3.8-flash"], now_epoch=self.now)
        self.assertEqual(cooling, [])
        self.assertEqual(ordered[0], "gemini-helium")
        # 到期自動失效
        rec("gemini-helium", FakeErr(503), now_epoch=self.now)
        _, cooling = self.ns["ai_cooldown_ordered"](
            ["gemini-helium"], now_epoch=self.now + 601)
        self.assertEqual(cooling, [])

    def test_wiring_sites(self):
        # NIM/agent/follow-up 用 ai_cooldown_ordered、Gemini 段
        # 用雙 Key 版 ai_gemini_cooldown_ordered；override 不查冷卻
        self.assertGreaterEqual(SRC.count("ai_cooldown_ordered("), 4)
        self.assertGreaterEqual(
            SRC.count("ai_gemini_cooldown_ordered("), 1)
        self.assertIn("[cooldown] Gemini 冷卻中降尾", SRC)
        self.assertIn("[cooldown] NIM 冷卻中降尾", SRC)
        ov = SRC.split("m.{model} 指定模型")[1].split("Gemini 段抽成 closure")[0]
        self.assertNotIn("ai_cooldown", ov)


if __name__ == "__main__":
    unittest.main()
