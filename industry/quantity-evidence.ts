// 只在币种、原始尾数与倍率都明确时纠正数量级。十进制移位不经浮点舍入。
const currencies: Record<string, string> = {
  "đồng": "越南盾", vnd: "越南盾", usd: "美元", euros: "欧元", eur: "欧元",
  won: "韩元", 원: "韩元", 円: "日元", yen: "日元", rupees: "卢比", inr: "卢比", pounds: "英镑",
  baht: "泰铢", rupiah: "印尼盾",
};
const powers: Record<string, number> = {
  thousand: 3, 万: 4, 만: 4, lakh: 5, million: 6, millions: 6, triệu: 6, juta: 6, crore: 7,
  亿: 8, 億: 8, 억: 8, billion: 9, tỷ: 9, miliar: 9, milliarden: 9, millionen: 6, trillion: 12,
};
function shift(value: string, places: number) {
  const [whole, fraction = ""] = value.split(/[.,]/);
  const point = whole!.length + places;
  const digits = whole + fraction;
  const integer = point <= 0 ? "0" : digits.padEnd(point, "0").slice(0, point);
  const tail = ("0".repeat(Math.max(0, -point)) + digits.slice(Math.max(0, point))).replace(/0+$/, "");
  return integer.replace(/^0+(?=\d)/, "") + (tail ? "." + tail : "");
}

export function currencyCopy(source: string) {
  const totals = new Set<string>();
  const evidence = new Map<string, Set<string>>();
  const prepared = source.normalize("NFKC").toLowerCase()
    .replace(/(?:us\$|usd\s+|eur\s+|€|inr\s+|₹|gbp\s+|£)\s*([0-9]+(?:\.[0-9]+)?)\s*(thousand|million|billion|trillion|lakh|crore)\b/g,
      (full, n, scale) => n + " " + scale + " " + (/^(?:us\$|usd)/.test(full) ? "usd" : /^(?:€|eur)/.test(full) ? "eur" : /^(?:inr|₹)/.test(full) ? "inr" : "pounds"));
  const raw = /(?<![\d.,])([0-9]{1,10}(?:[.,]\d{1,3})?)\s*(thousand|millionen|millions?|milliarden|billion|trillion|triệu|tỷ|lakh|crore|juta|miliar|億|万|억|만)?\s*(đồng|vnd|usd|euros|eur|won|원|円|yen|rupees|inr|pounds|baht|rupiah)(?!\p{L})/giu;
  for (const [, value, scale, currency] of prepared.matchAll(raw)) {
    if (/[,]\d{3}$/.test(value!) || (value!.includes(",") && !/triệu|tỷ|millionen|milliarden|juta|miliar/.test(scale!))) continue;
    const id = shift(value!, 0) + currencies[currency!];
    const values = evidence.get(id) ?? new Set<string>();
    values.add(shift(value!, powers[scale!] ?? 0));
    totals.add(shift(value!, powers[scale!] ?? 0) + currencies[currency!]);
    evidence.set(id, values);
  }
  return (copy: string) => copy.replace(/(?<![\d.,])([0-9]+(?:\.\d+)?)\s*(万|亿)?\s*(越南盾|美元|欧元|韩元|日元|卢比|英镑|泰铢|印尼盾)/gu,
    (full, value: string, scale: string, currency: string) => {
      const amounts = evidence.get(shift(value, 0) + currency);
      if (amounts?.size !== 1) return full;
      const amount = [...amounts][0]!;
      // 若稿中数值本身也是另一条可验证的原币金额，不根据相同尾数替换。
      if (totals.has(shift(value, powers[scale] ?? 0) + currency)) return full;
      if (Number(amount) < 10000 || shift(value, 0) === amount) return full;
      const unit = Number(amount) >= 1e8 ? "亿" : "万";
      return shift(amount, -powers[unit]!) + unit + currency;
    });
}

// 技术单位只合并等价写法。保留符号、范围、顺序，功率和容量不通用。
const units: Record<string, string> = {
  千瓦时: "kwh", 千瓦: "kw", 公里: "km", 千米: "km", 毫米: "mm", 牛米: "nm", "牛·米": "nm",
  分钟: "min", minutes: "min", minute: "min", minuten: "min", 小时: "h", hours: "h", hour: "h",
  升: "l", liter: "l", litres: "l", liters: "l", リットル: "l", kilogramm: "kg", 公斤: "kg", 千克: "kg",
  英里: "mi", miles: "mi", 度: "°", 秒: "s", seconds: "s", 英尺: "ft", feet: "ft",
  kilometer: "km", kilometers: "km", kilometres: "km", "per cent": "%", percent: "%",
};
const measure = new RegExp("([+-]?\\d+(?:[.,]\\d+)?)\\s*(" + [...Object.keys(units), "kwh","kw","km/h","km","mm","nm","mph","hp","kg","ps","%","°","万","亿","美元","元","吨","辆","台","米","月","日","min","mi","ft","l","s","h"].sort((a,b) => b.length-a.length).map(x => /[a-z]$/.test(x) ? x+"(?![a-z])" : x).join("|") + ")?", "gu");
export function measures(s: string) {
  return [...s.normalize("NFKC").toLowerCase().matchAll(measure)].map(([, n, u]) =>
    n!.replace(",", ".") + (units[u!] ?? u ?? "")).join("|");
}

const vehicles = ["全新车","准新车","展车","试驾车","认证二手车","已上牌车辆","库存车","营运车辆","非营运车辆","进口车","国产车"];
const types = (s: string) => s.split("、").map(x => x.trim()).filter(x => vehicles.includes(x));
export function offerScope(body: string, copy: string) {
  if (!/减免|补贴|立减|尾款|免息|优惠|折扣|权益/.test(copy)) return "";
  const found = new Set<string>();
  for (const [, included, excluded] of body.normalize("NFKC").replace(/\s/g, "").matchAll(
    /(?:^|[。;])(?:以上|上述|本次|本活动|本次购车)(?:优惠|政策|权益|活动)?(?:仅限|适用于|包含|含)([^,。;]{2,42}),(?:不含)?(?:不包括|不含|不适用于|排除)([^,。;]{2,42})(?=[。;]|$)/g)) {
    const parse = (v: string) => v.replace(/[及和与]/g, "、").replace(/等已上牌车辆$/, "、已上牌车辆");
    const a = parse(included!), b = parse(excluded!);
    const yes = types(a), no = types(b);
    if (yes.join("、") !== a || no.join("、") !== b || yes.some(x => no.includes(x))) continue;
    if (yes.every(v => copy.includes(v)) && no.every(v => copy.includes(v)) && /不含|排除|除外|不包括|不适用/.test(copy)) continue;
    found.add("适用车辆为" + yes.join("、") + "，排除" + no.join("、") + "。");
  }
  return found.size === 1 ? [...found][0]! : "";
}

// 有适用边界的优惠须额外核验，即使首轮没有产生补充候选。
export function needsOfferReview(body: string, copy: string) {
  return /立减|尾款|抵扣|补贴|优惠|权益|免息|置换|折扣|购车礼|现金减免/.test(copy)
    && /仅限|不含|除外|不适用|不包括|不可|不得|不叠加|互斥|须|限于|以上优惠|上述权益|截止|截至|有效期|复购|首任|指定|限量|不享受|only|exclud|eligible|valid until|cannot be combined/i.test(body);
}

// 每项活动单独取日期。双日期、不同阶段、同一权益多套口径时不推断统一有效期。
export function offerDeadlines(body: string, copy: string) {
  const dates = new Map<string, Set<string>>();
  const clean = (s: string) => s.normalize("NFKC").replace(/\s/g, "");
  for (const part of clean(body).split(/[。;\n]/)) {
    const match = /^(?:其中,?)?(置换补贴|购车补贴|增购补贴|复购补贴|免息贷款|金融优惠|保险补贴|免费充电|免费超充|现金优惠|购车优惠|置换权益|购车权益|购置税补贴)(?:活动|政策)?(?:有效期至|截止至|截止到|截至|延续至|截止日期为)(20\d{2})年(\d{1,2})月(\d{1,2})日(\(含\)|\(含当日\))?$/.exec(part);
    if (!match) continue;
    const [, name, y, m, d, inclusive] = match;
    const day = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
    if (day.getUTCMonth() !== Number(m) - 1 || day.getUTCDate() !== Number(d)) continue;
    const set = dates.get(name!) ?? new Set<string>();
    set.add(y + "年" + Number(m) + "月" + Number(d) + "日" + (inclusive ? "（含当日）" : ""));
    dates.set(name!, set);
  }
  const lines: string[] = [];
  for (const [name, set] of dates) {
    const date = [...set][0]!;
    if (set.size === 1 && clean(copy).includes(name) && !clean(copy).includes(clean(date))) {
      lines.push(name + "的截止日为" + date + "。");
    }
  }
  return lines.slice(0, 3);
}
