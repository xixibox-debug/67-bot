"""/ai 表單指令（OSLF 2026-12-21）。

打了開 FormModal（Prompt + Upload file）；送出後公開發 Wait
container，再以合成訊息進既有 on_message 67+AI 流程，reply()
編輯 Wait 訊息（進度→最終答案同則）。指令說明 EN「Ask 67+AI」、
中文「問問67+AI」（zh-TW/zh-CN 皆繁體）。
"""
import ast
import asyncio
import logging
import pathlib
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

try:
    import discord
    from discord import ui
    from discord import app_commands
except Exception:  # 本機無 discord.py 時只跑 source 斷言，CI 有裝
    discord = None


def _extract_classes(names, extra_globals):
    nodes = [n for n in TREE.body
             if isinstance(n, ast.ClassDef) and n.name in names]
    assert len(nodes) == len(names), names
    g = dict(extra_globals)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(MAIN), "exec"), g)
    return g


class SourceTest(unittest.TestCase):
    def test_command_description_localized(self):
        self.assertIn('name="ai"', SRC)
        self.assertIn('"Ask 67+AI"', SRC)
        self.assertIn('**{"zh-TW": "問問67+AI", "zh-CN": "問問67+AI"}', SRC)

    def test_help_lists_ai(self):
        self.assertIn("`/ai` — Ask 67+AI", SRC)

    def test_modal_spec_verbatim(self):
        self.assertIn('class FormModal(ui.Modal, title="67+AI"):', SRC)
        self.assertIn('custom_id="LkHik2Jv"', SRC)
        self.assertIn('custom_id="MxDk3rth", max_values=5, required=False', SRC)
        self.assertIn('super().__init__(custom_id="67_ai")', SRC)
        self.assertIn(
            '"**<:67_plus_AI:1553035960961466368> Wait for response**"', SRC)

    def test_synthetic_skips_message_flows(self):
        # 合成訊息只跑 AI 段：auto-ban/數數/XP 等都要跳過
        self.assertIn("_is_ai_cmd = message.id in _AI_COMMAND_IDS", SRC)
        self.assertIn("not _is_ai_cmd and isinstance(message.author", SRC)
        self.assertIn("if message.guild is not None and not _is_ai_cmd:", SRC)
        self.assertIn("# /ai 合成訊息到此為止", SRC)


@unittest.skipIf(discord is None, "discord.py not installed")
class RuntimeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.calls = []
        async def fake_on_message(msg):
            cls.calls.append(msg)
        cls.g = _extract_classes(
            {"_AICommandSentMessage", "_AICommandMessage", "FormModal"},
            {
                "discord": discord,
                "ui": ui,
                "logger": logging.getLogger("test"),
                "AI_NO_PING_MENTIONS": discord.AllowedMentions.none(),
                "SAFE_MENTIONS": discord.AllowedMentions.none(),
                "AI_ERROR_TEXT": "err",
                "_AI_COMMAND_IDS": set(),
                "on_message": fake_on_message,
            },
        )

    def test_modal_payload(self):
        modal = self.g["FormModal"]()
        payload = modal.to_dict()
        self.assertEqual(payload["custom_id"], "67_ai")
        self.assertEqual(payload["title"], "67+AI")
        comps = [c["component"] for c in payload["components"]]
        self.assertEqual(comps[0]["custom_id"], "LkHik2Jv")
        self.assertEqual(comps[0]["style"], 2)  # paragraph
        self.assertEqual(comps[1]["custom_id"], "MxDk3rth")
        self.assertEqual(comps[1]["max_values"], 5)
        self.assertFalse(comps[1]["required"])

    def test_command_registration(self):
        # 以真 discord.py 建構同形指令並 to_dict（註冊 payload 合法）
        async def _cb(interaction):
            pass
        cmd = app_commands.Command(
            name="ai",
            description=app_commands.locale_str(
                "Ask 67+AI",
                **{"zh-TW": "問問67+AI", "zh-CN": "問問67+AI"}),
            callback=_cb,
        )
        client = discord.Client(intents=discord.Intents.none())
        tree = app_commands.CommandTree(client)
        tree.add_command(cmd)
        payload = cmd.to_dict(tree)
        self.assertEqual(payload["name"], "ai")
        self.assertEqual(payload["description"], "Ask 67+AI")

    def test_synthetic_reply_edits_wait(self):
        edits = []

        class FakeWait:
            id = 4242
            channel = object()
            author = object()
            guild = None
            created_at = None

            async def edit(self, **kwargs):
                edits.append(kwargs)
                return self

            async def reply(self, *a, **k):
                return self

        wait = FakeWait()
        msg = self.g["_AICommandMessage"](
            wait, author=object(), guild=None, channel=wait.channel,
            content="hi 67", attachments=[])
        self.assertEqual(msg.id, 4242)
        self.assertEqual(msg.content, "hi 67")

        async def run():
            view = ui.LayoutView(timeout=None)
            view.add_item(ui.TextDisplay("answer"))
            sent = await msg.reply(view=view, mention_author=True,
                                   files=["f"])
            # V2 編輯：content 清空、files 轉 attachments、mention_author 拿掉
            self.assertIsNone(edits[-1]["content"])
            self.assertEqual(edits[-1]["attachments"], ["f"])
            self.assertNotIn("mention_author", edits[-1])
            # 進度清理 delete 必須 no-op，不能刪 Wait
            await sent.delete()
            # 純文字錯誤回覆清掉 Wait container
            await msg.reply("❌ Wait for 3 seconds.")
            self.assertEqual(edits[-1]["content"], "❌ Wait for 3 seconds.")
            self.assertIsNone(edits[-1]["view"])

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
