"""Dashfix B bot-side regression tests (Counting reset/progress, Level import).

Extracts the real sync functions from main.py (AST) and runs them against a
fake Turso backed by sqlite (real SQL) + a temp local DB. No discord.py or
network needed. Run: python3 tests/test_dashfix_b.py
"""
import ast
import asyncio
import logging
import pathlib
import sqlite3
import tempfile
import threading
import time
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

FUNCS = (
    "_dashfix_ensure_local",
    "_dashfix_state_get",
    "_dashfix_state_set",
    "_convert_cumulative_xp",
    "pull_levels_import_from_turso",
    "sync_progress_to_turso",
    "push_counting_settings_to_turso",
    "pull_counting_settings_from_turso",
    "_progress_dirty_ensure",
    "_progress_dirty_backfill",
    "_progress_dirty_version",
    "_progress_dirty_clear",
    "_settings_table_columns",
    "_sqlite_table_exists",
    "_settings_val_norm",
    "_turso_row_get",
    "_as_updated_at",
    "schedule_progress_sync",
    "schedule_counting_progress_push",
    "_counting_shame_ensure_local",
    "_counting_shame_holder_get",
    "_counting_shame_schedule_clear",
)


class FakeTurso:
    """Remote DB: executes the bot's Turso SQL verbatim on sqlite."""

    def __init__(self):
        self.conn = sqlite3.connect(":memory:")
        self.fail_levels_select = False
        c = self.conn
        c.executescript(
            """
            CREATE TABLE counting_settings (
                guild_id TEXT PRIMARY KEY, channel_id TEXT,
                current_count INTEGER DEFAULT 0, last_user_id TEXT,
                mute_duration TEXT DEFAULT '10m',
                reset_requested_at INTEGER DEFAULT 0,
                allow_positive INTEGER DEFAULT 1,
                allow_negative INTEGER DEFAULT 1,
                shame_role_id TEXT);
            CREATE TABLE levels (
                guild_id TEXT, user_id TEXT, xp INTEGER DEFAULT 0,
                level INTEGER DEFAULT 1, count_67 INTEGER DEFAULT 0,
                updated_at INTEGER DEFAULT 0,
                PRIMARY KEY (guild_id, user_id));
            CREATE TABLE sync_meta (
                scope TEXT NOT NULL, guild_id TEXT NOT NULL,
                updated_at INTEGER NOT NULL, source TEXT,
                PRIMARY KEY (scope, guild_id));
            CREATE TABLE streaks_data (
                guild_id TEXT, user_id TEXT, current_streak INTEGER DEFAULT 0,
                longest_streak INTEGER DEFAULT 0, messages_today INTEGER DEFAULT 0,
                last_message_date TEXT DEFAULT '', last_streak_date TEXT DEFAULT '',
                PRIMARY KEY (guild_id, user_id));
            CREATE TABLE streaks_weekly (
                guild_id TEXT, user_id TEXT, week_start TEXT,
                day_status TEXT DEFAULT '0000000',
                PRIMARY KEY (guild_id, user_id, week_start));
            """
        )
        c.commit()

    def select(self, sql, args=None):
        if self.fail_levels_select and "FROM levels" in sql:
            return None
        cur = self.conn.execute(sql, list(args or []))
        return cur.fetchall()

    def execute(self, sql, args=None):
        self.conn.execute(sql, list(args or []))
        self.conn.commit()
        return True


def build_namespace(local_path, fake):
    def db_connect():
        conn = sqlite3.connect(local_path, timeout=30.0)
        conn.execute("PRAGMA busy_timeout=30000")
        return conn

    ns = {
        "sqlite3": sqlite3,
        "asyncio": asyncio,
        "time": time,
        "logger": logging.getLogger("dashfix-test"),
        "DB_PATH": local_path,
        "db_connect": db_connect,
        "turso_enabled": lambda: True,
        "_get_turso": lambda: object(),
        "turso_ensure_schema": lambda: None,
        "turso_ensure_sync_meta": lambda: None,
        "_turso_select_rows": fake.select,
        "turso_execute": fake.execute,
        "TURSO_PROGRESS_TABLES": ("levels", "streaks_data", "streaks_weekly"),
        # 同步函式內部會讀這個旗標；main.py 預設 True（dirty+debounce 後
        # 重新啟用），另有專屬 no-op 測試保護旗標 False 的行為。
        "PROGRESS_SYNC_TO_TURSO": True,
        "threading": threading,
        "_PROGRESS_FLUSH_DEBOUNCE_SEC": 30.0,
        "_PROGRESS_FLUSH_MAX_ROWS": 1000,
        "_progress_flush_pending": False,
        "_progress_flush_lock": threading.Lock(),
        "_progress_flush_run_lock": threading.Lock(),
        "_PROGRESS_DIRTY_TABLES": {
            "levels": (
                ("guild_id", "user_id", "xp", "level", "count_67", "updated_at"),
                ("guild_id", "user_id"),
                ("xp", "level", "count_67", "updated_at"),
            ),
            "streaks_data": (
                ("guild_id", "user_id", "current_streak", "longest_streak",
                 "messages_today", "last_message_date", "last_streak_date"),
                ("guild_id", "user_id"),
                ("current_streak", "longest_streak", "messages_today",
                 "last_message_date", "last_streak_date"),
            ),
            "streaks_weekly": (
                ("guild_id", "user_id", "week_start", "day_status"),
                ("guild_id", "user_id", "week_start"),
                ("day_status",),
            ),
            "counting_settings": (
                ("guild_id", "current_count", "last_user_id"),
                ("guild_id",),
                ("current_count", "last_user_id"),
            ),
        },
        "_counting_push_last": {},
        "_counting_push_pending": set(),
        "_COUNTING_PUSH_INTERVAL": 5.0,
    }
    nodes = [
        n for n in TREE.body
        if isinstance(n, ast.FunctionDef) and n.name in FUNCS
    ]
    assert {n.name for n in nodes} == set(FUNCS), {n.name for n in nodes}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), ns)
    return ns


class DashfixBTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.local_path = str(pathlib.Path(self.tmp.name) / "bot.db")
        conn = sqlite3.connect(self.local_path)
        conn.executescript(
            """
            CREATE TABLE counting_settings (
                guild_id TEXT PRIMARY KEY, channel_id TEXT,
                current_count INTEGER DEFAULT 0, last_user_id TEXT,
                mute_duration TEXT DEFAULT '10m',
                allow_positive INTEGER DEFAULT 1,
                allow_negative INTEGER DEFAULT 1,
                shame_role_id TEXT);
            CREATE TABLE levels (
                guild_id TEXT, user_id TEXT, xp INTEGER DEFAULT 0,
                level INTEGER DEFAULT 1, count_67 INTEGER DEFAULT 0,
                updated_at INTEGER DEFAULT 0,
                PRIMARY KEY (guild_id, user_id));
            CREATE TABLE streaks_data (
                guild_id TEXT, user_id TEXT, current_streak INTEGER DEFAULT 0,
                longest_streak INTEGER DEFAULT 0, messages_today INTEGER DEFAULT 0,
                last_message_date TEXT DEFAULT '', last_streak_date TEXT DEFAULT '',
                PRIMARY KEY (guild_id, user_id));
            CREATE TABLE streaks_weekly (
                guild_id TEXT, user_id TEXT, week_start TEXT,
                day_status TEXT DEFAULT '0000000',
                PRIMARY KEY (guild_id, user_id, week_start));
            INSERT INTO counting_settings VALUES ('123','55555',42,'99999','10m',1,1,'');
            """
        )
        conn.commit()
        conn.close()
        self.fake = FakeTurso()
        self.ns = build_namespace(self.local_path, self.fake)

    def tearDown(self):
        self.tmp.cleanup()

    def local(self, sql, args=()):
        conn = sqlite3.connect(self.local_path)
        rows = conn.execute(sql, args).fetchall()
        conn.close()
        return rows

    def remote(self, sql, args=()):
        return self.fake.conn.execute(sql, args).fetchall()

    # ---------------------------------------------------------- counting
    def test_progress_push_shows_real_count_without_clobbering_settings(self):
        self.fake.conn.execute(
            "INSERT INTO counting_settings VALUES ('123','77777',0,NULL,'1h',0,1,1,'')"
        )
        self.fake.conn.commit()
        self.ns["push_counting_settings_to_turso"]("123")  # progress only
        row = self.remote("SELECT channel_id, mute_duration, current_count, last_user_id "
                          "FROM counting_settings WHERE guild_id='123'")[0]
        self.assertEqual(row, ("77777", "1h", 42, "99999"))

    def test_dashboard_reset_applies_once_and_normal_pull_never_rewinds(self):
        # Dashboard reset: marker stamped, displayed progress zeroed.
        self.fake.conn.execute(
            "INSERT INTO counting_settings VALUES ('123','55555',0,NULL,'10m',1000,1,1,'')"
        )
        self.fake.conn.commit()
        self.assertTrue(self.ns["pull_counting_settings_from_turso"]())
        self.assertEqual(
            self.local("SELECT current_count, last_user_id FROM counting_settings")[0],
            (0, None),
        )
        # Counting resumes locally; a later normal pull (same marker) must
        # not re-reset / rewind.
        conn = sqlite3.connect(self.local_path)
        conn.execute("UPDATE counting_settings SET current_count=5, last_user_id='11111'")
        conn.commit(); conn.close()
        self.assertTrue(self.ns["pull_counting_settings_from_turso"]())
        self.assertEqual(
            self.local("SELECT current_count, last_user_id FROM counting_settings")[0],
            (5, "11111"),
        )
        # A newer reset marker applies again.
        self.fake.conn.execute(
            "UPDATE counting_settings SET reset_requested_at=2000, current_count=0, "
            "last_user_id=NULL WHERE guild_id='123'"
        )
        self.fake.conn.commit()
        self.assertTrue(self.ns["pull_counting_settings_from_turso"]())
        self.assertEqual(
            self.local("SELECT current_count FROM counting_settings")[0], (0,)
        )

    def test_push_skipped_while_reset_pending(self):
        self.fake.conn.execute(
            "INSERT INTO counting_settings VALUES ('123','55555',0,NULL,'10m',1000,1,1,'')"
        )
        self.fake.conn.commit()
        # Local still at 42, reset not yet pulled: push must not overwrite 0.
        self.ns["push_counting_settings_to_turso"]("123", include_settings=True)
        self.assertEqual(
            self.remote("SELECT current_count FROM counting_settings")[0], (0,)
        )

    # ---------------------------------------------------------- levels
    def _seed_import(self, rows, marker, source):
        for uid, xp, lvl, c67 in rows:
            self.fake.conn.execute(
                "INSERT OR REPLACE INTO levels VALUES ('123',?,?,?,?,?)",
                (uid, xp, lvl, c67, marker),
            )
        self.fake.conn.execute(
            "INSERT OR REPLACE INTO sync_meta VALUES ('levels','123',?,?)",
            (marker, source),
        )
        self.fake.conn.commit()

    def test_merge_import_applies_and_keeps_newer_local(self):
        conn = sqlite3.connect(self.local_path)
        # Local progress AFTER the import marker (updated_at 5000 > 1000).
        conn.execute("INSERT INTO levels VALUES ('123','11111',10,3,77,5000)")
        conn.commit(); conn.close()
        self._seed_import(
            [("11111", 25, 10, 0), ("22222", 30, 1, 3)],
            marker=1000, source="dashboard_import:merge",
        )
        self.assertTrue(self.ns["pull_levels_import_from_turso"]())
        rows = dict(
            (r[0], r[1:]) for r in self.local(
                "SELECT user_id, xp, level, count_67 FROM levels")
        )
        self.assertEqual(rows["11111"], (10, 3, 77))   # newer local kept
        self.assertEqual(rows["22222"], (30, 1, 3))    # imported applied
        # Second pull with same marker: no-op even if Turso row changed.
        self.fake.conn.execute(
            "UPDATE levels SET xp=99 WHERE guild_id='123' AND user_id='22222'")
        self.fake.conn.commit()
        self.assertTrue(self.ns["pull_levels_import_from_turso"]())
        self.assertEqual(
            self.local("SELECT xp FROM levels WHERE user_id='22222'")[0], (30,)
        )

    def test_replace_import_deletes_absent_but_keeps_newer_local(self):
        conn = sqlite3.connect(self.local_path)
        conn.execute("INSERT INTO levels VALUES ('123','11111',0,2,5,1)")
        conn.execute("INSERT INTO levels VALUES ('123','33333',0,2,5,9999)")
        conn.commit(); conn.close()
        self._seed_import([("22222", 0, 4, 1)], marker=1000,
                          source="dashboard_import:replace")
        self.assertTrue(self.ns["pull_levels_import_from_turso"]())
        ids = {r[0] for r in self.local("SELECT user_id FROM levels")}
        self.assertEqual(ids, {"22222", "33333"})

    def test_legacy_cumulative_import_converted(self):
        # Pre-fix import: xp is Arcane cumulative, source has no mode.
        self._seed_import([("11111", 4600, 10, 0)], marker=1000,
                          source="dashboard_import")
        self.assertTrue(self.ns["pull_levels_import_from_turso"]())
        self.assertEqual(
            self.local("SELECT xp, level FROM levels WHERE user_id='11111'")[0],
            (25, 10),
        )
        self.assertEqual(self.ns["_convert_cumulative_xp"](0, 50), (1, 50))

    def test_progress_sync_never_deletes_pending_import(self):
        # 本地 levels 列 → backfill 標 dirty，flush 前必須先消費匯入
        conn = sqlite3.connect(self.local_path)
        conn.execute("INSERT INTO levels VALUES ('123','11111',5,1,0,500)")
        conn.commit(); conn.close()
        self._seed_import([("22222", 30, 1, 3)], marker=1000,
                          source="dashboard_import:merge")
        # Import consumption fails (levels SELECT down): push must skip
        # levels entirely (dirty retained) instead of deleting the import.
        self.fake.fail_levels_select = True
        self.ns["sync_progress_to_turso"]()
        self.assertEqual(
            self.remote("SELECT user_id FROM levels WHERE guild_id='123'"),
            [("22222",)],
        )
        self.assertEqual(
            self.local("SELECT COUNT(*) FROM progress_sync_dirty "
                       "WHERE table_name='levels'")[0][0] >= 1, True,
        )
        # Once consumable, import applies and push proceeds.
        self.fake.fail_levels_select = False
        self.ns["sync_progress_to_turso"]()
        self.assertEqual(
            self.local("SELECT xp, level FROM levels WHERE user_id='22222'")[0],
            (30, 1),
        )


    # ---------------------------------------------------------- dirty sync
    def _dirty(self):
        return self.local(
            "SELECT table_name, k1, k2, k3, deleted, version "
            "FROM progress_sync_dirty ORDER BY table_name, k1, k2, k3")

    def test_dirty_flush_pushes_only_changed_rows_no_remote_read(self):
        conn = sqlite3.connect(self.local_path)
        conn.execute("INSERT INTO levels VALUES ('123','11111',10,2,3,100)")
        conn.execute("INSERT INTO levels VALUES ('123','22222',20,3,4,100)")
        conn.commit(); conn.close()
        # first flush: one-time backfill pushes existing rows
        self.ns["sync_progress_to_turso"]()
        self.assertEqual(
            self.remote("SELECT user_id, xp FROM levels ORDER BY user_id"),
            [("11111", 10), ("22222", 20)],
        )
        self.assertEqual(self._dirty(), [])
        # change one row -> trigger marks only it; flush writes only it,
        # and never SELECTs the progress tables from Turso
        conn = sqlite3.connect(self.local_path)
        conn.execute("UPDATE levels SET xp=99 WHERE user_id='11111'")
        conn.commit(); conn.close()
        self.assertEqual(
            [(r[0], r[2]) for r in self._dirty()], [("levels", "11111")])
        selects = []
        orig_select = self.ns["_turso_select_rows"]
        self.ns["_turso_select_rows"] = (
            lambda sql, args=None: selects.append(sql) or orig_select(sql, args))
        try:
            self.ns["sync_progress_to_turso"]()
        finally:
            self.ns["_turso_select_rows"] = orig_select
        self.assertFalse(any("FROM levels" in q or "FROM streaks" in q
                             for q in selects), selects)
        self.assertEqual(
            self.remote("SELECT xp FROM levels WHERE user_id='11111'"), [(99,)])
        self.assertEqual(self._dirty(), [])
        # idle flush: zero remote calls
        calls = []
        self.ns["_turso_select_rows"] = lambda *a, **k: calls.append(a)
        orig_exec = self.ns["turso_execute"]
        self.ns["turso_execute"] = lambda *a, **k: calls.append(a)
        try:
            self.ns["sync_progress_to_turso"]()
        finally:
            self.ns["_turso_select_rows"] = orig_select
            self.ns["turso_execute"] = orig_exec
        self.assertEqual(calls, [])

    def test_dirty_delete_and_failure_retention(self):
        conn = sqlite3.connect(self.local_path)
        conn.execute("INSERT INTO levels VALUES ('123','11111',10,2,3,100)")
        conn.commit(); conn.close()
        self.ns["sync_progress_to_turso"]()
        self.assertEqual(len(self.remote("SELECT * FROM levels")), 1)
        # delete locally -> dirty deleted=1 -> flush deletes remote row
        conn = sqlite3.connect(self.local_path)
        conn.execute("DELETE FROM levels WHERE user_id='11111'")
        conn.commit(); conn.close()
        self.assertEqual(self._dirty()[0][4], 1)
        self.ns["sync_progress_to_turso"]()
        self.assertEqual(self.remote("SELECT * FROM levels"), [])
        self.assertEqual(self._dirty(), [])
        # write failure (turso_execute -> None) keeps the dirty row for retry
        conn = sqlite3.connect(self.local_path)
        conn.execute("INSERT INTO levels VALUES ('123','33333',1,1,0,100)")
        conn.commit(); conn.close()
        orig_exec = self.ns["turso_execute"]
        self.ns["turso_execute"] = lambda *a, **k: None
        try:
            self.ns["sync_progress_to_turso"]()
        finally:
            self.ns["turso_execute"] = orig_exec
        self.assertEqual(len(self._dirty()), 1)
        self.ns["sync_progress_to_turso"]()
        self.assertEqual(self._dirty(), [])
        self.assertEqual(
            self.remote("SELECT user_id FROM levels"), [("33333",)])

    def test_dirty_coalesce_and_redirty_during_flush(self):
        conn = sqlite3.connect(self.local_path)
        conn.execute("INSERT INTO streaks_data VALUES "
                     "('123','11111',1,1,5,'2026-12-21','2026-12-21')")
        conn.commit(); conn.close()
        self.ns["sync_progress_to_turso"]()  # backfill + flush
        # many updates coalesce into one dirty row with bumped version
        conn = sqlite3.connect(self.local_path)
        for i in range(5):
            conn.execute("UPDATE streaks_data SET messages_today=? "
                         "WHERE user_id='11111'", (10 + i,))
        conn.commit(); conn.close()
        dirty = self._dirty()
        self.assertEqual(len(dirty), 1)
        self.assertGreaterEqual(dirty[0][5], 5)
        # row changes again DURING flush push -> version mismatch keeps dirty
        orig_exec = self.ns["turso_execute"]
        def exec_and_redirty(sql, args=None):
            if "streaks_data" in sql:
                c = sqlite3.connect(self.local_path)
                c.execute("UPDATE streaks_data SET messages_today=999 "
                          "WHERE user_id='11111'")
                c.commit(); c.close()
            return orig_exec(sql, args)
        self.ns["turso_execute"] = exec_and_redirty
        try:
            self.ns["sync_progress_to_turso"]()
        finally:
            self.ns["turso_execute"] = orig_exec
        self.assertEqual(len(self._dirty()), 1)
        self.ns["sync_progress_to_turso"]()
        self.assertEqual(self._dirty(), [])
        self.assertEqual(
            self.remote("SELECT messages_today FROM streaks_data"), [(999,)])

    def test_counting_dirty_flush(self):
        # counting row exists from setUp; backfill marks it, flush pushes it
        self.ns["sync_progress_to_turso"]()
        self.assertEqual(
            self.remote("SELECT current_count FROM counting_settings "
                        "WHERE guild_id='123'"), [(42,)])
        conn = sqlite3.connect(self.local_path)
        conn.execute("UPDATE counting_settings SET current_count=43, "
                     "last_user_id='88888' WHERE guild_id='123'")
        conn.commit(); conn.close()
        self.assertEqual(
            [(r[0], r[1]) for r in self._dirty()],
            [("counting_settings", "123")])
        self.ns["sync_progress_to_turso"]()
        self.assertEqual(
            self.remote("SELECT current_count, last_user_id "
                        "FROM counting_settings WHERE guild_id='123'"),
            [(43, "88888")])
        self.assertEqual(self._dirty(), [])

    def test_progress_sync_paused_is_noop_when_flag_false(self):
        # 旗標 False 時，進度同步相關函式必須是 no-op：不碰遠端、不碰本地
        # （main.py 預設 True，False 是緊急煞車）。
        calls = []

        orig_select = self.ns["_turso_select_rows"]
        orig_exec = self.ns["turso_execute"]

        def rec_select(*a, **k):
            calls.append(("select", a))
            return orig_select(*a, **k)

        def rec_exec(*a, **k):
            calls.append(("execute", a))
            return orig_exec(*a, **k)

        self.ns["_turso_select_rows"] = rec_select
        self.ns["turso_execute"] = rec_exec
        self.ns["PROGRESS_SYNC_TO_TURSO"] = False
        try:
            before_local = self.local("SELECT COUNT(*) FROM levels")[0][0]
            self.ns["sync_progress_to_turso"]()
            # 暫停擋在排程入口；push_counting_settings_to_turso 本身不擋，
            # 設定 push（include_settings）與 reset 套用後回推歸零要用它。
            self.ns["schedule_progress_sync"]()
            self.ns["schedule_counting_progress_push"]("123")
            # 沒有任何遠端呼叫
            self.assertEqual(calls, [])
            self.assertEqual(
                self.local("SELECT COUNT(*) FROM levels")[0][0], before_local
            )
        finally:
            self.ns["_turso_select_rows"] = orig_select
            self.ns["turso_execute"] = orig_exec
            self.ns["PROGRESS_SYNC_TO_TURSO"] = True


if __name__ == "__main__":
    unittest.main(verbosity=2)
