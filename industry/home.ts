// 首页时间线与热点榜留不留外文源的报道，按内容判，不按语言一刀切。sources.json 里 tags 带「外文」的源
// （源名不含中文的海外媒体与 X 账号）照常采集、评分、进全部动态、事件页、RSS 和日报；它的报道满足下面任一条才上首页：
//   1. 主体是国内的车企、品牌或机构（HOME_ENTITY_IDS，都取自 taxonomy.ts 的 ENTITIES）；
//   2. 中文标题或摘要、英文原标题里出现 HOME_TERMS 之一——中国市场、中国品牌、和中国有关的海外政策这类；
//   3. 同一事实另有不带「外文」标签的源报道过：先处理的外文稿持了卡、后来的中文稿折叠在它下面时，卡不跟着消失
//      （读取层按当时的报道判，见 packages/backend/src/publication/timeline.ts）。
// 其余的（只在海外卖的车、海外本地市场和工厂的新闻）继续沉到次级展示。词表只写一眼能认出是国内的说法：
// 「理想」「深蓝」「雷达」「远程」「解放」「地平线」「欧拉」这些也是常用词，只写带车型或公司名的形式。

/** sources.json 里标记海外媒体与外文 X 账号的标签。 */
export const FOREIGN_SOURCE_TAG = "外文";

export const HOME_ENTITY_IDS: readonly string[] = [
  // 比亚迪
  "byd", "denza", "fangchengbao", "yangwang",
  // 吉利
  "geely", "lynkco", "zeekr", "volvo", "polestar", "lotus", "smart", "farizon",
  // 奇瑞、长城
  "chery", "exeed", "jetour", "icar", "omoda", "gwm", "haval", "wey", "tank", "ora",
  // 长安、上汽、广汽
  "changan", "deepal", "avatr", "saic", "roewe", "mg", "im", "maxus", "wuling", "baojun", "shangjie", "gac", "aion", "hyptec",
  // 一汽、东风、北汽
  "faw", "hongqi", "bestune", "jiefang", "dongfeng", "voyah", "mengshi", "baic", "arcfox", "xiangjie", "foton",
  // 华为系与新势力
  "huawei", "aito", "seres", "luxeed", "maextro", "jac", "nio", "xpeng", "leapmotor", "li-auto", "xiaomi", "neta", "jiyue",
  // 商用车
  "jmc", "sinotruk", "shacman", "yutong",
  // 电池、智驾与零部件
  "catl", "fudi", "calb", "gotion", "eve", "sunwoda", "svolt", "momenta", "horizon", "zhuoyu", "deeproute", "qcraft", "hesai",
  "robosense", "ecarx", "thundersoft", "apollo", "pony", "weride", "didi", "ehang", "fuyao", "joyson", "tuopu",
  // 经销商集团与行业协会
  "zhongsheng", "yongda", "cpca", "caam", "cada", "catarc",
];

/** `publications.tags` 里主体标签的写法（发布时由 subjects 生成）。 */
export const HOME_ENTITY_TAGS: readonly string[] = HOME_ENTITY_IDS.map((id) => `entity:${id}`);

const HOME_TERMS: readonly string[] = [
  // 中国市场与和中国有关的政策
  "中国", "国内", "在华", "入华", "中方", "对华", "访华", "国产", "国人", "中国大陆", "内地", "中华",
  "上海", "北京", "广州", "深圳", "杭州", "重庆", "成都", "武汉", "合肥", "南京", "长春", "西安", "长沙", "天津", "苏州", "宁波", "香港",
  "工信部", "商务部", "发改委", "国务院", "海关总署", "乘联会", "中汽协", "中汽中心",
  // 车企与品牌
  "比亚迪", "腾势", "方程豹", "仰望汽车", "仰望U",
  "吉利", "领克", "极氪", "沃尔沃", "极星", "路特斯",
  "奇瑞", "星途", "捷途", "iCAR", "欧萌达", "捷酷",
  "长城", "哈弗", "魏牌", "坦克", "欧拉好猫", "欧拉黑猫", "欧拉白猫", "欧拉闪电猫", "欧拉汽车",
  "长安", "深蓝汽车", "深蓝S", "深蓝L", "阿维塔",
  "上汽", "荣威", "名爵", "智己", "五菱", "宝骏", "尚界",
  "广汽", "埃安", "昊铂",
  "一汽", "红旗", "东风", "岚图", "猛士",
  "北汽", "极狐", "享界", "问界", "赛力斯", "智界", "尊界", "江淮",
  "蔚来", "小鹏", "零跑", "小米", "哪吒", "江铃", "重汽", "陕汽", "宇通",
  "理想汽车", "理想L", "理想 L", "理想i", "理想 i", "理想MEGA", "理想ONE",
  // 电池、智驾、零部件、经销商
  "宁德时代", "弗迪", "中创新航", "国轩", "亿纬", "欣旺达", "蜂巢", "Momenta", "地平线征程", "地平线机器人",
  "卓驭", "元戎启行", "轻舟智航", "禾赛", "速腾聚创", "亿咖通", "中科创达", "百度Apollo", "小马智行", "文远知行",
  "滴滴", "亿航", "福耀", "均胜电子", "拓普集团", "中升集团", "永达汽车",
];

/** 英文原标题里的写法，整词匹配（比较时两边都转成小写）。 */
const HOME_ENGLISH_TERMS: readonly string[] = [
  "china", "chinese", "shanghai", "beijing", "shenzhen", "guangzhou",
  "byd", "nio", "xpeng", "geely", "chery", "catl", "huawei", "xiaomi", "leapmotor", "zeekr", "wuling", "omoda", "jaecoo",
  "jetour", "li auto", "seres", "aito",
];

const escapeRe = (term: string) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** PostgreSQL 正则（配合 lower() 使用）：命中任意一项即算讲国内。 */
export const HOME_TERMS_PATTERN = [
  ...HOME_TERMS.map(escapeRe),
  ...HOME_ENGLISH_TERMS.map((term) => `\\m${escapeRe(term)}\\M`),
].join("|");
