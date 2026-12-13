// Production SSR with a local health stub. Failure case: machine entry points for weekly and monthly
// reports exist but cannot be found from the access page. The access page and "我的" answer admins only; the
// signed-in reads here stand in for the admin, and tests check anonymous visitors are sent to sign in.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import * as cheerio from 'cheerio';
import { MCP_TOOL_NAMES } from '@aihot/contracts/mcp';
import { SITE } from '@aihot/site';
import { fakeApi, startWebServer, type WebServer } from './web-server.ts';

let web: WebServer;
const api = fakeApi((url) => (url.pathname === '/api/health' ? { ok: true } : url.pathname === '/api/admin/me' ? {} : undefined));
before(async () => { web = await startWebServer(api); });
after(() => web.stop());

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
