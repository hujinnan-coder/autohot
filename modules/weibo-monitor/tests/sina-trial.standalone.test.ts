import assert from "node:assert/strict";
import { test } from "node:test";
import { accounts, nextDueAt } from "../backend/accounts.ts";
import { runSinaRound, type History } from "../scripts/sina-trial.ts";

function fixture() {
  const start = Date.parse("2026-12-19T10:47:00.123Z");
  const roster = Array.from(accounts.values()).filter(a => a.profile !== "sina").slice(0, 50).map(({ uid }) => ({ uid, name: "测试车联", group: "试验", h: 2 }));
  const config = { start, accounts: roster };
  const uid = roster[0].uid;
  const sources = roster.map(a => ({ uid: a.uid, enabled: a.uid === uid }));
  const rows = ["101", "102"].map(mid => ({
    uid, mid, published: start + 60000, seen: start + 200000, selected: true, length: 2, repost: false, images: ["https://example.invalid/car.jpg"],
  }));
  const history: Record<string, History> = {};
  const requests: string[] = [];
  const io: Parameters<typeof runSinaRound>[3] = {
    historyExists: false,
    persistIdentity: identity => { io.identity = identity; },
    collectEnabled: "true",
    now: () => start + 120000,
    request: async (id: string) => { requests.push(id); return page("101"); },
    pause: async () => {},
    blockedUntil: 0,
    persistBlock: (until: number) => { io.blockedUntil = until; },
  };
  return { config, history, requests, io, uid, ref: { start, sources, rows } };
}

function page(...mids: string[]) {
  return new Response(`<html><head><title>测试车联的微博_新浪新闻</title></head><body><div class="feed">
    ${mids.map(mid => `<a class="post-link" href="/news/detail/${mid}.html"><article>
      <div class="post-head"><div class="uname">测试车联</div><div class="time">2026-12-19 18:48</div></div>
      <div class="post-text">新车</div></article></a>`).join("")}
    </div></body></html>`);
}

test("Sina trial rejects an unset switch, different rosters and stray history before any request", async () => {
  const { config, history, requests, io, ref } = fixture();
  for (const collectEnabled of [undefined, "false", "1", "TRUE"]) {
    await assert.rejects(runSinaRound(config, ref, history, { ...io, collectEnabled }), /disabled/);
  }
  for (const invalid of [
    { ...ref, start: ref.start + 1 },
    { ...ref, sources: ref.sources.slice(1) },
    { ...ref, sources: [ref.sources[1], ...ref.sources.slice(1)] },
    { ...ref, sources: [{ uid: "99", enabled: true }, ...ref.sources.slice(1)] },
    { ...ref, rows: [{ ...ref.rows[0], uid: "99" }] },
  ]) await assert.rejects(runSinaRound(config, invalid, history, io), /reference/);
  await assert.rejects(runSinaRound(config, ref, { "99": {} as History }, io), /history/);
  await assert.rejects(runSinaRound(config, ref, history, { ...io, blockedUntil: NaN }), /cooldown/);
  assert.deepEqual(requests, []);
  assert.deepEqual(history, {});
});

test("Sina trial skips paused accounts and excludes first-page IDs in later observations and both coverage denominators", async () => {
  const { config, history, requests, io, uid, ref } = fixture();
  const first = await runSinaRound(config, ref, history, io);
  assert.deepEqual(requests, [uid]);
  assert.equal(first.result.rows[1].enabled, false);
  assert.equal(first.result.rows[1].baselineStatus, "pending");
  assert.equal(first.result.rows[0].baselineStatus, "known");
  assert.equal(first.result.totals.sina, 0);
  assert.equal(first.result.totals.comparable, 1);
  assert.equal(first.result.totals.matches, 0);
  assert.deepEqual(history[uid].baselineMids, ["101"]);
  const next = await runSinaRound(config, ref, history, { ...io, request: async () => page("101", "102") });
  assert.deepEqual(Object.keys(history[uid].posts), ["102"]);
  for (const metric of ["sina", "within10min", "comparable", "matches", "selected", "selectedMatches", "supplemented"]) {
    assert.equal(next.result.totals[metric], 1, metric);
  }
  assert.deepEqual(next.supplements, { [uid + "/102"]: ref.rows[1].images });
  assert.deepEqual(history[uid].posts["102"].images, []);
  ref.sources[0].enabled = false;
  const before = structuredClone(history);
  await runSinaRound(config, ref, history, io);
  assert.deepEqual(history, before);
  assert.deepEqual(requests, [uid]);
});

test("Sina trial preserves untraceable legacy observations and the original deadline without claiming verified coverage", async () => {
  const { config, history, requests, io, uid, ref } = fixture();
  await runSinaRound(config, ref, history, io);
  delete history[uid].baselineMids;
  history[uid].posts["101"] = { first: io.now(), published: ref.rows[0].published, length: 2, images: [], repost: false, original: false, byline: false };
  const before = structuredClone(history);
  const end = config.start + 7 * 86400_000;
  const { result } = await runSinaRound(config, ref, history, { ...io, now: () => end });
  assert.equal(result.complete, true);
  assert.equal(result.end.getTime(), end);
  assert.equal(result.baselinesVerified, false);
  assert.equal(result.rows[0].baselineStatus, "unknown");
  assert.equal(result.totals.comparable, 0);
  assert.equal(result.totals.sina, 0);
  assert.deepEqual(history, before);
  assert.deepEqual(requests, [uid]);
});

test("Sina trial holds a full hour from the blocking response, including after restart", async () => {
  for (const status of [403, 429]) {
    const { config, history, requests, io, uid, ref } = fixture();
    ref.sources[1].enabled = true;
    let now = io.now();
    io.now = () => now;
    const { blocked } = await runSinaRound(config, ref, history, {
      ...io, request: async id => { requests.push(id); now += 7000; return new Response(null, { status }); },
    });
    assert.equal(blocked, true);
    assert.equal(io.blockedUntil, now + 3600000);
    assert.deepEqual(requests, [uid]);
    now = io.blockedUntil - 1;
    const retry = await runSinaRound(config, ref, history, io);
    assert.equal(retry.blocked, true);
    assert.deepEqual(requests, [uid]);
    now++;
    const resumed = await runSinaRound(config, ref, history, io);
    assert.equal(resumed.blocked, false);
    assert.equal(requests.length, 3);
    assert.equal(history[uid].ok, 1);
    assert.deepEqual(history[uid].baselineMids, ["101"]);
  }
});

test("Sina trial binds start and UID set before reading and rejects coordinated changes on restart", async () => {
  const { config, history, requests, io, ref } = fixture();
  const read = io.request;
  io.request = async id => {
    assert.equal(io.identity?.start, config.start);
    assert.equal(io.identity?.uids.length, 50);
    return read(id);
  };
  await runSinaRound(config, ref, history, io);
  assert.equal(requests.length, 1);
  const restart = { ...io, historyExists: true, identity: structuredClone(io.identity) };
  const start = config.start + 1;
  await assert.rejects(runSinaRound({ ...config, start }, { ...ref, start }, history, restart), /identity/);
  const old = config.accounts.at(-1)!.uid;
  const uid = Array.from(accounts.values()).find(a => !history[a.uid])!.uid;
  config.accounts.at(-1)!.uid = uid;
  ref.sources.at(-1)!.uid = uid;
  history[uid] = history[old];
  delete history[old];
  await assert.rejects(runSinaRound(config, ref, history, restart), /identity/);
  assert.equal(requests.length, 1);
});

test("Sina trial migrates legacy state only when the report proves both dates and the complete UID set", async () => {
  const { config, history, requests, io, ref } = fixture();
  const { result } = await runSinaRound(config, ref, history, io);
  const report = { start: result.start.toISOString(), end: result.end.toISOString(), rows: result.rows.map(r => ({ uid: r.uid })) };
  delete io.identity;
  io.historyExists = true;
  const before = structuredClone(history);
  await assert.rejects(runSinaRound(config, ref, history, io), /original report/);
  for (const priorReport of [
    { ...report, end: new Date(result.end.getTime() + 1).toISOString() },
    { ...report, start: new Date(config.start + 1).toISOString() },
    { ...report, rows: [report.rows[1], ...report.rows.slice(1)] },
  ]) await assert.rejects(runSinaRound(config, ref, history, { ...io, priorReport }), /prior report/);
  assert.equal(io.identity, undefined);
  assert.deepEqual(history, before);
  assert.equal(requests.length, 1);
  io.priorReport = { ...report, rows: report.rows.toReversed() };
  await runSinaRound(config, ref, history, io);
  assert.deepEqual(io.identity, { start: config.start, uids: config.accounts.map(a => a.uid).sort() });
  assert.equal(requests.length, 2);
});

test("Sina trial skips a Sina primary and reports the image's own profile interval separately from historical hours", async () => {
  const { config, history, requests, io, ref } = fixture();
  const sameChannel = Array.from(accounts.values()).find(a => a.profile === "sina")!;
  config.accounts[0].uid = ref.sources[0].uid = sameChannel.uid;
  config.accounts[0].h = 24;
  ref.rows.forEach(r => { r.uid = sameChannel.uid; });
  const { result } = await runSinaRound(config, ref, history, io);
  assert.deepEqual(requests, []);
  assert.equal(result.independentChannels, false);
  assert.equal(result.rows[0].enabled, false);
  assert.equal(result.rows[0].independent, false);
  assert.equal(result.rows[0].h, 24);
  assert.equal(result.rows[0].primaryIntervalHours, nextDueAt(sameChannel.tier, new Date(0)).getTime() / 3600_000);
  assert.equal(result.totals.comparable, 0);
  // An image change may turn a previously independent primary into a Sina profile.
  Object.assign(history[sameChannel.uid], { ok: 1, baseline: 1, baselineMids: ["100"] });
  const before = structuredClone(history);
  const repeated = await runSinaRound(config, ref, history, io);
  assert.equal(repeated.result.rows[0].baselineStatus, "known");
  assert.equal(repeated.result.totals.comparable, 0);
  assert.deepEqual(history, before);
  assert.deepEqual(requests, []);
});
