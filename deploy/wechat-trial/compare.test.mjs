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
