import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { SITE } from "@aihot/site";
import { Presence } from "../components/ui/Presence";
import { edgeTtl } from "../lib/api.server";
import { pageMeta } from "../lib/seo";
import { feedbackPage } from "@aihot/contracts/feedback";
import { KEYS, lastPage, readJson, readRaw, writeRaw } from "../lib/local-state";
import { IconCheck, IconClose, IconImage } from "../components/icons";
import { RingMark } from "@aihot/site/brand/Logo.tsx";
import { AsideCard, ReadingLayout } from "../components/ui/Page";
import { PhoneBar } from "../components/shell/PhoneBar";
import type { Screen } from "../components/shell/screens";
import { isHydrated } from "../lib/hydration";
import type { WebModule } from "../modules";
import { webModules } from "../site-modules";

export const handle: Screen = { tab: "me", name: "反馈" };

export function headers() {
  return edgeTtl(300);
}

export function meta() {
  return pageMeta({ title: "反馈", description: `告诉 ${SITE.name} 哪里可以做得更好：内容、功能、接入或来源方的更正与下架请求。`, path: "/feedback", image: "/og/pages/feedback.png", noindex: true });
}

interface Draft {
  content: string;
  email: string;
  pageUrl: string;
}

function parseDraft(value: unknown): Draft | null {
  if (!value || typeof value !== "object") return null;
  const d = value as Record<string, unknown>;
  return { content: String(d.content ?? ""), email: String(d.email ?? ""), pageUrl: feedbackPage(String(d.pageUrl ?? "")) ?? "" };
}

/** Drafts the site's modules keep elsewhere in this browser. */
const otherDrafts = () => webModules().flatMap((m) => (m.feedbackDraft ? [m.feedbackDraft] : []));
/** The signed-in reader's email: the contact field starts with it, and they can change or clear it. */
const signedInEmail = () => webModules().map((m) => m.signedInEmail?.() ?? null).find((email) => !!email) ?? "";

function readDraft(): Draft | null {
  let draft = parseDraft(readJson(KEYS.feedbackDraft));
  for (const other of otherDrafts()) draft ??= parseDraft(other.read());
  return draft;
}

/** Saves the draft in this browser, or clears it (null); false when the browser refused. */
function writeDraft(d: Draft | null): boolean {
  const saved = writeRaw(KEYS.feedbackDraft, d && JSON.stringify({ ...d, savedAt: new Date().toISOString() }));
  // Another draft is kept until this one is saved; a submitted draft clears them all.
  if (saved || d === null) for (const other of otherDrafts()) other.clear();
  return saved;
}

const TIPS = ["确认关联页面，或在正文里补充链接", "你看到了什么，原本想做什么", "有截图更好，记得先遮盖敏感信息"];

type Guide = NonNullable<WebModule["feedbackGuide"]>;

/** The guide of the module whose button opened this page (WebModule.feedbackGuide), if any. */
function guideFor(state: unknown): Guide | null {
  const name = state && typeof state === "object" ? (state as { feedbackFor?: unknown }).feedbackFor : null;
  return webModules().find((m) => m.name === name)?.feedbackGuide ?? null;
}

/** What the reader had already typed where the button was (the link's `state.content`), if anything. */
function carriedText(state: unknown): string | null {
  const text = state && typeof state === "object" ? (state as { content?: unknown }).content : null;
  return typeof text === "string" && text.trim() ? text : null;
}

function FeedbackAside({ tips }: { tips: string[] }) {
  return (
    <>
      <AsideCard title="写清楚这几点，处理更快">
        <ol className="space-y-2.5">
          {tips.map((t, i) => (
            <li key={t} className="flex gap-2.5 text-[13px] leading-[1.6] text-ink-3">
              <span className="mono mt-px text-[11px] font-bold text-accent">{String(i + 1).padStart(2, "0")}</span>
              {t}
            </li>
          ))}
        </ol>
      </AsideCard>
      <AsideCard title="来源方">
        <p className="text-[13px] leading-[1.75] text-ink-3">如果你是来源方，希望更正、下架或调整展示方式，写明对应的文章链接和你的诉求即可。</p>
      </AsideCard>
    </>
  );
}

/**
 * Some phones report a JPEG as image/jpg, or give no type at all: the file name decides then. The
 * server checks the picture's real bytes either way.
 */
function screenshotType(file: File): string {
  const type = file.type.trim().toLowerCase();
  if (type === "image/jpg") return "image/jpeg";
  if (type && type !== "application/octet-stream") return type;
  if (/\.png$/i.test(file.name)) return "image/png";
  if (/\.jpe?g$/i.test(file.name)) return "image/jpeg";
  if (/\.webp$/i.test(file.name)) return "image/webp";
  return type;
}

const MAX_IMAGE = 5 * 1024 * 1024;
const MAX_TEXT = 2000;

export default function FeedbackPage() {
  const [params] = useSearchParams();
  // The guide comes with the button's navigation, which the server never sees: a page the server drew starts with
  // the site's own words, and turns to the guide once hydrated.
  const { state: navigation, pathname, search } = useLocation();
  const navigate = useNavigate();
  const [hydrated, setHydrated] = useState(isHydrated);
  useEffect(() => setHydrated(true), []);
  const guide = hydrated ? guideFor(navigation) : null;
  const [draft, setDraft] = useState<Draft>({ content: "", email: "", pageUrl: feedbackPage(params.get("from")) ?? "" });
  const [shot, setShot] = useState<{ file: File; url: string } | null>(null);
  const [state, setState] = useState<{ kind: "idle" | "updated" | "done" | "error"; message?: string; id?: number }>({ kind: "idle" });
  const [sending, setSending] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [suggestedPage, setSuggestedPage] = useState("");
  const revision = useRef(0);
  const savedVersion = useRef<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  // Not a draft of its own: the signed-in email alone is never saved as one, and comes back after sending.
  const prefilled = useRef("");

  // The text is bounded at 2,000 characters. Save at the edit, before a tap can leave the page.
  function edit(next: Draft) {
    revision.current++;
    setDraft(next);
    const keep = next.content || (next.email && next.email !== prefilled.current);
    const saved = writeDraft(keep ? next : null);
    if (saved) savedVersion.current = readRaw(KEYS.feedbackDraft);
    setSaveFailed(!saved);
  }

  useEffect(() => {
    const saved = readDraft();
    savedVersion.current = readRaw(KEYS.feedbackDraft);
    prefilled.current = signedInEmail();
    // The page the reader was on before coming here (tracked across in-site navigation, "更多" skipped);
    // a document the browser opened fresh falls back to its referrer.
    const before = params.get("from") ? null : (lastPage() ?? (document.referrer.startsWith(location.origin) ? document.referrer : null));
    const clean = feedbackPage(before);
    const from = draft.pageUrl || (clean ? new URL(clean, location.origin).href : "");
    setSuggestedPage(from);
    // What was just typed comes before an older draft; the email kept with that draft stays. It is taken once:
    // from here it is this page's draft, and a reload brings back what the reader has written since.
    const carried = carriedText(navigation);
    if (carried) {
      edit({ content: carried, email: saved ? saved.email : prefilled.current, pageUrl: from || saved?.pageUrl || "" });
      navigate(pathname + search, { replace: true, state: { ...(navigation as object), content: undefined } });
    } else setDraft(saved ?? { content: "", email: prefilled.current, pageUrl: from });
  }, []);

  useEffect(() => {
    if (!shot) return;
    return () => URL.revokeObjectURL(shot.url);
  }, [shot]);

  const pick = (picked: File | null | undefined) => {
    if (!picked) return;
    const type = screenshotType(picked);
    if (!/^image\/(png|jpeg|webp)$/.test(type)) return setState({ kind: "error", message: "截图需要是 PNG、JPEG 或 WebP。" });
    const file = type === picked.type ? picked : new File([picked], picked.name, { type });
    if (file.size > MAX_IMAGE) return setState({ kind: "error", message: "截图原图不超过 5 MB。" });
    revision.current++;
    setShot({ file, url: URL.createObjectURL(file) });
    setState({ kind: "idle" });
  };

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith("image/"));
      if (file) pick(file);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (sending) return;
    if (draft.content.trim().length < 2) return setState({ kind: "error", message: "请写下反馈内容。" });
    const submitted = revision.current;
    const stored = savedVersion.current;
    setSending(true);
    setState({ kind: "idle" });
    try {
      const form = new FormData();
      form.set("content", draft.content);
      form.set("email", draft.email);
      form.set("pageUrl", feedbackPage(draft.pageUrl) ?? "");
      if (shot) form.set("screenshot", shot.file);
      const res = await fetch("/api/site/feedback", { method: "POST", body: form });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) return setState({ kind: "error", message: body.detail ?? "提交失败，请稍后再试。" });
      if (submitted !== revision.current) return setState({ kind: "updated", id: body.id });
      // A different tab or a fresh visit may already have written a new draft.
      if (!saveFailed && readRaw(KEYS.feedbackDraft) === stored) setSaveFailed(!writeDraft(null));
      setState({ kind: "done", id: body.id });
      setDraft({ content: "", email: prefilled.current, pageUrl: "" });
      setShot(null);
    } catch {
      setState({ kind: "error", message: "网络不太顺，反馈没有发送成功，请稍后重试。" });
    } finally {
      setSending(false);
    }
  };

  if (state.kind === "done") {
    return (
      <ReadingLayout>
        <div className="card px-6 py-14 text-center">
          <div className="anim-pop-in mx-auto flex size-14 items-center justify-center rounded-full bg-accent text-accent-contrast">
            <IconCheck size={26} />
          </div>
          <h1 className="mt-6 text-[22px] font-semibold text-ink">收到了，谢谢你</h1>
          <p className="mt-2 text-[14px] text-ink-3">我们会逐条看。留了邮箱的话，需要时我们会写信给你。</p>
          {saveFailed && <p role="alert" className="mt-2 text-sm text-hot">浏览器无法更新本机草稿。下次打开时，请勿重复提交。</p>}
          <p className="mt-2 text-[14px] text-ink-3">
            反馈编号 <span className="mono font-semibold text-ink">#{state.id}</span>，需要回复时我们会引用这个编号。
          </p>
          <Link to="/" className="mt-8 inline-flex h-10 items-center rounded-full bg-ink px-6 text-[14px] font-medium text-bg transition-opacity hover:opacity-90">
            回到精选
          </Link>
        </div>
      </ReadingLayout>
    );
  }

  const field = "w-full rounded-card bg-well text-ink outline-none ring-1 ring-inset ring-line-soft transition-[background-color,box-shadow] placeholder:text-ink-4 hover:ring-line-strong focus:bg-surface focus:shadow-[0_0_0_3px_var(--accent-soft)] focus:ring-accent";
  const label = "mb-2 block text-[13px] font-semibold text-ink";
  const contentLength = draft.content.trim().length;
  const canSend = contentLength >= 2 && !sending;
  return (
    <>
    <PhoneBar back={{ to: "/more", label: "我的" }} title="意见反馈" />
    <ReadingLayout aside={<FeedbackAside tips={guide?.tips ?? TIPS} />}>
      <header>
        <h1 data-page-title="" className="text-[24px] font-semibold leading-[1.3] text-ink">{guide?.title ?? "说说你的想法"}</h1>
        <p className="mt-2 text-[14.5px] leading-relaxed text-ink-3">{guide?.lead ?? SITE.feedbackLead}</p>
      </header>

      <form
        onSubmit={submit}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          pick(e.dataTransfer.files[0]);
        }}
        className={`card mt-6 overflow-hidden transition-shadow ${dragging ? "shadow-[0_0_0_3px_var(--accent-soft)] ring-1 ring-accent" : ""}`}
      >
        <div className="space-y-5 p-5 sm:p-6">
          {(draft.pageUrl || suggestedPage) && (
            <div className="flex flex-wrap items-center gap-x-3 text-[13px] text-ink-3">
              {draft.pageUrl && <>
                <span className="min-w-0 flex-1 break-all">关联页面 · {draft.pageUrl}</span>
                <button type="button" className="min-h-11 text-accent" aria-label="移除关联页面" onClick={() => edit({ ...draft, pageUrl: "" })}>移除</button>
              </>}
              {suggestedPage && suggestedPage !== draft.pageUrl && (
                <button type="button" className="min-h-11 break-all text-left text-accent" onClick={() => edit({ ...draft, pageUrl: suggestedPage })}>
                  {draft.pageUrl ? "改为关联" : "关联"} {suggestedPage}
                </button>
              )}
            </div>
          )}
          <div>
            <label htmlFor="fb-content" className={label}>
              想说点什么？
            </label>
            <div className="relative">
              <textarea
                id="fb-content"
                required
                rows={9}
                maxLength={MAX_TEXT}
                value={draft.content}
                onChange={(e) => edit({ ...draft, content: e.target.value })}
                placeholder={guide?.example ?? SITE.feedbackExample}
                className={`${field} block resize-y px-4 pb-8 pt-3.5 text-[16px] leading-relaxed sm:text-[14.5px]`}
              />
              <span className="mono pointer-events-none absolute bottom-3 right-4 text-[11px] text-ink-4">
                {draft.content.length} / {MAX_TEXT}
              </span>
            </div>
            {saveFailed && <p role="alert" className="mt-2 text-sm text-hot">本机无法保存草稿，离开前请先复制文字。</p>}
          </div>

          <div>
            <label htmlFor="fb-email" className={label}>
              邮箱 <span className="font-normal text-ink-4">（选填）</span>
            </label>
            <input id="fb-email" type="email" value={draft.email} onChange={(e) => edit({ ...draft, email: e.target.value })} placeholder={SITE.feedbackEmailHint} className={`${field} h-11 px-4 text-[16px] sm:text-[14.5px]`} />
          </div>

          <div>
            <span className={label}>
              截图 <span className="font-normal text-ink-4">（选填）</span>
            </span>
            {shot ? (
              <div className="anim-swap-in flex min-h-[88px] items-center gap-4 well rounded-card p-3">
                <img src={shot.url} alt="截图预览" className="h-16 w-24 shrink-0 rounded-control border border-line bg-surface object-cover" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium text-ink-2">{shot.file.name}</div>
                  <div className="mono mt-0.5 text-[11.5px] text-ink-4">{(shot.file.size / 1024 / 1024).toFixed(2)} MB</div>
                </div>
                <button type="button" aria-label="移除截图" onClick={() => { revision.current++; setShot(null); }} className="grid size-8 shrink-0 place-items-center rounded-full text-ink-4 transition-colors hover:bg-surface hover:text-ink">
                  <IconClose size={15} />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className={`group flex min-h-[88px] w-full items-center gap-3.5 rounded-card border border-dashed px-4 py-3.5 text-left transition-colors ${dragging ? "border-accent bg-accent-softer" : "border-line-strong hover:border-ink-4 hover:bg-bg-sunk/60"}`}
              >
                <span className="grid size-10 shrink-0 place-items-center well rounded-tile text-ink-3 transition-colors group-hover:text-accent">
                  <IconImage size={19} />
                </span>
                <span className="min-w-0">
                  <span className="block text-[13.5px] font-semibold text-ink-2">添加一张问题截图</span>
                  <span className="mt-0.5 block text-[12px] leading-relaxed text-ink-4">粘贴或拖到这里也可以 · 请先遮盖敏感信息；PNG、JPEG 或 WebP，原图不超过 5 MB</span>
                </span>
              </button>
            )}
            {/* Out of the Tab order: the button above opens it, and a focused box that is not on screen shows nothing. */}
            <input ref={fileRef} type="file" tabIndex={-1} accept="image/png,image/jpeg,image/webp" aria-label="添加截图" className="sr-only" onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ""; }} />
            {shot && <p className="mt-2 text-[13px] text-ink-3">截图仅保留在当前页面，离开后需要重新添加。</p>}
          </div>

          {state.kind === "updated" && <p role="status" className="text-sm text-ink-2">反馈 #{state.id} 已发送。之后的修改尚未发送，已保留在表单中。</p>}
          <Presence show={state.kind === "error"} kind="notice">
            <p role="alert" className="rounded-tile bg-hot-soft px-3.5 py-2.5 text-[13px] text-hot">
              {state.kind === "error" ? state.message : ""}
            </p>
          </Presence>
        </div>

        <div className="flex flex-col-reverse gap-4 border-t border-line-soft bg-bg-sunk/50 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6 dark:bg-bg-muted/30">
          <p className="text-[12px] leading-relaxed text-ink-4 sm:max-w-[400px]">
            请勿提交密钥、身份证件或与问题无关的敏感信息。提交即表示你知悉反馈内容、选填邮箱、页面信息和截图将按
            <Link viewTransition to="/privacy" className="text-accent underline decoration-accent/35 underline-offset-2 hover:decoration-accent">
              隐私说明
            </Link>
            处理。
          </p>
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1">
            <button
              type="submit"
              aria-busy={sending}
              disabled={!canSend}
              aria-describedby={contentLength === 1 ? "fb-min-length" : undefined}
              className="pressable relative inline-flex h-10 shrink-0 items-center justify-center gap-2 self-start rounded-full bg-accent px-6 text-[14px] font-medium text-accent-contrast transition-[background-color,opacity] hover:bg-accent-ink disabled:bg-line-strong disabled:text-ink-4 sm:self-auto"
            >
              {sending && <RingMark className="absolute size-4" spinning />}
              <span className={`transition-opacity ${sending ? "opacity-0" : ""}`}>发送反馈</span>
            </button>
            {contentLength === 1 && <p id="fb-min-length" className="text-[12px] text-ink-4">至少写 2 个字</p>}
          </div>
        </div>
      </form>
    </ReadingLayout>
    </>
  );
}
