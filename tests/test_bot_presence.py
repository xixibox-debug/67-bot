"""Bot presence 輪播（OSLF 2027-01-02）測試。

idle 黃點 + 13 條狀態每 10 秒依序循環，{server}/{ping}
動態代入。清單逐字照 OSLF 給的順序與文字。
"""
import ast
import pathlib
import types
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)


def build_ns():
    # stub discord.ActivityType：屬性回傳名稱字串即可比對
    activity_type = types.SimpleNamespace(
        watching="watching", competing="competing", listening="listening")
    ns = {"discord": types.SimpleNamespace(ActivityType=activity_type)}
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name) \
                and node.targets[0].id == "BOT_PRESENCES":
            nodes.append(node)
        elif isinstance(node, ast.FunctionDef) \
                and node.name == "_presence_text":
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), ns)
    return ns


EXPECTED = [
    ("watching", "67"),
    ("competing", "New year, new victims"),
    ("competing", "/eco rob"),
    ("listening", "Strange sounds from your server"),
    ("watching", "{server} servers"),
    ("competing", "{ping}, fast enough?"),
    ("listening", "afking"),
    ("watching", "Still no 67+AI (3) 🥀"),
    ("watching", "NO MORE /settings"),
    ("watching", "67.bot.cd"),
    ("listening", "/nggyu"),
    ("watching", "Your server burning down?"),
    ("competing", "67-days streaks"),
]


class BotPresenceTest(unittest.TestCase):
    def setUp(self):
        self.ns = build_ns()

    def test_list_verbatim_13(self):
        self.assertEqual(self.ns["BOT_PRESENCES"], EXPECTED)

    def test_server_and_ping_substitution(self):
        f = self.ns["_presence_text"]
        self.assertEqual(f("{server} servers", 26, 0.067), "26 servers")
        self.assertEqual(
            f("{ping}, fast enough?", 26, 0.067), "67ms, fast enough?")
        self.assertEqual(f("67", 26, 0.067), "67")

    def test_ping_unknown_latency(self):
        f = self.ns["_presence_text"]
        for bad in (float("inf"), float("nan"), None, -1):
            self.assertEqual(
                f("{ping}, fast enough?", 1, bad), "?ms, fast enough?")

    def test_rotate_idle_and_interval(self):
        # rotate_status：10 秒 loop、每次帶 idle、從第一條開始
        self.assertIn("@tasks.loop(seconds=10)", SRC)
        self.assertIn("status=discord.Status.idle", SRC)
        self.assertIn("self.status_index = -1", SRC)
        self.assertNotIn("WATCHING_STATUSES", SRC)


if __name__ == "__main__":
    unittest.main()
