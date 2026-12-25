import ast, pathlib, re, unittest

SRC = pathlib.Path(__file__).resolve().parents[1] / "main.py"


def _load():
    src = SRC.read_text(encoding="utf-8")
    tree = ast.parse(src)
    ns = {"re": re}
    wanted = {"_THOUGHT_LINE_RE", "_AI_STEP_LINE_RE",
              "_SEARCH_FAILED_LINE_RE", "AI_SEARCH_FAILED_LINE"}
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id in wanted for t in node.targets
        ):
            exec(compile(ast.Module([node], []), "main.py", "exec"), ns)
        if isinstance(node, ast.FunctionDef) and \
                node.name == "_strip_leading_thought_lines":
            exec(compile(ast.Module([node], []), "main.py", "exec"), ns)
    return src, ns["_strip_leading_thought_lines"]


class TestStripLeadingStepLines(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.src, _strip = _load()
        cls.strip = staticmethod(_strip)

    def test_screenshot_literal_successful_list(self):
        # OSLF 2026-12-25：收合狀態下本文仍有一坨 :Successful: 清單
        text = (":Successful: Decision\n"
                ":Successful: Connected to Nemotron 3.5 Super VL\n"
                ":Successful: Thinking | 1s\n"
                ":Successful: Generating | 1s\n"
                "Right, my bad — home-team mascot.")
        self.assertEqual(self.strip(text),
                         "Right, my bad — home-team mascot.")

    def test_small_text_rendered_form(self):
        text = ("-# <:Successful:1583667738428051608> Decision\n"
                "-# <:Successful:1583667738428051608> Thinking｜2s\n"
                "answer")
        self.assertEqual(self.strip(text), "answer")

    def test_worked_line_then_steps(self):
        text = ("-# **Worked for 3s**\n"
                ":Fail: Connecting to model\n"
                ":Successful: Search `query`\n"
                "answer")
        self.assertEqual(self.strip(text), "answer")

    def test_body_mentions_kept(self):
        text = "hello\n:Successful: Decision\nworld"
        self.assertEqual(self.strip(text), text)
        self.assertEqual(self.strip(":cat_stupid: hi"), ":cat_stupid: hi")

    def test_delivery_paths_wired(self):
        self.assertIn("_display_reply = _strip_leading_thought_lines(",
                      self.src)
        self.assertIn("_display = _strip_leading_thought_lines(_display)",
                      self.src)
        self.assertIn("ai_reply = _strip_leading_thought_lines(ai_reply)",
                      self.src)


if __name__ == "__main__":
    unittest.main()
