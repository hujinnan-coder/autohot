import type { FastifyRequest } from "fastify";
import { MCP_TOOL_NAMES } from "@aihot/contracts/mcp";

const tools = new Map(Object.entries(MCP_TOOL_NAMES).map(([id, name]) => [name, id]));
type Execution = { tool: string; outcome: "unfinished" | "success" | "tool_error" | "exception" };
type Observation = ReturnType<typeof source> & { execution?: Execution };
const observations = new WeakMap<FastifyRequest, Observation>();

// Async tasks only inherit fixed labels and the existing logger. No request body or headers.
export function mcpContext(req: FastifyRequest) {
  const observation: Observation | undefined = req.headers.dnt === "1" || req.headers["sec-gpc"] === "1"
    ? undefined : source(req);
  if (observation) observations.set(req, observation);
  return { log: req.log, observation };
}

// The SDK has resolved the tool and accepted its arguments by the time the callback runs.
// Key by the actual request, never a caller-supplied RPC id (it may be missing or reused).
export function beginTool(observation: Observation | undefined, name: string): Execution {
  const state: Execution = { tool: tools.get(name) ?? "module", outcome: "unfinished" };
  if (observation) observation.execution = state;
  return state;
}

const channels = ["github", "pages", "glama", "mcptry"] as const;
type Channel = typeof channels[number];
function referrer(value: string | undefined): Channel | undefined {
  if (!value || value.length > 1024) return;
  try {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol)) return;
    const host = url.hostname.replace(/\.$/, "");
    if (host === "hujinnan-coder.github.io") return "pages";
    if (/(^|\.)github\.com$/.test(host)) return "github";
    if (/(^|\.)glama\.ai$/.test(host)) return "glama";
    if (/(^|\.)mcptry\.com$/.test(host)) return "mcptry";
  } catch { /* An invalid header is not evidence of a source. */ }
}

function source(req: FastifyRequest) {
  const ua = req.headers["user-agent"] ?? "";
  const query = req.query as { utm_source?: unknown } | undefined;
  const tag = channels.find(c => c === query?.utm_source);
  const ref = referrer(req.headers.referer);
  const agent = /^glama(?:[ /]|$)/i.test(ua) ? "glama" : /^mcptry(?:[ /]|$)/i.test(ua) ? "mcptry" : undefined;
  const candidate = ref ?? tag ?? agent;
  const conflict = (ref && tag && ref !== tag) || (agent && candidate !== agent);
  const channel = conflict ? "unknown" : candidate ?? "unknown";
  // The labels are unverified client signals. A directory client can also run tools.
  const signal = /^AutoHotReachAudit\//i.test(ua) ? "qa"
    : /^(?:kube-probe|AutoHotHealth|UptimeRobot|HealthChecker|ELB-HealthChecker)(?:[ /]|$)/i.test(ua) ? "probe"
    : conflict ? "conflict" : ref ? "referrer" : tag ? "tag" : agent ? "agent" : "unknown";
  return { channel, signal };
}

export function citationFragment(observation: Observation | undefined): string {
  if (!observation) return "";
  const { channel, signal } = observation;
  if (signal === "qa" || signal === "probe") return "";
  return channel === "unknown" ? "#via=mcp" : "#via=mcp-" + channel;
}

// One bounded category per HTTP response. The body only tells us what was requested.
export function mcpOperation(req: FastifyRequest): string {
  if (req.method === "GET" || req.method === "DELETE" || req.method === "OPTIONS") return req.method.toLowerCase();
  const body = req.body;
  if (req.method === "POST" && body && typeof body === "object" && !Array.isArray(body)
    && "jsonrpc" in body && body.jsonrpc === "2.0" && "method" in body) {
    switch (body.method) {
      case "ping": return "ping";
      case "initialize": return "initialize";
      case "notifications/initialized": return "initialized";
      case "tools/list": return "discover";
      case "tools/call": return "call";
    }
  }
  return "other";
}

export function mcpCounter(req: FastifyRequest, code: number, interrupted: boolean): string | undefined {
  const observation = observations.get(req);
  const done = observation?.execution;
  if (interrupted && !done) return;
  const op = done ? "call" : mcpOperation(req);
  const outcome = done?.outcome ?? (code >= 400 ? "http_error" : op === "call" ? "rejected" : "answered");
  const { channel, signal } = observation ?? source(req);
  return [op, outcome, done?.tool ?? "none", channel, signal].join(":");
}
