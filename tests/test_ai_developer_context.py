"""Tests for the 67+AI developer-identity prompt context.

- AI_DEVELOPER_ID is 936410788242001970.
- ai_developer_context() always states who the developer is (mention + ID),
  and marks "The current speaker IS the developer." only when the asker is
  the developer.
- Both system-prompt sites use it: the main on_message prompt (asker =
  message.author.id) and the follow-up button prompt (asker = author.id).

The constant + helper are extracted verbatim from main.py; no discord.py
needed.
"""
import ast
import pathlib
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

DEVELOPER_ID = 936410788242001970


def _extract():
    # AI_DEVELOPER_ID = BOT_OWNER_ID (env-configurable, P2-8); extract the
    # whole chain (_env_int + BOT_OWNER_ID) so the default is really tested.
    want_assign = {"AI_DEVELOPER_ID", "BOT_OWNER_ID"}
    want_func = {"ai_developer_context", "_env_int"}
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id in want_assign for t in node.targets
        ):
            nodes.append(node)
        elif isinstance(node, ast.FunctionDef) and node.name in want_func:
            nodes.append(node)
    assert len(nodes) == 4, "AI_DEVELOPER_ID chain / ai_developer_context not found"
    mod = ast.Module(body=nodes, type_ignores=[])
    ast.fix_missing_locations(mod)
    import os
    ns = {"os": os}
    exec(compile(mod, str(MAIN), "exec"), ns)
    return ns


class DeveloperContextTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        ns = _extract()
        cls.dev_id = ns["AI_DEVELOPER_ID"]
        cls.context = staticmethod(ns["ai_developer_context"])

    def test_developer_id_value(self):
        self.assertEqual(self.dev_id, DEVELOPER_ID)

    def test_developer_asker_marked(self):
        text = self.context(DEVELOPER_ID)
        self.assertIn(f"<@{DEVELOPER_ID}>", text)
        self.assertIn(str(DEVELOPER_ID), text)
        self.assertIn("The current speaker IS the developer.", text)

    def test_other_asker_not_marked(self):
        text = self.context(123456789012345678)
        self.assertIn(f"<@{DEVELOPER_ID}>", text)
        self.assertIn(str(DEVELOPER_ID), text)
        self.assertNotIn("IS the developer", text)

    def test_string_id_and_garbage_id(self):
        self.assertIn(
            "The current speaker IS the developer.", self.context(str(DEVELOPER_ID))
        )
        self.assertNotIn("IS the developer", self.context(None))

    def test_both_prompt_sites_use_it(self):
        calls = [
            node
            for node in ast.walk(TREE)
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "ai_developer_context"
        ]
        self.assertEqual(len(calls), 2)
        arg_srcs = {ast.unparse(c.args[0]) for c in calls}
        self.assertEqual(arg_srcs, {"message.author.id", "author.id"})


if __name__ == "__main__":
    unittest.main()
