// Server-side HTTP client for route loaders, and the cache lifetimes routes give their pages. The web
// process never touches the database; SSR reads the api over loopback with keep-alive, one or two
// requests per page.
import { createContext, data, redirect, type HeadersArgs } from "react-router";
import { READER_PRIVATE_HEADERS } from "@aihot/contracts/reader";
import { logError } from "./errors.server.ts";

// Document-only data stays out of navigation responses and serialized router state.
export const documentCover = createContext<string | null>(null);

/** Where the api listens (API_BASE_URL, set by the deployment); development uses the default. */
export const API_BASE_URL = process.env.API_BASE_URL || "http://127.0.0.1:3001";
export const READER_WALL_ENABLED = process.env.READER_WALL_ENABLED === "true";
const readerInternalToken = READER_WALL_ENABLED ? process.env.READER_INTERNAL_TOKEN?.trim() : undefined;
if (readerInternalToken && !/^[\x21-\x7e]+$/.test(readerInternalToken)) throw new Error("Invalid reader internal token format");

/** An api answer other than 2xx. A merged story answers 308 with the story it now lives in. */
export class ApiError extends Error {
  readonly status: number;
  readonly mergedInto: string | null;
  readonly requestId: string | null;
  constructor(status: number, mergedInto: string | null, requestId: string | null) {
    super(`api ${status}`);
    this.status = status;
    this.mergedInto = mergedInto;
    this.requestId = requestId;
  }
}

// One page normally makes one or two loopback calls. Retry after five seconds, within the api's
// 15-second health check interval.
const BREAKER_AFTER = 3;
const BREAKER_MS = 5_000;
let consecutiveFailures = 0;
let openUntil = 0;

const transportFailure = (error: unknown) =>
  !(error instanceof ApiError) && error instanceof Error
  && (error.name === "TimeoutError" || error.name === "AbortError" || error instanceof TypeError);

export async function apiGet<T>(path: string, init?: { signal?: AbortSignal; headers?: Record<string, string>; responseHeaders?: Headers }): Promise<T> {
  if (Date.now() < openUntil) throw new Error("api unreachable (circuit open)");
  try {
    const res = await fetch(`${API_BASE_URL}${path}`, {
      headers: { accept: "application/json", "x-aihot-ssr": "1", ...init?.headers,
        ...(readerInternalToken ? { "x-reader-internal": readerInternalToken } : {}) },
      redirect: "manual",
      signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { mergedInto?: string } | null;
      throw new ApiError(res.status, res.status === 308 ? (body?.mergedInto ?? null) : null, res.headers.get("X-Request-Id"));
    }
    res.headers.forEach((value, name) => {
      const target = init?.responseHeaders;
      if (!target) return;
      const prior = target.get(name);
      // A page backed by multiple responses can only be cached until the earliest deadline.
      if (name.toLowerCase() === "x-accel-expires" && (prior === "0" || value === "0")) {
        target.set(name, "0");
      } else if (name.toLowerCase() === "x-accel-expires" && prior?.startsWith("@") && value.startsWith("@")) {
        target.set(name, `@${Math.min(Number(prior.slice(1)), Number(value.slice(1)))}`);
      } else if (name.toLowerCase() !== "cache-control" || !/(?:no-cache|no-store)/i.test(prior ?? "")) {
        target.set(name, value);
      }
    });
    const value = (await res.json()) as T;
    consecutiveFailures = 0;
    return value;
  } catch (error) {
    if (error instanceof ApiError) consecutiveFailures = 0;
    if (init?.signal?.aborted) throw error;
    if (transportFailure(error)) {
      if (Date.now() < openUntil) throw error;
      if (++consecutiveFailures >= BREAKER_AFTER) {
        openUntil = Date.now() + BREAKER_MS;
        consecutiveFailures = 0;
        logError(error, { msg: "ssr api circuit open" });
        throw error;
      }
    }
    if (!(error instanceof ApiError) || error.status >= 500) {
      logError(error, { msg: "ssr api request failed", method: "GET", path,
        ...(error instanceof ApiError ? { status: error.status, upstreamRequestId: error.requestId } : {}),
      });
    }
    throw error;
  }
}

/** Feed redirects keep the existing query. Only a single source recognized by tracker.js may travel with it. */
export function redirectUrl(request: Request): URL {
  const url = new URL(request.url);
  const sources = url.searchParams.getAll("utm_source");
  if (sources.length && (sources.length !== 1 || !["glama", "github", "mcptry", "pages"].includes(sources[0]!)
    || request.headers.get("DNT") === "1" || request.headers.get("Sec-GPC") === "1")) {
    url.searchParams.delete("utm_source");
  }
  return url;
}

/** Only for the redirect Location. The page's own URL, API request and canonical links stay clean. */
export function withLandingSource(path: string, request: Request): string {
  const source = redirectUrl(request).searchParams.get("utm_source");
  return source ? `${path}${path.includes("?") ? "&" : "?"}utm_source=${source}` : path;
}

/**
 * Maps API failures to route responses: real 404s, the permanent redirect of a merged page (`merged`
 * gives the page of the id it was merged into), the search-busy page, otherwise 503.
 */
export async function loadOr404<T>(path: string, opts: { busyRedirect?: string; merged?: (id: string) => string; responseHeaders?: Headers; signal?: AbortSignal } = {}): Promise<T> {
  try {
    return await apiGet<T>(path, { responseHeaders: opts.responseHeaders, signal: opts.signal });
  } catch (error) {
    if (opts.signal?.aborted) throw error;
    if (error instanceof ApiError) {
      if (error.status === 404) throw data({ message: "not_found" }, { status: 404 });
      if (error.mergedInto && opts.merged) throw redirect(opts.merged(error.mergedInto), 308);
      if (error.status === 503 && opts.busyRedirect) throw redirect(opts.busyRedirect);
      if (error.status === 400) throw data({ message: "bad_request" }, { status: 400 });
    }
    throw data({ message: "unavailable" }, { status: 503 });
  }
}

/** Browsers keep a page at most this long, so a withdrawal reaches them within minutes. */
export const BROWSER_MAX_SECONDS = 300;

/** How long shared caches may keep a page that has no data to reuse; the web server writes its final cache headers (server.ts). */
export function edgeTtl(seconds: number): Record<string, string> {
  return { "Cache-Control": `public, s-maxage=${seconds}` };
}

/**
 * A page's data with the one lifetime it is cached for: shared caches keep it `seconds`, never past the
 * absolute deadline the api gave a proxy or CDN in front for its own data (`upstream`). The browser
 * reuses the result until `expiresAt`, that same deadline but at most BROWSER_MAX_SECONDS from now.
 * Time the page already spent in a cache is used up, and a revisit never renews it. Pair it with `pageHeaders`.
 */
export function cachedPage<T extends object>(seconds: number, value: T, upstream?: Headers) {
  if (READER_WALL_ENABLED) return data({ ...value, expiresAt: 0 }, { headers: READER_PRIVATE_HEADERS });
  const now = Date.now();
  const second = Math.floor(now / 1000);
  let deadline = second + seconds;
  const sourceDeadline = upstream?.get("X-Accel-Expires");
  if (sourceDeadline?.startsWith("@")) deadline = Math.min(deadline, Number(sourceDeadline.slice(1)));
  if (sourceDeadline === "0" || /(?:no-cache|no-store)/i.test(upstream?.get("Cache-Control") ?? "")) deadline = second;
  const left = (until: number) => Math.floor(until - now / 1000);
  const browserDeadline = Math.min(deadline, second + BROWSER_MAX_SECONDS);
  return data(
    { ...value, expiresAt: left(browserDeadline) > 0 ? browserDeadline * 1000 : 0 },
    { headers: left(deadline) > 0 ? { ...edgeTtl(left(deadline)), "X-Accel-Expires": `@${deadline}` } : { "Cache-Control": "no-cache", "X-Accel-Expires": "0" } },
  );
}

/** The `headers` export of a page whose loader returns `cachedPage`. */
export function pageHeaders({ loaderHeaders }: HeadersArgs) {
  return loaderHeaders;
}
