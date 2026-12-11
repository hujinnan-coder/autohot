// Failure cases: an API restart emits a deprecated-options warning; a failing request has only a
// request id and cannot be located; query strings or authentication headers enter the journal;
// changing logging also changes the established Problem JSON or its headers; suppressing ordinary
// request logs also suppresses a real stream error after response headers have already gone out.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("API startup is quiet and an unexpected error retains the request, stack and response contract", () => {
  const script = `
    import assert from "node:assert/strict";
    import { buildApp } from ${JSON.stringify(new URL("../apps/api/src/app.ts", import.meta.url).href)};
    import { installModules } from "@aihot/backend/modules";
    import { mcpToolName } from "@aihot/contracts/mcp";
    import { z } from "zod";
    import { Readable } from "node:stream";
    import { publicHandler } from ${JSON.stringify(new URL("../apps/api/src/routes/v1.ts", import.meta.url).href)};
    import { siteHandler } from ${JSON.stringify(new URL("../apps/api/src/routes/site.ts", import.meta.url).href)};
    import { SearchBusyError } from "@aihot/backend/publication/pool";
    installModules([{ name: "logging-test", agent: { abilities: [{
      path: "/log-check", title: "log check", ask: "log check", answer: async () => "", etagPrefix: "log", cacheControl: "no-store",
      mcp: { tool: "log_check", use: "for tests", description: "log check", input: z.strictObject({}), run: async () => { throw new Error("mcp upstream failure"); } },
    }] } }]);
    const app = await buildApp();
    app.get("/api/log-check", async () => { throw new DOMException("upstream timed out", "TimeoutError"); });
    app.get("/api/logged", async (req, reply) => {
      req.log.warn({ err: new Error("known upstream failure") }, "upstream failed");
      return reply.code(502).send("upstream unavailable");
    });
    app.get("/api/unlogged", async (_req, reply) => reply.code(503).send("busy"));
    app.get("/api/busy-public", publicHandler(async () => { throw new SearchBusyError(5); }));
    app.get("/api/busy-site", siteHandler(async () => { throw new SearchBusyError(5); }));
    app.get("/api/stream", async (_req, reply) => reply.type("text/plain").send(Readable.from((async function* () {
      yield "started";
      await new Promise(resolve => setTimeout(resolve, 10));
      throw new Error("stream exploded");
    })())));
    const res = await app.inject({ method: "GET", url: "/api/log-check?token=private-query", headers: { authorization: "Bearer private-auth", cookie: "private-cookie" } });
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers["retry-after"], "30");
    assert.equal(res.headers["cache-control"], "no-store");
    assert.equal(res.headers["content-type"], "application/problem+json");
    assert.equal(res.json().code, "temporarily_unavailable");
    assert.equal(res.json().requestId, res.headers["x-request-id"]);
    assert.equal((await app.inject({ url: "/api/logged" })).statusCode, 502);
    assert.equal((await app.inject({ url: "/api/unlogged" })).statusCode, 503);
    for (const url of ["/api/busy-public", "/api/busy-site"]) {
      const busy = await app.inject({ url: url + "?q=private-query" });
      assert.equal(busy.statusCode, 503);
      assert.equal(busy.headers["retry-after"], "5");
      assert.equal(busy.json().code, "temporarily_unavailable");
      assert.equal(busy.json().reason, undefined);
    }
    const mcp = await app.inject({ method: "POST", url: "/api/mcp?aihot_actor=private-actor", headers: {
      host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": mcpToolName("log_check"),
    }, payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: mcpToolName("log_check"), arguments: {},
      _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
    } } });
    assert.equal(mcp.statusCode, 200, mcp.body);
    assert.ok(mcp.body.includes("internal_error"), mcp.body);
    assert.ok(!mcp.body.includes("mcp upstream failure"));
    await app.inject({ url: "/api/stream?token=private-stream" }).catch(() => {});
    await app.close();
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 15000,
    env: { ...process.env, DATABASE_URL: "postgres://127.0.0.1/aihot_logging_test", AIHOT_CREDENTIALS_DIR: "/nonexistent-test-credentials", LOG_LEVEL: "info" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const records = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  const error = records.find((record) => record.msg === "unhandled");
  assert.ok(error);
  assert.equal(error.method, "GET");
  assert.equal(error.path, "/api/log-check");
  assert.ok(error.reqId);
  assert.equal(error.err.type, "TimeoutError");
  assert.equal(error.err.message, "upstream timed out");
  assert.match(error.err.stack, /\s+at /);
  assert.ok(!result.stdout.includes("private-"));
  assert.ok(!records.some((record) => /incoming request|request completed/.test(record.msg)));
  assert.equal(records.filter((record) => record.path === "/api/log-check").length, 1);
  assert.equal(records.filter((record) => record.path === "/api/logged").length, 1);
  assert.equal(records.find((record) => record.path === "/api/logged")?.msg, "upstream failed");
  assert.equal(records.filter((record) => record.path === "/api/unlogged").length, 1);
  assert.equal(records.find((record) => record.path === "/api/unlogged")?.status, 503);
  const mcpError = records.find((record) => record.msg === "mcp tool failed");
  assert.ok(mcpError);
  assert.equal(mcpError.path, "/api/mcp");
  assert.equal(mcpError.method, "POST");
  assert.ok(mcpError.reqId);
  assert.equal(mcpError.err.type, "Error");
  assert.equal(mcpError.err.message, "mcp upstream failure");
  assert.match(mcpError.err.stack, /\s+at /);
  const streamError = records.find((record) => record.path === "/api/stream" && record.err);
  assert.ok(streamError);
  assert.equal(streamError.err.type, "Error");
  assert.equal(streamError.err.message, "stream exploded");
  assert.match(streamError.err.stack, /\s+at /);
  for (const path of ["/api/busy-public", "/api/busy-site"]) {
    const busy = records.filter((record) => record.path === path);
    assert.equal(busy.length, 1);
    assert.equal(busy[0].reason, "search_capacity_exhausted");
    assert.equal(busy[0].status, 503);
  }
});

test("a Content-Security-Policy report becomes one short log line without the page's query, and one client cannot flood the log", () => {
  const script = `
    import assert from "node:assert/strict";
    import { buildApp } from ${JSON.stringify(new URL("../apps/api/src/app.ts", import.meta.url).href)};
    const app = await buildApp();
    const send = (body, ip = "203.0.113.5", type = "application/csp-report") => app.inject({ method: "POST", url: "/api/site/csp-report", headers: { "content-type": type, "x-real-ip": ip }, payload: body });
    const report = (fields, ip) => send(JSON.stringify({ "csp-report": fields }), ip);
    const accepted = await report({ "document-uri": "https://example.test/items/abc?q=private-query#top", "effective-directive": "script-src-elem", "blocked-uri": "inline", "source-file": "https://example.test/items/abc", "line-number": 42, disposition: "report", "status-code": 200 });
    assert.equal(accepted.statusCode, 204);
    assert.equal(accepted.headers["cache-control"], "no-store");
    for (const body of ["", "[]", JSON.stringify({}), JSON.stringify({ "csp-report": "inline" }), "{not json"]) assert.equal((await send(body)).statusCode, 400, body);
    const flood = { "document-uri": "https://example.test/hot", "effective-directive": "img-src", "blocked-uri": "https://ads.example/1.png" };
    // What is not a report is refused and still counts against the client: thirty a minute are kept in all.
    for (let i = 0; i < 24; i++) assert.equal((await report(flood)).statusCode, 204, String(i));
    assert.equal((await report(flood)).statusCode, 429);
    assert.equal((await report(flood, "203.0.113.6")).statusCode, 204);
    await app.close();
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 15000,
    env: { ...process.env, DATABASE_URL: "postgres://127.0.0.1/aihot_logging_test", AIHOT_CREDENTIALS_DIR: "/nonexistent-test-credentials", LOG_LEVEL: "info" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const violations = result.stdout.trim().split("\n").map((line) => JSON.parse(line)).filter((record) => record.msg === "csp.violation");
  assert.equal(violations.length, 26, "the first report, twenty-four more and one from another client; the five refused and the rate-limited one are not logged");
  const first = violations[0];
  assert.ok(first.reqId && first.method === "POST" && first.path === "/api/site/csp-report");
  assert.equal(first.level, 40, "a warning, not an error: the site still works while it is only reported");
  assert.deepEqual({ directive: first.directive, blocked: first.blocked, page: first.page, host: first.host, browser: first.browser, os: first.os, source: first.source, line: first.line, disposition: first.disposition, status: first.status },
    { directive: "script-src-elem", blocked: "inline", page: "/items/abc", host: "example.test", browser: "other", os: "other", source: "https://example.test/items/abc", line: 42, disposition: "report", status: 200 });
  assert.deepEqual(Object.keys(first).filter((key) => !["level", "time", "pid", "hostname", "method", "path", "reqId"].includes(key)).sort(),
    ["blocked", "browser", "directive", "disposition", "host", "line", "msg", "os", "page", "source", "status"], "nothing else from the report or the request is logged");
  assert.ok(violations.slice(1).every((record) => record.directive === "img-src" && record.page === "/hot" && record.blocked === "https://ads.example/1.png"));
  assert.ok(!result.stdout.includes("private-query"));
});

test("a Content-Security-Policy report names the page's host and the kind of browser that sent it, never the user agent", () => {
  const script = `
    import assert from "node:assert/strict";
    import { buildApp } from ${JSON.stringify(new URL("../apps/api/src/app.ts", import.meta.url).href)};
    const app = await buildApp();
    const send = (ip, userAgent, documentUri) => app.inject({ method: "POST", url: "/api/site/csp-report",
      headers: { "content-type": "application/csp-report", "x-real-ip": ip, "user-agent": userAgent },
      payload: JSON.stringify({ "csp-report": { "document-uri": documentUri, "effective-directive": "script-src", "blocked-uri": "eval", "line-number": 85 } }) });
    // A page carried by a translator's host in an app's built-in browser, then in a desktop app's, a crawler's on the site's own page, and a report with no page.
    assert.equal((await send("203.0.113.7", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.44(0x18002c2f) NetType/WIFI Language/zh_CN", "https://www-autohot-tech.translate.goog/?_x_tr_sl=auto")).statusCode, 204);
    assert.equal((await send("203.0.113.8", "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 Lark/7.20.0 LarkLocale/zh_CN", "https://www.autohot.tech/hot")).statusCode, 204);
    assert.equal((await send("203.0.113.9", "Mozilla/5.0 (compatible; Bytespider; spider-feedback@example.com)", "https://www.autohot.tech/story/abc?page=2")).statusCode, 204);
    assert.equal((await send("203.0.113.10", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15", "")).statusCode, 204);
    await app.close();
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 15000,
    env: { ...process.env, DATABASE_URL: "postgres://127.0.0.1/aihot_logging_test", AIHOT_CREDENTIALS_DIR: "/nonexistent-test-credentials", LOG_LEVEL: "info" },
  });
  assert.equal(result.status, 0, result.stderr);
  const records = result.stdout.trim().split("\n").map((line) => JSON.parse(line)).filter((record) => record.msg === "csp.violation");
  assert.deepEqual(records.map((record) => [record.host, record.page, record.browser, record.os]), [
    ["www-autohot-tech.translate.goog", "/", "wechat", "ios"],
    ["www.autohot.tech", "/hot", "feishu", "android"],
    ["www.autohot.tech", "/story/abc", "bot", "other"],
    [undefined, undefined, "safari", "macos"],
  ]);
  for (const part of ["MicroMessenger", "Bytespider", "spider-feedback", "AppleWebKit", "_x_tr_sl"]) assert.ok(!result.stdout.includes(part), part);
});
