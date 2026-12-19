import "../../../tests/setup.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { closeDb, sql } from "@aihot/backend/db";
import { accounts } from "../backend/accounts.ts";
import { scanDueAccounts } from "../backend/scan.ts";
import { parseTimeline } from "../backend/timeline.ts";

after(closeDb);

test("a blocked paid fallback defers just that account and the next free scan still runs", async () => {
  process.env.JINA_API_KEY = "fixture";
  await sql`INSERT INTO settings(key,value) VALUES ('cost.hardCap','{"monthlyCNY":80}'),
    ('cost.hardCap.opening',jsonb_build_object('month',to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM'),'cny',78))`;
  const ids = [...accounts.keys()].sort().slice(0, 2);
  for (const id of ids) {
    await sql`INSERT INTO sources(id,name,kind,config) VALUES (${id},${id},'external','{}')`;
    await sql`INSERT INTO weibo_monitor_due VALUES (${id},'2000-01-01')`;
  }
  const calls: string[] = [];
  const scan = () => scanDueAccounts(async uid => {
    calls.push(uid);
    return calls.length === 1 ? null : parseTimeline("<div class=mod-fil-n>测试用户</div>", { uid });
  });
  assert.deepEqual(await scan(), { checked: 1, failed: 0, budgetStopped: true });
  assert.deepEqual(await scan(), { checked: 0, failed: 0, budgetStopped: false });
  assert.deepEqual(calls, ids.map(id => accounts.get(id)!.uid));
  assert.deepEqual((await sql`SELECT status FROM fetch_runs ORDER BY id`).map(r => r.status), ["skipped", "ok"]);
  assert.equal((await sql`SELECT id FROM receipts WHERE service='jina'`).length, 0);
});
