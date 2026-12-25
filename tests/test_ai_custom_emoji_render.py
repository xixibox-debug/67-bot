import ast, pathlib, re, unittest

SRC = pathlib.Path(__file__).resolve().parents[1] / "main.py"


def _load():
    src = SRC.read_text(encoding="utf-8")
    tree = ast.parse(src)
    ns = {"re": re}
    wanted = {"_CUSTOM_EMOJI_LITERAL_RE", "_CODE_SPAN_RE"}
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id in wanted for t in node.targets
        ):
            exec(compile(ast.Module([node], []), "main.py", "exec"), ns)
        if isinstance(node, ast.FunctionDef) and node.name == "render_custom_emojis":
            exec(compile(ast.Module([node], []), "main.py", "exec"), ns)
    return src, ns["render_custom_emojis"]


class TestRenderCustomEmojis(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.src, _render = _load()
        cls.render = staticmethod(_render)
        cls.map = {
            "cat_stupid": "<:cat_stupid:123456789012345678>",
            "wave": "<a:wave:987654321098765432>",
        }

    def test_literal_converted(self):
        self.assertEqual(
            self.render("hi :cat_stupid: !", emoji_map=self.map),
            "hi <:cat_stupid:123456789012345678> !")

    def test_case_insensitive_and_animated(self):
        self.assertEqual(
            self.render(":CAT_STUPID: :Wave:", emoji_map=self.map),
            "<:cat_stupid:123456789012345678> <a:wave:987654321098765432>")

    def test_unknown_and_time_kept(self):
        self.assertEqual(
            self.render(":nope: at 12:30:45", emoji_map=self.map),
            ":nope: at 12:30:45")

    def test_code_spans_kept(self):
        self.assertEqual(
            self.render("`:cat_stupid:`\n```\n:cat_stupid:\n```\n:cat_stupid:",
                        emoji_map=self.map),
            "`:cat_stupid:`\n```\n:cat_stupid:\n```\n"
            "<:cat_stupid:123456789012345678>")

    def test_already_rendered_untouched(self):
        s = "<:cat_stupid:123456789012345678>"
        self.assertEqual(self.render(s, emoji_map=self.map), s)

    def test_delivery_paths_wired(self):
        self.assertIn("render_custom_emojis(\n                    _display_reply",
                      self.src)
        self.assertIn("render_custom_emojis(_display, guild)", self.src)
        self.assertIn("never write a bare :name:", self.src)


if __name__ == "__main__":
    unittest.main()
