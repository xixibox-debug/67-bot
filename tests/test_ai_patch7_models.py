"""Patch 7 新模型（Inkling 2 Small / Laguna XS 2.1 / Inkling 2 Mini）測試。

OSLF 2026-12-23 整坨重排、nimstats 動態分流照舊。
"""
import ast
import os
import pathlib
import re
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

NEW = [
    "thinkingmachines/inkling-2-small",
    "poolside/laguna-xs-2.1",
    "thinkingmachines/inkling-2-mini",
]


def _extract(names):
    nodes = []
    for node in TREE.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) \
                and node.name in names:
            nodes.append(node)
        elif isinstance(node, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id in names
                for t in node.targets):
            nodes.append(node)
    g = {"re": re, "os": os}
    exec(compile(ast.Module(body=nodes, type_ignores=[]),
                 str(MAIN), "exec"), g)
    return g


class Patch7ModelsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.environ.pop("NVIDIA_MODEL", None)
        cls.g = _extract({
            "AI_MODEL_ROSTER", "AI_OVERRIDE_ONLY_MODELS",
            "AI_MODEL_ALIASES", "AI_MODEL_DISPLAY_NAMES",
            "AI_GEMINI_DEFAULT_THINKING_MODELS",
            "_ai_model_roster", "_AI_MODEL_TOKEN_RE",
            "parse_ai_model_override", "ai_model_display_name",
            "ai_watermark_version", "ai_max_tokens_for_model",
        })
        cls.ids = [m for _, m in cls.g["AI_MODEL_ROSTER"]]

    def test_intelligence_order(self):
        ids = self.ids
        # OSLF 2026-12-23：Gemini 提前整坨最前（Bot 專用 Key
        # 與 Kortix 分開、額度不互吃）
        # Gemini: Helium 55 → Hydrogen 50
        # NIM: M3.1 29.1 → Step5P 28.5 → InklingS 27.8 →
        # Qwen4 23.9 → InklingMini 19 → NemotronVL 13 → Laguna 無分
        # 2026-12-24 改回 NIM 先、Gemini 後
        order = [
            "minimaxai/minimax-m3.1-flash",
            "stepfun-ai/step-5-preview",
            "thinkingmachines/inkling-2-small",
            "qwen/qwen4-35b-a3b",
            "thinkingmachines/inkling-2-mini",
            "nvidia/nemotron-3.5-super-vl-120b-a12b",
            "poolside/laguna-xs-2.1",
            "gemini-helium",
            "gemini-4-hydrogen",
        ]
        idx = [ids.index(m) for m in order]
        self.assertEqual(idx, sorted(idx))

    def test_provider_nvidia_and_watermark(self):
        roster = dict((m, p) for p, m in self.g["AI_MODEL_ROSTER"])
        for m in NEW:
            self.assertEqual(roster[m], "nvidia")
            self.assertEqual(
                self.g["ai_watermark_version"]("nvidia", m),
                "3 PRVW Patch 7")

    def test_display_names(self):
        f = self.g["ai_model_display_name"]
        self.assertEqual(f(NEW[0]), "Inkling 2 Small")
        self.assertEqual(f(NEW[1]), "Laguna XS 2.1")
        self.assertEqual(f(NEW[2]), "Inkling 2 Mini")

    def test_override_aliases(self):
        parse = self.g["parse_ai_model_override"]
        self.assertEqual(parse("hi\nm.inkling-2-small")[2],
                         ("nvidia", NEW[0]))
        self.assertEqual(parse("hi\nm.laguna-xs-2.1")[2],
                         ("nvidia", NEW[1]))
        # OSLF 打法 Leguna 也認
        self.assertEqual(parse("hi\nm.leguna-xs-2.1")[2],
                         ("nvidia", NEW[1]))
        self.assertEqual(parse("hi\nm.inkling-2-mini")[2],
                         ("nvidia", NEW[2]))

    def test_thinking_max_tokens(self):
        for m in NEW:
            self.assertEqual(
                self.g["ai_max_tokens_for_model"](m), 8000)

    def test_cascade_lists_include_new(self):
        # 主回合 NIM 清單＋follow-up 清單各一份（roster 之外共 2 處）
        for m in NEW:
            self.assertGreaterEqual(SRC.count(f'"{m}"'), 3, m)


if __name__ == "__main__":
    unittest.main()
