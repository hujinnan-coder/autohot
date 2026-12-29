// 只纠正能复核的单主稿。标题和导语必须分别报出同一辆车、同一动作和同一结果。
import { namedModels } from "./occurrence-evidence.ts";
import { isNewsRoundup } from "./roundups.ts";

const compact = (s: string) => s.normalize("NFKC").replace(/\s+|,(?=\d{3}(?:\D|$))/g, "").toLowerCase();
const roundup = /盘点|汇总|综述|早报|晚报|周报|速览|多款|多家|榜单|排行|一周|三件事|分别发布|相继|接连|另一款|与此同时/;
const otherAction = /宣布合作|签约|发布声明|回应|否认|澄清|传闻|谍照|申报|召回|事故|调查|处罚|演讲|首次登台|大定|锁单|订单|交车|开始交付|首批交付|开启交付|实测|试驾|调价|涨价|降价|延期|即将|明日|明天|下月|有望|前瞻|预告|将于|将下线|预计|有望|有消息称|计划于/;
const another = /(?:另一|另有|此外|同时|同步|也将|还将|并将).{0,25}(?:宣布|推出|发布|下线|亮相|上市|投产|签署|开售)|发布新车|首次发布|首发亮相|追加发布|正式投产|独立发言|第二场|(?<!\d)第[二三四五六七八九十]条/;
const count = (m: RegExpMatchArray) => Math.round(Number(m[1]) * (m[2] ? 10000 : 1));

// 首发时公布的限时价必须有上下界。后续加码、延期或只报起价不能证明是同一次定价。
export function launchOffer(text: string) {
  if (!text.includes("限时")) return;
  const t = compact(text);
  if (/预售|加码|加推|补贴|降至|调价|调整|优惠|延期|延长|续期|再次|限时价变|直降|立减|最后|倒计时|将于|即将|计划|预计|此前|上市后/.test(t)) return;
  const m = t.match(/上市[,。:]?(?:共(?:推出)?[一二三四五六七八九十\d]+款(?:车型|配置|版型)[,。])?限时(?:先享(?:指导)?价|售价)(?:为|区间为)?(\d+\.\d{1,2})万?元?(?:至|-|~|—)(\d+\.\d{1,2})万/);
  if (m && Number(m[1]) < Number(m[2])) return `限时:${Number(m[1])}-${Number(m[2])}`;
}

function result(text: string, model: RegExp) {
  const mentions = [...text.matchAll(new RegExp(model.source, "gi"))];
  const after = (m: RegExpMatchArray) => compact(text.slice(m.index! + m[0].length, m.index! + m[0].length + 30));
  const name = mentions.find(m => /^(?:第|累计|.{0,14}上市)/.test(after(m)));
  if (!name) return;
  const t = compact(text.slice(name.index! + name[0].length));
  const built = t.match(/^第(\d+(?:\.\d+)?)(万)?[辆台](?:量产车|整车|车)?(?:正式|成功|顺利)?下线/);
  if (built) return { action: "下线", value: count(built) };
  const sales = t.match(/^累计(?:销量|销售|卖出)(?:已)?(?:突破|超过|达到|超|达|破|为)?(\d+(?:\.\d+)?)(万)?(?:辆|台|[。,.]|$)/);
  if (sales) return { action: "累计", value: count(sales) };
  if (/^.{0,14}(?:正式)?上市/.test(t)) {
    if (t.includes("限时")) {
      const offer = launchOffer(t);
      if (offer) return { action: "上市", value: offer };
      return;
    }
    const price = t.match(/(?:售价|起售价|价格)(?:为|区间为)?(\d+(?:\.\d+)?)万(?:元)?(?:起|至|-|~|—)/);
    if (price) return { action: "上市", value: Number(price[1]) };
  }
}

/** 入库时还须以模型实际读到的原文校验。历史展示另要求有独立的、唯一的直接事实。 */
export function reportFocus(title: string, summary: string, original?: string) {
  if (!summary || summary.length > 420 || title.length > 160 || isNewsRoundup(title)) return;
  const [model, other] = namedModels(title);
  if (!model || other) return;
  const all = original === undefined ? [title, summary] : [title, summary, original];
  if (original !== undefined && (!original || original.length > 4000)) return;
  const content = compact(all.join("。"));
  if (roundup.test(content) || otherAction.test(content) || namedModels(all.join(" ")).length !== 1) return;
  // “同时，10 月上市的这款车……”中，上市只修饰车型，不是新动作。
  const current = content.replace(/(?:此前|\d+月(?:\d+日)?)(?:正式)?上市的/g, "");
  if (another.test(current)) return;
  if (new Set(content.match(/20\d\d款/g)).size > 1) return;
  const first = result(title, model.pattern);
  if (!first || !first.value) return;
  for (const text of all.slice(1)) {
    const found = result(text, model.pattern);
    if (!found || found.action !== first.action || found.value !== first.value) return;
  }
  if (all.some(text => (compact(text).match(/下线|累计(?:销量|卖出|销售)|上市/g) ?? [])
    .filter(action => first.action === "累计" ? action.startsWith("累计") : action === first.action).length > 1)) return;
  if (first.action === "下线") {
    // 上市日期、此前首个交付月的成绩可以是背景，当下的另一项进度不行。
    const rest = current.replace(/首(?:个完整)?月交付(?:量|月)?/g, "");
    if (/累计|交付|销量|预售|上市|同步|另外|再度下线/.test(rest)) return;
  } else if (first.action === "上市") {
    if (/下线|累计|交付|预售|销量|同步推出|另.{0,8}上市/.test(content) || !/版本|配置|全系|标配|搭载|权益|提供/.test(summary)) return;
  } else if (/上市|交付|预售|下线|本月|同比|环比|月销量|品牌累计|全系累计/.test(content)) return;
  return first.action;
}
