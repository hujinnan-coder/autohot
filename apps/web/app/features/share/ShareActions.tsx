// The page, poster and Markdown always refer to the same article, event or issue, even on
// a filtered timeline or when the reader reached today's issue through /daily.
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { BarButton } from "../../components/shell/PhoneBar";
import { IconCopy, IconDownload, IconImage, IconMenu, IconMore, IconShare } from "../../components/icons";
import { Menu, MenuItem } from "../../components/ui/Menu";
import { Sheet } from "../../components/ui/Sheet";
import { copyText } from "../../lib/clipboard";
import { siteUrl } from "../../lib/seo";

const PosterSheet = lazy(() => import("../item/PosterSheet"));

type Target = { title: string } & (
  | { kind: "item"; id: string; markdownAvailable: boolean }
  | { kind: "story" | "daily"; id: string }
  | { kind: "hot" }
);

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
    case "hot":
      return { path: "/hot", poster: "hot", markdown: "/api/site/hot/markdown" };
  }
}

/** The article toolbar also shares directly while the full article is still loading. */
export function useShareLink(title: string, path: string) {
  const [message, notify] = useState<string | null>(null);
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => notify(null), 1600);
    return () => clearTimeout(timer);
  }, [message]);
  // A phone bar's backdrop filter would anchor a fixed notification to the bar.
  const toast = message && createPortal(
    <div role="status" className="fixed bottom-[calc(80px+env(safe-area-inset-bottom))] left-1/2 z-50 -translate-x-1/2 rounded-full bg-ink px-4 py-2 text-[13px] text-bg shadow-[var(--shadow-pop)] lg:bottom-8">
      {message}
    </div>,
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

export function ShareActions({ target, phone = false }: { target: Target; phone?: boolean }) {
  const { path, poster, markdown } = links(target);
  const { share, copyLink, notify, toast } = useShareLink(target.title, path);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [posterOpen, setPosterOpen] = useState<boolean | null>(null);
  const article = target.kind === "item";
  const label = article ? "更多操作" : "分享";
  const size = phone ? 20 : 15;
  const actions: Action[] = [];
  // The phone article already has 分享 on its bottom toolbar.
  if (!phone || !article) actions.push({ label: "分享链接", icon: <IconShare size={size} />, onSelect: share });
  actions.push(
    { label: "生成分享海报", icon: <IconImage size={size} />, onSelect: () => setPosterOpen(true) },
    { label: "复制链接", icon: <IconCopy size={size} />, onSelect: () => void copyLink() },
  );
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

  return (
    <>
      {phone ? (
        <>
          <BarButton label={label} aria-haspopup="dialog" onClick={() => setActionsOpen(true)}>
            {article ? <IconMore size={22} /> : <IconShare size={20} />}
          </BarButton>
          <ActionsSheet open={actionsOpen} onClose={() => setActionsOpen(false)} label={label} actions={actions} />
        </>
      ) : (
        <Menu label={label} showLabel={!article} trigger={article ? <IconMenu size={17} /> : <IconShare size={15} />}>
          {(close) => actions.map((action) => (
            <MenuItem key={action.label} icon={action.icon} href={action.href} download={!!action.href} onSelect={() => { close(); action.onSelect?.(); }}>
              {action.label}
            </MenuItem>
          ))}
        </Menu>
      )}
      {posterOpen !== null && (
        <Suspense fallback={null}>
          <PosterSheet key={poster} poster={poster} title={target.title} open={posterOpen} onClose={() => setPosterOpen(false)} />
        </Suspense>
      )}
      {toast}
    </>
  );
}

function ActionsSheet({ open, onClose, label, actions }: { open: boolean; onClose: () => void; label: string; actions: Action[] }) {
  const row = "flex h-[52px] w-full items-center gap-3.5 rounded-tile px-3 text-left text-[16px] text-ink transition-colors active:bg-bg-sunk";
  return (
    <Sheet open={open} onClose={onClose} label={label}>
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
