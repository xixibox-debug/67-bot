"""Bot presence 輪播（OSLF 2027-01-02）測試。

online + VR 眼鏡圖示 + 15 條狀態每 10 秒依序循環，{server}/{ping}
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
        watching="watching", competing="competing", listening="listening",
        playing="playing")
    ns = {"discord": types.SimpleNamespace(ActivityType=activity_type)}
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name) \
                and node.targets[0].id in ("BOT_PRESENCES",
                                            "_VR_IDENTIFY_PROPERTIES"):
            nodes.append(node)
        elif isinstance(node, ast.FunctionDef) \
                and node.name in ("_presence_text",
                                  "_apply_vr_identify_properties",
                                  "_install_vr_presence_patch"):
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), ns)
    return ns


EXPECTED = [
    ("playing", "67"),
    ("competing", "New year, new victims"),
    ("competing", "/eco rob"),
    ("listening", "Strange sounds from your server"),
    ("watching", "{server} servers"),
    ("competing", "{ping}, fast enough?"),
    ("listening", "afking"),
    ("playing", "/eco daily"),
    ("watching", "Still no 67+AI (3) 🥀"),
    ("watching", "NO MORE /settings"),
    ("watching", "67.bot.cd"),
    ("listening", "/nggyu"),
    ("watching", "@everyone"),
    ("watching", "Your server burning down?"),
    ("competing", "67-days streaks"),
]


class BotPresenceTest(unittest.TestCase):
    def setUp(self):
        self.ns = build_ns()

    def test_list_verbatim_15(self):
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

    def test_rotate_online_and_interval(self):
        # rotate_status：10 秒 loop、每次帶 online（VR 圖示只在
        # Online 顯示）、從第一條開始
        self.assertIn("@tasks.loop(seconds=10)", SRC)
        self.assertIn("status=discord.Status.online", SRC)
        self.assertNotIn("status=discord.Status.idle", SRC)
        self.assertNotIn("status=discord.Status.dnd", SRC)
        self.assertIn("_install_vr_presence_patch()", SRC)
        self.assertIn("self.status_index = -1", SRC)
        self.assertNotIn("WATCHING_STATUSES", SRC)

    def test_vr_identify_properties(self):
        f = self.ns["_apply_vr_identify_properties"]
        # op=2 IDENTIFY：三欄覆寫，其他欄位不動
        payload = {"op": 2, "d": {"token": "x", "properties": {
            "os": "linux", "browser": "discord.py",
            "device": "discord.py"}}}
        out = f(payload)
        self.assertEqual(out["d"]["properties"], {
            "os": "android", "browser": "Discord VR",
            "device": "Discord VR"})
        self.assertEqual(out["d"]["token"], "x")
        # op=6 resume 與其他 op：原樣不改
        for op in (6, 1, 3):
            p2 = {"op": op, "d": {"properties": {"browser": "discord.py"}}}
            self.assertEqual(f(p2)["d"]["properties"]["browser"],
                             "discord.py")
        # 缺 properties / 怪 payload：不噴錯原樣回
        self.assertEqual(f({"op": 2, "d": {}}), {"op": 2, "d": {}})
        self.assertIsNone(f(None))

    def test_vr_patch_wraps_send_as_json(self):
        # stub DiscordWebSocket.send_as_json：op2 改、op6 不改
        import asyncio
        import sys
        sent = []

        class FakeWS:
            async def send_as_json(self, data):
                sent.append(data)

        gateway = types.ModuleType("discord.gateway")
        gateway.DiscordWebSocket = FakeWS
        discord_mod = types.ModuleType("discord")
        discord_mod.gateway = gateway
        old = {k: sys.modules.get(k) for k in ("discord", "discord.gateway")}
        sys.modules["discord"] = discord_mod
        sys.modules["discord.gateway"] = gateway
        try:
            self.assertTrue(self.ns["_install_vr_presence_patch"]())
            ws = FakeWS()
            asyncio.run(ws.send_as_json({"op": 2, "d": {"properties": {
                "os": "linux", "browser": "discord.py",
                "device": "discord.py"}}}))
            asyncio.run(ws.send_as_json({"op": 6, "d": {"properties": {
                "browser": "discord.py"}}}))
        finally:
            for k, v in old.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v
        self.assertEqual(sent[0]["d"]["properties"]["browser"], "Discord VR")
        self.assertEqual(sent[0]["d"]["properties"]["os"], "android")
        self.assertEqual(sent[1]["d"]["properties"]["browser"], "discord.py")


if __name__ == "__main__":
    unittest.main()
