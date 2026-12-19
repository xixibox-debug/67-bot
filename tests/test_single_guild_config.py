"""P2-8 bot 端單服設定化測試：env 解析（含空值停用、壞值退預設）
與預設值 = 原寫死 ID（不設 env 行為不變）。

AST 抽取設定區 helper 與常數，用假 os.environ，不 import 整個 main.py。
Run: python3 tests/test_single_guild_config.py
"""
import ast
import pathlib
import types
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = (ROOT / "main.py").read_text(encoding="utf-8")
TREE = ast.parse(SRC)
NAMES = ["_csv_ids", "_env_int", "_dotdotdot_channels",
         "DOTDOTDOT_CHANNELS", "PLANE_FORUM_ID", "KUANLEE_CHANNEL_IDS",
         "GUILD_SYNC_IDS", "BOT_OWNER_ID"]


def extract(env):
    nodes = []
    for node in TREE.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.name in NAMES:
                nodes.append(node)
        elif isinstance(node, ast.Assign):
            targets = [t.id for t in node.targets if isinstance(t, ast.Name)]
            if targets and targets[0] in NAMES:
                nodes.append(node)
    found = {getattr(n, "name", None) or n.targets[0].id for n in nodes}
    assert found == set(NAMES), (set(NAMES) - found, found)
    fake_os = types.SimpleNamespace(getenv=lambda k, d=None: env.get(k, d))
    g = {"os": fake_os}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), g)
    return g


class DefaultsTest(unittest.TestCase):
    def test_unset_env_keeps_current_behavior(self):
        g = extract({})
        self.assertEqual(g["DOTDOTDOT_CHANNELS"], {
            ("1458114486442524904", "1572208919785246790"),
            ("1543150212246151220", "1576054399573172295"),
        })
        self.assertEqual(g["PLANE_FORUM_ID"], 1496743164713766952)
        self.assertEqual(g["KUANLEE_CHANNEL_IDS"], (
            1503362331499958375, 1503393398734717149, 1555830778519359518))
        self.assertEqual(g["GUILD_SYNC_IDS"], (1344211912539504730,))
        self.assertEqual(g["BOT_OWNER_ID"], 936410788242001970)


class EnvOverrideTest(unittest.TestCase):
    def test_empty_disables(self):
        g = extract({"DOTDOTDOT_CHANNELS": "", "KUANLEE_CHANNEL_IDS": "",
                     "GUILD_SYNC_IDS": "", "PLANE_FORUM_ID": "0"})
        self.assertEqual(g["DOTDOTDOT_CHANNELS"], set())
        self.assertEqual(g["KUANLEE_CHANNEL_IDS"], ())
        self.assertEqual(g["GUILD_SYNC_IDS"], ())
        self.assertEqual(g["PLANE_FORUM_ID"], 0)

    def test_custom_values(self):
        g = extract({"DOTDOTDOT_CHANNELS": "111:222, 333:444",
                     "KUANLEE_CHANNEL_IDS": "1,2,3",
                     "GUILD_SYNC_IDS": "9,8",
                     "BOT_OWNER_ID": "42"})
        self.assertEqual(g["DOTDOTDOT_CHANNELS"],
                         {("111", "222"), ("333", "444")})
        self.assertEqual(g["KUANLEE_CHANNEL_IDS"], (1, 2, 3))
        self.assertEqual(g["GUILD_SYNC_IDS"], (9, 8))
        self.assertEqual(g["BOT_OWNER_ID"], 42)

    def test_bad_values_fall_back_or_skip(self):
        g = extract({"PLANE_FORUM_ID": "abc", "BOT_OWNER_ID": "xyz",
                     "GUILD_SYNC_IDS": "9,nope,8",
                     "DOTDOTDOT_CHANNELS": "badpair,111:222,x:y"})
        self.assertEqual(g["PLANE_FORUM_ID"], 1496743164713766952)
        self.assertEqual(g["BOT_OWNER_ID"], 936410788242001970)
        self.assertEqual(g["GUILD_SYNC_IDS"], (9, 8))
        self.assertEqual(g["DOTDOTDOT_CHANNELS"], {("111", "222")})


class WiringTest(unittest.TestCase):
    def test_no_hardcoded_ids_outside_config(self):
        # 設定區之後不應再出現原寫死 ID（Plane TAG/DELIVERY 連結除外：
        # DELIVERY_INFO_LINK 含 guild ID、CDN 圖片 URL 含 thread ID）
        body = SRC.split("BOT_OWNER_ID = _env_int", 1)[1].split("\n", 1)[1]
        for needle in ("1344211912539504730", "936410788242001970",
                       "1496743164713766952", "1503362331499958375",
                       "1503393398734717149"):
            self.assertNotIn(needle, body, needle)
        self.assertIn("AI_DEVELOPER_ID = BOT_OWNER_ID", SRC)
        self.assertIn("for _gid in GUILD_SYNC_IDS:", SRC)
        self.assertIn("if not PLANE_FORUM_ID:", SRC)


if __name__ == "__main__":
    unittest.main()
