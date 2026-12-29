import { defineWebModule } from "@aihot/web/modules";
import { IconHeart } from "@aihot/web/components/icons";

import { indexMentions, linkMentions } from "@aihot/contracts/mentions";
import type { ReportDetail, TopicPage } from "@aihot/contracts/site";
import { Link } from "react-router";
import { backup, useFollowAction, useFollowing } from "./web/store.ts";

function TopicFollow({ topic, brandTopic }: Pick<TopicPage, "topic" | "brandTopic">) {
  const company = topic.group === "company" ? topic : topic.group === "model" ? brandTopic : null;
  const following = useFollowing();
  const { toggle, message, pending } = useFollowAction();
  if (!company) return null;
  const on = following.includes(company.slug);
  const target = topic.group === "model" ? `所属品牌 · ${company.name}` : "";
  return (
    <>
      <button type="button" aria-pressed={on} aria-label={`${on ? "取消关注" : "关注"}${target || company.name}`}
        disabled={pending} aria-busy={pending} onClick={() => toggle(company.slug)}
        className={`pressable min-h-11 rounded-full px-4 text-[14px] font-medium ${on ? "bg-accent-soft text-accent-ink" : "bg-accent text-accent-contrast"}`}>
        {pending ? "正在核对名额…" : (on ? "已关注" : "＋关注") + target}
      </button>
      {message && <p role="alert" className="basis-full text-[13px] text-hot">{message} <Link to="/following" className="text-accent underline">管理关注</Link></p>}
    </>
  );
}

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
  topicAction: TopicFollow,
  localBackup: backup,
  dailyLinks: DailyLinks,
  // 电脑侧栏“内容”里收藏的后面；手机上放在“我的”页的工具行里。
  sidebar: { section: "内容", items: [{ to: "/following", label: "关注", icon: IconHeart }] },
  tools: [{ to: "/following", label: "关注", icon: <IconHeart size={20} /> }],
});
