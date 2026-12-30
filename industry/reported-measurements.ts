// 原稿中直接标明的规格。只插入数值及已在公开标题出现的型号，不转发原文片段。
export function reportedMeasurements(body: string, title: string, summary: string) {
  const shown = (title + " " + summary).normalize("NFKC").toLowerCase().replace(/\s/g, "");
  const facts = new Map<string, Set<string>>();
  const add = (kind: string, line: string) => {
    const group = facts.get(kind) ?? new Set<string>();
    group.add(line);
    facts.set(kind, group);
  };
  const sentences = body.slice(0, 30000).normalize("NFKC").split(/(?<=[.!?])\s+|[\r\n]+/);
  if (body.length > 30000) sentences.pop();
  for (const [index, part] of sentences.entries()) {
    const s = part.trim().replace(/\s+/g, " ");
    if (s.length > 350 || !/[.!]$/.test(s) || /\b(?:not|if|except|optional|rumou?red|estimated|prototype|nicht|nur|ohne)\b/i.test(s)
        || /^(?:However|Except|Unless|But|Allerdings|Aber)\b/i.test(sentences[index + 1] ?? "")) continue;
    const angle = /^(?:the )?([a-z\d-]{2,18}) (?:has|offers|boasts|features) (?:an? )?approach and departure angles of (\d{1,2}(?:\.\d+)?) and (\d{1,2}(?:\.\d+)?) degrees(?:,? respectively)?(?:, giving [^;]+)?\.$/i.exec(s);
    if (angle && /\d/.test(angle[1]!) && title.toLowerCase().split(/[^a-z0-9-]+/).includes(angle[1]!.toLowerCase()) && !/接近角|离去角/.test(shown)) {
      add("angles", angle[1] + " 的接近角为 " + angle[2] + "°，离去角为 " + angle[3] + "°。");
    }
    const trunk = /^Hinter der (zweiten|dritten) Sitzreihe bleiben (nominell )?(?:gerade einmal )?(etwas mehr als |rund |knapp )?(\d{2,4}) Liter\.$/.exec(s);
    if (trunk && !shown.includes(trunk[4]! + "升")) {
      const size = trunk[3] === "etwas mehr als " ? "略高于" : trunk[3] === "knapp " ? "略低于" : trunk[3] ? "约" : "为";
      add("cargo", "第" + (trunk[1] === "dritten" ? "三" : "二") + "排座椅后方的行李空间" + (trunk[2] ? "标称容积" : "容积") + size + trunk[4] + " 升。");
    }
    const trade = /^In the first six months of FY(\d{2,4}), domestic auto component (imports|exports) (grew|fell|rose|declined) (\d+(?:\.\d+)?)% year-on-year to \$(\d+(?:\.\d+)?) billion, compared with \$(\d+(?:\.\d+)?) billion in the corresponding period last fiscal\.$/.exec(s);
    if (trade && !shown.includes(trade[4]! + "%")) {
      const up = trade[3] === "grew" || trade[3] === "rose";
      if ((Number(trade[5]) - Number(trade[6])) * (up ? 1 : -1) > 0) {
        add("trade", "FY" + trade[1] + " 上半年，当地汽车零部件" + (trade[2] === "imports" ? "进口" : "出口") + "额同比" + (up ? "增长" : "下降") + trade[4] + "%，达" + Number((Number(trade[5]) * 10).toFixed(6)) + "亿美元。");
      }
    }
    const gearbox = /^(?:Bù lại, )?hộp số (Hybrid )?Lineartronic với (\d{1,2}) cấp số giả lập cùng lẫy chuyển số sau vô lăng(?: giúp [^;]+)?\.$/iu.exec(s);
    if (gearbox && /斯巴鲁|subaru/i.test(title) && !/lineartronic|换挡拨片/.test(shown) && !/không|nhưng|nếu/iu.test(s)) {
      add("transmission", "Lineartronic 变速箱设有 " + gearbox[2] + " 个模拟挡位，配备方向盘换挡拨片。");
    }
  }
  return [...facts.values()].flatMap(group => group.size === 1 ? [...group] : []).filter(line => line.length <= 56).slice(0, 2);
}
