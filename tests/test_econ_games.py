"""Offline tests for economy mini-games (/slots, /rps, /dice) + /eco toggles/configs.

discord.py is not installed here, so the pure functions/constants are extracted
from main.py via AST and exec'd against stub discord/ui modules and fake
eco_get_row / eco_save_row / db_connect backends.

Run: python3 tests/test_econ_games.py
Covers (per the build briefs + the disabled-Container correction):
- slots payout table (all combos), RPS 9-combo matrix, dice win/lose/tie
- bet validation (0/negative/below min/above half-balance/over balance/boundaries)
  + the too-poor edge (balance < 2x min bet: no legal bet, clear message)
  + user-specified V2 bet-error cards (Insufficient Balance / gambe too much,
    red 0xF44F4F + no_red), sent PUBLIC (never ephemeral) at slash time and
    at every click-time revalidation, in all three games
- cooldown claim (second call rejected, after window allowed)
- settle idempotency (concurrent double-settle moves balance exactly once)
  + settle re-validates the bet inside the lock (balance moved since slash)
- /eco games dice self-roll flow (V2 start/win/lose/tie cards, exact text/emoji/
  accents; click settles once, timeout deducts nothing, non-owner blocked)
  + user-specified yellow tie card (dice_yellow 0xCBB100, "You also rolled" /
  "你也丟出了", "It's a tie / 平手"), replacing the agent-added blue tie card
- /eco games slots lever flow (V2 start card with bet amount, spinning card,
  staged one-by-one reel reveal, user-specified result cards: pair yellow /
  triple-7 green / lose red; 10x trips card is agent-derived in the same
  format; NO Play-again button on the result cards)
- per-command toggles for all 8 commands: helper + AST wiring (check runs before
  any eco_save_row / _games_settle) + the public disabled Container
  (exact text/emoji/accent 0xF44F4F, NOT ephemeral, no extra notice)
- daily_amount default 100 + configured value; work jobs (defaults, invalid
  config fallback, roll success/fail); rob range formula (percent 33-50 default / fixed range, balance cap, min>max swap)
"""
import ast
import asyncio
import json
import logging
import pathlib
import random
import secrets
import sqlite3
import tempfile
import time
import types
import unittest
from contextlib import contextmanager

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

ECON_GAMES_DDL = """
CREATE TABLE economy_games (
    guild_id TEXT PRIMARY KEY,
    slots_enabled INTEGER DEFAULT 1,
    rps_enabled INTEGER DEFAULT 1,
    dice_enabled INTEGER DEFAULT 1,
    min_bet INTEGER DEFAULT 10,
    max_bet INTEGER DEFAULT 1000,
    cooldown_seconds INTEGER DEFAULT 5,
    eco_daily_enabled INTEGER DEFAULT 1,
    eco_work_enabled INTEGER DEFAULT 1,
    eco_pay_enabled INTEGER DEFAULT 1,
    eco_rob_enabled INTEGER DEFAULT 1,
    eco_balance_enabled INTEGER DEFAULT 1,
    daily_amount INTEGER DEFAULT 100,
    work_jobs TEXT,
    rob_success_chance INTEGER DEFAULT 33,
    rob_steal_percent INTEGER DEFAULT 20,
    rob_steal_max INTEGER DEFAULT 500,
    rob_steal_fixed INTEGER DEFAULT 50,
    rob_fail_penalty INTEGER DEFAULT 100,
    rob_steal_mode TEXT DEFAULT 'percent',
    rob_steal_percent_min INTEGER DEFAULT 33,
    rob_steal_percent_max INTEGER DEFAULT 50,
    rob_steal_fixed_min INTEGER DEFAULT 50,
    rob_steal_fixed_max INTEGER DEFAULT 500,
    rob_steal_robber_percent_min INTEGER DEFAULT 33,
    rob_steal_robber_percent_max INTEGER DEFAULT 50,
    rob_fail_mode TEXT,
    rob_fail_fixed_min INTEGER,
    rob_fail_fixed_max INTEGER,
    rob_fail_robber_percent_min INTEGER,
    rob_fail_robber_percent_max INTEGER,
    rob_fail_victim_percent_min INTEGER,
    rob_fail_victim_percent_max INTEGER
)
"""

# ---- stub discord / ui (records construction args) ----------------------
class _Rec:
    def __init__(self, *args, **kwargs):
        self.args, self.kwargs = args, kwargs
    def __repr__(self):
        return f"{type(self).__name__}{self.args}{self.kwargs}"


class _TextDisplay(_Rec):
    pass


class _Separator(_Rec):
    pass


class _Container(_Rec):
    pass


class _LayoutView(_Rec):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.items = []
        self.stopped = False

    def add_item(self, item):
        self.items.append(item)

    def stop(self):
        self.stopped = True


class _ActionRow(_Rec):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.items = list(args)

    def add_item(self, item):
        self.items.append(item)


class _Section(_Rec):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.accessory = kwargs.get("accessory")


class _Button(_Rec):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.disabled = kwargs.get("disabled", False)
        self.style = kwargs.get("style")
        self.label = kwargs.get("label")
        self.emoji = kwargs.get("emoji")
        self.view = None


ui = types.SimpleNamespace(
    TextDisplay=_TextDisplay,
    Separator=_Separator,
    Container=_Container,
    LayoutView=_LayoutView,
    ActionRow=_ActionRow,
    Section=_Section,
    Button=_Button,
)
discord = types.SimpleNamespace(
    Interaction=type("Interaction", (), {}),
    ButtonStyle=types.SimpleNamespace(primary=1, secondary=2, success=3),
)

# ---- fake backends -------------------------------------------------------
TEST_DB = {"path": None}
FAKE_ECO = {}


def _fake_db_connect():
    conn = sqlite3.connect(TEST_DB["path"], timeout=30.0)
    return conn


def _fake_eco_get_row(gid, uid):
    return FAKE_ECO.get((str(gid), str(uid)), (0, "", 0, 0, 0, 0))


def _fake_eco_save_row(gid, uid, balance, last_daily="", last_work=0,
                       last_pay=0, last_rob=0, server_coins=0):
    FAKE_ECO[(str(gid), str(uid))] = (
        int(balance), last_daily, int(last_work), int(last_pay),
        int(last_rob), int(server_coins),
    )


NS = {
    "__name__": "econ_games_test",
    "json": json,
    "random": random,
    "secrets": secrets,
    "time": time,
    "asyncio": asyncio,
    "sqlite3": sqlite3,
    "logging": logging,
    "logger": logging.getLogger("test_econ_games"),
    "db_connect": _fake_db_connect,
    "eco_get_row": _fake_eco_get_row,
    "eco_save_row": _fake_eco_save_row,
    "discord": discord,
    "ui": ui,
    "SAFE_MENTIONS": None,
}


def _extract(names):
    nodes = []
    for node in TREE.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name in names:
            nodes.append(node)
        elif isinstance(node, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id in names for t in node.targets
        ):
            nodes.append(node)
        elif (
            isinstance(node, ast.AnnAssign)
            and isinstance(node.target, ast.Name)
            and node.target.id in names
        ):
            nodes.append(node)
    missing = set(names) - {
        (n.name if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
         else (n.target.id if isinstance(n, ast.AnnAssign) else n.targets[0].id))
        for n in nodes
    }
    assert not missing, f"could not extract from main.py: {missing}"
    mod = ast.Module(body=nodes, type_ignores=[])
    exec(compile(ast.fix_missing_locations(mod), str(MAIN), "exec"), NS)


_EXTRACT = [
    "ECON_GAMES_DEFAULTS", "ECON_COMMAND_TOGGLES", "ECON_WORK_DEFAULT_JOBS",
    "ECO_TEXT", "ECO_OK_COLOR", "ECO_FAIL_COLOR",
    "DICE_BLUE_EMOJI", "DICE_GREEN_EMOJI", "DICE_RED_EMOJI", "DICE_ROLL_EMOJI",
    "DICE_START_ACCENT", "DICE_WIN_ACCENT", "DICE_LOSE_ACCENT",
    "DICE_TIE_ACCENT", "GAMES_ERR_ACCENT",
    "SLOT_BLUE_EMOJI", "SLOT_HANDS_EMOJI", "SLOT_START_ACCENT",
    "SLOT_WIN_ACCENT", "SLOT_PAIR_ACCENT", "SLOT_LOSE_ACCENT",
    "SLOT_SPIN_EMOJIS", "SLOT_REVEAL_INTERVAL",
    "SLOTS_67", "SLOTS_STRIP", "SLOTS_REEL",
    "RPS_CHOICES", "RPS_BEATS",
    "econ_games_cooldowns", "econ_games_locks",
    "_econ_games_normalize_settings", "econ_games_settings",
    "econ_command_enabled",
    "econ_work_jobs", "econ_work_roll", "econ_work_job_display_name",
    "rob_range_amount", "rob_steal_amount", "rob_fail_amount", "econ_rob_roll",
    "slots_multiplier", "slots_spin",
    "rps_outcome", "dice_roll", "dice_outcome",
    "validate_bet_range", "validate_bet",
    "games_cooldown_claim", "_get_econ_games_lock", "_games_settle",
    "L", "eco_card", "_games_bet_error_text", "_games_bet_error_view",
    "_games_send_bet_error", "_games_send_disabled",
    "_games_send_settle_error", "_games_slash_prelude",
    "_games_immediate_result_view",
    "_is_zh_locale", "_games_disabled_view",
    "_dice_result_view", "DiceRollButton", "DiceRollView",
    "_slots_reels_line", "_slots_spinning_view", "_slots_result_view",
    "SlotsLeverButton", "SlotsLeverView",
    "RpsChoiceButton", "RpsChoiceView",
    "EconGamesPlayAgainButton", "EconGamesPlayAgainView",
]
_extract(_EXTRACT)

# ensure_eco_user touches the real DB_PATH + economy table; the offline
# harness uses the fake eco-row backend, so stub it to a no-op read.
NS["ensure_eco_user"] = lambda gid, uid: _fake_eco_get_row(gid, uid)


def _src_of(name):
    """Source segment of a top-level function/class in main.py (for wiring checks)."""
    for node in TREE.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name == name:
            return ast.get_source_segment(SRC, node)
    raise AssertionError(f"function/class {name} not found in main.py")


def _decorator_source(name):
    """Full source (decorators + def) of a command function."""
    lines = SRC.splitlines()
    for node in TREE.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name:
            start = min(d.lineno for d in node.decorator_list) if node.decorator_list else node.lineno
            end = node.end_lineno
            return "\n".join(lines[start - 1:end])
    raise AssertionError(f"function {name} not found in main.py")


def _fake_interaction(locale_value="en-US"):
    return types.SimpleNamespace(locale=types.SimpleNamespace(value=locale_value))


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


class _FakeMessage:
    def __init__(self):
        self.edits = []

    async def edit(self, *args, **kwargs):
        self.edits.append((args, kwargs))


class _FakeInteraction:
    """Fake discord.Interaction for button-callback tests."""

    def __init__(self, locale_value="en-US", user_id=111, guild_id="g1"):
        self.locale = types.SimpleNamespace(value=locale_value)
        self.user = types.SimpleNamespace(id=user_id)
        self.guild_id = guild_id
        self.guild = types.SimpleNamespace(id=guild_id)
        self.response = _FakeResponse(self)
        self.followup = _FakeFollowup(self)
        self.sent = []
        self.edits = []

    async def edit_original_response(self, *args, **kwargs):
        self.edits.append((args, kwargs))


@contextmanager
def _fixed_player_roll(roll):
    """Force the dice self-roll to `roll` (1-6) by stubbing NS secrets."""
    old = NS["secrets"]
    NS["secrets"] = types.SimpleNamespace(randbelow=lambda n: roll - 1)
    try:
        yield
    finally:
        NS["secrets"] = old


def _make_dice_view(locale_value="en-US", amount=100, bot_roll=4, user_id=111):
    """DiceRollView with its button's .view wired (the stub ui can't do it)."""
    view = NS["DiceRollView"](_FakeInteraction(locale_value, user_id=user_id), amount, bot_roll)
    view.roll_button.view = view
    return view


def _make_slots_view(locale_value="en-US", amount=100, user_id=111):
    """SlotsLeverView with its lever button's .view wired (the stub ui can't do it)."""
    view = NS["SlotsLeverView"](_FakeInteraction(locale_value, user_id=user_id), amount)
    view.lever_button.view = view
    return view


@contextmanager
def _fixed_slots_spin(symbols):
    """Force slots_spin() to return `symbols` in order by stubbing NS secrets.choice."""
    it = iter(symbols)
    old = NS["secrets"]
    NS["secrets"] = types.SimpleNamespace(
        choice=lambda seq: next(it),
        randbelow=old.randbelow,
    )
    try:
        yield
    finally:
        NS["secrets"] = old


@contextmanager
def _no_reveal_delay():
    """Skip the 2s per-reel reveal interval in click tests (the interval
    value itself is asserted separately); restores SLOT_REVEAL_INTERVAL
    afterwards."""
    old = NS["SLOT_REVEAL_INTERVAL"]
    NS["SLOT_REVEAL_INTERVAL"] = 0
    try:
        yield
    finally:
        NS["SLOT_REVEAL_INTERVAL"] = old


def _make_rps_view(locale_value="en-US", amount=100, user_id=111):
    """RpsChoiceView with each choice button's .view wired."""
    view = NS["RpsChoiceView"](_FakeInteraction(locale_value, user_id=user_id), amount)
    for b in view.choice_buttons:
        b.view = view
    return view


def _make_play_again_view(game, amount, user_id=111):
    """EconGamesPlayAgainView (no result card) with its button's .view wired."""
    view = NS["EconGamesPlayAgainView"](user_id, game, amount, "🔄 Play again")
    btn = view.items[0].items[0]
    btn.view = view
    return view, btn


class EconGamesTestCase(unittest.TestCase):
    def setUp(self):
        NS["econ_games_cooldowns"].clear()
        NS["econ_games_locks"].clear()
        FAKE_ECO.clear()
        self._tmp = tempfile.TemporaryDirectory()
        TEST_DB["path"] = str(pathlib.Path(self._tmp.name) / "bot.db")
        conn = sqlite3.connect(TEST_DB["path"])
        conn.execute(ECON_GAMES_DDL)
        conn.commit()
        conn.close()

    def tearDown(self):
        self._tmp.cleanup()

    def _public_card_send(self, ix, idx=0):
        """Assert send idx is a PUBLIC (no ephemeral flag) single-card view
        send; return (kind, card, card_text)."""
        kind, args, kwargs = ix.sent[idx]
        self.assertNotIn("ephemeral", kwargs, f"{kind} send must be public")
        self.assertEqual(args, (), "card sends carry no positional text")
        self.assertIn("view", kwargs)
        view = kwargs["view"]
        self.assertEqual(len(view.items), 1)
        card = view.items[0]
        self.assertIsInstance(card, _Container)
        self.assertEqual(len(card.args), 1)
        self.assertIsInstance(card.args[0], _TextDisplay)
        return kind, card, card.args[0].args[0]

    def _assert_too_much_card(self, ix, idx=0, locale_value="en-US"):
        kind, card, text = self._public_card_send(ix, idx)
        self.assertEqual(card.kwargs.get("accent_colour"), 0xF44F4F)
        expected = (
            "**<:no_red:1573271076811841667> You gambe too much; I'm afraid you'll go bankrupt**"
            if locale_value == "en-US"
            else "**<:no_red:1573271076811841667> 賭太多了，我很怕你破產**"
        )
        self.assertEqual(text, expected)
        return kind

    def _assert_insufficient_card(self, ix, idx=0, locale_value="en-US"):
        kind, card, text = self._public_card_send(ix, idx)
        self.assertEqual(card.kwargs.get("accent_colour"), 0xF44F4F)
        expected = (
            "**<:no_red:1573271076811841667> Insufficient Balance**"
            if locale_value == "en-US"
            else "**<:no_red:1573271076811841667> 餘額不足**"
        )
        self.assertEqual(text, expected)
        return kind

    # -- slots payout table ------------------------------------------------
    def test_slots_three_67s_pays_50x(self):
        self.assertEqual(NS["slots_multiplier"](["6️⃣7️⃣", "6️⃣7️⃣", "6️⃣7️⃣"]), 50)

    def test_slots_three_of_a_kind_each_symbol_pays_10x(self):
        for sym, _w in NS["SLOTS_STRIP"]:
            if sym == NS["SLOTS_67"]:
                continue
            self.assertEqual(NS["slots_multiplier"]([sym, sym, sym]), 10, sym)

    def test_slots_two_of_a_kind_each_position_pays_2x(self):
        a, b = "🍒", "🍋"
        for combo in ([a, a, b], [a, b, a], [b, a, a]):
            self.assertEqual(NS["slots_multiplier"](combo), 2, combo)

    def test_slots_all_different_pays_0x(self):
        self.assertEqual(NS["slots_multiplier"](["🍒", "🍋", "🔔"]), 0)
        self.assertEqual(NS["slots_multiplier"](["🍒", "🍋", "6️⃣7️⃣"]), 0)

    def test_slots_two_67s_pays_2x_not_50x(self):
        self.assertEqual(NS["slots_multiplier"](["6️⃣7️⃣", "6️⃣7️⃣", "🍒"]), 2)

    def test_slots_wrong_length_pays_0x(self):
        self.assertEqual(NS["slots_multiplier"](["🍒", "🍒"]), 0)
        self.assertEqual(NS["slots_multiplier"]([]), 0)

    def test_slots_pure_deterministic(self):
        combo = ["⭐", "⭐", "🍇"]
        self.assertEqual(NS["slots_multiplier"](combo), NS["slots_multiplier"](combo))

    def test_slots_spin_draws_from_strip(self):
        symbols = {s for s, _ in NS["SLOTS_STRIP"]}
        for _ in range(200):
            spin = NS["slots_spin"]()
            self.assertEqual(len(spin), 3)
            for s in spin:
                self.assertIn(s, symbols)

    def test_slots_spin_weighted_distribution(self):
        # 3000 spins = 9000 draws: E[cherry]=1620, E[67]=360; bounds are >6 sigma out.
        counts = {}
        for _ in range(3000):
            for s in NS["slots_spin"]():
                counts[s] = counts.get(s, 0) + 1
        self.assertEqual(set(counts), {s for s, _ in NS["SLOTS_STRIP"]})
        self.assertGreater(counts["🍒"], 1400)
        self.assertLess(counts["🍒"], 1850)
        self.assertGreater(counts["6️⃣7️⃣"], 250)
        self.assertLess(counts["6️⃣7️⃣"], 500)
        self.assertGreater(counts["🍒"], counts["6️⃣7️⃣"])

    # -- RPS / dice ---------------------------------------------------------
    def test_rps_outcome_matrix_all_9(self):
        expected = {
            ("rock", "rock"): "draw", ("rock", "paper"): "lose", ("rock", "scissors"): "win",
            ("paper", "rock"): "win", ("paper", "paper"): "draw", ("paper", "scissors"): "lose",
            ("scissors", "rock"): "lose", ("scissors", "paper"): "win", ("scissors", "scissors"): "draw",
        }
        for (p, b), want in expected.items():
            self.assertEqual(NS["rps_outcome"](p, b), want, (p, b))

    def test_dice_outcome_win_lose_tie(self):
        self.assertEqual(NS["dice_outcome"](6, 1), "win")
        self.assertEqual(NS["dice_outcome"](1, 6), "lose")
        self.assertEqual(NS["dice_outcome"](3, 3), "draw")
        self.assertEqual(NS["dice_outcome"](4, 4), "draw")

    def test_dice_roll_range(self):
        for _ in range(200):
            pr, br = NS["dice_roll"]()
            self.assertIn(pr, range(1, 7))
            self.assertIn(br, range(1, 7))

    def test_rps_dice_pure_deterministic(self):
        self.assertEqual(NS["rps_outcome"]("rock", "scissors"), NS["rps_outcome"]("rock", "scissors"))
        self.assertEqual(NS["dice_outcome"](5, 2), NS["dice_outcome"](5, 2))

    # -- bet validation (cap = half the balance, all three games) --------------
    def test_validate_bet_matrix(self):
        v = NS["validate_bet"]
        self.assertEqual(v(0, 10, 500), "nonpositive")
        self.assertEqual(v(-5, 10, 500), "nonpositive")
        self.assertEqual(v(5, 10, 500), "below_min")
        self.assertEqual(v(300, 10, 500), "above_max")   # > balance//2 = 250
        self.assertIsNone(v(100, 10, 500))
        self.assertIsNone(v(250, 10, 500))               # == balance//2

    def test_validate_bet_boundaries(self):
        v = NS["validate_bet"]
        self.assertIsNone(v(10, 10, 500))     # == min_bet
        self.assertIsNone(v(250, 10, 500))    # == balance//2 (the cap)
        self.assertIsNone(v(10, 10, 20))      # balance == 2 * min_bet: cap == min
        self.assertEqual(v(9, 10, 500), "below_min")
        self.assertEqual(v(11, 10, 20), "above_max")

    def test_validate_bet_amount_over_balance_is_insufficient(self):
        """amount > balance is "insufficient" (checked before the half-cap),
        amount in (balance//2, balance] is "above_max"."""
        v = NS["validate_bet"]
        self.assertEqual(v(600, 10, 500), "insufficient")
        self.assertEqual(v(501, 10, 500), "insufficient")
        self.assertEqual(v(500, 10, 500), "above_max")   # == balance: over cap only
        self.assertEqual(v(300, 10, 500), "above_max")
        self.assertEqual(v(100, 10, 500), None)

    def test_validate_bet_half_balance_cap(self):
        v = NS["validate_bet"]
        # cap is floor(balance / 2) for every balance, not a fixed 1000
        self.assertIsNone(v(1000, 10, 2000))
        self.assertEqual(v(1001, 10, 2000), "above_max")
        self.assertIsNone(v(499, 10, 999))    # odd balance: floor(999/2) = 499
        self.assertEqual(v(500, 10, 999), "above_max")
        # a rich player is still capped at half their balance
        self.assertEqual(v(5000, 10, 5000), "above_max")
        self.assertIsNone(v(2500, 10, 5000))

    def test_validate_bet_too_poor_when_balance_below_twice_min(self):
        v = NS["validate_bet"]
        self.assertEqual(v(10, 10, 19), "too_poor")   # 19//2 = 9 < 10: no legal bet
        self.assertEqual(v(10, 10, 15), "too_poor")
        self.assertEqual(v(5, 10, 15), "too_poor")    # too_poor beats below_min
        self.assertEqual(v(0, 10, 15), "nonpositive")  # nonpositive still first
        self.assertIsNone(v(10, 10, 20))

    def test_bet_error_text_states_half_balance(self):
        ix = _fake_interaction("en-US")
        self.assertEqual(
            NS["_games_bet_error_text"](ix, "above_max", {"min_bet": 10}, 500),
            "❌ Maximum bet is $250 — half of your balance!",
        )
        self.assertEqual(
            NS["_games_bet_error_text"](ix, "too_poor", {"min_bet": 10}, 15),
            "❌ You need at least $20 in balance to play (minimum bet is $10, and the maximum bet is half your balance)!",
        )
        zh = _fake_interaction("zh-TW")
        self.assertEqual(
            NS["_games_bet_error_text"](zh, "above_max", {"min_bet": 10}, 500),
            "❌ 最高下注為 $250（你餘額的一半）！",
        )
        self.assertEqual(
            NS["_games_bet_error_text"](zh, "too_poor", {"min_bet": 10}, 15),
            "❌ 你的餘額至少需要 $20 才能玩（最低下注為 $10，最高下注為餘額的一半）！",
        )

    def test_validate_bet_range_only(self):
        r = NS["validate_bet_range"]
        self.assertEqual(r(0, 10, 1000), "nonpositive")
        self.assertEqual(r(5, 10, 1000), "below_min")
        self.assertEqual(r(1001, 10, 1000), "above_max")
        self.assertIsNone(r(500, 10, 1000))

    # -- user-specified V2 bet-error cards (public, red 0xF44F4F + no_red) ------
    def test_bet_error_view_mapping_exact(self):
        """above_max → gambe-too-much card; too_poor / insufficient →
        Insufficient Balance card; other codes → no card (None)."""
        view_of = NS["_games_bet_error_view"]
        for locale_value, too_much, insufficient in (
            ("en-US",
             "**<:no_red:1573271076811841667> You gambe too much; I'm afraid you'll go bankrupt**",
             "**<:no_red:1573271076811841667> Insufficient Balance**"),
            ("zh-TW",
             "**<:no_red:1573271076811841667> 賭太多了，我很怕你破產**",
             "**<:no_red:1573271076811841667> 餘額不足**"),
            ("zh-CN",
             "**<:no_red:1573271076811841667> 賭太多了，我很怕你破產**",
             "**<:no_red:1573271076811841667> 餘額不足**"),
        ):
            ix = _fake_interaction(locale_value)
            for code, expected in (("above_max", too_much),
                                   ("too_poor", insufficient),
                                   ("insufficient", insufficient)):
                view = view_of(ix, code)
                self.assertIsNotNone(view, (locale_value, code))
                self.assertEqual(len(view.items), 1)
                card = view.items[0]
                self.assertIsInstance(card, _Container)
                self.assertEqual(card.kwargs.get("accent_colour"), 0xF44F4F)
                self.assertEqual(len(card.args), 1)
                self.assertEqual(card.args[0].args[0], expected)
            for code in ("nonpositive", "below_min", "bogus"):
                self.assertIsNone(view_of(ix, code), (locale_value, code))

    def test_send_bet_error_is_public_followup_and_response(self):
        """_games_send_bet_error: card codes send the view, text codes send
        text — both PUBLIC, via followup when deferred, via response when not."""
        # Deferred → followup, card.
        ix = _FakeInteraction("en-US")
        asyncio.run(ix.response.defer())
        asyncio.run(NS["_games_send_bet_error"](ix, "above_max", {"min_bet": 10}, 500))
        self.assertEqual(self._assert_too_much_card(ix), "followup")
        # Not deferred → response, card.
        ix2 = _FakeInteraction("zh-TW")
        asyncio.run(NS["_games_send_bet_error"](ix2, "too_poor", {"min_bet": 10}, 15))
        self.assertEqual(self._assert_insufficient_card(ix2, locale_value="zh-TW"), "response")
        # Text codes stay text (no user card) but are public too.
        ix3 = _FakeInteraction("en-US")
        asyncio.run(ix3.response.defer())
        asyncio.run(NS["_games_send_bet_error"](ix3, "below_min", {"min_bet": 10}, 500))
        self.assertEqual(len(ix3.sent), 1)
        self.assertEqual(ix3.sent[0][0], "followup")
        self.assertNotIn("ephemeral", ix3.sent[0][2])
        self.assertNotIn("view", ix3.sent[0][2])
        self.assertEqual(ix3.sent[0][1][0], "❌ Minimum bet is $10!")

    def test_slash_prelude_bet_errors_public_all_three_games(self):
        """Slash-time validation (shared prelude) sends the public card for
        every game; a valid bet passes through with no error send."""
        cases = (
            (300, 500, "too_much"),   # over half-cap, within balance
            (10, 15, "insufficient"),  # too-poor edge (balance < 2x min bet)
            (600, 500, "insufficient"),  # amount > balance
        )
        for game in ("slots", "rps", "dice"):
            for amount, bal, kind in cases:
                FAKE_ECO[("g1", "111")] = (bal, "", 0, 0, 0, 0)
                ix = _FakeInteraction("en-US", user_id=111)
                pre = asyncio.run(NS["_games_slash_prelude"](ix, game, amount))
                self.assertIsNone(pre, (game, amount, bal))
                self.assertEqual(len(ix.sent), 1, (game, amount, bal))
                if kind == "too_much":
                    self.assertEqual(self._assert_too_much_card(ix), "followup")
                else:
                    self.assertEqual(self._assert_insufficient_card(ix), "followup")
                self.assertEqual(FAKE_ECO[("g1", "111")][0], bal)
            # Valid bet passes: no error send, settings + balance returned.
            FAKE_ECO[("g1", "111")] = (500, "", 0, 0, 0, 0)
            ix = _FakeInteraction("en-US", user_id=111)
            pre = asyncio.run(NS["_games_slash_prelude"](ix, game, 100))
            self.assertIsNotNone(pre, game)
            self.assertEqual(pre[1], 500)
            self.assertEqual(ix.sent, [])

    def test_slash_prelude_bet_error_chinese(self):
        FAKE_ECO[("g1", "111")] = (500, "", 0, 0, 0, 0)
        ix = _FakeInteraction("zh-TW", user_id=111)
        pre = asyncio.run(NS["_games_slash_prelude"](ix, "slots", 300))
        self.assertIsNone(pre)
        self.assertEqual(self._assert_too_much_card(ix, locale_value="zh-TW"), "followup")
        ix2 = _FakeInteraction("zh-CN", user_id=111)
        FAKE_ECO[("g1", "111")] = (15, "", 0, 0, 0, 0)
        pre = asyncio.run(NS["_games_slash_prelude"](ix2, "dice", 10))
        self.assertIsNone(pre)
        self.assertEqual(self._assert_insufficient_card(ix2, locale_value="zh-CN"), "followup")

    def test_play_again_bet_errors_public_all_three_games(self):
        """Play-again click revalidation sends the same public card per game;
        the old result stays put (no edit, view not stopped)."""
        cases = (
            ("slots", 300, 500, "too_much"),
            ("rps", 10, 15, "insufficient"),
            ("dice", 600, 500, "insufficient"),
        )
        for game, amount, bal, kind in cases:
            FAKE_ECO[("g1", "111")] = (bal, "", 0, 0, 0, 0)
            view, btn = _make_play_again_view(game, amount)
            ix = _FakeInteraction("en-US", user_id=111)
            asyncio.run(btn.callback(ix))
            self.assertEqual(len(ix.sent), 1, game)
            if kind == "too_much":
                self.assertEqual(self._assert_too_much_card(ix), "followup")
            else:
                self.assertEqual(self._assert_insufficient_card(ix), "followup")
            self.assertEqual(ix.edits, [], game)
            self.assertFalse(view.stopped, game)
            self.assertEqual(FAKE_ECO[("g1", "111")][0], bal)

    def test_rps_click_bet_errors_public(self):
        """RPS choice click revalidation: over-cap / too-poor / over-balance
        all send the public card; the choice stays open (not resolved)."""
        cases = (
            (100, 150, "too_much"),      # cap is 75 at balance 150
            (10, 15, "insufficient"),    # too-poor edge
            (600, 500, "insufficient"),  # amount > balance
        )
        for amount, bal, kind in cases:
            FAKE_ECO[("g1", "111")] = (bal, "", 0, 0, 0, 0)
            view = _make_rps_view("en-US", amount)
            ix = _FakeInteraction("en-US", user_id=111)
            asyncio.run(view.choice_buttons[0].callback(ix))
            self.assertEqual(len(ix.sent), 1, (amount, bal))
            if kind == "too_much":
                self.assertEqual(self._assert_too_much_card(ix), "followup")
            else:
                self.assertEqual(self._assert_insufficient_card(ix), "followup")
            self.assertEqual(ix.edits, [])
            self.assertFalse(view.resolved)
            self.assertFalse(any(b.disabled for b in view.choice_buttons))
            self.assertEqual(FAKE_ECO[("g1", "111")][0], bal)
            self.assertNotIn(("g1", "111"), NS["econ_games_cooldowns"])

    def test_bet_error_wiring_uses_public_sender(self):
        """Every bet-validation send site routes through _games_send_bet_error
        (the only sender that emits the public cards); no site still sends
        the old ephemeral bet-error text directly."""
        for name in ("_games_slash_prelude", "EconGamesPlayAgainButton",
                     "RpsChoiceButton", "DiceRollButton", "SlotsLeverButton",
                     "_games_send_settle_error"):
            src = _src_of(name)
            self.assertIn("_games_send_bet_error", src, name)
            self.assertNotIn(
                "_games_bet_error_text(interaction, err, settings, bal)", src, name
            )
        sender = _src_of("_games_send_bet_error")
        self.assertNotIn("ephemeral=True", sender)
        self.assertNotIn("ephemeral =", sender)
        self.assertIn("followup.send(view=view", sender)
        self.assertIn("response.send_message(view=view", sender)

    def test_old_bet_error_text_entries_now_unused(self):
        """The text entries the cards replace are kept in ECO_TEXT (fallback
        branches in _games_bet_error_text) but no live card path renders
        them; games_dice_draw has no remaining references at all."""
        for src_name in ("_games_bet_error_view", "_games_send_bet_error",
                         "_dice_result_view"):
            src = _src_of(src_name)
            for key in ("games_bet_above_max", "games_bet_too_poor",
                        "games_insufficient", "games_dice_draw"):
                self.assertNotIn(key, src, (src_name, key))
        self.assertEqual(SRC.count('"games_dice_draw"'), 1)  # definition only

    # -- cooldown ------------------------------------------------------------
    def test_cooldown_second_call_rejected_then_allowed(self):
        claim = NS["games_cooldown_claim"]
        self.assertEqual(claim("g1", "u1", 5, now=100.0), 0)
        self.assertEqual(claim("g1", "u1", 5, now=100.0), 5)
        self.assertEqual(claim("g1", "u1", 5, now=102.0), 3)
        self.assertEqual(claim("g1", "u1", 5, now=104.9), 1)
        self.assertEqual(claim("g1", "u1", 5, now=105.0), 0)

    def test_cooldown_scoped_per_guild_and_user(self):
        claim = NS["games_cooldown_claim"]
        self.assertEqual(claim("g1", "u1", 5, now=100.0), 0)
        self.assertEqual(claim("g1", "u2", 5, now=100.0), 0)
        self.assertEqual(claim("g2", "u1", 5, now=100.0), 0)

    # -- settle (lock + cooldown + full-row save) ------------------------------
    def test_settle_win_moves_balance_once_and_preserves_row(self):
        FAKE_ECO[("g1", "u1")] = (1000, "2026-12-11", 111, 222, 333, 7)
        new_bal, err = asyncio.run(NS["_games_settle"]("g1", "u1", 100, 200, 5))
        self.assertIsNone(err)
        self.assertEqual(new_bal, 1100)
        self.assertEqual(FAKE_ECO[("g1", "u1")], (1100, "2026-12-11", 111, 222, 333, 7))

    def test_settle_draw_refunds_stake(self):
        FAKE_ECO[("g1", "u1")] = (500, "", 0, 0, 0, 0)
        new_bal, err = asyncio.run(NS["_games_settle"]("g1", "u1", 100, 100, 5))
        self.assertIsNone(err)
        self.assertEqual(new_bal, 500)

    def test_settle_loss_returns_zero(self):
        FAKE_ECO[("g1", "u1")] = (500, "", 0, 0, 0, 0)
        new_bal, err = asyncio.run(NS["_games_settle"]("g1", "u1", 100, 0, 5))
        self.assertIsNone(err)
        self.assertEqual(new_bal, 400)

    def test_settle_insufficient_rejected_no_change(self):
        FAKE_ECO[("g1", "u1")] = (50, "", 0, 0, 0, 0)
        new_bal, err = asyncio.run(NS["_games_settle"]("g1", "u1", 100, 200, 5))
        self.assertIsNone(new_bal)
        self.assertEqual(err, ("insufficient", 50))
        self.assertEqual(FAKE_ECO[("g1", "u1")][0], 50)

    def test_settle_second_within_cooldown_rejected(self):
        FAKE_ECO[("g1", "u1")] = (1000, "", 0, 0, 0, 0)
        asyncio.run(NS["_games_settle"]("g1", "u1", 100, 200, 5))
        new_bal, err = asyncio.run(NS["_games_settle"]("g1", "u1", 100, 200, 5))
        self.assertIsNone(new_bal)
        self.assertEqual(err[0], "cooldown")
        self.assertEqual(FAKE_ECO[("g1", "u1")][0], 1100)

    def test_settle_concurrent_double_round_moves_once(self):
        """Two rapid rounds (slash + Play-again click racing): exactly one
        settles, the other is cooldown-rejected, balance moves exactly once."""
        FAKE_ECO[("g1", "u1")] = (1000, "", 0, 0, 0, 0)

        async def _two():
            return await asyncio.gather(
                NS["_games_settle"]("g1", "u1", 100, 200, 5),
                NS["_games_settle"]("g1", "u1", 100, 200, 5),
            )

        results = asyncio.run(_two())
        successes = [r for r in results if r[1] is None]
        failures = [r for r in results if r[1] is not None]
        self.assertEqual(len(successes), 1)
        self.assertEqual(len(failures), 1)
        self.assertEqual(failures[0][1][0], "cooldown")
        self.assertEqual(FAKE_ECO[("g1", "u1")][0], 1100)

    def test_settle_revalidates_bet_inside_lock(self):
        """Balance dropped between slash and settle: bet above half is rejected,
        balance untouched, cooldown NOT consumed (a later valid settle works)."""
        FAKE_ECO[("g1", "u1")] = (500, "", 0, 0, 0, 0)
        new_bal, err = asyncio.run(NS["_games_settle"]("g1", "u1", 300, 600, 5, min_bet=10))
        self.assertIsNone(new_bal)
        self.assertEqual(err, ("bet", "above_max", 500))
        self.assertEqual(FAKE_ECO[("g1", "u1")][0], 500)
        new_bal, err = asyncio.run(NS["_games_settle"]("g1", "u1", 100, 200, 5, min_bet=10))
        self.assertIsNone(err)
        self.assertEqual(new_bal, 600)

    def test_settle_too_poor_inside_lock(self):
        FAKE_ECO[("g1", "u1")] = (15, "", 0, 0, 0, 0)
        new_bal, err = asyncio.run(NS["_games_settle"]("g1", "u1", 10, 20, 5, min_bet=10))
        self.assertIsNone(new_bal)
        self.assertEqual(err, ("bet", "too_poor", 15))
        self.assertEqual(FAKE_ECO[("g1", "u1")][0], 15)

    def test_settle_bet_error_reply_uses_settle_error(self):
        """_games_send_settle_error maps the ("bet", code, bal) tuple to the
        PUBLIC user-specified V2 error card (never ephemeral)."""
        ix = _FakeInteraction("en-US")
        asyncio.run(ix.response.defer())
        asyncio.run(NS["_games_send_settle_error"](ix, ("bet", "above_max", 500), {"min_bet": 10}))
        self.assertEqual(len(ix.sent), 1)
        self.assertEqual(self._assert_too_much_card(ix), "followup")
        """RPS choice settles with claim_cooldown=False: two back-to-back
        settles both succeed (cooldown was claimed once at slash entry)."""
        FAKE_ECO[("g1", "u1")] = (1000, "", 0, 0, 0, 0)
        r1 = asyncio.run(NS["_games_settle"]("g1", "u1", 100, 200, 5, claim_cooldown=False))
        r2 = asyncio.run(NS["_games_settle"]("g1", "u1", 100, 0, 5, claim_cooldown=False))
        self.assertIsNone(r1[1])
        self.assertIsNone(r2[1])
        self.assertEqual(FAKE_ECO[("g1", "u1")][0], 1000)

    def test_settle_error_insufficient_tuple_is_public_insufficient_card(self):
        ix = _FakeInteraction("en-US")
        asyncio.run(ix.response.defer())
        asyncio.run(NS["_games_send_settle_error"](ix, ("insufficient", 50), {"min_bet": 10}))
        self.assertEqual(len(ix.sent), 1)
        self.assertEqual(self._assert_insufficient_card(ix), "followup")
        self.assertEqual(FAKE_ECO.get(("g1", "111")), None)  # no balance change

    def test_settle_error_cooldown_stays_ephemeral_text(self):
        """Out of scope for the card swap: cooldown errors keep the old
        ephemeral text reply."""
        ix = _FakeInteraction("en-US")
        asyncio.run(ix.response.defer())
        asyncio.run(NS["_games_send_settle_error"](ix, ("cooldown", 3), {"min_bet": 10}))
        self.assertEqual(len(ix.sent), 1)
        self.assertEqual(ix.sent[0][0], "followup")
        self.assertTrue(ix.sent[0][2].get("ephemeral"))
        self.assertIn("3", ix.sent[0][1][0])

    # -- settings -------------------------------------------------------------
    def test_settings_defaults_when_no_row(self):
        s = NS["econ_games_settings"]("g1")
        self.assertEqual(s["slots_enabled"], 1)
        self.assertEqual(s["rps_enabled"], 1)
        self.assertEqual(s["dice_enabled"], 1)
        self.assertEqual(s["min_bet"], 10)
        self.assertNotIn("max_bet", s)  # no fixed cap: max bet is balance//2
        self.assertEqual(s["cooldown_seconds"], 5)
        self.assertEqual(s["daily_amount"], 100)
        self.assertIsNone(s["work_jobs"])
        self.assertEqual(s["rob_success_chance"], 33)
        self.assertEqual(s["rob_steal_mode"], "victim_percent")
        self.assertEqual(s["rob_steal_percent_min"], 33)
        self.assertEqual(s["rob_steal_percent_max"], 50)
        self.assertEqual(s["rob_steal_fixed_min"], 50)
        self.assertEqual(s["rob_steal_fixed_max"], 500)
        self.assertNotIn("rob_steal_percent", s)  # legacy fields inert
        self.assertNotIn("rob_steal_max", s)
        self.assertNotIn("rob_steal_fixed", s)
        self.assertEqual(s["rob_steal_robber_percent_min"], 33)
        self.assertEqual(s["rob_steal_robber_percent_max"], 50)
        self.assertEqual(s["rob_fail_mode"], "robber_percent")
        self.assertEqual(s["rob_fail_fixed_min"], 50)
        self.assertEqual(s["rob_fail_fixed_max"], 150)
        self.assertEqual(s["rob_fail_robber_percent_min"], 10)
        self.assertEqual(s["rob_fail_robber_percent_max"], 20)
        self.assertEqual(s["rob_fail_victim_percent_min"], 10)
        self.assertEqual(s["rob_fail_victim_percent_max"], 20)
        self.assertEqual(s["rob_fail_penalty"], 100)
        for key in ("eco_daily_enabled", "eco_work_enabled", "eco_pay_enabled",
                    "eco_rob_enabled", "eco_balance_enabled"):
            self.assertEqual(s[key], 1)

    def test_settings_no_table_returns_defaults(self):
        conn = sqlite3.connect(TEST_DB["path"])
        conn.execute("DROP TABLE economy_games")
        conn.commit()
        conn.close()
        self.assertEqual(NS["econ_games_settings"]("g1")["daily_amount"], 100)

    def test_settings_row_round_trips(self):
        conn = sqlite3.connect(TEST_DB["path"])
        conn.execute(
            "INSERT INTO economy_games (guild_id, slots_enabled, min_bet, max_bet,"
            " cooldown_seconds, daily_amount, rob_success_chance, work_jobs)"
            " VALUES (?, 0, 50, 500, 30, 250, 50, ?)",
            ("g1", json.dumps([{"name": "測試", "success_prob": 50, "pay_min": 1, "pay_max": 2}])),
        )
        conn.commit()
        conn.close()
        s = NS["econ_games_settings"]("g1")
        self.assertEqual(s["slots_enabled"], 0)
        self.assertEqual(s["rps_enabled"], 1)
        self.assertEqual(s["min_bet"], 50)
        self.assertNotIn("max_bet", s)  # legacy column value is ignored now
        self.assertEqual(s["cooldown_seconds"], 30)
        self.assertEqual(s["daily_amount"], 250)
        self.assertEqual(s["rob_success_chance"], 50)

    def test_settings_clamps_out_of_range(self):
        conn = sqlite3.connect(TEST_DB["path"])
        conn.execute(
            "INSERT INTO economy_games (guild_id, slots_enabled, min_bet, max_bet,"
            " cooldown_seconds, daily_amount, rob_success_chance, rob_steal_mode,"
            " rob_steal_percent_min, rob_steal_percent_max, rob_steal_fixed_min,"
            " rob_steal_fixed_max, rob_fail_penalty)"
            " VALUES (?, 2, 0, 5, -3, -10, 150, 'bogus', 80, 20, 900, 100, -3)",
            ("g1",),
        )
        conn.commit()
        conn.close()
        s = NS["econ_games_settings"]("g1")
        self.assertEqual(s["slots_enabled"], 1)
        self.assertEqual(s["min_bet"], 1)
        self.assertNotIn("max_bet", s)
        self.assertEqual(s["cooldown_seconds"], 0)
        self.assertEqual(s["daily_amount"], 0)
        self.assertEqual(s["rob_success_chance"], 100)
        self.assertEqual(s["rob_steal_mode"], "victim_percent")  # bogus mode falls back
        # min > max is swapped (clamped), not an error, on the bot side
        self.assertEqual(s["rob_steal_percent_min"], 20)
        self.assertEqual(s["rob_steal_percent_max"], 80)
        self.assertEqual(s["rob_steal_fixed_min"], 100)
        self.assertEqual(s["rob_steal_fixed_max"], 900)
        self.assertEqual(s["rob_fail_penalty"], 0)
        # legacy penalty was customized (clamped 0 != 100) and fail mode
        # never stored -> migrates to fixed min=max=legacy value
        self.assertEqual(s["rob_fail_mode"], "fixed")
        self.assertEqual(s["rob_fail_fixed_min"], 0)
        self.assertEqual(s["rob_fail_fixed_max"], 0)

    def test_settings_missing_columns_fall_back_to_defaults(self):
        conn = sqlite3.connect(TEST_DB["path"])
        conn.execute("DROP TABLE economy_games")
        conn.execute("CREATE TABLE economy_games (guild_id TEXT PRIMARY KEY, slots_enabled INTEGER)")
        conn.execute("INSERT INTO economy_games VALUES ('g1', 0)")
        conn.commit()
        conn.close()
        s = NS["econ_games_settings"]("g1")
        self.assertEqual(s["slots_enabled"], 0)
        self.assertEqual(s["daily_amount"], 100)
        self.assertEqual(s["min_bet"], 10)

    # -- per-command toggles ---------------------------------------------------
    def test_command_enabled_all_8_default_on(self):
        s = NS["econ_games_settings"]("g1")
        for key in ("slots", "rps", "dice", "eco_daily", "eco_work",
                    "eco_pay", "eco_rob", "eco_balance"):
            self.assertTrue(NS["econ_command_enabled"](s, key), key)

    def test_command_enabled_each_flag_only_disables_its_command(self):
        cases = {
            "slots_enabled": "slots", "rps_enabled": "rps", "dice_enabled": "dice",
            "eco_daily_enabled": "eco_daily", "eco_work_enabled": "eco_work",
            "eco_pay_enabled": "eco_pay", "eco_rob_enabled": "eco_rob",
            "eco_balance_enabled": "eco_balance",
        }
        all_keys = list(cases.values())
        for flag, key in cases.items():
            s = dict(NS["ECON_GAMES_DEFAULTS"])
            s[flag] = 0
            self.assertFalse(NS["econ_command_enabled"](s, key), key)
            for other in all_keys:
                if other != key:
                    self.assertTrue(NS["econ_command_enabled"](s, other), (flag, other))

    def test_command_enabled_unknown_key_defaults_on(self):
        self.assertTrue(NS["econ_command_enabled"](dict(NS["ECON_GAMES_DEFAULTS"]), "nope"))

    # -- disabled Container (public, exact text/emoji/accent) -------------------
    def _disabled_view_parts(self, locale_value):
        view = NS["_games_disabled_view"](_fake_interaction(locale_value))
        self.assertEqual(len(view.items), 1)
        container = view.items[0]
        self.assertIsInstance(container, _Container)
        self.assertEqual(container.kwargs.get("accent_colour"), 0xF44F4F)
        self.assertEqual(len(container.args), 1)
        text = container.args[0].args[0]
        return view, text

    def test_disabled_view_english_exact(self):
        _, text = self._disabled_view_parts("en-US")
        self.assertEqual(
            text, "**<:no_red:1573271076811841667> Function disabled on this server**"
        )

    def test_disabled_view_chinese_exact(self):
        _, text = self._disabled_view_parts("zh-TW")
        self.assertEqual(
            text, "**<:no_red:1573271076811841667> 功能在此伺服器上停用**"
        )

    def test_disabled_view_zh_cn_is_chinese(self):
        _, text = self._disabled_view_parts("zh-CN")
        self.assertEqual(
            text, "**<:no_red:1573271076811841667> 功能在此伺服器上停用**"
        )

    def test_disabled_send_is_public_not_ephemeral(self):
        """_games_send_disabled must send the view with no ephemeral flag,
        via followup when deferred and via response when not."""
        src = _src_of("_games_send_disabled")
        self.assertNotIn("ephemeral=True", src)
        self.assertNotIn("ephemeral =", src)
        self.assertIn("followup.send(view=view", src)
        self.assertIn("response.send_message(view=view", src)

    def test_toggle_off_wiring_all_8_commands(self):
        """Each command checks its toggle and replies with the public disabled
        Container; the check runs before any balance write / settle."""
        checks = {
            "ecodaily": ("eco_daily", "eco_save_row"),
            "ecowork": ("eco_work", "eco_save_row"),
            "ecopay": ("eco_pay", "eco_save_row"),
            "ecorob": ("eco_rob", "eco_save_row"),
            "ecobalance": ("eco_balance", None),
        }
        for func, (key, writer) in checks.items():
            src = _src_of(func)
            self.assertIn("econ_command_enabled", src, func)
            self.assertIn(f'"{key}"', src, func)
            self.assertIn("_games_send_disabled", src, func)
            # No ephemeral disabled text anywhere in the command body.
            self.assertNotIn("games_disabled", src, func)
            if writer:
                self.assertLess(
                    src.index("econ_command_enabled"), src.index(writer),
                    f"{func}: toggle check must precede {writer} (disabled = no balance change)",
                )
        # /slots /rps /dice check the toggle via the shared prelude, which
        # runs before any settle; the prelude itself never settles.
        for game in ("slots", "rps", "dice"):
            src = _src_of(game)
            self.assertIn("_games_slash_prelude", src, game)
            self.assertIn(f'"{game}"', src, game)
            self.assertNotIn("games_disabled", src, game)
        # /slots /rps /dice go through the shared prelude, which checks the
        # toggle before any settle; the prelude itself never settles.
        prelude = _src_of("_games_slash_prelude")
        self.assertIn("econ_command_enabled", prelude)
        self.assertIn("_games_send_disabled", prelude)
        self.assertNotIn("_games_settle", prelude)
        self.assertNotIn("eco_save_row", prelude)
        # /slots never settles at slash time: it shows the lever start card;
        # settlement happens in the SlotsLeverButton callback (like dice).
        slots_src = _src_of("slots")
        self.assertIn("SlotsLeverView", slots_src)
        self.assertNotIn("_games_settle", slots_src)
        self.assertNotIn("eco_save_row", slots_src)
        # /dice never settles at slash time: the bot rolls first and shows the
        # self-roll card; settlement happens in the DiceRollButton callback.
        dice_src = _src_of("dice")
        self.assertIn("_dice_open_game", dice_src)
        self.assertIn("DiceRollView", _src_of("_dice_open_game"))
        self.assertNotIn("_games_settle", dice_src)
        self.assertNotIn("eco_save_row", dice_src)
        # DiceRollButton settles in the lock (bet re-validation + cooldown claim
        # + eco_save_row), mirroring RpsChoiceButton.
        btn_src = _src_of("DiceRollButton")
        self.assertIn("validate_bet", btn_src)
        self.assertIn("games_cooldown_claim", btn_src)
        self.assertIn("eco_save_row", btn_src)
        self.assertIn("_dice_result_view", btn_src)
        # /rps settles in the choice-button callback, not in the slash body.
        self.assertNotIn("_games_settle", _src_of("rps"))
        self.assertNotIn("eco_save_row", _src_of("rps"))
        # Play-again also re-checks the toggle before opening a new round;
        # dice/rps open fresh choice views, none settle inline anymore.
        # slots has no Play-again anymore (user's final result cards).
        play_again = _src_of("EconGamesPlayAgainButton")
        self.assertIn("econ_command_enabled", play_again)
        self.assertIn("_games_send_disabled", play_again)
        self.assertNotIn("SlotsLeverView", play_again)
        self.assertNotIn("_games_settle", play_again)

    def test_no_ephemeral_disabled_text_left_in_main(self):
        self.assertNotIn('"games_disabled"', SRC)

    # -- daily ------------------------------------------------------------------
    def test_daily_amount_default_100_and_configured(self):
        self.assertEqual(NS["econ_games_settings"]("g1")["daily_amount"], 100)
        conn = sqlite3.connect(TEST_DB["path"])
        conn.execute(
            "INSERT INTO economy_games (guild_id, daily_amount) VALUES ('g1', 250)"
        )
        conn.commit()
        conn.close()
        self.assertEqual(NS["econ_games_settings"]("g1")["daily_amount"], 250)

    def test_daily_wiring_uses_configured_amount(self):
        src = _src_of("ecodaily")
        self.assertIn("daily_amount", src)
        self.assertIn('L(interaction, "daily_main", amount=daily_amount)', src)

    # -- work jobs ---------------------------------------------------------------
    def test_work_default_jobs(self):
        jobs = NS["econ_work_jobs"](None)
        self.assertEqual(
            [j["id"] for j in jobs], ["delivery", "coding", "cleaning", "video"]
        )
        self.assertEqual(
            [j["name"] for j in jobs], ["送外賣", "寫程式", "打掃", "剪輯影片"]
        )
        self.assertEqual(
            [j["name_en"] for j in jobs],
            ["Food delivery", "Programming", "Cleaning", "Video editing"],
        )
        for j in jobs:
            self.assertEqual(j["success_prob"], 90)
            self.assertEqual(j["pay_min"], 50)
            self.assertEqual(j["pay_max"], 500)

    def test_work_invalid_json_falls_back_to_defaults(self):
        self.assertEqual(
            NS["econ_work_jobs"]("not json{{"),
            [dict(j) for j in NS["ECON_WORK_DEFAULT_JOBS"]],
        )
        self.assertEqual(
            NS["econ_work_jobs"]('{"not": "a list"}'),
            [dict(j) for j in NS["ECON_WORK_DEFAULT_JOBS"]],
        )
        self.assertEqual(
            NS["econ_work_jobs"]("[]"),
            [dict(j) for j in NS["ECON_WORK_DEFAULT_JOBS"]],
        )

    def test_work_jobs_id_overrides_apply_and_clamp(self):
        raw = json.dumps([
            {"id": "delivery", "success_prob": 150, "pay_min": 300, "pay_max": 100},
            {"id": "video", "success_prob": 50, "pay_min": 10, "pay_max": 20},
        ])
        jobs = NS["econ_work_jobs"](raw)
        by_id = {j["id"]: j for j in jobs}
        self.assertEqual(len(jobs), 4)
        self.assertEqual(by_id["delivery"]["success_prob"], 100)
        self.assertEqual(by_id["delivery"]["pay_min"], 300)
        self.assertEqual(by_id["delivery"]["pay_max"], 300)
        self.assertEqual(by_id["video"]["success_prob"], 50)
        self.assertEqual(by_id["video"]["pay_min"], 10)
        self.assertEqual(by_id["video"]["pay_max"], 20)
        # untouched jobs keep defaults
        self.assertEqual(by_id["coding"]["success_prob"], 90)
        self.assertEqual(by_id["cleaning"]["pay_min"], 50)

    def test_work_jobs_custom_names_and_unknown_ids_ignored(self):
        raw = json.dumps([
            {"name": "接案", "success_prob": 50, "pay_min": 10, "pay_max": 20},
            {"name": "家教", "success_prob": 50, "pay_min": 10, "pay_max": 20},
            {"id": "nope", "success_prob": 1, "pay_min": 1, "pay_max": 1},
            {"id": "delivery", "success_prob": "bad", "pay_min": 1, "pay_max": 2},
        ])
        jobs = NS["econ_work_jobs"](raw)
        self.assertEqual(
            jobs, [dict(j) for j in NS["ECON_WORK_DEFAULT_JOBS"]]
        )
        self.assertNotIn("接案", [j["name"] for j in jobs])

    def test_work_jobs_legacy_name_match_keeps_numbers_only(self):
        # Row saved in the short window with the old {name, ...} shape:
        # numbers survive when the name exactly matches a built-in job;
        # the name itself is never adopted as a custom job.
        raw = json.dumps([
            {"name": "送外賣", "success_prob": 10, "pay_min": 1, "pay_max": 2},
        ])
        jobs = NS["econ_work_jobs"](raw)
        by_id = {j["id"]: j for j in jobs}
        self.assertEqual(by_id["delivery"]["success_prob"], 10)
        self.assertEqual(by_id["delivery"]["pay_min"], 1)
        self.assertEqual(by_id["delivery"]["pay_max"], 2)
        self.assertEqual([j["name"] for j in jobs], ["送外賣", "寫程式", "打掃", "剪輯影片"])

    def test_work_localized_display_names(self):
        jobs = NS["econ_work_jobs"](None)
        disp = NS["econ_work_job_display_name"]
        self.assertEqual(disp(jobs[0], True), "送外賣")
        self.assertEqual(disp(jobs[0], False), "Food delivery")
        self.assertEqual(disp(jobs[3], True), "剪輯影片")
        self.assertEqual(disp(jobs[3], False), "Video editing")
        # _is_zh_locale: zh-TW and zh-CN both count as Chinese (Traditional).
        zh = NS["_is_zh_locale"]
        self.assertTrue(zh(_fake_interaction("zh-TW")))
        self.assertTrue(zh(_fake_interaction("zh-CN")))
        self.assertFalse(zh(_fake_interaction("en-US")))

    def test_work_roll_success_pay_within_range_failure_zero(self):
        job = {"name": "送外賣", "success_prob": 90, "pay_min": 50, "pay_max": 500}
        roll = NS["econ_work_roll"]
        self.assertEqual(roll(job, rand_func=lambda: 0.5, randint_func=lambda a, b: a), (True, 50))
        self.assertEqual(roll(job, rand_func=lambda: 0.5, randint_func=lambda a, b: b), (True, 500))
        self.assertEqual(roll(job, rand_func=lambda: 0.95, randint_func=lambda a, b: a), (False, 0))
        self.assertEqual(roll({**job, "success_prob": 0}, rand_func=lambda: 0.0), (False, 0))
        self.assertEqual(
            roll({**job, "success_prob": 100}, rand_func=lambda: 0.999, randint_func=lambda a, b: 123),
            (True, 123),
        )

    def test_work_job_selection_covers_all_defaults(self):
        jobs = NS["econ_work_jobs"](None)
        picked = {random.choice(jobs)["name"] for _ in range(200)}
        self.assertEqual(picked, {"送外賣", "寫程式", "打掃", "剪輯影片"})

    def test_work_wiring_uses_jobs_and_roll(self):
        src = _src_of("ecowork")
        self.assertIn("econ_work_jobs", src)
        self.assertIn("econ_work_roll", src)
        self.assertNotIn("amount = random.randint(200, 2000)", src)
        self.assertNotIn("amount = random.randint(50, 100)", src)

    # -- rob formula --------------------------------------------------------------
    def _rob_settings(self, **over):
        base = {
            "rob_steal_mode": "victim_percent",
            "rob_steal_percent_min": 33, "rob_steal_percent_max": 50,
            "rob_steal_robber_percent_min": 33, "rob_steal_robber_percent_max": 50,
            "rob_steal_fixed_min": 50, "rob_steal_fixed_max": 500,
            "rob_fail_mode": "robber_percent",
            "rob_fail_fixed_min": 50, "rob_fail_fixed_max": 150,
            "rob_fail_robber_percent_min": 10, "rob_fail_robber_percent_max": 20,
            "rob_fail_victim_percent_min": 10, "rob_fail_victim_percent_max": 20,
        }
        base.update(over)
        return base

    def test_rob_steal_victim_percent_default_bounds(self):
        f = NS["rob_steal_amount"]
        st = self._rob_settings()
        self.assertEqual(f(777, 1000, st, randint_func=lambda a, b: a), 330)
        self.assertEqual(f(777, 1000, st, randint_func=lambda a, b: b), 500)
        self.assertEqual(f(777, 999, st, randint_func=lambda a, b: 40), 399)
        # legacy mode name "percent" still means victim percent
        st2 = self._rob_settings(rob_steal_mode="percent")
        self.assertEqual(f(777, 1000, st2, randint_func=lambda a, b: a), 330)

    def test_rob_steal_victim_percent_no_old_cap(self):
        f = NS["rob_steal_amount"]
        self.assertEqual(f(10, 10000, self._rob_settings(), randint_func=lambda a, b: b), 5000)

    def test_rob_steal_robber_percent_base_and_cap(self):
        f = NS["rob_steal_amount"]
        st = self._rob_settings(rob_steal_mode="robber_percent")
        # base is robber balance (2000), cap is victim balance (1000)
        self.assertEqual(f(2000, 1000, st, randint_func=lambda a, b: a), 660)
        self.assertEqual(f(2000, 1000, st, randint_func=lambda a, b: b), 1000)
        self.assertEqual(f(0, 1000, st, randint_func=lambda a, b: b), 1)  # at-least-1

    def test_rob_steal_fixed_range_and_cap(self):
        f = NS["rob_steal_amount"]
        st = self._rob_settings(rob_steal_mode="fixed")
        self.assertEqual(f(10, 10000, st, randint_func=lambda a, b: a), 50)
        self.assertEqual(f(10, 10000, st, randint_func=lambda a, b: b), 500)
        self.assertEqual(f(10, 30, st, randint_func=lambda a, b: b), 30)
        self.assertEqual(f(10, 0, st), 0)

    def test_rob_fail_three_modes(self):
        f = NS["rob_fail_amount"]
        # default robber_percent 10-20 of robber balance
        st = self._rob_settings()
        self.assertEqual(f(1000, 5000, st, randint_func=lambda a, b: a), 100)
        self.assertEqual(f(1000, 5000, st, randint_func=lambda a, b: b), 200)
        # victim_percent: base victim, cap robber balance
        st = self._rob_settings(rob_fail_mode="victim_percent")
        self.assertEqual(f(1000, 5000, st, randint_func=lambda a, b: a), 500)
        self.assertEqual(f(1000, 5000, st, randint_func=lambda a, b: b), 1000)
        # fixed range, capped at robber balance
        st = self._rob_settings(rob_fail_mode="fixed")
        self.assertEqual(f(1000, 5000, st, randint_func=lambda a, b: a), 50)
        self.assertEqual(f(1000, 5000, st, randint_func=lambda a, b: b), 150)
        self.assertEqual(f(40, 5000, st, randint_func=lambda a, b: b), 40)
        self.assertEqual(f(0, 5000, st), 0)

    def test_rob_tiny_balance_at_least_one_and_zero_range(self):
        steal = NS["rob_steal_amount"]
        fail = NS["rob_fail_amount"]
        self.assertEqual(steal(9, 2, self._rob_settings(), randint_func=lambda a, b: a), 1)
        self.assertEqual(fail(2, 1000, self._rob_settings(), randint_func=lambda a, b: a), 1)
        zero = self._rob_settings(
            rob_steal_percent_min=0, rob_steal_percent_max=0,
            rob_fail_robber_percent_min=0, rob_fail_robber_percent_max=0)
        self.assertEqual(steal(1000, 1000, zero, randint_func=lambda a, b: a), 0)
        self.assertEqual(fail(1000, 1000, zero, randint_func=lambda a, b: a), 0)
        zero_fixed = self._rob_settings(
            rob_steal_mode="fixed", rob_steal_fixed_min=0, rob_steal_fixed_max=0,
            rob_fail_mode="fixed", rob_fail_fixed_min=0, rob_fail_fixed_max=0)
        self.assertEqual(steal(1000, 1000, zero_fixed, randint_func=lambda a, b: a), 0)
        self.assertEqual(fail(1000, 1000, zero_fixed, randint_func=lambda a, b: a), 0)

    def test_rob_min_gt_max_swapped(self):
        steal = NS["rob_steal_amount"]
        fail = NS["rob_fail_amount"]
        seen = []
        def pick_lo(a, b):
            seen.append((a, b))
            return a
        st = self._rob_settings(rob_steal_percent_min=50, rob_steal_percent_max=33)
        self.assertEqual(steal(9, 1000, st, randint_func=pick_lo), 330)
        self.assertEqual(seen[-1], (33, 50))
        st = self._rob_settings(rob_fail_mode="fixed",
                                rob_fail_fixed_min=150, rob_fail_fixed_max=50)
        self.assertEqual(fail(1000, 9, st, randint_func=pick_lo), 50)
        self.assertEqual(seen[-1], (50, 150))

    def test_rob_fail_legacy_penalty_migration(self):
        conn = sqlite3.connect(TEST_DB["path"])
        # customized legacy penalty, fail columns never stored (NULL)
        conn.execute(
            "INSERT INTO economy_games (guild_id, rob_fail_penalty) VALUES ('g1', 250)")
        # default legacy penalty -> new floating default
        conn.execute(
            "INSERT INTO economy_games (guild_id, rob_fail_penalty) VALUES ('g2', 100)")
        # explicit fail mode wins over legacy penalty
        conn.execute(
            "INSERT INTO economy_games (guild_id, rob_fail_penalty, rob_fail_mode,"
            " rob_fail_robber_percent_min, rob_fail_robber_percent_max)"
            " VALUES ('g3', 250, 'robber_percent', 5, 15)")
        conn.commit()
        conn.close()
        s1 = NS["econ_games_settings"]("g1")
        self.assertEqual(s1["rob_fail_mode"], "fixed")
        self.assertEqual(s1["rob_fail_fixed_min"], 250)
        self.assertEqual(s1["rob_fail_fixed_max"], 250)
        s2 = NS["econ_games_settings"]("g2")
        self.assertEqual(s2["rob_fail_mode"], "robber_percent")
        self.assertEqual(s2["rob_fail_robber_percent_min"], 10)
        self.assertEqual(s2["rob_fail_robber_percent_max"], 20)
        s3 = NS["econ_games_settings"]("g3")
        self.assertEqual(s3["rob_fail_mode"], "robber_percent")
        self.assertEqual(s3["rob_fail_robber_percent_min"], 5)
        self.assertEqual(s3["rob_fail_robber_percent_max"], 15)

    def test_rob_roll_chance_threshold(self):
        roll = NS["econ_rob_roll"]
        self.assertTrue(roll(33, rand_func=lambda: 0.32))
        self.assertFalse(roll(33, rand_func=lambda: 0.34))
        self.assertFalse(roll(0, rand_func=lambda: 0.0))
        self.assertTrue(roll(100, rand_func=lambda: 0.999))

    def test_rob_wiring_uses_formula_helpers(self):
        src = _src_of("ecorob")
        self.assertIn("rob_steal_amount", src)
        self.assertIn("rob_fail_amount", src)
        self.assertIn("econ_rob_roll", src)
        self.assertIn("user.bot", src)
        self.assertNotIn("random.uniform(0.1, 0.25)", src)
        self.assertNotIn("random.random() < (1 / 3)", src)

    # -- registration / hygiene -----------------------------------------------------
    def test_game_commands_guild_only_registration(self):
        for name in ("slots", "rps", "dice"):
            deco = _decorator_source(name)
            self.assertIn('name="%s"' % name, deco)
            self.assertIn("allowed_installs(guilds=True, users=False)", deco, name)
            self.assertIn(
                "allowed_contexts(guilds=True, dms=False, private_channels=False)", deco, name
            )
            self.assertIn("locale_str", deco, name)

    def test_game_commands_are_eco_games_subcommands(self):
        # /eco slots, /eco rps, /eco dice are gone; they live in /eco games.
        for name in ("slots", "rps", "dice"):
            deco = _decorator_source(name)
            self.assertTrue(
                deco.startswith("@games_group.command("), (name, deco[:80])
            )
        self.assertNotIn('@bot.tree.command(\n    name="slots"', SRC)
        self.assertNotIn('@bot.tree.command(\n    name="rps"', SRC)
        self.assertNotIn('@bot.tree.command(\n    name="dice"', SRC)
        self.assertNotIn('@eco_group.command(\n    name="slots"', SRC)
        self.assertNotIn('@eco_group.command(\n    name="rps"', SRC)
        self.assertNotIn('@eco_group.command(\n    name="dice"', SRC)
        # eco group still carries daily/work/pay/rob/balance directly.
        group_cmds = [
            n for n in ("daily", "work", "pay", "rob", "balance")
            if f'@eco_group.command(\n    name="{n}"' in SRC
        ]
        self.assertEqual(
            sorted(group_cmds),
            ["balance", "daily", "pay", "rob", "work"],
        )
        # games subgroup carries exactly the 3 games.
        games_cmds = [
            n for n in ("slots", "rps", "dice")
            if f'@games_group.command(\n    name="{n}"' in SRC
        ]
        self.assertEqual(sorted(games_cmds), ["dice", "rps", "slots"])

    def test_games_subgroup_registered_under_eco(self):
        self.assertIn('games_group = app_commands.Group(', SRC)
        self.assertIn('name="games"', SRC)
        # locale_str form (Group.__init__ rejects description_localizations).
        self.assertIn('"Economy mini-games"', SRC)
        self.assertIn('"zh-TW": "經濟小遊戲"', SRC)
        self.assertIn('"zh-CN": "經濟小遊戲"', SRC)
        self.assertIn("eco_group.add_command(games_group)", SRC)

    def test_game_error_messages_name_eco_games_paths(self):
        for name, path in (("slots_error", "/eco games slots"), ("rps_error", "/eco games rps"),
                           ("dice_error", "/eco games dice")):
            src = _src_of(name)
            self.assertIn(f"Please try {path} again.", src)
        self.assertNotIn("Please try /eco slots again.", SRC)
        self.assertNotIn("Please try /eco rps again.", SRC)
        self.assertNotIn("Please try /eco dice again.", SRC)
        self.assertNotIn("Please try /slots again.", SRC)
        self.assertNotIn("Please try /rps again.", SRC)
        self.assertNotIn("Please try /dice again.", SRC)

    def test_game_error_handlers_exist(self):
        for name in ("slots_error", "rps_error", "dice_error"):
            src = _src_of(name)
            self.assertIn("is_done()", src)

    def test_eco_commands_each_defined_once(self):
        counts = {}
        for node in TREE.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                counts[node.name] = counts.get(node.name, 0) + 1
        for name in ("ecodaily", "ecowork", "ecopay", "ecorob", "ecobalance",
                     "slots", "rps", "dice"):
            self.assertEqual(counts.get(name, 0), 1, name)

    def test_secrets_used_for_game_draws(self):
        self.assertIn("import secrets", SRC)
        self.assertIn("secrets.choice(SLOTS_REEL)", _src_of("slots_spin"))
        self.assertIn("secrets.randbelow(6)", _src_of("dice_roll"))
        self.assertIn("secrets.randbelow(6)", _src_of("DiceRollButton"))
        self.assertIn("secrets.choice(list(RPS_CHOICES))", _src_of("RpsChoiceButton"))

    # -- /eco games dice self-roll flow (V2 cards, exact user layout) -----------------
    def _dice_start_parts(self, locale_value, bot_roll=4):
        view = _make_dice_view(locale_value, 100, bot_roll)
        # No trailing blank TextDisplay: user asked for them to be removed
        # entirely (2026-12-11); the Container is the view's only item.
        self.assertEqual(len(view.items), 1)
        card = view.items[0]
        self.assertIsInstance(card, _Container)
        self.assertEqual(card.kwargs.get("accent_colour"), 0x16249E)
        self.assertEqual(len(card.args), 4)
        header, sep, bot_line, row = card.args
        self.assertIsInstance(header, _TextDisplay)
        self.assertIsInstance(sep, _Separator)
        self.assertIsInstance(bot_line, _TextDisplay)
        self.assertIsInstance(row, _ActionRow)
        self.assertEqual(len(row.items), 1)
        btn = row.items[0]
        self.assertEqual(btn.kwargs.get("style"), 2)  # secondary
        self.assertEqual(btn.kwargs.get("emoji"), "<:dice:1580783403693777037>")
        return view, header.args[0], bot_line.args[0], btn

    def test_dice_start_card_english_exact(self):
        _, header, bot_line, btn = self._dice_start_parts("en-US", bot_roll=4)
        self.assertEqual(
            header, "**<:dice_blue:1580782354413129798> Eco｜Dice game**"
        )
        self.assertEqual(bot_line, "Bot rolled: **`4`**")
        self.assertEqual(btn.kwargs.get("label"), "Start rolling ")

    def test_dice_start_card_chinese_exact(self):
        _, header, bot_line, btn = self._dice_start_parts("zh-TW", bot_roll=2)
        self.assertEqual(
            header, "**<:dice_blue:1580782354413129798> 金融｜骰子遊戲**"
        )
        self.assertEqual(bot_line, "機器人丟出：**`2`**")
        self.assertEqual(btn.kwargs.get("label"), "骰出去")

    def test_dice_start_card_zh_cn_is_traditional(self):
        _, header, bot_line, btn = self._dice_start_parts("zh-CN", bot_roll=6)
        self.assertEqual(
            header, "**<:dice_blue:1580782354413129798> 金融｜骰子遊戲**"
        )
        self.assertEqual(bot_line, "機器人丟出：**`6`**")
        self.assertEqual(btn.kwargs.get("label"), "骰出去")

    def _dice_result_parts(self, locale_value, bot_roll, you_roll, amount, ret, new_bal, outcome):
        view = NS["_dice_result_view"](
            _FakeInteraction(locale_value), bot_roll, you_roll, amount, ret, new_bal, outcome
        )
        # No trailing blank TextDisplay: removed entirely per user request
        # (2026-12-11); the Container is the view's only item.
        self.assertEqual(len(view.items), 1)
        card = view.items[0]
        self.assertIsInstance(card, _Container)
        self.assertEqual(len(card.args), 4)
        header, sep, rolls, result = card.args
        self.assertIsInstance(header, _TextDisplay)
        self.assertIsInstance(sep, _Separator)
        self.assertIsInstance(rolls, _TextDisplay)
        self.assertIsInstance(result, _TextDisplay)
        return card, header.args[0], rolls.args[0], result.args[0]

    def test_dice_win_card_english_exact(self):
        card, header, rolls, result = self._dice_result_parts(
            "en-US", 2, 6, 100, 200, 600, "win"
        )
        self.assertEqual(card.kwargs.get("accent_colour"), 0x00CB6A)
        self.assertEqual(header, "**<:dice_green:1580782349115986022> Eco｜Dice game**")
        self.assertEqual(rolls, "Bot rolled: **`2`**\nYou rolled: **`6`**")
        self.assertEqual(result, "**🎉 You won `$100`!**\n-# Balance: `$600`")

    def test_dice_lose_card_english_exact(self):
        card, header, rolls, result = self._dice_result_parts(
            "en-US", 5, 1, 100, 0, 400, "lose"
        )
        self.assertEqual(card.kwargs.get("accent_colour"), 0xF44F4F)
        self.assertEqual(header, "**<:dice_red:1580782351959593030> Eco｜Dice game**")
        self.assertEqual(rolls, "Bot rolled: **`5`**\nYou rolled: **`1`**")
        self.assertEqual(result, "**🥀 You lost `$100`!**\n-# Balance: `$400`")

    def test_dice_tie_card_user_spec_yellow_exact(self):
        """Tie card (user-specified, replacing the agent-added blue tie card):
        yellow dice_yellow header / 0xCBB100 accent, 'You also rolled' rolls
        line, "It's a tie" result + balance + refund note."""
        card, header, rolls, result = self._dice_result_parts(
            "en-US", 3, 3, 100, 100, 500, "draw"
        )
        self.assertEqual(card.kwargs.get("accent_colour"), 0xCBB100)
        self.assertEqual(header, "**<:dice_yellow:1580805934370783293> Eco｜Dice game**")
        self.assertEqual(rolls, "Bot rolled: **`3`**\nYou also rolled: **`3`**")
        self.assertEqual(result, "**😐 It's a tie**\n-# Balance: `$500`\n-# (Wager refunded)")
        # The old blue tie card is gone from the result builder entirely.
        self.assertNotIn("dice_blue", _src_of("_dice_result_view"))
        self.assertNotIn("games_dice_draw", _src_of("_dice_result_view"))
        self.assertNotIn("games_dice_header_blue", _src_of("_dice_result_view"))

    def test_dice_tie_card_chinese_exact(self):
        card, header, rolls, result = self._dice_result_parts(
            "zh-TW", 3, 3, 100, 100, 500, "draw"
        )
        self.assertEqual(card.kwargs.get("accent_colour"), 0xCBB100)
        self.assertEqual(header, "**<:dice_yellow:1580805934370783293> 金融｜骰子遊戲**")
        # ZH rolls line uses 丟出了 (no colon) — preserve exactly.
        self.assertEqual(rolls, "機器人丟出了**`3`**\n你也丟出了**`3`**")
        self.assertEqual(result, "**😐 平手**\n-# 餘額：`$500`\n-# （賭金已退還）")
        card, header, rolls, result = self._dice_result_parts(
            "zh-CN", 4, 4, 50, 50, 250, "draw"
        )
        self.assertEqual(header, "**<:dice_yellow:1580805934370783293> 金融｜骰子遊戲**")
        self.assertEqual(rolls, "機器人丟出了**`4`**\n你也丟出了**`4`**")
        self.assertEqual(result, "**😐 平手**\n-# 餘額：`$250`\n-# （賭金已退還）")

    def test_dice_result_cards_chinese_exact(self):
        card, header, rolls, result = self._dice_result_parts(
            "zh-TW", 2, 6, 100, 200, 600, "win"
        )
        self.assertEqual(card.kwargs.get("accent_colour"), 0x00CB6A)
        self.assertEqual(header, "**<:dice_green:1580782349115986022> 金融｜骰子遊戲**")
        self.assertEqual(rolls, "機器人丟出：**`2`**\n你丟出：**`6`**")
        self.assertEqual(result, "**🎉 你贏了 `$100`！**\n-# 餘額：`$600`")
        card, header, rolls, result = self._dice_result_parts(
            "zh-CN", 5, 1, 100, 0, 400, "lose"
        )
        self.assertEqual(card.kwargs.get("accent_colour"), 0xF44F4F)
        self.assertEqual(header, "**<:dice_red:1580782351959593030> 金融｜骰子遊戲**")
        self.assertEqual(rolls, "機器人丟出：**`5`**\n你丟出：**`1`**")
        self.assertEqual(result, "**🥀 你輸掉 `$100`！**\n-# 餘額：`$400`")
        _, _, _, result = self._dice_result_parts("zh-TW", 3, 3, 100, 100, 500, "draw")
        self.assertEqual(result, "**😐 平手**\n-# 餘額：`$500`\n-# （賭金已退還）")
        _, _, rolls, _ = self._dice_result_parts("zh-TW", 3, 3, 100, 100, 500, "draw")
        self.assertEqual(rolls, "機器人丟出了**`3`**\n你也丟出了**`3`**")

    def test_dice_click_win_settles_edits_result_claims_cooldown(self):
        FAKE_ECO[("g1", "111")] = (500, "", 0, 0, 0, 0)
        ix = _FakeInteraction("en-US", user_id=111)
        view = _make_dice_view("en-US", 100, 2)
        self.assertNotIn(("g1", "111"), NS["econ_games_cooldowns"])  # not claimed at slash
        with _fixed_player_roll(6):
            asyncio.run(view.roll_button.callback(ix))
        self.assertEqual(FAKE_ECO[("g1", "111")][0], 600)  # -100 + 200
        self.assertTrue(view.resolved)
        self.assertTrue(view.roll_button.disabled)
        self.assertTrue(view.stopped)
        self.assertIn(("g1", "111"), NS["econ_games_cooldowns"])  # claimed at click
        self.assertEqual(len(ix.edits), 1)
        card = ix.edits[0][1]["view"].items[0]
        self.assertEqual(card.kwargs.get("accent_colour"), 0x00CB6A)
        self.assertEqual(ix.sent, [])  # no ephemeral noise on success

    def test_dice_click_lose_and_tie_settle(self):
        FAKE_ECO[("g1", "111")] = (500, "", 0, 0, 0, 0)
        ix = _FakeInteraction("en-US", user_id=111)
        view = _make_dice_view("en-US", 100, 5)
        with _fixed_player_roll(1):
            asyncio.run(view.roll_button.callback(ix))
        self.assertEqual(FAKE_ECO[("g1", "111")][0], 400)
        card = ix.edits[0][1]["view"].items[0]
        self.assertEqual(card.kwargs.get("accent_colour"), 0xF44F4F)

        FAKE_ECO[("g1", "112")] = (500, "", 0, 0, 0, 0)
        ix2 = _FakeInteraction("en-US", user_id=112)
        view2 = _make_dice_view("en-US", 100, 3, user_id=112)
        with _fixed_player_roll(3):
            asyncio.run(view2.roll_button.callback(ix2))
        self.assertEqual(FAKE_ECO[("g1", "112")][0], 500)  # tie refunds
        card = ix2.edits[0][1]["view"].items[0]
        self.assertEqual(card.kwargs.get("accent_colour"), 0xCBB100)

    def test_dice_click_revalidates_bet_when_balance_dropped(self):
        # Slash-time balance was 500 (cap 250); by click time it is 150 (cap 75).
        FAKE_ECO[("g1", "111")] = (150, "", 0, 0, 0, 0)
        ix = _FakeInteraction("en-US", user_id=111)
        view = _make_dice_view("en-US", 100, 4)
        with _fixed_player_roll(6):
            asyncio.run(view.roll_button.callback(ix))
        self.assertEqual(FAKE_ECO[("g1", "111")][0], 150)  # nothing deducted
        self.assertFalse(view.resolved)
        self.assertFalse(view.roll_button.disabled)
        self.assertEqual(ix.edits, [])
        self.assertEqual(len(ix.sent), 1)
        self.assertEqual(self._assert_too_much_card(ix), "followup")
        self.assertNotIn(("g1", "111"), NS["econ_games_cooldowns"])  # not consumed

    def test_dice_click_too_poor_when_balance_below_twice_min(self):
        FAKE_ECO[("g1", "111")] = (15, "", 0, 0, 0, 0)
        ix = _FakeInteraction("en-US", user_id=111)
        view = _make_dice_view("en-US", 100, 4)
        with _fixed_player_roll(6):
            asyncio.run(view.roll_button.callback(ix))
        self.assertEqual(FAKE_ECO[("g1", "111")][0], 15)
        self.assertFalse(view.resolved)
        self.assertEqual(len(ix.sent), 1)
        self.assertEqual(self._assert_insufficient_card(ix), "followup")

    def test_dice_click_over_balance_is_insufficient_card(self):
        FAKE_ECO[("g1", "111")] = (500, "", 0, 0, 0, 0)
        ix = _FakeInteraction("en-US", user_id=111)
        view = _make_dice_view("en-US", 600, 4)
        with _fixed_player_roll(6):
            asyncio.run(view.roll_button.callback(ix))
        self.assertEqual(FAKE_ECO[("g1", "111")][0], 500)
        self.assertFalse(view.resolved)
        self.assertEqual(len(ix.sent), 1)
        self.assertEqual(self._assert_insufficient_card(ix), "followup")

    def test_dice_second_click_after_resolve_rejected(self):
        FAKE_ECO[("g1", "111")] = (500, "", 0, 0, 0, 0)
        ix = _FakeInteraction("en-US", user_id=111)
        view = _make_dice_view("en-US", 100, 2)
        with _fixed_player_roll(6):
            asyncio.run(view.roll_button.callback(ix))
        self.assertEqual(FAKE_ECO[("g1", "111")][0], 600)
        ix2 = _FakeInteraction("en-US", user_id=111)
        with _fixed_player_roll(6):
            asyncio.run(view.roll_button.callback(ix2))
        self.assertEqual(FAKE_ECO[("g1", "111")][0], 600)  # deducted once
        self.assertEqual(len(ix2.sent), 1)
        self.assertIn("already resolved", ix2.sent[0][1][0])

    def test_dice_concurrent_double_click_deducts_once(self):
        FAKE_ECO[("g1", "111")] = (500, "", 0, 0, 0, 0)
        view = _make_dice_view("en-US", 100, 2)
        ix1 = _FakeInteraction("en-US", user_id=111)
        ix2 = _FakeInteraction("en-US", user_id=111)

        async def _two():
            return await asyncio.gather(
                view.roll_button.callback(ix1),
                view.roll_button.callback(ix2),
                return_exceptions=True,
            )

        with _fixed_player_roll(6):
            asyncio.run(_two())
        self.assertEqual(FAKE_ECO[("g1", "111")][0], 600)  # exactly one settle
        edits = [ix for ix in (ix1, ix2) if ix.edits]
        self.assertEqual(len(edits), 1)
        already = [ix for ix in (ix1, ix2) if ix.sent and "already resolved" in ix.sent[0][1][0]]
        self.assertEqual(len(already), 1)

    def test_dice_non_owner_blocked(self):
        ix = _FakeInteraction("en-US", user_id=111)
        view = _make_dice_view("en-US", 100, 4)
        other = _FakeInteraction("en-US", user_id=222)
        self.assertFalse(asyncio.run(view.interaction_check(other)))
        self.assertEqual(len(other.sent), 1)
        self.assertEqual(other.sent[0][0], "response")
        self.assertIn("Only the original asker", other.sent[0][1][0])
        self.assertTrue(asyncio.run(view.interaction_check(ix)))

    def test_dice_timeout_disables_button_and_deducts_nothing(self):
        FAKE_ECO[("g1", "111")] = (500, "", 0, 0, 0, 0)
        view = _make_dice_view("en-US", 100, 4)
        msg = _FakeMessage()
        view.message = msg
        asyncio.run(view.on_timeout())
        self.assertTrue(view.roll_button.disabled)
        self.assertEqual(len(msg.edits), 1)
        self.assertIs(msg.edits[0][1]["view"], view)
        self.assertEqual(FAKE_ECO[("g1", "111")][0], 500)
        self.assertNotIn(("g1", "111"), NS["econ_games_cooldowns"])

    # -- /eco games slots lever flow (V2 start + spinning + result cards,
    #    exact user layout; staged one-by-one reel reveal) --
    def test_slots_reveal_interval_is_two_seconds(self):
        self.assertEqual(NS["SLOT_REVEAL_INTERVAL"], 2.0)
        # The old single spin delay is gone; reveals use the per-reel interval.
        self.assertNotIn("SLOT_SPIN_DELAY", SRC)

    def test_no_empty_text_display_in_any_games_view(self):
        """Regression for the 2026-12-11 live /eco games slots failure:
        every slots/dice view ended with ui.TextDisplay(""), and Discord's API
        requires TextDisplay content to be 1-4000 chars, so the followup.send
        got HTTP 400 (50035) and the @error handler replied "Something went
        wrong". discord.py does NOT check this locally and to_components()
        passes it through, so only a content assertion catches it. The
        trailing blanks were removed entirely per user request (2026-12-11);
        this walk still guards every remaining TextDisplay in every games
        view incl. all locales and all result variants."""
        def _walk_texts(node, out):
            if isinstance(node, _TextDisplay):
                out.append(node.args[0] if node.args else "")
            for child in getattr(node, "args", []) or []:
                if isinstance(child, (_TextDisplay, _Container, _Section, _ActionRow)):
                    _walk_texts(child, out)
            for child in getattr(node, "items", []) or []:
                _walk_texts(child, out)

        views = []
        for locale in ("en-US", "zh-TW", "zh-CN"):
            views.append(_make_slots_view(locale, 100))
            views.append(_make_dice_view(locale, 100, bot_roll=4))
            views.append(_make_rps_view(locale, 100))
            inter = _FakeInteraction(locale)
            views.append(NS["_slots_spinning_view"](inter))
            for revealed in (1, 2, 3):
                views.append(NS["_slots_spinning_view"](
                    inter, ("🍒", "🍒", "🍋"), revealed))
            for mult, syms in ((50, ("7️⃣", "7️⃣", "7️⃣")),
                               (10, ("🍒", "🍒", "🍒")),
                               (2, ("7️⃣", "7️⃣", "🍒")),
                               (0, ("7️⃣", "🍒", "💰"))):
                views.append(NS["_slots_result_view"](
                    inter, syms, mult, 100, 100 * mult, 999900))
            for outcome in ("win", "draw", "lose"):
                views.append(NS["_dice_result_view"](
                    inter, 4, 6, 100, 200, 1000, outcome))
        for view in views:
            texts = []
            _walk_texts(view, texts)
            self.assertTrue(texts, "expected TextDisplay nodes in view")
            for content in texts:
                self.assertTrue(
                    1 <= len(content) <= 4000,
                    f"empty/oversize TextDisplay content would be rejected by Discord: {content!r}",
                )

    def test_slots_reels_line_substitutes_per_position(self):
        syms = ("🍒", "🍋", "🔔")
        line = NS["_slots_reels_line"]
        self.assertEqual(
            line(syms, 0),
            "# <a:slot_1:1580847809123455037>｜<a:slot_2:1580848370145165322>"
            "｜<a:slot_3:1580849153385177098>",
        )
        self.assertEqual(
            line(syms, 1),
            "# 🍒｜<a:slot_2:1580848370145165322>｜<a:slot_3:1580849153385177098>",
        )
        self.assertEqual(
            line(syms, 2),
            "# 🍒｜🍋｜<a:slot_3:1580849153385177098>",
        )
        self.assertEqual(line(syms, 3), "# 🍒｜🍋｜🔔")

    def test_slots_separator_between_section_and_text(self):
        """2026-12-11 user report: in the live slots cards the reels line and
        the payout/result text below it looked merged (no visual gap). A
        Separator cannot be a child of a Section, so every slots card is now
        Section(reels only) + Separator + payout/result TextDisplay. Assert
        that shape on every slots card variant, and that no Section holds
        more than one TextDisplay."""
        cards = []
        for locale in ("en-US", "zh-TW", "zh-CN"):
            cards.append(_make_slots_view(locale, 100).items[0])
            inter = _FakeInteraction(locale)
            cards.append(NS["_slots_spinning_view"](inter).items[0])
            for revealed in (1, 2, 3):
                cards.append(NS["_slots_spinning_view"](
                    inter, ("🍒", "🍒", "🍋"), revealed).items[0])
            for mult, syms in ((50, ("7️⃣", "7️⃣", "7️⃣")),
                               (10, ("🍒", "🍒", "🍒")),
                               (2, ("7️⃣", "7️⃣", "🍒")),
                               (0, ("7️⃣", "🍒", "💰"))):
                cards.append(NS["_slots_result_view"](
                    inter, syms, mult, 100, 100 * mult, 999900).items[0])
        self.assertTrue(cards)
        for card in cards:
            self.assertIsInstance(card, _Container)
            for i, child in enumerate(card.args):
                if isinstance(child, _Section):
                    # Exactly one TextDisplay inside the Section (the reels line).
                    self.assertEqual(len(child.args), 1)
                    self.assertIsInstance(child.args[0], _TextDisplay)
                    # A Separator, then the payout/result TextDisplay, follows.
                    self.assertIsInstance(card.args[i + 1], _Separator)
                    self.assertIsInstance(card.args[i + 2], _TextDisplay)

    def test_no_trailing_blank_text_display_in_slots_or_dice_views(self):
        """2026-12-11 user request: remove ALL trailing blank TextDisplays
        ("全部拿掉"). Every slots/dice view used to end with a trailing
        TextDisplay("_ _") (itself the ba9b3ed fix for the live failure
        caused by trailing TextDisplay("")); the user asked for them to be
        gone entirely. Assert the Container is each view's only item and no
        TextDisplay anywhere in the view is blank ("_ _" or "")."""
        def _walk_texts(node, out):
            if isinstance(node, _TextDisplay):
                out.append(node.args[0] if node.args else "")
            for child in getattr(node, "args", []) or []:
                if isinstance(child, (_TextDisplay, _Container, _Section, _ActionRow)):
                    _walk_texts(child, out)
            for child in getattr(node, "items", []) or []:
                _walk_texts(child, out)

        views = []
        for locale in ("en-US", "zh-TW", "zh-CN"):
            views.append(_make_slots_view(locale, 100))
            views.append(_make_dice_view(locale, 100, bot_roll=4))
            inter = _FakeInteraction(locale)
            views.append(NS["_slots_spinning_view"](inter))
            for revealed in (1, 2, 3):
                views.append(NS["_slots_spinning_view"](
                    inter, ("🍒", "🍒", "🍋"), revealed))
            for mult, syms in ((50, ("7️⃣", "7️⃣", "7️⃣")),
                               (10, ("🍒", "🍒", "🍒")),
                               (2, ("7️⃣", "7️⃣", "🍒")),
                               (0, ("7️⃣", "🍒", "💰"))):
                views.append(NS["_slots_result_view"](
                    inter, syms, mult, 100, 100 * mult, 999900))
            for outcome in ("win", "draw", "lose"):
                views.append(NS["_dice_result_view"](
                    inter, 4, 6, 100, 200, 1000, outcome))
        self.assertTrue(views)
        for view in views:
            self.assertEqual(len(view.items), 1,
                             "slots/dice view must be exactly the card")
            self.assertIsInstance(view.items[0], _Container)
            texts = []
            _walk_texts(view, texts)
            for content in texts:
                self.assertNotIn(content, ("", "_ _"),
                                 "no trailing blank TextDisplay may remain")

    def _slots_start_parts(self, locale_value):
        view = _make_slots_view(locale_value, 100)
        # No trailing blank TextDisplay: removed entirely per user request
        # (2026-12-11); the Container is the view's only item.
        self.assertEqual(len(view.items), 1)
        card = view.items[0]
        self.assertIsInstance(card, _Container)
        self.assertEqual(card.kwargs.get("accent_colour"), 0x16249E)
        return view, card

    def test_slots_start_card_english_exact(self):
        _, card = self._slots_start_parts("en-US")
        # EN: 5 children (header / Separator / Section / Separator / payouts).
        # Separator cannot go inside a Section, so the payouts line moved OUT
        # of the Section (2026-12-11 user report: reels line and payout text
        # looked merged); Section now holds only the preview line.
        self.assertEqual(len(card.args), 5)
        header, sep, section, sep2, payouts = card.args
        self.assertIsInstance(header, _TextDisplay)
        self.assertEqual(
            header.args[0], "**<:slot_blue:1580851497388736573> Eco｜Slot game**"
        )
        self.assertIsInstance(sep, _Separator)
        self.assertIsInstance(section, _Section)
        self.assertIsInstance(sep2, _Separator)
        self.assertEqual(len(section.args), 1)
        preview = section.args[0]
        self.assertIsInstance(preview, _TextDisplay)
        self.assertEqual(preview.args[0], "# 💰｜7️⃣｜🍒")
        self.assertIsInstance(payouts, _TextDisplay)
        self.assertEqual(
            payouts.args[0],
            "-# 7️⃣7️⃣7️⃣: 50× • 3 of a kind: 10× • 2 of a kind: 2× \n"
            "**Press <:hands:1580850138316935250> to start and pay `$100`**",
        )
        btn = section.accessory
        self.assertEqual(btn.kwargs.get("style"), 2)  # secondary
        self.assertEqual(btn.kwargs.get("label"), "")
        self.assertEqual(btn.kwargs.get("emoji"), "<:1000012219:1580850138316935250>")
        self.assertFalse(btn.disabled)

    def test_slots_start_card_chinese_exact(self):
        _, card = self._slots_start_parts("zh-TW")
        # ZH: 5 children (header / Separator / Section / Separator / payouts);
        # payouts is a SEPARATE TextDisplay after the Section, now with a
        # Separator between them (2026-12-11 user report: looked merged).
        self.assertEqual(len(card.args), 5)
        header, sep, section, sep2, payouts = card.args
        self.assertIsInstance(header, _TextDisplay)
        self.assertEqual(
            header.args[0], "**<:slot_blue:1580851497388736573> 金融｜拉霸機遊戲**"
        )
        self.assertIsInstance(sep, _Separator)
        self.assertIsInstance(section, _Section)
        self.assertIsInstance(sep2, _Separator)
        self.assertEqual(len(section.args), 1)
        preview = section.args[0]
        self.assertIsInstance(preview, _TextDisplay)
        self.assertEqual(preview.args[0], "# 💰｜7️⃣｜🍒")
        self.assertIsInstance(payouts, _TextDisplay)
        self.assertEqual(
            payouts.args[0],
            "-# 7️⃣7️⃣7️⃣：50倍 • 3連：10倍 • 雙連：2倍\n"
            "**按下 <:hands:1580850138316935250> 以開始並支付 `$100`**",
        )
        btn = section.accessory
        self.assertEqual(btn.kwargs.get("style"), 2)
        self.assertEqual(btn.kwargs.get("label"), "")
        self.assertEqual(btn.kwargs.get("emoji"), "<:1000012219:1580850138316935250>")
        self.assertFalse(btn.disabled)

    def test_slots_start_card_zh_cn_is_traditional(self):
        _, card = self._slots_start_parts("zh-CN")
        self.assertEqual(len(card.args), 5)
        header, _, section, _, payouts = card.args
        self.assertEqual(
            header.args[0], "**<:slot_blue:1580851497388736573> 金融｜拉霸機遊戲**"
        )
        self.assertEqual(len(section.args), 1)
        self.assertEqual(
            payouts.args[0],
            "-# 7️⃣7️⃣7️⃣：50倍 • 3連：10倍 • 雙連：2倍\n"
            "**按下 <:hands:1580850138316935250> 以開始並支付 `$100`**",
        )

    def _slots_spinning_parts(self, locale_value):
        view = NS["_slots_spinning_view"](_FakeInteraction(locale_value))
        # No trailing blank TextDisplay: removed entirely per user request
        # (2026-12-11); the Container is the view's only item.
        self.assertEqual(len(view.items), 1)
        card = view.items[0]
        self.assertIsInstance(card, _Container)
        self.assertEqual(card.kwargs.get("accent_colour"), 0x16249E)
        # 5 children (header / Separator / Section / Separator / waiting):
        # the waiting line moved OUT of the Section with a Separator between
        # (2026-12-11 user report: reels line and text below looked merged).
        self.assertEqual(len(card.args), 5)
        header, sep, section, sep2, waiting = card.args
        self.assertIsInstance(header, _TextDisplay)
        self.assertIsInstance(sep, _Separator)
        self.assertIsInstance(section, _Section)
        self.assertIsInstance(sep2, _Separator)
        self.assertEqual(len(section.args), 1)
        reels = section.args[0]
        self.assertIsInstance(reels, _TextDisplay)
        self.assertIsInstance(waiting, _TextDisplay)
        btn = section.accessory
        self.assertTrue(btn.disabled)
        self.assertEqual(btn.kwargs.get("style"), 2)
        self.assertEqual(btn.kwargs.get("emoji"), "<:1000012219:1580850138316935250>")
        return header.args[0], reels.args[0], waiting.args[0]

    def test_slots_spinning_card_english_exact(self):
        header, reels, waiting = self._slots_spinning_parts("en-US")
        self.assertEqual(
            header, "**<:slot_blue:1580851497388736573> Eco｜Slot game**"
        )
        self.assertEqual(
            reels,
            "# <a:slot_1:1580847809123455037>｜<a:slot_2:1580848370145165322>"
            "｜<a:slot_3:1580849153385177098>",
        )
        self.assertEqual(waiting, "**Wait for the results...**")

    def test_slots_spinning_card_chinese_exact(self):
        header, reels, waiting = self._slots_spinning_parts("zh-TW")
        self.assertEqual(
            header, "**<:slot_blue:1580851497388736573> 金融｜拉霸機遊戲**"
        )
        self.assertEqual(
            reels,
            "# <a:slot_1:1580847809123455037>｜<a:slot_2:1580848370145165322>"
            "｜<a:slot_3:1580849153385177098>",
        )
        self.assertEqual(waiting, "**等待結果...**")
        header, _, waiting = self._slots_spinning_parts("zh-CN")
        self.assertEqual(
            header, "**<:slot_blue:1580851497388736573> 金融｜拉霸機遊戲**"
        )
        self.assertEqual(waiting, "**等待結果...**")

    def _slots_result_parts(self, view, locale_value="en-US"):
        """Result card (last edit) of a slots click: (card, header, reels, body).

        Structure per the user's cards: Container(header / Separator /
        Section(reels, accessory=disabled lever) / Separator / body), and
        the Container is the view's only item (trailing blank TextDisplay
        removed entirely per user request, 2026-12-11). The Separator
        between Section and body was added 2026-12-11 (user report: reels
        line and result text looked merged).
        """
        self.assertEqual(len(view.items), 1)
        card = view.items[0]
        self.assertIsInstance(card, _Container)
        self.assertEqual(len(card.args), 5)
        header, sep, section, sep2, body = card.args
        self.assertIsInstance(header, _TextDisplay)
        self.assertIsInstance(sep, _Separator)
        self.assertIsInstance(section, _Section)
        self.assertIsInstance(sep2, _Separator)
        self.assertEqual(len(section.args), 1)
        reels = section.args[0]
        self.assertIsInstance(reels, _TextDisplay)
        self.assertIsInstance(body, _TextDisplay)
        btn = section.accessory
        self.assertTrue(btn.disabled)
        self.assertEqual(btn.kwargs.get("style"), 2)
        self.assertEqual(btn.kwargs.get("emoji"), "<:1000012219:1580850138316935250>")
        return card, header.args[0], reels.args[0], body.args[0]

    def _assert_slots_reveal_sequence(self, ix, symbols):
        """Edits after a lever click: spinning, reveal 1, reveal 2, reveal 3,
        then the result card — one reel substituted per step."""
        self.assertEqual(len(ix.edits), 5)
        animated = (
            "<a:slot_1:1580847809123455037>",
            "<a:slot_2:1580848370145165322>",
            "<a:slot_3:1580849153385177098>",
        )
        for step, revealed in enumerate((0, 1, 2, 3)):
            card = ix.edits[step][1]["view"].items[0]
            self.assertEqual(card.kwargs.get("accent_colour"), 0x16249E)
            section = card.args[2]
            reels_line = section.args[0].args[0]
            expected = "# " + "｜".join(
                symbols[i] if i < revealed else animated[i] for i in range(3)
            )
            self.assertEqual(reels_line, expected, f"reveal step {step}")
            self.assertTrue(section.accessory.disabled)

    def test_slots_click_win_50x_spins_then_result(self):
        FAKE_ECO[("g1", "111")] = (500, "", 0, 0, 0, 0)
        ix = _FakeInteraction("en-US", user_id=111)
        view = _make_slots_view("en-US", 100)
        self.assertNotIn(("g1", "111"), NS["econ_games_cooldowns"])  # not claimed at slash
        with _fixed_slots_spin(["6️⃣7️⃣", "6️⃣7️⃣", "6️⃣7️⃣"]), _no_reveal_delay():
            asyncio.run(view.lever_button.callback(ix))
        self.assertEqual(FAKE_ECO[("g1", "111")][0], 5400)  # -100 + 50x
        self.assertTrue(view.resolved)
        self.assertTrue(view.lever_button.disabled)
        self.assertTrue(view.stopped)
        self.assertIn(("g1", "111"), NS["econ_games_cooldowns"])  # claimed at click
        # Staged reveal: spinning + 3 one-by-one reveals, then the result card.
        self._assert_slots_reveal_sequence(ix, ["6️⃣7️⃣", "6️⃣7️⃣", "6️⃣7️⃣"])
        card, header, reels, body = self._slots_result_parts(
            ix.edits[4][1]["view"], "en-US")
        self.assertEqual(card.kwargs.get("accent_colour"), 0x00CB6A)
        self.assertEqual(
            header, "**<:slot_green:1580851515503943730> Eco｜Slot game**")
        self.assertEqual(reels, "# 6️⃣7️⃣｜6️⃣7️⃣｜6️⃣7️⃣")
        self.assertEqual(
            body,
            "-# Triple 7!\n**🤑 You won `50×`, `$5000`!**\n-# Balance: `$5400`",
        )
        self.assertEqual(ix.sent, [])  # no ephemeral noise on success

    def test_slots_click_pair_2x_and_lose_settle(self):
        FAKE_ECO[("g1", "111")] = (500, "", 0, 0, 0, 0)
        ix = _FakeInteraction("en-US", user_id=111)
        view = _make_slots_view("en-US", 100)
        with _fixed_slots_spin(["🍒", "🍒", "🍋"]), _no_reveal_delay():
            asyncio.run(view.lever_button.callback(ix))
        self.assertEqual(FAKE_ECO[("g1", "111")][0], 600)  # -100 + 2x
        self._assert_slots_reveal_sequence(ix, ["🍒", "🍒", "🍋"])
        card, header, reels, body = self._slots_result_parts(
            ix.edits[4][1]["view"], "en-US")
        self.assertEqual(card.kwargs.get("accent_colour"), 0xCBB100)
        self.assertEqual(
            header, "**<:slot_yellow:1580851500962545754> Eco｜Slot game**")
        self.assertEqual(reels, "# 🍒｜🍒｜🍋")
        self.assertEqual(
            body,
            "-# 2 of a kind!\n**🤓 You won `2×`, `$200`! **\n-# Balance: `$600`",
        )

        FAKE_ECO[("g1", "112")] = (500, "", 0, 0, 0, 0)
        ix2 = _FakeInteraction("en-US", user_id=112)
        view2 = _make_slots_view("en-US", 100, user_id=112)
        with _fixed_slots_spin(["🍒", "🍋", "🔔"]), _no_reveal_delay():
            asyncio.run(view2.lever_button.callback(ix2))
        self.assertEqual(FAKE_ECO[("g1", "112")][0], 400)  # lost stake
        self._assert_slots_reveal_sequence(ix2, ["🍒", "🍋", "🔔"])
        card, header, reels, body = self._slots_result_parts(
            ix2.edits[4][1]["view"], "en-US")
        self.assertEqual(card.kwargs.get("accent_colour"), 0xF44F4F)
        self.assertEqual(
            header, "**<:slot_red:1580851513230753832> Eco｜Slot game**")
        self.assertEqual(reels, "# 🍒｜🍋｜🔔")
        self.assertEqual(
            body, "**😩 You lost `$100`**\n-# Balance: `$400`")

    def test_slots_click_revalidates_bet_when_balance_dropped(self):
        # Slash-time balance was 500 (cap 250); by click time it is 150 (cap 75).
        FAKE_ECO[("g1", "111")] = (150, "", 0, 0, 0, 0)
        ix = _FakeInteraction("en-US", user_id=111)
        view = _make_slots_view("en-US", 100)
        with _fixed_slots_spin(["6️⃣7️⃣", "6️⃣7️⃣", "6️⃣7️⃣"]), _no_reveal_delay():
            asyncio.run(view.lever_button.callback(ix))
        self.assertEqual(FAKE_ECO[("g1", "111")][0], 150)  # nothing deducted
        self.assertFalse(view.resolved)
        self.assertFalse(view.lever_button.disabled)
        self.assertEqual(ix.edits, [])
        self.assertEqual(len(ix.sent), 1)
        self.assertEqual(self._assert_too_much_card(ix), "followup")
        self.assertNotIn(("g1", "111"), NS["econ_games_cooldowns"])  # not consumed

    def test_slots_click_over_balance_is_insufficient_card(self):
        FAKE_ECO[("g1", "111")] = (500, "", 0, 0, 0, 0)
        ix = _FakeInteraction("en-US", user_id=111)
        view = _make_slots_view("en-US", 600)
        with _fixed_slots_spin(["🍒", "🍒", "🍒"]), _no_reveal_delay():
            asyncio.run(view.lever_button.callback(ix))
        self.assertEqual(FAKE_ECO[("g1", "111")][0], 500)
        self.assertFalse(view.resolved)
        self.assertEqual(len(ix.sent), 1)
        self.assertEqual(self._assert_insufficient_card(ix), "followup")

    def test_slots_second_click_after_resolve_rejected(self):
        FAKE_ECO[("g1", "111")] = (500, "", 0, 0, 0, 0)
        ix = _FakeInteraction("en-US", user_id=111)
        view = _make_slots_view("en-US", 100)
        with _fixed_slots_spin(["🍒", "🍒", "🍒"]), _no_reveal_delay():
            asyncio.run(view.lever_button.callback(ix))
        self.assertEqual(FAKE_ECO[("g1", "111")][0], 1400)  # -100 + 10x
        ix2 = _FakeInteraction("en-US", user_id=111)
        with _fixed_slots_spin(["🍒", "🍒", "🍒"]), _no_reveal_delay():
            asyncio.run(view.lever_button.callback(ix2))
        self.assertEqual(FAKE_ECO[("g1", "111")][0], 1400)  # deducted once
        self.assertEqual(len(ix2.sent), 1)
        self.assertIn("already resolved", ix2.sent[0][1][0])

    def test_slots_concurrent_double_click_deducts_once(self):
        FAKE_ECO[("g1", "111")] = (500, "", 0, 0, 0, 0)
        view = _make_slots_view("en-US", 100)
        ix1 = _FakeInteraction("en-US", user_id=111)
        ix2 = _FakeInteraction("en-US", user_id=111)

        async def _two():
            return await asyncio.gather(
                view.lever_button.callback(ix1),
                view.lever_button.callback(ix2),
                return_exceptions=True,
            )

        with _fixed_slots_spin(["🍒", "🍒", "🍒"]), _no_reveal_delay():
            asyncio.run(_two())
        self.assertEqual(FAKE_ECO[("g1", "111")][0], 1400)  # exactly one settle
        edits = [ix for ix in (ix1, ix2) if ix.edits]
        self.assertEqual(len(edits), 1)
        already = [ix for ix in (ix1, ix2) if ix.sent and "already resolved" in ix.sent[0][1][0]]
        self.assertEqual(len(already), 1)

    def test_slots_non_owner_blocked(self):
        ix = _FakeInteraction("en-US", user_id=111)
        view = _make_slots_view("en-US", 100)
        other = _FakeInteraction("en-US", user_id=222)
        self.assertFalse(asyncio.run(view.interaction_check(other)))
        self.assertEqual(len(other.sent), 1)
        self.assertEqual(other.sent[0][0], "response")
        self.assertIn("Only the original asker", other.sent[0][1][0])
        self.assertTrue(asyncio.run(view.interaction_check(ix)))

    def test_slots_timeout_disables_button_and_deducts_nothing(self):
        FAKE_ECO[("g1", "111")] = (500, "", 0, 0, 0, 0)
        view = _make_slots_view("en-US", 100)
        msg = _FakeMessage()
        view.message = msg
        asyncio.run(view.on_timeout())
        self.assertTrue(view.lever_button.disabled)
        self.assertEqual(len(msg.edits), 1)
        self.assertIs(msg.edits[0][1]["view"], view)
        self.assertEqual(FAKE_ECO[("g1", "111")][0], 500)
        self.assertNotIn(("g1", "111"), NS["econ_games_cooldowns"])

    def test_slots_play_again_removed(self):
        """The user's final slots result cards have no Play-again button:
        the result view is exactly the card alone (no ActionRow, no trailing
        blank TextDisplay), and the PlayAgain callback no longer handles slots."""
        view = NS["_slots_result_view"](
            _FakeInteraction("en-US"), ("🍒", "🍋", "🔔"), 0, 100, 0, 400)
        self.assertEqual(len(view.items), 1)
        self.assertIsInstance(view.items[0], _Container)
        self.assertNotIn('if game == "slots":', _src_of("EconGamesPlayAgainButton"))
        self.assertNotIn("_games_immediate_result_view", _src_of("SlotsLeverButton"))

    def _slots_result_view(self, locale_value, symbols, mult, amount, ret, new_bal):
        return NS["_slots_result_view"](
            _FakeInteraction(locale_value), symbols, mult, amount, ret, new_bal)

    def test_slots_result_jackpot_50x_exact(self):
        card, header, reels, body = self._slots_result_parts(
            self._slots_result_view("en-US", ("6️⃣7️⃣", "6️⃣7️⃣", "6️⃣7️⃣"),
                                    50, 100, 5000, 5400), "en-US")
        self.assertEqual(card.kwargs.get("accent_colour"), 0x00CB6A)
        self.assertEqual(
            header, "**<:slot_green:1580851515503943730> Eco｜Slot game**")
        self.assertEqual(reels, "# 6️⃣7️⃣｜6️⃣7️⃣｜6️⃣7️⃣")
        self.assertEqual(
            body,
            "-# Triple 7!\n**🤑 You won `50×`, `$5000`!**\n-# Balance: `$5400`",
        )
        card, header, reels, body = self._slots_result_parts(
            self._slots_result_view("zh-TW", ("6️⃣7️⃣", "6️⃣7️⃣", "6️⃣7️⃣"),
                                    50, 100, 5000, 5400), "zh-TW")
        self.assertEqual(card.kwargs.get("accent_colour"), 0x00CB6A)
        self.assertEqual(
            header, "**<:slot_green:1580851515503943730> 金融｜拉霸機遊戲**")
        self.assertEqual(reels, "# 6️⃣7️⃣｜6️⃣7️⃣｜6️⃣7️⃣")
        self.assertEqual(
            body,
            "-# Triple 7!\n**🤑 你贏了 `50倍`，`$5000`！**\n-# 餘額：`$5400`",
        )

    def test_slots_result_trips_10x_exact_derived(self):
        """DERIVED (not user-supplied): the user gave pair/triple-7/lose but
        no 10x card; this one follows the jackpot format (green 0x00CB6A).
        If he sends his own 10x card later, replace this test with it."""
        card, header, reels, body = self._slots_result_parts(
            self._slots_result_view("en-US", ("🍒", "🍒", "🍒"),
                                    10, 100, 1000, 1400), "en-US")
        self.assertEqual(card.kwargs.get("accent_colour"), 0x00CB6A)
        self.assertEqual(
            header, "**<:slot_green:1580851515503943730> Eco｜Slot game**")
        self.assertEqual(reels, "# 🍒｜🍒｜🍒")
        self.assertEqual(
            body,
            "-# 3 of a kind!\n**🤑 You won `10×`, `$1000`!**\n-# Balance: `$1400`",
        )
        card, header, reels, body = self._slots_result_parts(
            self._slots_result_view("zh-TW", ("🍒", "🍒", "🍒"),
                                    10, 100, 1000, 1400), "zh-TW")
        self.assertEqual(card.kwargs.get("accent_colour"), 0x00CB6A)
        self.assertEqual(
            header, "**<:slot_green:1580851515503943730> 金融｜拉霸機遊戲**")
        self.assertEqual(reels, "# 🍒｜🍒｜🍒")
        self.assertEqual(
            body,
            "-# 三連！\n**🤑 你贏了 `10倍`，`$1000`！**\n-# 餘額：`$1400`",
        )

    def test_slots_result_pair_2x_exact(self):
        card, header, reels, body = self._slots_result_parts(
            self._slots_result_view("en-US", ("7️⃣", "7️⃣", "🍒"),
                                    2, 100, 200, 600), "en-US")
        self.assertEqual(card.kwargs.get("accent_colour"), 0xCBB100)
        self.assertEqual(
            header, "**<:slot_yellow:1580851500962545754> Eco｜Slot game**")
        self.assertEqual(reels, "# 7️⃣｜7️⃣｜🍒")
        # Note the trailing space before the closing ** in the user's EN text.
        self.assertEqual(
            body,
            "-# 2 of a kind!\n**🤓 You won `2×`, `$200`! **\n-# Balance: `$600`",
        )
        card, header, reels, body = self._slots_result_parts(
            self._slots_result_view("zh-TW", ("7️⃣", "7️⃣", "🍒"),
                                    2, 100, 200, 600), "zh-TW")
        self.assertEqual(card.kwargs.get("accent_colour"), 0xCBB100)
        self.assertEqual(
            header, "**<:slot_yellow:1580851500962545754> 金融｜拉霸機遊戲**")
        self.assertEqual(reels, "# 7️⃣｜7️⃣｜🍒")
        self.assertEqual(
            body,
            "-# 雙連！\n**🤓 你贏了 `2倍`，`$200` ！**\n-# 餘額：`$600`",
        )

    def test_slots_result_lose_exact(self):
        card, header, reels, body = self._slots_result_parts(
            self._slots_result_view("en-US", ("7️⃣", "🍒", "💰"),
                                    0, 100, 0, 400), "en-US")
        self.assertEqual(card.kwargs.get("accent_colour"), 0xF44F4F)
        self.assertEqual(
            header, "**<:slot_red:1580851513230753832> Eco｜Slot game**")
        self.assertEqual(reels, "# 7️⃣｜🍒｜💰")
        self.assertEqual(
            body, "**😩 You lost `$100`**\n-# Balance: `$400`")
        card, header, reels, body = self._slots_result_parts(
            self._slots_result_view("zh-TW", ("7️⃣", "🍒", "💰"),
                                    0, 100, 0, 400), "zh-TW")
        self.assertEqual(card.kwargs.get("accent_colour"), 0xF44F4F)
        self.assertEqual(
            header, "**<:slot_red:1580851513230753832> 金融｜拉霸機遊戲**")
        self.assertEqual(reels, "# 7️⃣｜🍒｜💰")
        self.assertEqual(
            body, "**😩 你虧了 `$100`**\n-# 餘額：`$400`")

    def test_slots_result_zh_cn_is_traditional(self):
        for mult, syms, ret, bal in (
                (50, ("6️⃣7️⃣", "6️⃣7️⃣", "6️⃣7️⃣"), 5000, 5400),
                (10, ("🍒", "🍒", "🍒"), 1000, 1400),
                (2, ("7️⃣", "7️⃣", "🍒"), 200, 600),
                (0, ("7️⃣", "🍒", "💰"), 0, 400)):
            _, header, _, body = self._slots_result_parts(
                self._slots_result_view("zh-CN", syms, mult, 100, ret, bal),
                "zh-CN")
            self.assertIn("金融｜拉霸機遊戲", header)
            self.assertNotIn("拉霸机", header)
            self.assertNotIn("余额", body)


if __name__ == "__main__":
    unittest.main(verbosity=2)
