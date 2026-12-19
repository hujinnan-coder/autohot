import { redirectDocument } from "react-router";
import type { Route } from "./+types/more";
import type { Screen } from "../components/shell/screens";
import { ToolsPage } from "../components/shell/ToolsPage";
import { pageMeta } from "../lib/seo";
import { adminSignedIn } from "../lib/admin.server";
import { readerPageTarget } from "../lib/reader-wall";
import { checkedReaderPage } from "../lib/reader-wall.server";

export const handle: Screen = { tab: "me", name: "我的" };

// The page answers its signed-in owner only: like the admin pages, no shared cache holds it for anyone else.
export const headers: Route.HeadersFunction = () => ({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" });

export function meta() {
  return pageMeta({ title: "我的", path: "/more", noindex: true });
}

export async function loader({ request, context }: Route.LoaderArgs) {
  // "我的" is kept for its signed-in owner (站长 2026-12-13): an admin, or, where reader accounts are on, the
  // signed-in reader it is the page of. A visitor is sent to the admin sign-in and comes back here, as from the
  // engine's own admin pages. The sign-in page is not a route of this app: the tab bar's tap must leave for it
  // as a whole document, or the router would look for it here and show the site's 404.
  const reader = checkedReaderPage(context);
  if (reader?.status !== "active" && !(await adminSignedIn(request, context).catch(() => false))) {
    // The page's own address, from a tap (a data request) or a typed address alike.
    throw redirectDocument(`/api/auth/login?${new URLSearchParams({ return: readerPageTarget(new URL(request.url)) })}`, {
      headers: { "Cache-Control": "no-store" },
    });
  }
  return null;
}

export default function MorePage() {
  return <ToolsPage owner />;
}
