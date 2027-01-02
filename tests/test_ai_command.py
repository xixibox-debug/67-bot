"""/ai 參數式指令（OSLF 2026-12-22 更正，取代表單）：
/ai prompt:必填 image/image2/image3/image4:選填圖片（只能
傳圖片，非圖片回公開紅 Container）、new_conversation:選填
布林（新對話不套個人記憶，OSLF 2027-01-01）；prompt 說明
不透露隱藏指令。Wait container verbatim 沿用、改由 interaction
公開回應送出（有「使用了 /ai」提示），之後編輯同一則訊息
進既有 on_message 67+AI 流程。/ai-memory 為 Group，子指令
view 參數 switch:personal|server（OSLF 2026-12-22 更正）。
指令說明 EN「Ask 67+AI」、中文「問問 67+AI」（zh-TW/zh-CN
皆繁體）。runtime 以真 discord.py 建構並 to_dict。
"""
import ast
import asyncio
import logging
import pathlib
import types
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
             if isinstance(n, (ast.ClassDef, ast.FunctionDef,
                               ast.AsyncFunctionDef))
             and n.name in names]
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
        self.assertIn('**{"zh-TW": "問問 67+AI", "zh-CN": "問問 67+AI"}', SRC)
        # prompt/image describe locale_str，zh-CN 鏡射繁體；
        # prompt 說明不透露隱藏指令（OSLF 2027-01-01）
        self.assertIn('"選填圖片（只能上傳圖片）"', SRC)
        self.assertIn('"開始新對話，不套用你的個人記憶"', SRC)
        seg = SRC[SRC.index('@bot.tree.command(\n    name="ai",'):]
        seg = seg[:seg.index("async def ai_cmd")]
        self.assertNotIn("m.", seg)
        self.assertIn('"Your prompt"', seg)

    def test_help_lists_ai(self):
        self.assertIn(
            "`/ai prompt: [image:] [new_conversation:]` — Ask 67+AI",
            SRC)
        self.assertIn("`/ai-memory view switch:` — View 67+AI memory "
            "(personal or server)", SRC)

    def test_params_spec_and_form_removed(self):
        # 表單與五分鐘逾時語意已移除
        self.assertNotIn("FormModal", SRC)
        self.assertNotIn("AI_FORM_TIMEOUT_SEC", SRC)
        # prompt 必填、image~image4 選填 attachment、
        # new_conversation 選填布林
        self.assertIn(
            "async def ai_cmd(interaction: discord.Interaction, prompt: str,\n"
            "        image: discord.Attachment | None = None,\n"
            "        image2: discord.Attachment | None = None,\n"
            "        image3: discord.Attachment | None = None,\n"
            "        image4: discord.Attachment | None = None,\n"
            "        new_conversation: bool = False):", SRC)
        # new_conversation：不注入記憶/不掛工具/不載歷史/不寫回
        self.assertIn("_new_conversation = bool(", SRC)
        self.assertIn(
            '"" if _new_conversation else ai_memory_prompt_block(', SRC)
        self.assertIn(
            "allow_memory_tools=not image_urls and not _new_conversation,",
            SRC)
        self.assertIn("if _new_conversation:\n"
                      "                    _persistent_history = []", SRC)
        # Wait verbatim、interaction 公開回應（非 channel.send）
        self.assertIn(
            '"**<:67_plus_AI:1553035960961466368> Wait for response**"', SRC)
        seg = SRC[SRC.index("async def ai_cmd"):]
        seg = seg[:seg.index("# 📚 /ai-memory")]
        self.assertIn("interaction.response.send_message(", seg)
        self.assertIn("interaction.original_response()", seg)
        self.assertNotIn("channel.send", seg)
        self.assertNotIn("send_modal", seg)
        # 非圖片公開紅 Container 標準模板
        self.assertIn("{label} 只能上傳圖片", SRC)
        self.assertIn("accent_colour=0xF44F4F", SRC)

    def test_synthetic_skips_message_flows(self):
        # 合成訊息只跑 AI 段：auto-ban/數數/XP 等都要跳過
        self.assertIn("_is_ai_cmd = message.id in _AI_COMMAND_IDS", SRC)
        self.assertIn("not _is_ai_cmd and isinstance(message.author", SRC)
        self.assertIn("if message.guild is not None and not _is_ai_cmd:", SRC)
        self.assertIn("# /ai 合成訊息到此為止", SRC)


@unittest.skipIf(discord is None, "discord.py not installed")
class RuntimeTest(unittest.TestCase):
    def _exec_segment(self):
        start = SRC.index("# 🤖 /ai — 參數式提問")
        end = SRC.index('@bot.tree.command(name="help"')
        client = discord.Client(intents=discord.Intents.none())
        tree = app_commands.CommandTree(client)
        self.on_message_calls = []

        async def fake_on_message(msg):
            self.on_message_calls.append(msg)

        g = {
            "discord": discord, "app_commands": app_commands,
            "ui": ui, "asyncio": asyncio,
            "bot": types.SimpleNamespace(tree=tree),
            "AIConfirmActionView": object,
            "SAFE_MENTIONS": discord.AllowedMentions.none(),
            "AI_NO_PING_MENTIONS": discord.AllowedMentions.none(),
            "AI_ERROR_TEXT": "err",
            "_AI_COMMAND_IDS": set(),
            "on_message": fake_on_message,
            "logger": logging.getLogger("test-ai-cmd"),
            "_is_zh_locale": lambda interaction: True,
            "_ai_invoker_can_moderate": lambda user: False,
            "_games_system_error_view": lambda text: None,
            "ai_memory_switch_enabled": lambda uid: True,
            "ai_memory_switch_set": lambda uid, on: {"ok": True},
            "ai_memory_list": lambda uid: {
                "ok": True, "memories": [], "total": 0, "enabled": True},
            "ai_guild_knowledge_submit": lambda *a, **k: {"ok": True},
            "ai_guild_knowledge_search": lambda *a, **k: {"ok": True},
            "ai_guild_knowledge_pending_list": lambda *a, **k: {"ok": True},
            "ai_guild_knowledge_review": lambda *a, **k: {"ok": True},
            "ai_guild_knowledge_delete": lambda *a, **k: {"ok": True},
        }
        exec(compile(SRC[start:end], str(MAIN), "exec"), g)
        return tree, g

    def test_command_registration(self):
        # 真 discord.py 註冊 payload：/ai prompt 必填、
        # image~image4 選填 attachment、new_conversation 選填
        # boolean；/ai-memory Group + view 子指令 +
        # switch:personal|server choice 必填
        tree, _g = self._exec_segment()
        payloads = {c.name: c.to_dict(tree) for c in tree.get_commands()}
        self.assertEqual(set(payloads), {"ai", "ai-memory"})
        opts = payloads["ai"]["options"]
        self.assertEqual(
            [o["name"] for o in opts],
            ["prompt", "image", "image2", "image3", "image4",
             "new_conversation"])
        prompt_opt = opts[0]
        self.assertEqual(prompt_opt["type"], 3)  # string
        self.assertTrue(prompt_opt["required"])
        self.assertNotIn("m.", prompt_opt["description"])
        for image_opt in opts[1:5]:
            self.assertEqual(image_opt["type"], 11)  # attachment
            self.assertFalse(image_opt["required"])
        self.assertEqual(opts[5]["type"], 5)  # boolean
        self.assertFalse(opts[5]["required"])
        group_opts = payloads["ai-memory"]["options"]
        self.assertEqual(len(group_opts), 1)
        view_opt = group_opts[0]
        self.assertEqual(view_opt["name"], "view")
        self.assertEqual(view_opt["type"], 1)  # subcommand
        switch_opt = view_opt["options"][0]
        self.assertEqual(switch_opt["name"], "switch")
        self.assertTrue(switch_opt["required"])
        self.assertEqual(
            [c["value"] for c in switch_opt["choices"]],
            ["personal", "server"])

    def _ai_interaction(self):
        sent = {}
        wait = types.SimpleNamespace(
            id=4242, channel=object(), author=object(),
            guild=None, created_at=None)

        async def send_message(*args, **kwargs):
            sent["args"] = args
            sent["kwargs"] = kwargs

        async def original_response():
            return wait

        interaction = types.SimpleNamespace(
            user=types.SimpleNamespace(id=123),
            guild=None,
            channel=types.SimpleNamespace(id=555),
            response=types.SimpleNamespace(
                send_message=send_message,
                is_done=lambda: "kwargs" in sent),
            original_response=original_response,
        )
        return interaction, sent, wait

    def test_ai_cmd_wait_is_interaction_response(self):
        tree, _g = self._exec_segment()
        callback = tree.get_command("ai").callback
        interaction, sent, wait = self._ai_interaction()
        image = types.SimpleNamespace(
            content_type="image/png", filename="x.png")
        image3 = types.SimpleNamespace(
            content_type="image/jpeg", filename="y.jpg")
        asyncio.run(callback(interaction, prompt="hi",
                             image=image, image3=image3,
                             new_conversation=True))
        # Wait 為 interaction 公開回應：V2 不帶 content、不 ephemeral
        self.assertEqual(sent["args"], ())
        self.assertNotIn("content", sent["kwargs"])
        self.assertNotIn("ephemeral", sent["kwargs"])
        payload = sent["kwargs"]["view"].to_components()
        self.assertEqual(payload[0]["type"], 17)  # Container
        self.assertEqual(
            payload[0]["components"][0]["content"],
            "**<:67_plus_AI:1553035960961466368> Wait for response**")
        # 合成訊息進 on_message：prompt 原樣、多圖依序帶入
        # （跳過未填的 image2）、new_conversation 旗標帶入
        self.assertEqual(len(self.on_message_calls), 1)
        msg = self.on_message_calls[0]
        self.assertEqual(msg.content, "hi")
        self.assertEqual(msg.attachments, [image, image3])
        self.assertTrue(msg.new_conversation)
        self.assertEqual(msg.id, wait.id)

    def test_ai_cmd_non_image_public_red_container(self):
        tree, _g = self._exec_segment()
        callback = tree.get_command("ai").callback
        interaction, sent, _wait = self._ai_interaction()
        bad = types.SimpleNamespace(
            content_type="application/pdf", filename="x.pdf")
        asyncio.run(callback(interaction, prompt="hi", image2=bad))
        # 公開紅 Container：單 TextDisplay、no_red、0xF44F4F、
        # 不 ephemeral、V2 不帶 content；不進 on_message
        self.assertEqual(sent["args"], ())
        self.assertNotIn("content", sent["kwargs"])
        self.assertNotIn("ephemeral", sent["kwargs"])
        payload = sent["kwargs"]["view"].to_components()
        self.assertEqual(len(payload), 1)
        self.assertEqual(payload[0]["type"], 17)
        self.assertEqual(payload[0]["accent_color"], 0xF44F4F)
        children = payload[0]["components"]
        self.assertEqual(len(children), 1)
        self.assertEqual(children[0]["type"], 10)  # TextDisplay
        self.assertIn("<:no_red:1573271076811841667>", children[0]["content"])
        self.assertIn("image2 只能上傳圖片", children[0]["content"])
        self.assertEqual(self.on_message_calls, [])

    def test_synthetic_reply_edits_wait(self):
        g = _extract_classes(
            {"_ai_cmd_edit", "_AICommandChannel",
             "_AICommandSentMessage", "_AICommandMessage"},
            {"discord": discord, "ui": ui})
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
        msg = g["_AICommandMessage"](
            wait, author=object(), guild=None, channel=wait.channel,
            content="hi 67", attachments=[])
        self.assertEqual(msg.id, 4242)
        self.assertEqual(msg.content, "hi 67")

        async def run():
            view = ui.LayoutView(timeout=None)
            view.add_item(ui.TextDisplay("answer"))
            sent = await msg.reply(view=view, mention_author=True,
                                   files=["f"])
            self.assertIsNone(edits[-1]["content"])
            self.assertEqual(edits[-1]["attachments"], ["f"])
            self.assertNotIn("mention_author", edits[-1])
            await sent.delete()
            await msg.reply("❌ Wait for 3 seconds.")
            self.assertEqual(edits[-1]["content"], "❌ Wait for 3 seconds.")
            self.assertIsNone(edits[-1]["view"])

        asyncio.run(run())



    def test_synthetic_403_falls_back_to_interaction(self):
        # user-install／外部頻道：bot token edit/send/typing 全
        # 403 Missing Access，改走 interaction webhook 同則編輯，
        # typing 略過不炸整輪（2026-12-31 實測）
        g = _extract_classes(
            {"_ai_cmd_edit", "_AICommandChannel",
             "_AICommandSentMessage", "_AICommandMessage"},
            {"discord": discord, "ui": ui})
        resp = types.SimpleNamespace(status=403, reason="Forbidden")
        forbidden = discord.Forbidden(resp, "Missing Access")
        calls = {"wait_edit": 0, "interaction_edit": [],
                 "followup": []}

        class FakeChannel:
            id = 555

            async def send(self, *a, **k):
                raise forbidden

            def typing(self):
                class Ctx:
                    async def __aenter__(self):
                        raise forbidden

                    async def __aexit__(self, *exc):
                        return False
                return Ctx()

        class FakeWait:
            id = 4242
            channel = FakeChannel()
            author = object()
            guild = None
            created_at = None

            async def edit(self, **kwargs):
                calls["wait_edit"] += 1
                raise forbidden

            async def reply(self, *a, **k):
                raise forbidden

        wait = FakeWait()

        async def edit_original_response(**kwargs):
            calls["interaction_edit"].append(kwargs)
            return wait

        async def followup_send(*args, **kwargs):
            calls["followup"].append((args, kwargs))
            return wait

        interaction = types.SimpleNamespace(
            edit_original_response=edit_original_response,
            followup=types.SimpleNamespace(send=followup_send))
        msg = g["_AICommandMessage"](
            wait, author=object(), guild=None,
            channel=wait.channel, content="hi", attachments=[],
            interaction=interaction)

        async def run():
            view = ui.LayoutView(timeout=None)
            view.add_item(ui.TextDisplay("answer"))
            sent = await msg.reply(view=view, mention_author=True)
            # 第二次編輯直接走 interaction，不再試 bot token
            await sent.edit(view=view)
            async with msg.channel.typing():
                pass
            await msg.channel.send(view=view)
            await sent.reply(content="Quick follow-ups:")

        asyncio.run(run())
        self.assertEqual(calls["wait_edit"], 1)
        self.assertEqual(len(calls["interaction_edit"]), 2)
        self.assertIsNone(calls["interaction_edit"][0]["content"])
        self.assertEqual(len(calls["followup"]), 2)
        self.assertTrue(
            all(k.get("wait") for _a, k in calls["followup"]))


class NewConversationContextTest(unittest.TestCase):
    def test_context_bound_to_owner_and_expires(self):
        import time as _time
        g = _extract_classes(
            {"_ai_new_conv_remember", "_ai_new_conv_context"},
            {"time": _time, "_AI_NEW_CONV_CONTEXT": {},
             "_AI_NEW_CONV_TTL_SEC": 3600})
        msg = types.SimpleNamespace(id=777)
        g["_ai_new_conv_remember"](msg, 123, "q", "a")
        ctx = g["_ai_new_conv_context"](777, 123)
        self.assertEqual([m["content"] for m in ctx], ["q", "a"])
        # 不是提問者拿不到；過期拿不到
        self.assertIsNone(g["_ai_new_conv_context"](777, 999))
        g["_AI_NEW_CONV_CONTEXT"][777]["ts"] -= 3601
        self.assertIsNone(g["_ai_new_conv_context"](777, 123))


if __name__ == "__main__":
    unittest.main()
