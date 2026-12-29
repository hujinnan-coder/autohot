// Channel-level health for SocialData. Repeated upstream failures (HTTP 5xx or transport errors)
// open a shared circuit: X searches and lookups pause for a while instead of spending the minute
// budget on requests that keep failing. After the open window one probe tries to close it.
import { randomUUID } from "node:crypto";
import { sql, type Db } from "../db.ts";
import { ProviderRejectedError } from "./receipts.ts";

const KEY = "provider.circuit.socialdata";
const FAILURE_WINDOW_MS = 10 * 60_000;
const FAILURE_LIMIT = 5;
const OPEN_MS = 30 * 60_000;
const REOPEN_MS = 60 * 60_000;
const PROBE_LEASE_MS = 120_000;

export type SocialCircuit = { failures: number; firstFailureAt: number; openUntil: number; probe: string | null; probeUntil: number };
const closed = (): SocialCircuit => ({ failures: 0, firstFailureAt: 0, openUntil: 0, probe: null, probeUntil: 0 });
export interface SocialPermit { probe: string | null }

export class SocialDataPausedError extends ProviderRejectedError {
  constructor() { super("socialdata paused after repeated upstream failures", 503, true); }
}

async function locked(tx: Db): Promise<SocialCircuit> {
  await tx`INSERT INTO settings (key, value, updated_by) VALUES (${KEY}, ${tx.json(closed())}, 'socialdata.circuit') ON CONFLICT DO NOTHING`;
  const [row] = await tx<{ value: SocialCircuit }[]>`SELECT value FROM settings WHERE key = ${KEY} FOR UPDATE`;
  return row!.value;
}

/** Called inside paidRequest's claim, before a paid attempt is recorded. */
export async function enterSocialCircuit(tx: Db): Promise<SocialPermit> {
  const state = await locked(tx);
  if (!state.openUntil) return { probe: null };
  const now = Date.now();
  if (state.openUntil > now || state.probeUntil > now) throw new SocialDataPausedError();
  state.probe = randomUUID();
  state.probeUntil = now + PROBE_LEASE_MS;
  await tx`UPDATE settings SET value = ${tx.json(state)}, updated_at = now() WHERE key = ${KEY}`;
  return { probe: state.probe };
}

/** Only an actual HTTP attempt reports provider health; a reused receipt cannot open or close it. */
export async function recordSocialHealth(permit: SocialPermit, unavailable: boolean): Promise<void> {
  await sql.begin(async tx => {
    const state = await locked(tx);
    const now = Date.now();
    if (state.openUntil) {
      // An attempt admitted before the circuit opened, or a superseded probe, cannot change it.
      if (!permit.probe || state.probe !== permit.probe) return;
      if (unavailable) {
        state.openUntil = now + REOPEN_MS;
        state.probe = null;
        state.probeUntil = 0;
      } else {
        Object.assign(state, closed());
      }
    } else {
      if (!unavailable) {
        if (!state.failures) return;
        Object.assign(state, closed());
      } else {
        if (!state.firstFailureAt || now - state.firstFailureAt > FAILURE_WINDOW_MS) {
          state.firstFailureAt = now;
          state.failures = 0;
        }
        state.failures++;
        if (state.failures >= FAILURE_LIMIT) state.openUntil = now + OPEN_MS;
      }
    }
    await tx`UPDATE settings SET value = ${tx.json(state)}, updated_at = now() WHERE key = ${KEY}`;
  });
}

/** How the scheduler should treat X reads: normal, paused, or one recovery probe allowed. */
export async function socialCircuitGate(now = Date.now()): Promise<"closed" | "blocked" | "probe"> {
  const [row] = await sql<{ value: SocialCircuit }[]>`SELECT value FROM settings WHERE key = ${KEY}`;
  if (!row?.value.openUntil) return "closed";
  if (row.value.openUntil > now || row.value.probeUntil > now) return "blocked";
  return "probe";
}
