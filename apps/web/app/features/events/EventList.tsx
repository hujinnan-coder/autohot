// The events of a list (a day of the story archive, a topic's events): each a link to its page, with when it
// was first reported, how many reports it has and the start of its digest.
import type { StoryListEntry } from "@aihot/contracts/site";
import { IntentLink } from "../../components/ui/IntentLink";
import { monthDayTime } from "../../lib/format";

export function EventList({ items }: { items: StoryListEntry[] }) {
  return (
    <ul>
      {items.map((e) => (
        <li key={e.publicId} className="border-t border-line">
          <IntentLink viewTransition to={`/story/${e.publicId}`} className="group block py-4">
            <span className="block text-[15px] font-bold leading-[1.55] text-ink transition-colors group-hover:text-accent">{e.title}</span>
            <span className="mt-1 block text-[12px] text-ink-4">
              <time dateTime={e.firstReportAt} className="num">{monthDayTime(e.firstReportAt)}</time>
              {` · `}
              <span className="num">{e.reportCount}</span> 篇报道
            </span>
            {e.digest && <span className="mt-1.5 block text-[13.5px] leading-relaxed text-ink-3">{e.digest}</span>}
          </IntentLink>
        </li>
      ))}
    </ul>
  );
}
