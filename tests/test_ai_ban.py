"""Tests for /owner ai ban|unban (67+AI ban list).

- Persistence + idempotence of ai_ban_set/ai_ban_is_banned against a temp
  SQLite file (extracted verbatim from main.py).
- Enforcement gates: on_message checks the ban before cooldown/status/model;
  the follow-up button callback checks before run_agent_completion. Both
  reply with the shared AI_ERROR_TEXT constant (same string as the existing
  general AI error reply, defined exactly once).
- Runtime registration with real discord.py (skips when not installed):
  /owner ai ban + /owner ai unban exist, nested under /owner, `user`
  parameter, Traditional Chinese payloads for zh-TW and zh-CN.
"""
import ast
import asyncio
import importlib.util
import logging
import pathlib
import sqlite3
import tempfile
import time
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

HAS_DISCORD = importlib.util.find_spec("discord") is not None
if HAS_DISCORD:
    import discord
    from discord import app_commands


def _extract(names):
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign):
            targets = [t.id for t in node.targets if isinstance(t, ast.Name)]
            if targets and targets[0] in names:
                nodes.append(node)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if node.name in names:
                nodes.append(node)
    return nodes


class BanPersistenceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = str(pathlib.Path(self.tmp.name) / "bot.db")
        self.ns = self._load()

    def tearDown(self):
        self.tmp.cleanup()

    def _load(self):
        ns = {
            "sqlite3": sqlite3,
            "time": time,
            "logger": logging.getLogger("test"),
            "DB_PATH": self.db,
        }
        code = ast.Module(
            body=_extract(
                {"AI_ERROR_TEXT", "_ai_ban_conn", "ai_ban_is_banned", "ai_ban_set"}
            ),
            type_ignores=[],
        )
        exec(compile(code, "main.py-extracted", "exec"), ns)
        return ns

    def test_error_text_exact_and_defined_once(self):
        self.assertEqual(
            self.ns["AI_ERROR_TEXT"], "❌ 67+AI suck. Try again later."
        )
        # The literal string exists only in the constant definition; every
        # send site (existing errors + ban gates) uses the constant.
        self.assertEqual(SRC.count("❌ 67+AI suck. Try again later."), 1)
        self.assertGreaterEqual(SRC.count("AI_ERROR_TEXT"), 4)

    def test_ban_unban_idempotent_and_persistent(self):
        is_banned = self.ns["ai_ban_is_banned"]
        set_ban = self.ns["ai_ban_set"]
        self.assertFalse(is_banned(111))
        self.assertTrue(set_ban(111, True))    # changed
        self.assertTrue(is_banned(111))
        self.assertTrue(is_banned("111"))      # id type-insensitive
        self.assertFalse(set_ban(111, True))   # already banned: no change
        self.assertFalse(is_banned(222))
        # Survives "restart": fresh namespace, same DB file.
        ns2 = self._load()
        self.assertTrue(ns2["ai_ban_is_banned"](111))
        self.assertTrue(set_ban(111, False))   # changed
        self.assertFalse(is_banned(111))
        self.assertFalse(set_ban(111, False))  # not banned: no change


class EnforcementGateTest(unittest.TestCase):
    def test_on_message_gate_before_cooldown_and_status(self):
        gate = SRC.index("if trigger_ai and ai_ban_is_banned(message.author.id):")
        cooldown = SRC.index("ai_cooldowns[user_id] = current_time")
        progress = SRC.index("_ai_progress_loop(message.reply")
        self.assertLess(gate, cooldown)
        self.assertLess(gate, progress)
        # Banned branch replies with the shared error text + SAFE_MENTIONS
        # (replied_user default True -> pings, same as existing AI errors).
        branch = SRC[gate:SRC.index("elif trigger_ai:", gate)]
        self.assertIn("message.reply(AI_ERROR_TEXT, allowed_mentions=SAFE_MENTIONS)", branch)

    def test_followup_gate_before_model_call(self):
        cb = SRC.index("class AIFollowupButton")
        gate = SRC.index("if ai_ban_is_banned(author.id):", cb)
        model = SRC.index("run_agent_completion(", cb)
        self.assertLess(gate, model)
        branch = SRC[gate:model]
        self.assertIn("AI_ERROR_TEXT", branch)


@unittest.skipUnless(HAS_DISCORD, "real discord.py not installed")
class RuntimeRegistrationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import typing

        nodes = _extract(
            {
                "owner_group",
                "owner_ai_group",
                "owner_addservercoin",
                "owner_setservercoin",
                "owner_ai_ban",
                "owner_ai_unban",
                "EcoTranslator",
                "COMMAND_I18N",
            }
        )
        # owner_group.add_command(owner_ai_group) wiring, exactly as written.
        for node in TREE.body:
            if isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):
                f = node.value.func
                if (
                    isinstance(f, ast.Attribute)
                    and f.attr == "add_command"
                    and isinstance(f.value, ast.Name)
                    and f.value.id == "owner_group"
                ):
                    nodes.append(node)
        ns = {
            "discord": discord,
            "app_commands": app_commands,
            "__name__": "__main__",
            "Optional": typing.Optional,
            "List": typing.List,
            "Dict": typing.Dict,
            "Union": typing.Union,
        }
        code = ast.Module(body=nodes, type_ignores=[])
        exec(compile(code, "main.py-extracted", "exec"), ns)
        cls.ns = ns
        cls.tree = app_commands.CommandTree(
            client=discord.Client(intents=discord.Intents.none())
        )
        cls.tree.add_command(ns["owner_group"])
        cls.by_name = {}
        for cmd in cls.tree.get_commands():
            cls.by_name[cmd.qualified_name] = cmd
            for child in getattr(cmd, "commands", []):
                cls.by_name[child.qualified_name] = child
                for grand in getattr(child, "commands", []):
                    cls.by_name[grand.qualified_name] = grand
        cls.translator = ns["EcoTranslator"]()

    def test_paths_and_nesting(self):
        for qname in ("owner", "owner ai", "owner ai ban", "owner ai unban",
                      "owner addservercoin", "owner setservercoin"):
            self.assertIn(qname, self.by_name, qname)
        self.assertIs(self.by_name["owner ai"].parent, self.by_name["owner"])
        self.assertIs(self.by_name["owner ai ban"].parent, self.by_name["owner ai"])
        self.assertIs(self.by_name["owner ai unban"].parent, self.by_name["owner ai"])

    def test_user_parameter(self):
        for qname in ("owner ai ban", "owner ai unban"):
            params = self.by_name[qname].parameters
            self.assertEqual([p.name for p in params], ["user"], qname)
            self.assertEqual(params[0].type, discord.AppCommandOptionType.user)

    def test_owner_gate_in_callbacks(self):
        for fn in ("owner_ai_ban", "owner_ai_unban"):
            node = next(
                n for n in TREE.body
                if isinstance(n, ast.AsyncFunctionDef) and n.name == fn
            )
            self.assertIn("bot.is_owner(interaction.user)", ast.unparse(node))
            self.assertIn("ephemeral=True", ast.unparse(node))

    def test_translated_payloads_traditional(self):
        expected = {
            "owner ai": ("[Owner Only] 67+AI ban management",
                         "[擁有者限定] 67+AI 封鎖管理"),
            "owner ai ban": ("[Owner Only] Ban a user from 67+AI",
                             "[擁有者限定] 封鎖某人使用 67+AI"),
            "owner ai unban": ("[Owner Only] Unban a user from 67+AI",
                               "[擁有者限定] 解除某人的 67+AI 封鎖"),
        }
        for qname, (default, zh) in expected.items():
            obj = self.by_name[qname]
            payload = asyncio.run(
                obj.get_translated_payload(self.tree, self.translator)
            )
            self.assertEqual(payload.get("description"), default, qname)
            locs = payload.get("description_localizations", {})
            self.assertEqual(locs.get("zh-TW"), zh, qname)
            self.assertEqual(locs.get("zh-CN"), zh, qname)
            self.assertEqual(obj.to_dict(self.tree)["name"], qname.split()[-1])


if __name__ == "__main__":
    unittest.main(verbosity=2)
