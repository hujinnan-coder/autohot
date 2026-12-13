import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import Fastify from "fastify";
import { ADMIN } from "@aihot/site";
import { previewPrincipal } from "@aihot/backend/admin/preview";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { sha256 } from "@aihot/backend/lib/ids";
import { endSession, passwordLogin, SESSION_COOKIE, sessionPrincipal } from "@aihot/backend/admin/auth";
import { adminHandler, registerAdminAuth, resetLoginAttemptsForTest } from "../apps/api/src/routes/admin-auth.ts";

const T = tag();
const PASSWORD_A = `test-password-a-${T}`;
const PASSWORD_B = `test-password-b-${T}`;
const SECRET_A = `test-session-secret-a-${T}`;
const SECRET_B = `test-session-secret-b-${T}`;
const original = { password: config.adminPassword, dev: config.devAdmin, environment: config.environmentName, siteUrl: config.siteUrl };
const envKeys = ["SESSION_SECRET"];
const oldEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
// Production trusts its proxy, so req.protocol reads X-Forwarded-Proto.
const app = Fastify({ logger: false, trustProxy: true });
registerAdminAuth(app);
app.get("/session-me", adminHandler(async (_req, _reply, admin) => admin));
let writes = 0;
app.post("/api/admin/session-test", adminHandler(async () => ({ writes: ++writes })));
let base = "";
const realFetch = globalThis.fetch;
const cookie = (token: string) => `${SESSION_COOKIE}=${token}`;
async function password(password = PASSWORD_A) {
  return (await passwordLogin(password, "/admin", "synthetic-agent")).token;
}
async function request(path: string, token: string, csrf?: string) {
  return realFetch(`${base}${path}`, { method: csrf === undefined ? "GET" : "POST",
    headers: { cookie: cookie(token), ...(csrf === undefined ? {} : { "x-csrf-token": csrf }) }, redirect: "manual" });
}
async function principal(token: string) {
  const response = await request("/session-me", token);
  assert.equal(response.status, 200);
  return await response.json() as { csrf: string; dev: boolean; name: string };
}
async function revoked(token: string, csrf = "old-csrf") {
  const before = writes;
  assert.equal((await request("/session-me", token)).status, 401);
  assert.equal((await request("/api/admin/session-test", token, csrf)).status, 401);
  assert.equal(writes, before);
  assert.equal(await sessionPrincipal(cookie(token)), null);
}
async function exists(token: string) {
  return (await sql`SELECT 1 FROM admin_sessions WHERE id_hash=${sha256(token)}`).length > 0;
}

before(async () => {
  base = await app.listen({ host: "127.0.0.1", port: 0 });
});
beforeEach(() => {
  resetLoginAttemptsForTest();
  config.adminPassword = PASSWORD_A;
  config.devAdmin = null;
  config.environmentName = "development";
  process.env.SESSION_SECRET = SECRET_A;
});
after(async () => {
  await app.close();
  config.adminPassword = original.password;
  config.devAdmin = original.dev; config.environmentName = original.environment; config.siteUrl = original.siteUrl;
  for (const [key, value] of oldEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await closeDb();
});

test("effective password replacement revokes old cookies at actual read/write/check guards", async () => {
  const token = await password();
  const me = await principal(token);
  assert.equal((await request("/api/admin/session-test", token, me.csrf)).status, 200);
  config.adminPassword = PASSWORD_B;
  const before = writes;
  assert.equal((await request("/api/admin/session-test", token, me.csrf)).status, 401, "the write guard itself observes credential revocation");
  assert.equal(writes, before);
  await revoked(token, me.csrf);
  assert.equal(await exists(token), false);
  const fresh = await password(PASSWORD_B);
  await principal(fresh);
  await assert.rejects(passwordLogin(PASSWORD_A, "/admin", undefined));
  config.adminPassword = PASSWORD_A;
  await revoked(token, me.csrf);
});

for (const next of [null, "short"]) test(`password ${next === null ? "removal" : "invalid-short config"} revokes existing sessions`, async () => {
  const token = await password();
  config.adminPassword = next;
  await revoked(token);
  assert.equal(await exists(token), false);
});

test("unchanged sessions preserve CSRF, and neither the password nor the token is stored", async () => {
  const token = await password();
  const me = await principal(token);
  assert.equal((await principal(token)).csrf, me.csrf);
  assert.equal((await request("/api/admin/session-test", token, "wrong")).status, 403);
  assert.equal((await request("/api/admin/session-test", token, me.csrf)).status, 200);
  const rows = await sql`SELECT * FROM admin_sessions`;
  assert.ok(rows.length > 0 && !JSON.stringify(rows).includes(PASSWORD_A) && !JSON.stringify(rows).includes(token));
});

for (const next of [SECRET_B, ""]) test(`session-secret ${next ? "rotation" : "removal"} revokes password sessions`, async () => {
  const token = await password();
  process.env.SESSION_SECRET = next;
  await revoked(token);
});

test("password sessions grant preview with their audit actor only on a site with admin pages", async () => {
  const token = await password();
  const admin = await sessionPrincipal(cookie(token));
  const response = await request("/api/admin/preview", token);
  if (!ADMIN) {
    // Nobody signs in as admin here: a leftover session must not stand in for the preview list.
    assert.equal(await previewPrincipal(cookie(token)), null);
    assert.equal(response.status, 401);
    return;
  }
  assert.deepEqual(await previewPrincipal(cookie(token)), { name: admin!.name, actor: `admin:${admin!.userId}` });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { name: admin!.name });
});

test("legacy unbound sessions fail closed and are deleted", async () => {
  const valid = await password();
  const [user] = await sql<{ user_id: number }[]>`SELECT user_id FROM admin_sessions WHERE id_hash=${sha256(valid)}`;
  const token = randomBytes(32).toString("base64url");
  await sql`INSERT INTO admin_sessions(id_hash,user_id,csrf_token,expires_at) VALUES(${sha256(token)},${user!.user_id},'legacy-csrf',now()+interval '1 day')`;
  await revoked(token, "legacy-csrf");
  assert.equal(await exists(token), false);
  await principal(valid);
});

test("malformed bindings fail closed", async () => {
  for (const binding of [null, "not-a-binding", "0".repeat(64)]) {
    const token = await password();
    await sql`UPDATE admin_sessions SET auth_binding=${binding} WHERE id_hash=${sha256(token)}`;
    await revoked(token); assert.equal(await exists(token), false);
  }
});

test("expiry, unknown token, logout isolation and explicit development mode retain their guards", async () => {
  const one = await password(); const two = await password();
  await endSession(cookie(one)); await revoked(one); await principal(two);
  await sql`UPDATE admin_sessions SET expires_at=now()-interval '1 second' WHERE id_hash=${sha256(two)}`;
  await revoked(two); await revoked("unknown-test-token");
  config.devAdmin = { displayName: "Synthetic developer" };
  assert.equal((await sessionPrincipal(undefined))!.dev, true);
  config.environmentName = "production";
  assert.equal(await sessionPrincipal(undefined), null);
});

test("the session cookie is Secure only when the request itself is HTTPS, whatever SITE_URL says", { skip: !ADMIN }, async () => {
  config.siteUrl = "https://example.test";
  const sessionCookie = async (path: string, headers: Record<string, string>) => {
    const res = await realFetch(`${base}${path}`, { method: "POST", redirect: "manual", body: `password=${encodeURIComponent(PASSWORD_A)}`,
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers } });
    assert.equal(res.status, 303);
    return res.headers.getSetCookie().find((line) => line.startsWith(`${SESSION_COOKIE}=`))!;
  };
  // A browser drops a Secure cookie on a plain-HTTP page (a LAN address, a published container port).
  assert.doesNotMatch(await sessionCookie("/api/auth/password", {}), /;\s*Secure\b/);
  assert.match(await sessionCookie("/api/auth/password", { "x-forwarded-proto": "https" }), /;\s*Secure\b/);
  assert.doesNotMatch(await sessionCookie("/api/auth/logout", {}), /;\s*Secure\b/);
  assert.match(await sessionCookie("/api/auth/logout", { "x-forwarded-proto": "https" }), /;\s*Secure\b/);
});

async function passwordAttempt(password: string, ip = "192.0.2.1", ipHeader: "x-forwarded-for" | "x-real-ip" = "x-forwarded-for") {
  const res = await app.inject({
    method: "POST", url: "/api/auth/password",
    headers: { "content-type": "application/x-www-form-urlencoded", [ipHeader]: ip },
    payload: new URLSearchParams({ password, return: "/admin" }).toString(),
  });
  assert.equal(res.statusCode, 303);
  const error = new URL(String(res.headers.location), "https://example.test").searchParams.get("error");
  if (!error) assert.match(String(res.headers["set-cookie"]), new RegExp(`^${SESSION_COOKIE}=`));
  return error;
}

test("twenty successful password logins do not hit the per-IP limit", { skip: !ADMIN }, async () => {
  for (let i = 0; i < 20; i++) assert.equal(await passwordAttempt(PASSWORD_A), null);
});

test("the eleventh attempt from an IP is rejected, and rejections do not extend the window", { skip: !ADMIN }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (let i = 0; i < 10; i++) assert.equal(await passwordAttempt("wrong"), "wrong");
  assert.equal(await passwordAttempt(PASSWORD_A), "too-many");
  for (let i = 0; i < 10; i++) {
    t.mock.timers.tick(60_000);
    assert.equal(await passwordAttempt("wrong"), "too-many");
  }
  t.mock.timers.tick(5 * 60_000);
  assert.equal(await passwordAttempt(PASSWORD_A), null);
});

test("a successful password login clears earlier failures from that IP", { skip: !ADMIN }, async () => {
  for (let i = 0; i < 9; i++) assert.equal(await passwordAttempt("wrong"), "wrong");
  assert.equal(await passwordAttempt(PASSWORD_A), null);
  for (let i = 0; i < 10; i++) assert.equal(await passwordAttempt("wrong"), "wrong");
  assert.equal(await passwordAttempt(PASSWORD_A), "too-many");
});

test("failures from a hundred separate IPs do not lock out the admin", { skip: !ADMIN }, async () => {
  for (let i = 1; i <= 100; i++) assert.equal(await passwordAttempt("wrong", `198.51.100.${i}`), "wrong");
  assert.equal(await passwordAttempt(PASSWORD_A, "198.51.100.1"), null);
});

test("the password limit is isolated by the web proxy's single X-Real-IP", { skip: !ADMIN }, async () => {
  const first = "192.0.2.1";
  const second = "192.0.2.2";
  for (const ip of [first, second]) {
    for (let i = 0; i < 6; i++) assert.equal(await passwordAttempt("wrong", ip, "x-real-ip"), "wrong");
  }
  for (let i = 0; i < 4; i++) assert.equal(await passwordAttempt("wrong", first, "x-real-ip"), "wrong");
  assert.equal(await passwordAttempt(PASSWORD_A, first, "x-real-ip"), "too-many");
  assert.equal(await passwordAttempt(PASSWORD_A, second, "x-real-ip"), null);
});

test("through the web server, the sign-in limit counts the address the web decided in each deployment, and only the proxy's HTTPS makes the cookie Secure", { skip: !ADMIN }, async () => {
  const { startWebServer } = await import("../apps/web/tests/web-server.ts");
  const signIn = async (origin: string, password: string, headers: Record<string, string>) => {
    const res = await realFetch(`${origin}/api/auth/password`, { method: "POST", redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams({ password, return: "/admin" }).toString() });
    assert.equal(res.status, 303);
    const cookie = res.headers.getSetCookie().find((line) => line.startsWith(`${SESSION_COOKIE}=`));
    return { error: new URL(res.headers.get("location")!, "https://example.test").searchParams.get("error"), cookie };
  };
  const deployed = async (env: NodeJS.ProcessEnv) => {
    const api = Fastify({ logger: false, trustProxy: true });
    registerAdminAuth(api);
    await api.ready();
    const web = await startWebServer(api.server, env);
    return { origin: web.origin, close: async () => { await api.close(); await web.stop(); } };
  };

  // No trusted proxy in front: the connection's own address is counted, whatever address the visitor claims.
  const direct = await deployed({ TRUST_PROXY: "false" });
  try {
    const signedIn = await signIn(direct.origin, PASSWORD_A, { "x-forwarded-for": "203.0.113.1" });
    assert.equal(signedIn.error, null);
    assert.doesNotMatch(signedIn.cookie ?? "", /;\s*Secure\b/, "a plain-HTTP entry keeps its session cookie");
    for (let i = 1; i <= 10; i++) assert.equal((await signIn(direct.origin, "wrong", { "x-forwarded-for": `198.51.100.${i}` })).error, "wrong");
    assert.equal((await signIn(direct.origin, PASSWORD_A, { "x-forwarded-for": "198.51.100.200" })).error, "too-many", "a claimed address is not a fresh allowance");
  } finally {
    await direct.close();
  }

  // TRUST_PROXY on with the port published to everyone, no proxy named and no key: the visitor reaching the
  // web server itself is still the address on their own connection.
  resetLoginAttemptsForTest();
  const published = await deployed({ TRUST_PROXY: "true", TRUSTED_PROXIES: "192.0.2.0/24" });
  try {
    for (let i = 1; i <= 10; i++) assert.equal((await signIn(published.origin, "wrong", { "x-forwarded-for": `198.51.100.${i}` })).error, "wrong");
    assert.equal((await signIn(published.origin, PASSWORD_A, { "x-forwarded-for": "198.51.100.200" })).error, "too-many", "a claimed address is not a fresh allowance");
  } finally {
    await published.close();
  }

  // Behind a proxy on this machine (the list left unset is the loopback): each address it names has an allowance of its own.
  resetLoginAttemptsForTest();
  const local = await deployed({ TRUST_PROXY: "true" });
  try {
    for (const visitor of ["203.0.113.17", "203.0.113.18"]) {
      for (let i = 0; i < 6; i++) assert.equal((await signIn(local.origin, "wrong", { "x-forwarded-for": visitor })).error, "wrong");
    }
    for (let i = 0; i < 4; i++) assert.equal((await signIn(local.origin, "wrong", { "x-forwarded-for": "203.0.113.17" })).error, "wrong");
    assert.equal((await signIn(local.origin, PASSWORD_A, { "x-forwarded-for": "203.0.113.17" })).error, "too-many");
    assert.equal((await signIn(local.origin, PASSWORD_A, { "x-forwarded-for": "203.0.113.18" })).error, null);
  } finally {
    await local.close();
  }

  // Behind the trusted proxy (here the CDN's key): the address it names is counted, never the visitor's own claim.
  const proxied = await deployed({ TRUST_PROXY: "true", ORIGIN_PULL_SECRET: "pull-key" });
  try {
    const denied = await realFetch(`${proxied.origin}/api/health`, { headers: { "x-forwarded-for": "203.0.113.7" } });
    assert.equal(denied.status, 403, "without the key nothing reaches the api");
    const through = (visitor: string, password: string, https = false) => signIn(proxied.origin, password,
      { "x-origin-pull": "pull-key", "x-forwarded-for": `198.51.100.9, ${visitor}`, ...(https ? { "x-forwarded-proto": "https" } : {}) });
    for (const visitor of ["203.0.113.7", "203.0.113.8"]) {
      for (let i = 0; i < 6; i++) assert.equal((await through(visitor, "wrong")).error, "wrong");
    }
    for (let i = 0; i < 4; i++) assert.equal((await through("203.0.113.7", "wrong")).error, "wrong");
    assert.equal((await through("203.0.113.7", PASSWORD_A)).error, "too-many");
    const secure = await through("203.0.113.8", PASSWORD_A, true);
    assert.equal(secure.error, null);
    assert.match(secure.cookie ?? "", /;\s*Secure\b/, "the proxy saw HTTPS, so the cookie is Secure");
    const plain = await through("203.0.113.9", PASSWORD_A);
    assert.equal(plain.error, null);
    assert.doesNotMatch(plain.cookie ?? "", /;\s*Secure\b/);
  } finally {
    await proxied.close();
  }
});
