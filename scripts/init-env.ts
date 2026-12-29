// Creates .env from .env.example with fresh random secrets and an admin password, and prints the password
// once. Refuses to overwrite an existing .env.   node scripts/init-env.ts [--llm-key <key>]
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { firstImportPlan } from "../packages/backend/src/sources/initial.ts";

if (existsSync(".env")) {
  console.error(".env 已经存在，没有覆盖。要重新生成，先把它改名或删掉。");
  process.exit(1);
}
const password = randomBytes(12).toString("base64url");
const keyAt = process.argv.indexOf("--llm-key");
const llmKey = keyAt > 0 ? (process.argv[keyAt + 1] ?? "") : "";
const text = readFileSync(".env.example", "utf8")
  .replace(/^ADMIN_PASSWORD=$/m, `ADMIN_PASSWORD=${password}`)
  .replace(/^SESSION_SECRET=$/m, `SESSION_SECRET=${randomBytes(32).toString("hex")}`)
  .replace(/^IMG_PROXY_SIGN_SECRET=$/m, `IMG_PROXY_SIGN_SECRET=${randomBytes(32).toString("hex")}`)
  .replace(/^POSTGRES_PASSWORD=$/m, `POSTGRES_PASSWORD=${randomBytes(18).toString("hex")}`)
  .replace(/^LLM_API_KEY=$/m, `LLM_API_KEY=${llmKey}`);
type Source = { kind: string; enabled?: boolean; config: { _aihot?: { initialBackfillLimit?: number } } };
const { sources }: { sources: Source[] } = JSON.parse(readFileSync("industry/sources.json", "utf8"));
const enabled = sources.filter((s) => s.enabled !== false);
const plan = firstImportPlan(enabled.map((s) => ({ kind: s.kind, limit: s.config._aihot?.initialBackfillLimit })));
writeFileSync(".env", text, { mode: 0o600, flag: "wx" });
console.log("已生成 .env。");
console.log(`管理员密码：${password}（也写在 .env 的 ADMIN_PASSWORD 里）`);
console.log("本地预览已就绪。自动采集和模型调用均已关闭。");
console.log(`清单启用 ${enabled.length} 个信源，其中 ${plan.pending} 个首次最多回填 ${plan.articles} 条（不含公众号和外部上报）。新库未设月度费用上限。`);
console.log("启动后访问 /admin/sources 选择信源、核对回填与实际预算，按页内说明开启服务。");
