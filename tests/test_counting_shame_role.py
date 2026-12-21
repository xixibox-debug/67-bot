"""Counting shame-role tests (OSLF 2026-12-20).

Extracts the real shame helpers + counting handler + counting Turso
push/pull from main.py (AST) and runs them against fake Discord objects
and a temp local DB / fake Turso (sqlite). No discord.py or network
needed. Run: python3 tests/test_counting_shame_role.py
"""
import ast
import asyncio
import logging
import pathlib
import sqlite3
import tempfile
import time
import types
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

FUNCS = (
    "_counting_shame_ensure_local",
    "_counting_shame_holder_get",
    "_counting_shame_holder_set",
    "_counting_shame_holder_clear",
    "_counting_shame_role_usable",
    "_counting_shame_target_ok",
    "_counting_shame_resolve_member",
    "_counting_shame_apply_break",
    "_counting_shame_clear_holder",
    "_counting_shame_schedule_clear",
    "push_counting_settings_to_turso",
    "_progress_dirty_ensure",
    "_progress_dirty_version",
    "_progress_dirty_clear",
    "pull_counting_settings_from_turso",
    "_dashfix_ensure_local",
    "_dashfix_state_get",
    "_dashfix_state_set",
    "_turso_row_get",
    "_as_updated_at",
    "get_counting_lock",
    "_add_reaction_logged",
    "handle_counting_message",
)


class FakeForbidden(Exception):
    pass


class FakeNotFound(Exception):
    pass


class FakeHTTPException(Exception):
    pass


class FakeRole:
    def __init__(self, rid, position=1, managed=False, name="shame"):
        self.id = rid
        self.position = position
        self.managed = managed
        self.name = name


class FakeMember:
    def __init__(self, uid, guild, bot=False, manage_roles=True, top_position=10):
        self.id = uid
        self.guild = guild
        self.bot = bot
        self.roles = []
        self.add_calls = []
        self.remove_calls = []
        self.timeout_calls = []
        self.mention = f"<@{uid}>"
        self.guild_permissions = types.SimpleNamespace(
            administrator=False, manage_roles=manage_roles
        )
        self.top_role = FakeRole(999000 + uid, position=top_position, name="top")

    async def add_roles(self, role, reason=None):
        self.add_calls.append(role.id)
        if role not in self.roles:
            self.roles.append(role)

    async def remove_roles(self, role, reason=None):
        self.remove_calls.append(role.id)
        if role in self.roles:
            self.roles.remove(role)

    async def timeout(self, delta, reason=None):
        self.timeout_calls.append(delta)


class FakeGuild:
    def __init__(self, gid=123, owner_id=1):
        self.id = gid
        self.owner_id = owner_id
        self.name = "TestGuild"
        self.members = {}
        self.roles = {}
        self.me = FakeMember(999, self, bot=True)

    def get_role(self, rid):
        return self.roles.get(int(rid))

    def get_member(self, uid):
        return self.members.get(int(uid))

    async def fetch_member(self, uid):
        member = self.members.get(int(uid))
        if member is None:
            raise FakeNotFound("left")
        return member


class FakeChannel:
    def __init__(self, cid=55555):
        self.id = cid
        self.sent = []

    async def send(self, text):
        self.sent.append(text)

    async def history(self, limit=8, before=None):
        if False:
            yield None


class FakeMessage:
    def __init__(self, guild, author, content, channel):
        self.guild = guild
        self.author = author
        self.content = content
        self.channel = channel
        self.id = 424242
        self.reactions = []

    async def add_reaction(self, emoji):
        self.reactions.append(emoji)

    async def delete(self):
        pass


class FakeTurso:
    def __init__(self):
        self.conn = sqlite3.connect(":memory:")
        self.conn.executescript(
            """
            CREATE TABLE counting_settings (
                guild_id TEXT PRIMARY KEY, channel_id TEXT,
                current_count INTEGER DEFAULT 0, last_user_id TEXT,
                mute_duration TEXT DEFAULT '10m',
                reset_requested_at INTEGER DEFAULT 0,
                allow_positive INTEGER DEFAULT 1,
                allow_negative INTEGER DEFAULT 1,
                shame_role_id TEXT);
            """
        )
        self.conn.commit()

    def select(self, sql, args=None):
        return self.conn.execute(sql, list(args or [])).fetchall()

    def execute(self, sql, args=None):
        self.conn.execute(sql, list(args or []))
        self.conn.commit()
        return True


def build_namespace(local_path, fake):
    def db_connect():
        conn = sqlite3.connect(local_path, timeout=5.0)
        conn.execute("PRAGMA busy_timeout=5000")
        return conn

    discord_stub = types.SimpleNamespace(
        Member=FakeMember,
        Message=FakeMessage,
        Forbidden=FakeForbidden,
        NotFound=FakeNotFound,
        HTTPException=FakeHTTPException,
    )
    ns = {
        "sqlite3": sqlite3,
        "asyncio": asyncio,
        "time": time,
        "logger": logging.getLogger("shame-test"),
        "discord": discord_stub,
        "DB_PATH": local_path,
        "db_connect": db_connect,
        "turso_enabled": lambda: True,
        "_get_turso": lambda: object(),
        "turso_ensure_schema": lambda: None,
        "_turso_select_rows": fake.select,
        "turso_execute": fake.execute,
        "is_feature_enabled": lambda gid, feature: True,
        "schedule_counting_progress_push": lambda gid: None,
        "parse_mute_duration": lambda s: (None, None),
        "_log_suppress_mark": lambda mid: None,
        "counting_locks": {},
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
    nodes = [
        n for n in TREE.body
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name in FUNCS
    ]
    assert {n.name for n in nodes} == set(FUNCS), {n.name for n in nodes}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), ns)
    return ns


class ShameRoleTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.local_path = str(pathlib.Path(self.tmp.name) / "bot.db")
        conn = sqlite3.connect(self.local_path)
        # Old-schema local DB (no shame_role_id, no holder table): self-heal.
        conn.executescript(
            """
            CREATE TABLE counting_settings (
                guild_id TEXT PRIMARY KEY, channel_id TEXT,
                current_count INTEGER DEFAULT 0, last_user_id TEXT,
                mute_duration TEXT DEFAULT '10m',
                allow_positive INTEGER DEFAULT 1,
                allow_negative INTEGER DEFAULT 1);
            INSERT INTO counting_settings VALUES ('123','55555',41,'111','10m',1,1);
            """
        )
        conn.commit()
        conn.close()
        self.fake = FakeTurso()
        self.ns = build_namespace(self.local_path, self.fake)
        self.guild = FakeGuild()
        self.role = FakeRole(88888, position=5)
        self.guild.roles[88888] = self.role
        self.alice = FakeMember(111, self.guild)
        self.bob = FakeMember(222, self.guild)
        self.guild.members = {111: self.alice, 222: self.bob, 999: self.guild.me}

    def tearDown(self):
        self.tmp.cleanup()

    def holder(self):
        conn = sqlite3.connect(self.local_path)
        try:
            self.ns["_counting_shame_ensure_local"](conn)
            return self.ns["_counting_shame_holder_get"](conn, "123")
        finally:
            conn.close()

    def set_shame_setting(self, value):
        conn = sqlite3.connect(self.local_path)
        self.ns["_counting_shame_ensure_local"](conn)
        conn.execute(
            "UPDATE counting_settings SET shame_role_id = ? WHERE guild_id = '123'",
            (value,),
        )
        conn.commit()
        conn.close()

    async def test_break_adds_role_and_persists_holder(self):
        ok = await self.ns["_counting_shame_apply_break"](
            self.guild, self.alice, "88888"
        )
        self.assertTrue(ok)
        self.assertIn(self.role, self.alice.roles)
        # Persisted: a fresh connection (bot restart) still knows the holder.
        self.assertEqual(self.holder(), ("111", "88888"))

    async def test_next_breaker_removes_old_adds_new(self):
        await self.ns["_counting_shame_apply_break"](self.guild, self.alice, "88888")
        ok = await self.ns["_counting_shame_apply_break"](
            self.guild, self.bob, "88888"
        )
        self.assertTrue(ok)
        self.assertNotIn(self.role, self.alice.roles)
        self.assertIn(self.role, self.bob.roles)
        self.assertEqual(self.holder(), ("222", "88888"))

    async def test_same_breaker_twice_is_idempotent(self):
        await self.ns["_counting_shame_apply_break"](self.guild, self.alice, "88888")
        ok = await self.ns["_counting_shame_apply_break"](
            self.guild, self.alice, "88888"
        )
        self.assertTrue(ok)
        self.assertEqual(self.alice.add_calls, [88888])  # not re-added
        self.assertIn(self.role, self.alice.roles)
        self.assertEqual(self.holder(), ("111", "88888"))

    async def test_unconfigured_is_noop(self):
        for value in ("", None, "not-a-role"):
            ok = await self.ns["_counting_shame_apply_break"](
                self.guild, self.alice, value
            )
            self.assertFalse(ok)
        self.assertEqual(self.alice.add_calls, [])
        self.assertIsNone(self.holder())

    async def test_permission_and_hierarchy_failures_skip_safely(self):
        # No manage_roles.
        self.guild.me.guild_permissions.manage_roles = False
        ok = await self.ns["_counting_shame_apply_break"](
            self.guild, self.alice, "88888"
        )
        self.assertFalse(ok)
        self.assertEqual(self.alice.add_calls, [])
        self.assertIsNone(self.holder())
        # Role above the bot's top role.
        self.guild.me.guild_permissions.manage_roles = True
        self.role.position = 99
        ok = await self.ns["_counting_shame_apply_break"](
            self.guild, self.alice, "88888"
        )
        self.assertFalse(ok)
        self.assertEqual(self.alice.add_calls, [])
        # Managed / @everyone roles are unusable.
        self.role.position = 5
        self.role.managed = True
        self.assertFalse(
            await self.ns["_counting_shame_apply_break"](
                self.guild, self.alice, "88888"
            )
        )
        self.role.managed = False
        everyone = FakeRole(123, position=0, name="@everyone")
        self.guild.roles[123] = everyone
        self.assertFalse(
            await self.ns["_counting_shame_apply_break"](self.guild, self.alice, "123")
        )

    async def test_owner_and_bot_breakers_skip_old_holder_keeps_role(self):
        await self.ns["_counting_shame_apply_break"](self.guild, self.alice, "88888")
        owner = FakeMember(1, self.guild)  # guild.owner_id == 1
        self.guild.members[1] = owner
        self.assertFalse(
            await self.ns["_counting_shame_apply_break"](self.guild, owner, "88888")
        )
        other_bot = FakeMember(333, self.guild, bot=True)
        self.assertFalse(
            await self.ns["_counting_shame_apply_break"](
                self.guild, other_bot, "88888"
            )
        )
        self.assertIn(self.role, self.alice.roles)
        self.assertEqual(self.holder(), ("111", "88888"))

    async def test_old_holder_left_guild_transfer_proceeds(self):
        await self.ns["_counting_shame_apply_break"](self.guild, self.alice, "88888")
        del self.guild.members[111]  # alice left
        ok = await self.ns["_counting_shame_apply_break"](
            self.guild, self.bob, "88888"
        )
        self.assertTrue(ok)
        self.assertIn(self.role, self.bob.roles)
        self.assertEqual(self.holder(), ("222", "88888"))

    async def test_config_role_change_removes_old_role_adds_new(self):
        await self.ns["_counting_shame_apply_break"](self.guild, self.alice, "88888")
        new_role = FakeRole(77777, position=4, name="new-shame")
        self.guild.roles[77777] = new_role
        ok = await self.ns["_counting_shame_apply_break"](
            self.guild, self.bob, "77777"
        )
        self.assertTrue(ok)
        self.assertNotIn(self.role, self.alice.roles)
        self.assertIn(new_role, self.bob.roles)
        self.assertEqual(self.holder(), ("222", "77777"))

    async def test_clear_holder_removes_role_and_record(self):
        await self.ns["_counting_shame_apply_break"](self.guild, self.alice, "88888")
        ok = await self.ns["_counting_shame_clear_holder"](self.guild)
        self.assertTrue(ok)
        self.assertNotIn(self.role, self.alice.roles)
        self.assertIsNone(self.holder())
        # Clearing again is a no-op success.
        self.assertTrue(await self.ns["_counting_shame_clear_holder"](self.guild))

    async def test_handler_break_resets_announces_and_transfers(self):
        self.set_shame_setting("88888")
        channel = FakeChannel()
        # current_count=41 by alice(111); bob says 99 -> break.
        msg = FakeMessage(self.guild, self.bob, "99", channel)
        handled = await self.ns["handle_counting_message"](msg)
        self.assertTrue(handled)
        self.assertEqual(msg.reactions, ["❌"])
        self.assertEqual(len(channel.sent), 1)
        self.assertIn("broke the count", channel.sent[0])
        self.assertIn(self.role, self.bob.roles)
        self.assertEqual(self.holder(), ("222", "88888"))
        conn = sqlite3.connect(self.local_path)
        row = conn.execute(
            "SELECT current_count, last_user_id FROM counting_settings"
        ).fetchone()
        conn.close()
        self.assertEqual(row, (0, None))

    async def test_handler_permission_failure_does_not_block_main_flow(self):
        self.set_shame_setting("88888")
        self.guild.me.guild_permissions.manage_roles = False
        channel = FakeChannel()
        msg = FakeMessage(self.guild, self.bob, "99", channel)
        handled = await self.ns["handle_counting_message"](msg)
        self.assertTrue(handled)
        self.assertEqual(msg.reactions, ["❌"])
        self.assertEqual(len(channel.sent), 1)  # announcement still sent
        self.assertNotIn(self.role, self.bob.roles)
        conn = sqlite3.connect(self.local_path)
        row = conn.execute(
            "SELECT current_count FROM counting_settings"
        ).fetchone()
        conn.close()
        self.assertEqual(row, (0,))  # reset still applied

    async def test_handler_unconfigured_no_role(self):
        channel = FakeChannel()
        msg = FakeMessage(self.guild, self.bob, "99", channel)
        self.assertTrue(await self.ns["handle_counting_message"](msg))
        self.assertEqual(self.bob.add_calls, [])
        self.assertIsNone(self.holder())

    def test_push_pull_shame_setting_and_clear_scheduling(self):
        self.set_shame_setting("88888")
        # Settings push carries shame_role_id to Turso.
        self.ns["push_counting_settings_to_turso"]("123", include_settings=True)
        row = self.fake.conn.execute(
            "SELECT shame_role_id FROM counting_settings WHERE guild_id='123'"
        ).fetchone()
        self.assertEqual(row, ("88888",))
        # Progress-only push must not clobber a dashboard-side change.
        self.fake.conn.execute(
            "UPDATE counting_settings SET shame_role_id='' WHERE guild_id='123'"
        )
        self.fake.conn.commit()
        self.ns["push_counting_settings_to_turso"]("123")
        row = self.fake.conn.execute(
            "SELECT shame_role_id FROM counting_settings WHERE guild_id='123'"
        ).fetchone()
        self.assertEqual(row, ("",))
        # Holder exists + dashboard cleared the setting -> pull schedules
        # holder removal and writes the cleared setting locally.
        conn = sqlite3.connect(self.local_path)
        self.ns["_counting_shame_ensure_local"](conn)
        self.ns["_counting_shame_holder_set"](conn, "123", "111", "88888")
        conn.close()
        scheduled = []
        self.ns["_counting_shame_schedule_clear"] = scheduled.append
        self.assertTrue(self.ns["pull_counting_settings_from_turso"]())
        self.assertEqual(scheduled, ["123"])
        conn = sqlite3.connect(self.local_path)
        row = conn.execute(
            "SELECT shame_role_id FROM counting_settings WHERE guild_id='123'"
        ).fetchone()
        conn.close()
        self.assertEqual(row, ("",))


if __name__ == "__main__":
    unittest.main(verbosity=2)
