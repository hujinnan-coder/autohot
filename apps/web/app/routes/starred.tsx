import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link, useLocation } from "react-router";
import type { ItemAvailability } from "@aihot/contracts/site";
import { shortAddresses } from "@aihot/contracts/addresses";
import { SITE } from "@aihot/site";
import { Presence } from "../components/ui/Presence";
import { edgeTtl } from "../lib/api.server";
import { animateFrom, reducedMotion } from "../lib/motion";
import { pageMeta } from "../lib/seo";
import { exportBundle, importBundle, removeStar, restoreStar, useFontPreference, useReadSet, useStarred, useThemePreference, type ImportReport, type RemovedStar } from "../lib/local-state";
import { fullDateTime } from "../lib/format";
import { IconBookmark, IconDownload, IconClose } from "../components/icons";
import { readSnapshot, restoreAnchor, useSaveOnLeave } from "../lib/restore";
import { PhoneBar } from "../components/shell/PhoneBar";
import type { Screen } from "../components/shell/screens";
import { webModules } from "../site-modules";

export const handle: Screen = { tab: "me", name: "收藏" };

export function headers() {
  return edgeTtl(300);
}

export function meta() {
  return pageMeta({ title: "我的收藏", description: `收藏的 ${SITE.name} 内容，适合稍后阅读和回看。`, path: "/starred", noindex: true });
}

function reportText(r: ImportReport): string {
  const parts = [`新增收藏 ${r.starredAdded} 条`, `已读记录 ${r.readAdded} 条`];
  if (r.starredSkipped || r.readSkipped) parts.push(`有 ${r.starredSkipped + r.readSkipped} 条没导入（超出数量上限或格式不对）`);
  if (r.themeApplied) parts.push("已沿用导入的深浅色设置");
  if (r.fontApplied) parts.push("已沿用导入的字体设置");
  if (r.readFailed) parts.push("已读记录没能保存（原记录无法读取、浏览器存储已满或不可用）");
  return parts.join("，");
}

const backups = () => webModules().flatMap(m => m.localBackup ? [{ name: m.name, backup: m.localBackup }] : []);
function subscribeBackups(onChange: () => void) {
  const stop = backups().map(({ backup }) => backup.subscribe(onChange));
  return () => stop.forEach(fn => fn());
}

export default function StarredPage() {
  const starred = useStarred();
  const read = useReadSet();
  const theme = useThemePreference();
  const font = useFontPreference();
  const hasExtras = useSyncExternalStore(subscribeBackups, () => backups().some(({ backup }) => !!backup.read()?.length), () => false);
  const hasData = starred.length || read.size || theme || font || hasExtras;
  const [importing, setImporting] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [availability, setAvailability] = useState<Record<string, ItemAvailability>>({});
  const [removed, setRemoved] = useState<RemovedStar[]>([]);
  const [editError, setEditError] = useState("");
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => setMounted(true), []);

  const starredIds = starred.map((s) => s.id).join(",");
  useEffect(() => {
    if (!mounted || !starredIds) return;
    const controller = new AbortController();
    // Batches of 100: a request line with all 500 ids is longer than the front servers accept.
    const ids = starredIds.split(",");
    const batches: string[][] = [];
    for (let i = 0; i < ids.length; i += 100) batches.push(ids.slice(i, i + 100));
    Promise.all(
      batches.map((batch) =>
        fetch(`/api/site/items/availability?ids=${encodeURIComponent(batch.join(","))}`, { signal: controller.signal })
          .then((r) => (r.ok ? (r.json() as Promise<Record<string, ItemAvailability>>) : {}))
          .catch(() => ({})),
      ),
    ).then((parts) => {
      if (!controller.signal.aborted) setAvailability(Object.assign({}, ...parts));
    });
    return () => controller.abort();
  }, [mounted, starredIds]);

  // Back from an item: the list renders only after mounting (it lives in this browser), so the
  // position comes back once it is there, by the same card anchor the other lists use.
  const historyKey = useLocation().key;
  useLayoutEffect(() => {
    if (!mounted || starred.length === 0) return;
    const snap = readSnapshot<null>(historyKey);
    if (snap) restoreAnchor(snap.anchor, snap.scrollY);
  }, [mounted, historyKey]);
  useSaveOnLeave(historyKey, () => null);

  // Only the visible neighbours below the removed card move into its place. Read all positions
  // before starting any transitions, including positions partway through an earlier removal.
  const moving = useRef<Array<{ row: Element; top: number }>>([]);
  const remove = (button: HTMLButtonElement, id: string) => {
    moving.current = [];
    if (!reducedMotion()) {
      const card = button.closest("li")!;
      const edge = innerHeight + card.offsetHeight;
      let row = card.nextElementSibling;
      while (row) {
        const top = row.getBoundingClientRect().top;
        if (top > edge) break;
        moving.current.push({ row, top });
        row = row.nextElementSibling;
      }
    }
    const removal = removeStar(id);
    if (removal) {
      setRemoved(prev => [...prev, removal]);
      setEditError("");
    } else {
      moving.current = [];
      setEditError("未能移除，请检查浏览器存储后重试。");
    }
  };
  const undo = () => {
    const result = restoreStar(removed.at(-1)!);
    if (result === true) {
      setRemoved(prev => prev.slice(0, -1));
      setEditError("");
    } else setEditError(result === "full" ? "收藏已满，请腾出位置再撤销。" : "未能恢复，请检查浏览器存储后重试。");
  };
  useLayoutEffect(() => {
    const rows = moving.current;
    moving.current = [];
    const moves = rows.map(({ row, top }) => ({ row, dy: top - row.getBoundingClientRect().top }));
    const animations = moves.map(({ row, dy }) => dy > 0 ? animateFrom(row, { translate: `0 ${dy}px` }) : null);
    return () => animations.forEach((animation) => animation?.cancel());
  }, [starred]);

  const doExport = () => {
    const bundle = exportBundle();
    for (const { name, backup } of backups()) {
      const values = backup.read();
      if (!values) {
        setNotice({ kind: "error", text: `${backup.label}暂时无法读取，请检查浏览器存储后再导出。` });
        return;
      }
      (bundle.modules ??= {})[name] = values;
    }
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${SITE.mcpPrefix}-local-data-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const doImport = async (file: File | undefined) => {
    if (!file) return;
    setImporting(true);
    setNotice(null);
    try {
      const report = importBundle(await file.text());
      const parts = [reportText(report)];
      let failed = report.readFailed;
      for (const { name, backup } of backups()) {
        const incoming = report.modules?.[name];
        if (incoming === undefined) continue;
        if (!Array.isArray(incoming)) {
          failed = true;
          parts.push(`${backup.label}格式不对，已跳过`);
          continue;
        }
        try {
          const { added, skipped } = await backup.merge(incoming);
          parts.push(`新增${backup.label} ${added} 条${skipped ? `，跳过 ${skipped} 条（超限或格式不对）` : ""}`);
        } catch (error) {
          failed = true;
          parts.push(error instanceof Error ? error.message : `${backup.label}未导入，请重试`);
        }
      }
      setNotice({ kind: failed ? "error" : "ok", text: parts.join("，") });
    } catch (e) {
      setNotice({ kind: "error", text: e instanceof Error ? e.message : "导入失败" });
    } finally {
      setImporting(false);
    }
  };

  // Imports from elsewhere that the site's modules offer.
  const importFrom = (run: () => Promise<{ ok: boolean; text: string }>) =>
    run().then(
      (r) => setNotice({ kind: r.ok ? "ok" : "error", text: r.text }),
      (err: Error) => setNotice({ kind: "error", text: err.message }),
    );

  const action = "pressable min-h-11 text-[13px] font-medium text-accent hover:underline disabled:opacity-50";
  const Account = webModules().find((m) => m.account && (m.accountPlaces?.includes("starred") ?? true))?.account;
  const merged = ["收藏", "已读记录", ...backups().map(({ backup }) => backup.label)].join("、");
  return (
    <div className="pb-12">
      <PhoneBar back={{ to: "/more", label: "我的" }} title="收藏" />
      <header className="flex flex-col gap-2 pb-4 pt-3 sm:flex-row sm:items-start sm:justify-between lg:pt-1">
        <div>
          <h1 data-page-title="" className="text-[24px] font-semibold leading-[1.3] text-ink">收藏</h1>
          <p className="mt-1.5 text-[13px] text-ink-3">{`收藏的 ${SITE.name} 内容，适合稍后阅读和回看。`}</p>
        </div>
      </header>
      <section id="backup" aria-label="本机数据与备份" className="scroll-mt-20 rounded-tile border border-line bg-surface px-4 pb-3">
        <div className="flex flex-wrap items-center gap-x-4">
          <h2 className="mr-auto text-[14px] font-medium leading-[44px] text-ink">本机数据与备份</h2>
          {webModules().flatMap((m) => m.starredImports ?? []).map((i) => (
            <button key={i.label} type="button" onClick={() => importFrom(i.run)} className={action}>
              {i.label}
            </button>
          ))}
          <button type="button" disabled={importing} onClick={() => fileRef.current?.click()} className={action}>
            {importing ? "正在导入…" : "导入文件"}
          </button>
          {mounted && hasData && (
            <button type="button" disabled={importing} onClick={doExport} className={`${action} inline-flex items-center gap-1`}>
              <IconDownload size={13} /> 导出
            </button>
          )}
          <input ref={fileRef} type="file" accept="application/json,.json" hidden aria-label="选择本机备份文件" onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = "";
            void doImport(file);
          }} />
        </div>
        <p className="text-[12.5px] leading-relaxed text-ink-3">数据只保存在这个浏览器里，换设备或清除数据前请先导出。备份包含{merged}、外观和字体。导入时合并去重，保留本机已有收藏和已设置的外观、字体。</p>
      </section>
      {Account && <Account place="starred" />}
      {(removed.length > 0 || editError) && (
        <div className="fixed bottom-[calc(64px+env(safe-area-inset-bottom))] left-1/2 z-50 flex w-max max-w-[calc(100%_-_32px)] -translate-x-1/2 items-center gap-1 rounded-tile bg-ink pl-4 text-[14px] text-bg shadow-[var(--shadow-pop)] lg:bottom-8">
          <span role="status" className="min-w-0 py-2">{editError || `已移除 ${removed.length} 条收藏`}</span>
          {removed.length > 0 && <button type="button" onClick={undo} className="h-11 shrink-0 px-2 font-semibold underline">撤销</button>}
          <button type="button" aria-label="关闭移除提示" onClick={() => { setRemoved([]); setEditError(""); }} className="grid size-11 shrink-0 place-items-center"><IconClose size={15} /></button>
        </div>
      )}
      <Presence show={!!notice} kind="notice">
        <div
          role="status"
          className={`mt-3 flex items-start justify-between gap-3 rounded-tile px-4 py-2.5 text-[13px] ${notice?.kind === "ok" ? "bg-accent-soft text-accent-ink dark:text-accent" : "bg-hot-soft text-hot"}`}
        >
          {notice?.text}
          <button type="button" aria-label="关闭" onClick={() => setNotice(null)} className="shrink-0 opacity-70 hover:opacity-100">
            <IconClose size={14} />
          </button>
        </div>
      </Presence>
      {!mounted ? null : starred.length === 0 ? (
        <div className="anim-swap-in mt-3 flex flex-col items-center rounded-card border border-dashed border-line-strong px-6 py-12 text-center">
          <IconBookmark size={20} className="text-ink-4" />
          <p className="mt-3 text-[13px] text-ink-3">还没有收藏内容。点开任意一条内容，在详情页点击收藏即可添加。</p>
          <Link to="/" className="mt-4 text-[12.5px] font-medium text-accent hover:text-accent-ink">
            去看精选 →
          </Link>
        </div>
      ) : (
        <ul className="mt-3 lg:space-y-3">
          {starred.map((s) => {
            const current = availability[s.id];
            const status = current?.status;
            const unavailable = status === "unavailable";
            return (
              <li key={s.id} data-card-key={s.id} className={`relative border-b border-line-soft py-4 lg:card lg:px-[18px] lg:py-[15px] ${unavailable ? "opacity-70" : "lg:card-hover"}`}>
                <div className="flex items-center gap-2 text-[12.5px] text-ink-4">
                  <span className="min-w-0 truncate text-ink-3">{current?.sourceName ?? s.sourceName}</span>
                  {s.publishedAt && <span className="num shrink-0">· {fullDateTime(s.publishedAt)}</span>}
                  <span className="ml-auto hidden shrink-0 sm:inline">
                    收藏于 <span className="num">{fullDateTime(s.savedAt)}</span>
                  </span>
                  <button type="button" aria-label="取消收藏" title="取消收藏" onClick={(e) => remove(e.currentTarget, s.id)} className="relative z-10 -my-1 ml-auto grid size-7 shrink-0 place-items-center rounded-full text-ink-4 transition-colors hover:bg-bg-sunk hover:text-ink sm:ml-0">
                    <IconClose size={14} />
                  </button>
                </div>
                <h2 className="mt-1.5 text-[16px] font-[650] leading-[1.55] text-ink">
                  {unavailable ? (
                    s.title
                  ) : (
                    <Link viewTransition to={`/items/${s.id}`} className="transition-colors after:absolute after:inset-0 after:content-[''] hover:text-accent">
                      {s.title}
                    </Link>
                  )}
                </h2>
                {s.summary && <p className="mt-1.5 line-clamp-2 text-[14px] leading-[1.75] text-ink-3">{shortAddresses(s.summary)}</p>}
                {unavailable && <p className="mt-2 text-[12.5px] text-hot">这条内容已经下架，收藏会一直保留，直到你手动移除。</p>}
                {status === "summary-only" && <p className="mt-2 text-[12.5px] text-amber-ink">这条内容现在只提供摘要。</p>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
