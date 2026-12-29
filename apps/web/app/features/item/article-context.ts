import type { SiteItemDetail } from "@aihot/contracts/site";

// 匹配完整分句。不能把 5% 当成 -5%、15% 或 0.5% 的重复。
function key(text: string) {
  return text.normalize("NFKC").replace(/\s+/g, "").replace(/(\d),(?=\d{3}(?!\d))/g, "$1")
    .replace(/[。，,、;:]+/g, "。").replace(/^。|。$/g, "");
}

export function addsContext(text: string | null | undefined, ...shown: (string | null | undefined)[]) {
  const candidate = text && key(text);
  return !!candidate && !shown.some(s => s && `。${key(s)}。`.includes(`。${candidate}。`));
}

// 仅用于比对同篇导读。归一常见的日期与财报简写，保留主体、引述、条件、版本及完整数值。
function clauses(text: string) {
  return key(text)
    .replace(/(\d{4})年?第([一二三四])季度/g, (_, year, q) => year + "Q" + "〇一二三四".indexOf(q))
    .replace(/(?:发布|披露)(\d{4}Q[1-4])财报。(?:当季|该季度)/g, "$1")
    .replace(/总销量(?=\d)/g, "总销").replace(/(海外|国内)销量(?=\d+(?:\.\d+)?万?[辆台])/g, "$1")
    .replace(/(同比|环比)下降/g, "$1降").replace(/(同比|环比)增长/g, "$1增")
    .replace(/在(?=\d{4}年)|金额达(?=\d)/g, "").replace(/截止日期为(?=\d)/g, "截止")
    .split("。");
}

// 导读可以多交代汇率折算等补充信息。每个分句都要在同一篇导读中按原顺序出现。
function repeats(sentence: string, summary: string[]) {
  let cursor = 0;
  return clauses(sentence).every(part => {
    while (cursor < summary.length) {
      const shown = summary[cursor++]!;
      if (shown === part || shown.startsWith(part + "(")) return true;
    }
    return false;
  });
}

export function backgroundFor(item: SiteItemDetail) {
  const digest = item.storyDigest;
  if (!digest || !item.story || item.body || item.readingMode === "summary-only") return;
  let text = digest.text.trim();
  const summary = digest.reportCount === 1 && item.summary ? clauses(item.summary) : null;
  // 只略过开头连续重复的完整句。遇到增量即保留后文原貌，不从中间摘句拼接。
  while (text && summary) {
    const first = text.match(/^.*?(?:。|\n\s*\n|$)/s)![0];
    const rest = text.slice(first.length).trimStart();
    if (!repeats(first, summary) || /^(?:[”」』）)其他她]|前者|后者|对此|据此)/.test(rest)) break;
    text = rest;
  }
  if (!summary) {
    const [lead, ...rest] = text.split(/\n\s*\n/);
    if (rest.length && !addsContext(lead, item.summary)) text = rest.join("\n\n");
  }
  if (!addsContext(text, item.title, item.summary, item.reason)) return;
  return { ...digest, text };
}
