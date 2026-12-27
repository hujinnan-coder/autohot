// How full the disk holding the data directory is. The worker's round judges it (alerts.ts);
// the back office shows the same reading (admin/runs.ts) without loading the whole round.
import { statfs } from "node:fs/promises";

export const DISK_USED_ALERT = 0.85;

/** How much of the disk holding `dir` is in use, in bytes; null where it cannot be read, or reads nonsense. */
export async function diskUse(dir: string, read: (dir: string) => Promise<{ blocks: number; bsize: number; bavail: number }> = statfs): Promise<{ used: number; total: number } | null> {
  try {
    const s = await read(dir);
    const block = Number(s.bsize), blocks = Number(s.blocks), avail = Number(s.bavail);
    if (!(Number.isFinite(block) && Number.isFinite(blocks) && Number.isFinite(avail) && block > 0 && blocks > 0 && avail >= 0 && avail <= blocks)) return null;
    // Space reserved for root is nobody's to write with: what is left for the site is bavail.
    return { used: (blocks - avail) * block, total: blocks * block };
  } catch {
    return null;
  }
}
