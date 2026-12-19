"""P1-6 測試（OSLF 補充版）：mute/warn 可以自動、不走確認卡，
但要認「誰」說要 mute——invoker 本身必須有 moderate_members
（或 administrator）才有效；沒權限者觸發一律拒絕。

AST 抽取 AI_DESTRUCTIVE_TOOL_NAMES / _ai_invoker_can_moderate /
_ai_destructive_summary / _resolve_target_id，不 import 整個 main.py。
Run: python3 tests/test_ai_mute_confirm.py
"""
import ast
import pathlib
import re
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
    found = {
        getattr(n, "name", None) or n.targets[0].id for n in nodes
    }
    assert found == set(names), (set(names) - found, found)
    g = dict(extra_globals)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), g)
    return g


def invoker(moderate=False, admin=False):
    return types.SimpleNamespace(
        guild_permissions=types.SimpleNamespace(
            moderate_members=moderate, administrator=admin))


class MuteWarnPermissionTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.g = extract(
            ["AI_DESTRUCTIVE_TOOL_NAMES", "_ai_invoker_can_moderate",
             "_ai_destructive_summary", "_resolve_target_id"],
            {"re": re},
        )

    def test_mute_warn_not_in_confirm_list(self):
        # OSLF 補充：mute 可以自動，不必走確認卡；warn 比照。
        names = self.g["AI_DESTRUCTIVE_TOOL_NAMES"]
        self.assertNotIn("mute_member", names)
        self.assertNotIn("warn_member", names)
        self.assertNotIn("unmute_member", names)
        # 破壞性動作確認名單不變
        for n in ("ban_member", "kick_member", "set_balance",
                  "set_level", "set_streaks", "add_role", "remove_role"):
            self.assertIn(n, names)

    def test_invoker_permission_matrix(self):
        can = self.g["_ai_invoker_can_moderate"]
        self.assertTrue(can(invoker(moderate=True)))
        self.assertTrue(can(invoker(admin=True)))  # admin 不自動帶 moderate bit
        self.assertTrue(can(invoker(moderate=True, admin=True)))
        self.assertFalse(can(invoker()))  # 沒權限的人說很吵 → 不得 mute
        self.assertFalse(can(types.SimpleNamespace()))  # 無 guild_permissions
        self.assertFalse(can(None))

    def test_execute_gates_use_invoker_check(self):
        # mute/unmute/warn 三處執行端都走 _ai_invoker_can_moderate
        self.assertGreaterEqual(SRC.count("_ai_invoker_can_moderate(invoker)"), 3)
        self.assertNotIn(
            "invoker.guild_permissions.moderate_members:\n"
            "            return None, \"❌ You don't have permission to timeout",
            SRC)

    def test_tool_descriptions_state_invoker_rule(self):
        self.assertIn("only valid when the person asking (the invoker)", SRC)
        self.assertIn("moderate_members permission (or administrator)", SRC)

    def test_summary_duration_and_warn_message(self):
        summary = self.g["_ai_destructive_summary"]
        out = summary("mute_member", {"user_id": "222", "duration": "10m",
                                      "reason": "spam\nfake line"})
        self.assertIn("Target: <@222>", out)
        self.assertIn("duration: 10m", out)
        self.assertIn("reason: spam fake line", out)  # 單行化
        out = summary("warn_member",
                      {"user_id": "<@333>", "warn_message": "x" * 300})
        self.assertIn("Target: <@333>", out)
        warn_line = [l for l in out.splitlines()
                     if l.startswith("warn_message:")][0]
        self.assertLessEqual(len(warn_line), len("warn_message: ") + 200)


if __name__ == "__main__":
    unittest.main()
