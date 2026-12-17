// Google News also returns general business news and dealer inventory.
const chinaBrand = /\b(?:BYD|Geely|Chery|GWM|Haval|Changan|SAIC|MG|Omoda|Jaecoo|Leapmotor|Zeekr|Denza|Jetour|XPeng|Nio|Lynk & Co|Great Wall Motors?|CATL|EVE Energy|Gotion|Ebro|Lepas|Yangwang|Hongqi|Dongfeng|BAIC|JAC Motors|Foton|Maxus|Zhongtong)\b|比亚迪|吉利|奇瑞|จีลี่|บีวายดี|เชอรี่|ฉางอัน|Джили|Хавейл|Чери/iu;
const chinaMarket = /\bchin[aeoê]|pekin|beijing|tiongkok|kína|китай|จีน|中国/iu;
const mobility = /\b(?:cars?|automakers?|autos?|vehicles?|trucks?|EVs?|SUVs?|battery|batteries|motor|coches?|carros?|mobil|baterai|montadoras?|NEVs?)\b|autom[oó]|ve[ií]cul|eléctric|elétric|bater[ií]a|autó|akkumulátor|jármű|fahrzeug|wagen|batterie|autobauer|авто|машин|утильсбор|электромоб|รถ|ยานยนต์/iu;

export function overseasHeadline(feedUrl: string, publisher: string, title: string): string | null {
  const domain = URL.parse(feedUrl)?.searchParams.get("q")?.match(/^site:([\w.-]+)\s/)?.[1];
  const host = URL.parse(publisher)?.hostname;
  if (!domain || !host || (host !== domain && !host.endsWith("." + domain))) return null;
  if (/^(?:stage|arcxp-stage|community|search|epaper)\./i.test(host)) return null;
  const headline = title.replace(/ - [^-]+$/, "").trim();
  if (/^(?:used |demo |weekend drive:|\d+ stories )|\b(?:roundup|week in review|weekly digest|promo code|gift guide|used cars for sale|price and specs)\b/i.test(headline)) return null;
  return chinaBrand.test(headline) || (chinaMarket.test(headline) && mobility.test(headline)) ? headline : null;
}

// Feeder lists Top Gear headlines and links only. The origin refuses server-side page reads.
export const HEADLINE_INDEXES = new Set(["web-topgear-uk"]);

// Keep these supplemental feeds on their publisher-supplied text, without paid page recovery.
export const FEED_ONLY_SOURCES = new Set(["rss-bevolt", "rss-flotauto", "rss-leblogauto"]);

// Separate slower accounts from the half-hour editorial searches. Filter the full
// post and any quoted original locally, keeping the queries eligible for batching.
const automotive = /\b(?:autos?|auto[mw]\w*|cars?|vehicles?|trucks?|evs?|automotive|electric mobility|batter(?:y|ies)|lithium|charging|chargers?|robotaxis?|driverless|self-driving|assisted driving|fsd|byd|tesla|geely|xpeng|chery|saic|stellantis|volkswagen|mercedes|ford|bmw|general motors|uaw)\b/i;
const trade = /\b(?:china|chinese|beijing|prc)\b/i;
const industry = /\b(?:tariffs?|duties|subsid\w*|exports?|imports?|supply chains?|manufacturing|factories|factory|semiconductors?|rare earths?|critical minerals?|investment|trade|tech(?:nology)? transfer|industrial policy)\b/i;
const policy = (text: string) => automotive.test(text) || /connected security act/i.test(text)
  || (trade.test(text) && industry.test(text) && !/agricultur|farming|food exports|fisheries/i.test(text));
const french = (text: string) => automotive.test(text) || /voitur|véhicul|automobil|conduite|routière|autorout|recharge|batterie|mobilité électrique|constructeur|permis de conduire/i.test(text);
const charging = (text: string) => /robotaxi|cybercab|semi\b|megacharg|megawatt|\bMW\b|\bV[4-9]\b|NACS|CCS|third.party|non.tesla|pricing|tariff|partnership|milestone|first (?:ever|in)|\b\d[\d,]* sites\b|\b(?:[5-9]\d|\d{3,})\s+(?:stalls|chargers|posts)\b/i.test(text);
const xAccounts = new Map<string, { minutes: number; keep?: (text: string) => boolean }>([
  ["x-fbermingham", { minutes: 30, keep: policy }],
  ["x-robotaxi", { minutes: 30 }],
  ["x-teslaeurope", { minutes: 30 }],
  ["x-waymo", { minutes: 60 }],
  ["x-zhujiajun", { minutes: 60 }],
  ["x-senatorslotkin", { minutes: 60, keep: policy }],
  ["x-berniemoreno", { minutes: 60, keep: policy }],
  ["x-teslacharging", { minutes: 120, keep: charging }],
  ["x-rivian", { minutes: 120 }],
  ["x-philippetabarot", { minutes: 120, keep: french }],
]);

export const xAccountMinutes = (id: string) => xAccounts.get(id)?.minutes;

export function keepXPost(id: string, text: string): boolean {
  const rule = xAccounts.get(id);
  if (!rule) return true;
  if (/shop\.tesla\.com|adventure accessories|black friday|weekly roundup|week in review|supercharger badges/i.test(text)) return false;
  if (id === "x-waymo" && /official(?:ly the)? ride-hail|wrapped fleet|holiday wardrobe|@dunemovie|AI in Motion|drop a comment|table tennis/i.test(text)) return false;
  if (id === "x-robotaxi" && /【引用 @|^thanks for welcoming us/i.test(text)
      && !/launch|expand|available|service area|rollout|price|fare|miles|safety|collision|incident|crash|disabilit|blind|\$\d/i.test(text)) return false;
  if (/\b(?:happy holidays|merry christmas|happy new year|happy thanksgiving|giveaway|promo code|shop now|book (?:your |a )?(?:test|demo) drive|order (?:yours|now))\b/i.test(text)
      && !/robotaxi|cybercab|driverless|rollout|approved|recall|tariff|charging stations|more cars/i.test(text)) return false;
  return !rule.keep || rule.keep(text.replace(/https?:\/\/\S+/gi, ""));
}

// The official endpoint returns a persistent HTTP challenge from the production network.
export function refusalDelayMinutes(id: string, error: string): number | null {
  return id === "rss-largus" && error === "HTTP 403" ? 1440 : null;
}
