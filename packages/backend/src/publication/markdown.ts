// Reader downloads use the same public text and links as the pages, without the Agent instructions.
import { WEIBO_PROFILE, type HotResponse, type ReportCitation, type ReportDetail, type StoryDetail, type StoryReportView } from "@aihot/contracts/site";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import { SITE } from "@aihot/site";
import { dailyUrl, itemUrl, readerWeiboLink, siteUrl, storyUrl } from "./links.ts";

function text(value: string): string {
  // Titles and excerpts are plain text, including any brackets, markup or line breaks from a source.
  return value.trim().replace(/\s+/g, " ").replaceAll("&", "&amp;").replace(/[\\`*_\[\]()<>~#|]/g, "\\$&")
    .replace(/^[-+=]/, "\\$&").replace(/^(\d+)\.(?= )/, "$1\\.");
}

export { text as markdownText };

function markdownUrl(href: string): string | null {
  const url = URL.parse(href);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return null;
  return url.href.replaceAll("(", "%28").replaceAll(")", "%29");
}

export function markdownOriginal(href: string) {
  const url = markdownUrl(readerWeiboLink(href));
  return url && { url, profile: WEIBO_PROFILE.test(url) };
}

function link(title: string, href: string): string {
  const url = markdownUrl(href);
  return url ? `[${text(title)}](${url})` : text(title);
}

const stamp = (at: string) => `${beijingDate(at)} ${beijingTime(at)}`;

function download(name: string, url: string, blocks: string[]) {
  return { filename: `${SITE.mcpPrefix}-${name}.md`, url, body: [...blocks, "> 标题、摘要或综述含 AI 整理内容，重要事实请对照原文核实。"].join("\n\n") + "\n" };
}

export function hotMarkdown(hot: HotResponse, options: { includeEmpty: true }): ReturnType<typeof download>;
export function hotMarkdown(hot: HotResponse): ReturnType<typeof download> | null;
export function hotMarkdown(hot: HotResponse, options?: { includeEmpty: true }) {
  if (!hot.entries.length && !options?.includeEmpty) return null;
  const url = siteUrl("/hot");
  const blocks = [
    `# ${text(SITE.name)} 热点榜`,
    `${link("查看实时榜单", url)} · 过去 ${hot.windowHours} 小时${hot.computedAt ? ` · 北京时间 ${stamp(hot.computedAt)} 更新` : ""}`,
  ];
  if (!hot.entries.length) blocks.push("当前没有符合上榜条件的事件。");
  for (const e of hot.entries) {
    blocks.push(`## ${e.rank}. ${link(e.story.title, storyUrl(e.story.publicId))}`,
      `热度 ${Math.round(e.heat)} · ${e.sourceCount} 个来源 · ${e.participantCount} 位参与者`);
    if (e.summary) blocks.push(text(e.summary));
    if (e.latest && e.latest !== e.summary && e.latest !== e.story.title) blocks.push(`**最新进展** ${text(e.latest)}`);
  }
  return download("hot", url, blocks);
}

type StoryDocument = Omit<StoryDetail, "whyHot" | "heat" | "topics" | "mentions" | "timeline"> & {
  timeline: Array<StoryReportView & { originalUrl?: string }>;
};

export function storyMarkdown(story: StoryDocument) {
  const url = storyUrl(story.publicId);
  const blocks = [
    `# ${text(story.title)}`,
    `${link(`${SITE.name} · 事件详情`, url)} · ${story.sourceCount} 个来源 · ${story.reportCount} 篇报道 · 时间为北京时间`,
  ];
  if (story.digest) blocks.push(`## AI 综述${story.digestUpdatedAt ? ` · 更新于 ${stamp(story.digestUpdatedAt)}` : ""}`, text(story.digest));
  else if (story.summary) blocks.push("## 事实说明", text(story.summary));
  else if (story.excerpt) blocks.push(`## 报道摘要 · ${text(story.excerpt.sourceName)}`, text(story.excerpt.text));
  if (story.latest && story.latest !== story.title) {
    const latest = story.timeline.find(r => r.id === story.latestReport?.id);
    blocks.push(`## 最新进展${story.latestAt ? ` · ${latest?.undated ? "收录于 " : ""}${stamp(story.latestAt)}` : ""}`,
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
    const original = r.originalUrl && markdownOriginal(r.originalUrl);
    const heading = `- ${r.undated ? "收录于 " : ""}${stamp(r.publishedAt)} · ${text(r.source.name)}${r.source.firstParty ? "（一手）" : ""} · ${link(r.title, itemUrl(r.id))}`
      + (original ? ` · [${original.profile ? "博主主页" : "原文出处"}](${original.url})` : "");
    const summary = r.summary && r.summary !== story.excerpt?.text ? `  \n  ${text(r.summary)}` : "";
    const corrections = r.corrections?.map(c => `  \n  事实更正 · ${stamp(c.at)} · ${text(c.note)}`).join("") ?? "";
    return heading + summary + corrections;
  }).join("\n"));
  if (story.related.length) blocks.push("## 相关事件", story.related.map((s) => `- ${link(s.title, storyUrl(s.publicId))}`).join("\n"));
  return download(`story-${story.publicId}`, url, blocks);
}

function citation(c: ReportCitation): string {
  const title = c.itemId ? link(c.title, itemUrl(c.itemId)) : c.storyId ? link(c.title, storyUrl(c.storyId)) : text(c.title);
  const original = c.sourceUrl && markdownOriginal(c.sourceUrl);
  const source = original ? `[${text(c.sourceName || "来源")}${original.profile ? "（博主主页）" : ""}](${original.url})` : text(c.sourceName);
  const parts = [title, source];
  if (c.publishedAt) parts.push(`${c.historicalTime ? "刊内记录时间" : c.undated ? "收录于" : "发布于"} ${stamp(c.publishedAt)}`);
  if (c.storyId) parts.push(link("事件详情", storyUrl(c.storyId)));
  if (c.followUp) parts.push(link(`跟进 ${c.followUp} 日报`, dailyUrl(c.followUp)));
  return parts.filter(Boolean).join(" · ");
}

export function dailyMarkdown(report: ReportDetail) {
  const url = dailyUrl(report.key);
  const blocks = [`# ${text(SITE.name)} 日报 · ${report.key}`, `${link(`第 ${report.issueNumber} 期`, url)} · 生成于 ${stamp(report.generatedAt)} · 时间为北京时间`];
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

export function periodicMarkdown(report: ReportDetail, kind: "weekly" | "monthly") {
  const name = kind === "weekly" ? "周报" : "月报";
  const url = siteUrl(`/${kind}/${report.key}`);
  const heading = `${SITE.name} ${name} · ${report.key}`;
  const subtitle = report.title && report.title !== report.key && report.title !== heading ? ` · ${report.title}` : "";
  const blocks = [
    `# ${text(heading + subtitle)}`,
    `${link(`第 ${report.issueNumber} 期网页版（含原文出处）`, url)} · 生成于 ${stamp(report.generatedAt)} · 时间为北京时间`,
  ];
  if (report.overview) blocks.push(`## 总述`, text(report.overview));
  if (report.lead) {
    blocks.push(`## 头条 · ${report.leadItemId ? link(report.lead.title, itemUrl(report.leadItemId)) : text(report.lead.title)}`);
    if (report.lead.leadParagraph && report.lead.leadParagraph !== report.overview) blocks.push(text(report.lead.leadParagraph));
  }
  const seen = new Set<string>();
  for (const section of report.sections) {
    const items = section.items.filter((c) => {
      const k = c.itemId ?? c.title;
      if (!c.available || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    if (!items.length) continue;
    blocks.push(`## ${text(section.label)}`);
    if (section.summary) blocks.push(text(section.summary));
    for (const c of items) {
      blocks.push(`### ${citation(c)}`);
      if (c.summary) blocks.push(text(c.summary));
    }
  }
  if (blocks.length <= 2) blocks.push("本期暂无可展示的内容。");
  return download(kind, url, blocks);
}
