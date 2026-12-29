import type { ReactNode } from "react";
import { Link } from "react-router";
import type { ReaderPreview } from "@aihot/contracts/reader";
import { SITE } from "@aihot/site";
import { Wordmark } from "@aihot/site/brand/Logo.tsx";
import { buttonClass } from "@aihot/web/components/ui/Controls";
import { fullDateTime } from "@aihot/web/lib/format";
import { readRaw, writeRaw } from "@aihot/web/lib/local-state";

export const withReturn = (path: string, returnTo: string) => `${path}?${new URLSearchParams({ return: returnTo })}`;

// The browser can discard an expired cookie before the server sees it. The tab only keeps
// enough information to show the relogin message, and never uses it to grant access.
const SESSION_SEEN = "reader-accounts:session-seen";
export const readerSessionSeen = () => readRaw(SESSION_SEEN, "session") === "1";
export const noteReaderSession = (signedIn: boolean) => writeRaw(SESSION_SEEN, signedIn ? "1" : null, "session");

export function ReaderPage({ title, lead, children, footer }: { title: string; lead?: string; children?: ReactNode; footer?: ReactNode }) {
  return (
    <div className="mx-auto w-full max-w-lg px-[var(--gutter-l)] pb-16 pt-12 lg:pt-20">
      <Link to="/join" aria-label={SITE.name} className="inline-flex text-ink"><Wordmark size={26} /></Link>
      <header className="mb-6 mt-8">
        <h1 data-page-title="" className="text-[26px] font-semibold leading-tight text-ink">{title}</h1>
        {lead && <p className="mt-3 text-[14px] leading-relaxed text-ink-3">{lead}</p>}
      </header>
      {children}
      {footer && <div className="mt-6 text-[13px] leading-relaxed text-ink-3">{footer}</div>}
    </div>
  );
}

export function SharedPreview({ preview, returnTo }: { preview: ReaderPreview; returnTo: string }) {
  return (
    <ReaderPage title={preview.title}>
      <article className="card p-5 lg:p-6">
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-[12px] text-ink-3">
          <span>{preview.source}</span>
          <time dateTime={preview.published_at}>{fullDateTime(preview.published_at)}</time>
        </div>
        {preview.summary && <p className="mt-3 text-[15px] leading-relaxed text-ink-2">{preview.summary}</p>}
      </article>
      <p className="mt-6 text-[14px] leading-relaxed text-ink-3">这一条只给你看了标题和摘要，往下的部分，留给受邀的人。</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <Link to={withReturn("/login", returnTo)} className={buttonClass("primary", "lg")}>登录后继续阅读</Link>
        <Link to={withReturn("/register", returnTo)} className={buttonClass("secondary", "lg")}>凭邀请码入座</Link>
        <Link to={withReturn("/apply", returnTo)} className={buttonClass("secondary", "lg")}>申请入座</Link>
      </div>
    </ReaderPage>
  );
}
