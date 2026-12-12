// A reader for one day, a visit within it and a page view: keyed hashes of what a request carries, under keys
// that change every day. Nothing kept can be turned back into an address, followed from one day to the next, or
// joined to a signed-in reader: the address itself is never written down.
import { createHmac, randomBytes } from "node:crypto";
import { credential } from "@aihot/backend/config";
import type { Agent } from "./classify.ts";

// What production starts with (config.ts assertProductionSecrets): what is good enough for a session is here.
const PLACEHOLDER = /^(changeme|placeholder|dummy|test|xxx+|your[-_ ].*|<.*>)$/i;
const keys = new Map<string, Buffer>();
let root: Buffer | null = null;

/** The site's session secret is the root; without a usable one each process makes its own. */
function rootKey(): Buffer {
  if (root) return root;
  const secret = credential("auth", "SESSION_SECRET");
  root = secret && secret.length >= 8 && !PLACEHOLDER.test(secret) ? Buffer.from(secret) : randomBytes(32);
  return root;
}

function dayKey(purpose: string, day: string): Buffer {
  const name = `${purpose}:${day}`;
  let key = keys.get(name);
  if (!key) {
    key = createHmac("sha256", rootKey()).update(name).digest();
    if (keys.size > 8) keys.clear();
    keys.set(name, key);
  }
  return key;
}

/** One reader for one day: 16 bytes of HMAC over the address and what the browser is, under that day's key. The
 *  browser is taken by kind (its engine, system, device and app), not by its whole name: an update in the night
 *  does not make a reader two. */
export function visitorId(ip: string, agent: Agent, day: string): Buffer {
  return createHmac("sha256", dayKey("visitor", day)).update(`${ip}\n${agent.browser}|${agent.os}|${agent.device}|${agent.app ?? ""}`).digest().subarray(0, 16);
}

/** One visit for one day, from the token the reader's tab carries: hashed the same way, so a visit cannot be read back. */
export function sessionId(token: string, day: string): Buffer {
  return createHmac("sha256", dayKey("visit", day)).update(token).digest().subarray(0, 16);
}

/** One page view for one day, from the id its page made up, as the text of a UUID: hashed like a visit, so the
 *  time spent on one page cannot be followed into another day. */
export function navId(id: string, day: string): string {
  const hex = createHmac("sha256", dayKey("page", day)).update(id).digest().subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** What the rate limit knows an address as: the same for the same address, never the address itself. */
export function addressKey(ip: string): string {
  return createHmac("sha256", rootKey()).update(`address:${ip}`).digest("hex");
}
