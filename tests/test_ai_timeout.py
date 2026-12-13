"""67+AI 逾時政策測試：override Gemini/Hydrogen 長思考不被 40s 開流上限砍掉。"""
import ast
import pathlib
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)


def _extract(names):
    nodes = []
    for node in TREE.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names:
            nodes.append(node)
    g = {}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(MAIN), "exec"), g)
    return g


class TimeoutPolicyTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        g = _extract({"ai_first_token_timeout", "ai_total_timeout"})
        cls.first = staticmethod(g["ai_first_token_timeout"])
        cls.total = staticmethod(g["ai_total_timeout"])

    def test_override_gemini_gets_120(self):
        # m.gemini-4-hydrogen 等 override Gemini：思考 high，給 120s
        self.assertEqual(self.first("gemini", override=True), 120.0)
        self.assertEqual(self.total("gemini", override=True), 300.0)

    def test_cascade_gemini_stays_60(self):
        # cascade 五台輪巡不跟著拉長，避免整條防線拖太久
        self.assertEqual(self.first("gemini"), 60.0)
        self.assertEqual(self.total("gemini"), 240.0)

    def test_followup_gemini_90(self):
        self.assertEqual(self.first("gemini", followup=True), 90.0)

    def test_nvidia_and_groq_unchanged(self):
        self.assertEqual(self.first("nvidia", override=True), 90.0)
        self.assertEqual(self.first("groq", override=True), 60.0)
        self.assertEqual(self.total("nvidia", override=True), 240.0)

    def test_no_40s_open_cap(self):
        # 根因：開流曾被 min(40, first_token_timeout) 砍在 40s
        self.assertNotIn("min(40.0, first_token_timeout)", SRC)
        self.assertIn("_open_timeout = first_token_timeout", SRC)

    def test_call_sites_use_policy(self):
        self.assertIn("ai_first_token_timeout(\n                            _ov_provider, override=True)", SRC)
        self.assertIn('ai_first_token_timeout("gemini")', SRC)
        self.assertIn("followup=True)", SRC)

    def test_total_cap_enforced(self):
        self.assertIn("串流總時長逾時", SRC)
        self.assertIn("total_timeout=total_timeout", SRC)

    def test_override_log_has_context(self):
        self.assertIn("first_token_timeout={_ov_first_timeout:.0f}s", SRC)
        self.assertIn("phase={ai_status.get('phase')}", SRC)


if __name__ == "__main__":
    unittest.main()
