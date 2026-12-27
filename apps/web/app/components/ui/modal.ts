// Shared lifecycle for the sheet, search and image viewer: only the top layer handles the keyboard,
// and scrolling stays locked until the last layer has gone, including when one dialog replaces another
// and while a closing one is still animating out.
import { useLayoutEffect, useRef, type RefObject } from "react";
import { reducedMotion } from "../../lib/motion";

const layers: object[] = [];
let pageLock = { overflow: "", gutter: "" };
// Counts the times the page was locked: an unlock put off for a closing layer is dropped when another
// one has opened in the meantime.
let locks = 0;

function lockPage() {
  locks++;
  const html = document.documentElement;
  // Still locked by a layer that has just left and is animating out: what was saved then still holds.
  if (html.style.overflow === "hidden") return;
  // Hiding a classic scroll bar would shift the page sideways: keep its space reserved while locked.
  const barred = window.innerWidth - html.clientWidth > 0;
  pageLock = { overflow: html.style.overflow, gutter: html.style.scrollbarGutter };
  if (barred) html.style.scrollbarGutter = "stable";
  html.style.overflow = "hidden";
}

/** Unlocks at once, or once the closing layer's exit animation has finished, as it does on a phone. */
function unlockPage(element: HTMLElement, lock: number) {
  const restore = () => {
    if (lock !== locks || layers.length) return;
    document.documentElement.style.overflow = pageLock.overflow;
    document.documentElement.style.scrollbarGutter = pageLock.gutter;
  };
  // A loop (a spinner in the layer) never ends and is not waited for.
  const exits = reducedMotion() ? [] : element.getAnimations({ subtree: true }).filter((animation) => animation.playState === "running" && animation.effect?.getTiming().iterations !== Infinity);
  if (!exits.length) return restore();
  void Promise.allSettled(exits.map((animation) => animation.finished)).then(restore);
}

export function useModal({ open, panel, onClose, initialFocus, returnFocus, onKeyDown }: {
  open: boolean;
  panel: RefObject<HTMLElement | null>;
  onClose: () => void;
  initialFocus?: RefObject<HTMLElement | null>;
  /** Search focuses during the tap to bring up iOS's keyboard, so captures its opener before that. */
  returnFocus?: RefObject<HTMLElement | null>;
  onKeyDown?: (event: KeyboardEvent) => void;
}) {
  const current = useRef({ onClose, onKeyDown });
  current.current = { onClose, onKeyDown };
  useLayoutEffect(() => {
    if (!open || !panel.current) return;
    const element = panel.current;
    element.inert = false;
    const opener = returnFocus ? returnFocus.current : (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const layer = {};
    if (!layers.length) lockPage();
    layers.push(layer);
    if (!element.contains(document.activeElement)) (initialFocus?.current ?? element).focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (layers.at(-1) !== layer) return;
      if (event.key === "Escape") {
        event.preventDefault();
        current.current.onClose();
      } else if (event.key === "Tab") {
        const focusable = [...element.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, iframe, [tabindex], [contenteditable="true"]')]
          .filter((node) => node.tabIndex >= 0 && !node.matches(":disabled") && !node.closest("[inert]") && node.getClientRects().length > 0 && getComputedStyle(node).visibility !== "hidden");
        event.preventDefault();
        if (!focusable.length) return element.focus({ preventScroll: true });
        const at = focusable.indexOf(document.activeElement as HTMLElement);
        const next = event.shiftKey ? (at <= 0 ? focusable.length - 1 : at - 1) : (at + 1) % focusable.length;
        focusable[next]!.focus();
      } else current.current.onKeyDown?.(event);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      // Presence keeps an exiting layer mounted briefly; it must no longer accept focus then.
      element.inert = true;
      const wasTop = layers.at(-1) === layer;
      layers.splice(layers.indexOf(layer), 1);
      if (!layers.length) unlockPage(element, locks);
      if (wasTop && opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open, panel, initialFocus, returnFocus]);
}
