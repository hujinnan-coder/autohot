// 只处理能从原文判断的价格稿。车评人也会转述新闻，身份本身不足以判为评论。
export function priceCopy(raw: string, title: string, summary: string, role?: string, type?: string, tags: string[] = []) {
  if (!/(售价|定价|指导价|调价|降价|涨价|价格|价位|万元起|万起)/u.test(title)) return;
  const source = raw.slice(0, 640);
  if (/(?:宣布|官方|即日起|今日起|调整后|全系|指导价|售价).{0,12}(?:降价|涨价|调价|下调|上调|调整至)|(?:降价|涨价|下调|上调)\s*\d|由.{1,14}调[至为]/u.test(source)) {
    const adjusted = /正式上市|上市发布会|今日上市/u.test(source) ? title
      : title.replace(/(?:首次|正式)?(?:公布售价|公布价格|价格公布|售价公布|上市)(?=[，,：:])/u, "价格调整");
    return { kind: "adjustment", title: adjusted, summary };
  }
  if (/(?:正式上市|正式发布|上市发布会|即日起开售|开启预售|官宣|官方宣布|官方公布|今日上市|今晚上市)/u.test(source)
    || role === "principal" || tags.some(t => t === "官方号" || t === "高管")) {
    return { kind: "announcement", title, summary };
  }
  if (type !== "opinion_analysis" && !/(?:先说结论|我认为|我觉得|在我看来|值不值得|值不值|怎么看|价格解读|定价逻辑|定价策略|卖的不是|我的看法)/u.test(source)) return;
  // 保留数字和车型，不从生成标题反推原文有发布会或调价。
  const neutral = (s: string) => s
    .replace(/(?:正式|首次|最新)?(?:公布|发布|官宣)(?:了)?(?:售价|价格|定价)/gu, "定价")
    .replace(/(?:售价|价格|定价)(?:正式|首次)?(?:公布|发布|出炉|揭晓)/gu, "定价")
    .replace(/(?:正式|今日|今晚)?上市(?=[，,：:])/gu, "")
    .replace(/定价[，,]\s*(?=售价|价格)/gu, "")
    .replace(/(?<=\S)\s+(?=[，,])/gu, "");
  const clean = neutral(title);
  return { kind: "commentary", title: /解读|分析|评论/u.test(clean) ? clean : "价格解读｜" + clean, summary: neutral(summary) };
}
