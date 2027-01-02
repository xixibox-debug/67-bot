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
        self.modal = None

    async def send_message(self, content=None, **kwargs):
        self.messages.append((content, kwargs))

    async def defer(self, *, ephemeral=False):
        self.deferred = True
        self.defer_ephemeral = ephemeral

    async def send_modal(self, modal):
        self.modal = modal


class FakeFollowup:
    def __init__(self):
        self.messages = []

    async def send(self, content=None, **kwargs):
        self.messages.append((content, kwargs))


class FakeWebhook:
    def __init__(self, name="67 Fake", user_id=999, token="tok_abc"):
        self.name = name
        self.user = types.SimpleNamespace(id=user_id) if user_id is not None else None
        self.token = token
        self.sent = []
        self.deleted = False
        self.delete_reason = None

    async def send(self, **kwargs):
        self.sent.append(kwargs)
        return types.SimpleNamespace(id=123456)

    async def delete(self, *, reason=None):
        self.deleted = True
        self.delete_reason = reason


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
    def __init__(self, gid=1, members=None, channels=None, member_count=None):
        self.id = gid
        self.member_count = member_count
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


def _load_fake_namespace(db_path=":memory:"):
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
        TextStyle = types.SimpleNamespace(paragraph=2, short=1)

    class _StubModal:
        def __init__(self, title=None):
            self.title = title
            self.items = []

        def add_item(self, item):
            self.items.append(item)

    class _StubLabel:
        def __init__(self, *, text, component):
            self.text = text
            self.component = component

    class _StubUserSelect:
        def __init__(self, **kwargs):
            self.kwargs = kwargs
            self.values = []

    class _StubTextInput:
        def __init__(self, **kwargs):
            self.kwargs = kwargs
            self.value = ""

    class _StubTextDisplay:
        def __init__(self, content):
            self.content = content

    class _StubContainer:
        def __init__(self, *items, accent_colour=None, accent_color=None):
            self.items = items
            self.accent_colour = accent_colour if accent_colour is not None else accent_color

    class _StubLayoutView:
        def __init__(self, timeout=None):
            self.timeout = timeout
            self.items = []

        def add_item(self, item):
            self.items.append(item)

    class _FakeUI:
        Modal = _StubModal
        Label = _StubLabel
        UserSelect = _StubUserSelect
        TextInput = _StubTextInput
        LayoutView = _StubLayoutView
        Container = _StubContainer
        TextDisplay = _StubTextDisplay

    class _FakeBot:
        def __init__(self):
            self.user = types.SimpleNamespace(id=999)
            self.tree = _NoopDecorator()
            self.guilds = {}

        def get_guild(self, gid):
            return self.guilds.get(gid)

    target_assigns = {
        "FAKE_WEBHOOK_NAME",
        "FAKE_WEBHOOK_MAX_PER_CHANNEL",
        "FAKE_MAX_MESSAGE_LEN",
        "FAKE_MEMBER_LIMIT",
        "_FAKE_COOLDOWNS",
    }
    target_funcs = {
        "_manualmsg_allowed_mentions",
        "_is_zh_locale",
        "_fake_parse_id_list",
        "_fake_parse_cooldown_sec",
        "_fake_load_settings",
        "_fake_member_gate_blocked",
        "_fake_gate_view",
        "_fake_check_rules",
        "_fake_sanitize_username",
        "_fake_resolve_channel",
        "_fake_create_webhook",
        "_fake_execute",
        "_fake_send_log",
        "fake",
    }
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign):
            names = [t.id for t in node.targets if isinstance(t, ast.Name)]
            if names and names[0] in target_assigns:
                nodes.append(node)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in target_funcs:
            nodes.append(node)
        elif isinstance(node, ast.ClassDef) and node.name == "FakeModal":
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
        "ui": _FakeUI,
        "app_commands": _FakeAppCommands(),
        "bot": fake_bot,
        "_cache_bot_message": _cache_bot_message,
        "Optional": object,
    }
    mod = ast.Module(body=nodes, type_ignores=[])
    exec(compile(mod, "main.py-fake", "exec"), ns)
    ns["_cached"] = cached
    return ns


def _init_temp_db(path: str):
    conn = sqlite3.connect(path)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS feature_toggles (guild_id TEXT, feature TEXT, enabled INTEGER, PRIMARY KEY (guild_id, feature))"
    )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS fake_settings ("
        "guild_id TEXT PRIMARY KEY, access_mode TEXT DEFAULT 'everyone', "
        "allowed_roles TEXT DEFAULT '[]', channel_mode TEXT DEFAULT 'blacklist', "
        "channels TEXT DEFAULT '[]', cooldown TEXT DEFAULT '10s', "
        "protected_roles TEXT DEFAULT '[]', log_channel_id TEXT DEFAULT '')"
    )
    conn.commit()
    conn.close()


class FakeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
        self.tmp.close()
        _init_temp_db(self.tmp.name)
        self.ns = _load_fake_namespace(self.tmp.name)
        self.bot = self.ns["bot"]
        self.cached = self.ns["_cached"]
        self.fake = self.ns["fake"]
        self.execute = self.ns["_fake_execute"]

    def tearDown(self):
        Path(self.tmp.name).unlink(missing_ok=True)

    def _set_cfg(self, guild_id="1", enabled=None, **cols):
        conn = sqlite3.connect(self.tmp.name)
        if enabled is not None:
            conn.execute(
                "INSERT OR REPLACE INTO feature_toggles (guild_id, feature, enabled) VALUES (?, 'fake', ?)",
                (str(guild_id), int(enabled)),
            )
        if cols:
            conn.execute(
                "INSERT OR REPLACE INTO fake_settings "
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
        fn = self.ns["_fake_sanitize_username"]
        self.assertEqual(fn(""), "User")
        self.assertEqual(fn("   "), "User")
        self.assertEqual(fn("Alice"), "Alice")
        self.assertEqual(fn("Discord Mod"), "D\u200biscord Mod")
        self.assertEqual(fn("clyde"), "c\u200blyde")
        self.assertEqual(fn("CLYDE & discord"), "C\u200bLYDE & d\u200biscord")
        self.assertEqual(len(fn("a" * 120)), 80)

    def test_cooldown_parser(self):
        fn = self.ns["_fake_parse_cooldown_sec"]
        self.assertEqual(fn("0"), 0)
        self.assertEqual(fn("none"), 0)
        self.assertEqual(fn("off"), 0)
        self.assertEqual(fn("10s"), 10)
        self.assertEqual(fn("2m"), 120)
        self.assertEqual(fn("1h"), 3600)
        self.assertEqual(fn("2d"), 86400)  # capped at 24h
        self.assertEqual(fn("bad"), 10)

    def test_resolve_channel(self):
        fn = self.ns["_fake_resolve_channel"]
        self.assertEqual(fn(None), (None, None))
        ch = FakeChannel()
        self.assertEqual(fn(ch), (ch, None))
        thread = FakeThread(ch)
        self.assertEqual(fn(thread), (ch, thread))
        self.assertEqual(fn(FakeUnsupportedChannel()), (None, None))
        bad_thread = FakeThread(FakeUnsupportedChannel())
        self.assertEqual(fn(bad_thread), (None, None))

    def test_create_webhook_always_fresh_or_hits_limit(self):
        fn = self.ns["_fake_create_webhook"]
        existing = FakeWebhook(name="67 Fake", user_id=999)
        ch = FakeChannel(webhooks=[existing])
        wh = asyncio.run(fn(ch, reason="why"))
        self.assertIsNot(wh, existing)
        self.assertEqual(wh.name, "67 Fake")
        self.assertEqual(ch.created, [("67 Fake", "why")])

        full = FakeChannel(
            webhooks=[FakeWebhook(name=f"w{i}", user_id=111) for i in range(15)]
        )
        with self.assertRaisesRegex(ValueError, "webhook_limit"):
            asyncio.run(fn(full, reason="why"))

    def test_fake_reuses_manualmsg_safe_mention_no_perm(self):
        member = FakeUser(42, display_name="Server Nick", name="bob", avatar_url="https://cdn.example/member.png")
        base_user = FakeUser(42, display_name="Global Bob", name="bob", avatar_url="https://cdn.example/global.png")
        invoker = FakeUser(7, display_name="Invoker", name="inv")
        log_ch = FakeChannel(cid=777, name="mod-log")
        guild = FakeGuild(1, members={42: member}, channels={777: log_ch})
        self.bot.guilds[1] = guild
        self._set_cfg("1", enabled=1, cooldown="0", log_channel_id="777")
        ch = FakeChannel()
        inter = FakeInteraction(guild=guild, channel=ch, invoker=invoker, mention_everyone=False)

        asyncio.run(self.execute(inter, base_user, "@everyone look!"))

        self.assertTrue(inter.response.deferred)
        self.assertTrue(inter.response.defer_ephemeral)
        payload = ch._webhooks[0].sent[0]
        self.assertEqual(payload["content"], "@everyone look!")
        self.assertEqual(payload["username"], "Server Nick")
        self.assertEqual(payload["avatar_url"], "https://cdn.example/member.png")
        self.assertTrue(payload["allowed_mentions"].users)
        self.assertTrue(payload["allowed_mentions"].roles)
        self.assertFalse(payload["allowed_mentions"].everyone)
        self.assertEqual(self.cached[0][2], "fake")
        self.assertTrue(ch._webhooks[0].deleted)
        # Log channel received audit embed with AllowedMentions.none()
        self.assertEqual(len(log_ch.logged), 1)
        self.assertFalse(log_ch.logged[0]["allowed_mentions"].everyone)
        self.assertEqual(log_ch.logged[0]["embed"].title, "Fake Used")

    def test_fake_allows_everyone_with_permission(self):
        target = FakeUser(42, display_name="Discord User", name="du")
        invoker = FakeUser(7, display_name="Mod", name="mod")
        guild = FakeGuild(1, members={42: target})
        self.bot.guilds[1] = guild
        self._set_cfg("1", enabled=1, cooldown="0")
        ch = FakeChannel()
        inter = FakeInteraction(guild=guild, channel=ch, invoker=invoker, mention_everyone=True, is_mod=True, locale="zh-TW")

        asyncio.run(self.execute(inter, target, "@here hi"))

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
        asyncio.run(self.execute(inter, target, "hi"))
        self.assertIn("disabled", inter.response.messages[0][0].lower())

        # Moderators only
        self._set_cfg("1", enabled=1, access_mode="moderators")
        inter = FakeInteraction(guild=guild, channel=FakeChannel(cid=500), invoker=invoker)
        asyncio.run(self.execute(inter, target, "hi"))
        self.assertIn("moderators", inter.response.messages[0][0].lower())

        # Allowed roles mismatch
        self._set_cfg("1", enabled=1, access_mode="roles", allowed_roles=["555"])
        inter = FakeInteraction(guild=guild, channel=FakeChannel(cid=500), invoker=invoker)
        asyncio.run(self.execute(inter, target, "hi"))
        self.assertIn("role", inter.response.messages[0][0].lower())

        # Channel blacklist (thread parent matched)
        self._set_cfg("1", enabled=1, channel_mode="blacklist", channels=["500"])
        parent = FakeChannel(cid=500)
        thread = FakeThread(parent, cid=600)
        inter = FakeInteraction(guild=guild, channel=thread, invoker=invoker)
        asyncio.run(self.execute(inter, target, "hi"))
        self.assertIn("disabled in this channel", inter.response.messages[0][0].lower())

        # Channel whitelist
        self._set_cfg("1", enabled=1, channel_mode="whitelist", channels=["888"])
        inter = FakeInteraction(guild=guild, channel=FakeChannel(cid=500), invoker=invoker)
        asyncio.run(self.execute(inter, target, "hi"))
        self.assertIn("not allowed in this channel", inter.response.messages[0][0].lower())

        # Protected role
        self._set_cfg("1", enabled=1, protected_roles=["901"])
        inter = FakeInteraction(guild=guild, channel=FakeChannel(cid=500), invoker=invoker)
        asyncio.run(self.execute(inter, target, "hi"))
        self.assertIn("protected role", inter.response.messages[0][0].lower())

        # Cooldown enforced for non-mod
        self._set_cfg("1", enabled=1, cooldown="30s")
        normal_target = FakeUser(43, display_name="Bob")
        guild._members[43] = normal_target
        ch = FakeChannel(cid=500)
        inter1 = FakeInteraction(guild=guild, channel=ch, invoker=invoker)
        asyncio.run(self.execute(inter1, normal_target, "first"))
        self.assertEqual(len(ch._webhooks[0].sent), 1)
        inter2 = FakeInteraction(guild=guild, channel=ch, invoker=invoker)
        asyncio.run(self.execute(inter2, normal_target, "second"))
        self.assertIn("cooldown", inter2.response.messages[0][0].lower())

    def test_fake_thread_and_error_guards(self):
        target = FakeUser(42, display_name="Alice")
        invoker = FakeUser(7, display_name="Bob")
        guild = FakeGuild(1, members={42: target})
        self.bot.guilds[1] = guild
        self._set_cfg("1", enabled=1, cooldown="0")

        parent = FakeChannel()
        thread = FakeThread(parent)
        inter = FakeInteraction(guild=guild, channel=thread, invoker=invoker)
        asyncio.run(self.execute(inter, target, "in thread"))
        self.assertIs(parent._webhooks[0].sent[0]["thread"], thread)

        no_perm_ch = FakeChannel(manage_webhooks=False)
        inter = FakeInteraction(guild=guild, channel=no_perm_ch, invoker=invoker, locale="zh-TW")
        asyncio.run(self.execute(inter, target, "hi"))
        self.assertIn("管理 Webhook", inter.response.messages[0][0])

        inter = FakeInteraction(guild=guild, channel=FakeChannel(), invoker=invoker)
        asyncio.run(self.execute(inter, target, "   "))
        self.assertIn("empty", inter.response.messages[0][0])

        inter = FakeInteraction(guild=guild, channel=FakeChannel(), invoker=invoker)
        asyncio.run(self.execute(inter, target, "x" * 2001))
        self.assertIn("2000", inter.response.messages[0][0])

        inter = FakeInteraction(guild=guild, channel=FakeUnsupportedChannel(), invoker=invoker)
        asyncio.run(self.execute(inter, target, "hi"))
        self.assertIn("does not support webhooks", inter.response.messages[0][0])

        inter = FakeInteraction(guild=None, channel=FakeChannel(), invoker=invoker)
        asyncio.run(self.execute(inter, target, "hi"))
        self.assertIn("server", inter.response.messages[0][0])

        full_ch = FakeChannel(
            webhooks=[FakeWebhook(name=f"w{i}", user_id=111, token="t") for i in range(15)]
        )
        inter = FakeInteraction(guild=guild, channel=full_ch, invoker=invoker)
        asyncio.run(self.execute(inter, target, "hi"))
        self.assertIn("15", inter.followup.messages[0][0])

        bad_wh = FakeWebhook()

        async def _raise_forbidden(**_kw):
            raise FakeForbidden("nope")

        bad_wh.send = _raise_forbidden
        bad_ch = FakeChannel()

        async def _create_bad(*, name, reason=None):
            bad_ch._webhooks.append(bad_wh)
            return bad_wh

        bad_ch.create_webhook = _create_bad
        inter = FakeInteraction(guild=guild, channel=bad_ch, invoker=invoker)
        asyncio.run(self.execute(inter, target, "hi"))
        self.assertIn("permissions", inter.followup.messages[0][0])
        self.assertTrue(bad_wh.deleted)

        err_wh = FakeWebhook()

        async def _raise_http(**_kw):
            raise FakeHTTPException("bad gateway")

        err_wh.send = _raise_http
        err_ch = FakeChannel()

        async def _create_err(*, name, reason=None):
            err_ch._webhooks.append(err_wh)
            return err_wh

        err_ch.create_webhook = _create_err
        inter = FakeInteraction(guild=guild, channel=err_ch, invoker=invoker)
        asyncio.run(self.execute(inter, target, "hi"))
        self.assertIn("bad gateway", inter.followup.messages[0][0])
        self.assertTrue(err_wh.deleted)

    def test_fake_command_opens_form_and_submit_sends_then_deletes_webhook(self):
        member = FakeUser(42, display_name="Server Nick", name="bob", avatar_url="https://cdn.example/member.png")
        invoker = FakeUser(7, display_name="Invoker", name="inv")
        guild = FakeGuild(1, members={42: member})
        self.bot.guilds[1] = guild
        self._set_cfg("1", enabled=1, cooldown="0")
        ch = FakeChannel()
        inter = FakeInteraction(guild=guild, channel=ch, invoker=invoker, locale="zh-TW")

        asyncio.run(self.fake(inter))

        modal = inter.response.modal
        self.assertIsNotNone(modal)
        self.assertEqual(modal.target_select.text, "要仿冒的使用者")
        self.assertTrue(modal.target_select.component.kwargs["required"])
        self.assertEqual(modal.message_input.text, "訊息內容")
        self.assertEqual(modal.message_input.component.kwargs["max_length"], 2000)

        modal.target_select.component.values = [member]
        modal.message_input.component.value = "hello from form"
        submit = FakeInteraction(guild=guild, channel=ch, invoker=invoker, locale="zh-TW")
        asyncio.run(modal.on_submit(submit))

        payload = ch._webhooks[0].sent[0]
        self.assertEqual(payload["content"], "hello from form")
        self.assertEqual(payload["username"], "Server Nick")
        self.assertEqual(payload["avatar_url"], "https://cdn.example/member.png")
        self.assertTrue(ch._webhooks[0].deleted)

    def test_fake_command_prechecks_before_form(self):
        invoker = FakeUser(7, display_name="Invoker", name="inv")
        guild = FakeGuild(1, members={})
        self.bot.guilds[1] = guild
        self._set_cfg("1", enabled=0)
        inter = FakeInteraction(guild=guild, channel=FakeChannel(), invoker=invoker)
        asyncio.run(self.fake(inter))
        self.assertIsNone(inter.response.modal)
        self.assertIn("disabled", inter.response.messages[0][0].lower())

    def test_default_disabled_when_unset(self):
        self.assertFalse(self.ns["_fake_load_settings"]("1")["enabled"])
        invoker = FakeUser(7, display_name="Invoker", name="inv")
        guild = FakeGuild(1, members={}, member_count=100)
        self.bot.guilds[1] = guild
        inter = FakeInteraction(guild=guild, channel=FakeChannel(), invoker=invoker)
        asyncio.run(self.fake(inter))
        self.assertIsNone(inter.response.modal)
        self.assertIn("disabled", inter.response.messages[0][0].lower())

    def test_member_gate_blocks_2000_plus_public_red_card(self):
        invoker = FakeUser(7, display_name="Invoker", name="inv")
        target = FakeUser(42, display_name="Alice")
        for count in (2000, 5000):
            guild = FakeGuild(1, members={42: target}, member_count=count)
            self.bot.guilds[1] = guild
            self._set_cfg("1", enabled=1, cooldown="0")
            inter = FakeInteraction(guild=guild, channel=FakeChannel(), invoker=invoker)
            asyncio.run(self.fake(inter))
            self.assertIsNone(inter.response.modal)
            content, kwargs = inter.response.messages[0]
            self.assertIsNone(content)
            self.assertNotIn("ephemeral", kwargs)  # public, not ephemeral
            container = kwargs["view"].items[0]
            self.assertEqual(container.accent_colour, 0xF44F4F)
            self.assertIn("fewer than 2,000 members", container.items[0].content)
            # submit path re-checks too
            inter2 = FakeInteraction(guild=guild, channel=FakeChannel(), invoker=invoker)
            asyncio.run(self.execute(inter2, target, "hi"))
            self.assertIn("view", inter2.response.messages[0][1])

    def test_member_gate_allows_1999_and_unknown_count(self):
        invoker = FakeUser(7, display_name="Invoker", name="inv")
        for count in (1999, None):
            guild = FakeGuild(1, members={}, member_count=count)
            self.bot.guilds[1] = guild
            self._set_cfg("1", enabled=1, cooldown="0")
            inter = FakeInteraction(guild=guild, channel=FakeChannel(), invoker=invoker)
            asyncio.run(self.fake(inter))
            self.assertIsNotNone(inter.response.modal, f"member_count={count}")

    def test_ast_contract(self):
        fn = next(
            n for n in TREE.body if isinstance(n, ast.AsyncFunctionDef) and n.name == "fake"
        )
        decos = [ast.unparse(d) for d in fn.decorator_list]
        self.assertTrue(any("guild_only" in d for d in decos))
        self.assertFalse(any("description_localizations=" in d for d in decos))
        body = ast.unparse(fn)
        self.assertIn("send_modal(FakeModal(zh=zh))", body)
        self.assertEqual([a.arg for a in fn.args.args], ["interaction"])
        execute_fn = next(
            n for n in TREE.body if isinstance(n, ast.AsyncFunctionDef) and n.name == "_fake_execute"
        )
        execute_body = ast.unparse(execute_fn)
        self.assertIn("_manualmsg_allowed_mentions(interaction, message)", execute_body)
        self.assertIn("await wh.delete(", execute_body)
        self.assertIn("class FakeModal(ui.Modal)", SRC)
        self.assertIn("ui.UserSelect(", SRC)
        self.assertIn("fake_settings", SRC)
        self.assertIn('"fake": ("feature_toggles", "fake_settings")', SRC)


if __name__ == "__main__":
    unittest.main(verbosity=2)
