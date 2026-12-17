// Motion shared by pages: repeatable drawings, reduced-motion preference, anchor jumps and the section being read.
import { useEffect, useRef, useState } from "react";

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
export const reducedMotion = (): boolean => matchMedia("(prefers-reduced-motion: reduce)").matches;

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
