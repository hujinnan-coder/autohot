// 身份判断只取标题的主动作。摘要前段可补足该动作的期次、场地或终值，不能另找一件事。
import topicFile from "./topics.json" with { type: "json" };

const models = topicFile.topics.flatMap(t => {
  if (!t.modelOf || !t.modelNames) return [];
  const names = t.modelNames.map(n => n.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s*"));
  const pattern = new RegExp("(?<![a-z0-9])(" + names.join("|") + ")(?![a-z0-9])", "i");
  const brand = topicFile.topics.find(p => p.slug === t.modelOf)!.name;
  const trade = new RegExp(pattern.source + "\\s*(?:的)?(?:最大)?置换", "i");
  return [{ model: t.slug, modelName: t.name, brand, pattern, trade }];
});

export function namedModels(title: string) {
  return models.filter(m => m.pattern.test(title));
}

export interface Hint {
  action: string;
  key: string;
  days: number;
  /** 可独立佐证初判。没有这一标记仍需原有的复核。 */
  exact?: boolean;
  /** 批次和年款分别比较。只写出其中一项时，另一项仍是未知。 */
  issue?: string;
  year?: string;
  detail?: string;
}

const digits = "零一二三四五六七八九";
function number(s: string) {
  if (/^\d+$/.test(s)) return Number(s);
  const [tens, units] = s.split("十");
  if (units === undefined) return digits.indexOf(s);
  return (tens ? digits.indexOf(tens) : 1) * 10 + digits.indexOf(units);
}

export function structuredEvidence(title: string, summary: string | null | undefined, multiple: boolean, named = namedModels(title)): Hint | null {
  if (!named.length) return null;
  const t = title.normalize("NFKC").replace(/\s+|,(?=\d{3}(?:\D|$))/g, "").toLowerCase();
  if (/预测|预计|疑似|传闻|网传|有望|或将|或于|辟谣|澄清|否认|尚未|并未|不实|复盘|盘点|汇总|对比|攻略|怎么选|选购|推荐哪|解读|追问|值得买|可选哪|如何选|能否|\?/.test(t)) return null;
  // 两个车型必须有明确的方向关系，不能拿共同提到的另一款车当作主语。
  if (named.length === 2 && /置换/.test(t) && /第一|首位|最多|主力|为主|最大置换/.test(t) && !/之一/.test(t)) {
    const target = named.find(m => m.trade.test(title));
    if (!target) return null;
    const from = named.find(m => m !== target)!;
    const name = title.match(from.pattern)![0].replace(/\s/g, "").toLowerCase();
    const before = t.slice(0, t.indexOf(name)), after = t.slice(t.indexOf(name) + name.length);
    if (/(?:由|从)[\p{Script=Han}]{0,5}$/u.test(before) || /^(?:车主)?(?:变为|转向|降至|跌至|被)/.test(after)) return null;
    if (!/(?:变为|转向|来源(?:第一(?:车型)?)?(?:为|是|:)|第一(?:车型)?为)[\p{Script=Han}]{0,5}$/u.test(before)
        && !/^(?:车主)?(?:占比)?(?:升至第一|成.{0,12}置换来源)/.test(after)) return null;
    return { action: "置换首位", key: ["置换首位", target.model, from.model].join("/"), days: 3, exact: true };
  }
  if (multiple || named.length !== 1) return null;
  const { model, pattern } = named[0]!;
  const token = title.match(pattern)![0].replace(/\s/g, "").toLowerCase();
  const tail = t.slice(t.indexOf(token) + token.length);
  const trim = tail.match(/^(?:ultra(?:extreme)?|pro(?:max)?|max|plus|gt|l(?![a-z])|长轴版|增程版|纯电版)/)?.[0] ?? "";
  const year = t.match(/20\d\d款/)?.[0];
  const hit = (action: string, detail: string, days = 3, exact = true) =>
    ({ action, key: [action, model, trim, detail].join("/"), days, exact, year, detail });
  const s = (summary ?? "").slice(0, 180).normalize("NFKC").replace(/\s+/g, "").toLowerCase();
  const text = t + "。" + s;
  if (/将于|明日|明天|下周|预告|计划|即将|有望|拟于|将下线|将达/.test(t)) return null;
  const built = tail.match(/^第(\d+(?:\.\d+)?)(万)?[辆台](?:量产车|车)?下线/);
  if (built) return hit("下线", String(Math.round(+built[1]! * (built[2] ? 10000 : 1))), 7);
  const month = t.match(/(\d{1,2})月/)?.[1];
  const countries = t.match(/(\d+|[一二三四五六七八九十]{1,3})个?国(?:家)?(?:全|拿下|销量|获|夺)/);
  if (month && countries && /销量(?:第一|冠军)|夺冠/.test(t)) {
    const scope = /全品类|全动力|所有燃料/.test(t) ? "全动力" : /纯电|电动/.test(t) ? "纯电" : "";
    return hit("夺冠范围", [month, scope, number(countries[1]!)].join(":"), 14, false);
  }
  const delivery = /交付.{0,5}(?:延|推迟)/.test(t) && s.match(/(?:改为|推迟至|延至)(20\d\d年\d{1,2}[-至~]\d{1,2}月)/);
  const market = t.match(/美国|中国|欧洲|日本|德国|英国|澳洲|澳大利亚/)?.[0];
  if (delivery && market) return hit("交期", market + delivery[1], 5, false);
  if (/tüv/i.test(t)) {
    const issue = t.match(/20\d\d(?!款)/)?.[0];
    const rate = tail.match(/(?:首检)?缺陷率(?:为|达)?(\d+(?:\.\d+)?)%/);
    if (issue && rate) return hit("年检报告", issue + ":" + rate[1], 45);
  }
  const pay = tail.match(/^.{0,10}现车月供(\d+)元起/);
  if (pay && month && /金融|分期|权益/.test(t) && !/延长|延期|取消|结束|调整|下调|上调/.test(t)) {
    const terms = s.match(/(?:分期)?(\d+)年(?:分期)?[,、]?前(\d+)年0息/);
    if (terms) {
      const final = s.match(/尾款(\d+(?:\.\d+)?万?)元/)?.[1];
      const rate = s.match(/年化(?:利率)?(\d+(?:\.\d+)?)%/)?.[1];
      return hit("现车分期", [month, pay[1], terms[1], terms[2], final, rate].join(":"), 3, !!rate && !!final);
    }
  }
  // 路线与终点成绩要一致。第一圈、途中进度和预告即使提到全程也不能作为成绩。
  const route = t.match(/环([\p{Script=Han}]{1,5}?)(?:续航|测试|挑战)/u);
  const distance = t.match(/(?:全程|跑出|实跑)(\d{3,4}(?:\.\d+)?)(?:公里|km)/);
  if (route && distance && /完成|成绩|终点/.test(t) && !/第.{1,3}圈|剩余|中途/.test(t)) {
    return hit("续航终点", route[1] + ":" + Math.round(+distance[1]!), 2, false);
  }
  // 同一发言的不同引语必须有发言人、服务和主张三者共同佐证。
  const speaker = t.match(/^([\p{Script=Han}]{2,5}?)(?::|称|表示)/u);
  const service = t.replaceAll(token, " ").replaceAll("robotaxi", " ").match(/[a-z]{5,}/g);
  if (speaker && service?.length === 1 && /robotaxi/.test(t) && /更便宜/.test(t) &&
      /买车不是必选|拥有汽车.{0,5}选择|买车.{0,5}可选/.test(t) && !/回应|反驳|再谈/.test(t)) {
    return hit("出行发言", speaker[1] + ":" + service[0] + ":可选购车", 3, false);
  }
  // 首月必须紧跟车型。公司快报里顺带列举的单车数字不能把整个快报挪走。
  const first = tail.match(/^(?:改款后|换代后)?(?:首个完整交付月(?:交付量)?|首月交付)(?:重回|突破|超|达|破)?(\d+|两)(万)?(?:辆|台|,|$)/);
  if (first && !/交付|销量|保值率/.test(t.slice(0, t.indexOf(token))) && !/保值率|置换|销量/.test(t)) {
    return hit("首月交付", String((first[1] === "两" ? 2 : +first[1]!) * (first[2] ? 10000 : 1)), 4, false);
  }
  const sales = tail.match(/^(\d{1,2})月(批发|零售)?销量(\d{4,})辆/);
  if (sales) return hit("月销量", [market, sales[1], sales[2], sales[3]].join(":"), 5, false);
  const reply = t.match(/(门店|厂家|客服)(?:回应|称)/);
  const maneuver = t.match(/实线变道|匝道变道|隧道变道|掉头切挡/);
  if (reply && maneuver && /智驾|辅助驾驶/.test(t) && /撞(?:货)?车/.test(t) &&
      !/交警认定|警方|追加|再次|改口|复议|赔偿|致歉|起诉/.test(t) && /l2|驾驶主体|驾驶员|司机/.test(text)) {
    // 事故转述常省略配置，归属只用于短窗展示，不作为跳过二次判定的证据。
    return { action: "事故回应", key: ["事故回应", model, reply[1], maneuver[0], "撞车"].join("/"), days: 2 };
  }
  if (/续航|动力信息|购置税/.test(t) && /工信部|购置税/.test(text) && !/实测|路试|试驾|上市价格/.test(t)) {
    const batches = [...text.matchAll(/第(\d+|[一二三四五六七八九十]{1,3})批/g)].map(m => number(m[1]!));
    if (new Set(batches).size > 1) return null;
    const batch = batches[0];
    if (batch && /购置税/.test(text)) return hit("减税目录", String(batch), 10);
    const range = t.match(/(?:最高|最大|最长)(?:纯电)?(?:续航)?(\d{3,4})(?:km|公里)/);
    const battery = s.match(/(\d+(?:\.\d+)?)(?:kwh|度电|千瓦时)/);
    if (range && battery) return hit("续航披露", battery[1] + ":" + range[1], 7);
  }
  if (/申报|工信部备案|登上工信部|现身工信部/.test(t) && !/购置税|续航|定档|招募|活动|同步曝光|申报后|上市|预售|谍照|再次|重新|更正/.test(t)) {
    const issue = text.match(/第(\d+)批/)?.[1];
    return { ...hit("新车申报", issue ?? year ?? "", 3, !!issue), issue };
  }
  return null;
}
