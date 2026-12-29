// Motion shared by pages: repeatable drawings, reduced-motion preference, anchor jumps and the section being read.
import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** Repeatable visual noise: the same source or issue keeps the same drawing. */
export function seededRandom(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Whether the reader asked for reduced motion: still drawings, no animations, instant jumps. */
const preference = () => matchMedia("(prefers-reduced-motion: reduce)");
export const reducedMotion = (): boolean => preference().matches;

/** Canvas renderers need to stop drawing even if the preference changes while the page is open. */
export function useReducedMotion() {
  const [still, setStill] = useState(() => typeof window === "undefined" || reducedMotion());
  useEffect(() => {
    const media = preference();
    const sync = () => setStill(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);
  return still;
}

/** For measured moves only. CSS owns the timing and static end state. */
export function animateFrom(el: Element, from: Keyframe, speed: "quick" | "change" = "change") {
  const media = preference();
  if (media.matches) return;
  const style = getComputedStyle(document.documentElement);
  // The production CSS optimizer can serialize 140ms as .14s. Web Animations takes milliseconds.
  const duration = style.getPropertyValue("--motion-" + speed).trim();
  const animation = el.animate([from, {}], {
    duration: parseFloat(duration) * (duration.endsWith("ms") ? 1 : 1000),
    easing: style.getPropertyValue("--ease-out-quart").trim(),
  });
  const stop = () => animation.cancel();
  media.addEventListener("change", stop);
  const done = () => media.removeEventListener("change", stop);
  void animation.finished.then(done, done);
  return animation;
}

/** A result set should stay readable while the reader switches filters in quick succession. */
export function revealResults(el: Element) {
  return animateFrom(el, { opacity: .9 }, "quick");
}

/** A local change in an already visible surface. Never replay on first render or remount. */
export function useChangedValue<T extends Element>(value: string | number | null, kind: "value" | "results" = "value") {
  const ref = useRef<T>(null);
  const previous = useRef(value);
  useLayoutEffect(() => {
    if (previous.current === value) return;
    previous.current = value;
    if (!ref.current) return;
    const animation = kind === "results" ? revealResults(ref.current)
      : animateFrom(ref.current, { opacity: .75, translate: "0 2px" }, "quick");
    return () => animation?.cancel();
  }, [value, kind]);
  return ref;
}

/** How the page scrolls for the reader: smoothly, or at once under reduced motion. */
export const scrollBehavior = (): ScrollBehavior => (reducedMotion() ? "auto" : "smooth");

/** Where an anchor stops after a jump: its scroll margin below the window's top. */
const landing = (el: Element) => parseFloat(getComputedStyle(el).scrollMarginTop) || 0;

/**
 * Scrolls an anchor to the top (its scroll margin keeps it clear of the bar) and puts it in the address
 * without a new history entry: back still leaves the page for the one it came from, at its position.
 */
export function scrollToAnchor(id: string) {
  const target = document.getElementById(id);
  if (!target) return;
  target.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
  history.replaceState(history.state, "", `${location.pathname}${location.search}#${id}`);
}

/**
 * The section being read, followed while `watch` is on: the last of `ids` whose start has reached its
 * landing, so a jump to a section marks it. Several short sections can share the bottom of the page: there
 * the one just jumped to is marked (scrolling away forgets it), or else the last. `go` jumps to a section.
 */
export function useCurrentSection(ids: string[], watch = true): [string | null, (id: string) => void] {
  const [current, setCurrent] = useState<string | null>(null);
  const jumped = useRef<{ id: string; landed: boolean } | null>(null);
  const key = ids.join(" ");
  useEffect(() => {
    if (!watch || !key) return;
    const sections = key.split(" ");
    let offsets: { id: string; top: number }[] = [];
    let frame = 0;
    let end = 0;
    const update = () => {
      frame = 0;
      const y = window.scrollY;
      let at = offsets.findLast(section => section.top <= y + 1)?.id ?? null;
      if (y > 0 && y >= end - 4) {
        at = jumped.current?.id ?? sections.at(-1)!;
        if (jumped.current) jumped.current.landed = true;
      } else if (jumped.current?.landed) jumped.current = null;
      setCurrent(at);
    };
    // A scroll changes the viewport, not the positions of the headings in the document.
    const measure = () => {
      cancelAnimationFrame(frame);
      const y = window.scrollY;
      offsets = sections.flatMap(id => {
        const el = document.getElementById(id);
        return el ? [{ id, top: y + el.getBoundingClientRect().top - landing(el) }] : [];
      });
      end = document.documentElement.scrollHeight - window.innerHeight;
      update();
    };
    const scroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const resized = new ResizeObserver(measure);
    resized.observe(document.body);
    window.addEventListener("scroll", scroll, { passive: true });
    window.addEventListener("resize", measure);
    measure();
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", scroll);
      window.removeEventListener("resize", measure);
      resized.disconnect();
    };
  }, [key, watch]);
  const go = (id: string) => {
    const el = document.getElementById(id);
    if (!el) return;
    const max = document.documentElement.scrollHeight - window.innerHeight;
    const destination = window.scrollY + el.getBoundingClientRect().top - landing(el);
    jumped.current = destination >= max - 1 ? { id, landed: false } : null;
    setCurrent(id);
    scrollToAnchor(id);
  };
  return [current, go];
}
