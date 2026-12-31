// Production SSR with local report fixtures. Readers should be able to continue to a published issue or
// the hot board. The access page and "我的" answer admins only; the
// signed-in reads here stand in for the admin, and tests check anonymous visitors are sent to sign in.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import * as cheerio from 'cheerio';
import { MCP_TOOL_NAMES } from '@aihot/contracts/mcp';
import type { ReportCitation, ReportDetail, ReportKind } from '@aihot/contracts/site';
import { NAV, SITE } from '@aihot/site';
import { FIXTURE_AT, fakeApi, startWebServer, type WebServer } from './web-server.ts';

let web: WebServer;
const dates: Record<ReportKind, string[]> = { daily: ['2026-10-04', '2026-10-03'], weekly: ['2026-W40'], monthly: ['2026-10'] };
const api = fakeApi(({ pathname }) => {
  if (pathname === '/api/health') return { ok: true };
  if (pathname === '/api/admin/me') return {};
  const match = pathname.match(/^\/api\/site\/reports\/(daily|weekly|monthly)\/(navigation\/)?(.+)$/);
  if (!match) return;
  const kind = match[1] as ReportKind;
  const key = match[3]!;
  const keys = dates[kind];
  const i = keys.indexOf(key);
  if (i < 0) return;
  if (match[2]) return { items: keys.map((key, n) => ({ key, issueNumber: keys.length - n, title: key })) };
  const lead: ReportCitation = {
    itemId: 'lead', title: '新的进展', summary: null, available: true, firstParty: false, publishedAt: FIXTURE_AT,
    sourceName: 'Fixture', sourceIconUrl: null, sourceUrl: 'https://example.org/news', followUp: '2026-10-03',
  };
  return {
    kind, key, title: key, generatedAt: FIXTURE_AT, issueNumber: keys.length - i, prev: keys[i + 1] ?? null, next: keys[i - 1] ?? null,
    lead: null, leadItemId: lead.itemId, overview: null, highlights: [], cover: null, metrics: {}, readingMinutes: 1, mentions: [],
    sections: [{ label: '报道', summary: null, items: [lead, { ...lead, itemId: 'older', followUp: '2025-08-01' }] }],
    flashes: [{ ...lead, itemId: 'flash' }, { ...lead, itemId: 'withdrawn', available: false }],
  } satisfies ReportDetail;
});
before(async () => { web = await startWebServer(api); });
after(() => web.stop());

test('only the newest daily offers the enabled hot board, keeping the actual next issue for older readers', async () => {
  for (const path of ['/daily/2026-10-04', '/daily/2026-10-03', '/weekly/2026-W40', '/monthly/2026-10']) {
    const response = await fetch(web.origin + path);
    assert.equal(response.status, 200, web.logs());
    const $ = cheerio.load(await response.text());
    const latest = path === '/daily/2026-10-04';
    const hot = $('article nav a[href="/hot"]');
    assert.equal(hot.length, latest && !NAV.hidden.includes('/hot') ? 1 : 0, path);
    if (hot.length) assert.match(hot.text(), /24 小时热点/);
    if (path === '/daily/2026-10-03') assert.equal($('nav[aria-label="前后日报"] a[href="/daily/2026-10-04"]').length, 1);
    // Only the live headline and flash may link back to the earlier published daily.
    const earlier = $('article a').filter((_, a) => $(a).text().includes('回看')).map((_, a) => $(a).attr('href')).get();
    assert.deepEqual(earlier, latest ? ['/daily/2026-10-03', '/daily/2026-10-03'] : [], path);
    assert.equal($('article a[href="/daily/2025-08-01"]').length, 0);
  }
});

for (const [tab, names] of [
  ['rss', ['/feed/daily.xml', '/feed/weekly.xml', '/feed/monthly.xml']],
  ['api', ['/api/v1/dailies/latest', '/api/v1/weeklies/latest', '/api/v1/monthlies/latest']],
  ['mcp', [MCP_TOOL_NAMES.daily, MCP_TOOL_NAMES.weekly, MCP_TOOL_NAMES.monthly]],
] as const) {
  test(`the ${tab} panel exposes all report entry points`, async () => {
    const response = await fetch(`${web.origin}/agent?tab=${tab}`);
    assert.equal(response.status, 200, web.logs());
    const panel = cheerio.load(await response.text())('#agent-panel').text();
    for (const name of names) assert.ok(panel.includes(name), `${tab} panel omits ${name}`);
  });
}

test('a signed-out visitor is sent to sign in and back', async () => {
  // A fake api without the admin answer: /api/admin/me 404s, so nobody here is signed in.
  const walled = await startWebServer(fakeApi());
  try {
    const response = await fetch(`${walled.origin}/agent?tab=mcp`, { redirect: 'manual' });
    assert.equal(response.status, 302, walled.logs());
    assert.match(response.headers.get('cache-control') ?? '', /no-store/);
    assert.equal(response.headers.get('location'), '/api/auth/login?return=%2Fagent%3Ftab%3Dmcp');
  } finally {
    await walled.stop();
  }
});

test('"我的" answers its signed-in owner only, and leads nowhere off the site', async () => {
  const page = await fetch(`${web.origin}/more`);
  assert.equal(page.status, 200, web.logs());
  assert.match(page.headers.get('cache-control') ?? '', /no-store/);
  const $ = cheerio.load(await page.text());
  // The page's own links: the shell around it is the site's, not this page's.
  const offSite = $('main').find('a[href]').map((_, a) => $(a).attr('href')).get().filter((href) => /^(https?:)?\/\//.test(href ?? ''));
  assert.deepEqual(offSite, []);
  assert.ok($('main').text().includes(SITE.icp!), 'the filing number stays, as text');

  // A fake api without the admin answer: /api/admin/me 404s, so nobody here is signed in.
  const walled = await startWebServer(fakeApi());
  try {
    const response = await fetch(`${walled.origin}/more`, { redirect: 'manual' });
    assert.equal(response.status, 302, walled.logs());
    assert.match(response.headers.get('cache-control') ?? '', /no-store/);
    assert.equal(response.headers.get('location'), '/api/auth/login?return=%2Fmore');
  } finally {
    await walled.stop();
  }
});

test("search snippets preserve complete headlines and distinguish boards and categories", async () => {
  const { searchDescription, rankingDescription, categoryDescription } = await import("../app/lib/search-description.ts");
  const headline = "车企回应降价传闻，尚未确认";
  const long = "车型".repeat(82) + "暂未上市";
  assert.equal(searchDescription("今日新闻：", [long, headline, headline]), "今日新闻：" + headline + "。");
  assert.equal(searchDescription("来源｜车型上市", ["查阅往期报道"]), "来源｜车型上市。查阅往期报道。");
  const boards = ["all", "watch", "new", "rising"].map(k => rankingDescription(k, "12月31日", 24, [headline]));
  assert.equal(new Set(boards).size, 4);
  for (const text of boards) assert.ok(text.includes(headline) && Array.from(text).length <= 160);
  assert.notEqual(categoryDescription("tech", "技术", []), categoryDescription("market", "市场", []));
});
