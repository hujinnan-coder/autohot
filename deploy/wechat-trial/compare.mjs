import { load } from "cheerio";
import { wechatPostUrl } from "../../packages/backend/src/lib/url.ts";
import accounts from "./accounts.json" with { type: "json" };

export { accounts };
export const channels = [
  ["ggfeed",0,"高工智能汽车 RSS","https://decemberpei.cyou/rssbox/wechat-gaogongzhinengqiche.xml"],
  ["ia",1,"汽车公社官网","https://www.iautodaily.com/"],
  ["ac",1,"汽车公社车家号","https://chejiahao.autohome.com.cn/Authors/12418385"],
  ["finder",2,"方得网官网","https://www.find800.cn/"],
  ["fdauto",2,"方得谈车车家号","https://chejiahao.autohome.com.cn/Authors/7593057"],
  ["eq",3,"易车原创报道","https://i.yiche.com/u61014816/!article/"],
  ["yhome",3,"易车首页","https://www.yiche.com/"],
  ["wan",4,"晚点Auto车家号","https://chejiahao.autohome.com.cn/Authors/264230244"],
  ["rssia",1,"汽车公社 RSS","https://www.iautodaily.com/feed/"],
  ["album0",2,"方得网微信合集","https://mp.weixin.qq.com/mp/appmsgalbum?__biz=MjM5MDAzODExMg==&action=getalbum&album_id=3939844335469854723"],
];

const normalize = s => s.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
const grams = s => new Set(Array.from({ length: s.length-2 }, (_, i) => s.slice(i,i+3)));

export function extract([k,i,,base], text) {
  const rss = k === "ggfeed" || k === "rssia";
  const $ = load(text, { xmlMode: rss });
  const entries = new Map();
  const add = (raw, label, host) => {
    const title = label?.replace(/\s+/g," ").trim();
    if (!title || title.length < 5 || title.length > 180 || title.startsWith("密码保护")) return;
    const url = URL.parse(raw ?? "",base);
    if (!raw || !url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.host !== host) return;
    url.hash = "";
    url.protocol = "https:";
    const ref = wechatPostUrl(url.href);
    if (ref && new URL(ref).searchParams.get("__biz") !== accounts[i][2]) return;
    const row = { channel:k, account:i, url:url.href, ref, title };
    entries.set(row.url, row);
  };
  const host = new URL(base).hostname;
  if (rss) {
    if (!$("channel > title").first().text().includes(accounts[i][1])) return [];
    $("item").each((_, e) => add($(e).children("link").text(),$(e).children("title").text(),
      k === "ggfeed" ? "mp.weixin.qq.com" : host));
  } else if (k === "album0") {
    $("[data-link][data-title]").each((_,e) => add($(e).attr("data-link"),$(e).attr("data-title"),host));
  } else if (host === "chejiahao.autohome.com.cn") {
    if (!$("title").text().includes(i === 2 ? "方得谈车" : accounts[i][1])) return [];
    $('a[href^="/info/"] .title').each((_,e) => add($(e).closest("a").attr("href"),$(e).text(),host));
  } else if (k === "ia") {
    $("h3 a[href], a[href]:has(h3)").each((_,e) => {
      const a = $(e);
      if (!a.text().trim().startsWith("密码保护"))
        add(a.attr("href"),a.find("h3").first().text() || a.text(),host);
    });
  } else if (k === "finder") {
    $('a[href*="/news/"]').each((_,e) => add($(e).attr("href"),$(e).text(),host));
  } else {
    $(k === "eq" ? ".article-item h2 a" : 'a[href*="news.yiche.com/"]').each((_,e) => {
      if (/\.html(?:[?#]|$)/.test($(e).attr("href") ?? "")) add($(e).attr("href"),$(e).text(),"news.yiche.com");
    });
  }
  return [...entries.values()];
}

// Only matching WeChat identities count. Syndication and title similarity are review leads.
export function compare(paid, free) {
  const byAccount = accounts.map((_,i) => free.filter(f=>f.account===i).map(f=> {
    const name=normalize(f.title);
    return {...f, name, parts:grams(name)};
  }));
  return paid.map(p => {
    const name = normalize(p.title), parts = grams(name);
    let best = null, score = 0, label = "未见";
    for (const f of byAccount[p.account]) {
      const same = p.ref && f.ref === p.ref;
      if (!same && (f.seen < p.published - 36*3600 || f.seen > p.published + 72*3600 || (p.ref && f.ref))) continue;
      let rank = 0;
      if (same) rank = 3;
      else if (name.length >= 6 && name === f.name) rank = 2;
      else if (parts.size >= 6 && f.parts.size >= 6) {
        let common = 0;
        for (const g of parts) if (f.parts.has(g)) common++;
        const dice = 2*common/(parts.size+f.parts.size);
        if (common >= 5 && dice >= 0.45) rank = dice;
      }
      if (rank && (rank > score || (rank === score && f.seen < best.seen))) {
        best = f; score = rank;
        label = same ? (f.seen <= p.seen ? "原文按时" : "原文晚到") : rank===2 ? "同标题" : "疑似相关";
      }
    }
    return { ...p, label, best };
  });
}

export function baseline(lines, start, end) {
  const posts = new Map();
  for (const line of lines) {
    if (!line) continue;
    const [id,seen,published,title,biz,mid,idx,app,pos]=JSON.parse(line);
    const account=accounts.findIndex(([sid])=>sid===id);
    if (account<0 || !title || !(start<=published && published<=seen && seen<=end)) continue;
    const ref = biz && mid && idx ? wechatPostUrl("https://mp.weixin.qq.com/s?"+new URLSearchParams({__biz:biz, mid, idx})) : null;
    const key = id+":"+(ref ?? JSON.stringify([app,pos,published,title]));
    if (!posts.has(key) || posts.get(key).seen>seen) posts.set(key,{account,published,seen,title,ref});
  }
  return [...posts.values()];
}
