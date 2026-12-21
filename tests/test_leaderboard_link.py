"""Leaderboard web link button next to the Level ⇄ 67 Rank toggle.

OSLF 2026-12-21: 入口連結按鈕放在切換等級/67次數按鈕旁，連到公開頁
https://67.bot.cd/leaderboard/{guild_id}。V2 卡片本身不動。
Run: python3 tests/test_leaderboard_link.py (runtime part needs discord.py)
"""
import ast
import importlib.util
import pathlib
import types
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
HAS_DISCORD = importlib.util.find_spec("discord") is not None


class LeaderboardLinkSourceTest(unittest.TestCase):
    def test_link_button_beside_toggle(self):
        self.assertIn('label="Leaderboard"', SRC)
        self.assertIn('url=f"https://67.bot.cd/leaderboard/{guild.id}"', SRC)
        self.assertIn("ui.ActionRow(btn, link)", SRC)
        self.assertIn("discord.ButtonStyle.link", SRC)


@unittest.skipUnless(HAS_DISCORD, "discord.py not installed")
class LeaderboardLinkRuntimeTest(unittest.TestCase):
    def test_view_payload_has_link_button(self):
        import discord
        from discord import ui

        tree = ast.parse(SRC)
        node = next(
            n for n in tree.body
            if isinstance(n, ast.ClassDef) and n.name == "LevelLeaderboardView"
        )
        # build_card references bot/sqlite at call time only; __init__ is pure.
        ns = {"discord": discord, "ui": ui, "sqlite3": __import__("sqlite3"),
              "bot": types.SimpleNamespace(), "logger": __import__("logging").getLogger(),
              "DB_PATH": ":memory:", "render_board_leaderboard_card": None}
        exec(compile(ast.Module(body=[node], type_ignores=[]), "main.py", "exec"), ns)
        guild = types.SimpleNamespace(id=1504668168830849165)
        view = ns["LevelLeaderboardView"](guild, mode="level")
        payload = str(view.to_components())
        self.assertIn("https://67.bot.cd/leaderboard/1504668168830849165", payload)
        self.assertIn("lb_level_toggle", payload)


if __name__ == "__main__":
    unittest.main()
