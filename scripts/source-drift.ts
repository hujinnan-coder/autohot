// 只读。与每日巡检共用比较逻辑，不写入 job_runs，也不运行 seed。
import { closeDb } from "@aihot/backend/db";
import { checkSourceDrift } from "@aihot/backend/operations/source-drift";

try {
  console.log(JSON.stringify(await checkSourceDrift(), null, 2));
} finally {
  await closeDb();
}
