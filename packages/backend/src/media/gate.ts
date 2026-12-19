// A queued task holds no slot until the previous task hands one over, even after failure.
export class ImageQueueFull extends Error {}

function slots(limit: number, maxWaiting = Infinity) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active < limit) active++;
    else {
      if (waiting.length >= maxWaiting) throw new ImageQueueFull();
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

// libvips uses native memory outside V8's heap. Eight jobs exceeded the container limit.
export const withImageSlot = slots(2);
// 64 simultaneous cold reads held up to 52 complete originals behind those two slots.
// Allow four more transfers to overlap conversion. Cache hits and duplicate reads never queue here.
// Accommodate the measured 64-request burst, with backpressure for a stalled upstream.
export const withColdImageSlot = slots(6, 64);
