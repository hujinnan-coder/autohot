// Run the candidate HTTP stack with the production checks but no process heartbeat or watchdog.
// Executed via node --input-type=module -e from the API image's /app.
import { assertProductionSecrets, config } from "@aihot/backend/config";
import { closeDb } from "@aihot/backend/db";
import { installModules } from "@aihot/backend/modules";
import { SELECTION_POLICY_MODULE, SERVER_MODULES } from "@aihot/site/modules/server";
import { ADMIN, DEPLOYMENT } from "@aihot/site";
import { buildApp } from "./apps/api/src/app.ts";

installModules([...SERVER_MODULES, ...SELECTION_POLICY_MODULE]);
assertProductionSecrets([["auth", "SESSION_SECRET"], ["auth", "IMG_PROXY_SIGN_SECRET"], ...DEPLOYMENT.requiredSecrets]);
if (config.environmentName === "production" && ADMIN && !(config.adminPassword?.length >= 12)) {
  throw new Error("Invalid administrator configuration");
}
const app = await buildApp({ warmHome: true });
await app.listen({ port: config.apiPort, host: process.env.API_HOST || "127.0.0.1" });
process.once("SIGTERM", async () => {
  await app.close();
  await closeDb();
  process.exit(0);
});
