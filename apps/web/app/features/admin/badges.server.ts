import type { AdminNavCounts } from "@aihot/contracts/admin";
import { adminGet } from "../../lib/admin.server";

export function loadAdminBadges(request: Request) {
  const counts = adminGet<AdminNavCounts>(request, "/api/admin/nav-counts").catch((): AdminNavCounts => ({}));
  return { counts, countsKey: crypto.randomUUID() };
}
