import fs from "node:fs";
import { wechatPostUrl } from "../../packages/backend/src/lib/url.ts";
import { accounts, channels, compare, filterState, latepost } from "./compare.mjs";

const day = 86400;
const money = n => Number(n.toFixed(4));
const stamp = n => new Date((n+28800)*1000).toISOString().slice(0,19).replace("T"," ");

export function audit(receipts,state,lines,start,now,complete) {
  const end=start+14*day;
  const free=filterState(state).free.filter(f=>f.seen>=start && f.seen<=end);
  free.push(...latepost(lines,start,end));
  return accounts.map(([id,name,biz],account)=>{
    const posts=new Map(), checks=[];
    let errors=0,cost=0,tail=false;
    for (const [source,seen,amount,currency,status,items] of receipts) {
      if (source!==id || seen<start || seen>Math.min(now,end+day)) continue;
      if (seen<=end && currency==="CNY" && amount>0) cost+=amount;
      if (!["received","completed"].includes(status) || !items?.length || currency!=="CNY" || !(amount>0)) {
        errors++;
        continue;
      }
      if (seen>end) tail=true;
      else checks.push(seen);
      for (const [time,title,url,app,pos] of items) {
        const published=Number(time);
        if (!published || published>seen || !title) {errors++; continue;}
        if (published<start || published>end) continue;
        const ref=wechatPostUrl(url);
        const valid=ref && new URL(ref).searchParams.get("__biz")===biz;
        const key=valid ? ref : JSON.stringify([app,pos,published,title]);
        if (!posts.has(key) || posts.get(key).seen>seen)
          posts.set(key,{account,published,title,seen,ref:valid?ref:null});
      }
    }
    const rows=compare([...posts.values()],free);
    const exact=rows.filter(r=>r.label.startsWith("原文"));
    const late=exact.filter(r=>r.best.seen>r.seen);
    const gaps=exact.map(r=>r.best.seen-r.seen).sort((a,b)=>a-b);
    const batches=new Set(rows.map(r=>r.published)).size;
    const issues=[];
    if (!complete) issues.push("试验未完成或最终快照缺失");
    if (!tail) issues.push("尚未取得截止后查新回执");
    if (errors) issues.push("回执异常 "+errors);
    const times=[start,...checks.sort((a,b)=>a-b),end];
    if (times.some((t,i)=>i && t-times[i-1]>day)) issues.push("查新基准有超过一天的空档");
    if (!rows.length || batches<2) issues.push("缺少多批推送样本");
    if (rows.length>exact.length) issues.push("未核实原文 "+(rows.length-exact.length)+" 篇");
    if (late.length) issues.push("晚到 "+late.length+" 篇");
    if (exact.some(r=>r.best.title.normalize("NFKC").replace(/\s/g,"")!==r.title.normalize("NFKC").replace(/\s/g,"") || r.best.seen<r.published))
      issues.push("原文标题或时间异常");
    const providers=channels.filter(c=>c[1]===account).map(([key,,label])=>{
      const p=state.pages[key];
      return {label,checks:p?.attempts??0,errors:p?.errors??0};
    });
    if (providers.some(p=>p.errors || !p.checks)) issues.push("免费列表存在失败或缺测");
    // The topic album is a subset. Editorial sites cannot establish an account's full send history.
    if (id==="mp-404551a1824a") issues.push("客车招标专题合集不能覆盖全号");
    else if (id!=="mp-c2214cb9a8f6") issues.push("官网稿件不能验证整批微信原文");
    else if (free.some(f=>f.channel==="ggfeed" && !f.ref)) issues.push("订阅含无法验证身份的短链接");
    return {id,name,checks:checks.length,errors,providers,batches,posts:rows.length,
      afterClose:rows.filter(r=>r.seen>end).length,exact:exact.length,onTime:exact.length-late.length,
      late:late.length,unverified:rows.length-exact.length,coverage:rows.length?Math.round(1000*exact.length/rows.length)/10:null,
      medianSeconds:gaps.length?gaps[Math.floor(gaps.length/2)]:null,worstSeconds:gaps.at(-1)??null,
      cost:money(cost),monthlyCeiling:complete?money(cost*30/14):null,
      decision:issues.length?"保留原查新":"通过对照，等待正式核验",issues};
  });
}

// Never activate on previews, incomplete trials, stale catch-up runs or a title-only match.
export function eligible(row, start, now, complete) {
  const final = 1798711200; // 2026-12-31 18:00 Asia/Shanghai
  return start===1797450306 && complete && now>=final && now<final+6*3600 &&
    row.id==="mp-c2214cb9a8f6" && row.issues.length===0 && row.errors===0 &&
    row.batches>=2 && row.posts>0 && row.posts===row.onTime && row.afterClose===0 &&
    row.checks>=27 && row.providers.some(p=>p.label==="高工智能汽车 RSS" && p.checks>=14*23 && !p.errors);
}

if (import.meta.main) {
  const now=Math.floor(Date.now()/1000);
  const start=Number(fs.readFileSync("/state/started","utf8"));
  const end=start+14*day;
  const preview=process.argv.includes("--preview");
  const complete=fs.existsSync("/state/complete") && Number(fs.readFileSync("/state/complete","utf8"))>=end &&
    fs.statSync("/reference/paid").mtimeMs>=end*1000 && now>=end;
  if (!preview && now<end) throw Error("试验尚未结束");
  let input="";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input+=chunk;
  const receipts=input.split("\n").filter(Boolean).map(s=>JSON.parse(s));
  const rows=audit(receipts,JSON.parse(fs.readFileSync("/state/observations.json","utf8")),
    fs.readFileSync("/reference/paid","utf8").split("\n"),start,now,complete);
  const arm=!preview && rows.some(r=>eligible(r,start,now,complete));
  for (const r of rows) if (!r.issues.length && now>=1798711200)
    r.decision=arm && eligible(r,start,now,complete) ? "通过复盘，下轮查新实测后择优使用" : "保留原查新，监测次数不足或不在切换时段";
  const report={time:stamp(now),complete,rows};
  if (!preview) {
    const path="/state/review.json";
    fs.writeFileSync(path+".tmp",JSON.stringify(report),{mode:0o600});
    fs.renameSync(path+".tmp",path);
  }
  if (preview) console.log(JSON.stringify(report));
  else {
    console.error(JSON.stringify(report));
    console.log(arm ? "arm-ggfeed" : "keep");
  }
  if (!preview && (!complete || !receipts.length)) process.exitCode=1;
}
