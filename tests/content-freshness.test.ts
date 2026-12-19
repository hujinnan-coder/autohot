// Failure cases: a catalogue tail becomes today's news; no date is presented as a publication date;
// a high model score bypasses unknown freshness; an already queued card bypasses the new rule;
// later metadata either never releases real news or revives old material; a modified date or a
// model's release date in prose is mistaken for the page's publication; first-import tails go live.
import { randomUUID } from 'node:crypto';
import { tag } from './setup.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { config } from '@aihot/backend/config';
import { sql, closeDb } from '@aihot/backend/db';
import { upsertMaterial } from '@aihot/backend/content/materials';
import { extractArticleBody } from '@aihot/backend/content/extract';
import { buildScoreInput, loadAnalyzeInput } from '@aihot/backend/editorial/analyze';
import { collectSource } from '@aihot/backend/sources/collect';
import { groupArticle } from '@aihot/backend/events/group';
import { overrideFields, setVisibility } from '@aihot/backend/admin/content';
import { storyAnswer } from "@aihot/backend/publication/agent";
import { loadStoryDetail, v1Story } from "@aihot/backend/publication/stories";
import { publishArticle } from '@aihot/backend/publication/publish';
import { selectedContent } from '@aihot/backend/notify/selected-content';
import { dailyEdition } from '@aihot/backend/reports/edition';
import { stopBoss } from '@aihot/backend/jobs/queue';
import { buildApp } from '../apps/api/src/app.ts';

const T=tag(), SOURCE=`freshness-${T}`;
const body='This page describes an existing model released in 2025. Its benchmark scores and pricing are reference data, with no announcement of a new change. '.repeat(5);
let listing: Array<{title:string;url:string;date:string|null;summary:string}>=[];
let html='';
const server=http.createServer((req,res)=>{
  res.setHeader('content-type',req.url==='/list'?'application/json':'text/html');
  res.end(req.url==='/list'?JSON.stringify(listing):html);
});
await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
config.allowPrivateNetworkFetch=true;
const app=await buildApp();
before(async()=>{
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,config,cursor,next_fetch_at)
    VALUES(${SOURCE},'Research catalogue','json_list','T1','editorial',${sql.json({url:base+'/list',titlePaths:['title'],urlTemplate:'{raw:url}',publishedAtPath:'date',summaryPaths:['summary'],summaryIsBody:true})},${sql.json({initializedAt:new Date().toISOString()})},'2100-01-01')`;
});
after(async()=>{await app.close();await new Promise<void>(resolve=>server.close(()=>resolve()));await stopBoss();await closeDb();});
const row=async(id:string)=>(await sql`SELECT * FROM articles WHERE id=${id}`)[0]!;
async function highScore(id:string){
  const a=await row(id);
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,category,title_zh,summary_zh,score,selected,output)
    VALUES(${id},${a.revision},'rule','pass','new-car',${'模型资料 '+id},'这是一份模型资料，评分不能证明它刚发布。',99,true,${sql.json({scope:'single',fact:{title:'Model release',subject:'Maker',action:'release',object:'Model'}})})`;
  await sql`UPDATE articles SET grouping_status='complete',grouped_at=now(),selection_adds_value=true WHERE id=${id}`;
  await publishArticle(id);
}

test('a previously unseen, undated tail cannot become selected news, heat, a report or a queued push',async()=>{
  const now=new Date();
  listing=Array.from({length:60},(_,i)=>({url:`${base}/known-${i}`,title:`Known ${i}`,date:now.toISOString(),summary:body}));
  await collectSource(SOURCE);
  listing.push({url:base+'/old-model',title:'Old model data',date:null,summary:body});
  assert.equal((await collectSource(SOURCE)).created,1);
  const [a]=await sql`SELECT * FROM articles WHERE url=${base+'/old-model'}`;
  assert.equal(a!.published_at,null);
  assert.equal(a!.backfill,true,'unknown publication time does not establish recency');
  const input=await loadAnalyzeInput(a!.id);
  const score=buildScoreInput(input!);
  assert.ok(!score.includes(now.toISOString().slice(0,10)),'discovery must not be labelled publication');
  await highScore(a!.id);
  assert.equal((await groupArticle(a!.id)).verdict,'historical');
  assert.equal((await sql`SELECT selected FROM publications WHERE article_id=${a!.id}`)[0]!.selected,false);
  for(const url of ['/api/v1/items?mode=selected','/api/site/timeline','/feed.xml','/api/v1/agent/latest']){
    const res=await app.inject({method:'GET',url});assert.equal(res.statusCode,200,url);assert.ok(!res.body.includes(a!.id),url);
  }
  assert.equal((await app.inject({method:'GET',url:`/api/site/items/${a!.id}`})).statusCode,200,'the material remains readable');
  const edition=await dailyEdition('2026-10-04',new Date(Date.now()-86400000),new Date(Date.now()+1000));
  assert.ok(!edition.entries.some(e=>e.entry.itemId===a!.id));
  assert.equal((await selectedContent(a!.id)).status,'skipped');
  await sql`UPDATE publications SET selected=true,backfill=false WHERE article_id=${a!.id}`;
  assert.equal((await selectedContent(a!.id)).status,'skipped','a card queued under the old rules is rechecked');
});

test('an original source can supply a missing date without changing the text; discovery and explicit backfill are preserved',async()=>{
  const discoveredAt=new Date();
  for(const mode of ['old','fresh','first-import'] as const){
    const material={sourceId:SOURCE,url:`${base}/later-${mode}`,title:'Unchanged material',bodyText:body,via:'fetch' as const,discoveredAt,backfill:mode==='first-import'?'first-import':null};
    const created=await upsertMaterial(material);
    // A newly discovered report may already be more than 12 hours old and still qualify for a push.
    const publishedAt=new Date(discoveredAt.getTime()-(mode==='old'?180*86400000:13*3600000));
    const updated=await upsertMaterial({...material,publishedAt});
    assert.equal(updated.revised,true,'a newly verified time changes the analysis input');
    const a=await row(created.articleId);
    assert.equal(a.published_at.getTime(),publishedAt.getTime());
    assert.equal(a.discovered_at.getTime(),discoveredAt.getTime());
    assert.equal(a.backfill,mode!=='fresh');
    assert.equal(a.timeline_at.getTime(),publishedAt.getTime());
    assert.equal((await upsertMaterial({...material,publishedAt})).revised,false);
    await highScore(created.articleId);
    assert.equal((await selectedContent(created.articleId)).status,mode==='fresh'?'ready':'skipped');
  }
});

test('body extraction uses page publication metadata, never its updated time or a model release in the prose',async()=>{
  const publishedAt=new Date(Date.now()-200*86400000).toISOString();
  for(const mode of ['published','modified-only'] as const){
    html=`<html><head><title>Model reference</title>${mode==='published'?`<meta property="article:published_time" content="${publishedAt}">`:''}<meta property="article:modified_time" content="${new Date().toISOString()}"></head><body><article><h1>Model reference</h1><p>${body}</p></article></body></html>`;
    const {articleId}=await upsertMaterial({sourceId:SOURCE,url:`${base}/extract-${mode}`,title:'Model reference',via:'fetch'});
    assert.equal(await extractArticleBody(articleId),'ok');
    const a=await row(articleId);
    assert.equal(a.published_at?.toISOString()??null,mode==='published'?publishedAt:null);
    assert.equal(a.backfill,true);
  }
});

test('the second fetch of an initial catalogue still archives its undated remainder',async()=>{
  const id=`first-${T}`;
  await sql`INSERT INTO sources(id,name,kind,config,next_fetch_at) SELECT ${id},name,kind,config||'{"_aihot":{"initialBackfillLimit":1}}'::jsonb,'2100-01-01' FROM sources WHERE id=${SOURCE}`;
  listing=[0,1,2].map(i=>({url:`${base}/initial-${i}`,title:`Reference ${i}`,date:null,summary:body}));
  assert.equal((await collectSource(id)).created,1);
  assert.equal((await collectSource(id)).created,2);
  const rows=await sql`SELECT backfill FROM articles WHERE source_id=${id}`;
  assert.equal(rows.length,3);assert.ok(rows.every(a=>a.backfill));
});

test('a report arriving days after its story went quiet does not enter selection; a fresh story does',async()=>{
  const now=Date.now();
  // 事件首报：5 天前，正常进精选。
  const first=(await upsertMaterial({sourceId:SOURCE,url:`${base}/quiet-first`,title:'Quiet story first report',bodyText:body,via:'fetch' as const,publishedAt:new Date(now-5*86400000)})).articleId;
  await highScore(first);
  const [story]=await sql<{id:number}[]>`INSERT INTO stories (public_id,title,first_report_at) VALUES (${randomUUID()},'Quiet story',${new Date(now-5*86400000)}) RETURNING id`;
  const [fact]=await sql<{id:number}[]>`INSERT INTO facts (public_id,story_id,title) VALUES (${randomUUID()},${story!.id},'Quiet fact') RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id,article_id,role) VALUES (${fact!.id},${first},'primary')`;
  await publishArticle(first);
  assert.equal((await sql`SELECT selected FROM publications WHERE article_id=${first}`)[0]!.selected,true);
  // 迟到稿：事件断档 5 天后的复盘（哪怕评分与「最全」都过线）不进精选，报道仍公开可读。
  const late=(await upsertMaterial({sourceId:SOURCE,url:`${base}/quiet-late`,title:'Quiet story retrospective with interviews',bodyText:body,via:'fetch' as const,publishedAt:new Date(now)})).articleId;
  await highScore(late);
  await sql`INSERT INTO fact_articles (fact_id,article_id,role) VALUES (${fact!.id},${late},'report')`;
  await publishArticle(late);
  assert.equal((await sql`SELECT selected FROM publications WHERE article_id=${late}`)[0]!.selected,false,'a report after a 4+ day gap is not today\'s news');
  assert.equal((await sql`SELECT visibility FROM publications WHERE article_id=${late}`)[0]!.visibility,'public');
  // 对照：无事件上下文的新事件首报照常进精选。
  const fresh=(await upsertMaterial({sourceId:SOURCE,url:`${base}/fresh-first`,title:'Fresh story first report',bodyText:body,via:'fetch' as const,publishedAt:new Date(now)})).articleId;
  await highScore(fresh);
  await publishArticle(fresh);
  assert.equal((await sql`SELECT selected FROM publications WHERE article_id=${fresh}`)[0]!.selected,true);
});

test("story gap is inclusive at 96 hours and does not remove the evidence for its next development", async () => {
  const start = Date.now() - 100 * 3600_000;
  for (const delta of [-1, 0, 1]) {
    const [story] = await sql`INSERT INTO stories(public_id,title,first_report_at) VALUES (${randomUUID()},'Gap test',${new Date(start)}) RETURNING id`;
    const [fact] = await sql`INSERT INTO facts(public_id,story_id,title) VALUES (${randomUUID()},${story!.id},'Gap evidence') RETURNING id`;
    async function add(label: string, publishedAt: Date | null, releasedAt?: Date) {
      const id = (await upsertMaterial({ sourceId: SOURCE, url: `${base}/gap-${delta}-${label}`, title: label,
        bodyText: body, via: "fetch", publishedAt })).articleId;
      await highScore(id);
      await sql`INSERT INTO fact_articles(fact_id,article_id,role) VALUES (${fact!.id},${id},'report')`;
      await publishArticle(id, { releasedAt, historicalSelection: releasedAt ? true : undefined });
      const [published] = await sql`SELECT visibility, selected FROM publications WHERE article_id=${id}`;
      assert.equal(published!.visibility, "public");
      return { id, selected: published!.selected };
    }
    const boundary = new Date(start + 96 * 3600_000 + delta);
    const first = await add("first", new Date(start));
    assert.equal(first.selected, true);
    const late = await add("follow", boundary);
    assert.equal(late.selected, delta < 0);
    assert.ok((await loadStoryDetail(story!.id))?.timeline.some(r => r.id === late.id));
    if (delta === 0) {
      assert.equal((await publishArticle(late.id, { releasedAt: boundary }))?.selected, false);
      // An editor cannot override the 96-hour gap. Only a visible predecessor can establish it.
      await overrideFields(late.id, { fields: { selected: true }, version: 0, reason: "人工恢复精选" }, "tester");
      const [gap] = await sql`SELECT selected, visibility FROM publications WHERE article_id=${late.id}`;
      assert.deepEqual({ ...gap }, { selected: false, visibility: "public" });
      await setVisibility(first.id, { visibility: "withdrawn", version: 0, reason: "撤下早报" }, "tester");
      await publishArticle(late.id);
      assert.equal((await sql`SELECT selected FROM publications WHERE article_id=${late.id}`)[0]!.selected, true, "no earlier public evidence remains");
      await setVisibility(first.id, { visibility: "public", version: 1, reason: "早报恢复" }, "tester");
      assert.ok((await loadStoryDetail(story!.id))?.timeline.some(r => r.id === first.id));
      await publishArticle(late.id);
      assert.equal((await sql`SELECT selected FROM publications WHERE article_id=${late.id}`)[0]!.selected, false);
    }
    assert.equal((await add("active", new Date(+boundary + 60_000))).selected, true);
    const imported = await add("imported", boundary, boundary);
    assert.equal(imported.selected, true);
    assert.equal((await publishArticle(imported.id))?.selected, true, "rebuilding keeps an explicit import");
    await overrideFields(imported.id, { fields: { title: "导入后的标题修订" }, version: 0, reason: "校正" }, "fixture");
    assert.equal((await sql`SELECT selected FROM publications WHERE article_id=${imported.id}`)[0]!.selected, true);
    const missing = await add("undated", null);
    assert.ok((await loadStoryDetail(story!.id))?.timeline.find(r => r.id === missing.id)?.undated);
    await sql`UPDATE publications SET discovered_at=${new Date(start-1000)} WHERE article_id=${missing.id}`;
    const result = (await v1Story(story!.id))!.story;
    assert.ok(result.firstReportUndated);
    assert.ok(result.reports.find(r => r.id === missing.id)?.undated);
    for (const via of ['http', 'mcp'] as const) {
      const body = storyAnswer(result, 50, via);
      assert.match(body, /最早收录/);
      assert.match(body, /收录于 /);
      assert.doesNotMatch(body, /首次报道/);
    }
  }
});

// Separate story and source fixture in this file's database. A hidden midweek report cannot
// keep Friday's story active. Revisions apply to the candidate on publication, never retroactively.
test("the gap uses the last visible, released report, even when it was not selected", async () => {
  const start = Date.parse("2026-03-01T00:00:00Z");
  const [story] = await sql`INSERT INTO stories(public_id,title,first_report_at) VALUES (${randomUUID()},'Visible history',${new Date(start)}) RETURNING id`;
  const [fact] = await sql`INSERT INTO facts(public_id,story_id,title) VALUES (${randomUUID()},${story!.id},'Public evidence') RETURNING id`;
  async function report(day: number) {
    const id = (await upsertMaterial({ sourceId: SOURCE, url: `${base}/bridge-${day}`, title: `Bridge day ${day}`,
      bodyText: body, via: "fetch", publishedAt: new Date(start + day * 86400_000) })).articleId;
    await highScore(id);
    await sql`INSERT INTO fact_articles(fact_id,article_id,role) VALUES (${fact!.id},${id},'report')`;
    await publishArticle(id);
    return id;
  }
  await report(0);
  const middle = await report(3);
  const latest = await report(5);
  const selected = async () => (await sql`SELECT selected FROM publications WHERE article_id=${latest}`)[0]!.selected;
  assert.equal(await selected(), true);
  await setVisibility(middle, { visibility: "withdrawn", version: 0, reason: "撤下中间稿" }, "tester");
  assert.equal(await selected(), true, "no bulk historical reassessment");
  await publishArticle(latest);
  assert.equal(await selected(), false);
  await setVisibility(middle, { visibility: "public", version: 1, reason: "恢复中间稿" }, "tester");
  await sql`UPDATE publications SET selected = true, visible_after = now() + interval '1 hour' WHERE article_id=${middle}`;
  await publishArticle(latest);
  assert.equal(await selected(), false, "a scheduled report is not yet evidence");
  await sql`UPDATE publications SET selected = false, seat = false WHERE article_id=${middle}`;
  await publishArticle(latest);
  assert.equal(await selected(), true, "ordinary public reports count, including those outside selection");
});
