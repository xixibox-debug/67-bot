import ast
import asyncio
import json
import re
import sqlite3
import tempfile
import time
import types
import unittest
from pathlib import Path


MAIN = Path(__file__).resolve().parents[1] / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)


class FakeAllowedMentions:
    def __init__(self, *, users=True, roles=True, everyone=True):
        self.users = users
        self.roles = roles
        self.everyone = everyone

    @classmethod
    def none(cls):
        return cls(users=False, roles=False, everyone=False)


class FakeEmbed:
    def __init__(self, title=None, color=None):
        self.title = title
        self.color = color
        self.fields = []

    def add_field(self, *, name, value, inline=False):
        self.fields.append((name, value, inline))


class FakeForbidden(Exception):
    pass


class FakeHTTPException(Exception):
    pass


class FakeResponse:
    def __init__(self):
        self.messages = []
        self.deferred = False
        self.defer_ephemeral = None

    async def send_message(self, content=None, **kwargs):
        self.messages.append((content, kwargs))

    async def defer(self, *, ephemeral=False):
        self.deferred = True
        self.defer_ephemeral = ephemeral


class FakeFollowup:
    def __init__(self):
        self.messages = []

    async def send(self, content=None, **kwargs):
        self.messages.append((content, kwargs))


class FakeWebhook:
    def __init__(self, name="67 Counterfeit", user_id=999, token="tok_abc"):
        self.name = name
        self.user = types.SimpleNamespace(id=user_id) if user_id is not None else None
        self.token = token
        self.sent = []

    async def send(self, **kwargs):
        self.sent.append(kwargs)
        return types.SimpleNamespace(id=123456)


class FakeChannel:
    def __init__(self, cid=500, name="general", *, webhooks=None, manage_webhooks=True, parent=None):
        self.id = cid
        self.name = name
        self.mention = f"<#{cid}>"
        self._webhooks = list(webhooks or [])
        self._manage_webhooks = manage_webhooks
        self.parent = parent
        self.created = []
        self.logged = []

    def permissions_for(self, _member):
        return types.SimpleNamespace(manage_webhooks=self._manage_webhooks)

    async def webhooks(self):
        return list(self._webhooks)

    async def create_webhook(self, *, name, reason=None):
        wh = FakeWebhook(name=name, user_id=999, token="tok_new")
        self._webhooks.append(wh)
        self.created.append((name, reason))
        return wh

    async def send(self, **kwargs):
        self.logged.append(kwargs)
        return types.SimpleNamespace(id=999999)


class FakeThread:
    def __init__(self, parent, cid=600):
        self.id = cid
        self.parent = parent
        self.mention = f"<#{cid}>"


class FakeUnsupportedChannel:
    pass


class FakeAvatar:
    def __init__(self, url):
        self.url = url


class FakeUser:
    def __init__(
        self,
        uid,
        *,
        display_name="Alice",
        name="alice",
        avatar_url="https://cdn.example/a.png",
        roles=None,
    ):
        self.id = uid
        self.display_name = display_name
        self.global_name = display_name
        self.name = name
        self.mention = f"<@{uid}>"
        self.display_avatar = FakeAvatar(avatar_url) if avatar_url else None
        self.roles = [types.SimpleNamespace(id=r) for r in (roles or [])]

    def __str__(self):
        return f"{self.name}#{self.id}"


class FakeGuild:
    def __init__(self, gid=1, members=None, channels=None):
        self.id = gid
        self.me = types.SimpleNamespace(id=999)
        self._members = dict(members or {})
        self._channels = dict(channels or {})

    def get_member(self, uid):
        return self._members.get(uid)

    def get_channel(self, cid):
        return self._channels.get(cid)


class FakeInteraction:
    def __init__(
        self,
        *,
        guild,
        channel,
        invoker,
        mention_everyone=False,
        is_mod=False,
        locale="en-US",
    ):
        self.guild = guild
        self.guild_id = guild.id if guild is not None else None
        self.channel = channel
        self.user = invoker
        self.user.guild_permissions = types.SimpleNamespace(
            mention_everyone=mention_everyone,
            administrator=is_mod,
            manage_guild=is_mod,
            manage_messages=is_mod,
        )
        self.locale = locale
        self.response = FakeResponse()
        self.followup = FakeFollowup()


def _load_counterfeit_namespace(db_path=":memory:"):
    class _NoopDecorator:
        def __call__(self, *args, **kwargs):
            def _wrap(fn):
                return fn
            return _wrap

        def __getattr__(self, _name):
            return self

    class _FakeAppCommands:
        def guild_only(self):
            return lambda fn: fn

        def describe(self, **_kwargs):
            return lambda fn: fn

        def locale_str(self, text, **_kwargs):
            return text

    class _FakeDiscord:
        AllowedMentions = FakeAllowedMentions
        Embed = FakeEmbed
        Forbidden = FakeForbidden
        HTTPException = FakeHTTPException
        Interaction = object
        User = object

    class _FakeBot:
        def __init__(self):
            self.user = types.SimpleNamespace(id=999)
            self.tree = _NoopDecorator()
            self.guilds = {}

        def get_guild(self, gid):
            return self.guilds.get(gid)

    target_assigns = {
        "COUNTERFEIT_WEBHOOK_NAME",
        "COUNTERFEIT_WEBHOOK_MAX_PER_CHANNEL",
        "COUNTERFEIT_MAX_MESSAGE_LEN",
        "_COUNTERFEIT_COOLDOWNS",
    }
    target_funcs = {
        "_manualmsg_allowed_mentions",
        "_is_zh_locale",
        "_counterfeit_parse_id_list",
        "_counterfeit_parse_cooldown_sec",
        "_counterfeit_load_settings",
        "_counterfeit_check_rules",
        "_counterfeit_sanitize_username",
        "_counterfeit_resolve_channel",
        "_counterfeit_get_or_create_webhook",
        "_counterfeit_send_log",
        "counterfeit",
    }
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign):
            names = [t.id for t in node.targets if isinstance(t, ast.Name)]
            if names and names[0] in target_assigns:
                nodes.append(node)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in target_funcs:
            nodes.append(node)

    cached = []

    def _cache_bot_message(msg, text, source, by=None):
        cached.append((msg, text, source, by))

    fake_bot = _FakeBot()
    ns = {
        "re": re,
        "json": json,
        "sqlite3": sqlite3,
        "time": time,
        "DB_PATH": db_path,
        "discord": _FakeDiscord,
        "app_commands": _FakeAppCommands(),
        "bot": fake_bot,
        "_cache_bot_message": _cache_bot_message,
        "Optional": object,
    }
    mod = ast.Module(body=nodes, type_ignores=[])
    exec(compile(mod, "main.py-counterfeit", "exec"), ns)
    ns["_cached"] = cached
    return ns


def _init_temp_db(path: str):
    conn = sqlite3.connect(path)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS feature_toggles (guild_id TEXT, feature TEXT, enabled INTEGER, PRIMARY KEY (guild_id, feature))"
    )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS counterfeit_settings ("
        "guild_id TEXT PRIMARY KEY, access_mode TEXT DEFAULT 'everyone', "
        "allowed_roles TEXT DEFAULT '[]', channel_mode TEXT DEFAULT 'blacklist', "
        "channels TEXT DEFAULT '[]', cooldown TEXT DEFAULT '10s', "
        "protected_roles TEXT DEFAULT '[]', log_channel_id TEXT DEFAULT '')"
    )
    conn.commit()
    conn.close()


class CounterfeitTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
        self.tmp.close()
        _init_temp_db(self.tmp.name)
        self.ns = _load_counterfeit_namespace(self.tmp.name)
        self.bot = self.ns["bot"]
        self.cached = self.ns["_cached"]
        self.counterfeit = self.ns["counterfeit"]

    def tearDown(self):
        Path(self.tmp.name).unlink(missing_ok=True)

    def _set_cfg(self, guild_id="1", enabled=None, **cols):
        conn = sqlite3.connect(self.tmp.name)
        if enabled is not None:
            conn.execute(
                "INSERT OR REPLACE INTO feature_toggles (guild_id, feature, enabled) VALUES (?, 'counterfeit', ?)",
                (str(guild_id), int(enabled)),
            )
        if cols:
            conn.execute(
                "INSERT OR REPLACE INTO counterfeit_settings "
                "(guild_id, access_mode, allowed_roles, channel_mode, channels, cooldown, protected_roles, log_channel_id) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    str(guild_id),
                    cols.get("access_mode", "everyone"),
                    json.dumps(cols.get("allowed_roles", [])),
                    cols.get("channel_mode", "blacklist"),
                    json.dumps(cols.get("channels", [])),
                    cols.get("cooldown", "10s"),
                    json.dumps(cols.get("protected_roles", [])),
                    cols.get("log_channel_id", ""),
                ),
            )
        conn.commit()
        conn.close()

    def test_sanitize_username(self):
        fn = self.ns["_counterfeit_sanitize_username"]
        self.assertEqual(fn(""), "User")
        self.assertEqual(fn("   "), "User")
        self.assertEqual(fn("Alice"), "Alice")
        self.assertEqual(fn("Discord Mod"), "D\u200biscord Mod")
        self.assertEqual(fn("clyde"), "c\u200blyde")
        self.assertEqual(fn("CLYDE & discord"), "C\u200bLYDE & d\u200biscord")
        self.assertEqual(len(fn("a" * 120)), 80)

    def test_cooldown_parser(self):
        fn = self.ns["_counterfeit_parse_cooldown_sec"]
        self.assertEqual(fn("0"), 0)
        self.assertEqual(fn("none"), 0)
        self.assertEqual(fn("off"), 0)
        self.assertEqual(fn("10s"), 10)
        self.assertEqual(fn("2m"), 120)
        self.assertEqual(fn("1h"), 3600)
        self.assertEqual(fn("2d"), 86400)  # capped at 24h
        self.assertEqual(fn("bad"), 10)

    def test_resolve_channel(self):
        fn = self.ns["_counterfeit_resolve_channel"]
        self.assertEqual(fn(None), (None, None))
        ch = FakeChannel()
        self.assertEqual(fn(ch), (ch, None))
        thread = FakeThread(ch)
        self.assertEqual(fn(thread), (ch, thread))
        self.assertEqual(fn(FakeUnsupportedChannel()), (None, None))
        bad_thread = FakeThread(FakeUnsupportedChannel())
        self.assertEqual(fn(bad_thread), (None, None))

    def test_get_or_create_webhook_reuses_and_filters(self):
        fn = self.ns["_counterfeit_get_or_create_webhook"]
        other_name = FakeWebhook(name="Other", user_id=999, token="t1")
        other_owner = FakeWebhook(name="67 Counterfeit", user_id=123, token="t2")
        no_token = FakeWebhook(name="67 Counterfeit", user_id=999, token=None)
        good = FakeWebhook(name="67 Counterfeit", user_id=999, token="t3")

        ch = FakeChannel(webhooks=[other_name, other_owner, no_token, good])
        wh, created = asyncio.run(fn(ch, self.bot.user, reason="test"))
        self.assertIs(wh, good)
        self.assertFalse(created)
        self.assertEqual(ch.created, [])

    def test_get_or_create_webhook_creates_or_hits_limit(self):
        fn = self.ns["_counterfeit_get_or_create_webhook"]
        ch = FakeChannel(webhooks=[])
        wh, created = asyncio.run(fn(ch, self.bot.user, reason="why"))
        self.assertTrue(created)
        self.assertEqual(wh.name, "67 Counterfeit")
        self.assertEqual(ch.created, [("67 Counterfeit", "why")])

        full = FakeChannel(
            webhooks=[FakeWebhook(name=f"w{i}", user_id=111, token="t") for i in range(15)]
        )
        with self.assertRaisesRegex(ValueError, "webhook_limit"):
            asyncio.run(fn(full, self.bot.user, reason="why"))

    def test_counterfeit_reuses_manualmsg_safe_mention_no_perm(self):
        member = FakeUser(42, display_name="Server Nick", name="bob", avatar_url="https://cdn.example/member.png")
        base_user = FakeUser(42, display_name="Global Bob", name="bob", avatar_url="https://cdn.example/global.png")
        invoker = FakeUser(7, display_name="Invoker", name="inv")
        log_ch = FakeChannel(cid=777, name="mod-log")
        guild = FakeGuild(1, members={42: member}, channels={777: log_ch})
        self.bot.guilds[1] = guild
        self._set_cfg("1", enabled=1, cooldown="0", log_channel_id="777")
        ch = FakeChannel()
        inter = FakeInteraction(guild=guild, channel=ch, invoker=invoker, mention_everyone=False)

        asyncio.run(self.counterfeit(inter, base_user, "@everyone look!"))

        self.assertTrue(inter.response.deferred)
        self.assertTrue(inter.response.defer_ephemeral)
        payload = ch._webhooks[0].sent[0]
        self.assertEqual(payload["content"], "@everyone look!")
        self.assertEqual(payload["username"], "Server Nick")
        self.assertEqual(payload["avatar_url"], "https://cdn.example/member.png")
        self.assertTrue(payload["allowed_mentions"].users)
        self.assertTrue(payload["allowed_mentions"].roles)
        self.assertFalse(payload["allowed_mentions"].everyone)
        self.assertEqual(self.cached[0][2], "counterfeit")
        # Log channel received audit embed with AllowedMentions.none()
        self.assertEqual(len(log_ch.logged), 1)
        self.assertFalse(log_ch.logged[0]["allowed_mentions"].everyone)
        self.assertEqual(log_ch.logged[0]["embed"].title, "Counterfeit Used")

    def test_counterfeit_allows_everyone_with_permission(self):
        target = FakeUser(42, display_name="Discord User", name="du")
        invoker = FakeUser(7, display_name="Mod", name="mod")
        guild = FakeGuild(1, members={42: target})
        self.bot.guilds[1] = guild
        ch = FakeChannel()
        inter = FakeInteraction(guild=guild, channel=ch, invoker=invoker, mention_everyone=True, is_mod=True, locale="zh-TW")

        asyncio.run(self.counterfeit(inter, target, "@here hi"))

        payload = ch._webhooks[0].sent[0]
        self.assertTrue(payload["allowed_mentions"].everyone)
        self.assertEqual(payload["username"], "D\u200biscord User")
        self.assertIn("Discord User", inter.followup.messages[0][0])
        self.assertNotIn("\u200b", inter.followup.messages[0][0])

    def test_dashboard_rules_enforced(self):
        target = FakeUser(42, display_name="Owner", roles=[901])
        invoker = FakeUser(7, display_name="User", roles=[100])
        guild = FakeGuild(1, members={42: target})
        self.bot.guilds[1] = guild

        # Disabled feature toggle
        self._set_cfg("1", enabled=0)
        inter = FakeInteraction(guild=guild, channel=FakeChannel(cid=500), invoker=invoker)
        asyncio.run(self.counterfeit(inter, target, "hi"))
        self.assertIn("disabled", inter.response.messages[0][0].lower())

        # Moderators only
        self._set_cfg("1", enabled=1, access_mode="moderators")
        inter = FakeInteraction(guild=guild, channel=FakeChannel(cid=500), invoker=invoker)
        asyncio.run(self.counterfeit(inter, target, "hi"))
        self.assertIn("moderators", inter.response.messages[0][0].lower())

        # Allowed roles mismatch
        self._set_cfg("1", enabled=1, access_mode="roles", allowed_roles=["555"])
        inter = FakeInteraction(guild=guild, channel=FakeChannel(cid=500), invoker=invoker)
        asyncio.run(self.counterfeit(inter, target, "hi"))
        self.assertIn("role", inter.response.messages[0][0].lower())

        # Channel blacklist (thread parent matched)
        self._set_cfg("1", enabled=1, channel_mode="blacklist", channels=["500"])
        parent = FakeChannel(cid=500)
        thread = FakeThread(parent, cid=600)
        inter = FakeInteraction(guild=guild, channel=thread, invoker=invoker)
        asyncio.run(self.counterfeit(inter, target, "hi"))
        self.assertIn("disabled in this channel", inter.response.messages[0][0].lower())

        # Channel whitelist
        self._set_cfg("1", enabled=1, channel_mode="whitelist", channels=["888"])
        inter = FakeInteraction(guild=guild, channel=FakeChannel(cid=500), invoker=invoker)
        asyncio.run(self.counterfeit(inter, target, "hi"))
        self.assertIn("not allowed in this channel", inter.response.messages[0][0].lower())

        # Protected role
        self._set_cfg("1", enabled=1, protected_roles=["901"])
        inter = FakeInteraction(guild=guild, channel=FakeChannel(cid=500), invoker=invoker)
        asyncio.run(self.counterfeit(inter, target, "hi"))
        self.assertIn("protected role", inter.response.messages[0][0].lower())

        # Cooldown enforced for non-mod
        self._set_cfg("1", enabled=1, cooldown="30s")
        normal_target = FakeUser(43, display_name="Bob")
        guild._members[43] = normal_target
        ch = FakeChannel(cid=500)
        inter1 = FakeInteraction(guild=guild, channel=ch, invoker=invoker)
        asyncio.run(self.counterfeit(inter1, normal_target, "first"))
        self.assertEqual(len(ch._webhooks[0].sent), 1)
        inter2 = FakeInteraction(guild=guild, channel=ch, invoker=invoker)
        asyncio.run(self.counterfeit(inter2, normal_target, "second"))
        self.assertIn("cooldown", inter2.response.messages[0][0].lower())

    def test_counterfeit_thread_and_error_guards(self):
        target = FakeUser(42, display_name="Alice")
        invoker = FakeUser(7, display_name="Bob")
        guild = FakeGuild(1, members={42: target})
        self.bot.guilds[1] = guild
        self._set_cfg("1", enabled=1, cooldown="0")

        parent = FakeChannel()
        thread = FakeThread(parent)
        inter = FakeInteraction(guild=guild, channel=thread, invoker=invoker)
        asyncio.run(self.counterfeit(inter, target, "in thread"))
        self.assertIs(parent._webhooks[0].sent[0]["thread"], thread)

        no_perm_ch = FakeChannel(manage_webhooks=False)
        inter = FakeInteraction(guild=guild, channel=no_perm_ch, invoker=invoker, locale="zh-TW")
        asyncio.run(self.counterfeit(inter, target, "hi"))
        self.assertIn("管理 Webhook", inter.response.messages[0][0])

        inter = FakeInteraction(guild=guild, channel=FakeChannel(), invoker=invoker)
        asyncio.run(self.counterfeit(inter, target, "   "))
        self.assertIn("empty", inter.response.messages[0][0])

        inter = FakeInteraction(guild=guild, channel=FakeChannel(), invoker=invoker)
        asyncio.run(self.counterfeit(inter, target, "x" * 2001))
        self.assertIn("2000", inter.response.messages[0][0])

        inter = FakeInteraction(guild=guild, channel=FakeUnsupportedChannel(), invoker=invoker)
        asyncio.run(self.counterfeit(inter, target, "hi"))
        self.assertIn("does not support webhooks", inter.response.messages[0][0])

        inter = FakeInteraction(guild=None, channel=FakeChannel(), invoker=invoker)
        asyncio.run(self.counterfeit(inter, target, "hi"))
        self.assertIn("server", inter.response.messages[0][0])

        full_ch = FakeChannel(
            webhooks=[FakeWebhook(name=f"w{i}", user_id=111, token="t") for i in range(15)]
        )
        inter = FakeInteraction(guild=guild, channel=full_ch, invoker=invoker)
        asyncio.run(self.counterfeit(inter, target, "hi"))
        self.assertIn("15", inter.followup.messages[0][0])

        bad_wh = FakeWebhook()

        async def _raise_forbidden(**_kw):
            raise FakeForbidden("nope")

        bad_wh.send = _raise_forbidden
        inter = FakeInteraction(guild=guild, channel=FakeChannel(webhooks=[bad_wh]), invoker=invoker)
        asyncio.run(self.counterfeit(inter, target, "hi"))
        self.assertIn("permissions", inter.followup.messages[0][0])

        err_wh = FakeWebhook()

        async def _raise_http(**_kw):
            raise FakeHTTPException("bad gateway")

        err_wh.send = _raise_http
        inter = FakeInteraction(guild=guild, channel=FakeChannel(webhooks=[err_wh]), invoker=invoker)
        asyncio.run(self.counterfeit(inter, target, "hi"))
        self.assertIn("bad gateway", inter.followup.messages[0][0])

    def test_ast_contract(self):
        fn = next(
            n for n in TREE.body if isinstance(n, ast.AsyncFunctionDef) and n.name == "counterfeit"
        )
        decos = [ast.unparse(d) for d in fn.decorator_list]
        self.assertTrue(any("guild_only" in d for d in decos))
        self.assertFalse(any("description_localizations=" in d for d in decos))
        body = ast.unparse(fn)
        self.assertIn("_manualmsg_allowed_mentions(interaction, message)", body)
        self.assertIn("counterfeit_settings", SRC)
        self.assertIn('"counterfeit": ("feature_toggles", "counterfeit_settings")', SRC)


if __name__ == "__main__":
    unittest.main(verbosity=2)
