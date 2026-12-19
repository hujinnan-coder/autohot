// Read only the public manifest. No DB, credential loader or request to a publisher.
import { readFileSync } from "node:fs";

type Source = { id: string; name: string; enabled?: boolean; site_fulltext?: boolean; syndicate_fulltext?: boolean; kind: string };
const { sources }: { sources: Source[] } = JSON.parse(readFileSync(new URL("../industry/sources.json", import.meta.url), "utf8"));
const live = sources.filter(s => s.enabled !== false);
const full = live.filter(s => s.site_fulltext);
const rss = full.filter(s => s.syndicate_fulltext);

// Historical evidence, not a grant. Never infer an outlet's rights from a publisher's other feeds.
function evidence(id: string) {
  if (/^rss-(topspeed|hotcars)$/.test(id)) return "附条件 · Valnet 非商业、署名、链接与 Logo，图片排除，站长保留带图的决定需复审";
  if (/^web-(carmagazine|autozeitung)-news$/.test(id)) return "附条件 · Bauer 规范引用 RSS，核对网页、翻译、图文分离及下载";
  if (id === "rss-polestar-press") return "待复核 · 站长已定 A，版权页仍需人工补证";
  if (["rss-audi-mediacenter", "web-jlr-official-news", "web-porsche-newsroom"].includes(id)) return "有历史条款记录 · 限定媒体用途，核对适用主体、翻译和下载";
  if (/^web-(ndrc-news|mof-news|stats-releases|caam-stats|nea-news|mofcom-news|cnipa-news|nfra-news|cvworld)$/.test(id)) return "有历史条款记录 · 注明出处，核对具体稿件和再分发";
  if (/^web-((lixiang|xiaopeng|audi|gwm)-official-news|miit-vehicle-announcements|samr-recalls)$/.test(id)) return "未见明确书面依据 · 既有 B 档决定，待补证";
  return "待逐源核对 · 不推定许可";
}

console.log(`# AutoHot 信源授权核对台账

清单 ${sources.length}，启用 ${live.length}，启用且站内全文 ${full.length}，同时允许全文 RSS ${rss.length}。仅为清单配置，部署后另核数据库。运行 node scripts/source-rights.ts --all 导出所有信源。

2026 年 12 月 16 日站长确认 7A。保留现有展示范围，逐源补齐授权依据。优先核实 Valnet 图片、Bauer 网页和下载、Polestar 凭据，分别记录全文、翻译、图片、视频和下载的使用范围。该决定不新增任何许可。

依据见 [需求 §14](autohot-requirements.md#14-待验证的风险)。以下是已配置能力和需补证事项，不能充当授权书。每项核对需另存权利方、条款原文链接与快照、采信日期、地域及商用条件、署名要求、到期日和复核人。站内正文受发布可见性和正文有效性约束。翻译另需语种与版本匹配。图、视频缺少独立许可位，不由文字许可推断。X 帖另受站点帖子政策约束。API 指公开 v1，非供网页使用的站内接口。Markdown 下载目前随站内正文，分发范围须单独确认。

| 信源 ID | 启用 | 摘要 | 站内全文 | 译文 | 图片 | 视频 | Markdown | RSS | API | MCP | 依据与待办 |
|---|---|---|---|---|---|---|---|---|---|---|---|`);
for (const s of sources) {
  if (!process.argv.includes("--all") && !s.site_fulltext && !s.syndicate_fulltext) continue;
  const body = !!s.site_fulltext;
  const post = s.kind === "x_search";
  console.log(`| ${s.id} | ${s.enabled === false ? "停采" : "是"} | 按公开范围 | ${body ? "开" : "关"} | ${body || post ? "条件展示，待核" : "无正文译文"} | 单独核验 | 单独核验 | ${body ? "可含正文" : post ? "可含帖子" : "摘要"} | ${body && s.syndicate_fulltext ? "可含正文" : "摘要"} | 无正文 | 单独核验 | ${evidence(s.id)} |`);
}
