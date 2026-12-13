import ast, pathlib, unittest
SRC = pathlib.Path(__file__).resolve().parents[1] / "main.py"

class TestAILanguagePrompt(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.src = SRC.read_text(encoding="utf-8")
        tree = ast.parse(cls.src)
        cls.prompt = None
        for node in tree.body:
            if isinstance(node, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id == "AI_LANGUAGE_PROMPT"
                for t in node.targets
            ):
                cls.prompt = ast.literal_eval(node.value)
        cls.uses = sum(
            1 for n in ast.walk(tree)
            if isinstance(n, ast.Name) and n.id == "AI_LANGUAGE_PROMPT"
            and isinstance(n.ctx, ast.Load)
        )

    def test_prompt_wording(self):
        p = self.prompt
        self.assertIsNotNone(p)
        for frag in [
            "same language as the user's latest message",
            "English question gets an English answer",
            "do not switch to Chinese",
            "Traditional Chinese only",
            "never Simplified Chinese",
            "explicitly requests another language",
            "overrides the language of the persona",
        ]:
            self.assertIn(frag, p)

    def test_both_assembly_points(self):
        # follow-up small prompt + main prompt (early + repeated at end)
        self.assertGreaterEqual(self.uses, 3)

    def test_no_conflicting_old_instructions(self):
        self.assertNotIn("Default language: ENGLISH", self.src)
        self.assertNotIn("If the user writes Chinese, use Traditional Chinese only. ", self.src)
        self.assertNotIn("always reply in Chinese", self.src.lower())

if __name__ == "__main__":
    unittest.main()
