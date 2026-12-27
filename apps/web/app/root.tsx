import {
  isRouteErrorResponse, Link, Links, Meta, Outlet, Scripts, ScrollRestoration, useLoaderData, useLocation, useNavigation, useRouteError, useRouteLoaderData,
  type ShouldRevalidateFunction,
} from "react-router";
import type { SiteMeta } from "@aihot/contracts/site";
import { SITE } from "@aihot/site";
import { RingMark } from "@aihot/site/brand/Logo.tsx";
import { useEffect, useState, type ReactNode } from "react";
import type { Route } from "./+types/root";
import stylesheet from "./app.css?url";
import inlineStyles from "./home.css?inline";
import { Sidebar } from "./components/shell/Sidebar";
import { TabBar } from "./components/shell/TabBar";
import { PullToRefresh } from "./components/shell/PullToRefresh";
import { usePageTransition } from "./components/shell/transitions";
import { SearchOverlay } from "./features/search/SearchOverlay";
import { BackToTop, NavigationProgress } from "./components/shell/Chrome";
import { buttonClass } from "./components/ui/Controls";
import { Toast } from "./components/ui/Toast";
import { rememberPage, APPEARANCE_BOOT_SCRIPT, useAppearanceSync } from "./lib/local-state";
import { useNonce } from "./lib/csp";
import { apiGet, READER_WALL_ENABLED } from "./lib/api.server";
import { checkedReaderPage, readerWallMiddleware } from "./lib/reader-wall.server";
import { navigationMiddleware, navigationSession } from "./lib/admin.server";
import { useHydratedFlag } from "./lib/hydration";
import { titled } from "./lib/seo";
import { webModules } from "./site-modules";
import { useScreen } from "./components/shell/screens";

export const middleware = READER_WALL_ENABLED ? [readerWallMiddleware, navigationMiddleware] : [navigationMiddleware];

export const links: Route.LinksFunction = () => [
  { rel: "icon", href: "/favicon.ico", sizes: "any" },
  { rel: "icon", type: "image/png", href: "/icon.png" },
  { rel: "apple-touch-icon", href: "/apple-icon.png" },
  { rel: "manifest", href: "/manifest.webmanifest" },
  { rel: "alternate", type: "application/rss+xml", title: `${SITE.name} — 精选`, href: "/feed.xml" },
];

/** The release rendering this document: once a newer one is deployed, a render error reloads the page (entry.client). */
export async function loader({ request, context }: Route.LoaderArgs) {
  const release = process.env.AIHOT_RELEASE ?? null;
  const access = checkedReaderPage(context);
  const reader = READER_WALL_ENABLED ? { signedIn: !!access?.status, isolated: !!access?.isolated } : undefined;
  if (reader?.isolated) return { changelogVersion: null, release, reader, owner: false };
  let meta: SiteMeta | { changelogVersion: null };
  try {
    meta = await apiGet<SiteMeta>("/api/site/meta", {
      headers: Object.assign({}, ...webModules().map((m) => m.root?.documentHeaders?.(request) ?? {})),
      signal: request.signal,
    });
  } catch {
    meta = { changelogVersion: null };
  }
  const owner = !!reader?.signedIn || !!(await context.get(navigationSession));
  return { ...meta, release, ...(reader && { reader }), owner };
}

// Even a navigation to a page without a loader must ask the server when the reader wall is on.
export const shouldRevalidate: ShouldRevalidateFunction = () => typeof document !== "undefined" && document.documentElement.hasAttribute("data-reader-wall");

// The home document only needs the shell and feed. React waits for the complete
// stylesheet before showing another route, then keeps that sheet across navigations.
function DocumentStyles() {
  const { pathname } = useLocation();
  const [css] = useState(() => {
    if (!import.meta.env.PROD || pathname !== "/") return null;
    return import.meta.env.SSR ? inlineStyles : document.getElementById("home-styles")?.textContent;
  });
  return css && pathname === "/"
    ? <style id="home-styles" dangerouslySetInnerHTML={{ __html: css }} />
    : <link rel="stylesheet" href={stylesheet} precedence={css ? "app" : undefined} />;
}

export function Layout({ children }: { children: React.ReactNode }) {
  const site = useRouteLoaderData<typeof loader>("root");
  const [documentRelease] = useState(site?.release ?? null);
  const nonce = useNonce();
  return (
    <html lang={SITE.locale} data-reader-wall={site?.reader ? "" : undefined} suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        {documentRelease && <meta name="aihot-release" content={documentRelease} />}
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <meta name="theme-color" media="(prefers-color-scheme: light)" content="#faf9f6" />
        <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#13191c" />
        <meta name="apple-mobile-web-app-title" content={SITE.name} />
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: APPEARANCE_BOOT_SCRIPT }} />
        {webModules().map((m) => m.root?.bootScript && <script key={m.name} nonce={nonce} dangerouslySetInnerHTML={{ __html: m.root.bootScript }} />)}
        <Meta />
        <Links />
        <DocumentStyles />
      </head>
      <body>
        {children}
        <ScrollRestoration getKey={(location) => location.key} />
        <Scripts nonce={nonce} />
      </body>
    </html>
  );
}

/** Only a page nobody matched falls back to this; every page names itself. */
export function meta({ error }: Route.MetaArgs) {
  if (!error) return [];
  const notFound = isRouteErrorResponse(error) && error.status === 404;
  return [{ title: titled(notFound ? "页面不存在" : "暂时无法加载") }, { name: "robots", content: "noindex" }];
}

/** Sidebar, main column and phone tab bar around a page (or an error). */
function SiteShell({ changelogVersion, children }: { changelogVersion: string | null; children: ReactNode }) {
  const navigation = useNavigation();
  const owner = useRouteLoaderData<typeof loader>("root")?.owner ?? false;
  // The phone search and pull-to-refresh are client-side, mounted once the page is interactive.
  const [interactive, setInteractive] = useState(false);
  useEffect(() => setInteractive(true), []);
  return (
    // The desktop shell also opens on large phones held sideways, where the notch takes a side: the whole
    // shell keeps clear of it (the phone shell does so through its gutters).
    <div className="flex min-h-dvh lg:pl-[env(safe-area-inset-left)] lg:pr-[env(safe-area-inset-right)]">
      <NavigationProgress active={navigation.state === "loading"} />
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[70] focus:rounded-control focus:bg-surface focus:px-3 focus:py-2">
        跳到正文
      </a>
      <Sidebar changelogVersion={changelogVersion} owner={owner} />
      {/* Phone shell (≤ 699px): each page's top bar (PhoneBar), one centred column, the tab bar below.
          Desktop: the page fills the main area up to the list width (--page-max-wide), centred beyond it. */}
      <main id="main" className="min-w-0 flex-1 pb-[calc(72px+env(safe-area-inset-bottom))] lg:px-5 lg:pb-[72px] lg:pt-6 wide:px-7">
        <div className="mx-auto w-full max-w-[640px] pl-[var(--gutter-l)] pr-[var(--gutter-r)] lg:max-w-[var(--page-max-wide)] lg:px-0">
          {webModules().map((m) => m.root?.Top && <m.root.Top key={m.name} />)}
          {children}
        </div>
      </main>
      <TabBar changelogVersion={changelogVersion} owner={owner} />
      {interactive && <SearchOverlay />}
      {interactive && <PullToRefresh />}
      <BackToTop />
      <Toast />
    </div>
  );
}

export default function App() {
  const meta = useLoaderData<typeof loader>();
  const screen = useScreen();
  const standalone = !!(meta.reader?.isolated || screen.standalone);
  useHydratedFlag();
  useAppearanceSync();
  const { pathname, search } = useLocation();
  useEffect(() => { if (!standalone) rememberPage(pathname + search); }, [pathname, search, standalone]);
  usePageTransition();
  // iOS Safari only shows :active (pressed) styles once the document listens for touches.
  useEffect(() => {
    const noop = () => {};
    document.addEventListener("touchstart", noop, { passive: true });
    return () => document.removeEventListener("touchstart", noop);
  }, []);
  // The admin pages, the engine's and the modules', have their own chrome.
  if (pathname === "/admin" || pathname.startsWith("/admin/")) return <Outlet />;
  if (standalone) return <main id="main"><Outlet /></main>;
  return (
    <>
      <SiteShell changelogVersion={meta.changelogVersion}>
        <Outlet />
      </SiteShell>
      {webModules().map((m) => m.root?.Bottom && <m.root.Bottom key={m.name} />)}
    </>
  );
}

export function ErrorBoundary() {
  useAppearanceSync();
  const error = useRouteError();
  const site = useRouteLoaderData<typeof loader>("root");
  const screen = useScreen();
  const { pathname, search, hash } = useLocation();
  const status = isRouteErrorResponse(error) ? error.status : 500;
  const notFound = status === 404;
  const body = (
    <div className="flex min-h-[70vh] items-center justify-center px-2 py-16">
      <div className="max-w-sm text-center">
        <RingMark className="mx-auto mb-5 size-10 text-accent" />
        <div className="mono text-[12px] text-ink-4">{status}</div>
        <h1 className="mt-1.5 text-[20px] font-bold text-ink">{notFound ? "找不到这个页面" : "暂时无法加载"}</h1>
        <p className="mt-2 text-[13.5px] leading-relaxed text-ink-3">
          {notFound ? "链接可能有误，或者这条内容已经下架。" : "页面暂时无法显示，请重新加载后再试。"}
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2.5">
          {!notFound && <Link reloadDocument to={pathname + search + hash} className={buttonClass("primary")}>
            重新加载
          </Link>}
          <Link reloadDocument to="/" className={buttonClass(notFound ? "primary" : "secondary")}>
            回到精选
          </Link>
          <Link reloadDocument to="/all" className={buttonClass("secondary")}>
            浏览全部动态
          </Link>
        </div>
      </div>
    </div>
  );
  // Admin errors stay out of the site's shell too.
  if (pathname === "/admin" || pathname.startsWith("/admin/")) return body;
  if (site?.reader?.isolated || screen.standalone) return <main id="main">{body}</main>;
  // The modules' parts after the page stay: a gray page's 404 is where someone on the preview list signs in.
  return (
    <>
      <SiteShell changelogVersion={site?.changelogVersion ?? null}>{body}</SiteShell>
      {webModules().map((m) => m.root?.Bottom && <m.root.Bottom key={m.name} />)}
    </>
  );
}
