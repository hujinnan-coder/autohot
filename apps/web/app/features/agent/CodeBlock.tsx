import { useEffect, useState } from "react";
import { copyText } from "../../lib/clipboard";
import { IconCheck, IconCopy } from "../../components/icons";

export function CopyButton({ text, label = "复制", className = "" }: { text: string; label?: string; className?: string }) {
  const [result, setResult] = useState<{ ok: boolean } | null>(null);
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(null), 1600);
    return () => clearTimeout(timer);
  }, [result]);
  const feedback = result?.ok ? "已复制" : "复制失败";
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await copyText(text);
          setResult({ ok: true });
        } catch {
          setResult({ ok: false });
        }
      }}
      className={`inline-flex h-7 items-center gap-1 rounded-mark border border-line bg-surface px-2 text-[12px] transition-colors ${result ? (result.ok ? "text-ok" : "text-hot") : "text-ink-3 hover:border-line-strong hover:text-ink"} ${className}`}
      aria-label={result ? feedback : label}
    >
      <span className="grid place-items-center" aria-hidden="true">
        <IconCopy size={14} className={`col-start-1 row-start-1 transition-[opacity,scale] ${result?.ok ? "scale-75 opacity-0" : ""}`} />
        <IconCheck size={14} className={`col-start-1 row-start-1 transition-[opacity,scale] ${result?.ok ? "" : "scale-75 opacity-0"}`} />
      </span>
      <span className="grid text-center" aria-live="polite">
        <span className={`col-start-1 row-start-1 ${result ? "invisible" : ""}`}>{label}</span>
        <span className={`col-start-1 row-start-1 ${result ? "anim-swap-in" : "invisible"}`}>{result ? feedback : "复制失败"}</span>
      </span>
    </button>
  );
}

/** Code panel on the page's quiet grey, with a copy button; `lang` is only a label. Prompts in plain words `wrap`. */
export function CodeBlock({ code, lang, title, wrap = false, className = "my-4" }: { code: string; lang?: string; title?: string; wrap?: boolean; className?: string }) {
  return (
    <div className={`overflow-hidden rounded-card border border-line bg-surface ${className}`}>
      <div className="flex items-center justify-between border-b border-line-soft px-4 py-2">
        <span className="text-[12px] text-ink-4">{title ?? lang ?? ""}</span>
        <CopyButton text={code} />
      </div>
      <pre className={`mono bg-bg-sunk/60 px-4 py-4 text-[12.5px] leading-[1.75] text-ink-2 dark:bg-bg-muted/40 ${wrap ? "whitespace-pre-wrap break-words" : "overflow-x-auto"}`}>
        <code>{code}</code>
      </pre>
    </div>
  );
}
