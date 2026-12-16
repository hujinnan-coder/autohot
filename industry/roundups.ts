// 多条独立事件的固定栏目。仅在栏目边界匹配，避免把媒体名、单车汇总和发布会回顾当成汇编。
const column = /^(?:(?:汽车|车圈|车市|出行|新能源(?:汽车)?|智能网联汽车|科技|行业|融资|IT|AI|IPO|新闻|财经)?(?:早报|晚报|早参|周报)|(?:汽车|出行|车圈|科技|AI)日报|新闻早班车|车云·汽车晚报|E周看点|(?:小智)?(?:一周|本周|上周)(?:车闻|要闻|车事|热点|大事|新闻|新车盘点)(?:回顾|汇总|盘点)?|(?:今日|每日|一周|本周|行业|新闻|车市|车圈)(?:要闻|新闻|热点)?(?:综述|速览|汇总))$/i;

export function isNewsRoundup(title: string): boolean {
  const text = title.normalize("NFKC").trim();
  const label = text.match(/^[【\[]([^】\]]+)[】\]]/u)?.[1]?.trim();
  if (label && column.test(label)) return true;
  if (label === "国际快讯" || label === "全球汽车新技术观察") return /[;|丨〡]/.test(text);
  if (/^(?:(?:汽车|车市|行业|国际|今日|本周|一周|每日)?新闻综述|汽车行业综述|(?:daily|weekly) news roundup)(?:$|[\s:|丨】\]-])/i.test(label ?? text)) return true;
  const fields = text.split(/\s*(?:[|丨〡:]|——| - )\s*/u);
  const first = fields[0]!.replace(/(?:\s*\d{4}|\([^()]*\))$/, "").trim();
  if (column.test(first) || column.test(fields.at(-1)!)) return true;
  if (/^(?:【[^】]+】\s*)?(?:一周|本周|上周)(?:要闻回顾|新闻汇总|新车盘点)(?:$|[\s:|丨-])/.test(text)) return true;
  return /(?:车展(?:重点|重磅|上市|首发|亮相|新车|探馆)*车?|工信部(?:新车)?申报|(?:本周|下周|本月|下月|\d{1,2}月)(?:重点|重磅)?(?:上市|发布|首发)?新车)(?:大?盘点|汇总)/.test(text);
}
