// A one-shot XML rebuild. Use the same modules and clock as the API that requested it.
import { parentPort, workerData } from "node:worker_threads";
import { closeDb } from "@aihot/backend/db";
import { logError } from "@aihot/backend/lib/log-error";
import { installModules } from "@aihot/backend/modules";
import { buildSitemap } from "@aihot/backend/publication/sitemap";
import { SERVER_MODULES, SELECTION_POLICY_MODULE } from "@aihot/site/modules/server";

installModules([...SERVER_MODULES, ...SELECTION_POLICY_MODULE]);
try {
  const files = await buildSitemap(workerData).finally(closeDb);
  parentPort!.postMessage(files);
} catch (error) {
  // A cloned database error loses its type, so redact it before crossing the thread boundary.
  const { message, code } = logError(error);
  throw new Error(code ? `${message} (${code})` : message);
}
