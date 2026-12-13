// libvips uses native memory outside V8's heap, and the number of concurrent jobs sets the peak.
// Two jobs peak at roughly twice the memory of one; eight exceeded the container limit.
// Two slots are ample for a few hundred images an hour.
const IMAGE_SLOTS = 2;
let active = 0;
const waiting: Array<() => void> = [];

export async function withImageSlot<T>(task: () => Promise<T>): Promise<T> {
  if (active < IMAGE_SLOTS) {
    active++;
  } else {
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  try {
    return await task();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}
