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
            "Taiwan Mandarin as written in Taiwan (zh-TW)",
            "never Simplified Chinese",
            "never Cantonese or Hong Kong written",
            "唔係",
            "冇",
            "嘅",
            "喺",
            "咗",
            "Keep the whole answer in one language",
            "never switch language, dialect, or script midway",
            "silently convert any such wording to Taiwan Mandarin",
            "explicitly requests Cantonese",
            "overrides the language of any background context",
        ]:
            self.assertIn(frag, p)

    def test_both_assembly_points(self):
        # follow-up small prompt + main prompt (early + repeated at end)
        calls = self.src.count("ai_language_prompt(author.id)") + \
            self.src.count("ai_language_prompt(message.author.id)")
        self.assertGreaterEqual(calls, 3)
        # command hook records interface locale centrally
        self.assertIn("record_user_locale(interaction.user.id, interaction.locale)", self.src)

    def test_no_conflicting_old_instructions(self):
        self.assertNotIn("Default language: ENGLISH", self.src)
        self.assertNotIn("If the user writes Chinese, use Traditional Chinese only. ", self.src)
        self.assertNotIn("always reply in Chinese", self.src.lower())

if __name__ == "__main__":
    unittest.main()


import logging, os, sqlite3, tempfile, time

def _locale_ns(db_path):
    tree = ast.parse(SRC.read_text(encoding="utf-8"))
    want_assign = {"AI_LANGUAGE_PROMPT", "_AI_LOCALE_LANGUAGES"}
    want_func = {"_user_locale_conn", "record_user_locale",
                 "get_user_locale", "ai_language_prompt"}
    nodes = []
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id in want_assign
                for t in node.targets):
            nodes.append(node)
        elif isinstance(node, ast.FunctionDef) and node.name in want_func:
            nodes.append(node)
    ns = {"sqlite3": sqlite3, "time": time,
          "logger": logging.getLogger("test"), "DB_PATH": db_path,
          "_user_locale_cache": {}}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "<extract>", "exec"), ns)
    return ns

class TestUserLocale(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.db = os.path.join(self.tmp, "bot.db")
        self.ns = _locale_ns(self.db)

    def test_record_upsert_throttle(self):
        ns = self.ns
        self.assertTrue(ns["record_user_locale"](111, "en-US"))
        self.assertEqual(ns["get_user_locale"](111), "en-US")
        # same locale within a day: throttled, no rewrite
        self.assertFalse(ns["record_user_locale"](111, "en-US"))
        # changed locale: upserted
        self.assertTrue(ns["record_user_locale"](111, "zh-TW"))
        self.assertEqual(ns["get_user_locale"](111), "zh-TW")
        conn = sqlite3.connect(self.db)
        rows = conn.execute("SELECT user_id, locale FROM user_locales").fetchall()
        conn.close()
        self.assertEqual(rows, [("111", "zh-TW")])

    def test_record_failure_does_not_raise(self):
        ns = _locale_ns(os.path.join(self.tmp, "no-such-dir", "bot.db"))
        self.assertFalse(ns["record_user_locale"](111, "en-US"))
        self.assertIsNone(ns["get_user_locale"](111))

    def test_prompt_precedence_and_traditional(self):
        ns = self.ns
        # no record: exactly the base matching rule
        self.assertEqual(ns["ai_language_prompt"](999), ns["AI_LANGUAGE_PROMPT"])
        ns["record_user_locale"](111, "zh-CN")
        p = ns["ai_language_prompt"](111)
        self.assertIn("interface locale is zh-CN", p)
        self.assertIn("Taiwan Mandarin in Traditional Chinese (zh-TW", p)
        self.assertIn("never Cantonese", p)
        self.assertIn("explicitly requests", p)
        self.assertIn("language of the user's latest message", p)
        self.assertIn("tiebreaker", p)
        ns["record_user_locale"](222, "en-US")
        self.assertIn("(English)", ns["ai_language_prompt"](222))
