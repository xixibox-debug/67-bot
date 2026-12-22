"""Customize Profile Server Coin tests (OSLF 2026-12-22).

Extracts the real profile67 payment/renewal + servercoin helpers from
main.py (AST) and runs them against a temp local DB / fake Turso.
Fixed 30 Server Coins / 30 days, flow mirrors turn-off-67-Auto-Reply.
Run: python3 tests/test_profile67_coin.py
"""
import ast
import logging
import pathlib
import sqlite3
import tempfile
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = (ROOT / "main.py").read_text(encoding="utf-8")
TREE = ast.parse(SRC)

FUNCS = (
    "servercoin_ensure",
    "servercoin_total",
    "servercoin_is_unlimited",
    "servercoin_display",
    "servercoin_deduct",
    "_renew_expired_profile67",
    "_process_profile67_payment",
)
nodes = [n for n in TREE.body if isinstance(n, ast.FunctionDef) and n.name in FUNCS]
assert {n.name for n in nodes} == set(FUNCS), {n.name for n in nodes}


class Profile67Coin(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = str(pathlib.Path(self.tmp.name) / "bot.db")
        conn = sqlite3.connect(self.db)
        conn.executescript(
            """
            CREATE TABLE paid_features (guild_id TEXT, feature TEXT,
              expires_at INTEGER DEFAULT 0, PRIMARY KEY (guild_id, feature));
            CREATE TABLE servercoin_pool (guild_id TEXT PRIMARY KEY,
              coins INTEGER DEFAULT 0, unlimited INTEGER DEFAULT 0);
            CREATE TABLE economy (guild_id TEXT, user_id TEXT, server_coins INTEGER DEFAULT 0);
            CREATE TABLE coin_payments (id INTEGER PRIMARY KEY AUTOINCREMENT,
              guild_id TEXT, kind TEXT, amount INTEGER DEFAULT 0,
              status TEXT DEFAULT 'pending', note TEXT DEFAULT '',
              created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0);
            """
        )
        conn.commit(); conn.close()
        self.turso_calls = []

        def turso_execute(sql, args=()):
            self.turso_calls.append((sql, list(args)))
            # apply to the same temp DB so writebacks are observable
            c = sqlite3.connect(self.db)
            c.execute(sql, list(args)); c.commit(); c.close()

        ns = {
            "sqlite3": sqlite3, "time": time, "DB_PATH": self.db,
            "db_connect": lambda: sqlite3.connect(self.db),
            "turso_execute": turso_execute,
            "logger": logging.getLogger("t"),
            "PROFILE67_KIND": "profile67",
            "PROFILE67_FEATURE": "67profile",
            "PROFILE67_PRICE": 30,
        }
        exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), ns)
        self.ns = ns

    def tearDown(self):
        self.tmp.cleanup()

    def q(self, sql, args=()):
        c = sqlite3.connect(self.db); r = c.execute(sql, args).fetchall(); c.close(); return r

    def seed(self, coins=0, unlimited=0, expires=None, gid="g1"):
        c = sqlite3.connect(self.db)
        c.execute("INSERT INTO servercoin_pool VALUES (?,?,?)", (gid, coins, unlimited))
        if expires is not None:
            c.execute("INSERT INTO paid_features VALUES (?,?,?)", (gid, "67profile", expires))
        c.execute(
            "INSERT INTO coin_payments (guild_id,kind,amount,status) VALUES (?,?,30,'pending')",
            (gid, "profile67"),
        )
        pid = c.execute("SELECT last_insert_rowid()").fetchone()[0]
        c.commit(); c.close(); return pid

    def test_constants_in_source(self):
        self.assertIn('PROFILE67_PRICE = 30', SRC)
        self.assertIn('PROFILE67_KIND = "profile67"', SRC)
        self.assertIn('PROFILE67_FEATURE = "67profile"', SRC)

    def test_pay_30_unlocks_30_days(self):
        pid = self.seed(coins=100)
        self.ns["_process_profile67_payment"](pid, "g1")
        self.assertEqual(self.q("SELECT coins FROM servercoin_pool")[0][0], 70)
        exp = self.q("SELECT expires_at FROM paid_features")[0][0]
        self.assertAlmostEqual(exp, int(time.time()) + 30 * 86400, delta=5)
        self.assertEqual(
            self.q("SELECT status, amount FROM coin_payments WHERE id=?", (pid,))[0],
            ("paid", 30),
        )

    def test_insufficient_no_unlock_no_deduct(self):
        pid = self.seed(coins=29)
        self.ns["_process_profile67_payment"](pid, "g1")
        self.assertEqual(self.q("SELECT coins FROM servercoin_pool")[0][0], 29)
        self.assertEqual(self.q("SELECT COUNT(*) FROM paid_features")[0][0], 0)
        self.assertEqual(
            self.q("SELECT status FROM coin_payments WHERE id=?", (pid,))[0][0],
            "insufficient",
        )

    def test_already_paid_permanent_no_charge(self):
        pid = self.seed(coins=100, expires=0)
        self.ns["_process_profile67_payment"](pid, "g1")
        self.assertEqual(self.q("SELECT coins FROM servercoin_pool")[0][0], 100)
        self.assertEqual(self.q("SELECT expires_at FROM paid_features")[0][0], 0)
        self.assertEqual(
            self.q("SELECT status, amount FROM coin_payments WHERE id=?", (pid,))[0],
            ("paid", 0),
        )

    def test_already_paid_active_period_no_charge(self):
        pid = self.seed(coins=100, expires=int(time.time()) + 86400)
        self.ns["_process_profile67_payment"](pid, "g1")
        self.assertEqual(self.q("SELECT coins FROM servercoin_pool")[0][0], 100)

    def test_unlimited_free_unlock(self):
        pid = self.seed(coins=0, unlimited=1)
        self.ns["_process_profile67_payment"](pid, "g1")
        self.assertGreater(self.q("SELECT expires_at FROM paid_features")[0][0], int(time.time()))
        self.assertEqual(
            self.q("SELECT status, note FROM coin_payments WHERE id=?", (pid,))[0],
            ("paid", "unlimited"),
        )

    def test_expired_row_can_rebuy(self):
        pid = self.seed(coins=30, expires=int(time.time()) - 10)
        self.ns["_process_profile67_payment"](pid, "g1")
        self.assertEqual(self.q("SELECT coins FROM servercoin_pool")[0][0], 0)
        self.assertGreater(self.q("SELECT expires_at FROM paid_features")[0][0], int(time.time()))

    def test_renew_deducts_and_extends(self):
        old = int(time.time()) - 3600
        self.seed(coins=50, expires=old)
        self.ns["_renew_expired_profile67"]()
        self.assertEqual(self.q("SELECT coins FROM servercoin_pool")[0][0], 20)
        self.assertAlmostEqual(
            self.q("SELECT expires_at FROM paid_features")[0][0],
            int(time.time()) + 30 * 86400, delta=5,
        )

    def test_renew_insufficient_locks(self):
        self.seed(coins=10, expires=int(time.time()) - 3600)
        self.ns["_renew_expired_profile67"]()
        self.assertEqual(self.q("SELECT coins FROM servercoin_pool")[0][0], 10)
        self.assertEqual(self.q("SELECT COUNT(*) FROM paid_features")[0][0], 0)

    def test_renew_never_touches_permanent(self):
        self.seed(coins=0, expires=0)
        self.ns["_renew_expired_profile67"]()
        self.assertEqual(self.q("SELECT expires_at FROM paid_features")[0][0], 0)

    def test_deduct_atomic_insufficient(self):
        self.seed(coins=29)
        self.assertFalse(self.ns["servercoin_deduct"]("g1", 30))
        self.assertEqual(self.q("SELECT coins FROM servercoin_pool")[0][0], 29)
        self.assertTrue(self.ns["servercoin_deduct"]("g1", 29))
        self.assertEqual(self.q("SELECT coins FROM servercoin_pool")[0][0], 0)


class SiteWiring(unittest.TestCase):
    def test_profile_api_unlock_queue(self):
        js = (ROOT / "site/functions/api/profile.js").read_text(encoding="utf-8")
        self.assertIn("PROFILE67_PRICE = 30", js)
        self.assertIn("unlock_request", js)
        self.assertIn("'profile67'", js)
        self.assertIn("coin_payments", js)
        # pending dedupe + already-paid guard
        self.assertIn("status = 'pending'", js)
        self.assertIn("already_paid", js)

    def test_profile_page_pay_modal_both_tabs(self):
        html = (ROOT / "site/guild-profile.html").read_text(encoding="utf-8")
        app = (ROOT / "site/guild-profile-app.js").read_text(encoding="utf-8")
        # shared locked banner above tabs = entry reachable from both tabs
        self.assertLess(html.index('id="lockedBanner"'), html.index('class="tabs-bar"'))
        self.assertIn('id="btnUnlock"', html)
        self.assertIn('id="payModal"', html)
        self.assertIn("Unlock · 30 Server Coins / month", html)
        self.assertIn("unlock_request: 1", app)
        self.assertIn("openPayModal", app)
        # unpaid Other settings greyed like Bot Profile card, click opens pay modal
        self.assertIn('id="otherStack"', html)
        self.assertIn(".other-stack.is-locked{opacity:.42;filter:grayscale(1)", html)
        self.assertIn('otherStack.classList.toggle("is-locked", !paid)', app)


if __name__ == "__main__":
    unittest.main()
