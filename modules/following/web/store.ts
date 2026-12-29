// 只在本机保存主题标识。目录中暂时找不到的品牌仍可恢复，但不占用有效名额。
import { useState, useSyncExternalStore } from "react";
import type { TopicsResponse } from "@aihot/contracts/site";

const KEY = "autohot-following-topics";
export const FOLLOW_LIMIT = 20;
const EMPTY: readonly string[] = [];
const validSlug = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9-]{1,60}$/.test(value);
let cache: { raw: string | null; list: readonly string[] | null } = { raw: null, list: EMPTY };
const listeners = new Set<() => void>();

function stored(): readonly string[] | null {
  if (typeof window === "undefined") return EMPTY;
  try {
    const raw = window.localStorage.getItem(KEY);
    if (raw === cache.raw) return cache.list;
    const parsed: unknown = JSON.parse(raw ?? "[]");
    const list = Array.isArray(parsed) && parsed.every(validSlug) ? [...new Set(parsed)] : null;
    cache = { raw, list };
    return list;
  } catch {
    // Do not replace an unreadable list on the next edit.
    return null;
  }
}

function write(next: string[]): boolean {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    return false;
  }
  for (const l of listeners) l();
  return true;
}

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY || e.key === null) onChange();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function useFollowing(): readonly string[] {
  return useSyncExternalStore(subscribe, () => stored() ?? EMPTY, () => EMPTY);
}

export async function companies(signal?: AbortSignal) {
  const response = await fetch("/api/site/topics", { signal });
  if (!response.ok) throw new Error("品牌名单暂时无法读取，请稍后重试。");
  const data: TopicsResponse = await response.json();
  return data.topics.filter(t => t.group === "company");
}

type Directory = { has: (slug: string) => boolean };
export const activeFollows = (list: readonly string[], directory: Directory) => list.filter(slug => directory.has(slug)).slice(0, FOLLOW_LIMIT);

const SAVE_ERROR = "关注未更改。浏览器存储已满或不可用，请检查后重试。";

// 大多数品牌页上，点关注只写本机。直到旧名单可能已满，才需要目录判断有效名额。
async function add(slugs: string[], directory?: Directory) {
  let list = stored();
  if (!list) throw new Error(SAVE_ERROR);
  if (!directory && list.length + slugs.length > FOLLOW_LIMIT) {
    directory = new Set((await companies()).map(t => t.slug));
    list = stored();
    if (!list) throw new Error(SAVE_ERROR);
  }
  let room = FOLLOW_LIMIT - (directory ? activeFollows(list, directory).length : list.length);
  const next = new Set(list);
  let skipped = 0;
  for (const slug of slugs) {
    if (next.has(slug)) continue;
    if (!directory || directory.has(slug)) {
      if (room === 0) { skipped++; continue; }
      room--;
    }
    next.add(slug);
  }
  const added = next.size - list.length;
  if (added && !write([...next])) throw new Error(SAVE_ERROR);
  return { added, skipped };
}

export async function toggleFollow(slug: string, directory?: Directory) {
  const list = stored();
  if (!list || !validSlug(slug)) return "failed";
  if (list.includes(slug)) return write(list.filter(s => s !== slug)) ? "unfollowed" : "failed";
  try {
    return (await add([slug], directory)).skipped ? "full" : "followed";
  } catch (error) {
    if (error instanceof Error && error.message === SAVE_ERROR) return "failed";
    throw error;
  }
}

export function useFollowAction(directory?: Directory) {
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  async function toggle(slug: string) {
    setMessage("");
    setPending(true);
    try {
      const result = await toggleFollow(slug, directory);
      if (result === "full") setMessage(`已关注 ${FOLLOW_LIMIT} 个品牌，取消一个后可继续添加。`);
      if (result === "failed") setMessage(SAVE_ERROR);
      return result;
    } catch {
      setMessage("品牌名单暂时无法读取，请稍后重试。");
    } finally {
      setPending(false);
    }
  }
  return { toggle, message, pending };
}

export const backup = {
  label: "品牌关注",
  read: stored,
  subscribe,
  async merge(values: unknown[]) {
    const slugs = values.filter(validSlug);
    const result = await add(slugs);
    return { added: result.added, skipped: result.skipped + values.length - slugs.length };
  },
};
