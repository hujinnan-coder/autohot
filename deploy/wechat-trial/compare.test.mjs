import test from "node:test";
import assert from "node:assert/strict";
import { accounts, channels, extract, baseline, compare, filterState, latepost } from "./compare.mjs";

test("a repeated receipt uses the first time and separate article positions stay separate",()=>{
  const [id,,biz]=accounts[2];
  const rows=[[300,1],[200,1],[200,2],[200,3]].map(([t,i])=>JSON.stringify([id,t,i===3?80:150,"卡车市场最新消息",biz,"123",String(i)]));
  const paid=baseline(rows,100,400);
  assert.equal(paid.length,2);
  const items=extract(channels.find(([k])=>k==="album0"),
    '<li data-link="http://mp.weixin.qq.com/s?__biz='+biz+'&amp;mid=123&amp;idx=1&amp;sn=abc" data-title="卡车市场最新消息"></li>');
  assert.equal(items.length,1);
  const found=compare(paid,[{...items[0],seen:230}]);
  assert.deepEqual(found.map(x=>x.label),["原文晚到","未见"]);
  assert.equal(compare(paid,[{...items[0],seen:150}])[0].label,"原文按时");
});
test("editorial links only, including when resuming a previous trial",()=>{
  const c=channels.find(([k])=>k==="yhome");
  const links=["news.yiche.com/xinchexiaoxi/20261216/20115500276.html",
    "news.yiche.com/hao/wenzhang/1/","news.yiche.com/hao/12.html","news.yiche.com/info/12.html",
    "chejiahao.autohome.com.cn/info/1","hao.yiche.com/xinchexiaoxi/20261216/123.html"];
  const rows=extract(c,links.map(u=>'<a href="https://'+u+'">一条新的汽车产业消息</a>').join(""));
  assert.deepEqual(rows.map(r=>r.url),["https://"+links[0]]);
  const state=filterState({pages:{wan:{},eq:{},yhome:{}},free:[
    ...rows,{...rows[0],url:"https://"+links[1]},{...rows[0],channel:"eq"},
    {account:4,channel:"wan",url:"https://"+links[4]}]});
  assert.deepEqual(state,{pages:{yhome:{}},free:rows});
});
test("only official LatePost articles during the trial are title candidates",()=>{
  const item=["web-latepost",100,"一条新的汽车产业消息","https://www.latepost.com/news/dj_detail?id=3847"];
  const lines=[item,[item[0],110,...item.slice(2)],[...item.slice(0,3),"https://example.org/"],
    [item[0],99,item[2],item[3]+"3"],[item[0],401,item[2],item[3]+"4"]].map(x=>JSON.stringify(x));
  const rows=latepost(lines,100,400);
  assert.deepEqual(baseline(lines,100,400),[]);
  assert.equal(rows.length,1);
  const [row]=rows;
  assert.equal(row.seen,100);
  const paid={account:4,published:100,seen:120,title:row.title};
  assert.equal(compare([paid],[{...row,seen:100}])[0].label,"同标题");
  assert.equal(compare([paid],[{...row,account:1,seen:100}])[0].label,"未见");
  assert.equal(compare([paid],[{...row,seen:400000}])[0].label,"未见");
});
test("short links are review leads and foreign RSS links are discarded",()=>{
  const c=channels.find(([k])=>k==="ggfeed");
  const rows=extract(c,'<rss><channel><title>高工智能汽车</title><item><title>年度智能驾驶报告</title><link>https://mp.weixin.qq.com/s/abc</link></item><item><title>其他来源文章</title><link>https://example.org/s/abc</link></item></channel></rss>');
  assert.equal(rows.length,1);
  assert.equal(rows[0].ref,null);
});

import { audit, eligible } from "./review.mjs";

test("review counts list costs once and checks the closing batch without charging it to the trial",()=>{
  const [id,,biz]=accounts[2];
  const start=1_800_000_000,end=start+14*86400;
  const url="https://mp.weixin.qq.com/s?__biz="+encodeURIComponent(biz)+"&mid=123&idx=";
  const one=[start+10,"卡车市场最新消息",url+"1","123",1];
  const two=[end-1,"新能源最新市场报告",url+"2","123",2];
  const receipt=(seen,items)=>[id,seen,0.14,"CNY","received",items];
  const state={pages:{album0:{attempts:335,errors:0},finder:{attempts:335,errors:0}},
    free:[{account:2,channel:"album0",url:one[2],ref:one[2],title:one[1],seen:start+200}]};
  const rows=audit([receipt(start+100,[one]),receipt(start+300,[one]),receipt(end+1,[one,two])],state,[],start,end+20,true);
  assert.equal(rows.length,5);
  const r=rows[2];
  assert.deepEqual([r.posts,r.late,r.unverified,r.afterClose,r.coverage,r.cost],[2,1,1,1,50,0.28]);
  assert.equal(r.worstSeconds,100);
  assert.ok(rows.every(x=>x.decision==="保留原查新"));
  assert.equal(rows[0].coverage,null);
});

test("only the final complete review may arm the verified account",()=>{
  const start=1797450306,final=1798711200;
  const row={id:accounts[0][0],issues:[],errors:0,batches:7,posts:14,onTime:14,afterClose:0,
    checks:28,providers:[{label:"高工智能汽车 RSS",checks:335,errors:0}]};
  assert.ok(eligible(row,start,final,true));
  for(const patch of [{issues:["漏稿"]},{afterClose:1},{onTime:13},{id:accounts[2][0]},{checks:10},{providers:[]}]){
    assert.equal(eligible({...row,...patch},start,final,true),false);
  }
  assert.equal(eligible(row,start,final-1,true),false);
  assert.equal(eligible(row,start,final,false),false);
  assert.equal(eligible(row,start,final+86400,true),false);
});

import { stamp } from "./compare.mjs";
test("reports use Beijing day, month and year at midnight", () => {
  assert.equal(stamp(0), "—");
  for (const day of ["2026-12-31", "2027-02-28", "2027-03-02"]) {
    const t = Date.parse(day + "T16:00:00Z") / 1000;
    assert.equal(stamp(t-1),day+" 23:59:59");
    assert.equal(stamp(t),new Date((t+86400)*1000).toISOString().slice(0,10)+" 00:00:00");
  }
});
