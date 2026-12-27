// The page, poster and Markdown always refer to the same article, event or issue, even on
// a filtered timeline or when the reader reached today's issue through /daily.
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { SITE } from "@aihot/site";
import { IconCopy, IconDownload, IconImage, IconList, IconShare } from "../../components/icons";
import { Menu, MenuItem } from "../../components/ui/Menu";
import { Presence } from "../../components/ui/Presence";
import { Sheet } from "../../components/ui/Sheet";
import { copyText } from "../../lib/clipboard";
import { siteUrl } from "../../lib/seo";

const PosterSheet = lazy(() => import("../item/PosterSheet"));

/** Keep the daily's image one tap away without fetching it for every reader. */
export function DailyPosterButton({ issue, title }: { issue: string; title: string }) {
  const [open, setOpen] = useState<boolean | null>(null);
  return (
    <>
      <button type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}
        className="inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap text-[13px] font-medium text-accent hover:underline">
        <IconImage size={16} />早报长图
      </button>
      {open !== null && (
        <Suspense fallback={null}>
          <PosterSheet poster={`daily/${issue}`} title={title} open={open} onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  );
}

type Target = { title: string; brief?: string; progress?: string } & (
  | { kind: "item"; id: string; markdownAvailable: boolean }
  | { kind: "story" | "daily" | "weekly" | "monthly"; id: string }
  | { kind: "hot" }
);

/** A few headlines from the visible page, ready to paste into a conversation. */
export function shareBrief(heading: string, titles: string[]): string | undefined {
  const lines = new Set<string>();
  for (const raw of titles) {
    const title = raw.replace(/\s+/g, " ").trim();
    if (!title) continue;
    const chars = Array.from(title);
    lines.add(chars.length > 60 ? chars.slice(0, 59).join("") + "…" : title);
    if (lines.size === 3) break;
  }
  if (!lines.size) return;
  return [`${SITE.name} · ${heading} · AI 整理`, ...Array.from(lines, (line) => `• ${line}`)].join("\n");
}

function links(target: Target) {
  switch (target.kind) {
    case "item": {
      const path = `/items/${target.id}`;
      return { path, poster: target.id, markdown: target.markdownAvailable ? `${path}/markdown` : null };
    }
    case "story":
      return { path: `/story/${target.id}`, poster: `stories/${target.id}`, markdown: `/api/site/stories/${target.id}/markdown` };
    case "daily":
      return { path: `/daily/${target.id}`, poster: `daily/${target.id}`, markdown: `/api/site/reports/daily/${target.id}/markdown` };
    case "weekly":
    case "monthly":
      return { path: `/${target.kind}/${target.id}`, poster: null, markdown: null };
    case "hot":
      return { path: "/hot", poster: "hot", markdown: "/api/site/hot/markdown" };
  }
}

function useShareLink(title: string, path: string) {
  const [message, notify] = useState<string | null>(null);
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => notify(null), 1600);
    return () => clearTimeout(timer);
  }, [message]);
  // A phone bar's backdrop filter would anchor a fixed notification to the bar.
  const toast = typeof document !== "undefined" && createPortal(
    <Presence show={!!message} kind="notice">
      <div role="status" className="fixed bottom-[calc(80px+env(safe-area-inset-bottom))] left-1/2 z-50 -translate-x-1/2 rounded-full bg-ink px-4 py-2 text-[13px] text-bg shadow-[var(--shadow-pop)] lg:bottom-8">
        {message}
      </div>
    </Presence>,
    document.body,
  );
  const copyLink = async (withTitle = false) => {
    const url = `${siteUrl()}${path}`;
    try {
      await copyText(withTitle ? `${title}\n${url}` : url);
      notify("链接已复制");
    } catch {
      notify("复制失败，请从浏览器地址栏复制链接");
    }
  };
  const share = async () => {
    if (!navigator.share || !matchMedia("(pointer: coarse)").matches) return copyLink(true);
    try {
      await navigator.share({ title, url: `${siteUrl()}${path}` });
    } catch (error) {
      if (!(error instanceof Error && error.name === "AbortError")) notify("分享失败，请尝试复制链接");
    }
  };
  return { share, copyLink, notify, toast };
}

interface Action {
  label: string;
  icon: ReactNode;
  onSelect?: () => void;
  href?: string;
}

function useShareActions(target: Target, size: number) {
  const { path, poster, markdown } = links(target);
  const { share, copyLink, notify, toast } = useShareLink(target.title, path);
  const [posterOpen, setPosterOpen] = useState<boolean | null>(null);
  const actions: Action[] = [{ label: "分享链接", icon: <IconShare size={size} />, onSelect: share }];
  if (poster) actions.push({ label: "生成分享海报", icon: <IconImage size={size} />, onSelect: () => setPosterOpen(true) });
  const briefLabel = target.kind === "item" || target.kind === "story" ? "摘要" : "要点";
  for (const [label, text] of [["进展", target.progress], [briefLabel, target.brief]] as const) {
    if (!text) continue;
    const copyBrief = async () => {
      try {
        await copyText(`${text}\n${siteUrl()}${path}`);
        notify(`${label}和链接已复制`);
      } catch {
        notify("复制失败，请尝试分享链接");
      }
    };
    actions.push({ label: `复制${label}`, icon: <IconList size={size} />, onSelect: copyBrief });
  }
  actions.push({ label: "复制链接", icon: <IconCopy size={size} />, onSelect: () => void copyLink() });
  if (markdown) {
    // WeChat's in-app browser cannot save downloads.
    const copyMarkdown = async () => {
      try {
        const res = await fetch(markdown);
        if (!res.ok || !res.headers.get("Content-Type")?.startsWith("text/markdown")) throw new Error("Markdown unavailable");
        await copyText(await res.text());
        notify("Markdown 已复制");
      } catch {
        notify("复制失败，请在浏览器中打开后导出");
      }
    };
    actions.push(typeof navigator !== "undefined" && /MicroMessenger/i.test(navigator.userAgent)
      ? { label: "复制 Markdown", icon: <IconDownload size={size} />, onSelect: copyMarkdown }
      : { label: "导出 Markdown", icon: <IconDownload size={size} />, href: markdown });
  }

  const overlays = (
    <>
      {poster && posterOpen !== null && (
        <Suspense fallback={null}>
          <PosterSheet key={poster} poster={poster} title={target.title} open={posterOpen} onClose={() => setPosterOpen(false)} />
        </Suspense>
      )}
      {toast}
    </>
  );
  return { actions, overlays };
}

export function ShareActions({ target }: { target: Target }) {
  const { actions, overlays } = useShareActions(target, 15);
  return (
    <>
      <Menu label="分享" showLabel trigger={<IconShare size={15} />}>
        {(close) => actions.map((action) => (
          <MenuItem key={action.label} icon={action.icon} href={action.href} download={!!action.href} onSelect={() => { close(); action.onSelect?.(); }}>
            {action.label}
          </MenuItem>
        ))}
      </Menu>
      {overlays}
    </>
  );
}

/** The article's reading toolbar and its header open the same sheet. */
export function usePhoneShare(target: Target) {
  const { actions, overlays } = useShareActions(target, 20);
  const [open, setOpen] = useState(false);
  const show = () => setOpen(true);
  const button = (
    <>
      <button type="button" aria-haspopup="dialog" onClick={show} className="inline-flex h-11 shrink-0 items-center gap-1 whitespace-nowrap px-2 text-[14px] font-medium text-accent active:opacity-50">
        <IconShare size={17} />分享
      </button>
      <ActionsSheet open={open} onClose={() => setOpen(false)} actions={actions} />
      {overlays}
    </>
  );
  return { button, show };
}

export function PhoneShare({ target }: { target: Target }) {
  return usePhoneShare(target).button;
}

function ActionsSheet({ open, onClose, actions }: { open: boolean; onClose: () => void; actions: Action[] }) {
  const row = "flex h-[52px] w-full items-center gap-3.5 rounded-tile px-3 text-left text-[16px] text-ink transition-colors active:bg-bg-sunk";
  return (
    <Sheet open={open} onClose={onClose} label="分享">
      <ul className="px-2 pt-2">
        {actions.map((action) => {
          const content = <><span className="text-ink-3">{action.icon}</span>{action.label}</>;
          return (
            <li key={action.label}>
              {action.href ? (
                <a href={action.href} download onClick={onClose} className={row}>{content}</a>
              ) : (
                <button type="button" onClick={() => { onClose(); action.onSelect?.(); }} className={row}>{content}</button>
              )}
            </li>
          );
        })}
      </ul>
    </Sheet>
  );
}
