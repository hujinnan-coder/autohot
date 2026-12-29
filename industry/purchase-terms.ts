// 只从已经核过原稿的单条条件中提取数值。原句不发给浏览器，也不把相邻权益的期限套到整车上。
export function purchaseTerms(quotes: string[]) {
  const deposits = new Set<string>();
  const choices = new Set<string>();
  for (const quote of quotes) {
    const q = quote.normalize("NFKC").replace(/\s/g, "").replace(/(?<=\d),(?=\d{3}(?!\d))/g, "");
    // 简表无法准确保留这些例外、特定版本或不确定说法，仍以有完整上下文的报道为准。
    if (/传闻|网传|疑似|预计|或将|未确认|不属实|取消|延长|延期|变更|调整为|不再|并非|仅限|不含|至多|最高|最低|除外|限定|专属|专享|仅|限于|限购|部分|指定|地区|当地|限量|限前|需满足|预售|首任|版|车系|尚未|未提供|不享受|不享有|并无|不提供|不予|针对|不包含|须|方可|特定|不适用|改为|已结束|限时至/.test(q)) continue;
    const offer = /(?:^|[,:;]|可享受?|可享有|支付|缴纳)([1-9]\d{1,5})元(订金|定金)(?:可)?(?:抵扣|抵)([1-9]\d{1,5})元(?:购车款|购车红包|车款)?[,(]?(?:活动|权益|限时)?:?(?:截至|截止至|截止到|截止|有效期至)?(20\d{2})年(\d{1,2})月(\d{1,2})日(?:\(含\))?(?:截止|止)?[)。]?$/.exec(q);
    if (offer) {
      const [, from, kind, to, y, m, d] = offer;
      const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
      if (date.getUTCMonth() === Number(m) - 1 && date.getUTCDate() === Number(d)
          && Number(to) > Number(from) && /截至|截止|有效期至|日止/.test(q)) {
        deposits.add(kind + " " + from + " 元抵 " + to + " 元，截止日期为 " + y + " 年 " + Number(m) + " 月 " + Number(d) + " 日");
      }
    }
    // 金融礼和置换礼在同一句中明确互斥，才给出二选一。金额和期限也必须取自这句。
    const loan = /(?<![\d.])([1-9])年([1-9]\d?(?:\.\d+)?)万(?:元)?(?:免息|0息|零息)(?:贷款)?/.exec(q);
    if (!loan) continue;
    const alternative = /^(?:或|与|和)([1-9]\d{2,4})元置换补贴[,，(]?(?:两者|二者)?(?:不可同享|不同享|不能同享|不可同时享受|不能同时享受|二选一)/.exec(q.slice(loan.index + loan[0].length));
    const separate = /^(?:\(与置换礼不同享\)|\(与置换补贴不可同享\))[。]?$/.test(q.slice(loan.index + loan[0].length));
    if (alternative || separate) {
      choices.add(loan[1] + " 年免息额度 " + loan[2] + " 万元，与" + (alternative ? " " + alternative[1] + " 元" : "") + "置换补贴不可同享");
    }
  }
  return { deposits: [...deposits], choices: [...choices] };
}
