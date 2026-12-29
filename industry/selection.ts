import { FOREIGN_SOURCE_TAG } from "./home.ts";

// 精选的门槛。评分标准本身写在 prompts/selection-score.md；这里只决定“多少分算入选”。
// 每篇资料由评分模型打分（0–100）：先打一次，第一次离门槛或 understandFloor 不超过 resampleMargin 分时再打一次取平均。
// 平均分 ≥ 门槛才成为精选候选；确认新闻身份与新增价值后，由发布规则决定展示（见 docs/selection.md），卡片上显示平均分（向下取整）。
// 门槛按信源分级区分：官方一手信源的门槛低一些，媒体和个人的高一些；信源类别再把某些官方信源的门槛抬高。
// 改了门槛或评分提示词，用 scripts/eval-selection.ts 在你自己标注的样本上重跑一遍，再决定上线（见 docs/selection.md）。

export const SELECTION = {
  /**
   * 信源分级 → 入选门槛（平均分）。分级在后台“信源”里给每个源设置：
   *   T1 官方一手（官网、官方博客、机构）· T1_5 官方账号、准官方创作者 · T2 媒体与个人
   * 分级 EXCLUDE_MP 以及这里没有列出的分级，不参与精选评分（只进“全部动态”）。
   */
  // 门槛按站长标注的样本校准，三次：
  // 2026-11-19 在 315 条标注（该选 130、不该选 101、两可 84）上校准评分模型 deepseek-v4-pro-think：媒体门槛 76 → 58。
  // 2026-11-20 评分模型换成 deepseek-flash（开发集 65 条、留出集 41 条有效样本上和 pro-think 排序一样好，AUC 0.99/0.97 对 0.98/0.98，
  // 输出 token 少约 100 倍、单次 0.7 秒对 28 秒）。flash 的分数整体偏低，按“同样的入选占比”重新换算：58→42、56→40、54→38、50→30、40→22。
  // 149 条共同样本上 T2 取 42：查准 1.00、查全 0.52（pro-think 取 58 是 0.40）。
  // 2026-11-20 晚按站长定的“每天不超过 50 条”用当日分布校准：信源扩到 108 个后发布日 11-19（342 条过预筛）门 42 出 83 条、门 58 出 48 条，
  // 11-20（回填日 560 条）门 42 出 131、门 58 出 62。取 T2=58（+16），全部分级与类别等差上移，understandFloor/browseFloor 不动。
  // 只有媒体（T2）有样本；T1、T1_5 和下面两个信源类别没有样本可校准，只是跟着压在 T2 下面（类别门槛要低于媒体的，官方信源才抬得上去），
  // 等有官方信源的标注再调。顺序必须是 understandFloor < T1 < 类别门槛 < T2（测试依赖它）。
  // 2026-11-29 第四次校准：站长 11-26~29 标注 819 条（该选 71%）后，用全量 1864 条（评测 1000 条、新批次决定性样本 341 条）重跑
  // eval-selection（提示词同日补强：外文公平、CEO 级人事、官方里程碑）。查准在 36-58 全程 ≥0.95，瓶颈是查全：58 线查全 0.586 →
  // 44 线 0.742（F1 0.731→0.840）。且 flash 对“够格非爆炸”内容的众数输出恰好是 58（208 行 [58,58]），58 线骑在众数上没有分辨力。
  // 取 T2=44（等差 -14），类别与分级一起移动；understandFloor/browseFloor 不动。日量随之上升（约 150-250 条/天），按站长重新拍板的量约束再收放。
  thresholds: { T1: 40, T1_5: 42, T2: 44 } as Record<string, number>,
  /**
   * 信源类别 → 门槛下限。分级只说明来源是不是官方、一手；有些官方信源的日常内容主要写给开发者或业内，
   * 读者要看的只是其中的大事，就在后台“信源”里给它一个类别，门槛抬到不低于这里的数。
   * 只抬不降：分级门槛本来就更高的（媒体）不受影响。没有类别的信源只按分级。
   *   supplier 供应链与技术：电池、芯片、智驾方案、零部件公司的官方信源，日常多是写给业内客户的技术与产能消息
   *   data 数据与榜单：定期播报销量、排名和指数的机构与平台
   */
  classes: {
    supplier: { label: "供应链与技术", threshold: 41 },
    data: { label: "数据与榜单", threshold: 43 },
    // 高产量快讯源（第一电动、IT之家这类分钟级快讯产品）：条目基数是普通源的数倍，同样的
    // 分数线会批量放进同一事件的多条短讯。随 2026-11-29 校准等差下移（66→52）；第一电动已撤源，只余 IT之家。
    flash: { label: "高产量快讯", threshold: 52 },
  } as Record<string, { label: string; threshold: number }>,
  /**
   * 没入选、但平均分高于这个数的资料，也用精选的写法（内容理解：标题、摘要、推荐理由）来写，
   * 其余用更便宜的“标题摘要翻译”。
   */
  understandFloor: 30,
  /**
   * 第一次打分离入选门槛、或离 understandFloor 不超过这个分数时，再打一次取平均；两条线都远时一次就定了。
   * 2026-12-27 回放近 7 天 18,493 篇两次都打了分的稿：离两条线有不超过 5 分的占 13.1%，这之外按第一次定与按两次平均定相比，
   * 精选结论只差 14 篇（放宽 9、收紧 5），走内容理解还是翻译只差 10 篇（合计 0.13%）；只看入选门槛时写作方式会差 286 篇。
   */
  resampleMargin: 5,
  /**
   * 两条线都远的稿里，每这个数里有一篇照旧打两次（按稿件编号取，不随机）：线上的回放靠这一篇持续核对上面那个比例。
   */
  resampleControl: 20,
  /**
   * 浏览“全部动态”（网页列表、接口和 RSS 的全部模式）只出平均分不低于这个数的资料，没评上分的照常出；
   * 搜索仍覆盖全部。低于 40 分的多是转述和资讯账号的刷屏。
   */
  browseFloor: 22,
  /**
   * 投诉源（sources.tags 带「投诉」）在「全部动态」里的独立浏览门槛。
   * 车质网投诉等海量个案投诉的典型打分恰好卡在 22 分，成簇霸占列表首页；
   * 35 分只挡普通个案，重大安全事件仍可进全部动态或精选。详情页与搜索不受影响。
   */
  complaintBrowseFloor: 35,
  /**
   * 权威媒体：同一事实多源报道时，精选席位和卡片代表优先给这些源（站长 2026-11-29 定的占位三标准：
   * 当事人/源发者 > 权威媒体 > 发布早）。名单按站内编辑原创/一手采编的中文头部媒体和站长确认的
   * 重点媒体维护；只有非转述稿享受这一档，信息更全的其他来源仍然优先。
   */
  authoritySources: [
    "web-autohome-original", // 汽车之家·之家原创车闻
    "web-yiche-original", // 易车·原创报道
    "web-sina-auto-news", // 新浪汽车
    "web-163-auto-news", // 网易汽车
    "web-gasgoo-news", // 盖世汽车
    "web-news18a-dujia", // 网通社·独家
    "mp-zhiyuchelian", // 智驭车联·公众号（站长 2026-12-18 确认为重点媒体）
    "weibo-7942993129", // 智驭车联·新浪快讯流
    "weibopage-7942993129", // 智驭车联·微博主页
  ],
} as const;

/** sources.json 里标记投诉类信源的标签，用来给浏览池套独立门槛。 */
export const COMPLAINT_SOURCE_TAG = "投诉";

interface SelectionSource {
  kind: string;
  tags?: readonly string[];
}

/**
 * 发布者的粗粒度权威类别，供「非权威个人」的噪声规则引用；只来自信源标签与采集通道，
 * 不带来源名称、品牌与 tier，模型不能靠名气抬分。个人博主（车评人标签、微博与 X 的个人账号）
 * 是「自媒体（个人）」；部委监管、行业组织与车企品牌官方账号是「官方、机构或当事人」；其余是媒体。
 */
export function authorityClass(source: SelectionSource): string {
  const tags = source.tags ?? [];
  const official = tags.some((t) => t === "官方" || t === "官方号" || t === "高管" || t === "行业组织" || t === "当事人");
  if (official) return "官方、机构或当事人";
  const personal = tags.includes("车评人") || source.kind === "external"
    || (source.kind === "x_search" && !tags.includes("媒体"))
    || (source.kind === "json_list" && tags.includes("微博"));
  return personal ? "自媒体（个人博主）" : "媒体";
}

/** 带「外文」标签的 X 账号照常评分；未标「媒体」「记者」「高管」「政策」的自媒体等个人账号不自动入选，标这四类身份的按分数正常竞争精选。首页和热点另判展示范围。 */
export function excludeAutoSelection(source: SelectionSource): boolean {
  const tags = source.tags ?? [];
  return source.kind === "x_search" && tags.includes(FOREIGN_SOURCE_TAG) && !tags.some((t) => t === "媒体" || t === "记者" || t === "高管" || t === "政策");
}

/** 评分保留原始五轴结果，另记本行业有明确排除要求的事实类型。 */
export const SCORE_EXCLUSION = "minor_single_trim_raise";
