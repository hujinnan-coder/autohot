// Runs against the final image, including assets carried forward from older builds.
// Compose mounts this file from the host so even a rollback uses today's policy.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

const retired = /purchase[-_]tax|购车计算器|购置税与补贴计算器/i;
const hits = [];

function scan(path) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".react-router") continue;
    const file = path + "/" + entry.name;
    if (retired.test(entry.name)) hits.push(file);
    else if (entry.isDirectory()) scan(file);
    else if (/\.(?:[cm]?[jt]sx?|css|html?|json|xml|txt|md|webmanifest)(?:\.(?:br|gzip|gz))?$/i.test(file)) {
      let content = readFileSync(file);
      if (file.endsWith(".br")) content = brotliDecompressSync(content);
      if (/\.(?:gz|gzip)$/.test(file)) content = gunzipSync(content);
      if (retired.test(content.toString("utf8"))) hits.push(file);
    }
  }
}

if (!["apps/web/build/server/index.js", "apps/api/src/main.ts", "apps/worker/src/main.ts"].some(existsSync)) {
  throw new Error("没有可检查的站点运行文件，请在应用根目录检查最终镜像");
}
if (existsSync("apps/web/server.ts") && !existsSync("apps/web/build/server/index.js")) {
  throw new Error("缺少 Web 构建产物");
}
for (const path of ["apps", "packages", "modules", "site"]) {
  if (existsSync(path)) scan(path);
}
if (hits.length) {
  console.error("拒绝发布，发现已下线的购车计算器：\n" + hits.join("\n"));
  process.exit(1);
}
console.log("已通过购车计算器下线检查");
