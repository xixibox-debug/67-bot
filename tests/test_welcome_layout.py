"""Tests for the welcome/goodbye Container layout (mention on top, no footer).

- Welcome view order is [mention TextDisplay, Container] - the @mention sits
  ABOVE the card like the old embed version, and no "{guild}｜67" footer
  appears anywhere in the payload.
- Goodbye view is [Container] only, no footer.
- Welcome settings Modal preview keeps its confirmation text below the card,
  footer dropped.
- Edge cases preserved: empty title/description fall back to "_ _" (empty
  TextDisplay("") is rejected by Discord with HTTP 400), accent colour 0 maps
  to None, empty leading/trailing text adds no component at all.
- Call sites: welcome passes leading_text=member.mention and sends with
  allowed_mentions=ANNOUNCE_MENTIONS (users=True keeps the member ping,
  everyone/roles blocked so templates cannot @everyone); goodbye passes
  neither leading nor trailing text; modal trailing text has no footer.

The builder is extracted verbatim from main.py and constructed with real
discord.py (skips when not installed).
"""
import ast
import importlib.util
import json
import pathlib
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

HAS_DISCORD = importlib.util.find_spec("discord") is not None
if HAS_DISCORD:
    import discord
    from discord import ui


def _extract_builder():
    for node in TREE.body:
        if isinstance(node, ast.FunctionDef) and node.name == "build_welcome_goodbye_view":
            mod = ast.Module(body=[node], type_ignores=[])
            ast.fix_missing_locations(mod)
            ns = {"discord": discord, "ui": ui}
            exec(compile(mod, str(MAIN), "exec"), ns)
            return ns["build_welcome_goodbye_view"]
    raise AssertionError("build_welcome_goodbye_view not found in main.py")


def _call_sites():
    """All build_welcome_goodbye_view(...) call nodes in main.py."""
    calls = []
    for node in ast.walk(TREE):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "build_welcome_goodbye_view"
        ):
            calls.append(node)
    return calls


@unittest.skipUnless(HAS_DISCORD, "discord.py not installed")
class WelcomeLayoutTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.build = staticmethod(_extract_builder())

    def _payload(self, view):
        return view.to_components()

    def test_welcome_mention_above_container_no_footer(self):
        view = self.build(
            "Hey, welcome to OSLF Integration!!!",
            "You are the 240 member here!",
            discord.Color(0x54A7DD),
            thumbnail_url="https://cdn.example/avatar.png",
            leading_text="<@123456789>",
        )
        comps = self._payload(view)
        self.assertEqual([c["type"] for c in comps], [10, 17])  # TextDisplay, Container
        self.assertEqual(comps[0]["content"], "<@123456789>")
        self.assertNotIn("｜67", json.dumps(comps, ensure_ascii=False))

    def test_goodbye_container_only_no_footer(self):
        view = self.build(
            "Metz has leave the server",
            "Whyyyyyy u leave us?????",
            discord.Color(0xE74C3C),
            thumbnail_url="https://cdn.example/avatar.png",
        )
        comps = self._payload(view)
        self.assertEqual([c["type"] for c in comps], [17])  # Container only
        self.assertNotIn("｜67", json.dumps(comps, ensure_ascii=False))

    def test_modal_preview_keeps_confirmation_no_footer(self):
        view = self.build(
            "Hey, welcome to OSLF Integration!!!",
            "You are the 240 member here!",
            discord.Color(0x54A7DD),
            thumbnail_url="https://cdn.example/avatar.png",
            trailing_text="✅ **Embed Text Content Saved!** Preview:",
        )
        comps = self._payload(view)
        self.assertEqual([c["type"] for c in comps], [17, 10])  # Container, confirmation
        self.assertEqual(
            comps[1]["content"], "✅ **Embed Text Content Saved!** Preview:"
        )
        self.assertNotIn("｜67", json.dumps(comps, ensure_ascii=False))

    def test_empty_leading_trailing_add_nothing(self):
        view = self.build("Title", "Desc", 0x54A7DD, leading_text="", trailing_text="  ")
        self.assertEqual([c["type"] for c in self._payload(view)], [17])

    def test_edge_cases_preserved(self):
        # Empty title with thumbnail -> Section text "_ _"; empty desc -> "_ _".
        view = self.build(
            "", "", discord.Color(0x54A7DD),
            thumbnail_url="https://cdn.example/avatar.png",
        )
        container = self._payload(view)[0]
        section, desc = container["components"]
        self.assertEqual(section["type"], 9)  # Section
        self.assertEqual(section["components"][0]["content"], "_ _")
        self.assertEqual(desc["content"], "_ _")
        # No thumbnail -> plain bold title TextDisplay inside the Container.
        view = self.build("Welcome!", "Desc", 0x54A7DD)
        container = self._payload(view)[0]
        self.assertEqual(container["components"][0]["content"], "**Welcome!**")
        # Accent 0 / Colour(0) -> no accent bar (None), never black.
        for accent in (0, discord.Color(0)):
            view = self.build("T", "D", accent)
            self.assertIsNone(self._payload(view)[0].get("accent_color"))
        # Real accent preserved.
        view = self.build("T", "D", discord.Color(0xE74C3C))
        self.assertEqual(self._payload(view)[0]["accent_color"], 0xE74C3C)


class CallSiteTest(unittest.TestCase):
    def test_three_call_sites(self):
        calls = _call_sites()
        self.assertEqual(len(calls), 3)
        by_kwargs = []
        for call in calls:
            by_kwargs.append({kw.arg: kw.value for kw in call.keywords})
        # Welcome: leading_text=member.mention, no trailing_text.
        welcome = [k for k in by_kwargs if "leading_text" in k]
        self.assertEqual(len(welcome), 1)
        lead = welcome[0]["leading_text"]
        self.assertIsInstance(lead, ast.Attribute)
        self.assertEqual(lead.attr, "mention")
        self.assertNotIn("trailing_text", welcome[0])
        # Goodbye: neither leading nor trailing.
        goodbye = [k for k in by_kwargs if "leading_text" not in k and "trailing_text" not in k]
        self.assertEqual(len(goodbye), 1)
        # Modal preview: trailing confirmation, no footer text.
        modal = [k for k in by_kwargs if "trailing_text" in k]
        self.assertEqual(len(modal), 1)
        trail = modal[0]["trailing_text"]
        self.assertIsInstance(trail, ast.Constant)
        self.assertIn("Embed Text Content Saved!", trail.value)
        self.assertNotIn("｜67", trail.value)

    def test_welcome_send_keeps_ping(self):
        # The welcome/goodbye channel.send must use ANNOUNCE_MENTIONS:
        # users=True keeps the leading @mention pinging the member, while
        # everyone/roles=False stops templates pinging @everyone/@here/roles.
        funcs = {
            node.name: node
            for node in TREE.body
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
            and node.name in ("on_member_join", "send_goodbye_message")
        }
        self.assertEqual(set(funcs), {"on_member_join", "send_goodbye_message"})
        for name, func in funcs.items():
            sends = [
                node
                for node in ast.walk(func)
                if isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr == "send"
                and any(kw.arg == "view" for kw in node.keywords)
            ]
            self.assertEqual(len(sends), 1, name)
            kw = {k.arg: k.value for k in sends[0].keywords}
            self.assertIn("allowed_mentions", kw, name)
            self.assertIsInstance(kw["allowed_mentions"], ast.Name, name)
            self.assertEqual(kw["allowed_mentions"].id, "ANNOUNCE_MENTIONS", name)


if __name__ == "__main__":
    unittest.main()
