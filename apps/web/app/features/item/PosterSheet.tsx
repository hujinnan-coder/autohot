// A server-rendered poster with a QR code back to the page. Loaded on demand.
import { useEffect, useState } from "react";
import { SITE } from "@aihot/site";
import { Lightbox } from "../../components/ui/Lightbox";
import { Sheet } from "../../components/ui/Sheet";
import { IconDownload, IconShare } from "../../components/icons";

export default function PosterSheet({ poster, title, open, onClose }: { poster: string; title: string; open: boolean; onClose: () => void }) {
  return (
    <Sheet open={open} onClose={onClose} title="分享海报" centered>
      {open && <PosterPreview key={poster} poster={poster} title={title} />}
    </Sheet>
  );
}

function PosterPreview({ poster, title }: { poster: string; title: string }) {
  const filename = `${SITE.mcpPrefix}-${poster.replaceAll("/", "-")}.png`;
  const [attempt, setAttempt] = useState(0);
  const [image, setImage] = useState<{ file: File; src: string } | null>(null);
  const [state, setState] = useState<"loading" | "loaded" | "failed">("loading");
  const [message, setMessage] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  const alt = `${title} · 分享海报`;
  const src = image?.src;
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    async function load() {
      const response = await fetch(`/og/posters/${poster}.png`, { signal: controller.signal });
      if (!response.ok || response.headers.get("Content-Type")?.split(";")[0] !== "image/png") throw new Error("invalid poster");
      const file = new File([await response.blob()], filename, { type: "image/png" });
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(file);
      setImage({ file, src: url });
    }
    load().catch(() => { if (!controller.signal.aborted) setState("failed"); });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [poster, filename, attempt]);

  function canShareFile() {
    try {
      return image && !!navigator.share && navigator.canShare?.({ files: [image.file] });
    } catch {
      return false;
    }
  }

  async function share() {
    if (!image) return;
    setMessage("");
    try {
      await navigator.share({ files: [image.file], title });
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      if (name === "AbortError") return;
      setMessage(name === "NotAllowedError" ? "没有分享权限，请保存图片后分享" : "分享失败，请保存图片后分享");
    }
  }

  return (
    <div className="flex flex-col items-center px-5 sm:px-7">
      {/* Fit the whole poster in the sheet, leaving the header, actions and safe area visible. */}
      <div className="relative aspect-[9/16] w-full max-w-[min(360px,calc((88dvh_-_160px_-_max(16px,env(safe-area-inset-bottom)))*9/16))] overflow-hidden rounded-card border border-line bg-bg-sunk">
        {state === "loading" && <div className="absolute inset-0 animate-pulse bg-[linear-gradient(110deg,transparent_30%,rgba(255,255,255,0.35)_50%,transparent_70%)] bg-[length:200%_100%]" />}
        {state === "failed" ? (
          <p role="alert" className="absolute inset-0 grid place-items-center px-6 text-center text-[13px] text-ink-3">海报生成失败，请稍后再试。</p>
        ) : (
          src && <button type="button" aria-label="全屏查看海报" disabled={state !== "loaded"} onClick={() => setOpen(0)} className="block size-full cursor-zoom-in">
            <img
              src={src}
              alt={alt}
              className={`size-full object-contain transition-[opacity,scale] duration-(--motion-change) ${state === "loaded" ? "scale-100 opacity-100" : "scale-[0.985] opacity-0"}`}
              onLoad={() => setState("loaded")}
              onError={() => setState("failed")}
            />
          </button>
        )}
      </div>
      {state === "failed" ? (
        <button type="button" className="mt-3 h-11 px-4 text-[14px] font-medium text-accent" onClick={() => { setImage(null); setState("loading"); setAttempt(n => n + 1); }}>重试</button>
      ) : (
        <p role="status" className="mt-3 text-[12.5px] text-ink-3">{state === "loaded" ? (message || (canShareFile() ? "点击全屏查看，长按保存或分享" : "点击全屏查看，长按或保存图片后分享")) : "正在生成海报…"}</p>
      )}
      <div className={`mt-3 flex w-full max-w-[360px] gap-2 ${state === "loaded" ? "" : "invisible"}`}>
        <a
          href={src}
          download={filename}
          className="inline-flex h-11 flex-1 items-center justify-center gap-1.5 rounded-full bg-accent text-[14px] font-medium text-accent-contrast transition-colors hover:bg-accent-ink lg:h-10 sm:text-[13.5px]"
        >
          <IconDownload size={15} /> 保存图片
        </a>
        {canShareFile() && (
          <button type="button" onClick={share} className="inline-flex h-11 flex-1 items-center justify-center gap-1.5 rounded-full border border-line-strong bg-surface text-[14px] font-medium text-ink transition-colors hover:border-ink-4 lg:h-10 sm:text-[13.5px]">
            <IconShare size={15} /> 分享
          </button>
        )}
      </div>
      {src && <Lightbox images={[{ src, alt }]} index={open} onIndex={setOpen} onClose={() => setOpen(null)} fullScreen />}
    </div>
  );
}
