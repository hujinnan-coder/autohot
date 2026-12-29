/** 只用同一段公开文案里的明确分子、分母和单位，不拼接不同来源或不同统计期。 */
export function articleFigures(summary: string, background?: string) {
  const lines = new Set<string>();
  for (const text of [summary, background]) {
    if (!text) continue;
    for (const line of text.normalize("NFKC").split(/[。\r\n!?]/)) {
      const sentence = line.replace(/\s+/g, "");
      if (/目标|预计|预测|计划|有望|传闻|据传|网传|否认|未经|疑似|可能|不实|并非|不能|不含|不足|不到|接近|约为|如果|假设|上限|下限/.test(sentence)) continue;

      // 只认明确的“其中”关系。“出口”和“海外销量”不是同一口径。
      const split = /(?:总销量?|累计销量|销量)(?:为|达)?(\d+(?:\.\d+)?)(万辆|辆|万台|台),其中(海外|国内|出口)(?:销量|销售|售出|量)?(?:为|达)?(\d+(?:\.\d+)?)\2/.exec(sentence);
      if (split && Number(split[1]) > Number(split[4]) && Number(split[4]) > 0
          && !/(海外|国内|出口|进口|境内|境外)(?:总|累计)?销量?/.test(sentence.slice(0, split.index + 3)) && !/(?:占比|占总|比例).{0,6}\d+(?:\.\d+)?%/.test(sentence)) {
        const [, total, unit, part, amount] = split;
        lines.add(share(part === "出口" ? "出口" : part + "销量", amount!, total!, unit!));
      }
      const inventory = /库存(?:汽车|车辆)?(?:为|达)?(\d+(?:\.\d+)?)(万辆|辆),其中进口车(\d+(?:\.\d+)?)\2/.exec(sentence);
      if (inventory && Number(inventory[1]) > Number(inventory[3]) && Number(inventory[3]) > 0) {
        lines.add(share("库存中的进口车", inventory[3]!, inventory[1]!, inventory[2]!));
      }

      const sales = /上市([1-9]\d{0,2})天(?:累计)?(销量|交付量|订单量)(超过|突破|超|达|为)?([1-9]\d{0,7})(辆|台|单)(?=[,;。]|$)/.exec(sentence);
      if (sales) {
        const [, days, metric, verb, units, unit] = sales;
        const lower = /超|突破/.test(verb ?? "");
        const rate = Number(units) / Number(days);
        if (rate >= 1) lines.add("上市后 " + days + " 天内，日均" + metric
          + (lower ? "超过" + Math.floor(rate) : "约" + rate.toFixed(1)) + unit + "（" + units + unit + " ÷ " + days + "天）。");
      }

      // 同币种、同一项贸易额；括号内允许出现人民币折算值。
      const trade = /(进口|出口)(?:中国汽车|汽车)?(?:额|金额)(?:为|达)?(\d+(?:\.\d+)?)(亿美元|亿元|亿欧元)(?:\(按[^()]*折算[^()]*\))?(?:,占[^,;]+%)?(?:,首次成为[^,;\d]+)?[;,]去年同期(?:为|是)(\d+(?:\.\d+)?)\3/.exec(sentence);
      if (trade && Number(trade[4]) > 0 && Number(trade[2]) > 0 && !/同比|增幅|降幅/.test(sentence)
          && !/进口|出口|亿美元|亿元|亿欧元/.test(sentence.slice(0, trade.index))) {
        const [, metric, latest, currency, earlier] = trade;
        const ratio = Number(latest) / Number(earlier);
        if (ratio >= 1.01 || ratio <= 0.99) lines.add(metric + "额约为去年同期的 " + ratio.toFixed(2) + " 倍（" + latest + currency + " ÷ " + earlier + currency + "）。");
      }
    }
    if (lines.size >= 2) break;
  }
  return Array.from(lines).slice(0, 2);
}

function share(label: string, amount: string, total: string, unit: string) {
  return label + "占比约 " + (Number(amount) / Number(total) * 100).toFixed(1) + "%（" + amount + unit + " ÷ " + total + unit + "）。";
}
