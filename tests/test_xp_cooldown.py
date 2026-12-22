"""P0-1 / P0-2 冷卻測試：XP 冷卻＋單則上限、67 自動回覆冷卻。

AST 抽取 main.py 的冷卻函式與常數，用 fake monotonic 驗證，不 import
整個 main.py。Run: python3 tests/test_xp_cooldown.py
"""
import ast
import pathlib
import types
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = (ROOT / "main.py").read_text(encoding="utf-8")
TREE = ast.parse(SRC)


def extract(names, extra_globals):
    nodes = []
    for node in TREE.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if node.name in names:
                nodes.append(node)
        elif isinstance(node, ast.Assign):
            targets = [t.id for t in node.targets if isinstance(t, ast.Name)]
            if targets and targets[0] in names:
                nodes.append(node)
        elif isinstance(node, ast.AnnAssign):
            if isinstance(node.target, ast.Name) and node.target.id in names:
                nodes.append(node)
        elif isinstance(node, ast.Try):
            # 常數以 try/except 包 env 解析：整段抽出
            assigned = {
                t.id
                for stmt in node.body
                if isinstance(stmt, ast.Assign)
                for t in stmt.targets
                if isinstance(t, ast.Name)
            }
            if assigned & set(names):
                nodes.append(node)
    found = set()
    for n in nodes:
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            found.add(n.name)
        elif isinstance(n, ast.Assign):
            found.add(n.targets[0].id)
        elif isinstance(n, ast.AnnAssign):
            found.add(n.target.id)
        elif isinstance(n, ast.Try):
            for stmt in n.body:
                if isinstance(stmt, ast.Assign):
                    found.update(
                        t.id for t in stmt.targets if isinstance(t, ast.Name))
    found &= set(names)
    assert found == set(names), (set(names) - found, found)
    g = dict(extra_globals)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), g)
    return g


class FakeClock:
    def __init__(self):
        self.now = 1000.0

    def monotonic(self):
        return self.now


class XpCooldownTest(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.g = extract(
            ["XP_COOLDOWN_SEC", "XP_67_OCCURRENCE_CAP", "_xp_last_gain",
             "_xp_cooldown_ok"],
            {"os": types.SimpleNamespace(
                getenv=lambda key, default=None: default),
             "time": self.clock},
        )

    def test_relaxed_defaults(self):
        # 樂趣優先（OSLF 2026-12-22）：XP 冷卻 60→20 秒、單則上限 5→15
        self.assertEqual(self.g["XP_COOLDOWN_SEC"], 20.0)
        self.assertEqual(self.g["XP_67_OCCURRENCE_CAP"], 15)

    def test_first_gain_then_cooldown(self):
        ok = self.g["_xp_cooldown_ok"]
        self.assertTrue(ok("g1", "u1"))
        for _ in range(19):  # 20 秒內連發：只有第一則給 XP
            self.clock.now += 1
            self.assertFalse(ok("g1", "u1"))

    def test_cooldown_expires(self):
        ok = self.g["_xp_cooldown_ok"]
        self.assertTrue(ok("g1", "u1"))
        self.clock.now += 19
        self.assertFalse(ok("g1", "u1"))
        self.clock.now += 1  # 剛好 20 秒
        self.assertTrue(ok("g1", "u1"))

    def test_per_guild_per_user_isolation(self):
        ok = self.g["_xp_cooldown_ok"]
        self.assertTrue(ok("g1", "u1"))
        self.assertTrue(ok("g1", "u2"))  # 不同人
        self.assertTrue(ok("g2", "u1"))  # 不同服

    def test_zero_cooldown_restores_old_behavior(self):
        self.g["XP_COOLDOWN_SEC"] = 0
        ok = self.g["_xp_cooldown_ok"]
        for _ in range(10):
            self.assertTrue(ok("g1", "u1"))

    def test_occurrence_cap_bounds_xp(self):
        cap = self.g["XP_67_OCCURRENCE_CAP"]
        occurrences = min(100, cap)
        self.assertEqual(occurrences, 15)
        # XP 增量上限 = 15*20+25 = 325
        self.assertLessEqual(occurrences * 20 + 25, 325)

    def test_expired_entries_pruned(self):
        ok = self.g["_xp_cooldown_ok"]
        last = self.g["_xp_last_gain"]
        for i in range(100_001):
            last[f"g:u{i}"] = self.clock.now - 3600  # 全部過期
        self.assertTrue(ok("g1", "u1"))
        self.assertLess(len(last), 1000)


class Autoreply67CooldownTest(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.g = extract(
            ["AUTOREPLY67_COOLDOWN_SEC", "_autoreply67_last",
             "_autoreply67_cooldown_ok"],
            {"os": types.SimpleNamespace(
                getenv=lambda key, default=None: default),
             "time": self.clock},
        )

    def test_relaxed_default(self):
        # 樂趣優先（OSLF 2026-12-22）：每頻道冷卻 10→5 秒
        self.assertEqual(self.g["AUTOREPLY67_COOLDOWN_SEC"], 5.0)

    def test_once_per_channel_per_window(self):
        ok = self.g["_autoreply67_cooldown_ok"]
        self.assertTrue(ok(1, 100))
        for _ in range(19):  # 5 秒內連發 20 則：最多回 1 則
            self.clock.now += 0.2
            self.assertFalse(ok(1, 100))

    def test_channels_isolated_and_expiry(self):
        ok = self.g["_autoreply67_cooldown_ok"]
        self.assertTrue(ok(1, 100))
        self.assertTrue(ok(1, 200))  # 不同頻道互不影響
        self.assertTrue(ok(2, 100))  # 不同服
        self.clock.now += 5
        self.assertTrue(ok(1, 100))

    def test_zero_cooldown_restores_old_behavior(self):
        self.g["AUTOREPLY67_COOLDOWN_SEC"] = 0
        ok = self.g["_autoreply67_cooldown_ok"]
        for _ in range(5):
            self.assertTrue(ok(1, 100))


if __name__ == "__main__":
    unittest.main()
