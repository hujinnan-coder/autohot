import fs from "node:fs";
import http from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { load } from "cheerio";
import { guardedFetch } from "../../packages/backend/src/lib/http-fetch.ts";
import { wechatPostUrl } from "../../packages/backend/src/lib/url.ts";
import { channels, accounts, extract, baseline, compare, filterState, latepost } from "./compare.mjs";

const clock = () => Math.floor(Date.now()/1000);
function save(file,content) {
  fs.writeFileSync('/state/'+file+'.tmp',content);
  fs.renameSync('/state/'+file+'.tmp','/state/'+file);
}
const read = (file,alt) => fs.existsSync(file) ? fs.readFileSync(file,"utf8") : alt;
const start = Number(read('/state/started',clock()));
const end = start + 14*86400;
if (!fs.existsSync('/state/started')) save('started',String(start));
const state = filterState(JSON.parse(read('/state/observations.json','{"pages":{},"free":[]}')));
save('observations.json',JSON.stringify(state));
const labels = ["原文按时","原文晚到","同标题","疑似相关","未见"];
const stamp = t => t ? new Date((t+8*3600)*1000).toISOString().slice(0,19).replace('T',' ') : '—';
const get = url => guardedFetch(url,{route:'direct',timeoutMs:15000,maxBytes:4000000,maxRedirects:0});
const channelName = k => k==='latepost' ? '晚点官网（主站已采）' : channels.find(x=>x[0]===k)[2];

// Only follow the publisher's public WeChat article links. Never collect the body.
async function resolveShort(item) {
  const u = URL.parse(item.url);
  if (u?.origin !== 'https://mp.weixin.qq.com' || !/^\/s\/[\w-]+$/.test(u.pathname)) return;
  await wait(1600);
  const r = await get(item.url);
  if (r.status!==200 || r.truncated) return;
  const $=load(r.text());
  const ref=wechatPostUrl($('meta[property="og:url"]').attr('content') || '');
  const tidy=s=>s.normalize('NFKC').replace(/\s+/g,'');
  if (ref && new URL(ref).searchParams.get('__biz')===accounts[item.account][2]
      && tidy($('#activity-name').text())===tidy(item.title)) item.ref=ref;
}

async function poll(channel) {
  const [id,,,url]=channel;
  const p=state.pages[id] ??= {attempts:0,errors:0};
  if (clock() >= end || clock() < p.next) return;
  p.attempts++;
  p.next=clock()+3600;
  try {
    const r=await get(url);
    if (r.status===429 || r.status===403) {
      const delay=r.headers.get('retry-after');
      p.next=Math.max(clock()+86400, Number(delay)>0 ? clock()+Number(delay) : Date.parse(delay)/1000 || 0);
    }
    if (r.status!==200 || r.truncated) throw Error('HTTP '+r.status);
    const items=extract(channel,r.text());
    if (!items.length) throw Error('empty');
    const seen=clock();
    let checked=0;
    for (const item of items) {
      if (seen>end || state.free.some(x=>x.url===item.url && x.channel===id && x.title===item.title)) continue;
      if (id==='ggfeed' && !item.ref && checked++<10 && clock()<end) {
        try { await resolveShort(item); } catch { /* Keep unverifiable short links as title candidates. */ }
      }
      state.free.push({...item,seen});
    }
    Object.assign(p,{last:seen,size:items.length,ok:true});
  } catch {
    p.errors++;
    p.ok=false;
  }
  save('observations.json',JSON.stringify(state));
}

function csvCell(value) {
  let s=String(value);
  if (/^\s*[=+\-@]/.test(s)) s="'"+s;
  return '"'+s.replaceAll('"','""')+'"';
}
let view;
function render() {
  const source='/reference/paid';
  const snapshot=fs.existsSync(source) ? Math.floor(fs.statSync(source).mtimeMs/1000) : 0;
  const lines=read(source,'').split('\n');
  const posts=baseline(lines,start,end);
  const official=latepost(lines,start,end);
  const free=state.free.concat(official);
  const rows=compare(posts,free);
  const summary=accounts.map(([,name],i)=>{
    const group=rows.filter(r=>r.account===i);
    const found=free.filter(f=>f.account===i);
    return [name,new Set(found.map(f=>f.title)).size,group.length,...labels.map(l=>group.filter(r=>r.label===l).length)];
  });
  const sources=channels.map(([id])=>{
    const p=state.pages[id];
    return [channelName(id),stamp(p?.last),p?.size ?? '—',p?.attempts ?? 0,p?.errors ?? 0];
  });
  sources.push([channelName('latepost'),stamp(Math.max(0,...official.map(f=>f.seen))),official.length,'—','—']);
  const done=clock()>=end && snapshot>=end;
  const phase=done?'已结束':clock()>=end?'等待最终对照':'免登录对照中';
  view={phase,begin:stamp(start),end:stamp(end),snapshot:stamp(snapshot),summary,sources};
  const data=[['公众号','推送标题','发文时间','原查新首次发现','对照','候选来源','公开标题','免费首次发现','相差秒数','公开链接']];
  for (const p of rows) {
    const b=p.best;
    data.push([accounts[p.account][1],p.title,stamp(p.published),stamp(p.seen),p.label,
      b?channelName(b.channel):'',b?.title ?? '',stamp(b?.seen),b?b.seen-p.seen:'',b?.url ?? '']);
  }
  save('result.csv','\uFEFF'+data.map(row=>row.map(csvCell).join(',')).join('\r\n')+'\r\n');
  save('summary.json',JSON.stringify(view));
  if(done)save('complete',String(clock()));
}

async function run(){
  while(!fs.existsSync('/state/complete')) {
    for (const c of channels) {
      const attempts=state.pages[c[0]]?.attempts;
      await poll(c);
      if (state.pages[c[0]]?.attempts!==attempts) { render(); await wait(1800); }
    }
    render();
    await wait(60000);
  }
}
render();
const page=fs.readFileSync(new URL('index.html',import.meta.url));
http.createServer((req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  res.setHeader('Cross-Origin-Resource-Policy','same-origin');
  if (req.headers.host!=='127.0.0.1:18948' || req.method!=='GET') return res.writeHead(403).end();
  if (req.url==='/status') return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({...view,review:JSON.parse(read('/state/review.json','null'))}));
  if (req.url==='/report.csv') return res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8'}).end(fs.readFileSync('/state/result.csv'));
  if (req.url==='/' || req.url==='/report') return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(page);
  res.writeHead(404).end();
}).listen(18948,'0.0.0.0');
await run();
