// Fades a block in when it appears after the page has hydrated: a card mounted anew after a save, or
// a detail row each time one is opened (`key` is what it watches). It animates directly, so it needs no
// class from app.css. Server-rendered content and reduced motion switch at once.
import { useLayoutEffect, useRef } from "react";
import { isHydrated } from "../../lib/hydration";
import { reducedMotion } from "../../lib/motion";

export function useFadeIn<T extends HTMLElement>(key?: unknown) {
  const ref = useRef<T>(null);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    const el = ref.current;
    const first = !mounted.current;
    mounted.current = true;
    if (!el || reducedMotion() || (first && !isHydrated()) || !el.animate) return;
    el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: "cubic-bezier(0.25, 1, 0.5, 1)" });
  }, [key]);
  return ref;
}
