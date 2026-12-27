import { Suspense, useEffect, useRef, type ReactNode } from "react";
import { SITE } from "@aihot/site";
import { MODULES } from "@aihot/site/modules";
import { Await, NavLink, useLocation, useNavigation } from "react-router";
import { RingMark } from "@aihot/site/brand/Logo.tsx";
import type { AdminNavCounts } from "@aihot/contracts/admin";
import { NavigationProgress } from "../../components/shell/Chrome";
import { Toaster } from "./toast";
import { AccountMenu, SignOutForm } from "./AccountMenu";

interface AdminNavEntry {
  to: string;
  label: string;
  /** The badge: one of the navigation counts. */
  count?: keyof AdminNavCounts;
  tone?: "bad" | "accent";
}

const moduleItems = MODULES.flatMap((m) => (m.pages ?? []).flatMap((p): AdminNavEntry[] => {
  if ("layout" in p || !p.admin || p.path.includes(":")) return [];
  return [{ to: `/admin/${p.path}`, label: p.nav ?? p.path, count: p.path === "reader-applications" ? "readerApplications" : undefined }];
}));

const groups: Array<{ group: string; items: AdminNavEntry[] }> = [
  {
    group: "内容",
    items: [
      { to: "/admin/content", label: "内容诊断" },
      { to: "/admin/sources", label: "信源", count: "sources", tone: "bad" },
      { to: "/admin/feedback", label: "反馈", count: "feedback", tone: "accent" },
    ],
  },
  {
    group: "系统",
    items: [
      { to: "/admin/runs", label: "运行", count: "runs", tone: "bad" },
      { to: "/admin/models", label: "模型与评测" },
      { to: "/admin/costs", label: "成本" },
      { to: "/admin/selectbench", label: "SelectBench" },
      { to: "/admin/settings", label: "设置" },
      { to: "/admin/audit", label: "审计记录" },
    ],
  },
  ...(moduleItems.length ? [{ group: "读者与数据", items: moduleItems }] : []),
];
const flat = groups.flatMap((group) => group.items);

type Counts = { counts: Promise<AdminNavCounts>; countsKey: string };

// The counts the last navigation resolved. While the next ones load, a badge keeps showing them
// instead of blinking out and back on every page change.
let lastCounts: AdminNavCounts | null = null;

function NavCount({ counts, countsKey, name, className }: Counts & { name: keyof AdminNavCounts | undefined; className: string }) {
  if (!name) return null;
  const last = lastCounts?.[name];
  const keep = last ? <span className={className}>{last}</span> : null;
  return (
    <Suspense key={countsKey} fallback={keep}>
      <Await resolve={counts} errorElement={keep}>
        {(resolved: AdminNavCounts) => {
          lastCounts = resolved;
          return resolved[name] ? <span className={className}>{resolved[name]}</span> : null;
        }}
      </Await>
    </Suspense>
  );
}

function NavItem({ to, label, count, counts, countsKey, tone }: AdminNavEntry & Counts) {
  return (
    <NavLink
      to={to}
      className={({ isActive }) =>
        `flex items-center justify-between rounded-control px-3 py-[7px] text-[13.5px] transition-colors active:bg-bg-sunk ${isActive ? "bg-surface font-medium text-ink shadow-sm ring-1 ring-line" : "text-ink-3 hover:text-ink"}`
      }
    >
      <span>{label}</span>
      <NavCount counts={counts} countsKey={countsKey} name={count} className={`num min-w-5 rounded-full px-1.5 text-center text-[11px] font-semibold leading-5 ${tone === "bad" ? "bg-hot text-hot-contrast" : "bg-accent-soft text-accent"}`} />
    </NavLink>
  );
}

export function AdminShell({ me, counts, countsKey, children }: Counts & { me: { name: string; dev?: boolean }; children: ReactNode }) {
  const navigation = useNavigation();
  const { pathname } = useLocation();
  const shell = useRef<HTMLDivElement>(null);
  const mobileHeader = useRef<HTMLElement>(null);
  const mobileNav = useRef<HTMLElement>(null);
  useEffect(() => {
    const root = shell.current;
    const header = mobileHeader.current;
    if (!root || !header) return;
    const measureHeader = () => {
      root.style.setProperty("--admin-anchor-offset", `${header.offsetHeight + 12}px`);
    };
    measureHeader();
    const observer = new ResizeObserver(measureHeader);
    observer.observe(header);

    // A phone's keyboard can resize just the visual viewport, leaving 100dvh unchanged.
    const viewport = window.visualViewport;
    const measureViewport = () => {
      if (!viewport || viewport.scale !== 1) return;
      const { height, offsetTop } = viewport;
      const covered = document.documentElement.clientHeight - height - offsetTop;
      root.style.setProperty("--admin-viewport-height", `${height}px`);
      root.style.setProperty("--admin-viewport-top", `${offsetTop}px`);
      root.style.setProperty("--admin-keyboard-inset", `${Math.max(0, covered)}px`);
    };
    measureViewport();
    viewport?.addEventListener("resize", measureViewport);
    viewport?.addEventListener("scroll", measureViewport);
    return () => {
      observer.disconnect();
      viewport?.removeEventListener("resize", measureViewport);
      viewport?.removeEventListener("scroll", measureViewport);
    };
  }, []);
  useEffect(() => {
    const nav = mobileNav.current;
    const active = nav?.querySelector('[aria-current="page"]');
    if (!nav || !active || !nav.clientWidth) return;
    const strip = nav.getBoundingClientRect();
    const item = active.getBoundingClientRect();
    if (item.right > strip.right) nav.scrollLeft += item.right - strip.right + 12;
    if (item.left < strip.left) nav.scrollLeft += item.left - strip.left - 12;
  }, [pathname]);
  return (
    <div ref={shell} className="flex min-h-dvh bg-bg">
      <NavigationProgress active={navigation.state === "loading"} />
      <aside className="sticky top-0 hidden h-dvh w-[216px] shrink-0 flex-col border-r border-line bg-bg-sunk/50 px-3 py-4 lg:flex">
        <a href="/" className="mb-5 flex items-center gap-2 px-2">
          <RingMark className="size-6 text-accent" />
          <span className="text-[15px] font-semibold tracking-tight text-ink">{`${SITE.name} 后台`}</span>
        </a>
        <nav className="scrollbar-thin flex-1 space-y-4 overflow-y-auto">
          {groups.map((g) => (
            <div key={g.group}>
              <div className="mb-1 px-3 text-[11.5px] font-medium tracking-wide text-ink-4">{g.group}</div>
              <div className="space-y-0.5">
                {g.items.map((i) => (
                  <NavItem key={i.to} {...i} counts={counts} countsKey={countsKey} />
                ))}
              </div>
            </div>
          ))}
        </nav>
        <div className="mt-3 border-t border-line px-2 pt-3 text-[12.5px] text-ink-3">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate">{me.name}</span>
            {me.dev && <span className="rounded-mark bg-amber/15 px-1.5 text-[11px] font-medium text-amber">开发</span>}
          </div>
          <SignOutForm className="mt-1.5" buttonClassName="text-ink-4 hover:text-ink-2" />
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        {/* The bar is the page's banner: on a phone, where the sidebar is hidden, it is a landmark of its own. */}
        <header ref={mobileHeader} className="sticky top-0 z-40 border-b border-line bg-bg/85 backdrop-blur lg:hidden">
          <div className="flex min-h-11 items-center gap-2 px-4">
            <a href="/" title={`回到 ${SITE.name}`} className="flex min-h-9 min-w-0 items-center gap-2">
              <RingMark className="size-5 shrink-0 text-accent" />
              <span className="truncate text-[14px] font-semibold text-ink">{`${SITE.name} 后台`}</span>
            </a>
            {me.dev && <span className="rounded-mark bg-amber/15 px-1.5 text-[11px] font-medium text-amber">开发</span>}
            {/* Phones have no sidebar: who is signed in, and the way out, sit at the end of the bar. */}
            <div className="-mr-2 ml-auto">
              <AccountMenu name={me.name} />
            </div>
          </div>
          <nav ref={mobileNav} className="scrollbar-none flex gap-1 overflow-x-auto px-3 py-2">
            {flat.map((i) => (
              <NavLink key={i.to} to={i.to} className={({ isActive }) => `inline-flex min-h-9 shrink-0 items-center whitespace-nowrap rounded-full px-3 text-[13px] transition-colors duration-150 active:opacity-70 ${isActive ? "bg-ink text-bg" : "text-ink-3"}`}>
                {i.label}
                <NavCount counts={counts} countsKey={countsKey} name={i.count} className="num ml-1 text-[11px] opacity-70" />
              </NavLink>
            ))}
          </nav>
        </header>
        <main className="min-w-0 flex-1 max-lg:overflow-x-clip max-lg:[overflow-wrap:anywhere]
          max-lg:[&_[id]]:scroll-mt-[var(--admin-anchor-offset,7rem)]
          max-lg:[&_a]:min-h-9 max-lg:[&_a]:max-w-full max-lg:[&_a]:content-center
          max-lg:[&_a:not(:where(.block,.inline-block,.inline-flex,.line-clamp-2))]:inline-block
          max-lg:[&_button]:min-h-9 max-lg:[&_summary]:min-h-9 max-lg:[&_summary]:content-center
          max-lg:[&_label:has(>input:is([type=checkbox],[type=radio]))]:min-h-9">
          {children}
        </main>
      </div>
      <Toaster />
    </div>
  );
}
