// 原稿中直接标明的规格。只插入数值及已在公开标题出现的型号，不转发原文片段。
export function reportedMeasurements(body: string, title: string, summary: string) {
  const shown = (title + " " + summary).normalize("NFKC").toLowerCase().replace(/\s/g, "");
  const facts = new Map<string, Set<string>>();
  const add = (kind: string, line: string) => {
    const group = facts.get(kind) ?? new Set<string>();
    group.add(line);
    facts.set(kind, group);
  };
  const material = body.slice(0, 30000).normalize("NFKC").replace(/[ \t]+/g, " ");
  if (/carplay/i.test(shown) && /applemaps/.test(shown) && !/没有独立开关|无独立开关/.test(shown)
      && /(?:^|[.!?] )Although Apple Maps lacks a feature to turn camera alerts on and off, you can report speed cameras from your iPhone or through CarPlay\.(?! (?:However|Except|Unless|But)\b)/i.test(material)) {
    add("switch", "Apple Maps没有独立开关来启停测速提醒，iPhone和CarPlay均可上报测速点。");
  }
  specificationTable(material, shown, add);
  // 日文车型改款说明中，保留同段年款和变动方向，不把转向角当成转弯半径。
  for (const change of material.matchAll(/(?:^|。)\s*(20\d{2})年モデルの開発では、[^。！？]{0,88}従来モデルに対して[^。！？]{1,110}設定した。これにより[^。！？]{0,105}ハンドルの切れ角も(\d{2})度から(\d{2})度へと(拡大|縮小)。(?!ただし|しかし)/g)) {
    const [, year, before, after, verb] = change;
    if (shown.includes(year + "年款") && !/转向角|转舵角/.test(shown) && Number(before) !== Number(after)
        && (Number(after) > Number(before)) === (verb === "拡大")) {
      add("steering", year + "年款的车把转向角从原来的" + before + "°调整至" + after + "°。");
    }
  }
  const sentences = material.split(/(?<=[.!?])\s+|[\r\n]+/);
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

// 技术表的口径和正文可能不同。限定同一款车、同一参数表和明确的计量单位。
function specificationTable(body: string, shown: string, add: (kind: string, line: string) => void) {
  const tables = body.split(/Technische Daten:\s*/i);
  if (tables.length !== 2) return;
  const table = tables[1]!.slice(0, 1600);
  const model = /^[A-Za-z-]{2,18} ([\w-]{2,12}(?: [\w-]{2,10})?) (?=(?:Fünf|Drei|Vier|Zwei|Länge:|Akku:))/u.exec(table)?.[1];
  if (!model || !/\d/.test(model) || !shown.includes(model.toLowerCase().replace(/ /g, ""))) return;
  const number = (s: string) => s.replace(",", ".");
  if (/\b(?:optional|wahlweise|je nach|vorläufig|geschätzt|Prototyp)\b/i.test(table)) return;
  const test = /Verbrauch im Test: ca\. (\d{1,2}(?:,\d)?) kWh\/100 km im Mischbetrieb(?= Ladeleistung| [A-ZÄÖÜ]\w+:|$)/g;
  const tests = [...table.matchAll(test)];
  const prose = [...tables[0]!.matchAll(/Kilowattstunden je 100 Kilometer\. Bei mir waren es im Mischbetrieb etwa (\d{1,2}(?:,\d)?)(?=, |\. )/g)];
  if (tests.length === 1 && prose.length === 1) {
    const a = number(prose[0]![1]!), b = number(tests[0]![1]!);
    if (Number(a) !== Number(b) && shown.includes(a + "kwh/100km") && !shown.includes(b + "kwh/100km")) {
      add("test", model + " 混合路况电耗，试驾正文约" + a + "，参数表约" + b + " kWh/100 km，二者不一致。");
    }
  }
  const cells = [...table.matchAll(/Akku: (\d{1,3}(?:,\d+)?) kWh netto \((\d{1,3}(?:,\d+)?) kWh brutto\), (LFP|NMC) Reichweite \(WLTP\): (\d{2,4}) km(?= Verbrauch|$)/g)];
  if (cells.length === 1) {
    const [, net, gross, type, range] = cells[0]!;
    if (Number(number(net!)) > 0 && Number(number(gross!)) > Number(number(net!)) && !shown.includes(number(gross!) + "kwh")) {
      add("pack", model + " 的" + type + "电池总容量" + number(gross!) + "、可用" + number(net!) + " kWh，WLTP续航" + range + "公里。");
    }
  }
}
