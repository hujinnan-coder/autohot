import { useEffect, useState, type FormEvent, type InputHTMLAttributes, type ReactNode } from "react";
import { Link } from "react-router";
import { READER_PAGE_HEADERS, type ReaderPreview } from "@aihot/contracts/reader";
import { POLICY, SITE } from "@aihot/site";
import { Presence } from "@aihot/web/components/ui/Presence";
import { buttonClass } from "@aihot/web/components/ui/Controls";

export { noteReaderSession, readerSessionSeen, ReaderPage, withReturn } from "./shell.tsx";

export const headers = () => READER_PAGE_HEADERS;
export const readerMeta = (title: string) => [{ title: `${title} · ${SITE.name}` }, { name: "robots", content: "noindex, nofollow" }];
export const EXPIRED = "你有一阵没来了，为了账号安全，请重新登录。";
export const PENDING = "名片已收下，等待确认";
export const inputClass = "mt-2 min-h-11 w-full rounded-control border border-line-strong bg-surface px-3 py-2 text-[16px] text-ink outline-none focus:border-accent lg:text-[14px]";
export const textLink = "font-medium text-accent-ink underline underline-offset-4 dark:text-accent";

/** The versions of the two formal pages (/terms, /privacy): what a registration records its consent against. */
export interface ConsentVersions {
  terms_version: string;
  privacy_version: string;
}

/**
 * The formal pages, each with the version the reader is held to — read before leaving personal data, never a draft.
 * The links open beside the form, so what was typed is still there when the reader comes back.
 */
export function PolicyLinks({ versions }: { versions: ConsentVersions }) {
  return (
    <>
      <Link to="/privacy" target="_blank" rel="noopener noreferrer" className={textLink}>《隐私说明》</Link>（{versions.privacy_version} 版）
      {" 与 "}
      <Link to="/terms" target="_blank" rel="noopener noreferrer" className={textLink}>《{POLICY.terms.name}》</Link>（{versions.terms_version} 版）
    </>
  );
}

export function Field({ label, hint, ...input }: InputHTMLAttributes<HTMLInputElement> & { label: string; hint?: string }) {
  return (
    <label className="block text-[13px] font-medium text-ink-2">
      {label}
      {hint && <span className="ml-2 font-normal text-ink-3">{hint}</span>}
      <input {...input} className={inputClass} />
    </label>
  );
}

type CardProfile = { name: string; company: string; job_title: string; wechat: string; business_card_url: string | null };

export function ProfileFields({ profile, application = false }: { profile?: CardProfile; application?: boolean }) {
  return (
    <>
      <Field label="姓名" name="name" autoComplete="name" maxLength={100} defaultValue={profile?.name} required />
      <Field label="公司/机构" name="company" autoComplete="organization" maxLength={160} defaultValue={profile?.company} required />
      <Field label="职位" name="job_title" autoComplete="organization-title" maxLength={100} defaultValue={profile?.job_title} required />
      <Field label="微信号" hint={application ? "用于和你联系，不对外展示" : undefined} name="wechat" maxLength={100} defaultValue={profile?.wechat} required />
      {!application && <Field label="名片照片链接" hint="选填" name="business_card_url" type="url" maxLength={2048} defaultValue={profile?.business_card_url ?? ""} />}
    </>
  );
}

export function ReferrerField() {
  return <Field label="介绍人" hint="选填，有人推荐你吗？写下 TA 的名字" name="referrer" maxLength={160} />;
}

export function profileFrom(form: FormData, application = false) {
  const read = (field: string) => String(form.get(field) ?? "").trim();
  return {
    name: read("name"), company: read("company"), job_title: read("job_title"), wechat: read("wechat"),
    ...(form.has("referrer") ? { referrer: read("referrer") || null } : {}),
    ...(!application ? { business_card_url: read("business_card_url") || null } : {}),
  };
}

export class ReaderRequestError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

async function readerFetch(path: string, method: string, body?: object): Promise<Response> {
  const response = await fetch(`/api/reader${path}`, {
    method,
    cache: "no-store",
    ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => null) as { code?: string; detail?: string } | null;
    throw new ReaderRequestError(problem?.code ?? "", response.status < 500 ? problem?.detail ?? "暂时无法完成，请重试。" : "暂时无法完成，请重试。");
  }
  return response;
}

export async function readerRequest<T = void>(path: string, method = "GET", body?: object): Promise<T> {
  const response = await readerFetch(path, method, body);
  return response.status === 204 ? undefined as T : response.json() as Promise<T>;
}

export const readerError = (error: unknown) => error instanceof ReaderRequestError ? error.message : "暂时无法完成，请重试。";
export const errorCode = (error: unknown) => error instanceof ReaderRequestError ? error.code : null;

export function Notice({ children }: { children: ReactNode }) {
  return (
    <Presence show={!!children} kind="notice">
      <p role="alert" className="text-[13px] leading-relaxed text-hot">{children}</p>
    </Presence>
  );
}

export function useReaderAction() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function run(action: () => Promise<void>, onError: (error: unknown) => string = readerError) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      await action();
    } catch (error) {
      setMessage(onError(error));
    } finally {
      setBusy(false);
    }
  }
  return { busy, message, run };
}

/** Keep the profile form mounted under the verified mailbox's key during a recheck. */
export function useProfileEmail() {
  const [identity, setIdentity] = useState({ email: "", ticket: "" });
  const [expired, setExpired] = useState(false);
  function recheck(expired = false) {
    setExpired(expired);
    setIdentity({ email: identity.email, ticket: "" });
  }
  async function verify(address: string, code: string) {
    const email = address.trim().toLowerCase();
    const { ticket } = await readerRequest<{ ticket: string }>("/otp/verify", "POST", { email, code });
    setIdentity({ email, ticket });
  }
  const reminder = identity.email && !identity.ticket && (
    <p role="status" className="mb-4 text-sm leading-relaxed text-ink-2">
      {expired && "邮箱验证已过期。"}重新验证同一邮箱即可继续填写，换用其他邮箱会清空已填资料。
    </p>
  );
  return { identity, recheck, verify, reminder };
}

export function EmailStep({ complete, bound = false, application = false, button = "验证邮箱", initialEmail = "", errorMessage = readerError, notice }: {
  complete: (email: string, code: string) => Promise<void>;
  bound?: boolean;
  application?: boolean;
  button?: string;
  initialEmail?: string;
  errorMessage?: (error: unknown) => string;
  /** Read before the first submit (the application: the formal pages); placed above the buttons. */
  notice?: ReactNode;
}) {
  const [email, setEmail] = useState(initialEmail);
  const [challenge, setChallenge] = useState(0);
  const [resendByEmail, setResendByEmail] = useState<Record<string, number>>({});
  const [now, setNow] = useState(0);
  const sent = challenge > 0;
  const { busy, message, run } = useReaderAction();
  const emailKey = email.trim().toLowerCase();
  const resendAt = resendByEmail[emailKey] ?? 0;
  const seconds = Math.max(0, Math.ceil((resendAt - now) / 1000));
  const countdown = seconds ? `（${seconds} 秒）` : "";

  useEffect(() => {
    if (!seconds) return;
    const timer = window.setTimeout(() => setNow(Date.now()), 1000);
    return () => window.clearTimeout(timer);
  }, [now, seconds]);

  function send() {
    if (resendAt > Date.now()) return;
    return run(async () => {
      const response = await readerFetch("/otp/send", "POST", { email });
      const cooldown = Number(response.headers.get("X-OTP-Cooldown"));
      const receivedAt = Date.now();
      setNow(receivedAt);
      setResendByEmail(previous => ({ ...previous, [emailKey]: receivedAt + cooldown * 1000 }));
      setChallenge(value => value + 1);
    });
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const code = new FormData(event.currentTarget).get("code");
    if (!sent) void send();
    else void run(() => complete(email, String(code)), errorMessage);
  }

  return (
    <form method="post" aria-busy={busy} onSubmit={submit} className="card space-y-4 p-5 lg:p-6">
      <Field label="邮箱" hint={application ? "用来收验证码和回信" : undefined}
        name="email" type="email" autoComplete="email" autoCapitalize="none" maxLength={254}
        required value={email} onChange={event => { setEmail(event.target.value); setNow(Date.now()); }} readOnly={sent || busy} />
      {bound && <p className="text-[13px] text-ink-3">此邀请码绑定了邮箱</p>}
      {sent && <div className="anim-swap-in"><Field key={challenge} label="验证码" name="code" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required /></div>}
      <Notice>{message}</Notice>
      {notice && <div className="text-[13px] leading-relaxed text-ink-3">{notice}</div>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={buttonClass("primary", "lg")} disabled={busy || (!sent && seconds > 0)}>{sent ? button : `发送验证码${countdown}`}</button>
        {sent && (
          <>
            <button type="button" className={buttonClass()} disabled={busy || seconds > 0} onClick={() => void send()}>重新发送{countdown}</button>
            <button type="button" className={buttonClass()} disabled={busy} onClick={() => setChallenge(0)}>更换邮箱</button>
          </>
        )}
      </div>
    </form>
  );
}

export function SampleCard({ title, summary }: Pick<ReaderPreview, "title" | "summary">) {
  return (
    <article className="card p-5 lg:p-6">
      <h2 className="text-[16px] font-semibold leading-relaxed text-ink">{title}</h2>
      {summary && <p className="mt-2 text-[14px] leading-relaxed text-ink-3">{summary}</p>}
    </article>
  );
}
