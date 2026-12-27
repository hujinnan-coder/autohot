// Modules keep their own access check while sharing the back office's navigation.
import { SITE } from "@aihot/site";
import { data, Outlet, type ShouldRevalidateFunction } from "react-router";
import { AdminShell } from "../../features/admin/AdminShell";
import { loadAdminBadges } from "../../features/admin/badges.server";
import { adminPageAccess, GRAY_HEADERS } from "../../lib/admin.server";

// Plain types: a site without module admin pages has no such route.
export async function loader({ request }: { request: Request }) {
  const badges = loadAdminBadges(request);
  return data({ me: await adminPageAccess(request), ...badges }, { headers: GRAY_HEADERS });
}

export const shouldRevalidate: ShouldRevalidateFunction = () => true;
export const headers = () => ({ ...GRAY_HEADERS, "X-Robots-Tag": "noindex, nofollow", "X-Accel-Buffering": "no" });
export const meta = () => [{ title: `${SITE.name} 后台` }, { name: "robots", content: "noindex, nofollow" }];

export default function ModuleAdminLayout({ loaderData }: {
  loaderData: { me: { name: string } } & ReturnType<typeof loadAdminBadges>;
}) {
  return (
    <AdminShell {...loaderData}>
      <div className="px-4 pb-10 pt-4 lg:px-8 lg:pt-6">
        <div className="mx-auto max-w-[1180px]">
          <Outlet />
        </div>
      </div>
    </AdminShell>
  );
}
