// Streaming SSR with the framework's shell/bot timing and request-aware error logging.
import { PassThrough } from "node:stream";
import { randomBytes } from "node:crypto";
import { createReadableStreamFromReadable } from "@react-router/node";
import { ServerRouter, type EntryContext, type RouterContextProvider } from "react-router";
import { renderToPipeableStream, type RenderToPipeableStreamOptions } from "react-dom/server";
import { isbot } from "isbot";
import { handleError } from "./lib/errors.server.ts";
import { documentCover } from "./lib/api.server.ts";
import { CoverContext } from "./components/ui/Picture.tsx";
import { NonceContext, contentSecurityHeader, contentSecurityPolicy } from "./lib/csp.ts";

export { handleError };
export const streamTimeout = 5_000;
/** The header each page's Content-Security-Policy travels in, or none: CONTENT_SECURITY_POLICY (docs/deploy.md). */
const CSP_HEADER = contentSecurityHeader(process.env.CONTENT_SECURITY_POLICY);

export default function handleRequest(request: Request, responseStatusCode: number, responseHeaders: Headers, routerContext: EntryContext, context: RouterContextProvider): Response | Promise<Response> {
  if (request.method.toUpperCase() === "HEAD") return new Response(null, { status: responseStatusCode, headers: responseHeaders });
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
    // One nonce per document lets its own inline scripts through the policy and nothing else: the ones the
    // router writes, the renderer's own (it adds the nonce to those it streams for late content), and the root's.
    const nonce = CSP_HEADER ? randomBytes(16).toString("base64") : undefined;
    if (nonce && CSP_HEADER) responseHeaders.set(CSP_HEADER, contentSecurityPolicy(nonce));
    const { pipe, abort } = renderToPipeableStream(
      <NonceContext.Provider value={nonce}>
        <CoverContext.Provider value={context.get(documentCover)}>
          <ServerRouter context={routerContext} url={request.url} nonce={nonce} />
        </CoverContext.Provider>
      </NonceContext.Provider>, {
      nonce,
      [ready]() {
        shellRendered = true;
        const body = new PassThrough({ final(callback) { clearTimeout(timer); callback(); } });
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
