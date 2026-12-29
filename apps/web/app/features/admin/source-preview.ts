import { useLayoutEffect, useRef, useState } from "react";
import type { AdminSourcePreview } from "@aihot/contracts/admin";

const TEMPLATES: Record<string, Record<string, unknown>> = {
  rss: { feedUrl: "https://example.com/feed.xml" },
  web_list: { url: "https://example.com/blog", baseUrl: "https://example.com", itemSelector: "article", linkSelector: "a", titleSelector: "h2", allowUrlPrefixes: ["https://example.com/blog/"] },
  json_list: { url: "https://example.com/api/posts", mode: "json_api", method: "GET", itemsPath: "data.items", titlePaths: ["title"], urlTemplate: "{raw:url}", summaryPaths: ["summary"] },
  x_search: { query: "from:handle -filter:replies", searchType: "Latest" },
  mp_account: { ghid: "gh_", nickname: "" },
  external: {},
};

export const templateFor = (kind: string) => JSON.stringify(TEMPLATES[kind] ?? {}, null, 2);

// A late preview must never be presented as a preview of a newer draft.
export function useSourcePreview(id: string, draft: { kind: string; participation_mode: string; config: string }) {
  const [preview, setPreview] = useState<AdminSourcePreview | null>(null);
  const revision = useRef(0);
  useLayoutEffect(() => {
    revision.current++;
    setPreview(null);
  }, [id, draft.kind, draft.participation_mode, draft.config]);
  return {
    preview,
    clearPreview: () => setPreview(null),
    showPreview: async (request: Promise<AdminSourcePreview | null>) => {
      const version = revision.current;
      setPreview(null);
      const value = await request;
      if (version === revision.current) setPreview(value);
    },
  };
}

export function chargeNotice(kind: string, config: string) {
  if (kind === "x_search") return "预览和采集会请求 X 接口，可能产生费用。";
  if (kind === "mp_account") return "公众号按次计费，检查时会请求列表。";
  return config.includes("r.jina.ai/") ? "预览和采集会请求 Jina，可能产生费用。" : null;
}
