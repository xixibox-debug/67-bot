"""/ai 表單指令（OSLF 2026-12-21；form 就是 /ai 本身，其餘 /ai-memory（view:personal/server 查看記憶，
switch 選填開關）、/ai-knowledge-* 扁平）。

打了先公開發 Wait container 再開 FormModal（提示詞 + 上傳檔案）；送出後編輯已發出的 container，以合成訊息進既有
on_message 67+AI 流程。form 五分鐘內要填完，逾時刪 container、
submit 無效。指令說明 EN「Ask 67+AI」、
中文「問問67+AI」（zh-TW/zh-CN 皆繁體）。
"""
import ast
import asyncio
import logging
import time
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
        self.assertIn('@bot.tree.command(\n    name="ai",', SRC)
        self.assertIn('name="ai-memory"', SRC)
        self.assertNotIn('name="ai-ask"', SRC)
        self.assertIn('"Ask 67+AI"', SRC)
        self.assertIn('**{"zh-TW": "問問67+AI", "zh-CN": "問問67+AI"}', SRC)

    def test_help_lists_ai(self):
        self.assertIn("`/ai` — Ask 67+AI", SRC)
        self.assertIn("`/ai-memory` — View 67+AI memory "
            "(personal or server)", SRC)

    def test_modal_spec_verbatim(self):
        self.assertIn('class FormModal(ui.Modal, title="67+AI"):', SRC)
        self.assertIn('text="提示詞"', SRC)
        self.assertIn('text="上傳檔案"', SRC)
        self.assertIn('custom_id="LkHik2Jv"', SRC)
        self.assertIn('custom_id="MxDk3rth", max_values=5, required=False', SRC)
        self.assertIn('super().__init__(custom_id="67_ai", timeout=AI_FORM_TIMEOUT_SEC)', SRC)
        self.assertIn("AI_FORM_TIMEOUT_SEC = 300", SRC)
        # 先發 container 再開 form
        _ai_cmd = SRC[SRC.index("async def ai_cmd"):]
        self.assertLess(_ai_cmd.index("interaction.channel.send("),
                        _ai_cmd.index("send_modal(modal)"))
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
                "asyncio": asyncio,
                "time": time,
                "AI_FORM_TIMEOUT_SEC": 300,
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
        # 以真 discord.py 建構同形扁平指令並 to_dict（註冊 payload 合法）：
        # /ai 本身開 form、/ai-memory view 查看（switch 選填
        # 開關），不要群組、不要 /ai-ask
        async def _cb(interaction):
            pass

        @app_commands.choices(
            view=[app_commands.Choice(name="personal", value="personal"),
                  app_commands.Choice(name="server", value="server")],
            switch=[app_commands.Choice(name="on", value="on"),
                    app_commands.Choice(name="off", value="off")],
        )
        async def _mem_cb(interaction,
                view: app_commands.Choice[str],
                switch: app_commands.Choice[str] | None = None):
            pass
        client = discord.Client(intents=discord.Intents.none())
        tree = app_commands.CommandTree(client)
        ai = app_commands.Command(
            name="ai",
            description=app_commands.locale_str(
                "Ask 67+AI",
                **{"zh-TW": "問問67+AI", "zh-CN": "問問67+AI"}),
            callback=_cb,
        )
        memory = app_commands.Command(
            name="ai-memory",
            description=app_commands.locale_str(
                "View 67+AI memory (personal or server)",
                **{"zh-TW": "查看67+AI記憶（個人或全服）",
                   "zh-CN": "查看67+AI記憶（個人或全服）"}),
            callback=_mem_cb,
        )
        tree.add_command(ai)
        tree.add_command(memory)
        payload = ai.to_dict(tree)
        self.assertEqual(payload["name"], "ai")
        self.assertEqual(payload["description"], "Ask 67+AI")
        mem_payload = memory.to_dict(tree)
        self.assertEqual(mem_payload["name"], "ai-memory")
        self.assertEqual(mem_payload["description"],
            "View 67+AI memory (personal or server)")
        view_opt, switch_opt = mem_payload["options"]
        self.assertEqual(view_opt["name"], "view")
        self.assertTrue(view_opt["required"])
        self.assertEqual(
            [c["value"] for c in view_opt["choices"]],
            ["personal", "server"])
        self.assertEqual(switch_opt["name"], "switch")
        self.assertFalse(switch_opt["required"])
        self.assertEqual(
            [c["value"] for c in switch_opt["choices"]],
            ["on", "off"])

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


    def test_expired_submit_blocked_and_timeout_deletes(self):
        deleted = []
        sent = []

        class FakeWait:
            id = 777
            channel = object()
            author = object()
            guild = None
            created_at = None

            async def delete(self):
                deleted.append(self.id)

            async def edit(self, **k):
                return self

        class FakeResponse:
            async def send_message(self, *a, **k):
                sent.append((a, k))

            async def defer(self):
                sent.append(("defer", {}))

        class FakeInteraction:
            class user:
                id = 123
            guild = None
            channel = object()
            response = FakeResponse()

        async def run():
            modal = self.g["FormModal"](wait_msg=FakeWait(), owner_id=123)
            modal._deadline = time.monotonic() - 1  # 已逾五分鐘
            await modal.on_submit(FakeInteraction())
            # 逾時 submit 不能用：只回 ephemeral 錯誤，不進 on_message
            self.assertEqual(len(sent), 1)
            self.assertTrue(sent[0][1].get("ephemeral"))
            self.assertFalse(modal._submitted)
            await modal.on_timeout()
            self.assertEqual(deleted, [777])

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
