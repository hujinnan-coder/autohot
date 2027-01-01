// Production web server: built client assets, the shared redirect table and SSR. Api-owned paths are
// proxied to the api process, so one port serves the whole site; a reverse proxy in front may also send
// them to the api directly.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";
import { createRequestListener } from "@react-router/node";
import { RouterContextProvider, type ServerBuild } from "react-router";
import { isApiOwned, isPrivatePage, markdownAlternatePath, resolveHostRedirect, resolveRedirect, type RedirectDecision } from "@aihot/contracts/http-policy";
import { READER_PAGE_HEADERS, READER_PRIVATE_HEADERS } from "@aihot/contracts/reader";
import { BROWSER_MAX_SECONDS, READER_WALL_ENABLED } from "./app/lib/api.server.ts";
import { proxyToApi } from "./app/lib/api-proxy.server.ts";
import { responseEncoding } from "./app/lib/encoding.server.ts";
import { logError } from "./app/lib/errors.server.ts";
import { isTrustedProxy, normalizeAddress, parseTrustedProxies } from "./app/lib/proxy-trust.server.ts";
import { checkReaderPage, READER_ACCESS } from "./app/lib/reader-wall.server.ts";
import { trackBotRequest } from "./app/lib/bot-stats.server.ts";
import { SITE } from "@aihot/site";
import type { ReaderPageAccess } from "./app/lib/reader-wall.ts";

const PORT = Number(process.env.WEB_PORT || 3000);
const HOST = process.env.WEB_HOST || "127.0.0.1";
/**
 * Whether a reverse proxy in front (Caddy, nginx, a CDN) records the visitor in X-Forwarded-For. Without one
 * the header is never believed: a visitor could name any address and slip past the api's per-visitor
 * limits (sign-in attempts, feedback).
 */
const TRUST_PROXY = process.env.TRUST_PROXY === "true";
/**
 * The addresses a reverse proxy connects from (TRUSTED_PROXIES: addresses or CIDR blocks; unset: this
 * machine's own loopback). With TRUST_PROXY on, X-Forwarded-For is read for a connection from one of them
 * only. A connection from anywhere else is a visitor reaching this port itself: its address is the one on
 * the connection, whatever the visitor brought, so publishing the port to everyone no longer lets a
 * visitor choose an address (docs/deploy.md,「Web 端口谁能连」).
 */
const TRUSTED_PROXIES = parseTrustedProxies(process.env.TRUSTED_PROXIES);
/**
 * A CDN that fetches this port itself is told from everyone else by a key it sends in X-Origin-Pull
 * (ORIGIN_PULL_SECRET, the same value in the CDN's origin request headers). When the secret is set, a request
 * without it gets nothing but the alias redirect: 403 for pages, files and the api. A request that carries
 * it is the CDN's wherever it connects from: X-Forwarded-For is read for it even when its address is not in
 * TRUSTED_PROXIES. Unset, nothing is checked.
 */
const ORIGIN_PULL_SECRET = process.env.ORIGIN_PULL_SECRET ?? "";
const ENCODED_DIR = path.resolve(import.meta.dirname, "build/encoded");
const CLIENT_DIR = path.resolve(import.meta.dirname, "build/client");

const TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".ico": "image/x-icon",
  ".map": "application/json",
};

// A file URL, not a path: on Windows import() reads "C:\..." as a URL with the scheme "c:".
const build: ServerBuild = await import(pathToFileURL(path.resolve(import.meta.dirname, "build/server/index.js")).href);
// Keep an empty result for pages without a loader. A tab opened before a page lost its loader still asks
// for that result, and its router rejects a missing one before React's release recovery can run; an empty
// one reaches the component instead. The client manifest declares no loader, so current documents make no
// such request. A tab updates only when its reader reloads it, so no date says when the last old one is
// gone: remove this once such requests stop arriving.
const routes = Object.fromEntries(Object.entries(build.routes).map(([id, route]) => [id,
  route?.module.default && !route.module.loader ? { ...route, module: { ...route.module, loader: () => null } } : route,
]));
const readerAccess = new AsyncLocalStorage<ReaderPageAccess>();
const ssr = createRequestListener({
  build: { ...build, routes }, mode: "production",
  getLoadContext: () => Object.assign(new RouterContextProvider(), { [READER_ACCESS]: readerAccess.getStore() }),
});

class BadRequest extends Error {}

/** Hashed build assets are immutable; anything else from the client build gets a short cache. */
async function serveStatic(pathname: string, req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): Promise<boolean> {
  if (pathname.includes("..") || pathname.endsWith("/")) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new BadRequest("malformed percent-encoding");
  }
  if (decoded.includes("\0") || decoded.includes("\\") || decoded.split("/").includes("..")) return false;
  // React Router's navigation requests always go to loaders. Avoid a failed stat on every visit.
  if (decoded.endsWith(".data")) return false;
  const file = path.join(CLIENT_DIR, decoded);
  if (!file.startsWith(CLIENT_DIR + path.sep)) return false;
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return false;
  const immutable = pathname.startsWith("/assets/");
  let selected = file;
  let bytes = info.size;
  if (immutable && info.size >= 1024 && /^\/assets\/[\w.-]+\.(js|css|svg)$/.test(decoded)) {
    res.setHeader("Vary", "Accept-Encoding");
    const encoding = responseEncoding(req.headers["accept-encoding"]);
    if (encoding) {
      const encoded = path.join(ENCODED_DIR, path.basename(file) + "." + encoding);
      const variant = await stat(encoded).catch(() => null);
      if (variant?.isFile()) {
        selected = encoded;
        bytes = variant.size;
        res.setHeader("Content-Encoding", encoding);
      }
    }
  }
  res.writeHead(200, {
    "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream",
    "Content-Length": bytes,
    "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  });
  if (req.method === "HEAD") res.end();
  else await pipeline(createReadStream(selected), res);
  return true;
}

const SECURITY_HEADERS = {
  "X-Frame-Options": "SAMEORIGIN",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

// One bad request must never take the process down: answer it and keep serving.
const server = createServer((req, res) => {
  // Match Caddy for every response when the web server is reached directly.
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) if (!res.hasHeader(name)) res.setHeader(name, value);
  handle(req, res).catch((error: unknown) => {
    const bad = error instanceof BadRequest || error instanceof URIError;
    if (!bad) logError(error, { msg: "web request failed", method: req.method, path: (req.url ?? "").split("?")[0]!.slice(0, 200) });
    if (res.headersSent) return res.destroy();
    res.writeHead(bad ? 400 : 500, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store",
      ...(READER_WALL_ENABLED ? READER_PRIVATE_HEADERS : {}) });
    res.end(bad ? "Bad request" : "Internal error");
  });
});

/** Both sides are hashed first, so the comparison's time does not depend on how much of the key was right. */
function carriesOriginPull(header: string | string[] | undefined): boolean {
  if (!ORIGIN_PULL_SECRET) return true;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(Array.isArray(header) ? header.join(",") : (header ?? "")), digest(ORIGIN_PULL_SECRET));
}

function pageUrl(target: string): URL {
  // An origin-form target is a path even when it starts with //, not a new URL authority.
  return new URL(target.startsWith("/") ? `http://web.local${target}` : target, "http://web.local");
}

function redirectResponse(res: import("node:http").ServerResponse, decision: RedirectDecision, readerWall = false) {
  for (const [k, v] of Object.entries(decision.headers)) res.setHeader(k, v);
  if (readerWall) for (const [k, v] of Object.entries(READER_PRIVATE_HEADERS)) res.setHeader(k, v);
  if (decision.location) res.setHeader("Location", decision.location);
  res.statusCode = decision.status;
  return res.end(decision.location ? undefined : decision.status === 410 ? "Gone" : "Not found");
}

function mergeVary(current: unknown, token: string): string {
  const parts = (Array.isArray(current) ? current.join(",") : String(current ?? "")).split(",").map((s) => s.trim()).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === token.toLowerCase())) parts.push(token);
  return parts.join(", ");
}

function ifNoneMatchMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const bare = etag.replace(/^W\//, "");
  return (Array.isArray(header) ? header.join(",") : header).split(",").some((tag) => tag.trim() === "*" || tag.trim().replace(/^W\//, "") === bare);
}

function bodyBuffer(chunk: unknown, encoding: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === "string") return Buffer.from(chunk, typeof encoding === "string" ? (encoding as BufferEncoding) : undefined);
  return Buffer.from(chunk as Uint8Array);
}

// Encoded bodies of unchanged public pages are reused across CDN edge refills instead of compressed per request.
const encodedBodies = new Map<string, Buffer>();
function encodedBody(etag: string, kind: "br" | "gzip", body: Buffer): Buffer {
  const key = `${etag}:${kind}`;
  const hit = encodedBodies.get(key);
  if (hit) return hit;
  const out = kind === "br" ? brotliCompressSync(body, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } }) : gzipSync(body, { level: 6 });
  if (encodedBodies.size >= 64) encodedBodies.delete(encodedBodies.keys().next().value!);
  encodedBodies.set(key, out);
  return out;
}

/**
 * The one writer of page response headers: a route only says how long shared caches may keep it (cachedPage, edgeTtl).
 * Public navigation returns all matched loaders, so `_routes` never changes a cached answer.
 * A public 200 body is buffered so unchanged refills answer 304 and encoded pulls cross the origin link compressed.
 */
function pageResponse(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
  const url = pageUrl(req.url ?? "/");
  const pathname = decodeURIComponent(url.pathname).replace(/\.data$/, "");
  // navigationMiddleware skips .data requests, yet loaders such as /more render admin-specific data when
  // a session cookie is present: never let an admin-cookie read be shared-cached or given a public ETag.
  const adminCookie = /(?:^|;\s*)aihot_admin=/.test(String(req.headers.cookie ?? ""));
  const publicRead = !READER_WALL_ENABLED && !adminCookie && (req.method === "GET" || req.method === "HEAD") && !isPrivatePage(pathname);
  if (publicRead && url.pathname.endsWith(".data")) {
    url.searchParams.delete("_routes");
    req.url = url.pathname + url.search;
  }

  // React Router uses the same route headers for HTML and single-fetch data. Apply the final
  // status here: a route's successful cache policy must never cache its error or action result.
  const realWriteHead = res.writeHead.bind(res);
  const realWrite = res.write.bind(res);
  const realEnd = res.end.bind(res);
  let headStatus = res.statusCode;
  let headMessage: string | undefined;
  const chunks: Buffer[] = [];
  const restore = () => {
    res.writeHead = realWriteHead;
    res.write = realWrite;
    res.end = realEnd;
  };
  res.once("close", restore);

  res.writeHead = ((status: number, messageOrHeaders?: string | import("node:http").OutgoingHttpHeaders, headers?: import("node:http").OutgoingHttpHeaders) => {
    const outgoing = typeof messageOrHeaders === "string" ? headers : messageOrHeaders;
    for (const [name, value] of Object.entries(outgoing ?? {})) if (value !== undefined) res.setHeader(name, value);
    headStatus = status;
    res.statusCode = status;
    headMessage = typeof messageOrHeaders === "string" ? messageOrHeaders : undefined;
    // Download managers can treat prefetched .data with the unknown text/x-script type as a file.
    // Turbo-stream is text decoded from the response body; its client does not depend on the MIME.
    if (url.pathname.endsWith(".data") && res.getHeader("Content-Type") === "text/x-script") {
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
    }
    // Loader data can be requested directly. Preserve stricter robots directives from private routes.
    if (url.pathname.endsWith(".data") && !res.hasHeader("X-Robots-Tag")) res.setHeader("X-Robots-Tag", "noindex");
    const cc = String(res.getHeader("Cache-Control") ?? "");
    if (!publicRead || status !== 200 || res.hasHeader("Set-Cookie") || !cc || /(?:private|no-store)/i.test(cc)) {
      res.removeHeader("Expires");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Accel-Expires", "0");
    } else {
      const now = new Date();
      const nowSeconds = Math.floor(now.getTime() / 1000);
      const sharedSeconds = Number(cc.match(/(?:^|,)\s*s-maxage=(\d+)/i)?.[1] ?? 0);
      const expires = String(res.getHeader("X-Accel-Expires") ?? `@${nowSeconds + sharedSeconds}`);
      // A sibling loader may have delayed this response after the selected loader set its TTL.
      const seconds = /(?:^|,)\s*no-cache(?:,|$)/i.test(cc) || expires === "0" ? 0
        : Math.max(0, Math.min(sharedSeconds, Number(expires.slice(1)) - nowSeconds));
      res.setHeader("Date", now.toUTCString());
      res.setHeader("X-Accel-Expires", seconds > 0 ? expires : "0");
      // Reuse intent-prefetched data in the browser within the same shared-cache deadline (capped).
      // Never serve it beyond that deadline, including while revalidating or on an error.
      res.setHeader("Cache-Control", seconds > 0
        ? `public, max-age=${Math.min(seconds, BROWSER_MAX_SECONDS)}, s-maxage=${seconds}, must-revalidate`
        : "no-cache");
    }
    // Standard RFC 8288 alternate link for agent fetchers that read headers without parsing a large HTML document.
    // Only HTML 200 pages (never .data payloads or admin/private pages, which fail publicRead above).
    if (status === 200 && publicRead && !url.pathname.endsWith(".data")) {
      const mdPath = markdownAlternatePath(url.pathname);
      if (mdPath) {
        const base = (process.env.SITE_URL || SITE.defaultUrl).replace(/\/+$/, "");
        const link = `<${base}${mdPath}>; rel="alternate"; type="text/markdown"`;
        const prev = res.getHeader("Link");
        res.setHeader("Link", [...(prev === undefined ? [] : (Array.isArray(prev) ? prev : [prev]).map(String)), link]);
      }
    }
    return res;
  }) as typeof res.writeHead;

  res.write = ((chunk: unknown, encodingOrCallback?: unknown, callback?: unknown) => {
    if (chunk != null) chunks.push(bodyBuffer(chunk, encodingOrCallback));
    const cb = typeof encodingOrCallback === "function" ? encodingOrCallback : typeof callback === "function" ? callback : undefined;
    (cb as (() => void) | undefined)?.();
    // Buffered: never report backpressure without emitting a later drain.
    return true;
  }) as typeof res.write;

  res.end = ((chunk?: unknown, encodingOrCallback?: unknown, callback?: unknown) => {
    if (chunk != null) chunks.push(bodyBuffer(chunk, encodingOrCallback));
    const cb = typeof encodingOrCallback === "function" ? encodingOrCallback : typeof callback === "function" ? callback : undefined;
    restore();
    const body = Buffer.concat(chunks);
    const status = headStatus;
    const writeHeaders = () => (headMessage ? realWriteHead(status, headMessage) : realWriteHead(status));
    const isPublicOk = status === 200 && publicRead && String(res.getHeader("Cache-Control") ?? "").startsWith("public") && !res.hasHeader("Set-Cookie");
    if (req.method === "HEAD") {
      // sendResponse sends no body for HEAD and entry.server omits Content-Type: never stamp an ETag
      // or length from an empty buffer, and keep the same Vary as the GET document.
      if (isPublicOk) res.setHeader("Vary", mergeVary(res.getHeader("Vary"), "Accept-Encoding"));
      res.removeHeader("Content-Length");
      writeHeaders();
      const done = realEnd();
      (cb as (() => void) | undefined)?.();
      return done;
    }

    if (status === 200 || status === 304) res.removeHeader("Content-Length");
    if (isPublicOk) {
      const etag = `W/"ssr-${createHash("sha256").update(body).digest("hex")}"`;
      const type = String(res.getHeader("Content-Type") ?? "");
      const compressible = /^(?:text\/html|text\/plain|application\/json|text\/x-script)/i.test(type);
      if (compressible) res.setHeader("Vary", mergeVary(res.getHeader("Vary"), "Accept-Encoding"));
      res.setHeader("ETag", etag);
      if (ifNoneMatchMatches(req.headers["if-none-match"], etag)) {
        res.removeHeader("Content-Encoding");
        realWriteHead(304);
        const done = realEnd();
        (cb as (() => void) | undefined)?.();
        return done;
      }
      if (compressible) {
        const kind = body.length >= 1024 ? responseEncoding(Array.isArray(req.headers["accept-encoding"]) ? req.headers["accept-encoding"].join(",") : req.headers["accept-encoding"]) : null;
        if (kind) {
          const compressed = encodedBody(etag, kind, body);
          res.setHeader("Content-Encoding", kind);
          res.setHeader("Content-Length", compressed.length);
          writeHeaders();
          const done = realEnd(compressed);
          (cb as (() => void) | undefined)?.();
          return done;
        }
      }
    }
    res.setHeader("Content-Length", body.length);
    writeHeaders();
    const done = realEnd(status === 204 || status === 304 ? undefined : body);
    (cb as (() => void) | undefined)?.();
    return done;
  }) as typeof res.end;
}

async function handle(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
  const raw = req.url ?? "/";
  const qi = raw.indexOf("?");
  const pathname = qi >= 0 ? raw.slice(0, qi) : raw;
  const search = qi >= 0 ? raw.slice(qi) : "";

  // Under an alias of the site's address (its bare domain, site/site.ts), every path goes to the site's own address first.
  // Before the key: an alias may point at this machine rather than at the CDN, and this answer reads no address.
  const hop = resolveHostRedirect(String(req.headers["x-forwarded-host"] ?? req.headers.host ?? ""), raw, process.env.SITE_URL);
  if (hop) return redirectResponse(res, hop);

  // With a key set, only the CDN's own requests go on, and nothing else has been read from the request.
  if (!carriesOriginPull(req.headers["x-origin-pull"])) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Expires": "0" });
    return res.end("Forbidden");
  }

  trackBotRequest(req.method, pathname, req.headers["user-agent"]);

  const decision = resolveRedirect(pathname, search);
  const apiOwned = isApiOwned(pathname);
  if (decision && (!READER_WALL_ENABLED || apiOwned)) return redirectResponse(res, decision);
  if (apiOwned) {
    // The visitor's address, decided here: the one the proxy saw (the last X-Forwarded-For entry) when the
    // request came through one — a connection from an address in TRUSTED_PROXIES, or any request once the
    // origin pull key is set, since only the CDN's own get past it — and otherwise this connection's own.
    // Both headers carry only that.
    const peer = normalizeAddress(req.socket.remoteAddress ?? "");
    const throughProxy = TRUST_PROXY && (ORIGIN_PULL_SECRET !== "" || isTrustedProxy(TRUSTED_PROXIES, peer));
    const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").map((v) => v.trim()).filter(Boolean);
    const named = throughProxy && forwarded.length ? normalizeAddress(forwarded[forwarded.length - 1]!) : null;
    const client = named ?? peer ?? "";
    return proxyToApi(req, res, { "x-forwarded-for": client, "x-real-ip": client });
  }

  if (!decision && (req.method === "GET" || req.method === "HEAD") && pathname.includes(".") && (await serveStatic(pathname, req, res))) return;
  if (READER_WALL_ENABLED) {
    const url = pageUrl(raw);
    const access = await checkReaderPage(url, req.headers.cookie ?? "", req.method ?? "GET");
    if (access.redirect && !url.pathname.endsWith(".data")) {
      res.writeHead(302, { ...READER_PAGE_HEADERS, Location: access.redirect });
      return res.end();
    }
    if (decision && !access.redirect) return redirectResponse(res, decision, true);
    pageResponse(req, res);
    return readerAccess.run(access, () => ssr(req, res));
  }
  pageResponse(req, res);
  return ssr(req, res);
}

process.on("unhandledRejection", (reason) => {
  logError(reason, { msg: "unhandled rejection" });
});

server.keepAliveTimeout = 65_000;
server.listen(PORT, HOST, () => {
  const port = (server.address() as import("node:net").AddressInfo).port;
  // An ephemeral local site learns its canonical origin only after the listener owns the port.
  if (process.env.SITE_URL) {
    const site = new URL(process.env.SITE_URL);
    if (site.port === "0") { site.port = String(port); process.env.SITE_URL = site.origin; }
  }
  console.log(JSON.stringify({ level: "info", msg: "web started", port, pid: process.pid }));
});

// Leave room inside the web container's 20-second stop grace for the process to exit.
const SHUTDOWN_GRACE_MS = 8_000;
const shutdown = () => {
  const forced = setTimeout(() => {
    server.closeAllConnections();
    process.exit(0);
  }, SHUTDOWN_GRACE_MS);
  forced.unref();
  server.close(() => {
    clearTimeout(forced);
    process.exit(0);
  });
  server.closeIdleConnections();
};
// During an API handoff, CDN keep-alive sockets otherwise continue serving the old origin.
process.on("SIGUSR2", () => server.closeIdleConnections());
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
