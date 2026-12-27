// 关注的品牌（主题 slug）存在浏览器的 localStorage 里：不登录、不上传。换设备或清除浏览器数据不会同步。
import { useSyncExternalStore } from "react";
import { readRaw, writeRaw } from "@aihot/web/lib/local-state";

const KEY = "autohot-following-topics";
/** 最多关注这么多个：每个都要请求一次品牌页。 */
export const FOLLOW_LIMIT = 20;

const EMPTY: readonly string[] = [];
let cache: { raw: string | null; list: readonly string[] } = { raw: null, list: EMPTY };
const listeners = new Set<() => void>();

function read(): readonly string[] {
  if (typeof window === "undefined") return EMPTY;
  const raw = readRaw(KEY);
  if (raw === cache.raw) return cache.list;
  let list: string[] = [];
  try {
    const parsed = JSON.parse(raw ?? "[]");
    if (Array.isArray(parsed)) list = [...new Set(parsed.filter((s): s is string => typeof s === "string" && /^[a-z0-9-]{1,60}$/.test(s)))].slice(0, FOLLOW_LIMIT);
  } catch {
    list = [];
  }
  cache = { raw, list };
  return list;
}

function write(next: string[]): boolean {
  if (!writeRaw(KEY, JSON.stringify(next))) return false;
  for (const l of listeners) l();
  return true;
}

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY) onChange();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onStorage);
  };
}

/** 关注的品牌，按关注先后排；服务端渲染时是空的。 */
export function useFollowing(): readonly string[] {
  return useSyncExternalStore(subscribe, read, () => EMPTY);
}

export function toggleFollow(slug: string): "followed" | "unfollowed" | "full" | "failed" {
  const list = read();
  if (list.includes(slug)) return write(list.filter((s) => s !== slug)) ? "unfollowed" : "failed";
  if (list.length >= FOLLOW_LIMIT) return "full";
  return write([...list, slug]) ? "followed" : "failed";
}
