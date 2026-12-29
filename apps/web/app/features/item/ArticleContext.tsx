import type { MentionRun } from "@aihot/contracts/mentions";
import type { SiteItemDetail } from "@aihot/contracts/site";
import { articleFigures } from "@aihot/industry/article-figures";
import { addsContext } from "./article-context";
import { readingGuide } from "@aihot/industry/reading-guide";
import { IconExternal } from "../../components/icons";
import { MentionText } from "../../components/ui/MentionText";
import { MoreLink } from "../../components/ui/Page";
import { fullDateTime } from "../../lib/format";

export { addsContext, backgroundFor } from "./article-context";

/** 事件综述和站点提供的查阅方法与原报道分开署明。 */
export function ArticleContext({ item, digest, runs }: {
  item: SiteItemDetail;
  digest: SiteItemDetail["storyDigest"];
  runs: MentionRun[];
}) {
  const usable = !item.originalSuppressed && !item.corrections?.length && item.readingMode !== "summary-only";
  const guide = usable && item.summary ? readingGuide(item.title, item.summary, digest?.text) : null;
  const figures = usable && item.summary ? articleFigures(item.summary, digest?.text) : [];
  const details = usable ? item.detailFacts?.filter(text => addsContext(text, item.title, item.summary, item.reason, digest?.text)) : [];
  const terms = usable ? item.purchaseTerms : [];
  const different = terms && new Set(terms.filter(t => t.text.includes("免息")).map(t => t.text.split("，")[0])).size > 1;
  return (
    <>
      {details && details.length > 0 && (
        <section className="mt-6 border-t border-line pt-4">
          <h2 className="text-[16px] font-semibold text-ink">本文补充 <span className="text-[12px] font-normal text-ink-3">· AI 根据原文整理</span></h2>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-[15px] leading-[1.8] text-ink-2 marker:text-accent">
            {details.map(text => <li key={text}>{text}</li>)}
          </ul>
        </section>
      )}
      {terms && terms.length > 0 && (
        <section className="mt-6 border-t border-line pt-5">
          <h2 className="text-[17px] font-bold text-ink">购车权益条件</h2>
          <p className="mt-1 text-[13px] leading-relaxed text-ink-3">
            {different ? "各家报道的免息方案有差异，请按具体版本和办理日期核实。" : "以下为报道当时披露的方案，适用版本与有效期以活动条款为准。"}
          </p>
          <ul className="mt-1 divide-y divide-line-soft">
            {terms.map(term => (
              <li key={term.text} className="py-2.5">
                <p className="text-[15px] leading-relaxed text-ink">{term.text}</p>
                <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-ink-3">
                  {term.sources.map(s => (
                    <a key={s.url} href={s.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:text-accent touch:min-h-11">
                      {s.name} · {fullDateTime(s.publishedAt).slice(0, 10)}<IconExternal size={12} />
                    </a>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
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
      {figures.length > 0 && (
        <section className="mt-5 border-l-2 border-accent pl-4">
          <h2 className="mb-1 text-[13px] font-semibold text-ink-3">按报道数据测算</h2>
          {figures.map(line => <p key={line} className="text-[15px] leading-[1.8] text-ink-2">{line}</p>)}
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
