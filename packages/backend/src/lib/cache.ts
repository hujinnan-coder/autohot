// Reads shared within this process. `shared`: callers that overlap share one read and nothing is kept.
// `cached`: a value kept for a while. Readers get it straight away within `freshMs`; after that the old
// value is still returned while a single background read replaces it, so no reader waits for a refresh.
// Past `maxStaleMs` (or before the first read) callers wait for the read. Concurrent readers always
// share one read, made with the argument of the reader that starts it.
// `standby`: the last answer each read gave covers a later read that fails or is slow.

/**
 * Callers with the same key that arrive while its read is running wait for that read; nothing is kept
 * once it settles, so a finished or failed read is never reused.
 */
export function shared<K, T>(name: (key: K) => string, load: (key: K) => Promise<T>): (key: K) => Promise<T> {
  const pending = new Map<string, Promise<T>>();
  return (key) => {
    const id = name(key);
    let read = pending.get(id);
    if (!read) {
      read = load(key).finally(() => pending.delete(id));
      pending.set(id, read);
    }
    return read;
  };
}

export interface Cached<T, A = void> {
  get(arg: A): Promise<T>;
}

export function cached<T, A = void>(load: (arg: A) => Promise<T>, opts: { freshMs: number; maxStaleMs: number }): Cached<T, A> {
  let value: { at: number; data: T } | null = null;
  let pending: Promise<T> | null = null;

  const refresh = (arg: A): Promise<T> => {
    if (pending) return pending;
    pending = load(arg)
      .then((data) => {
        value = { at: Date.now(), data };
        return data;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  };

  return {
    get(arg) {
      const age = value ? Date.now() - value.at : Infinity;
      if (value && age < opts.freshMs) return Promise.resolve(value.data);
      if (value && age < opts.maxStaleMs) {
        // A failed background read keeps the old value; the next reader tries again.
        refresh(arg).catch(() => {});
        return Promise.resolve(value.data);
      }
      return refresh(arg);
    },
  };
}

/** One `cached` value per key, for at most `maxKeys` keys: the first key read is dropped first. */
export function cachedByKey<K, T>(name: (key: K) => string, load: (key: K) => Promise<T>, opts: { freshMs: number; maxStaleMs: number; maxKeys: number }): (key: K) => Promise<T> {
  const entries = new Map<string, Cached<T, K>>();
  return (key) => {
    const id = name(key);
    let entry = entries.get(id);
    if (!entry) {
      if (entries.size >= opts.maxKeys) entries.delete(entries.keys().next().value!);
      entries.set(id, (entry = cached(load, opts)));
    }
    return entry.get(key);
  };
}

/** A read's answer, and whether it is the previous one kept back for a read that failed or is slow. */
export interface Served<T> { value: T; stale: boolean }

/**
 * Each key's last answer stands in while its read fails or is slower than `waitMs`: for `maxAgeMs` the
 * caller gets it marked `stale` (and keeps it out of every cache) while the slow read goes on and replaces
 * it when it ends well. Every failed read is told to `onFailure`. Overlapping callers share one read
 * (`shared`), and one that gives nothing within `giveUpMs` counts as failed, so a hung read never holds
 * its key. Without an answer young enough the caller waits for the read and gets its result or its error.
 */
export function standby<K, T>(
  name: (key: K) => string,
  load: (key: K) => Promise<T>,
  opts: { maxKeys: number; waitMs: number; giveUpMs: number; maxAgeMs: number; onFailure: (error: unknown) => void },
): (key: K) => Promise<Served<T>> {
  const last = new Map<string, { at: number; value: T }>();
  const read = shared(name, (key: K) => {
    let guard: NodeJS.Timeout | undefined;
    const overdue = new Promise<never>((_, reject) => {
      guard = setTimeout(() => reject(new Error(`read gave nothing within ${opts.giveUpMs} ms`)), opts.giveUpMs);
    });
    return Promise.race([Promise.resolve().then(() => load(key)), overdue])
      .then((value) => {
        const at = Date.now();
        last.delete(name(key));
        for (const [id, kept] of last) {
          if (at - kept.at <= opts.maxAgeMs && last.size < opts.maxKeys) break;
          last.delete(id);
        }
        last.set(name(key), { at, value });
        return value;
      }, (error: unknown) => { opts.onFailure(error); throw error; })
      .finally(() => clearTimeout(guard));
  });

  return async (key) => {
    const kept = last.get(name(key));
    const young = kept && Date.now() - kept.at <= opts.maxAgeMs ? kept : null;
    if (kept && !young) last.delete(name(key));
    const started = read(key);
    if (!young) return { value: await started, stale: false };
    // `undefined` once the caller has waited long enough and the read is still running.
    let patience: NodeJS.Timeout | undefined;
    const running = new Promise<undefined>((resolve) => { patience = setTimeout(() => resolve(undefined), opts.waitMs); });
    const outcome: Promise<{ value: T } | { error: unknown } | undefined> = started.then((value) => ({ value }), (error: unknown) => ({ error }));
    const first = await Promise.race([outcome, running]).finally(() => clearTimeout(patience));
    if (first === undefined || "error" in first) return { value: young.value, stale: true };
    return { value: first.value, stale: false };
  };
}

/**
 * A public search that overlapping callers share (`shared`). A call that names its own clock (a replay, a
 * historical read) and any call `isSearch` rejects read on their own.
 */
export function sharedSearch<K, T>(name: (key: K) => string, load: (key: K, now: Date) => Promise<T>, isSearch: (key: K) => boolean): (key: K, now?: Date) => Promise<T> {
  const search = shared(name, (key: K) => load(key, new Date()));
  return (key, now) => (now || !isSearch(key) ? load(key, now ?? new Date()) : search(key));
}
