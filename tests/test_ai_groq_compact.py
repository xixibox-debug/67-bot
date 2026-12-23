"""Groq 上下文壓縮（OSLF 2026-12-23，413 TPM 8000）。

實測 requested 11537（GPT-OSS max_tokens 8000＋input ~3500）。
三路徑共用 run_agent_completion：_request 出門前壓
input＋max_tokens ≤7800，413 再縮一級重試一次。
"""
import ast
import json
import pathlib
import re
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

NAMES = {
    "AI_GROQ_TPM_BUDGET", "AI_GROQ_MODEL_KEYS", "ai_is_groq_model",
    "ai_estimate_tokens_text", "_ai_msg_text", "_ai_normalize_msg",
    "ai_estimate_request_tokens", "_ai_truncate_middle",
    "_ai_shorten_tool_descriptions", "ai_groq_compact_kwargs",
}


class _Log:
    def info(self, *a, **k):
        pass

    def warning(self, *a, **k):
        pass


def _extract():
    nodes = []
    for node in TREE.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) \
                and node.name in NAMES:
            nodes.append(node)
        elif isinstance(node, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id in NAMES
                for t in node.targets):
            nodes.append(node)
    g = {"re": re, "json": json, "logger": _Log()}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(MAIN),
                 "exec"), g)
    return g


NS = _extract()
compact = NS["ai_groq_compact_kwargs"]
estimate = NS["ai_estimate_request_tokens"]


def _kw(model, messages, max_tokens=8000, tools=None):
    kw = {"model": model, "messages": messages,
          "max_tokens": max_tokens, "temperature": 0.6}
    if tools:
        kw["tools"] = tools
    return kw


class GroqCompactTest(unittest.TestCase):
    def test_only_groq_models(self):
        f = NS["ai_is_groq_model"]
        self.assertTrue(f("llama-3.3-70b-versatile"))
        self.assertTrue(f("openai/gpt-oss-120b"))
        self.assertFalse(f("gemini-4-hydrogen"))
        self.assertFalse(f("qwen/qwen4-35b-a3b"))

    def test_non_groq_untouched(self):
        kw = _kw("gemini-4-hydrogen",
                 [{"role": "user", "content": "x" * 50000}])
        self.assertIs(compact(kw), kw)

    def test_gpt_oss_output_capped_under_tpm(self):
        # 截圖情境：input ~3500 + max_tokens 8000 = 11537 → 413
        msgs = [{"role": "system", "content": "s" * 6000},
                {"role": "user", "content": "問" * 1500}]
        out = compact(_kw("openai/gpt-oss-120b", msgs))
        total = estimate(out["messages"]) + out["max_tokens"]
        self.assertLessEqual(total, 7800)
        self.assertLessEqual(out["max_tokens"], 2800)

    def test_long_history_dropped_oldest_first(self):
        msgs = [{"role": "system", "content": "sys"}]
        for i in range(60):
            msgs.append({"role": "user",
                         "content": f"old-{i} " + "話" * 400})
            msgs.append({"role": "assistant",
                         "content": f"ans-{i} " + "答" * 400})
        msgs.append({"role": "user", "content": "latest question"})
        out = compact(_kw("llama-3.3-70b-versatile", msgs,
                          max_tokens=2000))
        total = estimate(out["messages"]) + out["max_tokens"]
        self.assertLessEqual(total, 7800)
        self.assertEqual(out["messages"][-1]["content"],
                         "latest question")
        self.assertEqual(out["messages"][0]["role"], "system")
        self.assertIn("compressed", out["messages"][0]["content"])
        joined = " ".join(m.get("content") or ""
                          for m in out["messages"])
        self.assertNotIn("old-0 ", joined)
        self.assertIn("ans-59", joined)

    def test_tool_results_truncated_and_tools_shortened(self):
        tools = [{"type": "function", "function": {
            "name": "search_web", "description": "d" * 3000,
            "parameters": {"type": "object", "properties": {
                "query": {"type": "string",
                          "description": "q" * 2000}}}}}]
        msgs = [{"role": "system", "content": "sys"},
                {"role": "user", "content": "q"},
                {"role": "assistant", "content": None,
                 "tool_calls": [{"id": "1", "type": "function",
                                 "function": {"name": "search_web",
                                              "arguments": "{}"}}]},
                {"role": "tool", "tool_call_id": "1",
                 "content": "結" * 20000}]
        out = compact(_kw("openai/gpt-oss-120b", msgs, tools=tools))
        total = estimate(out["messages"], out["tools"]) \
            + out["max_tokens"]
        self.assertLessEqual(total, 7800)
        self.assertLess(
            len(out["tools"][0]["function"]["description"]), 3000)

    def test_shrink_second_level_smaller(self):
        msgs = [{"role": "system", "content": "s" * 8000},
                {"role": "user", "content": "問" * 3000}]
        out = compact(_kw("openai/gpt-oss-120b", msgs), shrink=0.55)
        total = estimate(out["messages"]) + out["max_tokens"]
        self.assertLessEqual(total, int(7800 * 0.55) + 700)

    def test_original_messages_not_mutated(self):
        msgs = [{"role": "system", "content": "sys"},
                {"role": "user", "content": "話" * 9000}]
        compact(_kw("llama-3.3-70b-versatile", msgs))
        self.assertEqual(len(msgs[1]["content"]), 9000)

    def test_request_wiring_413_retry(self):
        self.assertIn("kw = ai_groq_compact_kwargs(kw)", SRC)
        self.assertIn("status == 413 and ai_is_groq_model(model)",
                      SRC)
        self.assertIn("shrink=0.55", SRC)


if __name__ == "__main__":
    unittest.main()
