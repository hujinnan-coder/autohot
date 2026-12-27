// Keep the last committed child through its actual CSS exit. Transitions can reverse in place,
// including a second tap halfway through closing. No running transition means immediate removal.
import { cloneElement, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode, type RefObject } from "react";

type Layer = ReactElement<{ className?: string; ref?: RefObject<HTMLElement | null>; inert?: boolean; "data-leaving"?: string }>;

export function Presence({ show, children, kind }: {
  show: boolean;
  children: Layer;
  kind: "layer" | "menu" | "notice" | "collapse" | "search";
}) {
  const own = useRef<HTMLElement>(null);
  const last = useRef(children);
  const [phase, setPhase] = useState<"initial" | "open" | "gone">(show ? "initial" : "gone");
  const child = show ? children : last.current;
  const ref = child.props.ref ?? own;
  useLayoutEffect(() => {
    if (show) last.current = children;
  });
  useLayoutEffect(() => {
    if (show) {
      setPhase("open");
      return;
    }
    const el = ref.current;
    if (!el) return;
    const exits = el.getAnimations().map((animation) => animation.finished);
    // A sheet can travel farther than the backdrop fades, especially after a drag.
    const panel = kind === "layer" && el.querySelector(":scope > .sheet-panel");
    if (panel) exits.push(...panel.getAnimations().map((animation) => animation.finished));
    if (!exits.length) return setPhase("gone");
    let current = true;
    void Promise.allSettled(exits).then(() => { if (current) setPhase("gone"); });
    return () => { current = false; };
  }, [show, ref, kind]);
  if (!show && phase === "gone") return null;
  return cloneElement(child, {
    ref,
    inert: !show || child.props.inert,
    "data-leaving": show ? undefined : "",
    className: `${child.props.className ?? ""} motion-${kind}${kind === "collapse" && phase !== "initial" ? " unfold" : ""}`.trim(),
  });
}

/** Only clip vertically: phone rows extend through their gutters. */
export function Collapse({ open, children, className = "" }: { open: boolean; children: ReactNode; className?: string }) {
  return (
    <Presence show={open} kind="collapse">
      <div className={`grid grid-cols-[minmax(0,1fr)] ${className}`}>
        <div className="min-h-0 overflow-x-visible overflow-y-clip">{children}</div>
      </div>
    </Presence>
  );
}
