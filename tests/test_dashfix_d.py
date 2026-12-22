"""Dashfix D 回歸測試（B-5/B-11/B-15/B-16/B-17/B-18/B-19）。

面板部分用真 discord.py 建構 main.py 的 exact class（AutoMuteModal、
TimeMessageConfigView、Streaks modals/views）；沒裝 discord.py 時 skip
該部分，其餘同步/schema 測試照跑。
Run: python3 tests/test_dashfix_d.py
"""
import ast
import asyncio
import datetime
import importlib.util
import logging
import pathlib
import sqlite3
import tempfile
import threading
import time
import types
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = (ROOT / "main.py").read_text(encoding="utf-8")
TREE = ast.parse(SRC)
HAS_DISCORD = importlib.util.find_spec("discord") is not None
if HAS_DISCORD:
    import discord
    from discord import ui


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
    found = {getattr(n, "name", None) or n.targets[0].id for n in nodes}
    assert found == set(names), (set(names) - found, found)
    g = dict(extra_globals)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), g)
    return g


class FakeResponse:
    def __init__(self):
        self.edits = []
        self.sent = []

    async def edit_message(self, **kw):
        self.edits.append(kw)

    async def send_message(self, *a, **kw):
        self.sent.append((a, kw))

    async def defer(self):
        pass


class FakeInteraction:
    def __init__(self, guild_id=111, guild=None):
        self.guild_id = guild_id
        self.guild = guild or types.SimpleNamespace(id=guild_id, name="G")
        self.user = types.SimpleNamespace(
            guild_permissions=types.SimpleNamespace(manage_guild=True))
        self.response = FakeResponse()
        self.followup = FakeResponse()
        # followup.send 用 send_message 形狀即可
        self.followup.send = self.followup.send_message


def tmp_db():
    f = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
    f.close()
    return f.name


@unittest.skipUnless(HAS_DISCORD, "discord.py not installed")
class PanelRuntimeTest(unittest.TestCase):
    def setUp(self):
        self.db = tmp_db()
        conn = sqlite3.connect(self.db)
        conn.execute(
            "CREATE TABLE mutes (guild_id TEXT, banned_word TEXT, duration_str TEXT,"
            " delete_message INTEGER DEFAULT 1, PRIMARY KEY (guild_id, banned_word))"
        )
        conn.execute(
            "CREATE TABLE announcements (id INTEGER PRIMARY KEY AUTOINCREMENT,"
            " time TEXT, message TEXT, channel_id TEXT, tz INTEGER DEFAULT 0)"
        )
        conn.execute(
            "CREATE TABLE streaks_settings (guild_id TEXT PRIMARY KEY,"
            " messages_needed INTEGER DEFAULT 20, notify_channel_id TEXT,"
            " nick_threshold INTEGER DEFAULT 3, nick_emoji TEXT DEFAULT '🔥')"
        )
        conn.execute(
            "CREATE TABLE streaks_roles (guild_id TEXT, streak_count INTEGER,"
            " role_id TEXT, PRIMARY KEY (guild_id, streak_count))"
        )
        conn.execute(
            "CREATE TABLE feature_toggles (guild_id TEXT, feature TEXT,"
            " enabled INTEGER DEFAULT 1, PRIMARY KEY (guild_id, feature))"
        )
        conn.commit()
        conn.close()
        self.sync_calls = []
        self.delete_enabled = True
        channel = types.SimpleNamespace(
            id=222, name="general", guild=types.SimpleNamespace(id=111)
        )
        self.channel = channel

        async def fake_sync_automod(guild):
            return None

        g = {
            "discord": discord,
            "ui": ui,
            "sqlite3": sqlite3,
            "datetime": datetime,
            "DB_PATH": self.db,
            "bot": types.SimpleNamespace(
                get_channel=lambda cid: channel if int(cid) == 222 else None
            ),
            "is_feature_enabled": lambda gid, feat: True,
            "is_automute_delete_enabled": lambda gid: self.delete_enabled,
            "parse_mute_duration": lambda v: (600, None),
            "AM": lambda interaction, key, **kw: key,
            "schedule_settings_sync": lambda gid=None: self.sync_calls.append(gid),
            "sync_automod_rules": fake_sync_automod,
            "SettingsView": object,
            "AUTOMOD_RULE_PREFIX": "67bot-automute-",
            "logger": logging.getLogger("t"),
        }
        self.g = extract(
            [
                "_channel_in_guild",
                "_settings_can_manage",
                "_settings_guard_reply",
                "_SettingsGuardMixin",
                "TIME_MESSAGE_TIMEZONES",
                "_utc_hhmm_to_local",
                "_local_hhmm_to_utc",
                "AutoMuteModal",
                "BannedWordDeleteSelect",
                "AutoMuteConfigView",
                "AnnouncementModal",
                "TimeMessageActionView",
                "TimeMessagePickSelect",
                "TimeMessageConfigView",
                "StreaksNumberModal",
                "StreaksNicknameModal",
                "StreaksChannelSelectView",
                "StreaksRoleModal",
                "StreaksRoleSettingsView",
                "StreaksMainView",
            ],
            g,
        )

    def rows(self, sql, args=()):
        conn = sqlite3.connect(self.db)
        out = conn.execute(sql, args).fetchall()
        conn.close()
        return out

    def test_automute_add_word_four_columns_and_preserves_delete(self):
        view = self.g["AutoMuteConfigView"](111)
        modal = self.g["AutoMuteModal"](view)
        modal.word._value = "bad"
        modal.time._value = "10m"
        asyncio.run(modal.on_submit(FakeInteraction()))
        self.assertEqual(
            self.rows("SELECT guild_id, banned_word, duration_str, delete_message FROM mutes"),
            [("111", "bad", "10m", 1)],
        )
        # 既有 per-rule delete=0，改 duration 不被全服預設蓋掉
        conn = sqlite3.connect(self.db)
        conn.execute("UPDATE mutes SET delete_message = 0")
        conn.commit()
        conn.close()
        modal2 = self.g["AutoMuteModal"](view)
        modal2.word._value = "bad"
        modal2.time._value = "1h"
        asyncio.run(modal2.on_submit(FakeInteraction()))
        self.assertEqual(
            self.rows("SELECT duration_str, delete_message FROM mutes"), [("1h", 0)]
        )
        # 全服 delete 關時新規則預設 0
        self.delete_enabled = False
        modal3 = self.g["AutoMuteModal"](view)
        modal3.word._value = "worse"
        modal3.time._value = "10m"
        asyncio.run(modal3.on_submit(FakeInteraction()))
        self.assertEqual(
            self.rows(
                "SELECT delete_message FROM mutes WHERE banned_word = 'worse'"
            ),
            [(0,)],
        )

    def test_time_message_panel_with_rows(self):
        conn = sqlite3.connect(self.db)
        conn.execute(
            "INSERT INTO announcements (time, message, channel_id, tz) VALUES (?, ?, ?, ?)",
            ("00:00", "hello", "222", 8),
        )
        conn.execute(
            "INSERT INTO announcements (time, message, channel_id, tz) VALUES (?, ?, ?, ?)",
            ("01:00", "other guild", "999", 0),
        )
        conn.commit()
        conn.close()
        view = self.g["TimeMessageConfigView"](111)
        embed = view.build_embed(types.SimpleNamespace(name="G"))
        self.assertIn("08:00 UTC+8 (00:00 UTC)", embed.description)
        self.assertIn("hello", embed.description)

    def test_streaks_panel_writes_schedule_sync(self):
        main_view = self.g["StreaksMainView"](111)
        m = self.g["StreaksNumberModal"](main_view)
        m.value._value = "5"
        asyncio.run(m.on_submit(FakeInteraction()))
        m2 = self.g["StreaksNicknameModal"](main_view)
        m2.threshold._value = "3"
        m2.emoji._value = "🔥"
        asyncio.run(m2.on_submit(FakeInteraction()))
        chan_view = self.g["StreaksChannelSelectView"](111, main_view)
        fake_select = types.SimpleNamespace(
            values=[types.SimpleNamespace(id=222)]
        )
        # ui.select 裝飾後 item.callback.callback 是原始函式
        fn = chan_view.select_channel.callback.callback
        asyncio.run(fn(chan_view, FakeInteraction(), fake_select))
        role_view = self.g["StreaksRoleSettingsView"](main_view)
        role = types.SimpleNamespace(id=333, name="R")
        m3 = self.g["StreaksRoleModal"](role, role_view)
        m3.streak_count._value = "7"
        asyncio.run(m3.on_submit(FakeInteraction()))
        self.assertEqual(self.sync_calls, [111, 111, 111, 111])
        self.assertEqual(
            self.rows(
                "SELECT messages_needed, nick_threshold, notify_channel_id"
                " FROM streaks_settings WHERE guild_id = '111'"
            ),
            [(5, 3, "222")],
        )
        self.assertEqual(
            self.rows("SELECT streak_count, role_id FROM streaks_roles"),
            [(7, "333")],
        )


class GenericPullIntersectTest(unittest.TestCase):
    def test_pull_survives_missing_max_bet_and_unknown_remote_column(self):
        local_path, remote_path = tmp_db(), tmp_db()
        local = sqlite3.connect(local_path)
        local.execute(
            "CREATE TABLE economy_games (guild_id TEXT PRIMARY KEY,"
            " min_bet INTEGER DEFAULT 10, max_bet INTEGER DEFAULT 1000)"
        )
        local.execute("INSERT INTO economy_games VALUES ('111', 10, 777)")
        local.execute(
            "CREATE TABLE mutes (guild_id TEXT, banned_word TEXT, duration_str TEXT,"
            " delete_message INTEGER DEFAULT 1, PRIMARY KEY (guild_id, banned_word))"
        )
        local.commit()
        local.close()
        remote = sqlite3.connect(remote_path)
        # dashboard 先建：無 max_bet、多一個未知欄
        remote.execute(
            "CREATE TABLE economy_games (guild_id TEXT PRIMARY KEY,"
            " min_bet INTEGER DEFAULT 10, mystery TEXT)"
        )
        remote.execute("INSERT INTO economy_games VALUES ('111', 25, 'x')")
        remote.execute("INSERT INTO economy_games VALUES ('222', 30, 'y')")
        # mutes 遠端缺主鍵欄 banned_word → 整表跳過但不炸
        remote.execute("CREATE TABLE mutes (guild_id TEXT, duration_str TEXT)")
        remote.commit()
        remote.close()

        def remote_select(sql, args=None):
            conn = sqlite3.connect(remote_path)
            try:
                return conn.execute(sql, args or []).fetchall()
            except Exception:
                return None
            finally:
                conn.close()

        def remote_query(sql, args=None):
            return remote_select(sql, args) or []

        g = {
            "sqlite3": sqlite3,
            "asyncio": asyncio,
            "logger": logging.getLogger("t"),
            "DB_PATH": local_path,
            "db_connect": lambda: sqlite3.connect(local_path),
            "turso_enabled": lambda: True,
            "_turso_pull_lock": threading.Lock(),
            "_get_turso": lambda: object(),
            "turso_ensure_schema": lambda: None,
            "turso_query": remote_query,
            "_turso_select_rows": remote_select,
            "TURSO_SETTINGS_TABLES": ("economy_games", "mutes"),
            "_TURSO_SETTINGS_SYNC_COLS": {
                "mutes": ("guild_id", "banned_word", "duration_str")
            },
            "bot": types.SimpleNamespace(loop=None),
            "_resync_automod_after_settings_pull": lambda: None,
            # pull_settings_from_turso 現在會呼叫同步防誤刪的 seen 記錄：
            # 抽真的實作（不 stub），防誤刪邏輯也納入測試覆蓋。
            "_sync_seen_keys": {},
            "_sync_seen_lock": threading.Lock(),
            # P0-3：pull 結尾清高頻設定快取
            "_toggle_cache": {},
            "_TOGGLE_CACHE_TTL": 5.0,
            "time": time,
        }
        g = extract(
            [
                "_settings_val_norm",
                "_turso_row_get",
                "_settings_table_columns",
                "_turso_table_columns",
                "_intersect_sync_cols",
                "_sync_seen_snapshot",
                "_sync_mark_seen",
                "_sync_forget_seen",
                "_toggle_cache_clear",
                "pull_settings_from_turso",
            ],
            g,
        )
        ok = g["pull_settings_from_turso"](only_tables={"economy_games", "mutes"})
        self.assertTrue(ok)
        conn = sqlite3.connect(local_path)
        rows = conn.execute(
            "SELECT guild_id, min_bet, max_bet FROM economy_games ORDER BY guild_id"
        ).fetchall()
        conn.close()
        # min_bet 被遠端更新、本地獨有 max_bet 保留、新列進來（max_bet 用預設）
        self.assertEqual(rows, [("111", 25, 777), ("222", 30, 1000)])


class WelcomePullTest(unittest.TestCase):
    def test_roles_and_toggle_sync_even_when_welcome_not_newer(self):
        local_path = tmp_db()
        conn = sqlite3.connect(local_path)
        conn.execute(
            "CREATE TABLE welcome (guild_id TEXT PRIMARY KEY, channel_id TEXT,"
            " w_title TEXT, w_desc TEXT, g_title TEXT, g_desc TEXT,"
            " updated_at INTEGER DEFAULT 0)"
        )
        conn.execute(
            "INSERT INTO welcome VALUES ('111', '1', 'local', 'd', 'g', 'gd', 2000)"
        )
        conn.execute(
            "CREATE TABLE welcome_roles (guild_id TEXT, role_id TEXT,"
            " PRIMARY KEY (guild_id, role_id))"
        )
        conn.execute("INSERT INTO welcome_roles VALUES ('111', 'old')")
        conn.execute(
            "CREATE TABLE feature_toggles (guild_id TEXT, feature TEXT,"
            " enabled INTEGER, PRIMARY KEY (guild_id, feature))"
        )
        conn.execute("INSERT INTO feature_toggles VALUES ('111', 'welcome', 0)")
        conn.commit()
        conn.close()

        def fake_query(sql, args=None):
            if "FROM welcome" in sql and "welcome_roles" not in sql:
                return [("111", "2", "remote", "rd", "rg", "rgd", 1000)]
            if "feature_toggles" in sql:
                return [(1,)]
            return []

        def fake_select(sql, args=None):
            if "welcome_roles" in sql:
                return [("new1",), ("new2",)]
            return []

        g = {
            "sqlite3": sqlite3,
            "time": time,
            "datetime": datetime,
            "logger": logging.getLogger("t"),
            "db_connect": lambda: sqlite3.connect(local_path),
            "turso_enabled": lambda: True,
            "_get_turso": lambda: object(),
            "turso_ensure_schema": lambda: None,
            "turso_query": fake_query,
            "_turso_select_rows": fake_select,
        }
        g = extract(["_as_updated_at", "pull_welcome_from_turso"], g)
        g["pull_welcome_from_turso"]()
        conn = sqlite3.connect(local_path)
        welcome = conn.execute(
            "SELECT channel_id, w_title FROM welcome WHERE guild_id = '111'"
        ).fetchone()
        roles = conn.execute(
            "SELECT role_id FROM welcome_roles ORDER BY role_id"
        ).fetchall()
        toggle = conn.execute(
            "SELECT enabled FROM feature_toggles WHERE feature = 'welcome'"
        ).fetchone()
        conn.close()
        self.assertEqual(welcome, ("1", "local"))  # 文案不被較舊遠端蓋
        self.assertEqual(roles, [("new1",), ("new2",)])  # roles 照常同步
        self.assertEqual(toggle, (1,))  # 開關照常同步


class SchemaBootstrapTest(unittest.TestCase):
    def test_turso_ensure_adds_missing_columns_and_migrates_meta_tz(self):
        remote_path = tmp_db()
        conn = sqlite3.connect(remote_path)
        # bot 先建的舊表：welcome 無 updated_at、profile 無 level_*、
        # economy_games 無 max_bet、announcements 無 tz + 舊 meta tz=8
        conn.execute(
            "CREATE TABLE welcome (guild_id TEXT PRIMARY KEY, channel_id TEXT,"
            " w_title TEXT, w_desc TEXT, g_title TEXT, g_desc TEXT)"
        )
        conn.execute(
            "CREATE TABLE guild_bot_profile (guild_id TEXT PRIMARY KEY, nick TEXT,"
            " bio TEXT, font_id INTEGER DEFAULT 11, effect_id INTEGER DEFAULT 1,"
            " colors_json TEXT DEFAULT '[]', enabled INTEGER DEFAULT 0,"
            " updated_at TEXT, updated_by TEXT, ai_persona TEXT DEFAULT '')"
        )
        conn.execute(
            "CREATE TABLE economy_games (guild_id TEXT PRIMARY KEY,"
            " min_bet INTEGER DEFAULT 10)"
        )
        conn.execute(
            "CREATE TABLE announcements (id INTEGER PRIMARY KEY AUTOINCREMENT,"
            " time TEXT, message TEXT, channel_id TEXT)"
        )
        conn.execute(
            "INSERT INTO announcements (time, message, channel_id)"
            " VALUES ('00:00', 'hi', '222')"
        )
        conn.execute(
            "CREATE TABLE time_message_meta (announcement_id INTEGER PRIMARY KEY,"
            " guild_id TEXT NOT NULL, tz TEXT)"
        )
        conn.execute("INSERT INTO time_message_meta VALUES (1, '111', '8')")
        conn.commit()
        conn.close()

        def fake_execute(sql, args=None):
            c = sqlite3.connect(remote_path)
            try:
                c.execute(sql, args or [])
                c.commit()
            except Exception:
                pass  # 比照 turso_execute 吞掉重複 ALTER 等錯誤
            finally:
                c.close()
            return None

        g = {
            "logger": logging.getLogger("t"),
            "turso_enabled": lambda: True,
            "_get_turso": lambda: object(),
            "turso_execute": fake_execute,
            "_turso_init_done": False,
        }
        g = extract(["turso_ensure_schema"], g)
        g["turso_ensure_schema"]()
        conn = sqlite3.connect(remote_path)

        def cols(table):
            return [r[1] for r in conn.execute(f"PRAGMA table_info({table})")]

        self.assertIn("updated_at", cols("welcome"))
        for col in ("level_bg_url", "level_watermark", "level_accent"):
            self.assertIn(col, cols("guild_bot_profile"))
        self.assertIn("max_bet", cols("economy_games"))
        self.assertIn("tz", cols("announcements"))
        tz = conn.execute("SELECT tz FROM announcements WHERE id = 1").fetchone()
        meta = conn.execute("SELECT COUNT(*) FROM time_message_meta").fetchone()
        conn.close()
        self.assertEqual(tz, (8,))  # 舊 meta 遷移到 canonical
        self.assertEqual(meta, (0,))  # 已遷移 meta 清掉，不留 stale

    def test_local_init_db_adds_welcome_updated_at(self):
        local_path = tmp_db()
        conn = sqlite3.connect(local_path)
        conn.execute(
            "CREATE TABLE welcome (guild_id TEXT PRIMARY KEY, channel_id TEXT,"
            " w_title TEXT, w_desc TEXT, g_title TEXT, g_desc TEXT)"
        )
        conn.execute("INSERT INTO welcome VALUES ('111', '1', 't', 'd', 'g', 'gd')")
        conn.commit()
        conn.close()
        g = {
            "sqlite3": sqlite3,
            "logger": logging.getLogger("t"),
            "DB_PATH": local_path,
            "_PROGRESS_DIRTY_TABLES": {
            "levels": (("guild_id", "user_id", "xp", "level", "count_67", "updated_at"),
                       ("guild_id", "user_id"), ("xp", "level", "count_67", "updated_at")),
            "streaks_data": (("guild_id", "user_id", "current_streak", "longest_streak",
                              "messages_today", "last_message_date", "last_streak_date"),
                             ("guild_id", "user_id"),
                             ("current_streak", "longest_streak", "messages_today",
                              "last_message_date", "last_streak_date")),
            "streaks_weekly": (("guild_id", "user_id", "week_start", "day_status"),
                               ("guild_id", "user_id", "week_start"), ("day_status",)),
            "counting_settings": (("guild_id", "current_count", "last_user_id"),
                                  ("guild_id",), ("current_count", "last_user_id")),
        },
        }
        g = extract(["ensure_column", "init_db", "_WAL_READY", "_ensure_wal",
                     "_progress_dirty_ensure"], g)
        g["init_db"]()
        conn = sqlite3.connect(local_path)
        cols = [r[1] for r in conn.execute("PRAGMA table_info(welcome)")]
        row = conn.execute(
            "SELECT w_title, updated_at FROM welcome WHERE guild_id = '111'"
        ).fetchone()
        conn.close()
        self.assertIn("updated_at", cols)
        self.assertEqual(row[0], "t")


class DashboardSourceTest(unittest.TestCase):
    def test_time_messages_tz_canonical(self):
        js = (ROOT / "site/functions/api/time-messages.js").read_text()
        # New rows omit id: AUTOINCREMENT assigns it atomically (the old
        # MAX(id)+1 allocation let concurrent saves overwrite each
        # other's announcement via ON CONFLICT(id) DO UPDATE).
        self.assertIn(
            "INSERT INTO announcements (time, message, channel_id, tz)", js
        )
        self.assertNotIn('"INSERT INTO announcements (id,', js)
        self.assertIn(
            "UPDATE announcements SET time = ?, message = ?, channel_id = ?, tz = ? WHERE id = ?",
            js,
        )
        self.assertIn(
            "SELECT id, time, message, channel_id, tz FROM announcements", js
        )
        # 不再寫 meta（只遷移讀取 + 清除殘留）
        self.assertNotIn("INSERT INTO time_message_meta", js)
        self.assertNotIn("metaUpsert", js)

    def test_economy_ensure_has_max_bet(self):
        js = (ROOT / "site/functions/api/economy.js").read_text()
        self.assertIn("max_bet INTEGER DEFAULT 1000", js)
        self.assertIn(
            "ALTER TABLE economy_games ADD COLUMN max_bet INTEGER DEFAULT 1000", js
        )

    def test_streaks_writes_all_schedule_sync(self):
        # 四個 streaks 寫入點附近都要有 schedule_settings_sync
        for cls in (
            "StreaksNumberModal",
            "StreaksNicknameModal",
            "StreaksChannelSelectView",
            "StreaksRoleModal",
        ):
            node = next(
                n for n in TREE.body if isinstance(n, ast.ClassDef) and n.name == cls
            )
            seg = ast.get_source_segment(SRC, node)
            self.assertIn("schedule_settings_sync", seg, cls)


if __name__ == "__main__":
    unittest.main()
