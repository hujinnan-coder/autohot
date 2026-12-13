import { SITE } from "@aihot/site";
import badge from "./police-badge.png";

/** The filing numbers mainland-China sites must show at the bottom of the page, each linked to its registry:
 *  the public-security number first, then the ICP number. `linked` off leaves the numbers as they are, with no way out. */
export function Filings({ className, badgeSize, linked = true }: { className: string; badgeSize: number; linked?: boolean }) {
  const registry = (href: string, rel: string) => (linked ? { href, target: "_blank", rel } : {});
  return (
    <>
      {SITE.psb && (
        // The registry's own markup: the badge before the number, linked to the record.
        <a
          {...registry(`https://beian.mps.gov.cn/#/query/webSearch?code=${SITE.psb.replace(/\D/g, "")}`, "noreferrer")}
          className={`inline-flex items-center gap-1 [text-autospace:no-autospace] ${className}`}
        >
          <img src={badge} alt="" width={badgeSize} height={Math.round((badgeSize * 40) / 36)} className="shrink-0" />
          {SITE.psb}
        </a>
      )}
      {SITE.icp && (
        <a {...registry("https://beian.miit.gov.cn/", "noopener noreferrer")} className={`[text-autospace:no-autospace] ${className}`}>
          {SITE.icp}
        </a>
      )}
    </>
  );
}
