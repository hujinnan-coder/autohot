import accountList from "../accounts.json" with { type: "json" };

type Tier = "fast" | "mid" | "eightHour" | "rest";

interface Account {
  uid: string;
  name: string;
  tier: Tier;
  /** Editorial metadata for a page without a matching Sina stream. */
  source?: { tier: string; tags: string[] };
  profile?: "sina";
  priority?: boolean;
  publishedAfter?: string;
}

const INTERVAL_MINUTES: Record<Tier, number> = { fast: 120, mid: 240, eightHour: 480, rest: 1440 };
export const TICK_MINUTES = 10;

export const accounts = new Map((accountList as Account[]).map(account => [`weibopage-${account.uid}`, account]));

export function tickTime(now: Date): Date {
  const slot = TICK_MINUTES * 60_000;
  return new Date(Math.floor(now.getTime() / slot) * slot);
}

export function nextDueAt(tier: Tier, tick: Date): Date {
  return new Date(tick.getTime() + INTERVAL_MINUTES[tier] * 60_000);
}

/** Give each tier an even spread of first reads over its interval. */
export function initialDueAccounts(now: Date): Array<{ sourceId: string; nextDueAt: Date }> {
  return Object.entries(INTERVAL_MINUTES).flatMap(([tier, interval]) => {
    const group = [...accounts].filter(([, account]) => account.tier === tier);
    return group.map(([sourceId], index) => ({
      sourceId,
      nextDueAt: new Date(now.getTime() + Math.floor(interval * index / group.length) * 60_000),
    }));
  });
}
