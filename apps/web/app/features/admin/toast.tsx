// A tiny toast stack for admin command results (no dependency, one instance in the admin layout).
import { useEffect, useState } from "react";
import { Collapse } from "../../components/ui/Presence";

type Tone = "ok" | "error" | "info";
interface Item {
  id: number;
  text: string;
  tone: Tone;
  visible: boolean;
  persistent: boolean;
}

let listeners: Array<(items: Item[]) => void> = [];
let items: Item[] = [];
let seq = 0;

function emit() {
  for (const l of listeners) l(items);
}

function dismiss(id: number) {
  items = items.map(i => i.id === id ? { ...i, visible: false } : i);
  emit();
}

export function toast(text: string, tone: Tone = "info", persistent = false) {
  const id = ++seq;
  items = [...items.filter((i) => i.visible), { id, text, tone, visible: true, persistent }].slice(-4);
  emit();
  if (!persistent) setTimeout(() => dismiss(id), tone === "error" ? 6500 : 3200);
}

export function Toaster() {
  const [list, setList] = useState<Item[]>([]);
  useEffect(() => {
    listeners.push(setList);
    return () => {
      listeners = listeners.filter((l) => l !== setList);
    };
  }, []);
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-[80] flex flex-col items-center px-4" role="status" aria-live="polite">
      {list.map((t) => (
        <Collapse key={t.id} open={t.visible} className="max-w-full">
          <div className={`animate-fade-up pointer-events-auto my-1 max-w-md break-words rounded-card px-4 py-2.5 text-[13.5px] shadow-lg ring-1 backdrop-blur ${
            t.tone === "error" ? "bg-hot text-hot-contrast ring-hot/40" : t.tone === "ok" ? "bg-ink text-bg ring-line-strong" : "bg-surface text-ink ring-line-strong"
          }`}>
            {t.text}
            {t.persistent && <button type="button" className="ml-3 underline" onClick={() => dismiss(t.id)}>知道了</button>}
          </div>
        </Collapse>
      ))}
    </div>
  );
}
