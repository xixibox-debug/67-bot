"""Runtime games-views test (requires REAL discord.py).

Catches the exact 2026-12-11 live failure: /eco games slots replied
"Something went wrong. Please try /eco games slots again." because every
slots/dice view ended with ui.TextDisplay(""), and Discord's API requires
TextDisplay content to be 1-4000 chars, so the followup.send got HTTP 400
(50035 Invalid Form Body). discord.py does NOT check this locally and
to_components() passes the empty content through, so AST-only and stub-ui
tests cannot catch it - only building the real views and validating the
payload does.

The fix: trailing blank TextDisplay is "_ _" (renders blank; the welcome
cards use the same workaround). This test builds every games view from the
exact main.py code with real discord.py 2.7.1 and asserts every TextDisplay
content is 1..4000 chars. It FAILS on the pre-fix code (empty content) and
passes after the fix. The trailing "_ _" blanks themselves were later
removed entirely per user request (2026-12-11); the last item of every
slots/dice view is now the Container itself (see
test_last_item_is_the_container).

Also covers the follow-up requirement: the generic/system error handlers
(slots_error / rps_error / dice_error, and the _games_send_error helper)
must send the standard red Container (single TextDisplay, accent 0xF44F4F,
<:no_red:1573271076811841667>) as a PUBLIC message, never ephemeral.

Run: python3 tests/test_games_views_runtime.py
Skips (does not fail) when discord.py is not installed.
"""
import ast
import asyncio
import importlib.util
import logging
import pathlib
import secrets
import types
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

HAS_DISCORD = importlib.util.find_spec("discord") is not None
if HAS_DISCORD:
    import discord
    from discord import ui

FAKE_ECO = {}


def _fake_eco_get_row(gid, uid):
    return FAKE_ECO.get((str(gid), str(uid)), (0, "", 0, 0, 0, 0))


def _fake_eco_save_row(gid, uid, balance, last_daily="", last_work=0,
                       last_pay=0, last_rob=0, server_coins=0):
    FAKE_ECO[(str(gid), str(uid))] = (
        int(balance), last_daily, int(last_work), int(last_pay),
        int(last_rob), int(server_coins),
    )


# Nodes executed against real discord.py, exactly as written in main.py.
_EXTRACT = [
    "ECO_TEXT", "ECO_OK_COLOR", "ECO_FAIL_COLOR",
    "DICE_BLUE_EMOJI", "DICE_GREEN_EMOJI", "DICE_RED_EMOJI", "DICE_ROLL_EMOJI",
    "DICE_START_ACCENT", "DICE_WIN_ACCENT", "DICE_LOSE_ACCENT",
    "DICE_TIE_ACCENT", "GAMES_ERR_ACCENT",
    "SLOT_BLUE_EMOJI", "SLOT_HANDS_EMOJI", "SLOT_START_ACCENT",
    "SLOT_WIN_ACCENT", "SLOT_PAIR_ACCENT", "SLOT_LOSE_ACCENT",
    "SLOT_SPIN_EMOJIS", "SLOT_REVEAL_INTERVAL",
    "SLOTS_67", "SLOTS_STRIP", "SLOTS_REEL",
    "RPS_CHOICES", "RPS_BEATS",
    "_is_zh_locale", "L", "eco_card", "eco_view",
    "slots_multiplier", "slots_spin",
    "rps_outcome", "dice_roll", "dice_outcome",
    "_slots_reels_line", "_slots_spinning_view", "_slots_result_view",
    "SlotsLeverButton", "SlotsLeverView",
    "DiceRollButton", "DiceRollView", "_dice_result_view",
    "RpsChoiceButton", "RpsChoiceView",
    "_games_system_error_view", "_games_send_error",
    "slots_error", "rps_error", "dice_error",
]


def _extract_nodes():
    nodes = []
    for node in TREE.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if node.name in _EXTRACT:
                # The @<cmd>.error handlers are decorated with @slots.error etc.;
                # strip the decorator so the bare handler is testable.
                if node.name in ("slots_error", "rps_error", "dice_error"):
                    node = ast.AsyncFunctionDef(
                        name=node.name, args=node.args, body=node.body,
                        decorator_list=[], returns=node.returns,
                        type_params=getattr(node, "type_params", []),
                    )
                nodes.append(node)
        elif isinstance(node, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id in _EXTRACT for t in node.targets
        ):
            nodes.append(node)
    missing = set(_EXTRACT) - {
        (n.name if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
         else n.targets[0].id) for n in nodes
    }
    assert not missing, f"could not extract from main.py: {missing}"
    return nodes


def _build_ns():
    ns = {
        "__name__": "games_views_runtime",
        "discord": discord, "ui": ui, "app_commands": discord.app_commands,
        "asyncio": asyncio, "secrets": secrets, "logging": logging,
        "logger": logging.getLogger("test_games_views_runtime"),
        "SAFE_MENTIONS": discord.AllowedMentions(
            users=False, roles=False, everyone=False),
        "eco_get_row": _fake_eco_get_row,
        "eco_save_row": _fake_eco_save_row,
        "ensure_eco_user": lambda gid, uid: None,
    }
    code = ast.Module(body=_extract_nodes(), type_ignores=[])
    exec(compile(ast.fix_missing_locations(code), "main.py-extracted", "exec"), ns)
    return ns


class _FakeResponse:
    def __init__(self, parent):
        self.parent = parent
        self._done = False

    def is_done(self):
        return self._done

    async def defer(self, *args, **kwargs):
        self._done = True

    async def send_message(self, *args, **kwargs):
        self.parent.sent.append(("response", args, kwargs))
        self._done = True


class _FakeFollowup:
    def __init__(self, parent):
        self.parent = parent

    async def send(self, *args, **kwargs):
        self.parent.sent.append(("followup", args, kwargs))


class _FakeInteraction:
    def __init__(self, locale="en-US", uid=111, gid=222, response_done=False):
        self.locale = discord.Locale(locale)
        self.user = types.SimpleNamespace(id=uid)
        self.guild = types.SimpleNamespace(id=gid)
        self.guild_id = gid
        self.response = _FakeResponse(self)
        self.response._done = response_done
        self.followup = _FakeFollowup(self)
        self.sent = []

    async def edit_original_response(self, *args, **kwargs):
        pass


def _iter_text_displays(payload):
    """Yield every TextDisplay component dict in a to_components() payload."""
    if isinstance(payload, dict):
        if payload.get("type") == 10:
            yield payload
        for v in payload.values():
            yield from _iter_text_displays(v)
    elif isinstance(payload, list):
        for v in payload:
            yield from _iter_text_displays(v)


@unittest.skipUnless(HAS_DISCORD, "real discord.py not installed")
class GamesViewsRuntimeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ns = _build_ns()

    def _all_games_views(self):
        ns = self.ns
        FAKE_ECO[("222", "111")] = (2304558649489, "", 0, 0, 0, 0)
        views = []
        for locale in ("en-US", "zh-TW", "zh-CN"):
            inter = _FakeInteraction(locale=locale)
            views.append((f"SlotsLeverView {locale}", ns["SlotsLeverView"](inter, 100)))
            views.append((f"DiceRollView {locale}", ns["DiceRollView"](inter, 100, 4)))
            views.append((f"RpsChoiceView {locale}", ns["RpsChoiceView"](inter, 100)))
        inter = _FakeInteraction(locale="en-US")
        views.append(("slots spinning 0", ns["_slots_spinning_view"](inter)))
        for revealed in (1, 2, 3):
            views.append((f"slots spinning {revealed}",
                          ns["_slots_spinning_view"](inter, ("🍒", "🍒", "🍋"), revealed)))
        for mult, syms in ((50, ("7️⃣", "7️⃣", "7️⃣")), (10, ("🍒", "🍒", "🍒")),
                           (2, ("7️⃣", "7️⃣", "🍒")), (0, ("7️⃣", "🍒", "💰"))):
            views.append((f"slots result {mult}x",
                          ns["_slots_result_view"](inter, syms, mult, 100, 100 * mult, 999900)))
        for outcome in ("win", "draw", "lose"):
            views.append((f"dice result {outcome}",
                          ns["_dice_result_view"](inter, 4, 6, 100, 200, 1000, outcome)))
        return views

    def test_no_empty_text_display_content(self):
        """The 2026-12-11 live failure: trailing TextDisplay("") in every
        slots/dice view. Discord requires 1-4000 chars; empty content gets
        HTTP 400 on send. Fails on pre-fix main.py, passes after."""
        for label, view in self._all_games_views():
            for td in _iter_text_displays(view.to_components()):
                content = td.get("content", "")
                self.assertTrue(
                    1 <= len(content) <= 4000,
                    f"{label}: TextDisplay content length {len(content)} "
                    f"(Discord requires 1-4000): {content!r}",
                )

    def test_last_item_is_the_container(self):
        """2026-12-11 user request: ALL trailing blank TextDisplays removed
        ("全部拿掉"). The last item of every slots/dice view must be the
        Container itself (type 17) - no trailing "_ _" (or "") TextDisplay
        may remain anywhere in the view. (The "_ _" blank was the ba9b3ed
        fix for the live TextDisplay("") 400 failure; the user then asked
        for the blanks to be gone entirely.)"""
        ns = self.ns
        views = []
        for locale in ("en-US", "zh-TW", "zh-CN"):
            inter = _FakeInteraction(locale=locale)
            views.append((f"slots start {locale}",
                          ns["SlotsLeverView"](inter, 100)))
            views.append((f"dice start {locale}",
                          ns["DiceRollView"](inter, 100, 4)))
            views.append((f"slots spinning {locale}",
                          ns["_slots_spinning_view"](inter)))
            views.append((f"slots result 50x {locale}",
                          ns["_slots_result_view"](inter, ("7️⃣", "7️⃣", "7️⃣"),
                                                   50, 100, 5000, 5400)))
            views.append((f"dice result win {locale}",
                          ns["_dice_result_view"](inter, 4, 6, 100, 200, 1000, "win")))
        for label, view in views:
            items = view.to_components()
            self.assertEqual(items[-1]["type"], 17, label)
            for td in _iter_text_displays(items):
                self.assertNotIn(td.get("content", ""), ("", "_ _"), label)

    def test_system_error_view_format(self):
        """Public red Container, exact accent/emoji, informative text kept."""
        view = self.ns["_games_system_error_view"](
            "Something went wrong. Please try /eco games slots again.")
        comps = view.to_components()
        self.assertEqual(len(comps), 1)
        card = comps[0]
        self.assertEqual(card["type"], 17)  # Container
        self.assertEqual(card["accent_color"], 0xF44F4F)
        self.assertEqual(len(card["components"]), 1)
        text = card["components"][0]["content"]
        self.assertIn("<:no_red:1573271076811841667>", text)
        self.assertIn("Something went wrong. Please try /eco games slots again.", text)

    def _run_error_handler(self, name, response_done):
        inter = _FakeInteraction(locale="en-US", response_done=response_done)
        asyncio.run(self.ns[name](inter, RuntimeError("boom")))
        self.assertEqual(len(inter.sent), 1)
        kind, args, kwargs = inter.sent[0]
        self.assertEqual(kind, "followup" if response_done else "response")
        self.assertNotIn("ephemeral", kwargs, f"{name} must send PUBLIC, never ephemeral")
        self.assertIn("view", kwargs)
        return kwargs["view"].to_components()

    def test_error_handlers_send_public_red_container(self):
        """slots/rps/dice @error handlers: red Container, public, retry text."""
        for name, game in (("slots_error", "slots"), ("rps_error", "rps"),
                           ("dice_error", "dice")):
            for response_done in (False, True):
                comps = self._run_error_handler(name, response_done)
                self.assertEqual(len(comps), 1, f"{name} done={response_done}")
                card = comps[0]
                self.assertEqual(card["type"], 17, f"{name} done={response_done}")
                self.assertEqual(card["accent_color"], 0xF44F4F, f"{name} done={response_done}")
                text = card["components"][0]["content"]
                self.assertIn("<:no_red:1573271076811841667>", text, name)
                self.assertIn(f"Please try /eco games {game} again.", text, name)

    def test_games_send_error_helper_is_public_red_container(self):
        inter = _FakeInteraction(locale="en-US")
        asyncio.run(self.ns["_games_send_error"](inter, "boom"))
        kind, args, kwargs = inter.sent[0]
        self.assertNotIn("ephemeral", kwargs)
        card = kwargs["view"].to_components()[0]
        self.assertEqual(card["accent_color"], 0xF44F4F)
        self.assertIn("boom", card["components"][0]["content"])

    def test_slots_separator_between_section_and_text(self):
        """2026-12-11 user report: in the live slots cards the reels line and
        the payout/result text below it looked merged. A Separator cannot be
        a child of a Section, so every slots card is now Section(reels only)
        + Separator + payout/result TextDisplay. Assert that shape in the
        real to_components() payloads (type 9 Section, 14 Separator,
        10 TextDisplay), and that no Section holds more than one
        TextDisplay. Dice/RPS views are out of scope for this change."""
        slots_views = []
        for locale in ("en-US", "zh-TW", "zh-CN"):
            inter = _FakeInteraction(locale=locale)
            slots_views.append((f"start {locale}",
                                self.ns["SlotsLeverView"](inter, 100)))
        inter = _FakeInteraction(locale="en-US")
        slots_views.append(("spinning 0", self.ns["_slots_spinning_view"](inter)))
        for revealed in (1, 2, 3):
            slots_views.append((f"spinning {revealed}",
                                self.ns["_slots_spinning_view"](
                                    inter, ("🍒", "🍒", "🍋"), revealed)))
        for mult, syms in ((50, ("7️⃣", "7️⃣", "7️⃣")), (10, ("🍒", "🍒", "🍒")),
                           (2, ("7️⃣", "7️⃣", "🍒")), (0, ("7️⃣", "🍒", "💰"))):
            slots_views.append((f"result {mult}x",
                                self.ns["_slots_result_view"](
                                    inter, syms, mult, 100, 100 * mult, 999900)))
        self.assertTrue(slots_views)
        for label, view in slots_views:
            comps = view.to_components()
            card = comps[0]
            self.assertEqual(card["type"], 17, label)
            children = card["components"]
            for i, child in enumerate(children):
                if child["type"] == 9:  # Section
                    texts = [c for c in child["components"]
                             if c["type"] == 10]
                    self.assertEqual(len(texts), 1,
                                     f"{label}: Section must hold exactly "
                                     "one TextDisplay (the reels line)")
                    self.assertEqual(children[i + 1]["type"], 14,
                                     f"{label}: Separator must follow Section")
                    self.assertEqual(children[i + 2]["type"], 10,
                                     f"{label}: payout/result TextDisplay "
                                     "must follow the Separator")

    def test_no_empty_text_display_literal_in_games_views(self):
        """Guard against re-introducing TextDisplay("") in the slots/dice
        view builders (the exact lines that caused the live failure)."""
        for fn in ("_dice_result_view", "DiceRollView",
                   "_slots_spinning_view", "_slots_result_view", "SlotsLeverView"):
            for node in TREE.body:
                if isinstance(node, (ast.FunctionDef, ast.ClassDef)) and node.name == fn:
                    src = ast.get_source_segment(SRC, node)
                    self.assertNotIn('TextDisplay("")', src, fn)


if __name__ == "__main__":
    unittest.main(verbosity=2)
