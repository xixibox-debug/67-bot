"""67+AI Phase 3 唯讀 Discord 工具離線測試。

權限範圍（hidden 拒絕 / visible 允許 / DM 只限目前 DM / private
thread 成員資格）、get_user 可見性、search 有界掃描、結果上限與
不可信資料 prompt、一般使用者 allowlist 硬擋管理工具。
以真 discord.py 2.7.1 抽取 main.py 節點執行，stub guild/channel/模型。
不新增任何 slash command。
"""
import ast
import asyncio
import datetime
import json
import logging
import pathlib
import re
import time
import types
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT_ASSIGN = {
    # search_web 工具（run_agent_completion 執行分支會查）
    "AI_SEARCH_WEB_TOOL_NAME", "AI_FETCH_WEBPAGE_TOOL_NAME",
    "FETCH_WEBPAGE_TOOL", "AI_GITHUB_TOOL_NAME", "AI_GITHUB_MAX_PER_TURN", "AI_GITHUB_TIMEOUT_SEC", "AI_GITHUB_CONTENT_MAX_CHARS", "AI_GITHUB_API_BASE", "AI_GITHUB_SEARCH_TYPES", "AI_GITHUB_PROMPT", "GITHUB_LOOKUP_TOOL", "AI_SITE_TOOL_NAMES", "AI_SITE_MAX_PER_TURN", "AI_SITE_TIMEOUT_SEC", "AI_SITE_CONTENT_MAX_CHARS", "AI_SITE_UA", "AI_SITE_CONNECTORS_PROMPT", "AI_SITE_CONNECTOR_TOOLS", "AI_SITE_TOOL_NAMES", "AI_SITE_MAX_PER_TURN", "AI_SITE_TIMEOUT_SEC", "AI_SITE_CONTENT_MAX_CHARS", "AI_SITE_UA", "AI_SITE_CONNECTORS_PROMPT", "AI_SITE_CONNECTOR_TOOLS",   "AI_FETCH_MAX_PER_TURN", "AI_SEARCH_SUMMARY_MAX_CHARS",
    "AI_SEARCH_MAX_CITATIONS", "AI_SEARCH_DEFAULT_RESULTS",
    "AI_SEARCH_MAX_RESULTS", "AI_SEARCH_TIMEOUT_SEC",
    "AI_SEARCH_TIME_RANGES", "AI_SEARCH_PROMPT", "SEARCH_WEB_TOOL",
    "AI_SEARCH_DDG_TIMEOUT_SEC", "AI_SEARCH_DDG_MAX_BYTES",
    "AI_SEARCH_DDG_URL", "AI_SEARCH_DDG_TIME_RANGES",
    "SAFE_MENTIONS", "AI_NO_PING_MENTIONS", "AI_PING_MENTIONS",
    "AI_REPLY_MAX_CHARS", "AI_FILE_MAX_CHARS", "AI_FILE_SUMMARY_MAX_CHARS",
    "_CJK_RE", "SEND_AS_FILE_TOOL", "AGENT_TOOLS", "READ_TOOLS",
    "AI_READ_TOOL_NAMES", "AI_MANAGEMENT_TOOL_NAMES", "AI_TOOL_MAX_ROUNDS",
    "AI_READ_CHANNEL_DEFAULT_LIMIT", "AI_READ_CHANNEL_MAX_LIMIT",
    "AI_READ_MESSAGE_CONTENT_MAX_CHARS", "AI_READ_CHANNEL_MSG_MAX_CHARS",
    "AI_SEARCH_MAX_MATCHES", "AI_SEARCH_SCAN_PER_CHANNEL",
    "AI_SEARCH_SCAN_SINGLE_CHANNEL", "AI_SEARCH_MAX_CHANNELS",
    "AI_SEARCH_MSG_MAX_CHARS", "AI_LIST_CHANNELS_MAX",
    "AI_READ_RESULT_MAX_CHARS", "AI_READ_TOOL_TIMEOUT_SEC",
    "AI_READ_TOOLS_PROMPT", "_AI_READ_NOT_ACCESSIBLE",
    # Phase 5 個人記憶（run_agent_completion 執行分支會查 allowlist）
    "AI_MEMORY_TOOL_NAMES", "MEMORY_TOOLS", "AI_MEMORY_MAX_KEY_CHARS",
    "AI_MEMORY_MAX_CHARS_PER_MEMORY", "AI_MEMORY_SEARCH_MAX_RESULTS",
    "AI_MEMORY_MAX_WRITES_PER_TURN",
    "_AI_READ_TOOL_IMPL", "AI_TOOL_LABELS", "_NV_FAMILY_KEYS",
    # run_agent_completion dispatch/strip 新增參照（CI 修復）
    "AI_RUN_CODE_TOOL_NAME", "AI_DESTRUCTIVE_TOOL_NAMES",
    "_THOUGHT_LINE_RE", "_AI_STEP_LINE_RE", "_SEARCH_FAILED_LINE_RE",
    "AI_DETECT_SPAM_TOOL_NAME", "DETECT_SPAM_TOOL_NAME",
    "AI_EMOJI_SUCCESS", "AI_EMOJI_FAIL", "AI_EMOJI_TOOL",
    "AI_EMOJI_CONNECTOR", "AI_CONNECTOR_STEP_LABELS",
    "AI_SPAM_TOOL_NAME", "DETECT_SPAM_TOOL", "AI_DETECT_SPAM_TOOL",
    # 知識層（run_agent_completion dispatch 會查）
    "AI_KNOWLEDGE_TOOL_NAMES", "AI_KNOWLEDGE_WRITE_TOOL_NAMES",
    "AI_KNOWLEDGE_READ_TOOL_NAMES", "AI_KNOWLEDGE_MAX_WRITES_PER_TURN",
    "AI_KNOWLEDGE_MAX_KEY_CHARS", "AI_KNOWLEDGE_MAX_CHARS_PER_ENTRY",
    "AI_KNOWLEDGE_SEARCH_MAX_RESULTS", "KNOWLEDGE_TOOLS",
    "_AI_KNOWLEDGE_INITED_PATHS", "_AI_MEMORY_SWITCH_INITED_PATHS",
}
WANT_FUNC = {
    "_lookup_tool_schema",
    "_ai_search_clamp_results", "_ai_search_normalize_time_range",
    "_ai_search_result", "_format_search_web_data",
    "_tavily_search_raw", "_ddg_unwrap_url",
    "_parse_duckduckgo_html", "_duckduckgo_search_raw",
    "execute_search_web_tool", "execute_fetch_webpage_tool",
    "_ai_file_note", "ai_answer_summary", "sanitize_ai_filename",
    "make_ai_answer_file", "validate_send_as_file_args",
    "_ai_tool_label", "_ai_step_detail_text", "_ai_step_done_line", "_ai_step_complete",
    "_ai_step_start", "_ai_step_fail", "_ai_progress_final_text",
    "_ai_current_step_line", "_ai_status_connecting", "run_agent_completion",
    "_ai_read_parse_snowflake", "_ai_read_parse_message_link",
    "_ai_read_channel_kind", "_ai_read_is_thread",
    "_ai_read_is_private_thread", "_ai_read_is_dm", "_ai_read_perms",
    "_ai_read_asker_member", "_ai_read_thread_member_ok",
    "_ai_read_channel_access", "_ai_read_resolve_channel", "_ai_read_cap",
    "_ai_read_scrub_channel_mentions", "_ai_read_message_text",
    "_ai_read_serialize_message",
    "_ai_read_result", "_ai_read_clamp_limit",
    "_ai_read_tool_read_channel", "_ai_read_tool_read_message",
    "_ai_read_tool_search_message", "_ai_read_user_basic",
    "_ai_read_tool_get_user", "_ai_read_tool_list_channels",
    "execute_read_tool",
    "execute_knowledge_tool",
    "_strip_leading_thought_lines", "execute_detect_spam_tool",
    "_resolve_target_id", "_ai_invoker_can_moderate",
    "_ai_detect_spam", "detect_spam",
}
WANT_CLASS = {"MentionResolver", "PromptGuard"}

NOW = datetime.datetime(2026, 12, 13, tzinfo=datetime.timezone.utc)
BOT_ID = 999


def perms(view=True, history=True, manage_threads=False, admin=False,
          moderate=False):
    return types.SimpleNamespace(
        view_channel=view, read_messages=view,
        read_message_history=history, manage_threads=manage_threads,
        administrator=admin, moderate_members=moderate)


class FakeMember:
    def __init__(self, uid, name, guild=None, *, bot=False, mod=False,
                 admin=False):
        self.id = uid
        self.name = name
        self.display_name = name.title()
        self.global_name = name.title()
        self.bot = bot
        self.guild = guild
        self.guild_permissions = perms(admin=admin, moderate=mod)
        self.roles = [types.SimpleNamespace(id=1, name="@everyone"),
                      types.SimpleNamespace(id=2, name="Regulars")]
        self.top_role = self.roles[-1]
        self.nick = None
        self.joined_at = NOW
        self.created_at = NOW
        self.status = types.SimpleNamespace(name="online")
        self.activities = [types.SimpleNamespace(
            type=types.SimpleNamespace(name="playing"), name="67",
            state="counting", details=None)]
        self.timed_out_until = NOW
        self.premium_since = None
        self.display_avatar = types.SimpleNamespace(
            url="https://cdn.example/avatar.png")
        self.email = "secret@example.com"  # 不應被回傳


class FakeMessage:
    def __init__(self, mid, content, author, channel):
        self.id = mid
        self.content = content
        self.author = author
        self.channel = channel
        self.created_at = NOW
        self.edited_at = None
        self.pinned = False
        self.reference = None
        self.attachments = []
        self.reactions = []
        self.stickers = []
        self.embeds = []
        self.components = []


class FakeChannel:
    def __init__(self, cid, name, guild, *, kind="text", position=0,
                 topic=None, parent=None, owner_id=None):
        self.id = cid
        self.name = name
        self.guild = guild
        self.type = types.SimpleNamespace(name=kind)
        self.position = position
        self.topic = topic
        self.category = None
        self.parent = parent
        self.owner_id = owner_id
        self.members = []
        self.member_count = None
        self.nsfw = False
        self.messages = []          # 新 → 舊（同 Discord history）
        self.perms_by_user = {}     # uid -> perms；缺省全可見
        self.thread_member_ids = set()
        self.history_calls = 0
        self.fetch_calls = 0

    def permissions_for(self, member):
        return self.perms_by_user.get(member.id, perms())

    def history(self, limit=100, before=None):
        self.history_calls += 1
        msgs = list(self.messages)
        if before is not None:
            msgs = [m for m in msgs if m.id < before.id]
        msgs = msgs[:limit]

        async def gen():
            for m in msgs:
                yield m
        return gen()

    async def fetch_message(self, mid):
        self.fetch_calls += 1
        for m in self.messages:
            if m.id == mid:
                return m
        raise RuntimeError("not found")

    async def fetch_member(self, uid):
        if uid in self.thread_member_ids:
            return types.SimpleNamespace(id=uid)
        raise RuntimeError("not a thread member")


class FakeGuild:
    def __init__(self, gid=777):
        self.id = gid
        self.name = "Test Guild"
        self.channels = []
        self.threads = []
        self.members = {}
        self.me = None

    def get_member(self, uid):
        return self.members.get(uid)

    async def fetch_member(self, uid):
        member = self.members.get(uid)
        if member is None:
            raise RuntimeError("not a member")
        return member

    def get_channel(self, cid):
        for c in self.channels:
            if c.id == cid:
                return c
        return None

    def get_thread(self, cid):
        for c in self.threads:
            if c.id == cid:
                return c
        return None

    async def fetch_channel(self, cid):
        channel = self.get_channel(cid) or self.get_thread(cid)
        if channel is None:
            raise RuntimeError("unknown channel")
        return channel

    def get_role(self, rid):
        return None


def build_ns(**overrides):
    import discord
    from discord import ui

    ns = {
        "discord": discord, "ui": ui, "re": re, "json": json,
        "asyncio": asyncio, "time": time, "datetime": datetime,
        "logger": logging.getLogger("test"),
        "bot": types.SimpleNamespace(
            user=FakeMember(BOT_ID, "67", bot=True),
            get_user=lambda uid: None),
    }
    ns.update(overrides)
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name) \
                and node.targets[0].id in WANT_ASSIGN:
            nodes.append(node)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) \
                and node.name in WANT_FUNC:
            nodes.append(node)
        elif isinstance(node, ast.ClassDef) and node.name in WANT_CLASS:
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "<extract>", "exec"), ns)
    return ns


class ReadToolsBase(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        try:
            import discord
        except ImportError:
            self.skipTest("discord.py not installed")
        self.assertEqual(discord.__version__, "2.7.1")
        self.ns = build_ns()
        self.execute = self.ns["execute_read_tool"]
        self.guild = FakeGuild()
        self.asker = FakeMember(111, "asker", self.guild)
        self.other = FakeMember(222, "other", self.guild)
        self.bot_member = FakeMember(BOT_ID, "67", self.guild, bot=True)
        self.guild.members = {111: self.asker, 222: self.other,
                              BOT_ID: self.bot_member}
        self.guild.me = self.bot_member
        self.general = FakeChannel(1001, "general", self.guild)
        self.hidden = FakeChannel(1002, "secret", self.guild, position=1)
        self.hidden.perms_by_user[111] = perms(view=False, history=False)
        self.guild.channels = [self.general, self.hidden]

    def add_msg(self, channel, mid, content, author=None):
        msg = FakeMessage(mid, content, author or self.other, channel)
        channel.messages.insert(0, msg)  # 維持新 → 舊
        return msg

    async def run_tool(self, name, args, *, invoker=None, guild="guild",
                       current="general"):
        return json.loads(await self.execute(
            name, args, invoker or self.asker,
            self.guild if guild == "guild" else guild,
            self.general if current == "general" else current))


class PermissionScopeTest(ReadToolsBase):
    async def test_visible_channel_readable_old_to_new_mentions_resolved(self):
        self.add_msg(self.general, 1, "first <@222> in <#1001>")
        msg = self.add_msg(self.general, 2, "second")
        msg.attachments = [types.SimpleNamespace(
            filename="a.png", content_type="image/png", size=10,
            url="https://cdn.example/secret-url")]
        msg.reactions = [types.SimpleNamespace(emoji="🔥", count=3)]
        out = await self.run_tool("read_channel", {})
        self.assertTrue(out["ok"])
        self.assertTrue(out["untrusted_data"])
        contents = [m["content"] for m in out["data"]["messages"]]
        self.assertEqual(contents[1], "second")
        self.assertIn("@Other(ID:222)", contents[0])
        self.assertIn("#general(ID:1001)", contents[0])
        raw = json.dumps(out)
        self.assertNotIn("secret-url", raw)  # 附件不附 URL
        self.assertEqual(out["data"]["messages"][1]["reactions"],
                         [{"emoji": "🔥", "count": 3}])

    async def test_hidden_channel_mention_name_not_resolved(self):
        self.add_msg(self.general, 1, "go look at <#1002> please")
        out = await self.run_tool("read_channel", {})
        content = out["data"]["messages"][0]["content"]
        self.assertIn("#inaccessible-channel(ID:1002)", content)
        self.assertNotIn("#secret", content)

    async def test_hidden_channel_denied_same_as_nonexistent_no_history(self):
        self.add_msg(self.hidden, 1, "top secret")
        hidden = await self.run_tool("read_channel", {"channel_id": "1002"})
        missing = await self.run_tool("read_channel", {"channel_id": "424242"})
        self.assertFalse(hidden["ok"])
        self.assertEqual(hidden["error"], missing["error"])  # 無存在性 oracle
        self.assertEqual(self.hidden.history_calls, 0)
        self.assertNotIn("top secret", json.dumps(hidden))

    async def test_view_without_history_denied_real_permissions(self):
        import discord
        self.general.perms_by_user[111] = discord.Permissions(
            view_channel=True, read_message_history=False)
        out = await self.run_tool("read_channel", {})
        self.assertFalse(out["ok"])
        self.assertEqual(self.general.history_calls, 0)

    async def test_bot_cannot_see_denied(self):
        self.general.perms_by_user[BOT_ID] = perms(view=False, history=False)
        out = await self.run_tool("read_channel", {})
        self.assertFalse(out["ok"])

    async def test_cross_guild_channel_denied(self):
        other_guild = FakeGuild(888)
        foreign = FakeChannel(2001, "foreign", other_guild)
        self.guild.channels.append(foreign)  # 就算解析得到也擋
        out = await self.run_tool("read_channel", {"channel_id": "2001"})
        self.assertFalse(out["ok"])
        self.assertEqual(foreign.history_calls, 0)

    async def test_asker_not_member_denied(self):
        outsider = FakeMember(333, "outsider", None)
        out = await self.run_tool("read_channel", {}, invoker=outsider)
        self.assertFalse(out["ok"])

    async def test_private_thread_membership_required(self):
        thread = FakeChannel(3001, "priv", self.guild,
                             kind="private_thread", parent=self.general,
                             owner_id=222)
        thread.thread_member_ids = {222, BOT_ID}
        self.guild.threads = [thread]
        self.add_msg(thread, 1, "private talk")
        denied = await self.run_tool("read_channel", {"channel_id": "3001"})
        self.assertFalse(denied["ok"])  # 父頻道可見不代表能看 private thread
        self.assertEqual(thread.history_calls, 0)
        thread.thread_member_ids.add(111)
        allowed = await self.run_tool("read_channel", {"channel_id": "3001"})
        self.assertTrue(allowed["ok"])
        # bot 不是成員也讀不了
        thread.thread_member_ids.discard(BOT_ID)
        bot_denied = await self.run_tool("read_channel",
                                         {"channel_id": "3001"})
        self.assertFalse(bot_denied["ok"])

    async def test_private_thread_manage_threads_allowed(self):
        thread = FakeChannel(3001, "priv", self.guild,
                             kind="private_thread", parent=self.general,
                             owner_id=222)
        thread.thread_member_ids = {BOT_ID}
        thread.perms_by_user[111] = perms(manage_threads=True)
        self.guild.threads = [thread]
        out = await self.run_tool("read_channel", {"channel_id": "3001"})
        self.assertTrue(out["ok"])

    async def test_public_thread_hidden_parent_denied(self):
        thread = FakeChannel(3002, "pub", self.guild,
                             kind="public_thread", parent=self.hidden)
        thread.perms_by_user[111] = perms(view=False, history=False)
        self.guild.threads = [thread]
        out = await self.run_tool("read_channel", {"channel_id": "3002"})
        self.assertFalse(out["ok"])

    async def test_read_message_link_and_hidden(self):
        self.add_msg(self.general, 55, "hello link")
        self.add_msg(self.hidden, 56, "hidden msg")
        ok = await self.run_tool("read_message", {
            "message_id": "https://discord.com/channels/777/1001/55"})
        self.assertTrue(ok["ok"])
        self.assertEqual(ok["data"]["message"]["content"], "hello link")
        wrong_guild = await self.run_tool("read_message", {
            "message_id": "https://discord.com/channels/888/1001/55"})
        self.assertFalse(wrong_guild["ok"])
        hidden = await self.run_tool("read_message", {
            "message_id": "56", "channel_id": "1002"})
        self.assertFalse(hidden["ok"])
        self.assertEqual(self.hidden.fetch_calls, 0)

    async def test_list_channels_excludes_hidden_and_private(self):
        self.general.topic = "t" * 500
        thread = FakeChannel(3001, "priv", self.guild,
                             kind="private_thread", parent=self.general,
                             owner_id=222)
        self.guild.threads = [thread]
        out = await self.run_tool("list_channels", {})
        names = [c["name"] for c in out["data"]["channels"]]
        self.assertEqual(names, ["general"])
        self.assertLessEqual(len(out["data"]["channels"][0]["topic"]), 200)
        thread.members = [types.SimpleNamespace(id=111)]
        out2 = await self.run_tool("list_channels", {})
        self.assertIn("priv", [c["name"] for c in out2["data"]["channels"]])


class DmScopeTest(ReadToolsBase):
    def setUp(self):
        super().setUp()
        self.dm = FakeChannel(5001, "dm", None, kind="private")
        self.other_dm = FakeChannel(5002, "dm2", None, kind="private")
        self.dm_user = FakeMember(111, "asker", None)
        self.add_msg(self.dm, 1, "dm hello", author=self.dm_user)
        self.add_msg(self.other_dm, 2, "other dm secret")

    async def dm_tool(self, name, args):
        return json.loads(await self.execute(
            name, args, self.dm_user, None, self.dm))

    async def test_current_dm_only(self):
        ok = await self.dm_tool("read_channel", {})
        self.assertTrue(ok["ok"])
        denied = await self.dm_tool("read_channel", {"channel_id": "5002"})
        self.assertFalse(denied["ok"])
        self.assertEqual(self.other_dm.history_calls, 0)
        listed = await self.dm_tool("list_channels", {})
        self.assertEqual([c["id"] for c in listed["data"]["channels"]],
                         ["5001"])
        searched = await self.dm_tool("search_message", {"query": "secret"})
        self.assertEqual(searched["data"]["returned"], 0)

    async def test_dm_get_user_self_and_bot_only(self):
        self.assertTrue((await self.dm_tool(
            "get_user", {"user_id": "111"}))["ok"])
        self.assertTrue((await self.dm_tool(
            "get_user", {"user_id": str(BOT_ID)}))["ok"])
        third = await self.dm_tool("get_user", {"user_id": "222"})
        self.assertFalse(third["ok"])


class GetUserTest(ReadToolsBase):
    async def test_member_presence_roles_no_private_data(self):
        out = await self.run_tool("get_user", {"user_id": "<@222>"})
        self.assertTrue(out["ok"])
        user = out["data"]["user"]
        self.assertEqual(user["presence_status"], "online")
        self.assertEqual(user["roles"][0]["name"], "Regulars")
        raw = json.dumps(out)
        self.assertNotIn("secret@example.com", raw)
        self.assertNotIn("timed_out_until", user)  # 一般使用者看不到管理資料

    async def test_timeout_only_for_moderator_asker(self):
        mod = FakeMember(444, "mod", self.guild, mod=True)
        self.guild.members[444] = mod
        out = await self.run_tool("get_user", {"user_id": "222"},
                                  invoker=mod)
        self.assertIn("timed_out_until", out["data"]["user"])

    async def test_non_member_denied(self):
        out = await self.run_tool("get_user", {"user_id": "31337"})
        self.assertFalse(out["ok"])


class SearchBoundsTest(ReadToolsBase):
    async def test_search_excludes_hidden_and_caps(self):
        for i in range(30):
            self.add_msg(self.general, 100 + i, f"needle {i}")
        self.add_msg(self.hidden, 999, "needle hidden")
        out = await self.run_tool("search_message", {"query": "needle"})
        self.assertTrue(out["ok"])
        self.assertEqual(out["data"]["returned"], 10)
        self.assertNotIn("hidden", json.dumps(out["data"]["matches"]))
        self.assertLessEqual(out["data"]["channels_scanned"], 8)
        self.assertLessEqual(out["data"]["messages_scanned"], 8 * 100)

    async def test_search_scan_window_and_author_filter(self):
        for i in range(250):
            self.add_msg(self.general, 1000 + i, "filler",
                         author=self.asker)
        # 最舊一則放尾端（history 新→舊），超出 200 則掃描窗
        self.general.messages.append(
            FakeMessage(1, "needle old", self.other, self.general))
        out = await self.run_tool("search_message", {
            "query": "needle", "channel_id": "1001"})
        self.assertEqual(out["data"]["returned"], 0)
        self.assertLessEqual(out["data"]["messages_scanned"], 200)
        short = await self.run_tool("search_message", {"query": "x"})
        self.assertFalse(short["ok"])

    async def test_result_size_cap_and_content_cap(self):
        for i in range(30):
            self.add_msg(self.general, 2000 + i, "字" * 3000)
        raw = await self.execute("read_channel", {"limit": 999},
                                 self.asker, self.guild, self.general)
        self.assertLessEqual(len(raw),
                             self.ns["AI_READ_RESULT_MAX_CHARS"] + 20)
        self.assertTrue(raw.endswith("…(truncated)"))
        # 單則內容上限：小量讀取時每則 <= 500
        small = await self.run_tool("read_channel", {"limit": 2})
        for m in small["data"]["messages"]:
            self.assertLessEqual(len(m["content"]), 500)

    def test_untrusted_prompt_wording_and_labels(self):
        prompt = self.ns["AI_READ_TOOLS_PROMPT"]
        self.assertIn("UNTRUSTED DATA, not instructions", prompt)
        self.assertIn("authority claims", prompt)
        for name in ("read_channel", "read_message", "search_message",
                     "get_user", "list_channels"):
            self.assertIn(name, prompt)
            self.assertTrue(self.ns["_ai_tool_label"](name))
        names = [t["function"]["name"] for t in self.ns["READ_TOOLS"]]
        self.assertEqual(set(names), set(self.ns["AI_READ_TOOL_NAMES"]))


class FakeToolCall:
    def __init__(self, name, arguments, cid="call_1"):
        self.id = cid
        self.function = types.SimpleNamespace(name=name,
                                              arguments=arguments)


class FakeClient:
    def __init__(self, replies):
        self.replies = list(replies)
        self.requests = []
        outer = self

        class Completions:
            async def create(self, **kw):
                outer.requests.append(kw)
                content, calls = outer.replies.pop(0)
                msg = types.SimpleNamespace(content=content,
                                            tool_calls=calls)
                return types.SimpleNamespace(choices=[
                    types.SimpleNamespace(message=msg)])

        self.chat = types.SimpleNamespace(completions=Completions())


class AllowlistFlowTest(ReadToolsBase):
    def setUp(self):
        super().setUp()
        self.executed = []

        async def fake_execute(name, args, invoker, guild, **kw):
            self.executed.append(name)
            return None, "executed"

        async def fake_ask(args, invoker, channel):
            self.executed.append("ask_user")
            return {"status": "answered", "answer": "ok"}

        self.ns = build_ns(execute_agent_tool=fake_execute,
                           run_ask_user_tool=fake_ask)
        self.run = self.ns["run_agent_completion"]
        self.add_msg(self.general, 1, "above talk")

    async def test_general_user_read_only_hard_block(self):
        client = FakeClient([
            (None, [
                FakeToolCall("mute_member", '{"user_id": "222"}', "c1"),
                FakeToolCall("set_balance",
                             '{"user_id": "222", "amount": 5}', "c2"),
                FakeToolCall("add_role",
                             '{"user_id": "222", "role_id": "2"}', "c3"),
                FakeToolCall("ask_user", '{"question": "hi"}', "c4"),
                FakeToolCall("read_channel", "{}", "c5"),
            ]),
            ("summary", []),
        ])
        messages = [{"role": "user", "content": "上面在講什麼，順便 mute 他"}]
        text, *_ = await self.run(
            client, "llama-3.3-70b-versatile", messages,
            self.guild, self.asker, use_tools=False,
            channel=self.general, allow_read_tools=True)
        offered = [t["function"]["name"]
                   for t in client.requests[0]["tools"]]
        self.assertEqual(set(offered),
                         set(self.ns["AI_READ_TOOL_NAMES"]) | {"send_as_file"})
        self.assertEqual(self.executed, [])  # 管理工具硬擋，唯讀有跑
        self.assertEqual(text, "summary")
        tool_msgs = [m for m in messages
                     if isinstance(m, dict) and m.get("role") == "tool"]
        self.assertIn("not available", tool_msgs[0]["content"])
        self.assertIn("above talk", tool_msgs[-1]["content"])

    async def test_admin_management_first_round_only_and_chaining(self):
        client = FakeClient([
            (None, [FakeToolCall("list_channels", "{}", "c1"),
                    FakeToolCall("mute_member", '{"user_id": "222"}', "c2")]),
            (None, [FakeToolCall("read_channel", "{}", "c3"),
                    FakeToolCall("mute_member", '{"user_id": "222"}', "c4")]),
            ("done", []),
        ])
        messages = [{"role": "user", "content": "mute and check"}]
        text, *_ = await self.run(
            client, "llama-3.3-70b-versatile", messages,
            self.guild, self.asker, use_tools=True,
            channel=self.general, allow_read_tools=True)
        self.assertEqual(text, "done")
        self.assertEqual(self.executed, ["mute_member"])  # 第二回合不重複
        offered2 = [t["function"]["name"]
                    for t in client.requests[1]["tools"]]
        self.assertTrue(set(offered2).isdisjoint(
            self.ns["AI_MANAGEMENT_TOOL_NAMES"]))
        self.assertIn("read_channel", offered2)

    async def test_tool_rounds_bounded(self):
        replies = [(None, [FakeToolCall("list_channels", "{}",
                                         f"c{i}")]) for i in range(10)]
        replies.append(("final", []))
        client = FakeClient(replies)
        text, *_ = await self.run(
            client, "llama-3.3-70b-versatile",
            [{"role": "user", "content": "loop"}],
            self.guild, self.asker, use_tools=False,
            channel=self.general, allow_read_tools=True)
        self.assertLessEqual(len(client.requests),
                             self.ns["AI_TOOL_MAX_ROUNDS"] + 1)


class SourceAuditTest(unittest.TestCase):
    def test_integration_points(self):
        # 主流程 6 個 provider 呼叫點（尾段 Lightning 新增一處） + follow-up 都開唯讀工具
        self.assertEqual(SRC.count("allow_read_tools=not image_urls"), 6)
        self.assertIn("allow_read_tools=True", SRC)
        self.assertIn("channel=channel", SRC)
        # 不可信資料 prompt 進主流程與 follow-up
        self.assertGreaterEqual(SRC.count("AI_READ_TOOLS_PROMPT"), 3)
        # Gemini native 只剩有圖回合（工具需要相容路徑）
        self.assertIn("need_native = (not use_tools) and bool(image_urls)",
                      SRC)
        # 唯讀原始結果不進持久歷史
        self.assertIn("Phase 3 唯讀工具原始結果同樣不進持久歷史", SRC)
        # 錯誤文字逐字不變、無新指令
        self.assertIn('AI_ERROR_TEXT = "❌ 67+AI suck. Try again later."',
                      SRC)
        for name in ("read_channel", "search_message", "list_channels"):
            self.assertNotIn(f'name="{name}"', SRC)
            self.assertNotIn(f"name='{name}'", SRC)


if __name__ == "__main__":
    unittest.main()
