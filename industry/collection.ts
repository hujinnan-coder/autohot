export { complaintGroupKey, complaintSignalKey, complaintText } from "./complaints.ts";

// Google News also returns general business news and dealer inventory.
const chinaBrand = /\b(?:BYD|Geely|Chery|GWM|Haval|Changan|SAIC|GAC|Wuling|Chirey|Omoda|Jaecoo|Leapmotor|Zeekr|Denza|Jetour|XPeng|Nio|Lynk & Co|Great Wall Motors?|CATL|EVE Energy|Gotion|Ebro|Lepas|Yangwang|Hongqi|Dongfeng|BAIC|JAC Motors|Foton|Maxus|Zhongtong)\b|比亚迪|吉利|奇瑞|จีลี่|บีวายดี|เชอรี่|ฉางอัน|Джили|Хавейл|Чери|Чанган|شيري|جيلي|شانجان|هافال|زيكر|أومودا|اومودا|جايكو|إكس بينغ|اكس بينغ|بي واي دي|هونغتشي|دونغ فينغ|دينزا|وولينغ|جريت وول|لياب موتور|ليب موتور/iu;
const chinaMarket = /\bchin[aeoê]|pekin|beijing|tiongkok|kína|китай|จีน|中国|\bcina\b|\bcines[ei]\b|\bpechino\b|الصين/iu;
const mobility = /\b(?:cars?|automakers?|autos?|vehicles?|trucks?|EVs?|SUVs?|battery|batteries|motor|coches?|carros?|mobil|baterai|montadoras?|NEVs?)\b|autom[oó]|ve[ií]cul|eléctric|elétric|bater[ií]a|autó|akkumulátor|jármű|fahrzeug|wagen|batterie|autobauer|elektroauto|авто|машин|утильсбор|электромоб|รถ|ยานยนต์|vettur|elettric|سيار|مركب|كهربائ/iu;

export function overseasHeadline(feedUrl: string, publisher: string, title: string, sourceName: string): string | null {
  const domain = URL.parse(feedUrl)?.searchParams.get("q")?.match(/^site:([\w.-]+)(?:[/?#]\S*)?\s/)?.[1];
  const origin = URL.parse(publisher);
  if (!origin || !["https:", "http:"].includes(origin.protocol)) return null;
  const host = origin.hostname;
  if (!domain || !host || (host !== domain && !host.endsWith("." + domain))) return null;
  if (/(?:^|\.)(?:stage|arcxp-stage|community|search|epaper)\./i.test(host)) return null;
  // Only remove the feed's actual source name. A dash can introduce a price or a qualification.
  const suffix = " - " + sourceName;
  const headline = sourceName && title.endsWith(suffix) ? title.slice(0, -suffix.length).trim() : title;
  // A safety recall of used vehicles is news even when the first word looks like a listing.
  if (/^used /i.test(headline) && (/\bfor sale\b/i.test(headline)
    || !/\b(?:recalled|safety recall|recall over|recall for)\b/i.test(headline))) return null;
  if (/^(?:demo |weekend drive:|photo \d+\s*[-–—:]?|foto'?s?\s|\d+ stories )|\b(?:roundup|week in review|weekly digest|promo code|gift guide|used cars for sale|price and specs)\b/i.test(headline)) return null;
  // MG is also a dosage unit. Keep the car maker, but do not admit medicine by its weight.
  const brands = headline.replace(/\d\s*mg\b/gi, "");
  return chinaBrand.test(brands) || /\bMG\b/i.test(brands)
    || ((chinaMarket.test(headline) || /\bJAC\b/i.test(headline)) && mobility.test(headline)) ? headline : null;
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
  const shop = /shop\.tesla\.com/i.test(text);
  text = text.replace(/https?:\/\/\S+/gi, " ").trim();
  // Explicit safety and employment events can be quoted alongside a seasonal promotion.
  const recall = /\b(?:product recalls?|safety recalls?|recalls? \d+|recall of|recall for|recalled|rappel de \d+)\b/i.test(text);
  const incident = /\b(?:fatal (?:crash|accident|collision)|safety investigation|cut(?:s|ting)? [\d,]+ (?:factory )?jobs|layoffs?)\b/i.test(text);
  if (recall || incident) return (!rule.keep && recall) || rule.keep?.(text) === true || automotive.test(text) || (recall && /voitures?|véhicules?/i.test(text));
  if (shop || /adventure accessories|black friday|weekly roundup|week in review|supercharger badges/i.test(text)) return false;
  if (id === "x-waymo" && /official(?:ly the)? ride-hail|wrapped fleet|holiday wardrobe|@dunemovie|AI in Motion|drop a comment|table tennis/i.test(text)) return false;
  if (id === "x-robotaxi" && /【引用 @|^thanks for welcoming us/i.test(text)
      && !/launch|expand|available|service area|rollout|price|fare|miles|safety|collision|incident|crash|disabilit|blind|\$\d/i.test(text)) return false;
  if (/\b(?:happy holidays|merry christmas|happy new year|happy thanksgiving|giveaway|promo code|shop now|book (?:your |a )?(?:test|demo) drive|order (?:yours|now))\b/i.test(text)
      && !/launch|expand|available|service area|rollout|approved|recall|tariff|charging stations|more cars|collision|crash/i.test(text)) return false;
  return !rule.keep || rule.keep(text);
}

// L'Argus persistently refuses requests. Politico also has healthy stretches between refusals.
export function refusalDelayMinutes(id: string, error: string): { minutes: number; repeatFrom?: number } | null {
  if (error !== "HTTP 403") return null;
  if (id === "rss-largus") return { minutes: 1440 };
  if (id === "rss-politico-eu") return { minutes: 1440, repeatFrom: 3 };
  return null;
}
