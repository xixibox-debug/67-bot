import ast
import re
import unittest
from pathlib import Path


MAIN = Path(__file__).resolve().parents[1] / "main.py"


def const_str(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.Call) and ast.unparse(node.func).endswith("locale_str"):
        return const_str(node.args[0])
    return None


def joined_str(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left = joined_str(node.left)
        right = joined_str(node.right)
        if left is not None and right is not None:
            return left + right
    return None


class HelpEmbedTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = MAIN.read_text(encoding="utf-8")
        cls.tree = ast.parse(cls.source)

        # Resolve app_commands.Group variables and their parent relationships.
        group_names = {}
        group_parents = {}
        for node in ast.walk(cls.tree):
            if isinstance(node, ast.Assign) and len(node.targets) == 1:
                target = node.targets[0]
                if (
                    isinstance(target, ast.Name)
                    and isinstance(node.value, ast.Call)
                    and ast.unparse(node.value.func) == "app_commands.Group"
                ):
                    for keyword in node.value.keywords:
                        if keyword.arg == "name":
                            group_names[target.id] = const_str(keyword.value)
            if isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):
                call = node.value
                if (
                    isinstance(call.func, ast.Attribute)
                    and call.func.attr == "add_command"
                    and len(call.args) == 1
                    and isinstance(call.args[0], ast.Name)
                ):
                    parent = ast.unparse(call.func.value)
                    group_parents[call.args[0].id] = None if parent == "bot.tree" else parent

        def group_path(var):
            parts = []
            while var is not None:
                parts.append(group_names[var])
                var = group_parents.get(var)
            return " ".join(reversed(parts))

        cls.slash = {}
        cls.context = {}
        cls.owner_only = set()
        cls.permission_gated = set()
        for node in ast.walk(cls.tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            owner_only = "bot.is_owner(interaction.user)" in ast.unparse(node)
            permission_gated = any(
                "app_commands.checks.has_permissions" in ast.unparse(decorator)
                for decorator in node.decorator_list
            )
            for decorator in node.decorator_list:
                if not isinstance(decorator, ast.Call):
                    continue
                func = ast.unparse(decorator.func)
                kwargs = {kw.arg: kw.value for kw in decorator.keywords if kw.arg}
                name = const_str(kwargs.get("name")) if "name" in kwargs else None
                if name is None:
                    continue
                if func == "bot.tree.context_menu":
                    cls.context[name] = node
                    continue
                if not func.endswith(".command"):
                    continue
                owner_var = func.rsplit(".", 1)[0]
                path = name if owner_var == "bot.tree" else f"{group_path(owner_var)} {name}"
                description = const_str(kwargs.get("description")) if "description" in kwargs else None
                cls.slash[path] = description
                if owner_only:
                    cls.owner_only.add(path)
                if permission_gated:
                    cls.permission_gated.add(path)

        help_fn = next(
            node
            for node in cls.tree.body
            if isinstance(node, ast.AsyncFunctionDef) and node.name == "help_cmd"
        )
        cls.help_fn = help_fn
        cls.fields = []
        cls.embed_call = None
        cls.send_call = None
        for node in ast.walk(help_fn):
            if not isinstance(node, ast.Call):
                continue
            func = ast.unparse(node.func)
            if func == "discord.Embed":
                cls.embed_call = node
            elif func == "embed.add_field":
                kwargs = {kw.arg: kw.value for kw in node.keywords if kw.arg}
                cls.fields.append((const_str(kwargs["name"]), joined_str(kwargs["value"])))
            elif func == "interaction.response.send_message":
                cls.send_call = node

    def help_entries(self):
        entries = {}
        for field_name, value in self.fields:
            self.assertIsNotNone(value, field_name)
            for line in value.splitlines():
                match = re.fullmatch(r"`([^`]+)` — (.+)", line)
                self.assertIsNotNone(match, line)
                key = match.group(1)
                # help 行帶參數提示（`/tts content: …`、`/ai prompt: [image:]`、
                # `/ai-memory view switch:`），正規化成註冊名（/tts、/ai、
                # /ai-memory view）；保留 main.py 說明文字（參數提示有用）。
                # 其他兩段式指令（afk voice、owner …）不受影響。
                if ":" in key:
                    kept = []
                    for token in key.split(" "):
                        if ":" in token:
                            break
                        kept.append(token)
                    key = " ".join(kept)
                entries[key] = (field_name, match.group(2))
        return entries

    def test_registration_inventory(self):
        # 知識層暫緩（OSLF 2026-12-21）：/ai-knowledge-* 六指令不註冊，52-6=46（含 /counterfeit）
        self.assertEqual(len(self.slash), 46)
        self.assertEqual(
            self.owner_only,
            {
                "addpaidserver",
                "removepaidserver",
                "owner addservercoin",
                "owner setservercoin",
                "owner ai ban",
                "owner ai unban",
            },
        )
        self.assertEqual(set(self.context), {"User Avatar", "User Banner"})

    def test_help_lists_every_non_owner_command_with_description(self):
        entries = self.help_entries()
        for path, description in self.slash.items():
            if path in self.owner_only:
                continue
            key = f"/{path}"
            self.assertIn(key, entries)
            self.assertEqual(entries[key][1], description, key)
        for name in self.context:
            self.assertIn(name, entries)
            self.assertEqual(entries[name][0], "Context Menu Commands")
        self.assertEqual(len(entries), 42)  # 48-6 knowledge 暫緩（含 /counterfeit）

    def test_owner_only_commands_are_absent(self):
        help_text = "\n".join(value for _, value in self.fields)
        for path in self.owner_only:
            self.assertNotIn(path, help_text)
        self.assertNotIn("/owner", help_text)
        self.assertNotIn("Owner Only", help_text)

    def test_admin_user_grouping(self):
        entries = self.help_entries()
        # manualmsg is described/intended as moderators-only and afk voice has
        # an in-body Manage Channels gate, in addition to decorator-gated
        # commands. Everything else non-owner is a user command.
        expected_admin = self.permission_gated | {"manualmsg", "afk voice"}
        actual_admin = {
            key[1:]
            for key, (field, _) in entries.items()
            if key.startswith("/") and field == "Admin Commands"
        }
        actual_user = {
            key[1:]
            for key, (field, _) in entries.items()
            if key.startswith("/") and field in ("User Commands", "67+AI Commands")
        }
        self.assertEqual(actual_admin, expected_admin)
        self.assertEqual(
            actual_user,
            set(self.slash) - self.owner_only - expected_admin,
        )
        self.assertEqual(len(actual_admin), 16)
        self.assertEqual(len(actual_user), 24)  # 30-6 knowledge 暫緩（含 /counterfeit）

    def test_embed_style_and_discord_limits(self):
        self.assertEqual(
            [name for name, _ in self.fields],
            ["Admin Commands", "User Commands", "67+AI Commands", "Context Menu Commands"],
        )
        embed_kwargs = {kw.arg: kw.value for kw in self.embed_call.keywords if kw.arg}
        self.assertEqual(const_str(embed_kwargs["title"]), "Bot Help Menu")
        self.assertEqual(ast.unparse(embed_kwargs["color"]), "discord.Color.gold()")

        help_source = ast.unparse(self.help_fn)
        self.assertIn("interaction.guild.name", help_source)
        self.assertIn("｜67", help_source)

        send_kwargs = {kw.arg: kw.value for kw in self.send_call.keywords if kw.arg}
        self.assertEqual(ast.unparse(send_kwargs["embed"]), "embed")
        self.assertIs(send_kwargs["ephemeral"].value, True)

        for name, value in self.fields:
            self.assertLessEqual(len(name), 256)
            self.assertLessEqual(len(value), 1024, name)
        total = len("Bot Help Menu") + len("Guild｜67")
        total += sum(len(name) + len(value) for name, value in self.fields)
        self.assertLessEqual(total, 6000)


if __name__ == "__main__":
    unittest.main()
