"""Gemini 段改版（OSLF 2026-12-19）測試。

預設路徑照智力 Helium 55 → Hydrogen 50 → 3.8 → 3.6 → 2.5 → 3.5FL → 3.1FL
（靜態順序、無動態分流）；Hydrogen/Helium 思考調回模型預設
（不送 reasoning_effort/thinkingConfig），其他 Gemini 維持 high；
Helium 官方 id gemini-helium，m.gemini-4-helium alias 可打。
"""
import ast
import os
import pathlib
import re
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

GEMINI_PATH = [
    "gemini-helium",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.6-flash",
    "gemini-2.5-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
]


def _extract(names):
    nodes = []
    for node in TREE.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name in names:
            nodes.append(node)
        elif isinstance(node, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id in names for t in node.targets
        ):
            nodes.append(node)
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.target.id in names:
            nodes.append(node)
    g = {"re": re, "os": os}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(MAIN), "exec"), g)
    return g


class GeminiPathTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.environ.pop("NVIDIA_MODEL", None)
        g = _extract({"AI_MODEL_ROSTER", "AI_OVERRIDE_ONLY_MODELS",
                      "AI_GEMINI_DEFAULT_THINKING_MODELS", "AI_MODEL_ALIASES",
                      "ai_gemini_reasoning_effort", "AI_MODEL_DISPLAY_NAMES",
                      "ai_model_display_name",
                      "_ai_model_roster", "_AI_MODEL_TOKEN_RE",
                      "parse_ai_model_override"})
        cls.g = g
        cls.parse = staticmethod(g["parse_ai_model_override"])
        cls.roster = g["AI_MODEL_ROSTER"]
        cls.override_only = g["AI_OVERRIDE_ONLY_MODELS"]
        cls.full_roster = g["_ai_model_roster"]()

    def test_hydrogen_and_helium_resolve_via_override(self):
        self.assertEqual(self.parse("給我一首詩\nm.gemini-4-hydrogen")[2],
                         ("gemini", "gemini-4-hydrogen"))
        self.assertEqual(self.parse("hi\nm.gemini-helium")[2],
                         ("gemini", "gemini-helium"))
        self.assertEqual(self.parse("hi\nm.gemini-4-helium")[2],
                         ("gemini", "gemini-helium"))
        self.assertEqual(self.parse("hi\nM.Gemini-4-Helium")[2],
                         ("gemini", "gemini-helium"))

    def test_gemini_default_path_order_in_roster(self):
        gemini = [m for p, m in self.roster if p == "gemini"]
        self.assertEqual(gemini, GEMINI_PATH)
        self.assertEqual(self.override_only, ())
        self.assertIn(("gemini", "gemini-4-hydrogen"), self.full_roster)
        self.assertIn(("gemini", "gemini-helium"), self.full_roster)

    def test_cascade_list_matches_default_path(self):
        # Gemini 前段（Helium/Hydrogen）在 NIM 之前、其餘在 NIM 之後
        front = re.search(
            r"Gemini 前段.*?_run_gemini_segment\(\[(.*?)\]\)",
            SRC, re.S)
        back = re.search(
            r"Gemini 後段.*?_run_gemini_segment\(\[(.*?)\]\)",
            SRC, re.S)
        self.assertIsNotNone(front)
        self.assertIsNotNone(back)
        cascade = (re.findall(r'"([^"]+)"', front.group(1))
                   + re.findall(r'"([^"]+)"', back.group(1)))
        self.assertEqual(cascade, GEMINI_PATH)
        nim_at = SRC.index("nvidia_models.extend(")
        self.assertLess(front.start(), nim_at)
        self.assertLess(nim_at, back.start())
        self.assertIn('(gemini_client, "gemini-helium")', SRC)

    def test_hydrogen_helium_thinking_default_others_high(self):
        f = self.g["ai_gemini_reasoning_effort"]
        self.assertIsNone(f("gemini-4-hydrogen"))
        self.assertIsNone(f("gemini-helium"))
        self.assertIsNone(f("gemini-4-helium"))
        for model in GEMINI_PATH[2:]:
            self.assertEqual(f(model), "high", model)
        self.assertIsNone(f("stepfun-ai/step-5-preview"))
        self.assertEqual(SRC.count("ai_gemini_reasoning_effort("), 4)
        self.assertNotIn('reasoning_effort="high",', SRC)
        self.assertIn('{"thinkingLevel": "high", "includeThoughts": True}', SRC)

    def test_display_names(self):
        # 顯示名無代數（OSLF 2026-12-21）；m. 別名 token 保留相容
        self.assertEqual(self.g["ai_model_display_name"]("gemini-4-hydrogen"),
                         "Gemini Hydrogen")
        self.assertEqual(self.g["ai_model_display_name"]("gemini-helium"),
                         "Gemini Helium")

    def test_non_gemini_reasoning_unchanged(self):
        self.assertIn('{"reasoning_effort": "low"}', SRC)
        self.assertIn('{"chat_template_kwargs": ctk, "reasoning_effort": "none"}', SRC)


if __name__ == "__main__":
    unittest.main()
