import type { Screen } from "../components/shell/screens";
import { ToolsPage } from "../components/shell/ToolsPage";
import { edgeTtl } from "../lib/api.server";
import { pageMeta } from "../lib/seo";

export const handle: Screen = { tab: "me", name: "更多" };

export function headers() {
  return edgeTtl(300);
}

export function meta() {
  return pageMeta({ title: "更多", path: "/tools", noindex: true });
}

export default function PublicToolsPage() {
  return <ToolsPage />;
}
