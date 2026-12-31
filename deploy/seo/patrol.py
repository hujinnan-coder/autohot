"""Read only public HTML and XML. No cookies, browser, credentials or submissions."""
import argparse
import gzip
import json
import re
import sys
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from html.parser import HTMLParser
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import build_opener, HTTPRedirectHandler, Request
from urllib.robotparser import RobotFileParser

SITE = "https://www.autohot.tech"
CATEGORIES = {"/all?category=" + key: name for key, name in (
    ("tech", "技术"), ("company", "企业"), ("industry", "行业"),
    ("new-car", "新车"), ("market", "市场"))}
BOARDS = {"/hot?tab=watch": "看点", "/hot?tab=rising": "快速上升", "/hot?tab=new": "新事件"}
DESCRIPTIONS = ("/", "/all", "/about", "/changelog", "/privacy", "/terms", "/daily/archive")
EXCLUDED = ("/following", "/all?page=2", "/?category=tech", "/stories", "/tools", "/topics/byd/events")
SECTIONS = ("pages", "reports", "stories", "items", "topics", "news", "google-news")
LIMIT = 10 * 1024 * 1024


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def fetch(path):
    time.sleep(0.65)
    request = Request(SITE + path, headers={"User-Agent": "AutoHot-SEO-Check/1.0", "Accept-Encoding": "gzip"})
    with build_opener(NoRedirect).open(request, timeout=8) as response:
        if response.status != 200:
            raise ValueError("HTTP %s" % response.status)
        stream = gzip.GzipFile(fileobj=response) if response.headers.get("Content-Encoding") == "gzip" else response
        data = stream.read(LIMIT + 1)
        if len(data) > LIMIT:
            raise ValueError("响应超过 10 MiB")
        return data.decode("utf-8-sig"), response.headers.get_all("X-Robots-Tag", [])


class Page(HTMLParser):
    def __init__(self):
        super().__init__()
        self.headings, self.descriptions, self.canonical, self.robots = [], [], [], []
        self.links, self.titles = [], []
        self.head = self.heading = self.title = self.picture = False
        self.missing = self.empty = self.images = self.body_missing = 0
        self.prose = []

    def handle_starttag(self, tag, attrs):
        a = {k: v or "" for k, v in attrs}
        if tag == "head":
            self.head = True
        elif tag == "title" and self.head:
            self.title = True
            self.titles.append("")
        elif tag == "h1":
            self.heading = True
            self.headings.append("")
        elif tag == "link" and self.head and "canonical" in a.get("rel", "").lower().split():
            self.canonical.append(a.get("href"))
        elif tag == "meta" and self.head:
            name = a.get("name", "").lower()
            if name == "description":
                self.descriptions.append(a.get("content", "").strip())
            if name in ("bingbot", "robots"):
                self.robots.append(a.get("content", ""))
        elif tag == "a":
            self.links.append(a.get("href", ""))
        elif tag == "div":
            self.prose.append("prose" in a.get("class", "").split())
        elif tag == "picture":
            self.picture = True
        elif tag == "img":
            self.images += 1
            if "alt" not in a:
                self.missing += 1
                if any(self.prose):
                    self.body_missing += 1
            elif not a["alt"].strip() and (self.picture or "feed-cover" in a.get("class", "").split()):
                self.empty += 1

    def handle_endtag(self, tag):
        if tag == "h1":
            self.heading = False
        elif tag == "div" and self.prose:
            self.prose.pop()
        elif tag in ("head", "title", "picture"):
            setattr(self, tag, False)

    def handle_data(self, data):
        if self.heading:
            self.headings[-1] += data
        if self.title:
            self.titles[-1] += data


def inspect_page(path, page, headers, expected):
    errors = []
    heading = "".join(page.headings).strip()
    if len(page.headings) != 1 or not heading:
        errors.append("H1 缺失、为空或重复")
    if len(page.titles) != 1 or not page.titles[0].strip():
        errors.append("标题缺失、为空或重复")
    if page.canonical != [SITE + path]:
        errors.append("canonical 缺失、重复或指向其他网址")
    if path in CATEGORIES and CATEGORIES[path] not in heading:
        errors.append("H1 缺少分类名称")
    if path in BOARDS and BOARDS[path] not in heading:
        errors.append("H1 缺少分榜名称")
    length = len(page.descriptions[0]) if page.descriptions else 0
    if len(page.descriptions) != 1 or not length:
        errors.append("描述缺失、为空或重复")
    elif path in DESCRIPTIONS and length < 150:
        errors.append("固定页面描述短于本站 150 字符目标")
    embedded = page.body_missing if path.startswith("/items/") else 0
    if page.missing > embedded:
        errors.append("图片缺少 alt 属性")
    if page.empty and (path == "/hot" or path in BOARDS or path.startswith("/all") or path == "/"):
        errors.append("内容图 alt 为空")
    rules = ",".join(page.robots + [h for h in headers if not re.match(
        r"^(?!bingbot:)[a-z0-9_-]+bot:", h.strip(), re.I)]).lower()
    blocked = bool(re.search(r"\b(noindex|none)\b", rules))
    if path in BOARDS:
        expected = any(re.fullmatch(r"/story/[a-f0-9-]{36}", link) for link in page.links)
    if expected is not None and blocked == expected:
        errors.append("误禁索引" if expected else "应禁止索引")
    if re.search(r"\b(nofollow|none)\b", rules):
        errors.append("页面禁止跟踪链接")
    return dict(h1=len(page.headings), description=length, noindex=blocked,
                images=page.images, missingAlt=page.missing, bodyMissingAlt=embedded, emptyContentAlt=page.empty), errors


def locations(xml, index=False):
    root = ET.fromstring(xml)
    ns = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
    if root.tag != ns + ("sitemapindex" if index else "urlset"):
        raise ValueError("地图 XML 根元素异常")
    urls = []
    for entry in root.findall(ns + ("sitemap" if index else "url")):
        url = entry.findtext(ns + "loc", "").strip()
        if not url.startswith(SITE + "/") or "#" in url:
            raise ValueError("地图含空地址、片段或非规范域名")
        urls.append(url[len(SITE):])
    if len(urls) != len(set(urls)):
        raise ValueError("同一份地图内重复网址")
    return urls


def audit(read=fetch):
    report = dict(at=datetime.now(timezone.utc).isoformat(), pages={}, maps={}, issues=[], warnings=[])

    def issue(path, reason):
        report["issues"].append({"path": path, "reason": reason})


    def request(path, parse):
        try:
            return parse(*read(path))
        except HTTPError as exc:
            issue(path, "HTTP %d" % exc.code)
        except (OSError, EOFError, HTTPException, ValueError, ET.ParseError) as exc:
            issue(path, type(exc).__name__ + (": " + str(exc)[:100] if isinstance(exc, ValueError) else ""))

    robots = RobotFileParser()
    text = request("/robots.txt", lambda body, _: body)
    if text is not None:
        robots.parse(text.splitlines())
        if SITE + "/sitemap.xml" not in (robots.site_maps() or []):
            issue("/robots.txt", "未声明站点地图")

    index = request("/sitemap.xml", lambda body, _: locations(body, True))
    maps = {}
    for section in SECTIONS:
        path = "/sitemaps/" + section + ".xml"
        if index is not None and path not in index:
            issue(path, "索引未列出子地图")
        urls = request(path, lambda body, _: locations(body))
        if urls is not None:
            report["maps"][section] = len(urls)
            maps[section] = set(urls)
            if not urls and section != "google-news":
                issue(path, "子地图为空")

    inventory = set().union(*maps.values())
    targets = {p: True for p in (*DESCRIPTIONS, "/hot", *CATEGORIES, *BOARDS)}
    targets.update(dict.fromkeys(EXCLUDED, False))
    targets["/topics"] = True
    if "/topics/byd" in maps.get("topics", ()):
        targets["/topics/byd"] = True
    daily = max((url for url in maps.get("reports", ()) if re.fullmatch(r"/daily/\d{4}-\d{2}-\d{2}", url)), default=None)
    if daily:
        targets[daily] = True
    snippets = {}
    for section, pattern in (("stories", r"/story/[a-f0-9-]{36}"), ("items", r"/items/[a-z0-9]{25}")):
        if maps.get(section):
            candidates = sorted(p for p in maps[section] if re.fullmatch(pattern, p))
            if candidates:
                targets[candidates[datetime.now(timezone.utc).date().toordinal() % len(candidates)]] = True
            else:
                issue(section, "没有可抽查的详情页")

    def parse(body, headers):
        page = Page()
        page.feed(body)
        page.close()
        return page, headers

    # Only follow known local route shapes. Archive dates and article IDs change.
    pending = list(targets.items())
    for path, expected in pending:
        section = "reports" if path.startswith("/daily/") else "topics" if path.startswith("/topics") else "pages"
        if expected and path not in BOARDS and not path.startswith(("/items/", "/story/")):
            if section in maps and path not in maps[section]:
                issue(path, "应收录页面未进入对应地图")
        if text is not None and not robots.can_fetch("bingbot", SITE + path):
            issue(path, "robots.txt 阻止 Bing 抓取")
        result = request(path, parse)
        if not result:
            continue
        page, headers = result
        if path in ("/stories", "/all"):
            pattern = r"/stories/day/\d{4}-\d{2}-\d{2}" if path == "/stories" else r"/items/[a-z0-9]{25}"
            sample = next((href for href in page.links if re.fullmatch(pattern, href) and href not in inventory), None)
            if sample:
                # A newly published item can precede its sitemap. Do not infer noindex from absence.
                pending.append((sample, False if path == "/stories" else None))
        data, errors = inspect_page(path, page, headers, expected)
        report["pages"][path] = data
        if path in BOARDS and "pages" in maps and not data["noindex"] and path not in maps["pages"]:
            issue(path, "有效分榜未进入页面地图")
        if page.descriptions and not data["noindex"] and (path in CATEGORIES or path in BOARDS
                or path in ("/hot", "/topics", "/topics/byd", daily)):
            snippet = page.descriptions[0].strip()
            if snippet in snippets:
                issue(path, "不同入口使用相同描述")
            snippets[snippet] = path
            if path in CATEGORIES or path in BOARDS or path == "/hot":
                label = CATEGORIES.get(path) or BOARDS.get(path) or "热点"
                if label not in snippet:
                    issue(path, "描述缺少分类或榜单名称")
            if path == daily:
                year, month, day = path.split("/")[-1].split("-")
                if not re.search(rf"{year}年\s*0?{int(month)}月\s*0?{int(day)}日", snippet):
                    issue(path, "日报描述日期不符")
            if len(snippet) < 60 or len(snippet) > 160:
                issue(path, "动态描述长度异常")
        if data["bodyMissingAlt"]:
            report["warnings"].append({"path": path, "reason": "正文图片缺少 alt 属性 × %d" % data["bodyMissingAlt"]})
        for error in errors:
            issue(path, error)
        if path in inventory and (data["noindex"] or expected is False):
            issue(path, "地图包含不应收录的页面")
    return report


def save(report, root):
    # One bounded snapshot. Journal retains the run summaries and individual failures.
    temp = root / "current.tmp"
    temp.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    temp.replace(root / "latest.json")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--save", action="store_true")
    args = parser.parse_args()
    report = audit()
    if args.save:
        save(report, Path("/var/lib/autohot-seo"))
    else:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    for item in report["warnings"]:
        print("<4>SEO %s %s" % (item["path"], item["reason"]), file=sys.stderr)
    for item in report["issues"]:
        print("<3>SEO %s %s" % (item["path"], item["reason"]), file=sys.stderr)
    print("SEO pages=%d maps=%d issues=%d warnings=%d" % (len(report["pages"]), len(report["maps"]), len(report["issues"]), len(report["warnings"])))
    return int(bool(report["issues"]))


if __name__ == "__main__":
    sys.exit(main())
