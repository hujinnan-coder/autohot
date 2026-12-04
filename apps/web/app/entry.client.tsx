// One recovery boundary for obsolete public documents, including route metadata in <Meta>.
import { startTransition, StrictMode } from "react";
import { hydrateRoot } from "react-dom/client";
import { HydratedRouter } from "react-router/dom";
import { createRenderErrorHandler } from "./lib/render-recovery";
import { NonceContext } from "./lib/csp";

// Capture once before hydration; this belongs to the document, not later navigation responses.
const documentRelease = document.querySelector('meta[name="aihot-release"]')?.getAttribute("content") ?? null;
// The document's nonce is on the head's first script: hydration renders the same attributes as the server did.
const nonce = document.querySelector<HTMLScriptElement>("script[nonce]")?.nonce || undefined;
const onError = createRenderErrorHandler(documentRelease);

startTransition(() => {
  hydrateRoot(
    document,
    <NonceContext.Provider value={nonce}>
      <StrictMode>
        <HydratedRouter />
      </StrictMode>
    </NonceContext.Provider>,
    { onCaughtError: onError },
  );
});
