import { ADMIN, SITE } from "@aihot/site";
import { data, Outlet, type ShouldRevalidateFunction } from "react-router";
import type { Route } from "./+types/layout";
import type { AdminMe } from "@aihot/contracts/admin";
import { AdminShell } from "../../features/admin/AdminShell";
import { loadAdminBadges } from "../../features/admin/badges.server";
import { adminGet } from "../../lib/admin.server";

export async function loader({ request }: Route.LoaderArgs) {
  // A site without admin pages (null ADMIN settings) has no admin API behind them either.
  if (!ADMIN) throw data({ message: "not_found" }, { status: 404 });
  const badges = loadAdminBadges(request);
  const me = await adminGet<AdminMe>(request, "/api/admin/me");
  // Reset the badge boundaries so a navigation transition never keeps the old page waiting on them.
  return { me, ...badges };
}

// Verify identity and update badges on every navigation/command; badges do not hold up the page.
export const shouldRevalidate: ShouldRevalidateFunction = () => true;

export const meta: Route.MetaFunction = () => [{ title: `${SITE.name} 后台` }, { name: "robots", content: "noindex, nofollow" }];

export const headers: Route.HeadersFunction = () => ({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "X-Accel-Buffering": "no" });

export default function AdminLayout({ loaderData }: Route.ComponentProps) {
  return <AdminShell {...loaderData}><Outlet /></AdminShell>;
}
