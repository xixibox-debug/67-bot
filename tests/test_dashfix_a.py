"""Offline tests for dashfix group A (bot side):

- _parse_sync_ts: ISO Z / +00:00 / naive / epoch s+ms all compare by time
- seen-key guard: push/pull never delete unseen rows (offline dashboard edits)
- can_disable_autoreply67_free: 67silent / paid period / unlimited; default ON
- fastpull scopes: ai_settings, warn, auto_ban present; auto_reaction pulls
  feature_toggles too
- boot order: pull before push, no concurrent boot push+pull tasks
- runtime (real discord.py when available): SettingsSelect / SettingsLayoutView
  / AIConfigView / WarnSettingsHomeView construct; no empty TextDisplay

Run: python3 tests/test_dashfix_a.py
"""
import ast
import datetime
import importlib.util
import pathlib
import sqlite3
import tempfile
import threading
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = (ROOT / "main.py").read_text(encoding="utf-8")
TREE = ast.parse(SRC)

HAS_DISCORD = importlib.util.find_spec("discord") is not None
if HAS_DISCORD:
    import discord
    from discord import ui


def extract(names, namespace):
    nodes = [
        n
        for n in TREE.body
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
        and n.name in names
    ]
    assert {n.name for n in nodes} == set(names), (
        set(names) - {n.name for n in nodes}
    )
    code = compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec")
    exec(code, namespace)
    return namespace


class ParseSyncTs(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ns = extract(
            ["_parse_sync_ts"],
            {"datetime": datetime},
        )

    def test_formats(self):
        p = self.ns["_parse_sync_ts"]
        # dashboard ISO+Z+ms vs bot naive microseconds: same instant
        self.assertAlmostEqual(
            p("2026-12-12T05:00:00.000Z"), p("2026-12-12T05:00:00.000000"), places=3
        )
        self.assertAlmostEqual(
            p("2026-12-12T13:00:00+08:00"), p("2026-12-12T05:00:00Z"), places=3
        )
        self.assertLess(p("2026-12-12T04:59:59Z"), p("2026-12-12 05:00:00"))
        self.assertEqual(p(1700000000), 1700000000.0)
        self.assertEqual(p(1700000000000), 1700000000.0)
        self.assertEqual(p("1700000000000"), 1700000000.0)

    def test_empty_and_bad(self):
        p = self.ns["_parse_sync_ts"]
        for v in (None, "", "  ", 0, -1, "not-a-date"):
            self.assertIsNone(p(v), v)


class SeenGuard(unittest.TestCase):
    def test_seen_helpers(self):
        ns = extract(
            ["_sync_seen_snapshot", "_sync_mark_seen", "_sync_forget_seen"],
            {"threading": threading, "_sync_seen_keys": {}, "_sync_seen_lock": threading.Lock()},
        )
        ns["_sync_mark_seen"]("warns", [("1",), ("2",)])
        self.assertEqual(ns["_sync_seen_snapshot"]("warns"), {("1",), ("2",)})
        ns["_sync_forget_seen"]("warns", [("1",)])
        self.assertEqual(ns["_sync_seen_snapshot"]("warns"), {("2",)})
        self.assertEqual(ns["_sync_seen_snapshot"]("nope"), set())

    def test_push_pull_delete_guards_in_source(self):
        # settings push + pull gate deletes on seen keys; progress deletes
        # are dirty-row driven (local DELETE trigger), no seen guard needed
        self.assertGreaterEqual(SRC.count("key in seen"), 2)
        self.assertIn("progress_sync_dirty", SRC)
        self.assertIn("delete_unseen_local", SRC)


class Paywall(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = str(pathlib.Path(self.tmp.name) / "bot.db")
        conn = sqlite3.connect(self.db)
        conn.execute(
            "CREATE TABLE feature_toggles (guild_id TEXT, feature TEXT, enabled INTEGER, "
            "PRIMARY KEY (guild_id, feature))"
        )
        conn.execute(
            "CREATE TABLE paid_features (guild_id TEXT, feature TEXT, expires_at INTEGER DEFAULT 0, "
            "PRIMARY KEY (guild_id, feature))"
        )
        conn.commit()
        conn.close()
        self.unlimited = set()
        self.ns = extract(
            ["_toggle_cache_get", "_toggle_cache_put", "_toggle_cache_clear",
             "is_autoreply_enabled", "is_paid_guild", "can_disable_autoreply67_free"],
            {
                "sqlite3": sqlite3,
                "time": time,
                "DB_PATH": self.db,
                # P0-3：is_autoreply_enabled 走 TTL 快取 + db_connect
                "_TOGGLE_CACHE_TTL": 5.0,
                "_toggle_cache": {},
                "db_connect": lambda: sqlite3.connect(self.db),
                "AUTOREPLY67_OFF_FEATURE": "autoreply67_off",
                "servercoin_is_unlimited": lambda gid: gid in self.unlimited,
            },
        )

    def tearDown(self):
        self.tmp.cleanup()

    def _paid(self, gid, feature, expires=0):
        conn = sqlite3.connect(self.db)
        conn.execute(
            "INSERT INTO paid_features VALUES (?, ?, ?)", (gid, feature, expires)
        )
        conn.commit()
        conn.close()

    def test_default_enabled(self):
        self.assertTrue(self.ns["is_autoreply_enabled"]("g1"))

    def test_free_disable_rules(self):
        can = self.ns["can_disable_autoreply67_free"]
        self.assertFalse(can("g1"))  # must buy via dashboard
        self._paid("g2", "67silent")
        self.assertTrue(can("g2"))  # whitelist
        self._paid("g3", "autoreply67_off", int(time.time()) + 3600)
        self.assertTrue(can("g3"))  # paid period
        self._paid("g4", "autoreply67_off", int(time.time()) - 3600)
        self.assertFalse(can("g4"))  # expired
        self.unlimited.add("g5")
        self.assertTrue(can("g5"))  # unlimited wallet


class SyncWiringSource(unittest.TestCase):
    def test_fastpull_scopes(self):
        self.assertIn('"ai_settings"', SRC)
        self.assertIn('"warn"', SRC)
        self.assertIn('"auto_ban"', SRC)
        self.assertIn(
            '"auto_reaction": ("auto_reactions", "feature_toggles")', SRC
        )
        self.assertIn(
            '"ai_settings": ("feature_toggles", "ai_settings")', SRC
        )
        self.assertIn('"warn": ("warn_settings",)', SRC)

    def test_boot_pull_before_push(self):
        boot = SRC[SRC.index("def _boot_turso_sync") : SRC.index("def schedule_settings_pull")]
        self.assertLess(
            boot.index("pull_settings_from_turso"), boot.index("sync_settings_to_turso")
        )
        # old concurrent boot tasks are gone
        self.assertNotIn(
            "asyncio.create_task(asyncio.to_thread(sync_settings_to_turso))", SRC
        )

    def test_settings_select_paywall(self):
        seg = SRC[SRC.index('if key == "autoreply":') : SRC.index('if key == "automute":')]
        self.assertIn("can_disable_autoreply67_free", seg)

    def test_no_empty_textdisplay_added(self):
        code = "\n".join(
            ln for ln in SRC.splitlines() if not ln.lstrip().startswith("#")
        )
        self.assertNotIn('TextDisplay("")', code)
        self.assertNotIn("TextDisplay('')", code)


@unittest.skipUnless(HAS_DISCORD, "discord.py not installed")
class RuntimePanels(unittest.TestCase):
    def _ns(self):
        ns = {
            "discord": discord,
            "ui": ui,
            "is_autoreply_enabled": lambda gid: True,
            "is_ai_enabled": lambda gid: True,
            "get_ai_channel_mode": lambda gid: (False, None),
            "ensure_warn_settings": lambda guild: {
                "dashboard_enabled": 1,
                "reply_allowed": 1,
                "reply_channel_id": "111",
            },
            "get_warn_stats": lambda guild: {
                "total": 0,
                "highest_name": "—",
                "highest_count": 0,
                "latest_from": "—",
                "latest_to": "—",
            },
            "WARN_EMOJI": "<:warn_grey:1547901810415505419>",
            "GO_EMOJI": "<:go:1549253771576746044>",
            "BACK_EMOJI": discord.PartialEmoji(name="back", id=1548293130347085864),
            "SWITCH_EMOJI": discord.PartialEmoji(name="switch", id=1549251939961937980),
        }
        return extract(
            [
                "_SettingsGuardMixin",
                "SettingsSelect",
                "SettingsLayoutView",
                "AIConfigView",
                "WarnSettingsHomeView",
            ],
            ns,
        )

    def test_construct_panels(self):
        ns = self._ns()
        sel = ns["SettingsSelect"](123)
        self.assertTrue(any(o.value == "autoreply" for o in sel.options))

        layout = ns["SettingsLayoutView"](123)
        self.assertTrue(layout.children)

        ai_view = ns["AIConfigView"](123)
        self.assertTrue(ai_view.children)

        class FakeGuild:
            id = 123
            name = "Test"

        warn_view = ns["WarnSettingsHomeView"](FakeGuild())
        # every TextDisplay in the container tree must be non-empty
        stack = list(warn_view.children)
        seen_text = 0
        while stack:
            item = stack.pop()
            if isinstance(item, ui.TextDisplay):
                seen_text += 1
                self.assertTrue((item.content or "").strip())
            stack.extend(getattr(item, "children", []) or [])
        self.assertGreater(seen_text, 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
