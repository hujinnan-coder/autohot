// Production SSR with a local health stub. Failure case: machine entry points for weekly and monthly
// reports exist but cannot be found from the access page. The access page answers admins only; the
// signed-in reads here stand in for the admin, and one test checks anonymous visitors are sent to sign in.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import * as cheerio from 'cheerio';
import { MCP_TOOL_NAMES } from '@aihot/contracts/mcp';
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
