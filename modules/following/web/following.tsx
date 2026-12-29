// 我的关注：一次读取关注品牌的合并动态，沿用品牌页的归属规则。
// 第一版不登录，关注的品牌存在这个浏览器里（store.ts）；有了账号以后再同步。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import type { TopicSummary } from "@aihot/contracts/site";
import { SITE } from "@aihot/site";
import { IconClose, IconHeart } from "@aihot/web/components/icons";
import { TOPICS_NAME } from "@aihot/web/components/shell/nav";
import { PhoneBar } from "@aihot/web/components/shell/PhoneBar";
import type { Screen } from "@aihot/web/components/shell/screens";
import { EmptyState } from "@aihot/web/components/ui/Page";
import { notify } from "@aihot/web/components/ui/Toast";
import { DayList } from "@aihot/web/features/feed/DayList";
import { useChangedValue } from "@aihot/web/lib/motion";
import { pageMeta } from "@aihot/web/lib/seo";
import { topicLabel } from "@aihot/web/lib/topic-label";
import { readReturnSnapshot, restoreAnchor, useSaveOnLeave, type ListSnapshot } from "@aihot/web/lib/restore";
import type { FollowingFeed } from "../feed.ts";
import { FOLLOW_LIMIT, activeFollows, companies, useFollowAction, useFollowing } from "./store.ts";

export const handle: Screen = { tab: "me", name: "我的关注" };

export function meta() {
  return pageMeta({ title: "我的关注", description: `关注几个品牌，把它们在 ${SITE.name} 上的最新动态合成一条信息流。`, path: "/following", noindex: true });
}

const chip = "inline-flex min-h-10 items-center gap-1 rounded-full px-3 py-1 text-[12.5px] ring-1 pressable";
/** 搜索为空时先给读者看的备选个数。 */
const SUGGEST = 24;
/** 聚合接口每个主题最多读取 10 页。 */
const MAX_FEED_PAGES = 10;

type SavedFeed = { slugs: string; pages: number; query: string };

export default function FollowingPage() {
  const following = useFollowing();
  const historyKey = `following:${useLocation().key}`;
  const [saved, setSaved] = useState<ListSnapshot<SavedFeed> | null>(null);
  const [retry, setRetry] = useState(0);
  const [topics, setTopics] = useState<TopicSummary[] | null>(null);
  const [topicsFailed, setTopicsFailed] = useState(false);
  const [query, setQuery] = useState("");
  useLayoutEffect(() => {
    const snap = readReturnSnapshot<SavedFeed>(historyKey);
    if (snap && typeof snap.data?.query === "string") {
      setSaved(snap);
      setQuery(snap.data.query);
    }
  }, [historyKey]);

  useEffect(() => {
    const ctrl = new AbortController();
    setTopicsFailed(false);
    companies(ctrl.signal)
      .then(list => { if (!ctrl.signal.aborted) setTopics(list); })
      .catch(() => {
        if (!ctrl.signal.aborted) setTopicsFailed(true);
      });
    return () => ctrl.abort();
  }, [retry]);

  // Feed consumes the return position on its first mount. Later edits can recreate the same
  // list of brands, but must not pull the reader back down to an old article.
  useEffect(() => {
    if (topics) setSaved(null);
  }, [topics]);

  const bySlug = useMemo(() => new Map((topics ?? []).map((t) => [t.slug, t])), [topics]);
  const followed = activeFollows(following, bySlug);
  const inactive = following.filter(slug => !followed.includes(slug));
  const { toggle, message, pending } = useFollowAction(bySlug);
  const onToggle = async (slug: string) => {
    const result = await toggle(slug);
    const name = bySlug.get(slug)?.name ?? slug;
    if (result === "followed") notify(`已关注 ${name}`);
    if (result === "unfollowed") notify(`已取消关注 ${name}`);
  };

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    const taken = new Set(following);
    const pool = (topics ?? []).filter((t) => !taken.has(t.slug));
    const visible = (q
      ? pool.filter((t) => t.name.toLowerCase().includes(q) || t.slug.includes(q))
      : pool.sort((a, b) => b.recent - a.recent || a.name.localeCompare(b.name, "zh-CN"))).slice(0, SUGGEST);
    const grouped = new Set(visible.flatMap((t) => t.memberBrands?.map((brand) => brand.slug) ?? []));
    // A shared brand appears once, under the first of its groups in the candidate list.
    const pending = new Map(visible.map((t) => [t.slug, t]));
    return visible.filter((t) => !grouped.has(t.slug)).flatMap((t) => [
      t,
      ...(t.memberBrands ?? []).flatMap(({ slug }) => {
        const brand = pending.get(slug);
        if (!brand) return [];
        pending.delete(slug);
        return [brand];
      }),
    ]);
  }, [topics, following, query]);

  const count = useChangedValue<HTMLSpanElement>(followed.length);
  return (
    <div className="pb-12">
      <PhoneBar back={{ to: "/more", label: "我的" }} title="我的关注" />
      <header className="pb-4 pt-3 lg:pt-1">
        <h1 data-page-title="" className="text-[24px] font-semibold leading-[1.3] text-ink">我的关注</h1>
        <p className="mt-1.5 text-[13px] text-ink-3">把关注品牌的全部动态按时间排在一起，同一篇报道只显示一次。不用登录，关注的品牌只存在这个浏览器里，换设备或清除浏览器数据后不会跟过来。</p>
        <p className="mt-1.5 text-[13px] text-ink-3">比亚迪集团、吉利系这样的主题是旗下品牌的合订，关注它就不必再单独关注里面的品牌。</p>
      </header>

      {topicsFailed ? (
        <p role="alert" className="mt-3 text-[13px] text-ink-3">品牌名单暂时没读到，原有关注已保留。 <button type="button" className="min-h-11 text-accent" onClick={() => setRetry(n => n + 1)}>重新加载</button></p>
      ) : !topics ? (
        <p role="status" className="mt-3 text-[13px] text-ink-4">加载品牌名单…</p>
      ) : (
        <section aria-label="已关注的品牌" className="rounded-card border border-line bg-surface px-4 py-3.5">
          <h2 className="text-[13px] font-semibold text-ink-2">
            已关注 <span ref={count} className="num inline-block font-normal text-ink-4">{followed.length}/{FOLLOW_LIMIT}</span>
          </h2>
          {followed.length === 0 ? (
            <p className="mt-2 text-[13px] text-ink-4">{inactive.length ? "暂时没有可用的关注，仍可添加其他品牌。" : "还没有关注的品牌，从下面选几个。"}</p>
          ) : (
            <ul className="mt-2.5 flex flex-wrap gap-2">
              {followed.map((slug) => (
                <li key={slug} className="anim-swap-in">
                  <button type="button" disabled={pending} onClick={() => onToggle(slug)} {...topicLabel(bySlug.get(slug), `取消关注${bySlug.get(slug)?.name ?? slug}`)} className={`${chip} bg-accent-soft text-accent-ink ring-accent/30 hover:ring-accent dark:text-accent`}>
                    {bySlug.get(slug)?.name ?? slug}
                    <IconClose size={12} />
                  </button>
                </li>
              ))}
            </ul>
          )}

          {inactive.length > 0 && (
            <details className="mt-2 text-[13px] text-ink-3">
              <summary className="cursor-pointer py-2">暂不可用 · {inactive.length}</summary>
              <p>这些关注不占名额。品牌重新可用且有空位时，会自动恢复。</p>
              <ul>
                {inactive.map(slug => (
                  <li key={slug} className="flex items-center justify-between gap-2">
                    <span className="break-all">{bySlug.get(slug)?.name ?? slug}</span>
                    <button type="button" disabled={pending} onClick={() => onToggle(slug)} className="min-h-11 shrink-0 px-2 text-accent" aria-label={`移除${bySlug.get(slug)?.name ?? slug}`}>移除</button>
                  </li>
                ))}
              </ul>
            </details>
          )}
          <div className="mt-4 border-t border-line-soft pt-3.5">
            <label className="block">
              <span className="sr-only">搜索品牌</span>
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜品牌或公司，如 比亚迪、宁德时代"
                className="w-full rounded-control bg-bg-sunk px-3 py-2 text-[14px] text-ink outline-none ring-1 ring-line placeholder:text-ink-4 focus:ring-2 focus:ring-accent"
              />
            </label>
            {message && <p role="alert" className="mt-2 text-[12.5px] text-hot">{message}</p>}
            {candidates.length === 0 ? (
              <p className="mt-3 text-[13px] text-ink-4">{query.trim() ? "没有找到这个品牌。" : "没有更多可选的品牌了。"}</p>
            ) : (
              <ul className="mt-3 flex flex-wrap gap-2">
                {candidates.map((t) => (
                  <li key={t.slug}>
                    <button type="button" disabled={pending} onClick={() => onToggle(t.slug)} {...topicLabel(t, `关注${t.name}`)} className={`${chip} text-ink-2 ring-line hover:bg-bg-sunk hover:ring-line-strong`}>
                      <span aria-hidden="true">+</span> {t.name}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      )}

      {topics && <Feed key={followed.join(",")} slugs={followed} query={query} historyKey={historyKey} saved={saved} />}
    </div>
  );
}

function Feed({ slugs, query, historyKey, saved }: { slugs: string[]; query: string; historyKey: string; saved: ListSnapshot<SavedFeed> | null }) {
  const key = slugs.join(",");
  // Re-fetch the range, not the cached stories: a publisher may have withdrawn an item.
  const restored = useRef(saved?.data.slugs === key && Number.isInteger(saved.data.pages) && saved.data.pages >= 1 && saved.data.pages <= MAX_FEED_PAGES ? saved : null);
  const cache = useRef<(Pick<FollowingFeed, "items" | "hasMore"> & { pages: number }) | null>(null);
  const [request, setRequest] = useState({ pages: restored.current?.data.pages ?? 1 });
  const [{ busy, requestFailed }, setStatus] = useState({ busy: false, requestFailed: false });
  const { pages } = request;
  const loaded = cache.current?.pages;
  useSaveOnLeave(historyKey, () => ({ slugs: key, pages: cache.current?.pages ?? 1, query }));
  useLayoutEffect(() => {
    const snap = restored.current;
    if (!snap || (key && !loaded)) return;
    restored.current = null;
    restoreAnchor(snap.anchor, snap.scrollY);
  }, [loaded, key]);

  useEffect(() => {
    if (!key) return;
    const { pages } = request;
    const ctrl = new AbortController();
    setStatus({ busy: true, requestFailed: false });
    fetch(`/api/site/following/feed?slugs=${encodeURIComponent(key)}&pages=${pages}`, { signal: ctrl.signal })
      .then((r) => (r.ok ? (r.json() as Promise<FollowingFeed>) : Promise.reject(new Error(String(r.status)))))
      .then(({ items, hasMore }) => {
        if (ctrl.signal.aborted) return;
        cache.current = { items, hasMore, pages };
        setStatus({ busy: false, requestFailed: false });
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setStatus({ busy: false, requestFailed: true });
      });
    return () => ctrl.abort();
  }, [key, request]);

  const items = cache.current?.items ?? [];
  // Only reveal the first batch. Appending a page should leave the stories already read in place.
  const results = useChangedValue<HTMLDivElement>(items.length ? "ready" : null, "results");
  const failed = requestFailed ? slugs.length : 0;
  const hasMore = requestFailed || (cache.current?.hasMore && (pages < MAX_FEED_PAGES || busy));

  if (slugs.length === 0) {
    return (
      <div className="mt-4 flex flex-col items-center rounded-card border border-dashed border-line-strong px-6 py-12 text-center">
        <IconHeart size={20} className="text-ink-4" />
        <p className="mt-3 text-[13px] text-ink-3">关注几个品牌后，它们的最新动态会出现在这里。</p>
        <Link to="/topics" className="mt-4 text-[12.5px] font-medium text-accent hover:text-accent-ink">浏览{TOPICS_NAME} →</Link>
      </div>
    );
  }
  if (!requestFailed && items.length === 0 && (busy || !cache.current)) return <p role="status" className="mt-6 text-center text-[13px] text-ink-4">加载关注的动态…</p>;
  if (items.length === 0) {
    return (
      <div className="mt-4 lg:card">
        <EmptyState title={failed === slugs.length ? "动态暂时没读到" : "关注的品牌暂时还没有新动态"}>
          {requestFailed
            ? <button type="button" onClick={() => setRequest({ pages })} className="pressable text-accent">重新加载</button>
            : "有新报道时会显示在这里，也可以再关注几个品牌。"}
        </EmptyState>
      </div>
    );
  }
  return (
    <div ref={results} className="mt-5" aria-busy={busy}>
      <DayList items={items} />
      {failed > 0 && <p className="mt-3 text-center text-[12.5px] text-ink-4">有 {failed} 个品牌的动态暂时没读到。</p>}
      {hasMore && (
        <div className="mt-5 flex justify-center">
          <button type="button" disabled={busy} onClick={() => setRequest({ pages: requestFailed ? pages : pages + 1 })} className="pressable rounded-full px-5 py-2 text-[13px] font-medium text-ink-2 ring-1 ring-line hover:bg-bg-sunk disabled:opacity-50">
            {busy ? "加载中…" : requestFailed ? "重新加载" : "加载更多"}
          </button>
        </div>
      )}
    </div>
  );
}
