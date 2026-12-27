// /llms-full.txt — one bounded text file for LLM/agent context ingestion: the latest daily issue in full
// plus the recent indexable stories with summaries and links to their Markdown pages. Uses only existing
// stored summaries/reports (no model calls) and refreshes at most every ten minutes.
import { SITE } from "@aihot/site";
import { dailyMarkdown, markdownText } from "./markdown.ts";
import { loadReport } from "./reports.ts";
import { itemUrl, siteUrl } from "./links.ts";
import { readLatestReportKey, recentStorySummaries } from "./link-hubs.ts";

interface Collection { text: string; expiresAt: number }
let cached: Collection | null = null;
let running: Promise<Collection> | null = null;

async function buildLlmsFull(): Promise<string> {
  const lines: string[] = [];
  lines.push(`# ${SITE.name} — 近期行业重点内容合集`, "");
  lines.push(`> ${SITE.description}`, "");
  lines.push(
    `- 官网首页：${siteUrl("/")}`,
    `- 内容索引与接入说明：${siteUrl("/llms.txt")}`,
    `- 本文件由已发布内容汇编（不含第三方受授权限制的全文），重要事实请核对各条原文链接。`,
    "",
  );

  const dayKey = await readLatestReportKey("daily");
  if (dayKey) {
    const report = await loadReport("daily", dayKey);
    if (report) {
      lines.push("---", "", dailyMarkdown(report).body.trim(), "");
    }
  }

  const recent = await recentStorySummaries(new Date());
  if (recent.length) {
    lines.push("---", "", `## 近期可索引事件精选（${recent.length} 件）`, "", "报道未注明发布时间时，以下时间采用本站收录时间。", "");
    for (const s of recent) {
      lines.push(`### [${markdownText(s.title)}](${siteUrl(`/story/${s.publicId}`)})`, "");
      if (s.latestAt) lines.push(`最近报道：${s.latestAt.slice(0, 16).replace("T", " ")} UTC`);
      if (s.summary && s.summaryItemId) lines.push("", `${markdownText(s.summary)} [摘要出处](${itemUrl(s.summaryItemId)})`);
      lines.push("", `完整综述与报道时间线 Markdown：${siteUrl(`/md/story/${s.publicId}`)}`, "");
    }
  }
  lines.push("---", "", `> 以上标题与摘要含 AI 整理内容，版权归各信源所有，重要事实请核对原文。官网：${siteUrl("/")}`, "");
  return lines.join("\n");
}

export function llmsFullTxt(): Promise<Collection> {
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached);
  if (!running) {
    const expiresAt = Date.now() + 10 * 60_000;
    running = buildLlmsFull().then((text) => {
      cached = { text, expiresAt };
      return cached;
    }).finally(() => { running = null; });
  }
  return running;
}
