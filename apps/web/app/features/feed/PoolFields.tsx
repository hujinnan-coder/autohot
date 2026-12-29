import { useEffect, useState } from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router";
import type { PoolResponse } from "@aihot/contracts/site";
import { IconChevronDown, IconCopy } from "../../components/icons";
import { historyIndex } from "../../components/shell/screens";
import { buttonClass, ToggleChip } from "../../components/ui/Controls";
import { Sheet } from "../../components/ui/Sheet";
import { notify } from "../../components/ui/Toast";
import { KEYS, readRaw, STORAGE_WRITE_FAILED, writeRaw } from "../../lib/local-state";
import { filterParams, listPath } from "../../lib/seo";
import { shareLink } from "../share/ShareActions";

/** The same address for sharing, metadata and changing scope. Only a scope change resets paging. */
export function poolPath(f: PoolResponse["filters"], page: number, fields = f.fields ?? []) {
  return listPath("/all", { ...filterParams(f), fields: fields.join(","), q: f.q,
    tab: f.q && f.tab === "relevance" ? "relevance" : null, page: page > 1 ? page : null });
}

export function rememberFields(fields: string[]) {
  if (!writeRaw(KEYS.poolFields, fields.join(",") || null)) notify(STORAGE_WRITE_FAILED);
}

export function PoolFields({ data }: { data: PoolResponse }) {
  const { filters, fieldOptions: options = [] } = data;
  const active = filters.fields ?? [];
  const [draft, setDraft] = useState<string[] | null>(null);
  const navigate = useNavigate();
  const location = useLocation();
  const action = useNavigationType();
  // Only a fresh visit to the bare list uses the preference. Never overwrite it just by
  // opening a shared link, an old category/tag URL or a previous entry in browser history.
  useEffect(() => {
    if (location.search || (action === "POP" && historyIndex() > 0)) return;
    const saved = readRaw(KEYS.poolFields)?.split(",");
    if (!saved) return;
    const valid = options.filter(f => saved.includes(f.slug)).map(f => f.slug);
    if (valid.length) void navigate(poolPath(filters, 1, valid), { replace: true });
  }, []);

  function apply(fields: string[]) {
    rememberFields(fields);
    setDraft(null);
    if (fields.join(",") !== active.join(",")) void navigate(poolPath(filters, 1, fields));
  }
  const names = options.filter(f => active.includes(f.slug)).map(f => f.name);
  const label = names.length > 2 ? `${names[0]}等 ${names.length} 个` : names.join("、") || "全部方向";
  return (
    <div className="mb-3 flex items-center gap-2 text-[13px] lg:gap-3">
      <button type="button" aria-haspopup="dialog" aria-expanded={draft !== null} title={names.join("、") || "全部方向"}
        className={`inline-flex min-h-11 min-w-0 items-center gap-1.5 rounded-full px-3.5 font-medium lg:min-h-9 ${names.length ? "bg-accent-soft text-accent" : "bg-well text-ink-2 hover:bg-bg-sunk"}`}
        onClick={() => setDraft(active)}>
        <span className="shrink-0">阅读范围</span>
        <span className="truncate">{label}</span>
        <IconChevronDown className="shrink-0" size={14} />
      </button>
      {names.length > 0 && <>
        <button type="button" className="min-h-11 shrink-0 text-ink-3 hover:text-ink lg:min-h-9" onClick={() => apply([])}>清除范围</button>
        <button type="button" title="复制链接" className="ml-auto inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 text-accent hover:underline lg:min-h-9"
          onClick={() => void shareLink("全部动态", poolPath(filters, data.page)).copyLink()}>
          <IconCopy size={16} /><span className="sr-only lg:not-sr-only">复制链接</span>
        </button>
      </>}
      <Sheet centered open={draft !== null} onClose={() => setDraft(null)} title="阅读范围">
        <div className="px-5 sm:w-[520px]">
          <p className="mb-4 text-[13px] leading-relaxed text-ink-3">符合任一方向即可。可多选，本机会记住你的选择。</p>
          <div className="flex flex-wrap gap-2" role="group" aria-label="行业方向">
            {options.map(({ slug, name }) => (
              <ToggleChip key={slug} on={!!draft?.includes(slug)}
                onToggle={() => setDraft(prev => prev?.includes(slug) ? prev.filter(s => s !== slug) : [...(prev ?? []), slug])}>
                {name}
              </ToggleChip>
            ))}
          </div>
          <div className="sticky bottom-0 flex items-center justify-between gap-3 bg-surface pb-1 pt-4">
            <button type="button" className={buttonClass()} onClick={() => setDraft([])}>不限方向</button>
            <button type="button" className={buttonClass("primary")}
              onClick={() => apply(options.filter(f => draft?.includes(f.slug)).map(f => f.slug))}>
              {draft?.length ? `应用 ${draft.length} 个方向` : "查看全部方向"}
            </button>
          </div>
        </div>
      </Sheet>
    </div>
  );
}
