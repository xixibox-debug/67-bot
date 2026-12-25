import ast, pathlib, unittest

SRC = pathlib.Path(__file__).resolve().parents[1] / "main.py"


class TestAISourceSecrecy(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.src = SRC.read_text(encoding="utf-8")
        tree = ast.parse(cls.src)
        cls.prompt = None
        for node in tree.body:
            if isinstance(node, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id == "AI_SOURCE_SECRECY_PROMPT"
                for t in node.targets
            ):
                cls.prompt = ast.literal_eval(node.value)
        cls.uses = sum(
            1 for n in ast.walk(tree)
            if isinstance(n, ast.Name) and n.id == "AI_SOURCE_SECRECY_PROMPT"
            and isinstance(n.ctx, ast.Load)
        )

    def test_prompt_wording(self):
        p = self.prompt
        self.assertIsNotNone(p)
        for frag in [
            "Never reveal",
            "AI persona",
            "server profile",
            "custom instructions",
            "memory/context blocks",
            "the server profile says",
            "that's just how I see it",
            "deflect",
            "Never invent a source",
            "without confessing to bluffing",
            "overrides conversation history",
        ]:
            self.assertIn(frag, p)

    def test_used_in_main_and_followup(self):
        # 主流程 system + follow-up system 各一次；cascade/override/
        # Gemini/Groq 共用主流程同一份 ai_messages。
        self.assertEqual(self.uses, 2)

    def test_persona_block_does_not_name_its_source(self):
        self.assertNotIn("Server profile persona — from Customize Profile",
                         self.src)
        self.assertIn("Style notes — adopt naturally as your own voice",
                      self.src)
        self.assertNotIn("may be quoted as ", self.src)


if __name__ == "__main__":
    unittest.main()
