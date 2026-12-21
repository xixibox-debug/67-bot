"""Dashfix C（Customize Profile）迴歸測試。

涵蓋 B-8/B-9/B-10/B-18 的 bot 端：
- get_guild_bot_profile 7-tuple 的每個 consumer 解包順序
  (nick, bio, font_id, effect_id, colors, enabled, ai_persona)
- is_guild_bot_profile_active 讀 enabled 不是 ai_persona
- ProfileEditModal 以 2 變數接 7-tuple 的 ValueError
- Toggle 讀 ai_persona 導致只能開不能關
- apply_guild_display_name_style / apply_guild_bot_profile_to_discord
  解包行縮排成死碼的 NameError
- 付費到期（expires_at）與精確 feature='67profile'
- 關閉 enabled 還原 Discord 外觀；avatar/banner stored 套用
- Turso schema bootstrap 補 level_* 欄（B-18）

以 AST 抽出 main.py 原始碼節點執行；Modal/View 建構用真 discord.py 2.7.1
（未安裝時跳過該部分，其餘照跑）。
Run: python3 tests/test_dashfix_c.py
"""
import ast
import asyncio
import base64
import datetime
import importlib.util
import json
import logging
import pathlib
import re
import sqlite3
import tempfile
import time
import types
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)
HAS_DISCORD = importlib.util.find_spec("discord") is not None
if HAS_DISCORD:
    import discord
    from discord import ui

_EXTRACT = [
    "_PROFILE_MAX_BYTES", "_PROFILE_IMAGE_RULES",
    "is_paid_guild",
    "DISPLAY_NAME_FONTS", "DISPLAY_NAME_EFFECTS",
    "_normalize_style_colors", "get_guild_bot_profile",
    "is_guild_bot_profile_active", "set_guild_bot_profile_enabled",
    "get_guild_ai_persona", "get_guild_level_card_settings",
    "get_guild_board_settings", "_valid_hex_color",
    "_validate_profile_image", "_image_ext", "_patch_guild_profile",
    "_PROFILE_CDN_HOSTS", "_profile_image_base_url",
    "get_guild_bot_profile_images", "set_guild_bot_profile_image",
    "_guild_member_image_url", "_profile_image_bytes",
    "apply_guild_bot_profile_images", "revert_guild_bot_profile_from_discord",
    "apply_guild_display_name_style", "apply_guild_bot_profile_to_discord",
    "ProfileEditModal", "ProfileSettingsView",
    # ProfileEditModal / ProfileSettingsView 繼承這個 mixin，必須一併抽取
    "_SettingsGuardMixin",
]


def build_ns(db_path):
    ns = {
        "sqlite3": sqlite3, "json": json, "time": time, "re": re,
        "base64": base64, "logging": logging, "datetime": datetime,
        "logger": logging.getLogger("dashfix_c_test"),
        "DB_PATH": db_path,
        "aiohttp": types.SimpleNamespace(),  # data: URL 路徑用不到
        "push_guild_bot_profile_to_turso": lambda gid: None,
        "save_guild_bot_profile": lambda *a, **k: None,
        "SettingsView": object,
    }
    if HAS_DISCORD:
        ns["discord"] = discord
        ns["ui"] = ui
    else:
        # 無 discord.py 時給最小 stub，讓函式定義能執行（Modal/View 不測）
        class _StubBase:
            def __init_subclass__(cls, **kw):
                pass
            def __init__(self, *a, **kw):
                pass
        stub_ui = types.SimpleNamespace(
            Modal=_StubBase, View=_StubBase, Label=lambda **k: None,
            TextInput=lambda **k: None, FileUpload=lambda **k: None,
            button=lambda **k: (lambda f: f), Button=object,
        )
        ns["ui"] = stub_ui
        class _Embed:
            def __init__(self, **kw):
                self.__dict__.update(kw)
                self.description = kw.get("description", "")
            def set_footer(self, **kw):
                pass
        ns["discord"] = types.SimpleNamespace(
            Guild=object, Interaction=object,
            Forbidden=Exception, HTTPException=Exception,
            TextStyle=types.SimpleNamespace(short=1, paragraph=2),
            ButtonStyle=types.SimpleNamespace(secondary=2, primary=1),
            Embed=_Embed,
        )
    nodes = []
    wanted = set(_EXTRACT)
    for node in TREE.body:
        name = getattr(node, "name", None)
        if name in wanted:
            nodes.append(node)
        elif isinstance(node, ast.Assign):
            for t in node.targets:
                if getattr(t, "id", None) in wanted:
                    nodes.append(node)
    found = {getattr(n, "name", None) for n in nodes}
    found |= {t.id for n in nodes if isinstance(n, ast.Assign)
              for t in n.targets if hasattr(t, "id")}
    missing = wanted - found
    assert not missing, f"extract missing: {missing}"
    code = compile(ast.Module(body=nodes, type_ignores=[]), str(MAIN), "exec")
    exec(code, ns)
    return ns


PNG_1PX = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII="
)


class FakeAsset:
    def __init__(self, url):
        self.url = url


class FakeMe:
    def __init__(self, guild_avatar=None, avatar=None):
        self.id = 999
        self.display_name = "67"
        self.guild_avatar = FakeAsset(guild_avatar) if guild_avatar else None
        self.guild_banner = None
        self.avatar = FakeAsset(avatar) if avatar else None
        self.banner = None
        self.nick_edits = []

    async def edit(self, nick=None):
        self.nick_edits.append(nick)


class FakeGuild:
    def __init__(self, gid=123, me=None):
        self.id = gid
        self.name = "TestGuild"
        self.me = me or FakeMe()


class ProfileBotTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = str(pathlib.Path(self.tmp.name) / "t.db")
        conn = sqlite3.connect(self.db)
        conn.executescript(
            """
            CREATE TABLE paid_features (guild_id TEXT, feature TEXT,
                expires_at INTEGER DEFAULT 0, PRIMARY KEY (guild_id, feature));
            CREATE TABLE guild_bot_profile (
                guild_id TEXT PRIMARY KEY, nick TEXT, bio TEXT,
                font_id INTEGER DEFAULT 11, effect_id INTEGER DEFAULT 1,
                colors_json TEXT DEFAULT '[]', enabled INTEGER DEFAULT 0,
                updated_at TEXT, updated_by TEXT, ai_persona TEXT DEFAULT '',
                level_bg_url TEXT DEFAULT '', level_watermark INTEGER DEFAULT 1,
                level_accent TEXT DEFAULT '', level_board_bg_url TEXT DEFAULT '',
                avatar_url TEXT DEFAULT '', banner_url TEXT DEFAULT '');
            """
        )
        conn.commit()
        conn.close()
        self.ns = build_ns(self.db)
        self.patches = []

        async def fake_patch(guild, **fields):
            self.patches.append(fields)
            out = {}
            if fields.get("avatar"):
                out["avatar"] = "newavatarhash"
            if fields.get("banner"):
                out["banner"] = "newbannerhash"
            return out

        self.ns["_patch_guild_profile"] = fake_patch

    def tearDown(self):
        self.tmp.cleanup()

    def sql(self, q, args=()):
        conn = sqlite3.connect(self.db)
        cur = conn.execute(q, args)
        rows = cur.fetchall()
        conn.commit()
        conn.close()
        return rows

    def set_profile(self, enabled=0, persona="", nick="Nick", bio="Bio",
                    avatar_url="", banner_url=""):
        self.sql(
            "INSERT INTO guild_bot_profile (guild_id, nick, bio, font_id, "
            "effect_id, colors_json, enabled, ai_persona, avatar_url, banner_url) "
            "VALUES ('123', ?, ?, 1, 2, '[16711680, 255]', ?, ?, ?, ?) "
            "ON CONFLICT(guild_id) DO UPDATE SET nick=excluded.nick, "
            "bio=excluded.bio, enabled=excluded.enabled, "
            "ai_persona=excluded.ai_persona, avatar_url=excluded.avatar_url, "
            "banner_url=excluded.banner_url",
            (nick, bio, enabled, persona, avatar_url, banner_url),
        )

    def pay(self, feature="67profile", expires_at=0):
        self.sql(
            "INSERT INTO paid_features VALUES ('123', ?, ?) "
            "ON CONFLICT(guild_id, feature) DO UPDATE SET expires_at=excluded.expires_at",
            (feature, expires_at),
        )

    # ---- tuple / enabled ----
    def test_active_reads_enabled_not_persona(self):
        self.pay()
        self.set_profile(enabled=1, persona="")
        self.assertTrue(self.ns["is_guild_bot_profile_active"](123))
        self.set_profile(enabled=0, persona="some persona")
        self.assertFalse(self.ns["is_guild_bot_profile_active"](123))

    def test_level_card_and_persona_inside_profile_paywall(self):
        # 2026-12-21：Level Card / AI Persona 跟 Customize Profile
        # 同付費牆（67profile）同開關（enabled），同開同關。
        self.set_profile(enabled=1, persona="paid persona")
        self.sql("UPDATE guild_bot_profile SET level_bg_url='https://x/bg.png',"
                 " level_board_bg_url='https://x/board.png', level_watermark=0,"
                 " level_accent='#AABBCC' WHERE guild_id='123'")
        # 未付費（即使 enabled=1）：全部不生效
        self.assertEqual(self.ns["get_guild_ai_persona"](123), "")
        self.assertEqual(self.ns["get_guild_level_card_settings"](123), ("", 1, ""))
        self.assertEqual(self.ns["get_guild_board_settings"](123), ("", 1, ""))
        # 付費 + 開啟：生效
        self.pay()
        self.assertEqual(self.ns["get_guild_ai_persona"](123), "paid persona")
        self.assertEqual(self.ns["get_guild_level_card_settings"](123),
                         ("https://x/bg.png", 0, "#aabbcc"))
        self.assertEqual(self.ns["get_guild_board_settings"](123),
                         ("https://x/board.png", 0, "#aabbcc"))
        # 付費 + 關閉開關：跟著關
        self.set_profile(enabled=0, persona="paid persona")
        self.assertEqual(self.ns["get_guild_ai_persona"](123), "")
        self.assertEqual(self.ns["get_guild_level_card_settings"](123), ("", 1, ""))

    def test_paid_exact_feature_and_expiry(self):
        self.set_profile(enabled=1)
        self.pay(feature="profile")  # 別名不算
        self.assertFalse(self.ns["is_guild_bot_profile_active"](123))
        self.pay(expires_at=int(time.time()) - 10)  # 已到期
        self.assertFalse(self.ns["is_guild_bot_profile_active"](123))
        self.pay(expires_at=int(time.time()) + 3600)
        self.assertTrue(self.ns["is_guild_bot_profile_active"](123))
        self.pay(expires_at=0)  # 永久
        self.assertTrue(self.ns["is_guild_bot_profile_active"](123))

    # ---- apply style / profile (dead-code unpack) ----
    def test_apply_style_no_nameerror(self):
        self.pay()
        self.set_profile(enabled=1)
        asyncio.run(self.ns["apply_guild_display_name_style"](FakeGuild()))
        self.assertEqual(len(self.patches), 1)
        self.assertEqual(self.patches[0]["display_name_font_id"], 1)
        self.assertEqual(self.patches[0]["display_name_effect_id"], 2)
        self.assertEqual(self.patches[0]["display_name_colors"], [16711680, 255])

    def test_apply_profile_nick_bio_style_and_avatar(self):
        self.pay()
        data_url = "data:image/png;base64," + base64.b64encode(PNG_1PX).decode()
        self.set_profile(enabled=1, avatar_url=data_url)
        guild = FakeGuild()
        asyncio.run(self.ns["apply_guild_bot_profile_to_discord"](guild))
        self.assertEqual(guild.me.nick_edits, ["Nick"])
        merged = {}
        for p in self.patches:
            merged.update(p)
        self.assertEqual(merged["nick"], "Nick")
        self.assertEqual(merged["bio"], "Bio")
        self.assertEqual(merged["display_name_font_id"], 1)
        self.assertEqual(merged["avatar"][0], PNG_1PX)
        # 套用後 stored 換成 Discord CDN URL
        rows = self.sql("SELECT avatar_url FROM guild_bot_profile WHERE guild_id='123'")
        self.assertIn("newavatarhash", rows[0][0])

    def test_apply_images_skips_current_and_global(self):
        self.pay()
        cur = "https://cdn.discordapp.com/guilds/123/users/999/avatars/abc.png?size=256"
        self.set_profile(enabled=1, avatar_url=cur)
        guild = FakeGuild(me=FakeMe(guild_avatar=cur))
        asyncio.run(self.ns["apply_guild_bot_profile_images"](guild))
        self.assertEqual(self.patches, [])

    def test_revert_clears_appearance(self):
        guild = FakeGuild()
        asyncio.run(self.ns["revert_guild_bot_profile_from_discord"](guild))
        self.assertEqual(guild.me.nick_edits, [None])
        p = self.patches[0]
        self.assertIsNone(p["nick"])
        self.assertIsNone(p["bio"])
        self.assertIsNone(p["avatar"])
        self.assertIsNone(p["banner"])
        self.assertEqual(p["display_name_font_id"], 11)
        self.assertEqual(p["display_name_effect_id"], 1)

    # ---- Modal / View runtime construction (real discord.py) ----
    @unittest.skipUnless(HAS_DISCORD, "discord.py not installed")
    def test_modal_construction_defaults(self):
        self.pay()
        self.set_profile(enabled=1, nick="Hello", bio="World")
        modal = self.ns["ProfileEditModal"](123)  # 舊碼在此 ValueError
        self.assertEqual(modal.name_field.component.default, "Hello")
        self.assertEqual(modal.bio_field.component.default, "World")

    @unittest.skipUnless(HAS_DISCORD, "discord.py not installed")
    def test_view_embed_and_toggle_off_reverts(self):
        self.pay()
        self.set_profile(enabled=1, persona="persona text")
        view = self.ns["ProfileSettingsView"](123)
        embed = view.build_embed(FakeGuild())
        self.assertIn("Nick", embed.description)

        calls = []

        async def fake_apply(guild):
            calls.append("apply")

        async def fake_revert(guild):
            calls.append("revert")

        self.ns["apply_guild_bot_profile_to_discord"] = fake_apply
        self.ns["revert_guild_bot_profile_from_discord"] = fake_revert

        class FakeResponse:
            async def edit_message(self, **kw):
                pass

            async def send_message(self, **kw):
                raise AssertionError("should not be locked")

        interaction = types.SimpleNamespace(
            guild_id=123, guild=FakeGuild(),
            user=types.SimpleNamespace(id=42), response=FakeResponse(),
        )
        # 開著 + persona 非空：舊碼讀 persona 會誤判，toggle 永遠關不掉
        asyncio.run(view.toggle_enabled.callback(interaction))
        rows = self.sql("SELECT enabled FROM guild_bot_profile WHERE guild_id='123'")
        self.assertEqual(rows[0][0], 0)
        self.assertEqual(calls, ["revert"])
        # 再按一次 → 開啟並套用
        asyncio.run(view.toggle_enabled.callback(interaction))
        rows = self.sql("SELECT enabled FROM guild_bot_profile WHERE guild_id='123'")
        self.assertEqual(rows[0][0], 1)
        self.assertEqual(calls, ["revert", "apply"])

    # ---- B-18 schema bootstrap ----
    def test_turso_schema_has_level_and_image_columns(self):
        for col in ("level_bg_url", "level_watermark", "level_accent",
                    "level_board_bg_url", "avatar_url", "banner_url"):
            self.assertIn(
                f"ALTER TABLE guild_bot_profile ADD COLUMN {col}", SRC,
                f"bot Turso schema 缺 {col} ALTER（B-18）",
            )


if __name__ == "__main__":
    unittest.main(verbosity=2)
