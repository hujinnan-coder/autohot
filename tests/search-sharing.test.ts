// Failure modes: identical simultaneous searches exhaust capacity, a shared answer crosses filters
// or clocks, completed/failed work stays cached, or distinct searches evade the capacity limit.
import { tag, gate } from './setup.ts';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sql, closeDb } from '@aihot/backend/db';
import { loadPool } from '@aihot/backend/publication/pool';
import type { PoolResponse } from '@aihot/contracts/site';
import { sharedSearch } from '@aihot/backend/lib/cache';
import { buildApp } from '../apps/api/src/app.ts';

const app = await buildApp();
const id = `search-share-${tag()}`;
const query = { channel: 'all' as const, category: null, tag: id, q: id, tab: 'relevance' as const };

before(async () => {
  // Found and released a minute ago: a rolling window that ends at the reader's clock holds it.
  const minuteAgo = new Date(Date.now() - 60_000);
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode) VALUES(${id},'Shared search','rss','T1','editorial')`;
  await sql`INSERT INTO articles(id,source_id,identity_key,url,title,discovered_at,timeline_at)
    VALUES(${id},${id},${id},${`https://example.org/${id}`},${id},${minuteAgo},${minuteAgo})`;
  await sql`INSERT INTO publications(article_id,source_id,url,title,summary,search_text,tags,category,channel,
    discovered_at,timeline_at,sort_at,eligible,selected,visible_after)
    VALUES(${id},${id},${`https://example.org/${id}`},${id},'search example',${id},${[id]},'new-car','news',
      ${minuteAgo},${minuteAgo},${minuteAgo},true,false,${minuteAgo})`;
  await sql`INSERT INTO pool_search(article_id,direct,body) VALUES(${id},${id},'')`;
});
after(async () => { await app.close(); await closeDb(); });

async function blocked<T>(read: () => Promise<T>): Promise<T> {
  const ready = gate(); const release = gate();
  const lock = sql.begin(async tx => {
    await tx`LOCK TABLE pool_search IN ACCESS EXCLUSIVE MODE`;
    ready.open(); await release.promise;
  });
  await ready.promise;
  const pending = read();
  // Hold the first SQL while the concurrent requests reach the same unfinished read.
  await new Promise(resolve => setTimeout(resolve, 100));
  release.open(); await lock;
  return pending;
}

test('a burst of identical searches completes without consuming the distinct-search queue', async () => {
  for (const path of [`/api/site/pool?tag=${id}&q=${id}&tab=relevance`, `/api/v1/items?mode=all&window=7d&q=${id}`]) {
    const responses = await blocked(() => Promise.all(Array.from({ length: 20 }, () => app.inject(path))));
    assert.deepEqual(responses.map(r => r.statusCode), Array(20).fill(200), path);
    for (const response of responses) assert.deepEqual(response.json().items.map((i: { id: string }) => i.id), [id]);
  }
});

test('overlapping searches keep their category and explicit clock, and retain overload protection', async () => {
  const [models, other] = await blocked(() => Promise.all([
    loadPool({ ...query, category: 'new-car' }), loadPool({ ...query, category: 'tech' }),
  ]));
  assert.deepEqual(models.items.map(i => i.id), [id]);
  assert.deepEqual(other.items, []);
  await sql`UPDATE publications SET selected=true,visible_after=now()+interval '1 day' WHERE article_id=${id}`;
  const [beforeRelease, afterRelease] = await blocked(() => Promise.all([
    loadPool({ ...query, now: new Date() }), loadPool({ ...query, now: new Date(Date.now()+2*86400000) }),
  ]));
  assert.deepEqual(beforeRelease.items, []);
  assert.deepEqual(afterRelease.items.map(i => i.id), [id]);
  await sql`UPDATE publications SET selected=false WHERE article_id=${id}`;
  const responses = await blocked(() => Promise.all(Array.from({ length: 20 }, (_, i) =>
    app.inject(`/api/site/pool?q=distinct${i}${id}&tab=relevance`))));
  assert.ok(responses.some(r => r.statusCode === 503));
  assert.ok(responses.filter(r => r.statusCode === 503).every(r => r.headers['retry-after'] === '5'));
});

test('completed work never hides a withdrawal and rejected work can be retried', async () => {
  assert.deepEqual((await loadPool(query)).items.map(i => i.id), [id]);
  await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${id}`;
  assert.deepEqual((await loadPool(query)).items, []);
  await sql`ALTER TABLE pool_search RENAME TO unavailable_pool_search`;
  try { await assert.rejects(loadPool(query)); }
  finally { await sql`ALTER TABLE unavailable_pool_search RENAME TO pool_search`; }
  await sql`UPDATE publications SET visibility='public' WHERE article_id=${id}`;
  assert.deepEqual((await loadPool(query)).items.map(i => i.id), [id]);
});

test('unrelated completed or rejected searches cannot displace an unfinished shared read', async () => {
  for (const failing of [false, true]) {
    const release = gate();
    let reads = 0;
    const search = sharedSearch((key: string) => key, async (key) => {
      if (key === 'held') { reads++; await release.promise; return key; }
      if (failing) throw new Error('invalid unrelated search');
      return key;
    }, () => true);
    const first = search('held');
    await Promise.allSettled(Array.from({ length: 250 }, (_, i) => search(`unrelated-${i}`)));
    const next = search('held');
    release.open();
    assert.deepEqual(await Promise.all([first, next]), ['held', 'held']);
    assert.equal(reads, 1, 'settled searches must not force an identical unfinished query to run twice');
  }
});

test('reused search results skip pool_search and capacity but still obey immediate source isolation', async () => {
  const first = await loadPool(query);
  assert.deepEqual(first.items.map(i => i.id), [id]);
  // Equivalent query text (case and surrounding whitespace) hits the completed entry. Locking the
  // search table and its capacity proves the hit reads neither pool_search nor search slots.
  await sql.begin(async tx => {
    await tx`LOCK TABLE pool_search IN ACCESS EXCLUSIVE MODE`;
    const hit = await loadPool({ ...query, q: `  ${id.toUpperCase()}  ` });
    assert.deepEqual(hit.items.map(i => i.id), [id]);
    assert.equal(hit.filters.q, id.toUpperCase());
    assert.equal(first.filters.q, id);
  });
  // Source isolation is part of listedCondition and must take effect on the very next read.
  await sql`UPDATE sources SET participation_mode='isolated' WHERE id=${id}`;
  try {
    assert.deepEqual((await loadPool(query)).items, []);
  } finally {
    await sql`UPDATE sources SET participation_mode='editorial' WHERE id=${id}`;
  }
  assert.deepEqual((await loadPool(query)).items.map(i => i.id), [id]);
});

test('equivalent searches keep the current input even when only the first six terms are used', async () => {
  const first = await loadPool(query);
  const next = await loadPool({ ...query, q: id.toUpperCase() });
  assert.equal(first.filters.q, id);
  assert.equal(next.filters.q, id.toUpperCase());
  const terms = Array(6).fill(id);
  for (const ending of ['甲', '乙', '']) {
    const q = [...terms, ending].join(' ').trim();
    const response = await app.inject(`/api/site/pool?tag=${id}&q=${encodeURIComponent(q)}`);
    const { filters, items } = response.json();
    assert.equal(items[0].id, id);
    assert.equal(filters.q, q);
    assert.deepEqual(filters.searchedTerms, ending ? terms : undefined);
  }
});

test('pool directions match any of their tags without sharing counts or search hits across scopes', async () => {
  const marker = 'field' + tag();
  const samples = [
    ['drive', ['智能驾驶']], ['chip', ['汽车芯片']], ['both', ['智能驾驶', '汽车芯片']],
    ['cell', ['固态电池']], ['none', []], ['removed', ['智能驾驶']],
  ] as const;
  for (const [suffix, tags] of samples) {
    const key = marker + suffix;
    await sql`INSERT INTO articles(id,source_id,identity_key,url,title,discovered_at,timeline_at)
      VALUES(${key},${id},${key},${'https://example.org/' + key},${key},now(),now())`;
    await sql`INSERT INTO publications(article_id,source_id,url,title,search_text,tags,category,channel,
      discovered_at,timeline_at,sort_at,eligible,selected,visibility)
      VALUES(${key},${id},${'https://example.org/' + key},${suffix},${marker},${[marker, ...tags]},
        ${suffix === 'drive' ? 'new-car' : 'tech'},'news',now(),now(),now(),true,false,
        ${suffix === 'removed' ? 'withdrawn' : 'public'})`;
    await sql`INSERT INTO pool_search(article_id,direct,body) VALUES(${key},${marker},'')`;
  }
  const read = async (params: string) => {
    const result = await app.inject('/api/site/pool?tag=' + marker + params);
    assert.equal(result.statusCode, 200);
    return result.json<PoolResponse>();
  };
  const names = (page: PoolResponse) => page.items.map(i => i.title).sort();
  const legacy = await read('&category=tech');
  assert.deepEqual(names(legacy), ['both', 'cell', 'chip', 'none']);
  assert.equal(legacy.fieldOptions, undefined);
  assert.equal(legacy.filters.fields, undefined);
  const all = await read('&fields=all');
  assert.equal(all.total, 5);
  assert.ok(all.fieldOptions?.some(f => f.slug === 'chips' && f.name === '汽车芯片'));
  const together = await read('&fields=chips,smart-driving,chips');
  assert.deepEqual(together.filters.fields, ['smart-driving', 'chips']);
  assert.deepEqual(names(together), ['both', 'chip', 'drive']);
  assert.equal(together.total, 3);
  assert.equal(together.todayCount, 3);
  assert.equal((await read('&fields=battery')).total, 1);
  assert.deepEqual(names(await read('&fields=smart-driving&category=tech')), ['both']);
  assert.equal((await read('&fields=chips&channel=x')).total, 0);
  for (const tab of ['time', 'relevance']) {
    const scoped = (fields: string) => read('&q=' + marker + '&tab=' + tab + '&fields=' + fields);
    const [drive, chips] = await blocked(() => Promise.all([scoped('smart-driving'), scoped('chips')]));
    assert.deepEqual(names(drive), ['both', 'drive']);
    assert.deepEqual(names(chips), ['both', 'chip']);
    assert.deepEqual(names(await scoped('battery')), ['cell']);
    assert.deepEqual(names(await scoped('smart-driving,chips')), ['both', 'chip', 'drive']);
  }
  assert.equal((await app.inject('/api/site/pool?fields=chips,xiaomi')).statusCode, 400);
});
