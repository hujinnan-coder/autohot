import type { MentionRun } from "@aihot/contracts/mentions";
import type { SiteItemDetail } from "@aihot/contracts/site";
import { readingGuide } from "@aihot/industry/reading-guide";
import { IconExternal } from "../../components/icons";
import { MentionText } from "../../components/ui/MentionText";
import { MoreLink } from "../../components/ui/Page";
import { fullDateTime } from "../../lib/format";

// 只排除重复文本，保留金额小数点、正负号、百分号等。整段显示，避免删掉前句里的限定条件。
export function addsContext(text: string | null | undefined, ...shown: (string | null | undefined)[]) {
  const key = (s: string) => s.normalize("NFKC").replace(/[\s。，,、；;：:“”「」]/g, "");
  const candidate = text && key(text);
  return !!candidate && !shown.some(s => s && key(s).includes(candidate));
}

export function backgroundFor(item: SiteItemDetail) {
  if (!item.storyDigest || !item.story || item.body || item.readingMode === "summary-only") return;
  const { text } = item.storyDigest;
  if (!addsContext(text, item.title, item.summary, item.reason)) return;
  // 单篇综述有时第一段逐字重复导读。只略过这段，保留后续事实的完整上下文。
  const [lead, ...rest] = text.split(/\n\s*\n/);
  return rest.length && !addsContext(lead, item.summary)
    ? { ...item.storyDigest, text: rest.join("\n\n") } : item.storyDigest;
}

/** 事件综述和站点提供的查阅方法与原报道分开署明。 */
export function ArticleContext({ item, digest, runs }: {
  item: SiteItemDetail;
  digest: SiteItemDetail["storyDigest"];
  runs: MentionRun[];
}) {
  const guide = item.summary && !item.corrections?.length ? readingGuide(item.title, item.summary, digest?.text) : null;
  return (
    <>
      {digest && item.story && (
        <section className="mt-8 border-t border-line pt-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-[18px] font-bold text-ink">事件背景</h2>
            <MoreLink to={`/story/${item.story.publicId}`}>查看时间线</MoreLink>
          </div>
          <div className="mt-1 flex flex-wrap gap-x-2 text-[12px] text-ink-3">
            <span>AI 综述 · 依据 {digest.reportCount} 篇报道</span>
            {digest.updatedAt && <time dateTime={digest.updatedAt}>{fullDateTime(digest.updatedAt)} 更新</time>}
          </div>
          <p className="mt-3 whitespace-pre-line text-[16px] leading-[1.85] text-ink [overflow-wrap:anywhere] lg:text-[17px]">
            <MentionText runs={runs} />
          </p>
        </section>
      )}
      {guide && (
        <section className="mt-6 rounded-card bg-bg-sunk px-4 py-3.5 sm:px-5 sm:py-4">
          <h2 className="text-[14px] font-semibold text-ink">
            <span className="font-medium text-ink-3">从业参考 · </span>{guide.title}
          </h2>
          <p className="mt-1.5 text-[14.5px] leading-[1.75] text-ink-2">{guide.note}</p>
          {guide.links?.length ? (
            <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1">
              {guide.links.map(link => (
                <a key={link.url} href={link.url} target="_blank" rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[13px] font-medium text-accent hover:text-accent-ink touch:min-h-11">
                  {link.name}<IconExternal size={13} />
                </a>
              ))}
            </div>
          ) : null}
        </section>
      )}
    </>
  );
}
