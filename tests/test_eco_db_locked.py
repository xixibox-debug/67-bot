import ast, asyncio, logging, os, sqlite3, tempfile, threading, time, unittest

SRC = open(os.path.join(os.path.dirname(__file__), "..", "main.py"), encoding="utf-8").read()


def _func_src(name):
    tree = ast.parse(SRC)
    for n in ast.walk(tree):
        if isinstance(n, ast.FunctionDef) and n.name == name:
            return ast.get_source_segment(SRC, n)
    raise AssertionError(name)


class EcoLockedTest(unittest.TestCase):
    def test_retry_and_close(self):
        src = _func_src("eco_save_row")
        self.assertIn("locked", src)
        self.assertIn("finally:", src)
        self.assertIn("conn.close()", src)

    def test_pull_fetches_remote_before_local_write(self):
        for name in ("pull_level_settings_from_turso", "pull_level_from_turso"):
            src = _func_src(name)
            # 最後一個遠端查詢要在開本地連線之前
            remote = max(src.rfind("_turso_query_all"), src.rfind("_turso_select_rows"))
            local = src.find("conn = db_connect()")
            self.assertGreater(local, remote, name)

    def test_save_survives_held_write_lock(self):
        tmp = tempfile.mkdtemp()
        db = os.path.join(tmp, "t.db")
        c = sqlite3.connect(db)
        c.execute("PRAGMA journal_mode=WAL")
        c.execute("CREATE TABLE economy (guild_id TEXT, user_id TEXT, balance INT,"
                  " last_daily TEXT, last_work INT, last_pay INT, last_rob INT,"
                  " server_coins INT, PRIMARY KEY (guild_id, user_id))")
        c.commit(); c.close()

        def db_connect():
            return sqlite3.connect(db, timeout=5.0)

        ns = {"sqlite3": sqlite3, "time": time, "asyncio": asyncio,
              "logger": logging.getLogger("t"), "db_connect": db_connect,
              "turso_enabled": lambda: False, "ECO_BALANCE_MAX": 10**18}
        exec(_func_src("_clamp_eco_amount"), ns)
        exec(_func_src("eco_save_row"), ns)

        holder = sqlite3.connect(db, check_same_thread=False)
        holder.execute("BEGIN IMMEDIATE")
        holder.execute("INSERT INTO economy VALUES ('g','x',1,'',0,0,0,0)")
        threading.Timer(2.5, lambda: (holder.commit(), holder.close())).start()
        ns["eco_save_row"]("g", "u", balance=42)  # 不應炸 locked
        c = sqlite3.connect(db)
        self.assertEqual(c.execute(
            "SELECT balance FROM economy WHERE guild_id='g' AND user_id='u'"
        ).fetchone()[0], 42)
        c.close()


if __name__ == "__main__":
    unittest.main()
