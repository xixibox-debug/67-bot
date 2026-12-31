"""67+AI YouTube/Reddit/Wikipedia/Steam 連接器離線測試。

貼連結/搜尋直接打官方/公開 API，不走快照：URL 解析、
oEmbed、Reddit post+留言、Wiki 條目/搜尋、Steam 遊戲/
搜尋、fetch_webpage 四站攔截接線。網路全 stub。
"""
import ast
import asyncio
import json
import logging
import pathlib
import re
import types
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT_ASSIGN = {
    "AI_READ_RESULT_MAX_CHARS", "AI_SITE_TOOL_NAMES",
    "AI_SITE_MAX_PER_TURN", "AI_SITE_TIMEOUT_SEC",
    "AI_SITE_CONTENT_MAX_CHARS", "AI_SITE_UA",
    "AI_SITE_CONNECTORS_PROMPT", "AI_SITE_CONNECTOR_TOOLS",
    "_REDDIT_TOKEN", "_SITE_LOOKUP_FUNCS",
}
WANT_FUNC = {
    "_lookup_tool_schema", "_site_clean",
    "_site_http_get_json", "_site_http_get_text",
    "_site_parse_url", "_youtube_parse_target", "_youtube_api",
    "_youtube_rss_entries", "_youtube_lookup_data",
    "_reddit_get", "_reddit_parse_target",
    "_reddit_post_lines", "_reddit_lookup_data",
    "_wikipedia_parse_target", "_wikipedia_lookup_data",
    "_steam_parse_target", "_steam_app_data",
    "_steam_lookup_data", "_site_connector_for_url",
    "_site_lookup_data", "_ai_site_result",
    "execute_site_lookup_tool",
}
WANT_CLASS = {"PromptGuard"}


def build_ns(routes, text_routes=None):
    import aiohttp
    calls = []

    async def stub_json(url, params=None, headers=None,
                        service="site"):
        calls.append((url, params or {}))
        for prefix, value in routes:
            if url.startswith(prefix):
                if isinstance(value, Exception):
                    raise value
                return value
        raise RuntimeError(f"{service} API 404: not found")

    async def stub_text(url, params=None, service="site"):
        calls.append((url, params or {}))
        for prefix, value in (text_routes or []):
            if url.startswith(prefix):
                return value
        raise RuntimeError(f"{service} HTTP 404")

    ns = {"re": re, "json": json, "asyncio": asyncio,
          "os": types.SimpleNamespace(
              getenv=lambda k, d=None: d),
          "aiohttp": aiohttp,
          "logger": logging.getLogger("test")}
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name) \
                and node.targets[0].id in WANT_ASSIGN:
            nodes.append(node)
        elif isinstance(node, (ast.FunctionDef,
                               ast.AsyncFunctionDef)) \
                and node.name in WANT_FUNC:
            nodes.append(node)
        elif isinstance(node, ast.ClassDef) \
                and node.name in WANT_CLASS:
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]),
                 "<extract>", "exec"), ns)
    ns["_site_http_get_json"] = stub_json
    ns["_site_http_get_text"] = stub_text
    return ns, calls


class SiteConnectorsTest(unittest.IsolatedAsyncioTestCase):
    def test_parse_and_schemas(self):
        ns, _ = build_ns([])
        self.assertEqual(
            ns["_youtube_parse_target"](
                "https://youtu.be/abc123")["video_id"],
            "abc123")
        self.assertEqual(
            ns["_youtube_parse_target"](
                "https://www.youtube.com/shorts/xyz")
            ["video_id"], "xyz")
        self.assertEqual(
            ns["_reddit_parse_target"](
                "https://www.reddit.com/r/python/comments/"
                "abc/title/")["post_id"], "abc")
        self.assertEqual(
            ns["_wikipedia_parse_target"](
                "https://zh.wikipedia.org/wiki/"
                "%E5%8F%B0%E5%8C%97")["lang"], "zh")
        self.assertEqual(
            ns["_steam_parse_target"](
                "https://store.steampowered.com/app/730/"
                "CounterStrike_2/")["appid"], 730)
        self.assertEqual(
            ns["_site_connector_for_url"](
                "https://en.wikipedia.org/wiki/Cat"),
            "wikipedia_lookup")
        self.assertIsNone(ns["_site_connector_for_url"](
            "https://example.com/"))
        names = [t["function"]["name"]
                 for t in ns["AI_SITE_CONNECTOR_TOOLS"]]
        self.assertEqual(names, list(ns["AI_SITE_TOOL_NAMES"]))
        self.assertIn("youtube_lookup",
                      ns["AI_SITE_CONNECTORS_PROMPT"])

    async def test_youtube_oembed_and_search_no_key(self):
        ns, _ = build_ns([
            ("https://www.youtube.com/oembed",
             {"title": "Demo Video",
              "author_name": "Demo Channel",
              "author_url":
                  "https://www.youtube.com/@demo"}),
        ])
        text, ok = await ns["execute_site_lookup_tool"](
            "youtube_lookup",
            {"url": "https://www.youtube.com/watch?v=abc"})
        self.assertTrue(ok)
        data = json.loads(text)["data"]
        self.assertEqual(data["source"], "youtube_api")
        self.assertIn("Demo Channel", data["content"])
        text, ok = await ns["execute_site_lookup_tool"](
            "youtube_lookup", {"query": "demo"})
        self.assertFalse(ok)
        self.assertIn("YOUTUBE_API_KEY",
                      json.loads(text)["error"])

    async def test_youtube_channel_rss(self):
        xml = ("<feed><entry><yt:videoId>v1</yt:videoId>"
               "<title>New Vid</title>"
               "<published>2026-12-31T00:00:00Z</published>"
               "</entry></feed>")
        ns, _ = build_ns([], [
            ("https://www.youtube.com/feeds/videos.xml", xml)])
        text, ok = await ns["execute_site_lookup_tool"](
            "youtube_lookup",
            {"url": "https://www.youtube.com/channel/UC123"})
        self.assertTrue(ok)
        self.assertIn("New Vid", json.loads(text)["data"]
                      ["content"])

    async def test_reddit_post_comments(self):
        payload = [
            {"data": {"children": [{"data": {
                "title": "Hello", "score": 42,
                "upvote_ratio": 0.9, "num_comments": 3,
                "author": "alice", "selftext": "body text",
                "subreddit_name_prefixed": "r/python",
                "permalink": "/r/python/comments/abc/hello/",
            }}]}},
            {"data": {"children": [
                {"kind": "t1", "data": {
                    "author": "bob", "score": 7,
                    "body": "nice post"}},
                {"kind": "more", "data": {}},
            ]}},
        ]
        ns, _ = build_ns([
            ("https://www.reddit.com/r/python/comments/abc",
             payload)])
        text, ok = await ns["execute_site_lookup_tool"](
            "reddit_lookup",
            {"url": "https://www.reddit.com/r/python/"
                    "comments/abc/hello/"})
        self.assertTrue(ok)
        content = json.loads(text)["data"]["content"]
        self.assertIn("body text", content)
        self.assertIn("nice post", content)

    async def test_wikipedia_article_and_search(self):
        ns, _ = build_ns([
            ("https://zh.wikipedia.org/w/api.php", {
                "query": {"pages": {"1": {
                    "title": "臺北",
                    "fullurl":
                        "https://zh.wikipedia.org/wiki/臺北",
                    "extract": "臺北是臺灣的首都。"}}}}),
        ])
        text, ok = await ns["execute_site_lookup_tool"](
            "wikipedia_lookup", {"query": "臺北"})
        self.assertTrue(ok)
        self.assertIn("首都",
                      json.loads(text)["data"]["content"])

    async def test_steam_app_and_search(self):
        app = {"730": {"success": True, "data": {
            "name": "Counter-Strike 2", "is_free": True,
            "release_date": {"date": "2023",
                             "coming_soon": False},
            "genres": [{"description": "Action"}],
            "developers": ["Valve"],
            "short_description": "FPS game"}}}
        ns, _ = build_ns([
            ("https://store.steampowered.com/api/appdetails",
             app),
            ("https://store.steampowered.com/appreviews/730",
             {"query_summary": {
                 "review_score_desc": "Very Positive",
                 "total_reviews": 100,
                 "total_positive": 90}}),
            ("https://store.steampowered.com/api/storesearch/",
             {"items": [{"id": 730,
                         "name": "Counter-Strike 2",
                         "price": {"final": 0}}]}),
        ])
        text, ok = await ns["execute_site_lookup_tool"](
            "steam_lookup",
            {"url": "https://store.steampowered.com/app/730/"})
        self.assertTrue(ok)
        content = json.loads(text)["data"]["content"]
        self.assertIn("Very Positive", content)
        self.assertIn("Free", content)
        text, ok = await ns["execute_site_lookup_tool"](
            "steam_lookup", {"query": "counter strike"})
        self.assertTrue(ok)
        self.assertIn("appid 730",
                      json.loads(text)["data"]["content"])

    async def test_failure_clean(self):
        ns, _ = build_ns([])
        text, ok = await ns["execute_site_lookup_tool"](
            "steam_lookup",
            {"url": "https://store.steampowered.com/app/1/"})
        self.assertFalse(ok)
        self.assertIn("404", json.loads(text)["error"])

    def test_fetch_intercept_wired(self):
        self.assertIn('"_site_connector_for_url"', SRC)
        self.assertIn('"youtube_lookup": "Checking YouTube"',
                      SRC)
        self.assertIn("AI_SITE_CONNECTOR_TOOLS", SRC)


if __name__ == "__main__":
    unittest.main()
