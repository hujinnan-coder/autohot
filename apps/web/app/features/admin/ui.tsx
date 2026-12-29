// Shared admin building blocks: page frame, cards, stats, badges, tables, buttons, fields and a
// reason dialog (manual changes always carry a reason for the audit log).
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { useModal } from "../../components/ui/modal";
import { useChangedValue } from "../../lib/motion";
import { Presence } from "../../components/ui/Presence";
import { ago, bj } from "./format";
import { ACTOR_LABEL, AUDIT_ACTION_LABEL } from "./labels";
import { toast } from "./toast";

export function AdminPage({ title, subtitle, actions, children }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="mx-auto w-full max-w-[1320px] px-4 pb-24 pt-6 sm:px-6 lg:px-8 lg:pt-8">
      <header className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-[22px] font-semibold tracking-tight text-ink sm:text-[24px]">{title}</h1>
          {subtitle && <p className="mt-1 text-[13.5px] leading-relaxed text-ink-3">{subtitle}</p>}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
      </header>
      {children}
    </div>
  );
}

/** Inside a scrollable card, tables scroll within it under a sticky header. */
const InScrollCard = createContext(false);

export function Card({ id, title, right, children, className = "", pad = true, scrollable = false }: { id?: string; title?: ReactNode; right?: ReactNode; children: ReactNode; className?: string; pad?: boolean; scrollable?: boolean }) {
  return (
    <section id={id} className={`scroll-mt-28 lg:scroll-mt-5 rounded-panel bg-surface ring-1 ring-line max-lg:min-w-0 ${scrollable ? "flex max-h-120 min-h-0 min-w-0 flex-col" : ""} ${className}`}>
      {(title || right) && (
        <div className={`flex items-center justify-between gap-3 border-b border-line px-4 py-3 max-lg:flex-wrap max-lg:gap-y-1 ${scrollable ? "shrink-0" : ""}`}>
          <h2 className="text-[14px] font-semibold text-ink max-lg:min-w-0">{title}</h2>
          {right && <div className="flex items-center gap-2 text-[12.5px] text-ink-3 max-lg:min-w-0 max-lg:max-w-full max-lg:flex-wrap">{right}</div>}
        </div>
      )}
      <div className={`${pad ? "p-4" : ""} ${scrollable ? "flex min-h-0 flex-1 flex-col" : ""}`}>
        <InScrollCard.Provider value={scrollable}>{children}</InScrollCard.Provider>
      </div>
    </section>
  );
}

export function AuditAction({ action }: { action: string }) {
  return <span title={action} className="whitespace-nowrap">{Object.hasOwn(AUDIT_ACTION_LABEL, action) ? AUDIT_ACTION_LABEL[action] : action}</span>;
}

export function AuditActor({ actor }: { actor: string }) {
  return <span title={actor}>{Object.hasOwn(ACTOR_LABEL, actor) ? ACTOR_LABEL[actor] : actor}</span>;
}

export function Stat({ label, value, hint, tone }: { label: ReactNode; value: ReactNode; hint?: ReactNode; tone?: "ok" | "warn" | "bad" }) {
  const number = useChangedValue<HTMLDivElement>(typeof value === "number" || typeof value === "string" ? value : null);
  const color = tone === "bad" ? "text-hot" : tone === "warn" ? "text-amber-ink" : tone === "ok" ? "text-ok" : "text-ink";
  return (
    <div className="rounded-panel bg-surface px-4 py-3.5 ring-1 ring-line">
      <div className="text-[12.5px] text-ink-3">{label}</div>
      <div ref={number} className={`num mt-1 text-[22px] font-semibold tracking-tight ${color}`}>{value}</div>
      {hint && <div className="mt-0.5 text-[12px] text-ink-4">{hint}</div>}
    </div>
  );
}

type Tone = "ok" | "warn" | "bad" | "muted" | "accent" | "info";
const TONES: Record<Tone, string> = {
  ok: "bg-ok/10 text-ok ring-ok/20",
  warn: "bg-amber/10 text-amber-ink ring-amber/25",
  bad: "bg-hot-soft text-hot ring-hot/25",
  muted: "bg-bg-sunk text-ink-3 ring-line",
  accent: "bg-accent-soft text-accent ring-accent/20",
  info: "bg-surface-2 text-ink-2 ring-line-strong",
};

export function Badge({ tone = "muted", children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return (
    <span title={title} className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11.5px] font-medium ring-1 ${TONES[tone]}`}>
      {children}
    </span>
  );
}

export function Dot({ tone }: { tone: Tone }) {
  const c = tone === "ok" ? "bg-ok" : tone === "warn" ? "bg-amber" : tone === "bad" ? "bg-hot" : tone === "accent" ? "bg-accent" : "bg-ink-4";
  return (
    <span className="relative inline-flex size-2">
      <span className={`relative inline-flex size-2 rounded-full ${c}`} />
    </span>
  );
}

export function healthTone(h: string | null | undefined): Tone {
  return h === "ok" ? "ok" : h === "degraded" ? "warn" : h === "failing" ? "bad" : "muted";
}

export function Time({ at, title }: { at: string | null | undefined; title?: string }) {
  if (!at) return <span className="text-ink-4">—</span>;
  return (
    <time dateTime={String(at)} title={title ?? bj(at, true)} className="num whitespace-nowrap" suppressHydrationWarning>
      {ago(at)}
    </time>
  );
}

export interface Column<T> {
  key: string;
  label: ReactNode;
  render: (row: T) => ReactNode;
  className?: string;
  align?: "right";
}

export function TableScroll({ children }: { children: ReactNode }) {
  const scrollable = useContext(InScrollCard);
  const scroller = useRef<HTMLDivElement>(null);
  const fade = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const region = scroller.current;
    const edge = fade.current;
    const table = region?.firstElementChild;
    if (!region || !edge || !table) return;
    const update = () => {
      edge.hidden = region.scrollWidth - region.clientWidth - region.scrollLeft <= 1;
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(region);
    observer.observe(table);
    region.addEventListener("scroll", update, { passive: true });
    return () => {
      observer.disconnect();
      region.removeEventListener("scroll", update);
    };
  }, []);
  return (
    <div className={`relative min-w-0 max-lg:[contain:inline-size] lg:contents ${scrollable ? "flex min-h-0 flex-1 flex-col" : ""}`}>
      <div
        ref={scroller}
        tabIndex={0}
        className={`${scrollable ? "min-h-0 flex-1 overflow-auto" : "overflow-x-auto"} max-lg:overscroll-x-contain
          max-lg:[&_:is(th,td):first-child:not([colspan])]:sticky
          max-lg:[&_:is(th,td):first-child:not([colspan])]:left-0
          max-lg:[&_:is(th,td):first-child:not([colspan])]:w-px
          max-lg:[&_:is(th,td):first-child:not([colspan])]:bg-[var(--admin-table-key-bg,var(--surface))]
          max-lg:[&_:is(th,td):first-child:not([colspan])]:shadow-[inset_-1px_0_var(--line)]
          max-lg:[&_:is(th,td):first-child:not([colspan])]:whitespace-normal
          max-lg:[&_:is(th,td):first-child:not([colspan])_.whitespace-nowrap]:whitespace-normal
          max-lg:[&_thead_th:first-child]:z-20 max-lg:[&_tbody_:is(th,td):first-child:not([colspan])]:z-1
          max-lg:[&_td_a]:py-0`}
      >
        {children}
      </div>
      <div ref={fade} hidden aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-0 z-30 w-5 bg-linear-to-l from-surface via-surface/60 to-transparent lg:hidden" />
    </div>
  );
}

export function TableKey({ children }: { children: ReactNode }) {
  return <div className="w-max max-w-32 lg:contents">{children}</div>;
}

export function DataTable<T>({ rows, columns, rowKey, empty = "暂无数据", onRowClick, dense }: { rows: T[]; columns: Column<T>[]; rowKey: (r: T) => string | number; empty?: ReactNode; onRowClick?: (r: T) => void; dense?: boolean }) {
  const scrollable = useContext(InScrollCard);
  if (!rows.length) return <Empty>{empty}</Empty>;
  // Focusable either way: a table wider than its card is scrolled from the keyboard too.
  return (
    <TableScroll>
      <table className="w-full min-w-[640px] border-collapse text-left text-[13px]">
        <thead>
          <tr className="border-b border-line text-[12px] text-ink-3">
            {columns.map((c, i) => (
              <th key={c.key} className={`whitespace-nowrap px-3 py-2 font-medium ${scrollable ? "sticky top-0 z-10 bg-surface" : ""} ${c.align === "right" ? "text-right" : ""} ${c.className ?? ""}`}>
                {c.label ? (i === 0 ? <TableKey>{c.label}</TableKey> : c.label) : <span className="sr-only">操作</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr
              key={rowKey(r)}
              onClick={onRowClick ? () => onRowClick(r) : undefined}
              className={`border-b border-line/70 last:border-0 ${onRowClick ? "cursor-pointer transition-colors hover:bg-bg-sunk/60" : ""}`}
            >
              {columns.map((c, i) => (
                <td key={c.key} className={`${dense ? "py-1.5" : "py-2.5"} px-3 align-top text-ink-2 [&_a]:py-1 ${c.align === "right" ? "num text-right" : ""} ${c.className ?? ""}`}>
                  {i === 0 ? <TableKey>{c.render(r)}</TableKey> : c.render(r)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="px-4 py-10 text-center text-[13px] text-ink-4">{children}</div>;
}

type ButtonTone = "primary" | "secondary" | "danger" | "ghost";
const BTN: Record<ButtonTone, string> = {
  primary: "bg-ink text-bg hover:opacity-85",
  secondary: "bg-surface text-ink ring-1 ring-line-strong hover:bg-bg-sunk",
  danger: "bg-hot text-hot-contrast hover:opacity-90",
  ghost: "text-ink-2 hover:bg-bg-sunk",
};
const SMALL_BUTTON = "h-9 px-2.5 text-[12.5px] lg:h-7 max-lg:min-w-9";

export function Button({
  tone = "secondary",
  size = "md",
  busy,
  children,
  className = "",
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { tone?: ButtonTone; size?: "sm" | "md"; busy?: boolean }) {
  return (
    <button
      type="button"
      {...rest}
      disabled={rest.disabled || busy}
      aria-busy={busy || undefined}
      className={`inline-flex relative items-center justify-center gap-1.5 whitespace-nowrap rounded-control font-medium pressable disabled:pointer-events-none disabled:opacity-45 ${
        size === "sm" ? SMALL_BUTTON : "h-9 px-3.5 text-[13.5px]"
      } ${BTN[tone]} ${className}`}
    >
      <span className={`inline-flex items-center gap-1.5 transition-opacity ${busy ? "opacity-0" : ""}`}>{children}</span>
      {busy && <span aria-hidden="true" className="absolute size-3.5 animate-spin rounded-full border-[1.5px] border-current border-r-transparent" />}
    </button>
  );
}

export function ButtonLink({ to, children, tone = "secondary", size = "md" }: { to: string; children: ReactNode; tone?: ButtonTone; size?: "sm" | "md" }) {
  return (
    <Link
      to={to}
      className={`inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-control font-medium transition-[opacity,background-color] ${
        size === "sm" ? SMALL_BUTTON : "h-9 px-3.5 text-[13.5px]"
      } ${BTN[tone]}`}
    >
      {children}
    </Link>
  );
}

const INPUT = "w-full rounded-control bg-surface px-3 py-2 text-base text-ink ring-1 ring-line-strong outline-none transition-shadow placeholder:text-ink-4 focus:ring-2 focus:ring-accent lg:text-[13.5px] max-lg:min-h-9 max-lg:min-w-0 max-lg:max-w-full max-lg:scroll-mb-16 max-lg:scroll-mt-[var(--admin-anchor-offset,7rem)]";

export function Field({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block max-lg:min-w-0">
      <span className="mb-1 block text-[12.5px] font-medium text-ink-2">{label}</span>
      <span className="[&>*]:w-full">{children}</span>
      {hint && <span className="mt-1 block text-[12px] text-ink-4">{hint}</span>}
    </label>
  );
}

export function FormActions({ className = "", children }: { className?: string; children: ReactNode }) {
  return (
    <div className={`max-lg:[*:focus-within>&]:sticky max-lg:bottom-[var(--admin-keyboard-inset,0px)] max-lg:z-10 max-lg:flex max-lg:flex-wrap max-lg:items-center max-lg:gap-2 max-lg:bg-surface max-lg:pt-2 max-lg:pb-[max(8px,env(safe-area-inset-bottom))] ${className}`}>
      {children}
    </div>
  );
}

export function Input(props: React.ComponentProps<"input">) {
  return <input {...props} className={`${INPUT} ${props.className ?? ""}`} />;
}

export function Textarea(props: React.ComponentProps<"textarea">) {
  return <textarea {...props} className={`${INPUT} min-h-[84px] resize-y leading-relaxed ${props.className ?? ""}`} />;
}

export function Select({ children, ...props }: React.ComponentProps<"select">) {
  return (
    <select {...props} className={`${INPUT} appearance-none bg-[length:12px] bg-[right_10px_center] bg-no-repeat pr-8 ${props.className ?? ""}`} style={{ backgroundImage: "url(\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'><path d='M3 4.5l3 3 3-3' fill='none' stroke='%2366757a' stroke-width='1.4'/></svg>\")" }}>
      {children}
    </select>
  );
}

/** Link-based filter chips bound to one query parameter; `resets` names the filters that depend on it. */
export function FilterChips({ param, options, resets = [] }: { param: string; options: Array<{ value: string; label: ReactNode; count?: number }>; resets?: string[] }) {
  const [sp] = useSearchParams();
  const current = sp.get(param) ?? "";
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((o) => {
        const next = new URLSearchParams(sp);
        if (o.value) next.set(param, o.value);
        else next.delete(param);
        for (const name of ["page", ...resets]) next.delete(name);
        const active = current === o.value;
        return (
          <Link
            key={o.value || "all"}
            to={`?${next}`}
            preventScrollReset
            className={`inline-flex max-lg:min-h-9 max-lg:min-w-0 items-center gap-1.5 rounded-full px-3 py-1 text-[12.5px] transition-colors ${active ? "bg-ink text-bg" : "bg-surface text-ink-2 ring-1 ring-line hover:bg-bg-sunk"}`}
          >
            {o.label}
            {o.count !== undefined && <span className={`num text-[11.5px] ${active ? "text-bg/70" : "text-ink-4"}`}>{o.count}</span>}
          </Link>
        );
      })}
    </div>
  );
}

export function Pager({ page, hasMore, totalPages }: { page: number; hasMore: boolean; totalPages?: number }) {
  const [sp] = useSearchParams();
  const to = (p: number) => {
    const next = new URLSearchParams(sp);
    if (p > 1) next.set("page", String(p));
    else next.delete("page");
    return `?${next}`;
  };
  if (page <= 1 && !hasMore) return null;
  // Page numbers with the ends and the current page's neighbours kept, gaps as "…": 1 … 4 5 6 … 20.
  const numbers = totalPages && totalPages > 1
    ? [...new Set([1, page - 1, page, page + 1, totalPages].filter((p) => p >= 1 && p <= totalPages))]
      .flatMap((p, i, all) => (i > 0 && p - all[i - 1]! > 1 ? ["…", p] : [p]))
    : null;
  return (
    <div className="mt-4 flex flex-wrap items-center justify-center gap-1.5 text-[13px]">
      {page > 1 && <ButtonLink to={to(page - 1)} size="sm">上一页</ButtonLink>}
      {numbers
        ? numbers.map((p, i) => p === "…"
          ? <span key={`gap${i}`} className="px-1 text-ink-4">…</span>
          : p === page
            ? <span key={p} className="num inline-flex h-9 min-w-7 items-center justify-center rounded-control bg-accent px-2 font-medium text-accent-contrast lg:h-7">{p}</span>
            : <ButtonLink key={p} to={to(p as number)} size="sm"><span className="num">{p}</span></ButtonLink>)
        : <span className="num px-2 text-ink-3">第 {page} 页</span>}
      {(hasMore || (totalPages !== undefined && page < totalPages)) && <ButtonLink to={to(page + 1)} size="sm">下一页</ButtonLink>}
    </div>
  );
}

export function Json({ value, collapsed = true, label = "原始数据" }: { value: unknown; collapsed?: boolean; label?: string }) {
  const [open, setOpen] = useState(!collapsed);
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="group rounded-control bg-bg-sunk/70 ring-1 ring-line">
      <summary className="cursor-pointer select-none px-3 py-1.5 text-[12px] text-ink-3 hover:text-ink-2">{label}</summary>
      {open && <pre className="max-h-[420px] overflow-auto px-3 pb-3 font-mono text-[11.5px] leading-relaxed text-ink-2 max-lg:[contain:inline-size]">{JSON.stringify(value, null, 2)}</pre>}
    </details>
  );
}

/**
 * A modal that collects a reason (and optional extra fields) before a manual change. The submit
 * handler receives the reason; returning true closes the dialog.
 * Without `requireReason` there is no text field.
 */
export function ReasonDialog({
  open,
  title,
  description,
  confirmLabel = "确认",
  confirmDisabled,
  initialFocus: focusOverride,
  danger,
  requireReason = true,
  children,
  onClose,
  onSubmit,
  busy,
}: {
  open: boolean;
  title: ReactNode;
  description?: ReactNode;
  confirmLabel?: string;
  confirmDisabled?: boolean;
  initialFocus?: React.RefObject<HTMLElement | null>;
  danger?: boolean;
  requireReason?: boolean;
  children?: ReactNode;
  onClose: () => void;
  onSubmit: (reason: string) => Promise<boolean | void> | boolean | void;
  busy?: boolean;
}) {
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const submittingRef = useRef(false);
  const active = useRef(false);
  const hidden = useRef(false);
  const waiting = submitting || busy;
  const dismiss = () => {
    if (!waiting && !submittingRef.current) return onClose();
    hidden.current = true;
    setCollapsed(true);
  };
  const titleId = useId();
  const panel = useRef<HTMLFormElement>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  // The dialog is the top layer while open: Tab stays inside it, Escape closes it, the page does not scroll,
  // and focus returns to what opened it. On a phone the sheet takes focus itself, so the keyboard waits for a
  // tap into a field; on a computer the first useful field takes it.
  const initialFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    active.current = open;
    if (open && !submittingRef.current) {
      setReason("");
      hidden.current = false;
      setCollapsed(false);
    }
    return () => { active.current = false; };
  }, [open]);
  useLayoutEffect(() => {
    if (!open || collapsed) return;
    initialFocus.current = panel.current && getComputedStyle(panel.current).display === "flex" ? panel.current : (focusOverride?.current ?? ref.current);
  }, [open, collapsed, focusOverride]);
  useModal({ open: open && !collapsed, panel, initialFocus, onClose: dismiss });
  return (
    <>
    {open && collapsed && (
      <div role="status" className="fixed right-3 top-3 z-50 flex max-w-[calc(100vw-24px)] items-center gap-3 rounded-card bg-raised p-3 text-[13px] text-ink shadow-lg ring-1 ring-line">
        <span>{title} · {waiting ? "提交中" : "请继续处理"}</span>
        <Button onClick={() => { hidden.current = false; setCollapsed(false); }}>{waiting ? "查看" : "返回编辑"}</Button>
      </div>
    )}
    <Presence show={open && !collapsed} kind="layer">
      <div className="fixed inset-0 z-[75] flex items-end justify-center p-3 sm:items-center max-lg:bottom-auto max-lg:top-[var(--admin-viewport-top,0px)] max-lg:h-[min(100dvh,var(--admin-viewport-height,100dvh))] max-lg:pt-[max(12px,env(safe-area-inset-top))] max-lg:pb-[max(12px,env(safe-area-inset-bottom))]">
        <div className="absolute inset-0 bg-ink/30 backdrop-blur-[2px]" onClick={dismiss} />
        <form
          ref={panel}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          className="sheet-panel centered relative w-full max-w-lg rounded-sheet bg-raised p-5 shadow-2xl ring-1 ring-line-strong outline-none max-h-[calc(100dvh-24px)] overflow-y-auto overscroll-contain max-lg:flex max-lg:max-h-full max-lg:min-w-0 max-lg:flex-col max-lg:overflow-hidden max-lg:text-left"
          onSubmit={async (e) => {
            e.preventDefault();
            if (waiting || submittingRef.current || confirmDisabled || (requireReason && !reason.trim())) return;
            submittingRef.current = true;
            setSubmitting(true);
            try {
              const closed = await onSubmit(reason.trim());
              if (closed !== false) {
                if (hidden.current) toast(`${typeof title === "string" ? title : confirmLabel} · 提交成功`, "ok", true);
                if (active.current) onClose();
              }
            } finally {
              submittingRef.current = false;
              setSubmitting(false);
            }
          }}
        >
          <div className="max-lg:-mx-1 max-lg:min-h-0 max-lg:overflow-y-auto max-lg:overscroll-contain max-lg:px-1 max-lg:pb-1 max-lg:[&_:is(input,textarea,select)]:scroll-my-2 lg:contents">
            <h2 id={titleId} className="text-[16px] font-semibold text-ink">{title}</h2>
            {description && <div className="mt-1.5 text-[13px] leading-relaxed text-ink-3">{description}</div>}
            <fieldset disabled={waiting} className="min-w-0">
              {children && <div className="mt-4 space-y-3">{children}</div>}
              {requireReason && (
                <div className="mt-4">
                  <Field label="原因（写进审计记录）">
                    <Textarea ref={ref} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="为什么做这个改动" rows={2} />
                  </Field>
                </div>
              )}
            </fieldset>
            {waiting && <p role="status" className="mt-4 text-[13px] text-ink-2">提交中，收起后会继续处理。</p>}
          </div>
          <div className="mt-5 flex justify-end gap-2 max-lg:mt-2 max-lg:shrink-0 max-lg:flex-wrap">
            <Button tone="ghost" onClick={dismiss}>{waiting ? "收起" : "取消"}</Button>
            <Button type="submit" tone={danger ? "danger" : "primary"} busy={waiting} disabled={confirmDisabled || (requireReason && !reason.trim())}>
              {confirmLabel}
            </Button>
          </div>
        </form>
      </div>
    </Presence>
    </>
  );
}

export function KV({ items }: { items: Array<[ReactNode, ReactNode]> }) {
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-[13px]">
      {items.map(([k, v], i) => (
        <div key={i} className="contents">
          <dt className="text-ink-3">{k}</dt>
          <dd className="min-w-0 break-words text-ink-2">{v ?? <span className="text-ink-4">—</span>}</dd>
        </div>
      ))}
    </dl>
  );
}
