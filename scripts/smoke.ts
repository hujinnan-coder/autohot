// Opens the site's main pages and machine exits and checks each answers: the whole-site check after a
// deploy, and CI's check of the built site on an empty database.
//   node scripts/smoke.ts [--base http://localhost:3000]
import { readdirSync, readFileSync } from "node:fs";
import { SITE } from "@aihot/site";

const at = process.argv.indexOf("--base");
const base = (at > 0 ? process.argv[at + 1] : process.env.SITE_URL) ?? "http://localhost:3000";
// A web server that a CDN fetches directly answers only the requests that carry its key (ORIGIN_PULL_SECRET).
// The key goes to this machine alone, and never through a proxy: anywhere else is reached through the CDN,
// which adds it there itself, and under Node's environment proxy even a loopback address may be handed to one.
const LOCAL_BASE = /^https?:\/\/(?:127\.0\.0\.1|\[::1\]|localhost)(?::\d+)?\/?$/i;
const PULL_HEADERS: Record<string, string> = process.env.ORIGIN_PULL_SECRET && LOCAL_BASE.test(base) && !process.env.NODE_USE_ENV_PROXY
  ? { "X-Origin-Pull": process.env.ORIGIN_PULL_SECRET } : {};

const PAGES = ["/", "/all", "/hot", "/daily", "/daily/archive", "/topics", "/tools", "/starred", "/about", "/changelog", "/feedback", "/terms", "/privacy", "/admin/login"];
const MACHINE: Array<[path: string, type: RegExp]> = [
  ["/api/health", /json/],
  ["/api/v1/items", /json/],
  ["/api/v1/hot-topics", /json/],
  ["/api/v1/selected/snapshot", /json/],
  ["/feed.xml", /xml/],
  ["/feed/all.xml", /xml/],
  ["/llms.txt", /text\/plain/],
  ["/robots.txt", /text\/plain/],
  ["/sitemap.xml", /xml/],
  ["/sitemaps/pages.xml", /xml/],
  ["/manifest.webmanifest", /manifest/],
  ["/openapi-v1.json", /json/],
  ["/og/site.png", /image\/png/],
  ["/icon.png", /image\/png/],
  ["/favicon.ico", /icon/],
];

let failed = 0;
async function check(path: string, expect: (res: Response, body: string) => string | null, status = 200) {
  try {
    const res = await fetch(base + path, { redirect: "manual", headers: PULL_HEADERS, signal: AbortSignal.timeout(30_000) });
    // Preserve a leading BOM: ownership verification requires the exact text.
    const body = res.headers.get("content-type")?.startsWith("image/") ? "" : Buffer.from(await res.arrayBuffer()).toString("utf8");
    const problem = res.status !== status ? `HTTP ${res.status}, expected ${status}`
      : status === 200 && /\/purchase-tax\b/i.test(body) ? "发现已下线的购车计算器链接"
      : expect(res, body);
    console.log(`${problem ? "✗" : "✓"} ${path}${problem ? `  ${problem}` : ""}`);
    if (problem) failed += 1;
  } catch (error) {
    console.log(`✗ ${path}  ${String(error)}`);
    failed += 1;
  }
}

// Pages write the name as HTML text: a name such as "MyF&B" appears as "MyF&amp;B".
const htmlName = SITE.name.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
// /daily is the newest issue's way in: with an issue it sends the reader on (301 to /daily/<date>), without
// one it answers with its empty page. The issue it names is checked in its place.
const entry = await fetch(`${base}/daily`, { redirect: "manual", headers: PULL_HEADERS, signal: AbortSignal.timeout(30_000) }).catch(() => null);
const newest = entry?.status === 301 ? entry.headers.get("location") : null;
if (newest?.startsWith("/daily/")) PAGES[PAGES.indexOf("/daily")] = newest;
for (const path of PAGES) await check(path, (_res, body) => (body.includes(SITE.name) || body.includes(htmlName) ? null : `the page does not name ${SITE.name}`));
for (const [path, type] of MACHINE) await check(path, (res) => (type.test(res.headers.get("content-type") ?? "") ? null : `content-type ${res.headers.get("content-type")}`));
// A new API image can lose an installed ownership proof while all ordinary pages still work.
const publicDir = new URL("./public/", import.meta.resolve("@aihot/site"));
for (const file of readdirSync(publicDir, { withFileTypes: true })) {
  if (!file.isFile() || !/^[0-9a-f]{32}\.txt$/.test(file.name)) continue;
  const expected = readFileSync(new URL(file.name, publicDir), "utf8");
  await check(`/${file.name}`, (res, body) => {
    if (!res.headers.get("content-type")?.startsWith("text/plain")) return "expected text/plain";
    return body === expected ? null : "ownership verification text differs";
  });
}
for (const path of [
  "/purchase-tax", "/purchase-tax/", "/purchase-tax?price=339000", "/purchase-tax.data",
  "/assets/purchase-tax-BAmAlhTk.js", "/assets/purchase-tax-D-b4-E_o.js", "/assets/purchase-tax-DnbeWxKB.js",
]) await check(path, () => null, 404);
// /agent、/more 只给管理员（站长 2026-12-12、12-13）：匿名访问送去登录页，不再回答页面。
for (const path of ["/agent", "/more"]) {
  const gate = await fetch(`${base}${path}`, { redirect: "manual", headers: PULL_HEADERS, signal: AbortSignal.timeout(30_000) }).catch(() => null);
  const location = gate?.headers.get("location") ?? "";
  const ok = gate?.status === 302 && location.startsWith("/api/auth/login?return=");
  console.log(`${ok ? "✓" : "✗"} ${path}（匿名送去登录）${ok ? "" : `  HTTP ${gate?.status} ${location.slice(0, 120)}`}`);
  if (!ok) failed += 1;
}
// MCP: the handshake answers with the site's server name. Not followed: a redirect would carry the key on.
const mcp = await fetch(`${base}/api/mcp`, {
  method: "POST",
  redirect: "manual",
  headers: { ...PULL_HEADERS, "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } } }),
}).then((r) => r.text()).catch((e) => String(e));
const mcpOk = mcp.includes(`"name":"${SITE.mcpPrefix}"`);
console.log(`${mcpOk ? "✓" : "✗"} /api/mcp initialize${mcpOk ? "" : `  ${mcp.slice(0, 200)}`}`);
if (!mcpOk) failed += 1;

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
