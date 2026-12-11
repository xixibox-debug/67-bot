"""Runtime command-registration test (requires REAL discord.py).

Catches the exact 2026-12-11 startup crash: app_commands.Group.__init__ and
Group.command() do NOT accept description_localizations in discord.py 2.7.1,
so the /role group as pushed in commit 965e423 raised

    TypeError: Group.__init__() got an unexpected keyword argument
    'description_localizations'

at import time (main.py line 16683) and the bot was DOWN until fixed.
AST-only tests cannot catch this - they never construct the Group - so this
test extracts the exact group/command nodes from main.py, executes them
against real discord.py, and calls to_dict() / get_translated_payload() on
every group and subcommand with the repo's real EcoTranslator.

Covers: /role group + give/revoke, /eco group + daily/work/pay/rob/balance,
/eco games subgroup + slots/rps/dice. Localizations are asserted through the
translator: Traditional Chinese for BOTH zh-TW and zh-CN (repo rule).

Run: python3 tests/test_command_registration_runtime.py
Skips (does not fail) when discord.py is not installed.
"""
import ast
import asyncio
import importlib.util
import pathlib
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

HAS_DISCORD = importlib.util.find_spec("discord") is not None
if HAS_DISCORD:
    import discord
    from discord import app_commands

# Functions whose exact definitions are executed against real discord.py.
_COMMAND_FUNCS = (
    "ecodaily", "ecowork", "ecopay", "ecorob", "ecobalance",
    "slots", "rps", "dice",
    "slots_error", "rps_error", "dice_error",
    "role_give", "role_revoke",
)


def _extract_runtime_nodes():
    """Group/command/translator nodes, exactly as written in main.py."""
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign):
            targets = [t.id for t in node.targets if isinstance(t, ast.Name)]
            if targets and targets[0] in ("eco_group", "games_group", "role_group", "COMMAND_I18N"):
                nodes.append(node)
        elif isinstance(node, ast.ClassDef) and node.name == "EcoTranslator":
            nodes.append(node)
        elif isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):
            f = node.value.func
            if (isinstance(f, ast.Attribute) and f.attr == "add_command"
                    and isinstance(f.value, ast.Name) and f.value.id == "eco_group"):
                nodes.append(node)  # eco_group.add_command(games_group)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in _COMMAND_FUNCS:
            nodes.append(node)
    return nodes


def _build_tree():
    """Exec the extracted nodes and wire them into a real CommandTree."""
    import typing
    ns = {
        "discord": discord, "app_commands": app_commands, "__name__": "__main__",
        "Optional": typing.Optional, "List": typing.List,
        "Dict": typing.Dict, "Union": typing.Union,
    }
    code = ast.Module(body=_extract_runtime_nodes(), type_ignores=[])
    exec(compile(code, "main.py-extracted", "exec"), ns)
    tree = app_commands.CommandTree(
        client=discord.Client(intents=discord.Intents.none())
    )  # offline construction only; never logged in
    tree.add_command(ns["eco_group"])
    tree.add_command(ns["role_group"])
    return tree, ns


# (qualified name, default description, zh-TW, zh-CN) - Traditional for both.
EXPECTED = [
    ("eco", "Economy", "經濟", "經濟"),
    ("eco games", "Economy mini-games", "經濟小遊戲", "經濟小遊戲"),
    ("eco daily", "Claim your daily reward", "領取每日獎勵", "領取每日獎勵"),
    ("eco work", "Go to work and earn money", "工作", "工作"),
    ("eco pay", "Pay money to another user", "轉帳給某人", "轉帳給某人"),
    ("eco rob", "Attempt to rob money from another user", "幹走某人的錢", "幹走某人的錢"),
    ("eco balance", "Check balance", "查看餘額", "查看餘額"),
    ("eco games slots", "Play the slot machine", "玩老虎機", "玩老虎機"),
    ("eco games rps", "Play rock paper scissors", "玩剪刀石頭布", "玩剪刀石頭布"),
    ("eco games dice", "Roll the dice against the bot", "跟機器人擲骰子比大小", "跟機器人擲骰子比大小"),
    ("role", "Role management commands", "身份組管理指令", "身份組管理指令"),
    ("role give", "Give a role to a member", "給予身份組至某人", "給予身份組至某人"),
    ("role revoke", "Revoke a role from a user", "移除某人的某個身份組", "移除某人的某個身份組"),
]


@unittest.skipUnless(HAS_DISCORD, "real discord.py not installed")
class RuntimeRegistrationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tree, cls.ns = _build_tree()
        cls.translator = cls.ns["EcoTranslator"]()
        cls.by_name = {}
        for cmd in cls.tree.get_commands():
            cls.by_name[cmd.qualified_name] = cmd
            for child in getattr(cmd, "commands", []):
                cls.by_name[child.qualified_name] = child
                for grand in getattr(child, "commands", []):
                    cls.by_name[grand.qualified_name] = grand

    def test_all_expected_commands_exist(self):
        for qname, *_ in EXPECTED:
            self.assertIn(qname, self.by_name, qname)
        # /eco slots/rps/dice must NOT exist as direct children of /eco.
        self.assertNotIn("eco slots", self.by_name)
        self.assertNotIn("eco rps", self.by_name)
        self.assertNotIn("eco dice", self.by_name)

    def test_groups_construct_and_nest(self):
        eco = self.by_name["eco"]
        games = self.by_name["eco games"]
        self.assertIs(games.parent, eco)
        self.assertIn(games, list(eco.commands))
        role = self.by_name["role"]
        self.assertIsNone(role.parent)

    def test_to_dict_does_not_raise(self):
        # The 2026-12-11 crash happened at construction; to_dict() is the
        # second half of the registration path (sync payload building).
        for qname, *_ in EXPECTED:
            obj = self.by_name[qname]
            payload = obj.to_dict(self.tree)
            self.assertEqual(payload["name"], qname.split()[-1], qname)

    def test_translated_payload_localizations(self):
        for qname, default, zh_tw, zh_cn in EXPECTED:
            obj = self.by_name[qname]
            payload = asyncio.run(obj.get_translated_payload(self.tree, self.translator))
            self.assertEqual(payload.get("description"), default, qname)
            locs = payload.get("description_localizations", {})
            self.assertEqual(locs.get("zh-TW"), zh_tw, qname)
            self.assertEqual(locs.get("zh-CN"), zh_cn, qname)

    def test_no_description_localizations_kwarg_in_source(self):
        # Guard against re-introducing the crashing kwarg anywhere.
        self.assertNotIn("description_localizations=", SRC)
        self.assertNotIn("description_localizations =", SRC)


if __name__ == "__main__":
    unittest.main(verbosity=2)
