// Phones: a page opened one level deeper (an article, an event, a model, a sub-page of 我的) slides in from
// the right over the page it came from, and the bar's back button slides it away again. Such links opt in
// with React Router's `viewTransition`; the router then wraps the page change in a view transition, and
// this marks on <html data-vt> which way it goes for app.css. The browser's own back (a swipe, a button)
// keeps the browser's animation, and sibling views change only the content, leaving navigation in place.
import { useLayoutEffect, useRef } from "react";
import { useLocation, useNavigationType } from "react-router";
import { animateFrom, revealResults } from "../../lib/motion";
import { isPhone } from "./screens";

let goingBack = false;

/** Called just before navigating back from the app's own controls (the bar's back button, a tab tapped deeper in). */
export function markBack() {
  goingBack = true;
}

/** In the root: marks the direction of each page change while it is committed, before the transition animates. */
export function usePageTransition() {
  const { key, pathname, search } = useLocation();
  const previous = useRef({ pathname, search });
  const type = useNavigationType();
  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = { pathname, search };
    const phone = isPhone();
    document.documentElement.dataset.vt = !phone ? "none" : goingBack ? "back" : type === "POP" ? "none" : "push";
    goingBack = false;
    // Leave history restoration, anchors and the browser's own transition alone. Never transform
    // main: it contains fixed and sticky elements and may be hundreds of screens tall.
    if (type === "POP" || (phone && document.activeViewTransition)) return;
    const changedPage = from.pathname !== pathname;
    if (!changedPage && from.search === search) return;
    // The phone's 精选 / 全部 switch moves its own thumb. Keep its bar at full opacity.
    const switchFeed = phone && changedPage && [from.pathname, pathname].every(path => path === "/" || path === "/all")
      && !new URLSearchParams(from.search).has("q") && !new URLSearchParams(search).has("q");
    const results = !changedPage || switchFeed;
    const content = document.querySelector(results ? "main [data-results]" : "main");
    if (!content) return;
    // A slow search already fades back from its busy state. Let that transition finish.
    if (results && content.getAnimations().some(a => a instanceof CSSTransition && a.transitionProperty === "opacity")) return;
    const animation = results ? revealResults(content) : animateFrom(content, { opacity: .72 }, "quick");
    return () => animation?.cancel();
  }, [key, pathname, search, type]);
}
