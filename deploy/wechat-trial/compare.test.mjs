import test from "node:test";
import assert from "node:assert/strict";
import { accounts, channels, extract, baseline, compare } from "./compare.mjs";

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
test("author pages never confirm original identity, even with identical titles",()=>{
  const c=channels.find(([k])=>k==="wan");
  const [row]=extract(c,'<title>晚点Auto的主页</title><a href="/info/1"><div class="title">一条新的汽车产业消息</div></a>');
  const paid={account:4,published:100,seen:120,title:row.title};
  assert.equal(compare([paid],[{...row,seen:100}])[0].label,"同标题");
  assert.equal(compare([paid],[{...row,account:1,seen:100}])[0].label,"未见");
  assert.equal(compare([paid],[{...row,seen:400000}])[0].label,"未见");
  assert.deepEqual(extract(c,"<html>请先登录</html>"),[]);
});
test("short links are review leads and foreign RSS links are discarded",()=>{
  const c=channels.find(([k])=>k==="ggfeed");
  const rows=extract(c,'<rss><channel><title>高工智能汽车</title><item><title>年度智能驾驶报告</title><link>https://mp.weixin.qq.com/s/abc</link></item><item><title>其他来源文章</title><link>https://example.org/s/abc</link></item></channel></rss>');
  assert.equal(rows.length,1);
  assert.equal(rows[0].ref,null);
});
