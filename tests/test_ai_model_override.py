"""m.{model.name} 指定模型 + Mistral Large 4 -> Step 5 Preview 換 roster 測試。"""
import ast
import asyncio
import os
import pathlib
import re
import unittest
from unittest.mock import AsyncMock, MagicMock

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)


def _extract(names, extra_globals=None):
    nodes = []
    for node in TREE.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name in names:
            nodes.append(node)
        elif isinstance(node, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id in names for t in node.targets
        ):
            nodes.append(node)
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.target.id in names:
            nodes.append(node)
    found = {getattr(n, "name", None) for n in nodes}
    g = {"re": re, "os": os}
    if extra_globals:
        g.update(extra_globals)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(MAIN), "exec"), g)
    return g


class ParserTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.environ.pop("NVIDIA_MODEL", None)
        g = _extract({"AI_MODEL_ROSTER", "AI_OVERRIDE_ONLY_MODELS", "AI_MODEL_ALIASES", "_ai_model_roster",
                      "_AI_MODEL_TOKEN_RE",
                      "parse_ai_model_override", "_AI_DEFAULT_RERUN_IDS"})
        cls.parse = staticmethod(g["parse_ai_model_override"])
        cls.roster = g["AI_MODEL_ROSTER"]

    def test_no_token_unchanged(self):
        self.assertEqual(self.parse("hello 67"), ("hello 67", None, None))
        # 內文中的 m.xxx 不是獨立一行也不是結尾，不誤判
        self.assertEqual(self.parse("what is m.foo bar?")[1], None)

    def test_found_below_text_and_stripped(self):
        cleaned, typed, hit = self.parse("給我一首詩\nm.step-5-preview")
        self.assertEqual(cleaned, "給我一首詩")
        self.assertEqual(typed, "step-5-preview")
        self.assertEqual(hit, ("nvidia", "stepfun-ai/step-5-preview"))

    def test_case_insensitive_and_full_id(self):
        self.assertEqual(self.parse("hi\nM.STEP-5-PREVIEW")[2],
                         ("nvidia", "stepfun-ai/step-5-preview"))
        self.assertEqual(self.parse("hi\nm.StepFun-AI/Step-5-Preview")[2],
                         ("nvidia", "stepfun-ai/step-5-preview"))
        self.assertEqual(self.parse("hi m.Gemini-2.5-Flash")[2],
                         ("gemini", "gemini-2.5-flash"))

    def test_not_found(self):
        cleaned, typed, hit = self.parse("hi\nm.nope-9000")
        self.assertEqual((cleaned, typed, hit), ("hi", "nope-9000", None))

    def test_multiple_first_wins_all_stripped(self):
        cleaned, typed, hit = self.parse("hi\nm.gemini-2.5-flash\nm.step-5-preview")
        self.assertEqual(cleaned, "hi")
        self.assertEqual(hit, ("gemini", "gemini-2.5-flash"))

    def test_roster_swapped_no_mistral(self):
        ids = [m for _, m in self.roster]
        # 2026-12-23 Gemini 提前：第一台 Helium 55
        # 大肥魚預設第一（OSLF 2026-12-31），其後 NIM
        self.assertEqual(ids[0], "deepseek/deepseek-v4.1-flash-1214")
        self.assertEqual(ids[1], "minimaxai/minimax-m3.1-flash")
        self.assertNotIn("mistralai/mistral-large-4-1t-a52b", ids)
        self.assertNotIn("mistral-large-4", SRC)


class ContainerTest(unittest.TestCase):
    def test_container_verbatim_and_button(self):
        import discord
        from discord import ui
        calls = []

        async def fake_on_message(msg):
            calls.append(msg)

        g = _extract(
            {"AIModelNotFoundView", "_AIModelDefaultButton", "_AI_DEFAULT_RERUN_IDS",
             "AI_ANSWER_BUTTON_TTL"},
            {"discord": discord, "ui": ui, "asyncio": asyncio,
             "_edit_ai_followup_clicked_message": AsyncMock(),
             "_AICommandMessage": type("_AICommandMessage", (), {}),
             "_AI_COMMAND_IDS": set(),
             "on_message": fake_on_message},
        )
        src_msg = MagicMock()
        src_msg.id = 424242
        view = g["AIModelNotFoundView"](111, "nope-9000", src_msg)
        self.assertEqual(view.timeout, 3600)
        comps = view.to_components()
        self.assertEqual(len(comps), 1)
        cont = comps[0]
        self.assertEqual(cont["type"], 17)
        self.assertEqual(cont["accent_color"], 0xF44F4F)
        kids = cont["components"]
        self.assertEqual(kids[0]["type"], 10)
        self.assertEqual(
            kids[0]["content"],
            "**<:no_red:1573271076811841667> Couldn't find this model: `nope-9000`**",
        )
        self.assertEqual(kids[1]["type"], 14)
        self.assertEqual(kids[1]["spacing"], 2)  # SeparatorSpacing.large
        btn = kids[2]["components"][0]
        self.assertEqual(btn["label"], "Use default models")
        self.assertEqual(btn["custom_id"], "n 1p5jjHVIpr2az8cdHaf")
        self.assertEqual(btn["style"], 2)  # secondary

        # owner-only
        inter = MagicMock()
        inter.user.id = 222
        inter.response.send_message = AsyncMock()
        self.assertFalse(asyncio.run(view.interaction_check(inter)))
        inter.user.id = 111
        self.assertTrue(asyncio.run(view.interaction_check(inter)))

        # one-shot + rerun default flow
        button = view.children[0].children[2].children[0]
        inter2 = MagicMock()
        inter2.response.defer = AsyncMock()
        asyncio.run(button.callback(inter2))
        self.assertTrue(button.disabled)
        self.assertEqual(button.style, discord.ButtonStyle.primary)
        self.assertEqual(calls, [src_msg])
        self.assertIn(424242, g["_AI_DEFAULT_RERUN_IDS"])
        asyncio.run(button.callback(inter2))  # second click: no-op
        self.assertEqual(calls, [src_msg])


class FlowAuditTest(unittest.TestCase):
    def test_ban_check_before_model_parse(self):
        ban = SRC.index("if trigger_ai and ai_ban_is_banned(message.author.id):")
        parse = SRC.index("parse_ai_model_override(clean_content)")
        self.assertLess(ban, parse)

    def test_error_container_before_cooldown_and_status(self):
        err = SRC.index("AIModelNotFoundView(message.author.id")
        cooldown = SRC.index("if user_id in ai_cooldowns:")
        progress = SRC.index("_ai_progress_loop(message.reply, ai_status, progress_holder)")
        self.assertLess(err, cooldown)
        self.assertLess(err, progress)

    def test_cascades_guarded_by_override(self):
        for marker in (
            "if ai_model_override is None and (nvidia_client is not None)",
            # Gemini 前/後段都 guard（2026-12-23 雙 Key available）
            "if ai_model_override is None and ai_gemini_available()", 
            "if ai_model_override is None and is_agent",
            # Groq 尾段另加圖片回合跳過（2026-12-21 vision 修復）
            "if ai_model_override is None and not ai_reply",
        ):
            self.assertIn(marker, SRC)

    def test_stepfun_streaming_and_timeout(self):
        self.assertIn('"mistral", "minimax", "stepfun"', SRC)
        self.assertIn('"stepfun" in model_name', SRC)


if __name__ == "__main__":
    unittest.main()
