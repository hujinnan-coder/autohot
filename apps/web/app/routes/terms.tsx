import { POLICY, SITE } from "@aihot/site";
import copy from "@aihot/site/pages/terms.md?raw";
import { edgeTtl } from "../lib/api.server";
import { pageMeta } from "../lib/seo";
import { prepareCopy } from "../lib/site-copy";
import { CopyPage, LegalFooterLinks } from "../features/copy/CopyPage";
import type { Screen } from "../components/shell/screens";
import { webModules } from "../site-modules";

export const handle: Screen = { tab: "me" };

const TERMS = prepareCopy(copy);

export function headers() {
  return edgeTtl(300);
}

export function meta() {
  return pageMeta({ title: POLICY.terms.name, description: `了解 ${SITE.name} 网页、RSS、公开 API 与 MCP 的使用规则。查看站内标题、摘要与推荐理由的生成方式、原文版权归属和全文展示条件，了解来源方如何通过站内反馈渠道申请更正或下架内容。使用数据前可在此查阅个人阅读、组织内部参考、公开转载和批量再分发的相关要求，以及接口访问频率、免责声明和反馈渠道。`, path: "/terms", image: "/og/pages/terms.png" });
}

export default function TermsPage() {
  return (
    <CopyPage
      doc={TERMS.doc}
      rendered={TERMS.rendered}
      eyebrow={SITE.name}
      footer={
        <LegalFooterLinks
          links={[
            { to: "/privacy", label: "隐私说明" },
            ...webModules().flatMap((m) => m.termsLinks ?? []),
          ]}
          note={`${POLICY.terms.name} ${TERMS.doc.meta["版本"] ?? ""} · ${TERMS.doc.meta["生效日期"] ?? ""}`}
        />
      }
    />
  );
}
