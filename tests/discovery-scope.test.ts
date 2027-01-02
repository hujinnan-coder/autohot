// A topic directory kept for the website must not become a second stale layer beneath discovery's
// own cache. Its last qualifying report can be withdrawn while the directory is still warm.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { sql, closeDb } from "@aihot/backend/db";
import { indexableTopicLinks, listTopicSummaries, topicPageCounts } from "@aihot/backend/publication/topics";
import { loadLlmsAvailability } from "@aihot/backend/publication/llms";
import { buildApp } from "../apps/api/src/app.ts";

const app = await buildApp();
after(async () => { await app.close(); await closeDb(); });

test("llms and sitemap build from current topic scope rather than a cached directory", async () => {
  const source = `discovery-topics-${tag()}`;
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode) VALUES (${source},'Discovery topics','rss','T1','editorial')`;
  for (let i = 0; i < 20; i++) {
    const id = `${source}-${i}`;
    await sql`INSERT INTO articles (id,source_id,identity_key,url,title,timeline_at,discovered_at)
      VALUES (${id},${source},${id},${`https://example.org/${id}`},'ZEEKR',now(),now())`;
    await sql`INSERT INTO publications (article_id,source_id,title,summary,url,timeline_at,discovered_at,sort_at,selected,eligible,visible_after,tags,channel,category)
      VALUES (${id},${source},'ZEEKR 发布模型','Summary',${`https://example.org/${id}`},now(),now(),now(),false,true,NULL,ARRAY['entity:zeekr'],'news','new-car')`;
  }
  const visible = await topicPageCounts();
  assert.equal(visible.find((topic) => topic.slug === "zeekr")!.indexable, true);
  assert.deepEqual(await topicPageCounts(new Date()), visible, "fresh counts must agree with the full topic directory");
  const directory = await listTopicSummaries();
  assert.deepEqual(await indexableTopicLinks(), directory.topics.filter(t => t.indexable).map(({ slug, name }) => ({ slug, name })));
  assert.deepEqual((await indexableTopicLinks()).map(t => t.slug), visible.filter(t => t.indexable).map(t => t.slug));
  const revision = async () => (await topicPageCounts(new Date(), true)).find((t) => t.slug === "zeekr")!.revision;
  const before = await revision();
  await sql`UPDATE publications SET revision = revision + 1, title = '更正' WHERE article_id = ${source + "-3"}`;
  assert.notEqual(await revision(), before, "a correction outside the selection changes discovery");
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE source_id = ${source}`;
  assert.ok(!(await indexableTopicLinks(new Date())).some(t => t.slug === "zeekr"));
  assert.ok(!(await loadLlmsAvailability()).topics.some((topic) => topic.slug === "zeekr"));
  const sitemap = await app.inject("/sitemaps/topics.xml");
  assert.equal(sitemap.statusCode, 200);
  assert.ok(!sitemap.body.includes("/topics/zeekr</loc>"));
});
