import { useEffect, useState } from "react";

const TOAST_EVENT = "reader-toast";

export function notify(message: string) {
  window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: message }));
}

/** One line of feedback for something the reader did, shown for a moment. Nothing is rendered while there is no message. */
export function Toast() {
  const [message, setMessage] = useState<CustomEvent<string> | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const show = (event: Event) => {
      setMessage(event as CustomEvent<string>);
      clearTimeout(timer);
      timer = setTimeout(() => setMessage(null), 1600);
    };
    window.addEventListener(TOAST_EVENT, show);
    return () => {
      window.removeEventListener(TOAST_EVENT, show);
      clearTimeout(timer);
    };
  }, []);
  if (!message) return null;
  return (
    <div role="status" aria-atomic="true" className="pointer-events-none fixed inset-x-4 bottom-[calc(80px+env(safe-area-inset-bottom))] z-50 flex justify-center lg:bottom-8">
      <span key={message.timeStamp} className="rounded-full bg-ink px-4 py-2 text-center text-[13px] text-bg shadow-[var(--shadow-pop)]">{message.detail}</span>
    </div>
  );
}
