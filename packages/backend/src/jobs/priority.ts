/**
 * Queue order (pg-boss serves higher priority first): a report the analysis selected, which only waits
 * for grouping before it can reach the front page, ahead of the rest of today's reports (the serial
 * queue works off a burst for the better part of an hour); discussion evidence waits behind reports,
 * and history (a new source's first import, a backfill) behind both, so neither holds up today's news.
 */
export const PRIORITY = { candidate: 1, live: 0, liveSignal: -1, history: -2 } as const;

/** A grouping job's place in that order, for repairs and regroups as for the first queueing. */
export function groupingPriority(a: { signal: boolean; historical: boolean; selected?: boolean }): number {
  return a.historical ? PRIORITY.history : a.signal ? PRIORITY.liveSignal : a.selected ? PRIORITY.candidate : PRIORITY.live;
}
