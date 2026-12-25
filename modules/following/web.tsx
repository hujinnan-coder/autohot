import { defineWebModule } from "@aihot/web/modules";
import { IconHeart } from "@aihot/web/components/icons";

import { indexMentions, linkMentions } from "@aihot/contracts/mentions";
import type { ReportDetail } from "@aihot/contracts/site";
import { useFollowing } from "./web/store.ts";

// Only this browser knows the followed slugs. Keep ambiguity handling of the issue's own links.
function DailyLinks({ report }: { report: ReportDetail }) {
  const followed = useFollowing();
  if (!followed.length || !report.mentions?.length) return null;
  const paths = new Set(followed.map(slug => `/topics/${slug}`));
  const index = indexMentions(report.mentions);
  const matches = report.sections.flatMap(section => section.items).filter(item =>
    item.available && item.itemId && linkMentions([item.title, item.summary], index, Infinity)
      .some(runs => runs.some(run => typeof run !== "string" && paths.has(run.href))));
  if (!matches.length) return null;
  return (
    <details className="border-b border-line py-3 text-sm text-ink-2">
      <summary className="cursor-pointer py-1 text-accent">我的关注 · 本期提及 {matches.length} 条</summary>
      <p className="py-1 text-xs text-ink-3">仅按本浏览器的关注标记。取消关注或清除本站数据即可移除对应提示。</p>
      <ul>{matches.map(item => <li key={item.itemId}><a href={`#r-${item.itemId}`} className="block py-2 hover:text-accent">{item.title}</a></li>)}</ul>
    </details>
  );
}

export default defineWebModule({
  name: "following",
  dailyLinks: DailyLinks,
  // 电脑侧栏“内容”里收藏的后面；手机上放在“我的”页的工具行里。
  sidebar: { section: "内容", items: [{ to: "/following", label: "关注", icon: IconHeart }] },
  tools: [{ to: "/following", label: "关注", icon: <IconHeart size={20} /> }],
});
