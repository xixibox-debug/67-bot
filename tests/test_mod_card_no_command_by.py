import pathlib, unittest

SRC = pathlib.Path(__file__).resolve().parents[1] / "main.py"


class TestModCardNoCommandBy(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.src = SRC.read_text(encoding="utf-8")

    def test_no_command_by_footer(self):
        # mute/unmute/kick/ban/unban 成功卡：Separator + Command by 多餘，全砍
        self.assertNotIn("Command by", self.src)
        self.assertNotIn("指令由", self.src)
        self.assertNotIn("command_grey", self.src)

    def test_mod_cards_still_present(self):
        for frag in [
            "has been muted",
            "has been unmuted",
            "has been kicked",
            "has been banned",
            "has been unbanned",
            "已被禁言",
            "已被解除禁言",
            "已被踢出",
            "已被停權",
            "已被解除停權",
        ]:
            self.assertIn(frag, self.src)


if __name__ == "__main__":
    unittest.main()
