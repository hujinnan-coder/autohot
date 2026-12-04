// The Content-Security-Policy each page carries, and the per-document nonce that admits the page's own
// inline scripts. CONTENT_SECURITY_POLICY (entry.server.tsx) says whether browsers enforce it, only report
// violations, or get no header at all; docs/deploy.md has the order to go from one to the next.
import { createContext, useContext } from "react";

/** The nonce of the document being rendered: the server entry provides it, the client entry reads it back. */
export const NonceContext = createContext<string | undefined>(undefined);
export const useNonce = () => useContext(NonceContext);

/** The header that carries the policy for a deployment, or none (`off`, the default and any other value). */
export function contentSecurityHeader(mode: string | undefined): "Content-Security-Policy-Report-Only" | "Content-Security-Policy" | null {
  if (mode === "enforce") return "Content-Security-Policy";
  return mode === "report-only" ? "Content-Security-Policy-Report-Only" : null;
}

/**
 * Scripts: the document's own (the nonce) and this origin's files, nothing inline and no other site.
 * Styles: files plus inline, because a style attribute holds a value computed per element (a cover's
 * aspect ratio, a bar's width) that a policy cannot hash; a style sheet cannot run script. Every other
 * resource a page loads is same origin, except a native video in an article's body, fetched from its source.
 */
export function contentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "media-src 'self' https:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "report-uri /api/site/csp-report",
  ].join("; ");
}
