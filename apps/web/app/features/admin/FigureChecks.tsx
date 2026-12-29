import type { AdminFigureIssue } from "@aihot/contracts/admin";
import { Badge } from "./ui";

export function FigureChecks({ issues }: { issues: AdminFigureIssue[] }) {
  return (
    <ul className="space-y-3 text-[13px] leading-relaxed">
      {issues.map((issue, i) => (
        <li key={i}>
          <div className="mb-1.5 flex flex-wrap items-center gap-2 text-ink-2">
            <Badge tone={issue.original ? "warn" : "muted"}>{issue.kind}</Badge>
            {issue.reason}
          </div>
          <dl className="grid gap-2 break-words sm:grid-cols-2">
            <div className="min-w-0 rounded-control bg-bg p-3">
              <dt className="mb-1 text-xs text-ink-3">站内{issue.field}</dt>
              <dd>{issue.copy}</dd>
            </div>
            <div className="min-w-0 rounded-control bg-bg p-3">
              <dt className="mb-1 text-xs text-ink-3">原文节选</dt>
              <dd>{issue.original ?? "原文文字中没有找到同类数字"}</dd>
            </div>
          </dl>
        </li>
      ))}
    </ul>
  );
}
