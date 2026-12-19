"""P0-3 熱路徑階段一測試：WAL 只設一次、db_connect 不跑 journal_mode、
高頻設定讀取 TTL 快取、set 後失效。

AST 抽取 main.py 相關函式，monkeypatch sqlite3.connect 記錄 SQL。
Run: python3 tests/test_db_hotpath.py
"""
import ast
import os
import pathlib
import sqlite3
import tempfile
import time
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
    found = set()
    for n in nodes:
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            found.add(n.name)
        elif isinstance(n, ast.Assign):
            found.add(n.targets[0].id)
        elif isinstance(n, ast.AnnAssign):
            found.add(n.target.id)
    assert found == set(names), (set(names) - found, found)
    g = dict(extra_globals)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), g)
    return g


class RecordingSqlite:
    """包住真 sqlite3，記錄 connect 次數與 execute 的 SQL。"""

    def __init__(self, real):
        self.real = real
        self.connects = 0
        self.sql = []
        self.Connection = real.Connection
        self.OperationalError = real.OperationalError

    def connect(self, *a, **kw):
        self.connects += 1
        conn = self.real.connect(*a, **kw)
        outer = self

        class Wrap:
            def execute(self, sql, *args):
                outer.sql.append(sql)
                return conn.execute(sql, *args)

            def cursor(self):
                cur = conn.cursor()
                outer.sql.append("<cursor>")
                return cur

            def commit(self):
                return conn.commit()

            def close(self):
                return conn.close()

        return Wrap()


class HotpathTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = str(pathlib.Path(self.tmp.name) / "bot.db")
        conn = sqlite3.connect(self.db)
        conn.execute(
            "CREATE TABLE feature_toggles (guild_id TEXT, feature TEXT, "
            "enabled INTEGER, PRIMARY KEY (guild_id, feature))")
        conn.execute("INSERT INTO feature_toggles VALUES ('g1','level',1)")
        conn.commit()
        conn.close()
        self.rec = RecordingSqlite(sqlite3)
        self.g = extract(
            ["_WAL_READY", "_ensure_wal", "db_connect",
             "_TOGGLE_CACHE_TTL", "_toggle_cache",
             "_toggle_cache_get", "_toggle_cache_put", "_toggle_cache_clear",
             "is_feature_enabled", "set_feature_enabled"],
            {"sqlite3": self.rec, "time": time, "DB_PATH": self.db,
             "schedule_settings_sync": lambda gid: None,
             "schedule_level_push": lambda gid: None,
             "schedule_welcome_push": lambda gid: None},
        )

    def tearDown(self):
        self.tmp.cleanup()

    def test_db_connect_never_runs_journal_mode(self):
        for _ in range(3):
            self.g["db_connect"]().close()
        self.assertFalse(
            any("journal_mode" in s for s in self.rec.sql), self.rec.sql)
        self.assertTrue(any("busy_timeout=5000" in s for s in self.rec.sql))

    def test_ensure_wal_once(self):
        self.g["_ensure_wal"]()
        self.g["_ensure_wal"]()
        wal = [s for s in self.rec.sql if "journal_mode=WAL" in s]
        self.assertEqual(len(wal), 1)

    def test_feature_toggle_cached_within_ttl(self):
        self.assertTrue(self.g["is_feature_enabled"]("g1", "level"))
        n = self.rec.connects
        self.assertTrue(self.g["is_feature_enabled"]("g1", "level"))
        self.assertEqual(self.rec.connects, n)  # TTL 內不再開連線

    def test_set_feature_invalidates_cache(self):
        self.assertTrue(self.g["is_feature_enabled"]("g1", "level"))
        self.g["set_feature_enabled"]("g1", "level", False)
        self.assertFalse(self.g["is_feature_enabled"]("g1", "level"))

    def test_journal_mode_only_in_ensure_wal(self):
        # 全檔 journal_mode 只剩 _ensure_wal 一處（init_db 改呼叫它）
        self.assertEqual(SRC.count("PRAGMA journal_mode"), 1)


if __name__ == "__main__":
    unittest.main()
