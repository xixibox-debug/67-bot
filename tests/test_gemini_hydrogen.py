"""Gemini 4 Hydrogen（override-only, High）+ 其他 Gemini 思考開最高 測試。"""
import ast
import os
import pathlib
import re
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)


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


class HydrogenTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.environ.pop("NVIDIA_MODEL", None)
        g = _extract({"AI_MODEL_ROSTER", "AI_OVERRIDE_ONLY_MODELS", "_ai_model_roster",
                      "_AI_MODEL_TOKEN_RE", "parse_ai_model_override"})
        cls.parse = staticmethod(g["parse_ai_model_override"])
        cls.roster = g["AI_MODEL_ROSTER"]
        cls.override_only = g["AI_OVERRIDE_ONLY_MODELS"]
        cls.full_roster = g["_ai_model_roster"]()

    def test_hydrogen_resolves_via_override(self):
        cleaned, typed, hit = self.parse("給我一首詩\nm.gemini-4-hydrogen")
        self.assertEqual(cleaned, "給我一首詩")
        self.assertEqual(hit, ("gemini", "gemini-4-hydrogen"))
        # 大小寫不拘
        self.assertEqual(self.parse("hi\nM.Gemini-4-Hydrogen")[2],
                         ("gemini", "gemini-4-hydrogen"))

    def test_hydrogen_override_only_not_in_default_roster(self):
        self.assertIn(("gemini", "gemini-4-hydrogen"), self.override_only)
        self.assertNotIn(("gemini", "gemini-4-hydrogen"), self.roster)
        # m. 對照清單（含 override-only）認得它
        self.assertIn(("gemini", "gemini-4-hydrogen"), self.full_roster)

    def test_default_cascade_has_no_hydrogen(self):
        # 預設輪巡的寫死清單：NVIDIA / Gemini / agent fallback / Groq / follow-up
        self.assertEqual(SRC.count("gemini-4-hydrogen"), 1)  # 只在 override-only 定義出現一次
        for marker in (
            '"stepfun-ai/step-5-preview"',
            '"minimaxai/minimax-m3.1-flash"',
            '"nvidia/nemotron-3.5-super-vl-120b-a12b"',
            '"llama-3.3-70b-versatile"',
        ):
            self.assertIn(marker, SRC)
        # Gemini cascade 清單原樣、順序不變，且不含 hydrogen
        m = re.search(r"gemini_models = \[(.*?)\]", SRC, re.S)
        self.assertIsNotNone(m)
        cascade = re.findall(r'"([^"]+)"', m.group(1))
        self.assertEqual(cascade, [
            "gemini-2.5-flash",
            "gemini-3.8-flash",
            "gemini-3.6-flash",
            "gemini-3.5-flash-lite",
            "gemini-3.1-flash-lite",
        ])

    def test_all_gemini_thinking_max(self):
        # override 呼叫點：所有 Gemini（含 Hydrogen）high，非 Gemini 維持 None
        self.assertIn(
            'reasoning_effort="high" if _ov_provider == "gemini" else None', SRC)
        # cascade Gemini 呼叫點：無條件 high
        self.assertIn('reasoning_effort="high",', SRC)
        # follow-up 落在 Gemini 時 high
        self.assertIn(
            'reasoning_effort="high" if (model or "").lower().startswith("gemini") else None',
            SRC)
        # native search：thinkingLevel high（被拒自動退回重試）
        self.assertIn('"thinkingConfig": {"thinkingLevel": "high"}', SRC)
        # 舊的「只有 -lite 開 high」條件已不存在
        self.assertNotIn('"-lite" in _ov_model.lower()', SRC)
        self.assertNotIn('"-lite" in model_name.lower()', SRC)

    def test_non_gemini_reasoning_unchanged(self):
        # Step 5（stepfun）思考自動不送 reasoning_effort；MiniMax 維持 low；其他 NV 系關 thinking
        self.assertIn('{"reasoning_effort": "low"}', SRC)
        self.assertIn('{"chat_template_kwargs": ctk, "reasoning_effort": "none"}', SRC)


if __name__ == "__main__":
    unittest.main()
