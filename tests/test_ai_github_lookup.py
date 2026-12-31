"""67+AI github_lookup 官方 API 連接器離線測試。

貼連結/搜尋直接打 api.github.com，不走快照：URL 解析、
repo/README、檔案行號、issue、搜尋格式、fetch_webpage
GitHub 連結攔截。網路全 stub（_github_api_get 替換）。
"""
import ast
import asyncio
import base64
import json
import logging
import os
import pathlib
import re
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT_ASSIGN = {
    "AI_READ_RESULT_MAX_CHARS", "AI_FETCH_MAX_LINKS",
    "AI_GITHUB_TOOL_NAME", "AI_GITHUB_MAX_PER_TURN",
    "AI_GITHUB_TIMEOUT_SEC", "AI_GITHUB_CONTENT_MAX_CHARS",
    "AI_GITHUB_API_BASE", "AI_GITHUB_SEARCH_TYPES",
    "AI_GITHUB_PROMPT", "GITHUB_LOOKUP_TOOL", "AI_SITE_TOOL_NAMES", "AI_SITE_MAX_PER_TURN", "AI_SITE_TIMEOUT_SEC", "AI_SITE_CONTENT_MAX_CHARS", "AI_SITE_UA", "AI_SITE_CONNECTORS_PROMPT", "AI_SITE_CONNECTOR_TOOLS", "AI_SITE_TOOL_NAMES", "AI_SITE_MAX_PER_TURN", "AI_SITE_TIMEOUT_SEC", "AI_SITE_CONTENT_MAX_CHARS", "AI_SITE_UA", "AI_SITE_CONNECTORS_PROMPT", "AI_SITE_CONNECTOR_TOOLS", 
}
WANT_FUNC = {
    "_lookup_tool_schema",
    "_github_parse_target", "_github_api_get", "_github_clean",
    "_github_decode_content", "_github_contents",
    "_github_format_search", "_github_lookup_data",
    "_ai_github_result", "execute_github_lookup_tool",
}
WANT_CLASS = {"PromptGuard"}


def build_ns(api_stub):
    import aiohttp
    ns = {"re": re, "json": json, "asyncio": asyncio, "os": os,
          "aiohttp": aiohttp,
          "logger": logging.getLogger("test")}
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name) \
                and node.targets[0].id in WANT_ASSIGN:
            nodes.append(node)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) \
                and node.name in WANT_FUNC:
            nodes.append(node)
        elif isinstance(node, ast.ClassDef) and node.name in WANT_CLASS:
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]),
                 "<extract>", "exec"), ns)
    ns["_github_api_get"] = api_stub
    return ns


class GithubLookupTest(unittest.IsolatedAsyncioTestCase):
    def make_ns(self, routes):
        calls = []

        async def stub(path, params=None):
            calls.append((path, params or {}))
            for prefix, value in routes:
                if path.startswith(prefix):
                    if isinstance(value, Exception):
                        raise value
                    return value
            raise RuntimeError("GitHub API 404: not found")

        return build_ns(stub), calls

    def test_parse_targets(self):
        ns, _ = self.make_ns([])
        parse = ns["_github_parse_target"]
        self.assertEqual(parse("owner/repo")["kind"], "repo")
        t = parse("https://github.com/o/r/blob/main/src/a.py#L3-L5")
        self.assertEqual((t["kind"], t["ref"], t["path"],
                          t["line_start"], t["line_end"]),
                         ("file", "main", "src/a.py", 3, 5))
        self.assertEqual(
            parse("https://github.com/o/r/pull/7")["kind"], "pull")
        self.assertEqual(
            parse("https://github.com/o/r/issues/2")["kind"], "issue")
        self.assertEqual(
            parse("https://github.com/search?q=x&type=code")
            ["search_type"], "code")
        self.assertIsNone(parse("https://example.com/o/r"))
        self.assertIn("github_lookup", ns["AI_GITHUB_PROMPT"])
        self.assertEqual(
            ns["GITHUB_LOOKUP_TOOL"]["function"]["name"],
            "github_lookup")

    async def test_repo_with_readme(self):
        readme = base64.b64encode("# Hello\nworld".encode()).decode()
        ns, calls = self.make_ns([
            ("/repos/o/r/readme",
             {"content": readme, "encoding": "base64"}),
            ("/repos/o/r",
             {"full_name": "o/r", "stargazers_count": 42,
              "forks_count": 1, "open_issues_count": 2,
              "language": "Python", "default_branch": "main",
              "license": {"spdx_id": "MIT"},
              "pushed_at": "2026-12-31T00:00:00Z",
              "description": "demo",
              "html_url": "https://github.com/o/r"}),
        ])
        text, ok = await ns["execute_github_lookup_tool"](
            {"url": "https://github.com/o/r"})
        self.assertTrue(ok)
        data = json.loads(text)["data"]
        self.assertEqual(data["source"], "github_api")
        self.assertIn("★42", data["content"])
        self.assertIn("# Hello", data["content"])

    async def test_file_line_range_and_branch_slash(self):
        body = base64.b64encode(
            "l1\nl2\nl3\nl4".encode()).decode()

        async def stub(path, params=None):
            # ref=feature 先 404，feature/x 才成功
            if (params or {}).get("ref") != "feature/x":
                raise RuntimeError("GitHub API 404: not found")
            return {"content": body, "encoding": "base64",
                    "size": 11,
                    "html_url": "https://github.com/o/r/blob/x/a.py"}

        ns = build_ns(stub)
        text, ok = await ns["execute_github_lookup_tool"](
            {"url": "https://github.com/o/r/blob/feature/x/a.py#L2-L3"})
        self.assertTrue(ok)
        content = json.loads(text)["data"]["content"]
        self.assertIn("2: l2", content)
        self.assertIn("3: l3", content)
        self.assertNotIn("l4", content)

    async def test_search_and_issue(self):
        ns, calls = self.make_ns([
            ("/search/repositories",
             {"total_count": 1, "items": [
                 {"full_name": "o/r", "stargazers_count": 9,
                  "language": "Python",
                  "pushed_at": "2026-12-30T00:00:00Z",
                  "description": "demo",
                  "html_url": "https://github.com/o/r"}]}),
            ("/repos/o/r/issues/2",
             {"state": "open", "title": "Bug", "labels": [],
              "user": {"login": "alice"},
              "created_at": "2026-12-01T00:00:00Z",
              "html_url": "https://github.com/o/r/issues/2",
              "body": "it breaks"}),
        ])
        text, ok = await ns["execute_github_lookup_tool"](
            {"query": "demo bot", "search_type": "repositories"})
        self.assertTrue(ok)
        self.assertIn("o/r ★9", json.loads(text)["data"]["content"])
        text, ok = await ns["execute_github_lookup_tool"](
            {"url": "https://github.com/o/r/issues/2"})
        self.assertTrue(ok)
        self.assertIn("it breaks", json.loads(text)["data"]["content"])

    async def test_failure_clean(self):
        ns, _ = self.make_ns([])
        text, ok = await ns["execute_github_lookup_tool"](
            {"url": "https://github.com/o/nope"})
        self.assertFalse(ok)
        self.assertIn("404", json.loads(text)["error"])

    def test_fetch_intercept_wired(self):
        # fetch_webpage 對 GitHub 連結改走官方 API、不截圖
        self.assertIn('source=github_api', SRC)
        self.assertIn('"_github_lookup_data"', SRC)
        self.assertIn('"github_lookup": "Checking GitHub"', SRC)


if __name__ == "__main__":
    unittest.main()
