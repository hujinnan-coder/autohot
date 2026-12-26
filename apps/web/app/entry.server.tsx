// Streaming SSR with the framework's shell/bot timing and request-aware error logging.
import { PassThrough } from "node:stream";
import { randomBytes } from "node:crypto";
import { createReadableStreamFromReadable } from "@react-router/node";
import { ServerRouter, type EntryContext, type RouterContextProvider } from "react-router";
import { renderToPipeableStream, type RenderToPipeableStreamOptions } from "react-dom/server";
import { beijingDate } from "@aihot/contracts/time";
import { isbot } from "isbot";
import { handleError } from "./lib/errors.server.ts";
import { documentCover } from "./lib/api.server.ts";
import { CoverContext } from "./components/ui/Picture.tsx";
import { NonceContext, contentSecurityHeader, contentSecurityPolicy } from "./lib/csp.ts";

export { handleError };
export const streamTimeout = 5_000;
/** The header each page's Content-Security-Policy travels in, or none: CONTENT_SECURITY_POLICY (docs/deploy.md). */
const CSP_HEADER = contentSecurityHeader(process.env.CONTENT_SECURITY_POLICY);

// One completed anonymous render. Loaders still run on every request, including
// the access check. Their JSON contains the original browser expiry and all page data.
let home: { key: string; parts: string[] } | undefined;

function homeKey(request: Request, status: number, headers: Headers, router: EntryContext, cover: string | null) {
  if (!import.meta.env.PROD || request.method !== "GET" || status !== 200 || router.isSpaMode) return;
  const url = new URL(request.url);
  if (url.pathname !== "/" || url.search || request.headers.has("cookie") || request.headers.has("authorization")) return;
  const { loaderData, actionData, errors } = router.staticHandlerContext;
  if (errors || actionData || headers.has("set-cookie") || !headers.get("Cache-Control")?.startsWith("public,")) return;
  const deadline = headers.get("X-Accel-Expires");
  if (!deadline?.startsWith("@") || !(Number(deadline.slice(1)) > Date.now() / 1000)) return;
  return JSON.stringify([url.origin, deadline, beijingDate(Date.now()), loaderData, cover]);
}

export default function handleRequest(request: Request, responseStatusCode: number, responseHeaders: Headers, routerContext: EntryContext, context: RouterContextProvider): Response | Promise<Response> {
  if (request.method.toUpperCase() === "HEAD") return new Response(null, { status: responseStatusCode, headers: responseHeaders });
  const cover = context.get(documentCover);
  const nonce = CSP_HEADER ? randomBytes(16).toString("base64") : undefined;
  if (nonce && CSP_HEADER) responseHeaders.set(CSP_HEADER, contentSecurityPolicy(nonce));
  const key = homeKey(request, responseStatusCode, responseHeaders, routerContext, cover);
  if (key && home?.key === key) {
    responseHeaders.set("Content-Type", "text/html");
    return new Response(home.parts.join(nonce ?? ""), { headers: responseHeaders });
  }
  // On the home page, preload the route modules but let their imports follow the
  // document's first picture. The client still gets the complete asset manifest.
  if (import.meta.env.PROD && new URL(request.url).pathname === "/") {
    const { manifest, staticHandlerContext } = routerContext;
    const routes = { ...manifest.routes };
    for (const { route } of staticHandlerContext.matches) {
      const asset = routes[route.id];
      if (asset) routes[route.id] = { ...asset, imports: [] };
    }
    routerContext = { ...routerContext, manifest: { ...manifest, entry: { ...manifest.entry, imports: [] }, routes } };
  }
  return new Promise((resolve, reject) => {
    let shellRendered = false;
    const userAgent = request.headers.get("user-agent");
    const ready: keyof RenderToPipeableStreamOptions = (userAgent && isbot(userAgent)) || routerContext.isSpaMode ? "onAllReady" : "onShellReady";
    const timer = setTimeout(() => abort(), streamTimeout + 1000);
    const { pipe, abort } = renderToPipeableStream(
      <NonceContext.Provider value={nonce}>
        <CoverContext.Provider value={cover}>
          <ServerRouter context={routerContext} url={request.url} nonce={nonce} />
        </CoverContext.Provider>
      </NonceContext.Provider>, {
      nonce,
      [ready]() {
        shellRendered = true;
        const chunks: Buffer[] = [];
        const body = new PassThrough({
          transform(chunk, _encoding, next) {
            if (key) chunks.push(chunk);
            next(null, chunk);
          },
          final(done) {
            clearTimeout(timer);
            if (key && responseStatusCode === 200 && !request.signal.aborted) {
              // Split only on the unpredictable value generated for this render.
              // Each subsequent response supplies its own nonce and policy headers.
              const html = Buffer.concat(chunks).toString();
              home = { key, parts: nonce ? html.split(nonce) : [html] };
            }
            done();
          },
        });
        responseHeaders.set("Content-Type", "text/html");
        pipe(body);
        resolve(new Response(createReadableStreamFromReadable(body), { status: responseStatusCode, headers: responseHeaders }));
      },
      onShellError(error: unknown) {
        clearTimeout(timer);
        reject(error);
      },
      onError(error: unknown) {
        responseStatusCode = 500;
        // Initial shell failures reject above and are recorded once by the router.
        if (shellRendered) handleError(error, { request });
      },
    });
  });
}
