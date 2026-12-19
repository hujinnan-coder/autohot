// Reader downloads use the same public text and links as the pages, without the Agent instructions.
import type { HotResponse, ReportCitation, ReportDetail, StoryDetail } from "@aihot/contracts/site";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import { SITE } from "@aihot/site";
import { dailyUrl, itemUrl, siteUrl, storyUrl } from "./links.ts";

function text(value: string): string {
  // Titles and excerpts are plain text, including any brackets, markup or line breaks from a source.
  return value.trim().replace(/\s+/g, " ").replaceAll("&", "&amp;").replace(/[\\`*_\[\]()<>~#|]/g, "\\$&")
    .replace(/^[-+=]/, "\\$&").replace(/^(\d+)\.(?= )/, "$1\\.");
}

export { text as markdownText };

function link(title: string, href: string): string {
  const url = URL.parse(href);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return text(title);
  return `[${text(title)}](${url.href.replaceAll("(", "%28").replaceAll(")", "%29")})`;
}

const stamp = (at: string) => `${beijingDate(at)} ${beijingTime(at)}`;

function download(name: string, url: string, blocks: string[]) {
  return { filename: `${SITE.mcpPrefix}-${name}.md`, url, body: [...blocks, "> 标题、摘要或综述含 AI 整理内容，重要事实请对照原文核实。"].join("\n\n") + "\n" };
}

export function hotMarkdown(hot: HotResponse) {
  if (!hot.entries.length) return null;
  const url = siteUrl("/hot");
  const blocks = [
    `# ${text(SITE.name)} 热点榜`,
    `${link("查看实时榜单", url)} · 过去 ${hot.windowHours} 小时${hot.computedAt ? ` · 北京时间 ${stamp(hot.computedAt)} 更新` : ""}`,
  ];
  for (const e of hot.entries) {
    blocks.push(`## ${e.rank}. ${link(e.story.title, storyUrl(e.story.publicId))}`,
      `热度 ${Math.round(e.heat)} · ${e.sourceCount} 个来源 · ${e.participantCount} 位参与者`);
    if (e.summary) blocks.push(text(e.summary));
    if (e.latest && e.latest !== e.summary && e.latest !== e.story.title) blocks.push(`**最新进展** ${text(e.latest)}`);
  }
  return download("hot", url, blocks);
}

export function storyMarkdown(story: Omit<StoryDetail, "whyHot" | "heat" | "topics" | "mentions">) {
  const url = storyUrl(story.publicId);
  const blocks = [
    `# ${text(story.title)}`,
    `${link(`${SITE.name} · 事件详情`, url)} · ${story.sourceCount} 个来源 · ${story.reportCount} 篇报道 · 时间为北京时间`,
  ];
  if (story.digest) blocks.push("## AI 综述", text(story.digest));
  else if (story.summary) blocks.push("## 事实说明", text(story.summary));
  else if (story.excerpt) blocks.push(`## 报道摘要 · ${text(story.excerpt.sourceName)}`, text(story.excerpt.text));
  if (story.latest && story.latest !== story.title) {
    blocks.push(`## 最新进展${story.latestAt ? ` · ${stamp(story.latestAt)}` : ""}`,
      story.latestReport ? link(story.latest, itemUrl(story.latestReport.id)) : text(story.latest));
  }
  if (story.developments.length > 1 || story.developments.some((d) => d.chain.length)) {
    blocks.push("## 事件进展", story.developments.map((d) => {
      const rep = d.representative;
      const first = d.chain.find(r => r.id === d.firstReportId);
      const earliest = first ? `  \n  ${first.undated ? "最早收录" : "最早报道"} · ${stamp(first.publishedAt)} · ${link(first.source.name, itemUrl(first.id))}` : "";
      return `- ${link(d.title, itemUrl(rep.id))} · 代表报道 · ${text(rep.source.name)} · ${rep.undated ? "收录于 " : ""}${stamp(rep.publishedAt)}${earliest}`;
    }).join("\n"));
  }
  blocks.push("## 报道时间线", story.timeline.map((r) => {
    const heading = `- ${r.undated ? "收录于 " : ""}${stamp(r.publishedAt)} · ${text(r.source.name)}${r.source.firstParty ? "（一手）" : ""} · ${link(r.title, itemUrl(r.id))}`;
    const summary = r.summary && r.summary !== story.excerpt?.text ? `  \n  ${text(r.summary)}` : "";
    const corrections = r.corrections?.map(c => `  \n  事实更正 · ${stamp(c.at)} · ${text(c.note)}`).join("") ?? "";
    return heading + summary + corrections;
  }).join("\n"));
  if (story.related.length) blocks.push("## 相关事件", story.related.map((s) => `- ${link(s.title, storyUrl(s.publicId))}`).join("\n"));
  return download(`story-${story.publicId}`, url, blocks);
}

function citation(c: ReportCitation): string {
  const title = c.itemId ? link(c.title, itemUrl(c.itemId)) : text(c.title);
  const source = c.sourceUrl ? link(c.sourceName || "原文", c.sourceUrl) : text(c.sourceName);
  const parts = [title, source];
  if (c.storyId) parts.push(link("事件详情", storyUrl(c.storyId)));
  if (c.followUp) parts.push(link(`跟进 ${c.followUp} 日报`, dailyUrl(c.followUp)));
  return parts.filter(Boolean).join(" · ");
}

export function dailyMarkdown(report: ReportDetail) {
  const url = dailyUrl(report.key);
  const blocks = [`# ${text(SITE.name)} 日报 · ${report.key}`, link(`第 ${report.issueNumber} 期`, url)];
  const seen = new Set<string>();
  const key = (c: ReportCitation) => c.itemId ?? c.title;
  const lead = report.leadItemId && report.sections.flatMap((s) => s.items).find((c) => c.available && c.itemId === report.leadItemId);
  if (!lead && report.lead) {
    blocks.push(`## ${text(report.lead.title)}`);
    if (report.lead.leadParagraph) blocks.push(text(report.lead.leadParagraph));
  }
  // As on the front page, the lead gets its own space. Highlights outside the sections are extra picks.
  const sections = [...report.sections, { label: "今日看点", items: report.highlights }];
  if (lead) sections.unshift({ label: "头条", items: [report.lead
    ? { ...lead, title: report.lead.title, summary: report.lead.leadParagraph || lead.summary }
    : lead] });
  for (const section of sections) {
    let started = false;
    for (const c of section.items) {
      if (!c.available || seen.has(key(c))) continue;
      seen.add(key(c));
      if (!started) blocks.push(`## ${text(section.label)}`);
      started = true;
      blocks.push(`### ${citation(c)}`);
      if (c.summary) blocks.push(text(c.summary));
      const related = c.related?.filter((r) => r.available);
      if (related?.length) blocks.push(related.map((r) => `- 相关报道 · ${citation(r)}`).join("\n"));
    }
  }
  const flashes = report.flashes.filter((c) => c.available);
  if (flashes.length) blocks.push("## 快讯", flashes.map((c) => `- ${citation(c)}`).join("\n"));
  if (!report.lead && !seen.size && !flashes.length) blocks.push("本期暂无可展示的内容。");
  return download(`daily-${report.key}`, url, blocks);
}
