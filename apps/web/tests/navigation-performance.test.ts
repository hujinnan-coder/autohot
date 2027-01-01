// Failure modes, fixed before changing public loaders or prefetch:
// - returning to a page that was already open still needs the network;
// - query variants mix content/SEO, or restores lose their anchor;
// - hovering downloads pages, a press no longer loads data or its click asks again, scroll-through touches
//   download it, or a failed prefetch breaks the current page;
// - visits renew deadlines, expired/errors stay cached, or refresh stops working;
// - Agent tabs choose an invalid panel or leave canonical/history behind;
// - search downloads two whole pages, requests before opening, or never retries/updates suggestions.
// Reader work failures fixed before changing enhancement and return-position code:
// - offscreen code downloads/runs immediately, visible code stays plain, or raw copying changes;
// - tiny/linked pictures become zoom buttons, or language changes keep old handlers;
// - a deep return loses its anchor, or folded dates confuse the anchor search.
import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { load } from "cheerio";
import { chromium, webkit, expect, type Browser } from "@playwright/test";
import type { ReportDetail } from "@aihot/contracts/site";
import { FIXTURE_AT as at, fakeApi, feedItem, itemDetail, startWebServer, visit, type WebServer } from "./web-server.ts";

const item = feedItem({id:'navigation-fixture',title:'性能检查文章'});
const detail = itemDetail({id:item.id,title:item.title,originalTitle:'Fixture article'});
const codeSource='import json\n\nwith open("data.json") as file:\n    data = json.load(file)\n\nfor record in data:\n    print(record["title"])\n';
const readerBody=Array.from({length:30},(_,i)=>`<p>阅读段落 ${i}：先阅读文章，再查看后面的代码和图片。正文保持可读，图片和代码在需要时增强。</p>`).join('')
  +`<pre><code>${codeSource}</code></pre><pre><code>x = 1</code></pre>`
  +Array.from({length:12},(_,i)=>`<img src="/reader-image/${i}.svg" alt="正文配图 ${i}" width="640" height="360" loading="lazy">`).join('')
  +'<img src="/reader-image/tiny.svg" alt="小图标" width="16" height="16" loading="lazy"><a href="https://example.org"><img src="/reader-image/linked.svg" alt="链接图片" width="640" height="360" loading="lazy"></a>';
const report = (kind:'daily'|'weekly'|'monthly'): ReportDetail => ({kind,key:kind==='daily'?'2026-10-04':kind==='weekly'?'2026-W40':'2026-10',issueNumber:1,title:'Fixture '+kind,generatedAt:at,lead:{title:'Fixture '+kind,leadParagraph:'Fixture report'},leadItemId:null,overview:null,highlights:[],sections:[],flashes:[],cover:null,metrics:{},readingMinutes:1,prev:null,next:null,mentions:[]});
const memberBrands = [{slug:'byd',name:'比亚迪'},{slug:'denza',name:'腾势'},{slug:'yangwang',name:'仰望'}];
const groupLabel = '比亚迪集团（含旗下品牌：比亚迪、腾势、仰望）';
const hits: string[] = [];
let suggestionsVersion=1;
let failing='';
let ttl=60;
let web:WebServer;
let origin:string;
let chrome:Browser;
let safari:Browser;
const api=fakeApi((url,res,req)=>{
  const p=url.pathname;
  if(p==='/api/site/meta'||p==='/api/site/track')return;
  if(p==='/api/admin/me'){ if(failing===p)res.statusCode=401;return {}; }
  hits.push(req.url!);
  if(p===failing){res.statusCode=503;return {code:'unavailable'};}
  const topics = [
    {slug:'xiaomi',name:'小米汽车',group:'company',recent:5},
    {slug:'xiaomi-su7',name:'小米 SU7',group:'model',recent:1},
    {slug:'byd-group',name:'比亚迪集团',group:'company',recent:4,memberBrands},
    {...memberBrands[2]!,group:'company',recent:2},
    {...memberBrands[0]!,group:'company',recent:8},
    {...memberBrands[1]!,group:'company',recent:6},
  ];
  if(p==='/api/site/search/suggestions')return {topics,daily:[{key:'2026-10-03',title:'小米汽车发布'}],hot:[{rank:1,title:'建议版本 '+suggestionsVersion,to:'/story/fixture'}]};
  if(p==='/api/site/topics')return {groups:[{key:'company',name:'品牌与公司'},{key:'model',name:'车型'}],topics:topics.map(t=>({...t,definition:'Fixture',brand:null,total:1,indexable:false,latest:null}))};
  if(p==='/api/site/following/feed')return {items:[],hasMore:false};
  if(p==='/api/site/hot')return {computedAt:at,windowHours:24,entries:[{rank:1,story:{publicId:'fixture',title:'建议版本 '+suggestionsVersion},heat:10,trend:'flat',trendPct:0,badges:[],participantCount:0,sourceCount:0,sourceNames:[],participants:[],spark:[],summary:null,latest:null,cover:null}]};
  if(p==='/api/site/timeline'){
    res.setHeader('X-Accel-Expires','@'+(Math.floor(Date.now()/1000)+ttl));
    const category=url.searchParams.get('category');
    const shown={...item,title:category?'分类 '+category:'性能检查文章'};
    const tag = url.searchParams.get("tag");
    if (tag === "covers" || tag === "later-cover") {
      const firstCover = tag === "covers" ? 1 : 2;
      const cards = Array.from({ length: firstCover + 2 }, (_, i) => {
        const id = `report-${i}`;
        const url = `/api/img-proxy?u=${id}&mode=thumb&sig=fixture`;
        const cover = i >= firstCover ? { url, srcSet: `${url} 360w, ${url.replace("thumb", "hero")} 720w` } : null;
        return { key: id, anchorAt: at, item: { ...item, id, cover }, group: null };
      });
      return { filters: { channel: "all", category, tag }, cards, nextCursor: null, hot: null, dayCounts: { "2026-10-04": cards.length } };
    }
    if (url.searchParams.get("tag") === "gallery") {
      const media = ["车头", "视频", "车尾", "内饰", "轮毂"].map((alt, i) => ({
        alt, kind: i === 1 ? "video" : "image", url: `/reader-image/thumb-${i}.svg`, fullUrl: `/reader-image/full-${i}.svg`, poster: null,
      }));
      const post = { ...item, channel: "weibo", weibo: { author: "外观实拍", media } };
      return { filters: { channel: "all", category, tag: "gallery" }, cards: [{ key: item.id, anchorAt: at, item: post, group: null }], nextCursor: null, hot: null, dayCounts: { "2026-10-04": 1 } };
    }
    if(url.searchParams.get('tag')==='long-reading'){
      const cards=Array.from({length:180},(_,i)=>({key:'long-'+i,anchorAt:i<60?at:'2026-10-03T08:00:00.000Z',item:{...item,id:'long-'+i,title:'长列表文章 '+i,summary:'用于核实深处阅读返回的固定摘要。'.repeat(3)},group:null}));
      return {filters:{channel:'all',category:null,tag:'long-reading'},cards,nextCursor:null,hot:null,dayCounts:{'2026-10-04':60,'2026-10-03':120}};
    }
    return {filters:{channel:'all',category,tag:null},cards:[{key:shown.id,anchorAt:at,item:shown,group:null}],nextCursor:null,hot:null,dayCounts:{'2026-10-04':1}};
  }
  if(p==='/api/site/pool'){
    const page=Number(url.searchParams.get('page')||1);
    const fieldOptions = [{slug:'smart-driving',name:'智能驾驶'}, {slug:'battery',name:'动力电池'}, {slug:'chips',name:'汽车芯片'}];
    const fields = fieldOptions.filter(f => url.searchParams.get('fields')?.split(',').includes(f.slug)).map(f => f.slug);
    const q = url.searchParams.get('q'), category = url.searchParams.get('category'), tab = url.searchParams.get('tab') ?? 'time';
    const words = q?.split(/\s+/) ?? [];
    const empty = q === "仅见正文" && (!!category || fields.length > 0);
    return {fieldOptions,filters:{channel:url.searchParams.get('channel')??'all',category,tag:url.searchParams.get('tag'),fields,q,tab,searchedTerms:words.length>6?words.slice(0,6):undefined},
      items:empty?[]:[{...item,title:'全部第 '+page+' 页'}],page,pageCount:empty?0:3,total:empty?0:3,todayCount:1,freshness:at};
  }
  if(p==='/api/site/items/navigation-fixture')return detail;
  if(p==='/api/site/items/navigation-fixture/original')return {...detail,body:{zh:null,original:'<p>Original fixture</p>',zhKind:null,complete:true},bodyLanguage:'original'};
  if(p==='/api/site/items/reader-fixture')return {...detail,id:'reader-fixture',title:'阅读增强检查',body:{...detail.body,zh:readerBody}};
  if(p==='/api/site/items/reader-fixture/original')return {...detail,id:'reader-fixture',title:'阅读增强检查',body:{...detail.body,zh:null,original:'<p>Original reader text</p>'},bodyLanguage:'original'};
  if(p==='/api/site/items/scroll-fixture'||p==='/api/site/items/scroll-fixture/original'){
    const original=p.endsWith('/original');
    const body=`<p>${original?'Original article':'中文正文'}</p>`+'<p>固定正文用于保留阅读位置。</p>'.repeat(original?45:90);
    return {...detail,id:'scroll-fixture',summary:'固定摘要。'.repeat(90),body:{zh:original?null:body,original:original?body:null,zhKind:'translation',complete:true},bodyLanguage:original?'original':'zh'};
  }
  if(p.startsWith('/api/site/items/long-'))return {...detail,id:p.split('/').at(-1),title:'长列表详情'};
  const reports=p.match(/^\/api\/site\/reports\/(daily|weekly|monthly)\/(.+)$/);
  if(reports){const r=report(reports[1] as 'daily'|'weekly'|'monthly');const nav=[{key:r.key,issueNumber:1,title:r.title,count:0}];
    // A kind's entry (/daily) sends the reader on: the issue's own address and its navigation are asked for too.
    if(reports[2]==='latest-page')return {report:r,index:nav};
    if(reports[2]===r.key)return r;
    if(reports[2]!.startsWith('navigation/'))return {items:nav};}
});

before(async()=>{
  // Started together; whatever started is stopped in after() even when another one failed.
  const started=await Promise.allSettled([
    startWebServer(api).then(w=>{web=w;origin=w.origin;}),
    chromium.launch({channel:'chromium'}).then(b=>{chrome=b;}),
    webkit.launch().then(b=>{safari=b;}),
  ]);
  for(const result of started)if(result.status==='rejected')throw result.reason;
});
after(async()=>{
  await chrome?.close();await safari?.close();
  await web?.stop();
});

test("a desktop tag can be cleared by its chip or by choosing all, keeping other query parameters", async () => {
  const page = await chrome.newPage({ viewport: { width: 1280, height: 800 } });
  const tagged = `${origin}/all?tag=${encodeURIComponent("技术发布")}`;
  try {
    await visit(page, tagged);
    const chip = page.getByRole("link", { name: "取消标签：技术发布" });
    await expect(chip).toBeVisible();
    await chip.click();
    await expect(page).toHaveURL(`${origin}/all`);
    await visit(page, `${tagged}&q=发布&tab=relevance`);
    const filters = page.getByRole("navigation", { name: "筛选", exact: true });
    const tech = filters.getByRole("link", { name: "技术", exact: true });
    const href = new URL((await tech.getAttribute("href"))!, origin);
    assert.equal(href.searchParams.get("tag"), "技术发布");
    await filters.getByRole("link", { name: "全部", exact: true }).click();
    await expect(page).toHaveURL(`${origin}/all?q=%E5%8F%91%E5%B8%83&tab=relevance`);
  } finally {
    await page.close();
  }
});

// One engine per behaviour: WebKit for what phone readers do (iPhone Safari), Chromium for desktop-only
// pointer behaviour such as hover and mouse presses. The router and caches are the same code in both.
test('SSR list and visited query variants return offline without another read',async()=>{
  const context=await safari.newContext({viewport:{width:390,height:844}});
  const page=await context.newPage();
  try{
    await visit(page,origin+'/');
    await expect(page.getByRole('link',{name:'性能检查文章',exact:true})).toBeVisible();
    await page.getByRole('link',{name:'性能检查文章',exact:true}).click();
    await expect(page.getByText('固定正文',{exact:true})).toBeVisible();
    await context.setOffline(true);
    await page.goBack();
    await expect(page.getByRole('link',{name:'性能检查文章',exact:true})).toBeVisible({timeout:1500});
    await context.setOffline(false);
    await page.getByRole('button',{name:/^筛选/}).click();
    await page.getByRole('link',{name:'新车',exact:true}).click();
    await expect(page.getByRole('link',{name:'分类 new-car',exact:true})).toBeVisible();
    await page.getByRole('button',{name:/^筛选/}).click();
    await page.getByRole('link',{name:'技术',exact:true}).click();
    await expect(page.getByRole('link',{name:'分类 tech',exact:true})).toBeVisible();
    await context.setOffline(true);
    await page.goBack();
    await expect(page.getByRole('link',{name:'分类 new-car',exact:true})).toBeVisible({timeout:1500});
    await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href',origin+'/?category=new-car');
  }finally{await context.close();}
});

test("a sideways gesture or a short slow pull leaves the phone filter usable", async () => {
  const page = await safari.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  try {
    await visit(page, origin + "/");
    await page.getByRole("button", { name: "筛选", exact: true }).tap();
    const sheet = page.getByRole("dialog", { name: "筛选" });
    const option = sheet.getByRole("link", { name: "新车" });
    const drag = (dx: number, dy: number) => option.evaluate(async (el, { x, y }) => {
      const send = (type: string, clientX: number, clientY: number) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX, clientY }] });
        el.dispatchEvent(event);
      };
      send("touchstart", 0, 0);
      await new Promise(resolve => setTimeout(resolve, 120));
      send("touchmove", x, y);
      send("touchend", x, y);
    }, { x: dx, y: dy });
    await drag(100, 24);
    await drag(0, 24);
    await option.tap();
    await expect(page.getByRole("link", { name: "分类 new-car" })).toBeVisible();
  } finally {
    await page.close();
  }
});

test('hover downloads nothing, a press fetches article data once for its click, touches that move do not, and failed prefetch does not replace the current page',async()=>{
  const context=await chrome.newContext();const page=await context.newPage();
  const press={button:0,pointerType:'mouse',isPrimary:true};
  try{
    await visit(page,origin+'/');
    const link=page.getByRole('link',{name:'性能检查文章',exact:true});
    const start=hits.length;
    // In one task, as a scroll moves within the hold that makes a still touch a press; two calls can be further apart.
    await link.evaluate(a=>{for(const type of ['touchstart','touchmove'])a.dispatchEvent(new TouchEvent(type,{bubbles:true,cancelable:true,composed:true}));});
    await link.hover();await page.waitForTimeout(300);
    await page.getByRole('heading',{name:'精选',exact:true}).click();
    assert.equal(hits.slice(start).filter(x=>x.startsWith('/api/site/items/')).length,0);
    await link.click();await expect(page.getByText('固定正文',{exact:true})).toBeVisible();
    assert.equal(hits.slice(start).filter(x=>x.startsWith('/api/site/items/')).length,1,'the click reuses the prefetch its press started');
    const fresh=await chrome.newContext();const freshPage=await fresh.newPage();
    try{
      await visit(freshPage,origin+'/');failing='/api/site/items/navigation-fixture';
      const failed=freshPage.waitForResponse(r=>r.url().includes('/items/navigation-fixture.data')&&r.status()===503);
      await freshPage.getByRole('link',{name:'性能检查文章',exact:true}).dispatchEvent('pointerdown',press);await failed;
      await expect(freshPage.getByRole('heading',{name:'精选',exact:true})).toBeVisible();
    }finally{await fresh.close();}
  }finally{failing='';await context.close();}
});

test('SSR all-pages and report kinds return offline with their own content',async()=>{
  const context=await chrome.newContext();const page=await context.newPage();
  try{
    await visit(page,origin+'/all');
    await page.locator('a[href="/all?page=2"]').first().click();
    await expect(page.getByRole('link',{name:'全部第 2 页',exact:true})).toBeVisible();
    await context.setOffline(true);await page.goBack();
    await expect(page.getByRole('link',{name:'全部第 1 页',exact:true})).toBeVisible({timeout:1500});
    await context.setOffline(false);await visit(page,origin+'/daily');
    await expect(page).toHaveURL(origin+'/daily/2026-10-04');
    await page.locator('#main').getByRole('link',{name:'周报',exact:true}).click();
    await expect(page.locator('#report-start')).toContainText('周报');
    // A kind's entry only sends a reader on, so offline it is the issue's own page that returns.
    await context.setOffline(true);await page.goBack();
    await expect(page.locator('#report-start')).toContainText('日报',{timeout:1500});
  }finally{await context.close();}
});

// A prefetch of the newly selected link must not be mistaken for an explicit refresh of that page.
// Disable HTTP reuse here: otherwise the browser cache can hide a lost document-level result.
test('a press on a selected link preserves visited data and the next revisit starts no data request',async()=>{
  const context=await chrome.newContext();const page=await context.newPage();
  const requests:string[]=[];
  await context.route('**/*.data*',route=>route.continue());
  page.on('request',request=>{if(request.url().includes('.data'))requests.push(request.url());});
  try{
    await visit(page,origin+'/');
    await page.getByRole('link',{name:'新车',exact:true}).click();
    await expect(page.getByRole('link',{name:'分类 new-car',exact:true})).toBeVisible();
    await page.getByRole('link',{name:'新车',exact:true}).dispatchEvent('pointerdown',{button:0,pointerType:'mouse',isPrimary:true});
    await page.waitForTimeout(150);
    await page.getByRole('link',{name:'技术',exact:true}).click();
    await expect(page.getByRole('link',{name:'分类 tech',exact:true})).toBeVisible();
    await page.getByRole('link',{name:'技术',exact:true}).dispatchEvent('pointerdown',{button:0,pointerType:'mouse',isPrimary:true});
    await page.waitForTimeout(150);
    const before=requests.length;
    await page.getByRole('link',{name:'新车',exact:true}).click();
    await expect(page.getByRole('link',{name:'分类 new-car',exact:true})).toBeVisible();
    assert.deepEqual(requests.slice(before),[],'neither prefetch nor navigation may evict and reload a still-valid visited page');
  }finally{await context.close();}
});

test('a revisit never renews the original deadline; an expired read shows an error and a reload asks again',async()=>{
  const context=await chrome.newContext();const page=await context.newPage();
  try{
    await page.clock.install();ttl=1;
    await visit(page,origin+'/');
    await page.getByRole('link',{name:'性能检查文章',exact:true}).click();await expect(page.getByText('固定正文',{exact:true})).toBeVisible();
    failing='/api/site/timeline';
    await page.clock.runFor(1500);
    await page.goBack();await expect(page.getByRole('heading',{name:'暂时无法加载',exact:true})).toBeVisible();
    failing='';ttl=60;
    await page.reload();await expect(page.getByRole('link',{name:'性能检查文章',exact:true})).toBeVisible();
  }finally{ttl=60;failing='';await context.close();}
});

test('SSR freshness spent in an upstream cache is not renewed by HTML hydration',async()=>{
  const context=await chrome.newContext();const page=await context.newPage();
  try{
    ttl=0;await visit(page,origin+'/');
    await page.getByRole('link',{name:'性能检查文章',exact:true}).click();await expect(page.getByText('固定正文',{exact:true})).toBeVisible();
    const start=hits.length;ttl=60;
    await page.goBack();await expect(page.getByRole('link',{name:'性能检查文章',exact:true})).toBeVisible();
    assert.equal(hits.slice(start).filter(x=>x.startsWith('/api/site/timeline')).length,1);
  }finally{ttl=60;await context.close();}
});

test('Agent tabs finish offline with matching canonical; invalid direct tabs and anchored links keep a panel',async()=>{
  const context=await chrome.newContext();const page=await context.newPage();
  try{
    await visit(page,origin+'/agent');
    await expect(page.getByText(/这一页只对管理员开放/)).toBeVisible();
    // Keyboard only: the selected tab is the list's Tab stop, and the arrow keys select and move to its neighbour.
    const tabs=page.getByRole('tablist',{name:'接入方式'}).getByRole('tab');
    const chosen=async()=>tabs.evaluateAll((els)=>els.indexOf(document.activeElement as HTMLElement)+' '+els.findIndex((el)=>el.getAttribute('aria-selected')==='true'));
    await page.getByRole('tablist',{name:'接入方式'}).getByRole('tab',{selected:true}).focus();
    assert.deepEqual(await chosen(),'0 0');
    await page.keyboard.press('ArrowRight');
    await expect.poll(chosen).toBe('1 1');
    await page.keyboard.press('End');
    await expect.poll(chosen).toBe(`${(await tabs.count())-1} ${(await tabs.count())-1}`);
    await page.keyboard.press('ArrowLeft');
    await expect.poll(chosen).toBe(`${(await tabs.count())-2} ${(await tabs.count())-2}`);
    await page.keyboard.press('Home');
    await expect.poll(chosen).toBe('0 0');
    await context.setOffline(true);
    await page.getByRole('tablist',{name:'接入方式'}).getByRole('tab',{selected:true}).click();
    await expect(page.locator('#agent-panel')).not.toBeEmpty();
    for(const [tab,name] of [['mcp',/^MCP/],['rss',/^RSS/],['api',/^REST API/]] as const){
      const choice=page.getByRole('tab',{name});
      // The active track was exercised above; compare navigation through every remaining track.
      if(await choice.getAttribute('aria-selected')==='true')continue;
      const target=await choice.getAttribute('href');
      await choice.click();
      await expect(page).toHaveURL(origin+target,{timeout:1500});
      await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href',origin+target);
      await expect(page.locator('#agent-panel')).toHaveAttribute('aria-labelledby','agent-tab-'+tab);
      await expect(page.locator('#agent-panel')).not.toBeEmpty();
    }
    await context.setOffline(false);
    await visit(page,origin+'/agent?tab=unknown');
    await expect(page.getByRole('tab').first()).toHaveAttribute('aria-selected','true');
    await expect(page.locator('#agent-panel')).not.toBeEmpty();
    await visit(page,origin+'/agent#agent-api-recovery');
    await expect(page.locator('#agent-api-recovery')).toBeVisible();
  }finally{await context.close();}
});

test('phone suggestions load only on opening, use one small read, retry failures and update on reopening',async()=>{
  const context=await safari.newContext({viewport:{width:390,height:844}});const page=await context.newPage();
  try{
    suggestionsVersion=1;await visit(page,origin+'/');
    assert.equal(hits.filter(x=>x==='/api/site/search/suggestions').length,0);
    let start=hits.length;
    await page.getByRole('button',{name:'搜索',exact:true}).click();
    await expect(page.getByRole('link',{name:'1 建议版本 1',exact:true})).toBeVisible();
    await page.getByRole('searchbox').fill('su7');
    await expect(page.getByRole('link',{name:'小米 SU7'})).toHaveAttribute('href','/topics/xiaomi-su7');
    await expect(page.getByRole('link',{name:'小米汽车'})).toHaveCount(0);
    await page.getByRole('searchbox').fill('比亚迪');
    await expect(page.getByRole('link',{name:'比亚迪集团',exact:true})).toHaveAttribute('href','/topics/byd-group');
    assert.deepEqual(hits.slice(start),['/api/site/search/suggestions']);
    await page.getByRole('button',{name:'取消',exact:true}).click();
    suggestionsVersion=2;start=hits.length;
    await page.getByRole('button',{name:'搜索',exact:true}).click();
    await expect(page.getByRole('link',{name:'1 建议版本 2',exact:true})).toBeVisible();
    assert.deepEqual(hits.slice(start),['/api/site/search/suggestions']);
    await page.getByRole('button',{name:'取消',exact:true}).click();
    failing='/api/site/search/suggestions';await page.getByRole('button',{name:'搜索',exact:true}).click();
    await expect(page.getByRole('link',{name:'1 建议版本 2',exact:true})).not.toBeVisible();
    await page.getByRole('button',{name:'取消',exact:true}).click();failing='';suggestionsVersion=3;
    await page.getByRole('button',{name:'搜索',exact:true}).click();
    await expect(page.getByRole('link',{name:'1 建议版本 3',exact:true})).toBeVisible();
  }finally{failing='';await context.close();}
});

test('topic directory filters by group and model locally without losing the brand link',async()=>{
  const page = await chrome.newPage({viewport:{width:375,height:812}});
  try {
    await visit(page,origin+'/topics');
    await expect(page.getByRole('heading',{name:'主题',level:1})).toBeVisible();
    await expect(page.getByRole('link',{name:groupLabel})).toHaveAttribute('title',groupLabel);
    const start = hits.length;
    await page.getByRole('button',{name:'车型',exact:true}).click();
    await expect(page.getByRole('link',{name:/小米汽车/})).toHaveCount(0);
    await page.getByRole('searchbox',{name:'查找主题'}).fill('小米su7');
    await expect(page.getByRole('link',{name:/小米 SU7/})).toHaveAttribute('href','/topics/xiaomi-su7');
    await page.getByRole('searchbox',{name:'查找主题'}).fill('');
    await page.getByRole('group',{name:'主题分组'}).getByRole('button',{name:'全部'}).click();
    await expect(page.getByRole('link',{name:/小米汽车/})).toHaveAttribute('href','/topics/xiaomi');
    assert.deepEqual(hits.slice(start),[]);
  } finally { await page.close(); }
});

test("a phone model suggestion and the search result keep the same topic when switching order", async () => {
  const page = await chrome.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  try {
    await visit(page, origin + "/");
    await page.getByRole("button", { name: "搜索", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "搜索" });
    const query = "小米 su7";
    await dialog.getByRole("searchbox").fill(query);
    await expect(dialog.getByRole("link", { name: "小米 SU7" })).toHaveAttribute("href", "/topics/xiaomi-su7");
    await dialog.getByRole("searchbox").press("Enter");
    const related = page.getByRole("navigation", { name: /相关主题/ });
    await expect(related.getByRole("link", { name: /小米 SU7/ })).toHaveAttribute("href", "/topics/xiaomi-su7");
    await expect(related.getByRole("link", { name: /小米汽车/ })).toHaveCount(0);
    assert.deepEqual(Object.fromEntries(new URL(page.url()).searchParams), { q: query });
    const relevance = page.getByRole("link", { name: /按相关度/ });
    await relevance.click();
    await expect(relevance).toHaveAttribute("aria-current", "page");
    assert.deepEqual(Object.fromEntries(new URL(page.url()).searchParams), { q: query, tab: "relevance" });
    await expect(related.getByRole("link", { name: /小米 SU7/ })).toHaveAttribute("href", "/topics/xiaomi-su7");
  } finally { await page.close(); }
});

test('following keeps candidate brands beside their group and identifies the group after following it',async()=>{
  const page = await chrome.newPage({viewport:{width:390,height:844}});
  try {
    await visit(page,origin+'/following');
    const group = page.getByRole('button',{name:`关注${groupLabel}`,exact:true});
    await expect(group).toHaveAttribute('title',groupLabel);
    assert.deepEqual(await page.getByRole('button',{name:/^关注/}).allTextContents(),[
      '+ 小米汽车', '+ 比亚迪集团', '+ 比亚迪', '+ 腾势', '+ 仰望',
    ]);
    await group.click();
    await expect(page.getByRole('button',{name:`取消关注${groupLabel}`,exact:true})).toHaveAttribute('title',groupLabel);
  } finally { await page.close(); }
});

test('reader enhancements wait for visible code and update only the picture that loaded',async()=>{
  const context=await safari.newContext({viewport:{width:390,height:844}});
  const page=await context.newPage();
  const scripts:string[]=[];page.on('request',r=>{if(r.url().includes('/assets/')&&r.url().includes('highlight-'))scripts.push(r.url());});
  await page.route('**/reader-image/*.svg',route=>route.fulfill({contentType:'image/svg+xml',body:`<svg xmlns="http://www.w3.org/2000/svg" width="${route.request().url().endsWith('/tiny.svg')?16:640}" height="360"><rect width="640" height="360" fill="red"/></svg>`}));
  try{
    await visit(page,origin+'/items/reader-fixture');
    await expect(page.getByRole('heading',{name:'阅读增强检查',exact:true})).toBeVisible();
    await expect(page.locator('.code-block-copy')).toHaveCount(2);
    assert.deepEqual(scripts,[],'reading the introduction must not download the offscreen highlighter');
    const source=page.locator('.prose pre code').first();
    assert.equal(await source.textContent(),codeSource);
    await source.scrollIntoViewIfNeeded();
    await expect(source).toHaveClass(/hljs/);
    assert.equal(await source.textContent(),codeSource,'colouring preserves the copyable text');
    assert.equal(scripts.length,1);
    await page.locator('.code-block-copy').first().click();
    await expect(page.locator('.code-block-copy').first()).toHaveText('已复制');
    assert.equal(await page.locator('.prose pre code').nth(1).textContent(),'x = 1');
    for(let i=0;i<12;i++){
      const picture=page.locator(`.prose img[alt="正文配图 ${i}"]`);
      await picture.scrollIntoViewIfNeeded();
      await expect(picture).toHaveAttribute('role','button');
    }
    const tiny=page.locator('.prose img[alt="小图标"]');await tiny.scrollIntoViewIfNeeded();
    await expect(tiny).not.toHaveAttribute('role','button');
    await expect(page.locator('.prose a img')).not.toHaveAttribute('role','button');
    await page.getByRole('navigation',{name:'正文语言'}).getByRole('link',{name:'原文',exact:true}).click();
    await expect(page.getByText('Original reader text',{exact:true})).toBeVisible();
    assert.equal(await page.locator('.code-block-copy').count(),0);
  }finally{await context.close();}
});

test("changing an article's language preserves the reader's scroll position", async () => {
  const page = await safari.newPage({ viewport: { width: 390, height: 450 }, reducedMotion: "reduce" });
  try {
    await visit(page, `${origin}/items/scroll-fixture`);
    const tabs = page.getByRole("navigation", { name: "正文语言" });
    const original = tabs.getByRole("link", { name: "原文" });
    await original.scrollIntoViewIfNeeded();
    const top = await page.evaluate(() => scrollY);
    assert.ok(top > 0);
    await original.click();
    await expect(page.getByText("Original article", { exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(top);
    await tabs.getByRole("link", { name: "中文" }).click();
    await expect(page.getByText("中文正文", { exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(top);
  } finally {
    await page.close();
  }
});

test("a text-only first card still lets the browser preload just the first responsive cover", async () => {
  const $ = load(await (await fetch(origin + "/?tag=covers")).text());
  const hint = $('head link[rel="preload"][as="image"]');
  const source = $('article picture source[type="image/avif"]').first();
  assert.equal(hint.length, 1);
  assert.match(hint.attr("imagesrcset") ?? "", /report-1/);
  assert.equal(hint.attr("type"), source.attr("type"));
  assert.equal(hint.attr("imagesrcset"), source.attr("srcset"));
  assert.equal(hint.attr("imagesizes"), source.attr("sizes"));
  assert.equal($('article picture img[loading="lazy"]').length, 1);
});

test("two text-only cards leave the first picture eager, with later covers available without scripts", async () => {
  const html = await (await fetch(origin + "/?tag=later-cover")).text();
  const $ = load(html);
  const hint = $('head link[rel="preload"][as="image"]');
  assert.equal(hint.length, 1);
  assert.match(hint.attr("imagesrcset") ?? "", /report-2/);
  const eager = $('article picture img[fetchpriority="high"]');
  assert.equal(eager.length, 1);
  assert.match(eager.attr("src") ?? "", /report-2/);
  assert.equal($("article picture img").length, 1);
  const noScript = load(html, { scriptingEnabled: false });
  assert.match(noScript("article noscript picture img").attr("src") ?? "", /report-3/);
});

test("a social thumbnail ahead of a news cover gets the only preload and downloads the card on mobile", async () => {
  const url = "/api/img-proxy?u=post&mode=card&sig=test";
  const srcSet = `${url} 336w, ${url.replace("card", "thumb")} 720w`;
  const post = { ...item, channel: "weibo", weibo: { author: "实拍", media: [{ kind: "image", url, srcSet, alt: "车门", poster: null }] } };
  const report = { ...item, id: "later", cover: { url: "/later", srcSet: "/later 720w" } };
  const server = await startWebServer(fakeApi((u) => {
    if (u.pathname === "/api/site/timeline") return {
      filters: { channel: "all", category: null, tag: null }, hot: null, nextCursor: null, dayCounts: {},
      cards: [post, report].map((item) => ({ key: item.id, anchorAt: at, item, group: null })),
    };
  }));
  const page = await chrome.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 2 });
  const downloads: string[] = [];
  try {
    await page.route("**/api/img-proxy?*", (route) => {
      const query = new URL(route.request().url()).searchParams;
      if (query.get("u") === "post") downloads.push(query.get("mode")!);
      return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="84" height="112"/>' });
    });
    await page.route("**/later", (route) => route.fulfill({ status: 204 }));
    const response = await page.goto(server.origin);
    const $ = load(await response!.text());
    const hint = $('head link[as="image"]');
    assert.equal(hint.length, 1);
    assert.equal(hint.attr("imagesrcset"), $("article picture source").first().attr("srcset"));
    assert.equal(hint.attr("imagesizes"), $("article picture source").first().attr("sizes"));
    await expect(page.locator('article img[fetchpriority="high"]')).toHaveAttribute("alt", "车门");
    assert.deepEqual(downloads, ["card-avif"]);
  } finally {
    await page.close();
    await server.stop();
  }
});

test("a prepared cover travels once in the document and retains the larger and non-AVIF candidates", async () => {
  const inline = "data:image/avif;base64,QUJDRA==";
  const url = "/api/img-proxy?u=fixture&mode=thumb&sig=test";
  const cover = { url, srcSet: `${url} 720w, ${url.replace("thumb", "full")} 1600w` };
  let current: string | undefined = inline;
  const deadline = Math.floor(Date.now() / 1000) + 45;
  const server = await startWebServer(fakeApi((u, res) => {
    res.setHeader("X-Accel-Expires", "@" + deadline);
    if (u.pathname === "/api/site/timeline") return {
      filters: { channel: "all", category: null, tag: null }, hot: null, nextCursor: null, dayCounts: {},
      cards: [{ key: item.id, anchorAt: at, item: { ...item, cover }, group: null }],
      inline: u.searchParams.has("cover") ? current : undefined,
    };
  }));
  try {
    const html = await (await fetch(server.origin + "/", { headers: { accept: "text/html" } })).text();
    const $ = load(html);
    assert.equal(html.split(inline).length, 2);
    assert.ok($("article picture source").attr("srcset")?.startsWith(inline + " 720w, "));
    assert.match($("article picture source").attr("srcset") ?? "", /full-avif/);
    assert.equal($("article picture img").attr("srcset"), cover.srcSet);
    assert.equal($('head link[as="image"]').length, 0);
    const category = await (await fetch(server.origin + "/?category=new-car")).text();
    assert.equal(category.split(inline).length, 2);
    current = undefined;
    const fresh = await (await fetch(server.origin + "/")).text();
    assert.ok(!fresh.includes(inline), "the same cards can lose their embedded candidate");
    assert.equal(load(fresh)('head link[as="image"]').length, 1);
  } finally { await server.stop(); }
});

test("a feed gallery opens the chosen image, skips videos and returns focus to its thumbnail", async () => {
  const page = await chrome.newPage();
  const full: string[] = [];
  await page.route("**/reader-image/*.svg", (route) => {
    const url = route.request().url();
    if (url.includes("/full-")) full.push(url);
    return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>' });
  });
  try {
    await visit(page, origin + "/?tag=gallery");
    const thumbnail = page.getByRole("button", { name: "查看图片：车尾" });
    await expect(thumbnail).toBeVisible();
    assert.deepEqual(full, []);
    await thumbnail.click();
    const gallery = page.getByRole("dialog");
    await expect(gallery.getByRole("img", { name: "车尾" })).toHaveAttribute("src", "/reader-image/full-2.svg");
    // Capture the incoming picture at commit, before a fast animation could finish between assertions.
    const changes = await gallery.evaluateHandle(panel => {
      const durations: number[] = [];
      const observer = new MutationObserver(() => {
        const image = panel.querySelector("img");
        if (image) durations.push(Math.max(0, ...image.getAnimations().map(a => Number(a.effect?.getTiming().duration))));
      });
      observer.observe(panel, { childList: true });
      return durations;
    });
    await page.keyboard.press("ArrowLeft");
    await expect(gallery.getByRole("img", { name: "车头" })).toBeVisible();
    // A production time token expressed in seconds must still span more than one frame.
    assert.ok(await changes.evaluate(times => times[0]! > 1000 / 60));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.keyboard.press("ArrowLeft");
    await expect(gallery.getByRole("img", { name: "轮毂" })).toBeVisible();
    assert.equal(await changes.evaluate(times => times.at(-1)), 0);
    await page.keyboard.press("Escape");
    await expect(thumbnail).toBeFocused();
    await thumbnail.click();
    await expect(gallery.getByRole("img", { name: "车尾" })).toBeVisible();
  } finally {
    await page.close();
  }
});

test('deep reading returns to its anchor, including folded dates',async()=>{
  const context=await safari.newContext({viewport:{width:390,height:844}});
  const page=await context.newPage();
  try{
    await visit(page,origin+'/?tag=long-reading');
    await expect(page.locator('[data-card-key]')).toHaveCount(180);
    // The day bar's name is the text it shows, then what pressing it does (a voice-control user says the visible text).
    await page.getByRole('button',{name:/^(?:2026年)?10月4日.*收起$/}).click();
    await expect(page.locator('[data-card-key]')).toHaveCount(120);
    const firstArticle=page.getByRole('link',{name:'长列表文章 0',exact:true});
    await expect(firstArticle).toHaveCount(0);
    await page.getByRole('button',{name:/^(?:2026年)?10月4日.*展开$/}).click();
    await expect(firstArticle).toBeInViewport();
    await expect(page.locator('[data-card-key]')).toHaveCount(180);
    await page.getByRole('button',{name:/^(?:2026年)?10月4日.*收起$/}).click();
    await expect(firstArticle).toHaveCount(0);
    await page.getByRole('link',{name:'长列表文章 160',exact:true}).scrollIntoViewIfNeeded();
    const before=await page.evaluate(()=>{
      const first=[...document.querySelectorAll<HTMLElement>('[data-card-key]')].find(e=>e.getBoundingClientRect().bottom>72)!;
      return {key:first.dataset.cardKey!,top:first.getBoundingClientRect().top};
    });
    await page.getByRole('link',{name:'长列表文章 160',exact:true}).click();
    await expect(page.getByText('固定正文',{exact:true})).toBeVisible();
    await page.goBack();
    await expect(page.locator('[data-card-key]')).toHaveCount(120);
    await expect.poll(()=>page.locator(`[data-card-key="${before.key}"]`).evaluate((e,top)=>Math.abs(e.getBoundingClientRect().top-top),before.top)).toBeLessThan(2);
    await expect(page.getByRole('button',{name:/^(?:2026年)?10月4日.*展开$/})).toBeVisible();
  }finally{await context.close();}
});

// Fresh browser context and suite-local HTTP fixture. No session or application storage is shared.
test('public phone return, legacy filters and related search use public destinations', async () => {
  const context=await chrome.newContext({viewport:{width:375,height:812}});
  const page=await context.newPage();
  try{
    await visit(page,origin+'/about');
    await page.locator('header').getByRole('button',{name:'精选',exact:true}).click();
    await expect(page).toHaveURL(origin+'/');
    await visit(page,origin+'/all?channel=firstParty&category=new-car&page=2');
    await expect(page).toHaveURL(origin+'/all?category=new-car');
    await visit(page,origin+'/all?channel=news&category=new-car&page=2');
    await page.getByRole('button',{name:'搜索',exact:true}).click();
    const panel=page.getByRole('dialog',{name:'搜索'});
    await expect(panel.getByRole('link',{name:'关注',exact:true})).toHaveAttribute('href','/following');
    await panel.getByRole('searchbox').fill('小米');
    await panel.getByRole('searchbox').press('Enter');
    await expect(page.getByRole('navigation',{name:/相关主题/}).getByRole('link',{name:/日报/})).toHaveAttribute('href','/daily/2026-10-03');
    const search=new URL(page.url()).searchParams;
    assert.deepEqual([search.get('category'),search.get('channel'),search.get('q'),search.get('page')],['new-car','news','小米',null]);
  }finally{await context.close();}
});

test('returning to an admin-only guide after logout revalidates before displaying it',async()=>{
  const page=await chrome.newPage({viewport:{width:1280,height:900}});
  try{
    await visit(page,origin+'/agent?tab=rss');
    await page.locator('a[href="/"]:visible').first().click({timeout:3000});
    await expect(page).toHaveURL(origin+'/');
    failing='/api/admin/me';
    await page.goBack();
    await expect(page).toHaveURL(/\/api\/auth\/login\?return=%2Fagent%3Ftab%3Drss/);
    await expect(page.locator('#agent-panel')).toHaveCount(0);
  }finally{failing='';await page.close();}
});

for (const width of [390, 1366]) test(`pool directions survive sharing, history, search and paging at ${width}px`, async () => {
  const phone = width === 390;
  const page = await (phone ? safari : chrome).newPage({ viewport: {width, height: 844}, hasTouch: phone });
  const scope = page.getByRole("button", { name: /阅读范围/ });
  const selected = "smart-driving,chips";
  const params = () => Object.fromEntries(new URL(page.url()).searchParams);
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: (text: string) => { (window as { copied?: string }).copied = text; } } });
    });
    await visit(page, origin + "/all?category=tech&page=2");
    await scope.click();
    const picker = page.getByRole("dialog", { name: "阅读范围" });
    for (const name of ["汽车芯片", "智能驾驶"]) await picker.getByRole("button", { name }).click();
    await picker.getByRole("button", { name: "应用 2 个方向" }).click();
    await expect(scope).toContainText("智能驾驶、汽车芯片");
    assert.deepEqual(params(), { category: "tech", fields: selected });
    await page.getByRole("link", { name: "下一页" }).click();
    await expect(page.getByRole("link", { name: "全部第 2 页", exact: true })).toBeVisible();
    assert.deepEqual(params(), { category: "tech", fields: selected, page: "2" });
    await page.goBack();
    await expect(page.getByRole("link", { name: "全部第 1 页", exact: true })).toBeVisible();
    await expect(scope).toContainText("智能驾驶、汽车芯片");
    if (phone) {
      const tabs = page.getByRole("navigation", { name: "看精选或全部" });
      await expect(tabs.getByRole("link", { name: "精选" })).toHaveAttribute("href", "/?category=tech");
      await expect(tabs.getByRole("link", { name: "全部" })).toHaveAttribute("href", /fields=smart-driving%2Cchips/);
      await page.getByRole("button", { name: "搜索", exact: true }).click();
      await expect(page.getByRole("button", { name: "移除搜索条件：自选方向（2）" })).toBeVisible();
    }
    const input = page.getByRole("searchbox");
    await input.fill("小米");
    await input.press("Enter");
    await page.getByRole("link", { name: /按相关度/ }).click();
    await expect(page.getByRole("link", { name: /按相关度/ })).toHaveAttribute("aria-current", "page");
    assert.deepEqual(params(), { category: "tech", fields: selected, q: "小米", tab: "relevance" });
    await page.getByRole("button", { name: "复制链接", exact: true }).click();
    const copied = await page.evaluate(() => (window as { copied?: string }).copied);
    assert.equal(copied, page.url());
    await visit(page, origin + "/all?fields=battery");
    await expect(scope).toContainText("动力电池");
    await visit(page, origin + "/all?tag=EV");
    await expect(scope).toContainText("全部方向");
    await visit(page, origin + "/all");
    await expect(scope).toContainText("智能驾驶、汽车芯片");
    assert.deepEqual(params(), { fields: selected });
    await visit(page, copied!);
    await expect(scope).toContainText("智能驾驶、汽车芯片");
    await page.getByRole("button", { name: "清除范围" }).click();
    await expect(scope).toContainText("全部方向");
    assert.deepEqual(params(), { category: "tech", q: "小米", tab: "relevance" });
    await visit(page, origin + "/all");
    await expect(scope).toContainText("全部方向");
    await visit(page, origin + "/all?fields=chips&q=仅见正文");
    await page.getByRole("link", { name: "去掉筛选，搜索全部动态" }).click();
    await expect(scope).toContainText("全部方向");
    assert.deepEqual(params(), { q: "仅见正文" });
  } finally { await page.close(); }
});

for (const width of [390, 1366]) test(`search keeps the reader's own words, filters and full-text scope at ${width}px`, async () => {
  const query = width === 390 ? "SU7 a b c d e 甲" : "su7 a b c d e 乙";
  const page = await chrome.newPage({ viewport: { width, height: 844 }, hasTouch: width < 500 });
  try {
    await visit(page, origin + "/all?category=new-car&channel=news&tag=EV&tab=relevance&q=" + encodeURIComponent(query));
    await expect(page).toHaveTitle(new RegExp(query));
    await expect(page.getByText("本次只检索前 6 个词", { exact: false })).toBeVisible();
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("aihot-recent-searches") ?? "[]"))).toEqual([query]);
    const phone = width === 390;
    if (phone) await page.getByRole("button", { name: query, exact: true }).click();
    const input = page.getByRole("searchbox", { name: /正文/ });
    await expect(input).toHaveValue(query);
    await input.fill("仅见正文");
    if (phone) {
      const dialog = page.getByRole("dialog", { name: "搜索" });
      await expect(dialog.getByText("最近搜索")).not.toBeVisible();
      await expect(dialog.getByRole("button", { name: "移除搜索条件：#EV" })).toBeVisible();
      await dialog.getByRole("button", { name: "搜索“仅见正文”" }).click();
    } else await input.press("Enter");
    const clear = page.getByRole("link", { name: "去掉筛选，搜索全部动态" });
    await expect(clear).toBeVisible();
    assert.deepEqual(Object.fromEntries(new URL(page.url()).searchParams), { category: "new-car", channel: "news", tag: "EV", tab: "relevance", q: "仅见正文" });
    await clear.click();
    await expect(page.getByRole("link", { name: "全部第 1 页", exact: true })).toBeVisible();
    assert.deepEqual(Object.fromEntries(new URL(page.url()).searchParams), { q: "仅见正文", tab: "relevance" });
  } finally { await page.close(); }
});
