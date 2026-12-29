// Admin loaders read /api/admin/* with the visitor's own cookie; the web process holds no session.
import { createContext, data, redirectDocument, type MiddlewareFunction, type RouterContextProvider } from "react-router";
import { readerPageTarget } from "./reader-wall.ts";
import { API_BASE_URL } from "./api.server.ts";

function adminHeaders(request: Request) {
  return { accept: "application/json", cookie: request.headers.get("cookie") ?? "", "user-agent": request.headers.get("user-agent") ?? "" };
}

export async function adminGet<T>(request: Request, path: string): Promise<T> {
  return get<T>(request, path, false);
}

async function get<T>(request: Request, path: string, gray: boolean): Promise<T> {
  const res = await fetch(`${API_BASE_URL}${path}`, {
    headers: adminHeaders(request),
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
  });
  if (res.status === 401) {
    if (gray) throw data({ message: "not_found" }, { status: 404 });
    const url = new URL(request.url);
    throw redirectDocument(`/api/auth/login?${new URLSearchParams({ return: readerPageTarget(url) })}`, { headers: GRAY_HEADERS });
  }
  if (res.status === 404) throw data({ message: "not_found" }, { status: 404 });
  if (!res.ok) {
    let detail = `api ${res.status}`;
    try {
      detail = ((await res.json()) as { detail?: string }).detail ?? detail;
    } catch {
      // not JSON
    }
    throw data({ message: detail }, { status: res.status >= 500 ? 503 : res.status });
  }
  return (await res.json()) as T;
}

/** No cache keeps a gray page: a loader using grayGet answers with these headers. */
export const GRAY_HEADERS = { "Cache-Control": "private, no-store" };

/** Gray data (ModulePage.gray): only signed-in admins or module-approved previewers; everyone else gets the site's 404. */
export async function grayGet<T>(request: Request, path: string): Promise<T> {
  await get(request, "/api/admin/preview", true);
  return get<T>(request, path, true);
}

/**
 * The signed-in admin page reader. A signed-out visitor is sent to the sign-in page and comes back to the
 * page asked for, as from the engine's own admin pages: after signing out of a module's back office its
 * address asks for the password again instead of pretending the page is gone. Everyone else gets the site's 404.
 */
const accessReads = new WeakMap<Request, Promise<{ name: string }>>();
export function adminPageAccess(request: Request): Promise<{ name: string }> {
  // One loader can read several panels in parallel. Never reuse a decision across requests.
  const check = accessReads.get(request) ?? get<{ name: string }>(request, "/api/admin/page-access", false);
  accessReads.set(request, check);
  return check;
}

/** Read-only admin page data, hidden from everyone but admins. */
export async function adminPageGet<T>(request: Request, path: string): Promise<T> {
  await adminPageAccess(request);
  return get<T>(request, path, false);
}

/** Whether this request already carries an admin session (or the development stand-in). */
export async function adminSignedIn(request: Request, context?: Readonly<RouterContextProvider>): Promise<boolean> {
  const checked = context?.get(navigationSession);
  if (checked) return checked;
  const res = await fetch(`${API_BASE_URL}/api/admin/me`, {
    headers: adminHeaders(request),
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]),
  });
  return res.ok;
}

/** Only a document with an admin cookie needs an identity check for its navigation.
 * The private pages share that request's check, but always guard their own data navigations too. */
export const navigationSession = createContext<Promise<boolean> | null>(null);
export const navigationMiddleware: MiddlewareFunction<Response> = async ({ request, context }, next) => {
  const { pathname } = new URL(request.url);
  if (pathname.endsWith(".data") || /^\/admin(?:\/|$)/.test(pathname)) return next();
  if (/(?:^|;\s*)aihot_admin=/.test(request.headers.get("cookie") ?? "")) {
    context.set(navigationSession, adminSignedIn(request).catch(() => false));
  }
  const response = await next();
  if (context.get(navigationSession)) {
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("X-Accel-Expires", "0");
    response.headers.delete("Expires");
    response.headers.append("Vary", "Cookie");
  } else {
    // An anonymous document's bytes do not depend on non-admin cookies. Varying on Cookie made every
    // edge node keep a separate copy per visitor cookie value. Admin-cookie requests above stay private.
    const vary = response.headers.get("Vary");
    if (vary) {
      const kept = vary.split(",").map((part) => part.trim()).filter((part) => part && part.toLowerCase() !== "cookie");
      if (kept.length) response.headers.set("Vary", kept.join(", "));
      else response.headers.delete("Vary");
    }
  }
  return response;
};
