import { Link, useLoaderData } from "react-router";
import type { ReaderPreview } from "@aihot/contracts/reader";
import { ABOUT, SITE } from "@aihot/site";
import { Wordmark } from "@aihot/site/brand/Logo.tsx";
import type { Screen } from "@aihot/web/components/shell/screens";
import { buttonClass } from "@aihot/web/components/ui/Controls";
import { apiGet, READER_WALL_ENABLED } from "@aihot/web/lib/api.server";
import { SampleCard, textLink } from "./components.tsx";

export { headers } from "./components.tsx";
export const handle: Screen = { name: "入座", standalone: true };

export function meta() {
  return [{ title: `${SITE.name} · ${SITE.tagline}` }, { name: "robots", content: "noindex, nofollow" }];
}

export async function loader({ request }: { request: Request }) {
  if (!READER_WALL_ENABLED) return { wall: false, samples: [] };
  const result = await apiGet<{ samples: ReaderPreview[] }>("/api/reader/landing-samples", { signal: request.signal }).catch(() => null);
  const samples = Array.isArray(result?.samples) ? result.samples.slice(0, 2) : [];
  return { wall: true, samples: samples.map(({ title, summary }) => ({ title, summary })) };
}

export default function JoinPage() {
  const { wall, samples } = useLoaderData<typeof loader>();
  return (
    <div className="mx-auto w-full max-w-2xl px-[var(--gutter-l)] pb-16 pt-12 lg:pt-20">
      <Wordmark size={28} className="text-ink" />
      <h1 data-page-title="" className="mt-10 text-[32px] font-semibold leading-tight text-ink lg:text-[40px]">{SITE.tagline}</h1>
      <p className="mt-4 max-w-lg text-[16px] leading-relaxed text-ink-2">同一件事的多篇报道放在一起，方便你对照原文。</p>
      <p className="mt-7 border-y border-line py-5 text-[14px] leading-relaxed text-ink-3">{ABOUT.steps.publish}</p>
      {samples.length > 0 && <div className="mt-8 grid gap-3 sm:grid-cols-2">{samples.map((sample, i) => <SampleCard key={i} {...sample} />)}</div>}
      {wall ? (
        <>
          <p className="mt-8 max-w-lg text-[14px] leading-relaxed text-ink-2">本站需登录阅读。还没有账号，可以用邀请码注册，或先提交申请。</p>
          <div className="mt-5 flex flex-wrap gap-2">
            <Link to="/register" className={buttonClass("primary", "lg")}>凭邀请码入座</Link>
            <Link to="/apply" className={buttonClass("secondary", "lg")}>申请入座</Link>
          </div>
          <p className="mt-6 text-[13px] text-ink-3">已有座位？<Link to="/login" className={textLink}>登录</Link></p>
        </>
      ) : <div className="mt-6"><Link to="/" className={buttonClass("primary", "lg")}>浏览精选</Link></div>}
    </div>
  );
}
