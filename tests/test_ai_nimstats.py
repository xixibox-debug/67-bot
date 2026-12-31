"""67+AI nimstats 動態呼叫調節＋Qwen 4 35B（OSLF 2026-12-19）測試。

不用太保守：Jammed 跳過、Busy 降序、Healthy 微調（靜態第一台
Healthy 仍優先）；自動 cascade 至少兩台 NIM，Jammed 補回湊滿。
以 AST 抽取 main.py 節點執行，不 import 整支 bot。
"""
import ast
import datetime
import pathlib
import re
import time
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT_ASSIGN = {
    "AI_MODEL_ROSTER", "AI_OVERRIDE_ONLY_MODELS", "AI_MODEL_ALIASES", "AI_MODEL_DISPLAY_NAMES",
    "NIMSTATS_URL", "NIMSTATS_STALE_SEC", "_NIMSTATS_CACHE",
    "_NIMSTATS_STATUS_ALIAS", "_NV_FAMILY_KEYS", "_AI_MODEL_TOKEN_RE",
}
WANT_FUNC = {
    "parse_nimstats_status_md", "_nimstats_fresh",
    "ai_nim_ordered_models", "ai_model_display_name",
    "parse_ai_model_override", "_ai_model_roster",
    "ai_max_tokens_for_model",
}

MODELS = [
    "stepfun-ai/step-5-preview",
    "minimaxai/minimax-m3.1-flash",
    "nvidia/nemotron-3.5-super-vl-120b-a12b",
    "qwen/qwen4-35b-a3b",
]
NOW = 1_800_000_000.0

SAMPLE_MD = """# NIM Stats — Public Status

- **Last probe:** 2026-12-19T07:02:50.695Z

| Model | Provider | Status | Uptime | TTFT (ms) | Throughput (tok/s) | Congestion |
| --- | --- | --- | --- | --- | --- | --- |
| nemotron-3.5-super-vl-120b-a12b | NVIDIA | Healthy | 86.67% | 281 | 103.0 | 3% |
| qwen4-35b-a3b | Alibaba | Healthy | 86.67% | 429 | 59.0 | 5% |
| minimax-m3.1-flash | Other | Jammed | 0.00% | 0 | 0.0 | 100% |
| step-5-preview | Other | Jammed | 0.00% | 0 | 0.0 | 100% |
"""


def build_ns():
    ns = {"re": re, "time": time, "datetime": datetime,
          "os": __import__("os")}
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name) \
                and node.targets[0].id in WANT_ASSIGN:
            nodes.append(node)
        elif isinstance(node, ast.FunctionDef) and node.name in WANT_FUNC:
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), ns)
    return ns


def cache(ns, spec, age=60):
    """spec: {短名: (status, congestion, uptime, ttft)}"""
    return {
        "models": {
            k: {"status": v[0], "congestion": v[1],
                "uptime": v[2], "ttft": v[3]}
            for k, v in spec.items()
        },
        "last_probe": NOW - age,
        "fetched_at": 0.0,
    }


class NimstatsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ns = build_ns()
        cls.order = staticmethod(cls.ns["ai_nim_ordered_models"])

    def test_parse_status_md(self):
        models, last = self.ns["parse_nimstats_status_md"](SAMPLE_MD)
        self.assertEqual(models["step-5-preview"]["status"], "Jammed")
        self.assertEqual(models["qwen4-35b-a3b"]["status"], "Healthy")
        self.assertEqual(models["qwen4-35b-a3b"]["ttft"], 429.0)
        self.assertEqual(models["nemotron-3.5-super-vl-120b-a12b"]
                         ["congestion"], 3.0)
        self.assertIsNotNone(last)
        empty, _ = self.ns["parse_nimstats_status_md"]("garbage")
        self.assertEqual(empty, {})

    def test_qwen_in_roster_after_nemotron(self):
        roster = [m for _, m in self.ns["AI_MODEL_ROSTER"]]
        # 2026-12-23 照智力排：Qwen 23.9 在 Nemotron VL 13 之前
        self.assertLess(
            roster.index("qwen/qwen4-35b-a3b"),
            roster.index("nvidia/nemotron-3.5-super-vl-120b-a12b"))
        self.assertLess(roster.index("qwen/qwen4-35b-a3b"),
                        roster.index("gemini-2.5-flash"))
        self.assertEqual(
            self.ns["ai_model_display_name"]("qwen/qwen4-35b-a3b"),
            "Qwen 4 35B")
        _, typed, hit = self.ns["parse_ai_model_override"](
            "hi\nm.qwen4-35b-a3b")
        self.assertEqual(hit, ("nvidia", "qwen/qwen4-35b-a3b"))
        self.assertIn("qwen", self.ns["_NV_FAMILY_KEYS"])
        self.assertEqual(
            self.ns["ai_max_tokens_for_model"]("qwen/qwen4-35b-a3b"), 8000)

    def test_cascade_tail_gpt_oss_then_lightning(self):
        # 尾段：Groq Llama → GPT-OSS → dl.new DeepSeek
        # （OSLF 2026-12-31）→ NIM Lightning 最後手段
        roster = self.ns["AI_MODEL_ROSTER"]
        models = [m for _, m in roster]
        self.assertEqual(
            models[-4:],
            ["llama-3.3-70b-versatile", "openai/gpt-oss-120b",
             "deepseek/deepseek-v4.1-flash-1214",
             "nvidia/nemotron-3.5-lightning-30b-a3b"])
        self.assertEqual(dict((m, p) for p, m in roster)
                         ["openai/gpt-oss-120b"], "groq")
        self.assertEqual(dict((m, p) for p, m in roster)
                         ["nvidia/nemotron-3.5-lightning-30b-a3b"],
                         "nvidia")
        self.assertEqual(
            self.ns["ai_model_display_name"]("openai/gpt-oss-120b"),
            "GPT-OSS 120B")
        self.assertEqual(
            self.ns["ai_model_display_name"](
                "nvidia/nemotron-3.5-lightning-30b-a3b"),
            "Nemotron 3.5 Lightning")
        _, _, hit = self.ns["parse_ai_model_override"](
            "hi\nm.gpt-oss-120b")
        self.assertEqual(hit, ("groq", "openai/gpt-oss-120b"))
        _, _, hit = self.ns["parse_ai_model_override"](
            "hi\nm.nemotron-3.5-lightning-30b-a3b")
        self.assertEqual(
            hit, ("nvidia", "nvidia/nemotron-3.5-lightning-30b-a3b"))
        # GPT-OSS reasoning token 計入 max_tokens，比照 thinking 模型
        self.assertEqual(
            self.ns["ai_max_tokens_for_model"]("openai/gpt-oss-120b"),
            8000)
        # Lightning 是尾段最後手段：不進前段 NIM 調節清單
        # （主 cascade／follow-up／agent fallback 的硬編清單都沒有它），
        # Jammed 跳過不適用，也不算至少兩台 NIM 的湊數
        front = SRC.split("【尾段最後手段")[0]
        self.assertEqual(
            front.count("nemotron-3.5-lightning"), 2)  # roster＋display
        # cascade 呼叫順序：llama → gpt-oss → lightning
        tail = SRC.split("【Groq：Llama → GPT-OSS】")[1]
        self.assertLess(tail.index("llama-3.3-70b-versatile"),
                        tail.index("openai/gpt-oss-120b"))
        self.assertLess(tail.index("openai/gpt-oss-120b"),
                        tail.index("DL_MODEL_ID"))
        self.assertLess(tail.index("DL_MODEL_ID"),
                        tail.index("nemotron-3.5-lightning-30b-a3b"))

    def test_jammed_skipped_healthy_first(self):
        c = cache(self.ns, {
            "step-5-preview": ("Jammed", 100, 0, 0),
            "minimax-m3.1-flash": ("Jammed", 100, 0, 0),
            "nemotron-3.5-super-vl-120b-a12b": ("Healthy", 3, 86, 281),
            "qwen4-35b-a3b": ("Healthy", 5, 86, 429),
        })
        ordered, skipped = self.order(MODELS, cache=c, now_epoch=NOW)
        self.assertEqual(ordered, [MODELS[2], MODELS[3]])
        self.assertEqual(sorted(skipped), sorted([MODELS[0], MODELS[1]]))

    def test_at_least_two_nim_jammed_restored(self):
        # 只剩一台 Healthy：補回 Jammed 中相對最好的湊滿兩台
        c = cache(self.ns, {
            "step-5-preview": ("Jammed", 100, 0, 0),
            "minimax-m3.1-flash": ("Jammed", 80, 10, 0),
            "nemotron-3.5-super-vl-120b-a12b": ("Jammed", 60, 20, 0),
            "qwen4-35b-a3b": ("Healthy", 5, 86, 429),
        })
        ordered, skipped = self.order(MODELS, cache=c, now_epoch=NOW)
        self.assertEqual(ordered, [MODELS[3], MODELS[2]])
        self.assertEqual(sorted(skipped), sorted([MODELS[0], MODELS[1]]))

    def test_all_jammed_tries_best_two(self):
        c = cache(self.ns, {
            "step-5-preview": ("Jammed", 100, 0, 0),
            "minimax-m3.1-flash": ("Jammed", 90, 5, 0),
            "nemotron-3.5-super-vl-120b-a12b": ("Jammed", 70, 30, 0),
            "qwen4-35b-a3b": ("Jammed", 70, 40, 0),
        })
        ordered, skipped = self.order(MODELS, cache=c, now_epoch=NOW)
        # congestion 相同比 uptime：Qwen(40) 在 Nemotron(30) 前
        self.assertEqual(ordered, [MODELS[3], MODELS[2]])
        self.assertEqual(len(skipped), 2)

    def test_busy_after_healthy_step5_healthy_stays_first(self):
        c = cache(self.ns, {
            "step-5-preview": ("Healthy", 90, 80, 2500),
            "minimax-m3.1-flash": ("Busy", 10, 80, 200),
            "nemotron-3.5-super-vl-120b-a12b": ("Healthy", 3, 86, 281),
            "qwen4-35b-a3b": ("Healthy", 5, 86, 429),
        })
        ordered, skipped = self.order(MODELS, cache=c, now_epoch=NOW)
        self.assertEqual(ordered[0], MODELS[0])   # Step 5 Healthy 仍優先
        self.assertEqual(ordered[-1], MODELS[1])  # Busy 最後
        self.assertEqual(skipped, [])

    def test_stale_or_missing_cache_static(self):
        c = cache(self.ns, {
            "step-5-preview": ("Jammed", 100, 0, 0),
        }, age=41 * 60)
        ordered, skipped = self.order(MODELS, cache=c, now_epoch=NOW)
        self.assertEqual(ordered, MODELS)
        self.assertEqual(skipped, [])
        ordered, skipped = self.order(
            MODELS, cache={"models": {}, "last_probe": None},
            now_epoch=NOW)
        self.assertEqual(ordered, MODELS)

    def test_probe_age_30min_still_fresh(self):
        # 間歇失效修：漏一輪 probe（age 30 分）仍分流，不回靜態
        c = cache(self.ns, {
            "step-5-preview": ("Jammed", 100, 0, 0),
            "minimax-m3.1-flash": ("Jammed", 100, 0, 0),
            "nemotron-3.5-super-vl-120b-a12b": ("Healthy", 3, 86, 281),
            "qwen4-35b-a3b": ("Busy", 21, 93, 2623),
        }, age=30 * 60)
        ordered, skipped = self.order(MODELS, cache=c, now_epoch=NOW)
        self.assertEqual(ordered, [MODELS[2], MODELS[3]])
        self.assertEqual(sorted(skipped), sorted([MODELS[0], MODELS[1]]))
        self.assertEqual(self.ns["NIMSTATS_STALE_SEC"], 40 * 60)
        self.assertIn("@tasks.loop(minutes=5)", SRC)


if __name__ == "__main__":
    unittest.main()
