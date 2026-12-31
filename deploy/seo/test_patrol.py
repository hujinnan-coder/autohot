"""Offline fixtures for the production patrol. Never fetch live URLs here."""
import io
import json
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

import patrol as p

ITEM = "/items/" + "a" * 25
STORY = "/story/11111111-1111-1111-1111-111111111111"
DAY = "/stories/day/2026-12-31"


def xml(paths, index=False):
    root, tag = ("sitemapindex", "sitemap") if index else ("urlset", "url")
    entries = "".join(f"<{tag}><loc>{p.SITE}{path}</loc></{tag}>" for path in paths)
    return f'<{root} xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">{entries}</{root}>'


def html(path, extra="", heading="标题", blocked=False):
    label = p.BOARDS.get(path) or p.CATEGORIES.get(path) or ("热点" if path == "/hot" else "")
    snippet = label + "文" * (150 - len(label))
    robots = "noindex, follow" if blocked else "max-image-preview:large"
    return (f'<head><title>测试</title><link rel="canonical" href="{p.SITE}{path}">'
            f'<meta name="robots" content="{robots}"><meta name="description" content="{snippet}">'
            f'</head><body><h1>{heading}</h1>{extra}</body>')


def fixture(path):
    if path == "/robots.txt":
        return "User-agent: *\nAllow: /\nSitemap: " + p.SITE + "/sitemap.xml", []
    if path == "/sitemap.xml":
        return xml(["/sitemaps/" + k + ".xml" for k in p.SECTIONS], True), []
    if path.startswith("/sitemaps/"):
        maps = {"pages": [*set(p.DESCRIPTIONS).difference(["/daily/archive"]), "/hot", *p.CATEGORIES],
                "reports": ["/daily/archive"], "items": [ITEM], "stories": [STORY],
                "news": [STORY], "topics": ["/topics"], "google-news": []}
        return xml(maps[Path(path).stem]), []
    heading = p.BOARDS.get(path, p.CATEGORIES.get(path, "标题"))
    extra = '<img alt=""><picture><img alt="报道配图"></picture>'
    if path == "/stories":
        extra += f'<a href="{DAY}">日期</a>'
    return html(path, extra, heading, path in (*p.EXCLUDED, *p.BOARDS, DAY)), []


def audit_with(changes):
    def read(path):
        if path not in changes:
            return fixture(path)
        if isinstance(changes[path], Exception):
            raise changes[path]
        return changes[path], []
    return p.audit(read)


class PatrolTest(unittest.TestCase):
    def test_healthy(self):
        report = p.audit(fixture)
        self.assertEqual(report["issues"], [])
        self.assertEqual(report["warnings"], [])
        self.assertIn(DAY, report["pages"])
        self.assertIn(STORY, report["pages"])
        self.assertEqual(len(report["maps"]), 7)

    def test_heading_description_canonical(self):
        for old, new in [("<h1>标题</h1>", ""), ("</h1>", "</h1><h1>重复</h1>"),
                         ("文"*150, "短"), (p.SITE, "https://example.org"),
                         ("</head>", '<meta name="description" content="第二份"></head>')]:
            with self.subTest(old=old):
                self.assertTrue(audit_with({"/": html("/").replace(old, new)})["issues"])

    def test_template_images_and_article_warnings(self):
        changes = {"/hot": html("/hot", '<picture><img alt=" "></picture><img>'),
                   ITEM: html(ITEM, '<div class="prose"><div><img></div></div>')}
        report = audit_with(changes)
        self.assertEqual([i["path"] for i in report["issues"]], ["/hot", "/hot"])
        self.assertEqual(report["warnings"][0]["path"], ITEM)
        self.assertEqual(report["pages"][ITEM]["bodyMissingAlt"], 1)

    def test_robots_and_maps(self):
        for path, body in [("/following", html("/following")), ("/hot", html("/hot", blocked=True)),
                           ("/sitemaps/pages.xml", xml(["/following"])),
                           ("/sitemap.xml", xml([], True)), ("/sitemaps/items.xml", "<broken>"),
                           ("/sitemaps/topics.xml", xml(["/topics", "/topics"])),
                           ("/robots.txt", "User-agent: bingbot\nDisallow: /hot\nSitemap: " + p.SITE + "/sitemap.xml")]:
            with self.subTest(path=path):
                self.assertTrue(audit_with({path: body})["issues"])

    def test_header_and_bot_directives(self):
        for header, fail in [("bingbot: noindex", True), ("noindex", True), ("googlebot: noindex", False)]:
            report = p.audit(lambda path: (html("/"), [header]) if path == "/" else fixture(path))
            self.assertEqual(bool(report["issues"]), fail)
        self.assertTrue(audit_with({"/": html("/").replace('name="robots"', 'name="bingbot"').replace(
            "max-image-preview:large", "none")})["issues"])

    def test_empty_and_populated_rankings(self):
        path = "/hot?tab=rising"
        for entries, blocked in [(True, True), (False, False), (True, False), (False, True)]:
            body = html(path, f'<a href="{STORY}">事件</a>' if entries else "", "快速上升", blocked)
            changes = {path: body}
            if entries:
                changes["/sitemaps/pages.xml"] = xml([*p.CATEGORIES, *set(p.DESCRIPTIONS).difference(["/daily/archive"]), "/hot", path])
            self.assertEqual(bool(audit_with(changes)["issues"]), entries == blocked)
            if entries and not blocked:
                self.assertIn("有效分榜未进入页面地图", [i["reason"] for i in audit_with({path: body})["issues"]])
            if not entries and blocked:
                self.assertTrue(audit_with({path: body, "/sitemaps/pages.xml": xml([*p.CATEGORIES, *p.DESCRIPTIONS, "/hot", path])})["issues"])
        self.assertTrue(audit_with({"/all?category=tech": html("/all?category=tech")})["issues"])

    def test_daily_and_topic_snippets(self):
        daily = "/daily/2026-12-31"
        changes = {"/sitemaps/reports.xml": xml(["/daily/archive", daily]),
                   daily: html(daily).replace("文"*150, "2026年12月31日" + "文"*100)}
        self.assertFalse(audit_with(changes)["issues"])
        changes[daily] = html(daily)
        self.assertIn("日报描述日期不符", [i["reason"] for i in audit_with(changes)["issues"]])
        self.assertTrue(audit_with({"/topics": html("/topics").replace("文"*150, "短")})["issues"])

    def test_bounded_routes_and_errors(self):
        visited = []
        def read(path):
            visited.append(path)
            if path == "/all":
                return html(path, '<a href="//example.org">外链</a><a href="/admin">后台</a>'), []
            if path == "/sitemaps/stories.xml":
                return xml([STORY]).replace(p.SITE, "https://example.org"), []
            if path == "/about":
                raise TimeoutError()
            return fixture(path)
        report = p.audit(read)
        self.assertEqual(len(report["issues"]), 2)
        self.assertIn("/following", visited)
        self.assertFalse(any("example.org" in path or path == "/admin" for path in visited))

    def test_failure_and_recovery(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for changes, code in [({"/": OSError()}, 1), ({}, 0)]:
                report = audit_with(changes)
                p.save(report, root)
                self.assertEqual(json.loads((root / "latest.json").read_text()), report)
                with patch.object(p, "audit", return_value=report), patch.object(p.sys, "argv", ["patrol"]), \
                        redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                    self.assertEqual(p.main(), code)
            self.assertEqual(len(list(root.iterdir())), 1)


if __name__ == "__main__":
    unittest.main()
