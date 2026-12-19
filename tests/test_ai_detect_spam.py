"""detect_spam 刷屏判斷 + AI mute 放寬測試（OSLF 2026-12-19）。

AST 抽取 _ai_spam_analyze 等純函式，不 import 整個 main.py。
Run: python3 tests/test_ai_detect_spam.py
"""
import ast
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = (ROOT / "main.py").read_text(encoding="utf-8")
TREE = ast.parse(SRC)


def extract(names, extra_globals=None):
    nodes = []
    for node in TREE.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.name in names:
                nodes.append(node)
        elif isinstance(node, ast.Assign):
            targets = [t.id for t in node.targets if isinstance(t, ast.Name)]
            if targets and targets[0] in names:
                nodes.append(node)
    found = {getattr(n, "name", None) or n.targets[0].id for n in nodes}
    assert found == set(names), (set(names) - found, found)
    g = dict(extra_globals or {})
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), g)
    return g


NOW = 1_700_000_000.0


def row(aid, content, ago, name="user", is_bot=False, mentions=0):
    return {"author_id": aid, "name": name, "content": content,
            "ts": NOW - ago, "is_bot": is_bot, "mentions": mentions}


class SpamAnalyzeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.g = extract(["AI_SPAM_CANDIDATE_MIN_SCORE",
                         "_ai_spam_normalize", "_ai_spam_analyze"])
        cls.analyze = staticmethod(cls.g["_ai_spam_analyze"])

    def test_flooder_scores_high(self):
        rows = [row(111, "buy now!!!", 120 - i * 5, name="spammer")
                for i in range(15)]
        rows += [row(222, "hello", 300), row(333, "hi", 200)]
        out = self.analyze(rows, now_ts=NOW, window_sec=600)
        self.assertEqual(out[0]["user_id"], "111")
        self.assertGreaterEqual(
            out[0]["score"], self.g["AI_SPAM_CANDIDATE_MIN_SCORE"])
        self.assertEqual(out[0]["level"], "high")
        self.assertGreaterEqual(out[0]["duplicate_count"], 15)
        self.assertTrue(out[0]["evidence"])

    def test_normal_chat_no_candidate(self):
        rows = [row(100 + i, f"message {i}", 500 - i * 40)
                for i in range(10)]
        out = self.analyze(rows, now_ts=NOW, window_sec=600)
        for x in out:
            self.assertLess(
                x["score"], self.g["AI_SPAM_CANDIDATE_MIN_SCORE"])

    def test_burst_without_duplicates(self):
        rows = [row(111, f"spam {i}", 60 - i * 4) for i in range(12)]
        out = self.analyze(rows, now_ts=NOW, window_sec=600)
        self.assertEqual(out[0]["user_id"], "111")
        self.assertGreaterEqual(out[0]["burst_60s"], 10)
        self.assertGreaterEqual(
            out[0]["score"], self.g["AI_SPAM_CANDIDATE_MIN_SCORE"])

    def test_excludes_bot_invoker_and_old(self):
        rows = [row(999, "x", 10 - i, is_bot=True) for i in range(15)]
        rows += [row(555, "y", 10 - i) for i in range(15)]  # invoker
        rows += [row(111, "old spam", 5000 - i) for i in range(15)]
        out = self.analyze(rows, now_ts=NOW, window_sec=600,
                           exclude_ids={555})
        self.assertEqual(out, [])

    def test_mention_spam_evidence(self):
        rows = [row(111, "<@1> <@2>", 100 - i * 10, mentions=2)
                for i in range(6)]
        out = self.analyze(rows, now_ts=NOW, window_sec=600)
        self.assertTrue(any("mentions" in e for e in out[0]["evidence"]))


class WiringTest(unittest.TestCase):
    def test_tool_offered_and_allowed(self):
        self.assertIn('"name": "detect_spam"', SRC)
        self.assertIn("allowed_tools.add(AI_SPAM_TOOL_NAME)", SRC)
        # 不算管理工具（唯讀），但只在 use_tools 時進 allowlist
        mgmt = SRC.split("AI_MANAGEMENT_TOOL_NAMES = frozenset({")[1]
        self.assertNotIn("detect_spam", mgmt.split("})")[0])

    def test_candidate_merge_and_round2_exception(self):
        self.assertIn("spam_candidate_ids.update(_spam_ids)", SRC)
        self.assertIn("allowed_target_ids.update(_spam_ids)", SRC)
        self.assertIn('name in ("mute_member", "warn_member")', SRC)
        self.assertIn("round_no == 2", SRC)
        self.assertIn("in spam_candidate_ids", SRC)

    def test_mute_description_loosened_but_invoker_rule_kept(self):
        self.assertIn("Be liberal", SRC)
        self.assertIn("call detect_spam FIRST", SRC)
        self.assertIn("moderate_members permission (or administrator)", SRC)

    def test_executor_gates(self):
        self.assertIn("async def execute_spam_tool", SRC)
        self.assertIn("_ai_read_channel_access(channel, invoker, guild,",
                      SRC)
        self.assertIn("if not _ai_invoker_can_moderate(invoker):", SRC)


if __name__ == "__main__":
    unittest.main()
