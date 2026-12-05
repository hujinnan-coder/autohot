// Runs the production web server (apps/web/server.ts, after `npm run build -w @aihot/web`) in front of
// a synthetic api, for tests that read pages over HTTP or in a browser; and that api with its reports.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createInterface } from "node:readline";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { firefox, type Browser, type Page } from "@playwright/test";
import type { DataRouter } from "react-router";
import type { FeedItemSummary, SiteItemDetail } from "@aihot/contracts/site";

/** When the synthetic reports were published. */
export const FIXTURE_AT = "2026-10-04T08:00:00.000Z";

/** A report as list cards show it; the fields a test does not name are fixed. */
export function feedItem(fields: Partial<FeedItemSummary> & Pick<FeedItemSummary, "id" | "title">): FeedItemSummary {
  return {
    summary: "固定摘要", reason: "固定推荐理由", source: { name: "Fixture" }, publishedAt: FIXTURE_AT, timelineAt: FIXTURE_AT,
    category: "new-car", tags: [], score: 80, selected: true, channel: "news", x: null, weibo: null, ...fields,
  };
}

/** A report as its article page shows it; the fields a test does not name are fixed. */
export function itemDetail(fields: Partial<SiteItemDetail> & Pick<SiteItemDetail, "id" | "title">): SiteItemDetail {
  return {
    ...feedItem({ id: fields.id, title: fields.title }), x: null, originalTitle: null, links: { original: "https://example.org/article" },
    storyReports: [], storyReportCount: 0,
    discoveredAt: FIXTURE_AT, story: null, readingMode: "full", author: null,
    body: { zh: "<p>固定正文</p>", original: null, zhKind: "translation", complete: true },
    outline: [], relatedStories: [], topics: [], tagTopics: {}, daily: null, indexable: true, googleNoindex: false, markdownAvailable: true, group: null, hasTranslation: true, bodyLanguage: "zh", originalLanguage: null, mentions: [],
    ...fields,
  };
}

/**
 * A synthetic api. `route` answers first: a value it returns is sent as JSON (with any status it set), and
 * a response it ends itself is left alone. What it leaves unanswered gets the reads every page makes (site
 * metadata, the analytics beacon, health), and anything else a 404.
 */
export function fakeApi(route: (url: URL, res: ServerResponse, req: IncomingMessage) => unknown = () => undefined): Server {
  return createServer(async (req, res) => {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    res.setHeader("Content-Type", "application/json");
    const body = await route(url, res, req);
    if (res.writableEnded) return;
    if (body !== undefined) return res.end(JSON.stringify(body));
    if (url.pathname === "/api/site/meta") return res.end(JSON.stringify({ changelogVersion: "fixture" }));
    if (url.pathname === "/api/site/track") { res.statusCode = 204; return res.end(); }
    if (url.pathname === "/api/health") return res.end("{}");
    res.statusCode = 404;
    res.end(JSON.stringify({ code: "not_found" }));
  });
}

export interface WebServer {
  origin: string;
  port: number;
  /** What the server wrote to stderr so far: its error lines. */
  logs: () => string;
  kill: (signal?: NodeJS.Signals) => void;
  /** The web process's exit code, or null if a signal killed it. */
  exited: Promise<number | null>;
  /** Stops the web server and the api. */
  stop: () => Promise<void>;
}

/** Starts `api` and a web server that reads it. `env` adds to or overrides the web server's environment. */
export async function startWebServer(api: Server, env: NodeJS.ProcessEnv = {}): Promise<WebServer> {
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  let logs = "";
  // A key left in the shell's environment must not close every test's server; a test that needs one names it.
  const web = spawn(process.execPath, [fileURLToPath(new URL("../server.ts", import.meta.url))], {
    env: { ...process.env, WEB_PORT: "0", SITE_URL: "http://127.0.0.1:0", TRUST_PROXY: "false", ORIGIN_PULL_SECRET: "", API_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise<number | null>((resolve) => web.once("exit", resolve));
  const stop = async () => {
    let forced = false;
    if (web.exitCode === null && web.signalCode === null) {
      web.kill("SIGTERM");
      const timeout = setTimeout(() => { forced = web.kill("SIGKILL"); }, 10_000);
      await exited;
      clearTimeout(timeout);
    }
    api.closeAllConnections();
    await new Promise<void>((resolve) => api.close(() => resolve()));
    if (forced) throw new Error("web did not stop within 10 seconds");
  };
  let port: number;
  try {
    port = await new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`web did not start: ${logs}`)), 15_000);
      web.once("exit", () => { clearTimeout(timeout); reject(new Error(`web exited: ${logs}`)); });
      web.stderr!.on("data", (chunk) => { logs += String(chunk); });
      const output = createInterface({ input: web.stdout! });
      output.on("line", line => {
        const record = JSON.parse(line);
        if (record.msg === "web started") { clearTimeout(timeout); output.close(); web.stdout!.resume(); resolve(record.port); }
      });
    });
  } catch (error) {
    await stop();
    throw error;
  }
  return { origin: `http://127.0.0.1:${port}`, port, logs: () => logs, kill: (signal) => { web.kill(signal); }, exited, stop };
}

/**
 * Opens `url` for a test that acts on the page; reading the server's HTML needs only `goto`. `goto` resolves
 * at the load event, but the client entry is imported after it and can run later: a press before hydration
 * reaches no handler, and going offline before then leaves the page without its client data. The router is
 * initialized once hydration has run each route's client loader on the HTML's own result.
 */
export async function visit(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await page.waitForFunction(() => (globalThis as { __reactRouterDataRouter?: DataRouter }).__reactRouterDataRouter?.state.initialized);
}

const FIREFOX_HOME = path.join(tmpdir(), "aihot-firefox-home");

/**
 * Firefox for a test, or nothing where this machine cannot open it: the test is then skipped with the reason, because
 * nothing was checked. A CI run is where Firefox is counted: there one that does not open fails the test.
 * The browser runs with a home of its own: on macOS 27 it is refused the one it reads a visitor's Firefox profile from,
 * and then exits at once ("Could not find profile folder") or never answers. The system fills that home with the
 * standard folders and keeps them from being deleted, so every launch shares one home instead of leaving one behind.
 */
export async function firefoxOrSkip(t: TestContext): Promise<Browser | undefined> {
  try {
    mkdirSync(FIREFOX_HOME, { recursive: true });
    // A Firefox that does not open holds a core for good: 15 s is long enough to open, short enough to give up.
    return await firefox.launch({ timeout: process.env.CI ? 60_000 : 15_000, env: { ...process.env, CFFIXED_USER_HOME: FIREFOX_HOME } });
  } catch (error) {
    if (process.env.CI) throw error;
    await t.skip(`Firefox did not open on this machine: ${String((error as Error).message).split("\n")[0]}`);
    return undefined;
  }
}
