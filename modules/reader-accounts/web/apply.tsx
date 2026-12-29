import { useState, type FormEvent } from "react";
import { useLoaderData, type LoaderFunctionArgs } from "react-router";
import type { Screen } from "@aihot/web/components/shell/screens";
import { buttonClass } from "@aihot/web/components/ui/Controls";
import { apiGet } from "@aihot/web/lib/api.server";
import { type ConsentVersions, EmailStep, errorCode, inputClass, Notice, PolicyLinks, ProfileFields, profileFrom, readerError, readerMeta, ReaderPage, readerRequest, ReferrerField, useProfileEmail, useReaderAction } from "./components.tsx";

export { headers } from "./components.tsx";
export const handle: Screen = { name: "留一张名片", standalone: true };
export const meta = () => readerMeta("留一张名片");

/** The versions of the formal pages the notice points to: the same read a registration records its consent from. */
export async function loader({ request }: LoaderFunctionArgs) {
  const { terms_version, privacy_version } = await apiGet<ConsentVersions>("/api/reader/session", {
    headers: { cookie: request.headers.get("cookie") ?? "" }, signal: request.signal,
  });
  return { versions: { terms_version, privacy_version } };
}

const successCopy = "已收到你的名片。通过后，我们会通过邮箱或微信联系你。";
const duplicateCopy = "这个邮箱的名片已经在案头了，不必再递一张。";

export default function ApplyPage() {
  const { versions } = useLoaderData<typeof loader>();
  const { identity, recheck, verify, reminder } = useProfileEmail();
  const [done, setDone] = useState(false);
  const { busy, message, run } = useReaderAction();
  // The formal pages come before anything is left here: the address first, then the card.
  const notice = <>提交前请先阅读<PolicyLinks versions={versions} />。</>;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(async () => {
      await readerRequest("/applications", "POST", { ...identity, ...profileFrom(form, true), reason: String(form.get("reason")).trim() });
      setDone(true);
    }, error => {
      if (errorCode(error) === "invalid_ticket") { recheck(true); return ""; }
      return errorCode(error) === "application_pending" ? duplicateCopy : readerError(error);
    });
  }
  if (done) return <ReaderPage title="留一张名片"><p role="status" className="card p-5 text-[15px] leading-relaxed text-ink-2">{successCopy}</p></ReaderPage>;
  return (
    <ReaderPage title="留一张名片" lead="说说你在汽车行业做什么、平常关注哪些动态，方便我们了解你的阅读需求。">
      {reminder}
      {!identity.ticket && <EmailStep application initialEmail={identity.email} notice={notice} complete={verify} />}
      {identity.email && (
        <form key={identity.email} hidden={!identity.ticket} method="post" onSubmit={submit} className="card space-y-4 p-5 lg:p-6">
          <ProfileFields application />
          <label className="block text-[13px] font-medium text-ink-2">
            申请理由
            <textarea name="reason" rows={4} required maxLength={2000} className={inputClass} placeholder="比如：在主机厂做产品规划，常盯智能座舱和出海节奏。" />
          </label>
          <ReferrerField />
          <Notice>{message}</Notice>
          <p className="text-[13px] leading-relaxed text-ink-3">{notice}</p>
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={busy} className={buttonClass("primary", "lg")}>提交名片</button>
            <button type="button" disabled={busy} className={buttonClass()} onClick={() => recheck()}>重新验证邮箱</button>
          </div>
        </form>
      )}
    </ReaderPage>
  );
}
