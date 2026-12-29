import { ENTITIES } from "./taxonomy.ts";

type Complaint = { sourceId: string; title: string; excerpt?: string | null; bodyText?: string | null };

// 车质网有两种正文。只在网站整页的前后标志齐全时去掉导航与相关推荐，
// 保留车型年款、车主原话和厂商回复。不能按正文中提到的“相关投诉”截断。
export function complaintText(bodyText: string): string {
  const header = /投诉编号[：:]\s*【\d+】\s*投诉时间[：:][\d\s:-]+(?=投诉品牌[：:])/.exec(bodyText);
  if (!header) return bodyText;
  const start = header.index + header[0].length;
  const end = bodyText.lastIndexOf("相关投诉");
  if (end <= start || !bodyText.includes("发表我的评论", end)) return bodyText;
  const text = bodyText.slice(start, end).trim();
  return /投诉车系[：:].*?投诉车型[：:].*?投诉内容\s+.+投诉回复\s+\S/s.test(text) ? text : bodyText;
}

const compact = (s: string) => s.normalize("NFKC").replace(/\s+/g, "").toUpperCase();
const brands = new Set(Object.values(ENTITIES).flatMap(e => [e.name, ...e.aliases]).map(compact));

// 保留标题中完整的品牌、型号和版本。纯中文车名只认已核对过的组合。
function knownModel(model: string): boolean {
  if (/^(?:长安逸动(?:PLUS)?|长安福特福睿斯|长安福特福克斯|长安马自达昂克赛拉|广汽本田雅阁|比亚迪海豹06|比亚迪宋PLUS|比亚迪秦PRO新能源|奇瑞QQ小蚂蚁|哈弗猛龙新能源|吉利银河星耀8|进口奔驰E级)$/.test(model)) return true;
  const parts = /^([\p{Script=Han}]+)([A-Z0-9][A-Z0-9.+-]*)$/u.exec(model);
  return !!parts && brands.has(parts[1]) && !/^20\d\d$/.test(parts[2])
    && /\d|^UNI-[TKV]$|^AION(?:S|Y|V|RT)(?:MAX|PLUS)?$|^MODEL[SYX]$/.test(parts[2]);
}

// 只认单一部件和具体症状。整条标题都要能解释，不把“变速箱故障”等泛称当成同一故障。
// 正文也要独立写明相同的部件与症状，不能凭标题或厂商回复合并。
const routine: [RegExp, RegExp, string][] = [
  [/变速箱(?:阀体)?(?:线束)?插头(?:位置)?(?:出现)?[渗漏]油(?:严重|存在设计缺陷|多次处理未解决)?$/, /变速箱(?:阀体)?(?:线束)?插头(?:位置|处|部位)?(?:出现|发现|存在|严重)?[渗漏]油/, "变速箱插头渗油"],
  [/发动机水温不上升$/, /水温(?:一直)?(?:不上升|上不来|升不上去)/, "发动机水温不上升"],
  [/发动机进气歧管漏油(?:存机油)?$/, /进气歧管.{0,6}[渗漏]油/, "发动机进气歧管漏油"],
  [/(?:开启)?空调(?:开启后)?(?:有|存在)?口哨声(?:严重)?$/, /(?:空调|出风口).{0,18}口哨/, "空调口哨声"],
  [/(?:开启)?空调(?:开启后)?(?:有|存在)?异响$/, /空调.{0,8}异响/, "空调异响"],
  [/(?:车机|中控)屏幕(?:触控|触屏|触摸)(?:操作)?失灵(?:无法使用)?$/, /(?:车机|中控|屏幕).{0,12}触(?:控|屏|摸).{0,8}失灵/, "中控屏触摸失灵"],
  [/(?:车机|中控)屏幕闪烁(?:无法正常显示|影响车辆使用)?$/, /(?:车机|中控|屏幕).{0,8}(?:闪烁|闪屏)/, "中控屏闪烁"],
  [/中控屏幕(?:出现|脱胶)?开裂$/, /中控屏.{0,8}开裂/, "中控屏开裂"],
  [/(?:车身)?(?:两)?侧裙(?:严重)?(?:锈蚀|生锈)(?:严重|腐蚀)?$/, /侧裙.{0,8}(?:锈蚀|生锈|锈腐)/, "侧裙锈蚀"],
  [/车门(?:多处)?(?:出现)?生锈(?:腐蚀)?(?:问题)?$/, /车门.{0,8}(?:生锈|锈蚀)/, "车门锈蚀"],
  [/车门(?:多处|内侧)?漆面爆漆(?:严重)?$/, /车门.{0,8}爆漆/, "车门爆漆"],
];

// 涉险、驾驶功能、监管或厂商新进展都保留单条判断，尤其要看标题没有提到的正文。
const danger = /安全|隐患|危险|事故|险情|险些|失控|失速|失火|自燃|起火|冒烟|燃烧|爆炸|焦糊|焦煳|烧焦|排气管|烧毁|过热|高温|短路|漏电|漏液|爆裂|断裂|穿孔|锈穿|腐蚀透|断轴|爆胎|撞|追尾|翻车|伤亡|受伤|致伤|死亡|被困|打不开|无法开门|车门无法|气囊|刹|制动|转向|方向盘|油门|智驾|辅助驾驶|自动驾驶|领航|天神之眼|变道|闯红灯|AEB|ADAS|NOA|FSD|ABS/;
const driving = /电池|电控|电驱|充电|高压|动力|电机|失去|停驶|熄火|抛锚|趴窝|加速|减速|急停|突然|突发|高速|无法行驶|不能行驶|无法启动|打滑|锁[档挡]|换[档挡]|顿挫|预警|报警|故障灯|故障码|视线|倒车|仪表|机油泵|皮带/;
const inMotion = /行驶|行车|途中|在途|驾驶(?:时|中|期间|过程)|失效|锁死|抱死|卡死|[跳脱空挂][档挡]|[档挡]位异常|掉电|断电|无法移动|无法行进|不能移动|停在路|自行开启|自动开启|自动打开/;
const news = /无关|实际是|并非|不属实|并不是|另有|召回|调查|通报|监管|立案|判决|起诉|厂[家商](?:回复|回应|承认|确认|发布|宣布|明确)|官方|批量|集中投诉|技术公告|延保政策|改款|改进款|OTA|系统升级/;

export function complaintGroupKey(input: Complaint): string | null {
  if (input.sourceId !== "web-12365auto-tousu") return null;
  const title = compact(input.title);
  const detail = compact(complaintText(input.bodyText ?? ""));
  if (detail.includes("投诉编号:")) return null;
  const statement = (detail.split("投诉内容", 2)[1] ?? detail).split("投诉回复", 1)[0].replace(/^:/, "");
  if (!statement || statement === title) return null;
  const series = detail.match(/投诉车系:([^:]+?)投诉车型:/)?.[1];
  // 保留完整车型配置；仅按排量判断会把 7 挡双离合和 8 挡 AT 合在一起。
  const trim = detail.match(/投诉车型:([^:|]+?)投诉内容/)?.[1];
  if (!trim && /投诉车型:|\d{2}款|\d+[档挡]|双离合|DCT|CVT|\dAT/.test(detail)) return null;
  const full = title + detail + compact(input.excerpt ?? "");
  if (danger.test(full) || driving.test(full) || inMotion.test(full) || news.test(full)) return null;
  for (const [pattern, evidence, fault] of routine) {
    const match = pattern.exec(title);
    if (!match || !evidence.test(statement)) continue;
    const model = title.slice(0, match.index).replace(/(?:车辆|新车)$/, "");
    if (knownModel(model) && (!series || model.endsWith(series))) return model + (trim ? " " + trim : "") + "|" + fault;
  }
  return null;
}

// 安全相关的集中投诉仅作计数线索，不能据此跳过单条评分。保留供应商、车型后缀和故障类别。
export function complaintSignalKey(input: Complaint): string | null {
  if (input.sourceId !== "web-12365auto-tousu") return null;
  const title = compact(input.title);
  const match = /^(.*?)(?:车辆|新车)?(?:原车|原厂)?((?:中创新航|孚能|亿纬|宁德时代)?(?:动力)?电池(?:故障|出现故障|鼓包漏液|鼓包|漏液|衰减)|(?:倍耐力|韩泰|朝阳|玲珑|固特异)?轮胎(?:内侧)?(?:明显|自然|严重|老化)?(?:开裂|裂纹|裂缝)|变速箱机电单元故障|变速箱电液(?:控制)?模块故障|系统升级后电机功率降低)/.exec(title);
  if (!match || !knownModel(match[1])) return null;
  const fault = match[2].replace("出现故障", "故障").replace("电液控制模块", "电液模块")
    .replace(/轮胎(?:内侧)?(?:明显|自然|严重|老化)?(?:开裂|裂纹|裂缝)/, "轮胎开裂");
  return match[1] + "|" + fault;
}
