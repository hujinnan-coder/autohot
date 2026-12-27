import { useEffect, useState } from "react";
import { IconArrowUp } from "../icons";
import { scrollBehavior } from "../../lib/motion";

/** A thin accent line while a navigation is in flight (shown only if it takes a moment). */
export function NavigationProgress({ active }: { active: boolean }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!active) return setVisible(false);
    const timer = setTimeout(() => setVisible(true), 150);
    return () => clearTimeout(timer);
  }, [active]);
  return (
    <div className="pointer-events-none fixed inset-x-0 top-0 z-[60] h-[2px] overflow-hidden" aria-hidden="true">
      <div
        className="h-full origin-left bg-accent"
        style={{
          transform: `scaleX(${visible ? 0.85 : active ? 0 : 1})`,
          opacity: visible ? 1 : 0,
          transition: visible
            ? "transform 2.4s var(--ease-out-quart), opacity var(--motion-quick)"
            : active ? "none" : "transform var(--motion-quick), opacity var(--motion-quick) 80ms",
        }}
      />
    </div>
  );
}

/** Round "back to top" button once the reader has scrolled a screen or so (desktop; on phones the tab bar does it). */
export function BackToTop() {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const onScroll = () => setShown(window.scrollY > window.innerHeight * 1.2);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  return (
    <button
      type="button"
      aria-label="回到顶部"
      onClick={() => window.scrollTo({ top: 0, behavior: scrollBehavior() })}
      className={`fixed bottom-[max(24px,env(safe-area-inset-bottom))] right-[max(24px,env(safe-area-inset-right))] z-30 hidden size-11 items-center justify-center rounded-full border border-line bg-surface text-ink-2 shadow-[var(--shadow-soft)] transition-[opacity,translate,visibility,color] duration-(--motion-change) hover:text-ink lg:flex ${
        // Hidden from the keyboard too until it is shown: a transparent button that takes focus shows nothing.
        shown ? "translate-y-0 opacity-100" : "pointer-events-none invisible translate-y-2 opacity-0"
      }`}
    >
      <IconArrowUp size={18} />
    </button>
  );
}
