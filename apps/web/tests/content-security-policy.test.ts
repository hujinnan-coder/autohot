// Failure modes, fixed before changing the policy pages carry (apps/web/app/lib/csp.ts, CONTENT_SECURITY_POLICY):
// - a deployment that never asked for a policy gets a header;
// - the policy lets through any inline script but the document's own (no unsafe-inline for scripts);
// - an inline script of the document is left without the nonce, so enforcement blanks the page;
// - with the policy enforced the page no longer hydrates, runs nothing before paint, or cannot navigate.
import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { chromium, webkit, type Browser } from "@playwright/test";
import { fakeApi, firefoxOrSkip, startWebServer, visit, type WebServer } from "./web-server.ts";

const api = () => fakeApi((url) => {
  if (url.pathname === "/api/site/timeline") return { filters: { channel: "all", category: null, tag: null }, cards: [], nextCursor: null, dayCounts: [], hot: null };
  if (url.pathname === "/api/site/hot") return { entries: [] };
});
const servers: WebServer[] = [];
after(async () => { for (const web of servers) await web.stop(); });
/** A web server of its own for a deployment: each carries one setting for all its tests. */
const deployed = async (env: NodeJS.ProcessEnv) => { const web = await startWebServer(api(), env); servers.push(web); return web; };

/** The document at `path` and the policy headers it came with. */
const fetched = async (web: WebServer, path = "/") => {
  const res = await fetch(`${web.origin}${path}`, { redirect: "manual" });
  return {
    html: await res.text(),
    policy: res.headers.get("content-security-policy"),
    reportOnly: res.headers.get("content-security-policy-report-only"),
  };
};
const NONCE = /'nonce-([A-Za-z0-9+/=]{16,})'/;
const READER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
/** Every <script> that can run, by its attributes; data blocks (JSON-LD) are left out. */
const executableScripts = (html: string) => [...html.matchAll(/<script\b([^>]*)>/g)].map((m) => m[1]!).filter((attrs) => !/type="application\/ld\+json"/.test(attrs));

test("a deployment that asked for no policy sends no header, and no nonce is spent", async () => {
  const web = await deployed({});
  const home = await fetched(web);
  assert.equal(home.policy, null);
  assert.equal(home.reportOnly, null);
  assert.ok(executableScripts(home.html).length >= 3, "the document has its own inline scripts");
  assert.ok(!executableScripts(home.html).some((attrs) => /\bnonce=/.test(attrs)));
});

test("report-only: every inline script of the document carries the policy's nonce, and the policy admits no other", async () => {
  const web = await deployed({ CONTENT_SECURITY_POLICY: "report-only" });
  const home = await fetched(web);
  assert.equal(home.policy, null);
  const nonce = NONCE.exec(home.reportOnly ?? "")?.[1];
  assert.ok(nonce, home.reportOnly ?? "no report-only header");
  const directives = Object.fromEntries(home.reportOnly!.split("; ").map((d) => [d.split(" ")[0], d]));
  assert.equal(directives["script-src"], `script-src 'self' 'nonce-${nonce}'`);
  assert.equal(directives["script-src-elem"], undefined, "no directive may widen script-src back to inline");
  assert.equal(directives["script-src-attr"], undefined);
  assert.equal(directives["object-src"], "object-src 'none'");
  assert.equal(directives["frame-ancestors"], "frame-ancestors 'none'");
  assert.equal(directives["form-action"], "form-action 'self'");
  assert.equal(directives["base-uri"], "base-uri 'self'");
  assert.equal(directives["connect-src"], "connect-src 'self'");
  assert.equal(directives["report-uri"], "report-uri /api/site/csp-report");
  const scripts = executableScripts(home.html);
  assert.ok(scripts.length >= 3, "the document's own scripts are inline");
  for (const attrs of scripts) assert.ok(attrs.split(/\s+/).includes(`nonce="${nonce}"`), `a script without the nonce: ${attrs}`);
  // One nonce per document: a second response is not a replay of the first.
  const again = await fetched(web);
  const nextNonce = NONCE.exec(again.reportOnly ?? "")?.[1];
  assert.ok(nextNonce && nextNonce !== nonce);
  assert.ok(!again.html.includes(nonce));
  for (const attrs of executableScripts(again.html)) assert.ok(attrs.split(/\s+/).includes(`nonce="${nextNonce}"`));
  for (const path of ["/_.data?_routes=routes%2Fhome", "/api/health", "/robots.txt"]) {
    const res = await fetch(`${web.origin}${path}`, { redirect: "manual" });
    await res.text();
    assert.equal(res.headers.get("content-security-policy-report-only"), null, path);
    assert.equal(res.headers.get("content-security-policy"), null, path);
  }
});

const ENGINES: Array<[name: string, launch: (t: TestContext) => Promise<Browser | undefined>]> = [
  ["chromium", async () => chromium.launch({ channel: "chromium" })],
  ["webkit", async () => webkit.launch()],
  ["firefox", firefoxOrSkip],
];
for (const [name, launch] of ENGINES) {
  test(`enforce (${name}): the page runs its own scripts, hydrates and navigates, and nothing else tries to run`, async (t) => {
    const browser = await launch(t);
    // Where Firefox did not open, the test has been skipped.
    if (!browser) return;
    const web = await deployed({ CONTENT_SECURITY_POLICY: "enforce" });
    const home = await fetched(web);
    assert.match(home.policy ?? "", NONCE);
    assert.equal(home.reportOnly, null);
    try {
      // A reader's browser, not a headless one: the server streams to it, and the renderer then writes scripts of its own.
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, userAgent: READER_UA });
      await context.addInitScript(() => {
        const violations: string[] = [];
        (window as unknown as { __violations: string[] }).__violations = violations;
        document.addEventListener("securitypolicyviolation", (event) => { violations.push(`${event.effectiveDirective} ${event.blockedURI}`); });
      });
      const tab = await context.newPage();
      const violations = () => tab.evaluate(() => (window as unknown as { __violations?: string[] }).__violations ?? []);
      await tab.goto(`${web.origin}/`);
      assert.equal(await tab.evaluate(() => document.documentElement.getAttribute("data-font")), "system", "the script that runs before paint ran");
      await visit(tab, `${web.origin}/`);
      assert.deepEqual(await violations(), []);
      // The renderer's scripts for content that arrives after the first byte carry the nonce too.
      assert.deepEqual(await tab.evaluate(() => [...document.querySelectorAll("script")].filter((script) => !script.nonce && script.type !== "application/ld+json").map((script) => script.textContent.slice(0, 40))), []);
      await tab.locator('a[href="/hot"]:visible').first().click();
      await tab.waitForFunction(() => location.pathname === "/hot");
      assert.deepEqual(await violations(), []);
    } finally {
      await browser.close();
    }
  });
}
