import postgres from "postgres";
import { config } from "./config.ts";

// int8 and numeric come back as numbers: ids and scores in this schema stay far below 2^53.
const numberType = (oid: number) => ({
  to: oid,
  from: [oid],
  serialize: (value: unknown) => String(value),
  parse: (value: string) => Number(value),
});

const options = {
  // Keep connections through quiet minutes: a reconnect costs a SCRAM exchange on the next request.
  idle_timeout: 600,
  connect_timeout: 10,
  onnotice: () => {},
  // Prepared statements keep PostgreSQL's plan cache: planning a detail read took longer than running
  // it. Searches plan every execution instead (withCustomPlans). JIT compilation costs more than
  // these short queries ever run.
  connection: { jit: "off" },
  types: {
    int8: numberType(20),
    numeric: numberType(1700),
  },
};

export const sql = postgres(config.databaseUrl, { ...options, max: Number(process.env.DATABASE_POOL_MAX || 10) });

// A cached or standby homepage still has to check access when all ordinary connections
// are waiting on detail reads. This single connection opens only on the first such check.
export const timelineAccessSql = postgres(config.databaseUrl, { ...options, max: 1 });

export type Sql = typeof sql;
export type Tx = postgres.TransactionSql;
export type Db = Sql | Tx;

/**
 * Runs queries with plans made for their actual values. A cached generic plan cannot tell a
 * two-character search term (no usable trigram) from a longer one and would scan the whole trigram
 * index, so every search goes through here.
 */
export function withCustomPlans<T>(fn: (db: Tx) => Promise<T>): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`SET LOCAL plan_cache_mode = force_custom_plan`;
    // A pathological term keeps this transaction (and its row locks) open while it scans: one ran
    // fourteen minutes on 2026-12-20 morning and stalled every grouping write behind it. These are
    // second-level reads; the route answers a slow term with 503 instead of holding the site up.
    await tx`SET LOCAL statement_timeout = '15s'`;
    return fn(tx);
  }) as Promise<T>;
}

export async function closeDb(): Promise<void> {
  await Promise.all([sql.end({ timeout: 5 }), timelineAccessSql.end({ timeout: 5 })]);
}

/** First row of a query that always returns one (aggregates). */
export function one<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error("expected one row");
  return row;
}
