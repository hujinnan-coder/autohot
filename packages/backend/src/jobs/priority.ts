/**
 * Queue order (pg-boss serves higher priority first): live work before history, so a new source's
 * first import or a backfill never holds up today's news; discussion evidence waits behind reports
 * in the serial grouping queue, history behind both.
 */
export const PRIORITY = { live: 0, liveSignal: -1, history: -2 } as const;

/** A grouping job's place in that order, for repairs and regroups as for the first queueing. */
export function groupingPriority(a: { signal: boolean; historical: boolean }): number {
  return a.historical ? PRIORITY.history : a.signal ? PRIORITY.liveSignal : PRIORITY.live;
}
