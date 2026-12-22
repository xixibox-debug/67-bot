"""Security: level-bg SSRF/OOM guard, cross-guild channel injection,
announce allowed_mentions (OSLF 2026-12-22).

AST-extracts the helpers from main.py and runs them with fakes; does not
import main.py (no discord.py / aiohttp needed).
Run: python3 tests/test_security_channel_bg.py
"""
import ast
import asyncio
import logging
import pathlib
import types
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = (ROOT / "main.py").read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT_ASSIGN = {
    "ANNOUNCE_MENTIONS",
    "_LEVEL_BG_CACHE", "_LEVEL_BG_ALLOWED_HOSTS",
    "_LEVEL_BG_MAX_BYTES", "_LEVEL_BG_MAX_REDIRECTS",
}
WANT_FUNC = {
    "_channel_in_guild", "_resolve_guild_channel",
    "_level_bg_url_allowed", "_fetch_level_bg_bytes",
}


class FakeAllowedMentions:
    def __init__(self, **kw):
        self.kw = kw


class FakeResp:
    def __init__(self, status=200, headers=None, chunks=(), content_length=None):
        self.status = status
        self.headers = headers or {}
        self._chunks = list(chunks)
        self.content_length = content_length
        self.content = types.SimpleNamespace(iter_chunked=self._iter)

    async def _iter(self, _n):
        for c in self._chunks:
            yield c

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False


class FakeSession:
    """routes: url -> FakeResp; records requested urls."""
    routes = {}
    requested = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    def get(self, url, timeout=None, allow_redirects=True):
        assert allow_redirects is False, "must not auto-follow redirects"
        FakeSession.requested.append(url)
        return FakeSession.routes[url]


def build_ns(bot=None):
    fake_aiohttp = types.SimpleNamespace(
        ClientSession=FakeSession,
        ClientTimeout=lambda total=None: total,
    )
    ns = {
        "discord": types.SimpleNamespace(AllowedMentions=FakeAllowedMentions),
        "aiohttp": fake_aiohttp,
        "logger": logging.getLogger("test"),
        "bot": bot,
    }
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name) \
                and node.targets[0].id in WANT_ASSIGN:
            nodes.append(node)
        elif isinstance(node, ast.AnnAssign) \
                and isinstance(node.target, ast.Name) \
                and node.target.id in WANT_ASSIGN:
            nodes.append(node)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) \
                and node.name in WANT_FUNC:
            nodes.append(node)
    found = {
        getattr(n, "name", None)
        or (n.target.id if isinstance(n, ast.AnnAssign) else n.targets[0].id)
        for n in nodes
    }
    assert found == WANT_ASSIGN | WANT_FUNC, (WANT_ASSIGN | WANT_FUNC) - found
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), ns)
    return ns


class AnnounceMentionsTest(unittest.TestCase):
    def test_users_kept_everyone_roles_blocked(self):
        ns = build_ns()
        self.assertEqual(
            ns["ANNOUNCE_MENTIONS"].kw,
            {"users": True, "roles": False, "everyone": False},
        )


class LevelBgUrlTest(unittest.TestCase):
    def setUp(self):
        self.allowed = build_ns()["_level_bg_url_allowed"]

    def test_discord_cdn_https_allowed(self):
        for url in (
            "https://cdn.discordapp.com/attachments/1/2/bg.png?ex=aa&is=bb&hm=cc",
            "https://media.discordapp.net/attachments/1/2/bg.png",
            "https://cdn.discord.com/attachments/1/2/bg.png",
            "https://CDN.DISCORDAPP.COM/attachments/1/2/bg.png",
            "https://cdn.discordapp.com:443/attachments/1/2/bg.png",
        ):
            self.assertTrue(self.allowed(url), url)

    def test_everything_else_rejected(self):
        for url in (
            "http://cdn.discordapp.com/attachments/1/2/bg.png",
            "https://example.com/bg.png",
            "https://cdn.discordapp.com.evil.com/bg.png",
            "https://evilcdn.discordapp.com/bg.png",
            "https://images-ext-1.discordapp.net/external/x/bg.png",
            "https://user:pass@cdn.discordapp.com/bg.png",
            "https://cdn.discordapp.com:8443/bg.png",
            "https://169.254.169.254/latest/meta-data/",
            "https://127.0.0.1:8080/bg.png",
            "//cdn.discordapp.com/bg.png",
            "https://cdn.discordapp.com\\@evil.com/bg.png",
            "https://cdn.discordapp.com\t@evil.com/bg.png",
            "data:image/png;base64,AAAA",
            "",
            None,
        ):
            self.assertFalse(self.allowed(url), repr(url))


class FetchLevelBgTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        FakeSession.routes = {}
        FakeSession.requested = []
        self.ns = build_ns()
        self.fetch = self.ns["_fetch_level_bg_bytes"]

    async def test_non_whitelist_never_fetched(self):
        self.assertIsNone(await self.fetch("https://example.com/bg.png", "1"))
        self.assertIsNone(await self.fetch("http://169.254.169.254/", "1"))
        self.assertEqual(FakeSession.requested, [])

    async def test_ok_and_cached(self):
        url = "https://cdn.discordapp.com/attachments/1/2/bg.png"
        FakeSession.routes[url] = FakeResp(chunks=[b"ab", b"cd"], content_length=4)
        self.assertEqual(await self.fetch(url, "1"), b"abcd")
        self.assertEqual(await self.fetch(url, "1"), b"abcd")
        self.assertEqual(FakeSession.requested, [url])  # second hit = cache

    async def test_redirect_within_cdn_followed(self):
        url = "https://cdn.discordapp.com/a.png"
        dst = "https://media.discordapp.net/a.png"
        FakeSession.routes[url] = FakeResp(status=302, headers={"Location": dst})
        FakeSession.routes[dst] = FakeResp(chunks=[b"xy"])
        self.assertEqual(await self.fetch(url, "1"), b"xy")

    async def test_redirect_off_whitelist_rejected(self):
        url = "https://cdn.discordapp.com/a.png"
        FakeSession.routes[url] = FakeResp(
            status=302, headers={"Location": "https://169.254.169.254/"})
        self.assertIsNone(await self.fetch(url, "1"))
        self.assertEqual(FakeSession.requested, [url])

    async def test_redirect_loop_capped(self):
        url = "https://cdn.discordapp.com/a.png"
        FakeSession.routes[url] = FakeResp(status=302, headers={"Location": url})
        self.assertIsNone(await self.fetch(url, "1"))
        self.assertLessEqual(len(FakeSession.requested),
                             self.ns["_LEVEL_BG_MAX_REDIRECTS"] + 1)

    async def test_streaming_cap_aborts(self):
        self.ns["_LEVEL_BG_MAX_BYTES"] = 10
        url = "https://cdn.discordapp.com/big.png"
        FakeSession.routes[url] = FakeResp(chunks=[b"123456", b"789012"])
        self.assertIsNone(await self.fetch(url, "1"))
        self.assertEqual(self.ns["_LEVEL_BG_CACHE"], {})

    async def test_content_length_cap_rejected(self):
        self.ns["_LEVEL_BG_MAX_BYTES"] = 10
        url = "https://cdn.discordapp.com/big.png"
        FakeSession.routes[url] = FakeResp(chunks=[b"x"], content_length=11)
        self.assertIsNone(await self.fetch(url, "1"))


def _chan(cid, gid):
    guild = types.SimpleNamespace(id=gid) if gid is not None else None
    return types.SimpleNamespace(id=cid, guild=guild)


class ResolveGuildChannelTest(unittest.IsolatedAsyncioTestCase):
    def _ns(self, fetched):
        async def fetch_channel(cid):
            if cid not in fetched:
                raise RuntimeError("unknown")
            return fetched[cid]
        bot = types.SimpleNamespace(
            fetch_channel=fetch_channel,
            get_guild=lambda gid: None,
        )
        return build_ns(bot=bot)

    async def test_same_guild_fetch_ok_cross_guild_and_dm_rejected(self):
        ns = self._ns({100: _chan(100, 777), 200: _chan(200, 888),
                       300: _chan(300, None)})
        resolve = ns["_resolve_guild_channel"]
        self.assertEqual((await resolve(777, 100)).id, 100)
        self.assertEqual((await resolve("777", "100")).id, 100)
        self.assertIsNone(await resolve(777, 200))   # cross-guild injection
        self.assertIsNone(await resolve(777, 300))   # DM channel
        self.assertIsNone(await resolve(777, 404))   # unknown
        self.assertIsNone(await resolve(777, "nope"))
        self.assertIsNone(await resolve(None, 100))

    async def test_cached_guild_channel_preferred(self):
        ns = self._ns({})
        guild = types.SimpleNamespace(
            id=777,
            get_channel=lambda cid: _chan(cid, 777) if cid == 100 else None,
            get_thread=lambda cid: None,
        )
        resolve = ns["_resolve_guild_channel"]
        self.assertEqual((await resolve(guild, 100)).id, 100)
        self.assertIsNone(await resolve(guild, 200))


class CallSiteTest(unittest.TestCase):
    """The named surfaces must resolve via _resolve_guild_channel and send
    with ANNOUNCE_MENTIONS; no global bot.get/fetch_channel left there."""

    def _func_src(self, name):
        for node in ast.walk(TREE):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) \
                    and node.name == name:
                return ast.get_source_segment(SRC, node)
        self.fail(f"{name} not found")

    def test_welcome_goodbye(self):
        for name in ("on_member_join", "send_goodbye_message"):
            src = self._func_src(name)
            self.assertIn("_resolve_guild_channel(guild, row[0])", src, name)
            self.assertIn("allowed_mentions=ANNOUNCE_MENTIONS", src, name)
            self.assertNotIn("bot.get_channel", src, name)
            self.assertNotIn("bot.fetch_channel", src, name)

    def test_set_level(self):
        src = self._func_src("set_level_cmd")
        self.assertIn("_resolve_guild_channel(interaction.guild, lrow[0])", src)
        self.assertNotIn("bot.get_channel", src)

    def test_timemsg_sends_restrict_mentions(self):
        for name in ("_backfill_time_messages", "check_time_announcements"):
            src = self._func_src(name)
            self.assertIn("allowed_mentions=ANNOUNCE_MENTIONS", src, name)

    def test_no_guild_fetch_channel_anywhere(self):
        # Config channel ids must go through _resolve_guild_channel (explicit
        # guild compare, None on cross-guild/DM); guild.fetch_channel raises
        # InvalidData on mismatch, which several callers did not catch.
        offenders = [
            node.lineno for node in ast.walk(TREE)
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "fetch_channel"
            and not (isinstance(node.func.value, ast.Name)
                     and node.func.value.id in ("bot", "self"))
        ]
        self.assertEqual(offenders, [])


if __name__ == "__main__":
    unittest.main()
