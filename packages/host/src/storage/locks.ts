/**
 * The subset of the Web Locks API the storage worker uses. Web Locks are shared by every
 * tab and worker of the host origin and are released when their holder goes away, which is
 * what makes them the cross-tab mutex of docs/design/03 §3.7.
 */
export interface LockOptions {
  mode?: "exclusive" | "shared";
  ifAvailable?: boolean;
  signal?: AbortSignal;
}

export interface LockManagerLike {
  request<T>(name: string, options: LockOptions, callback: (lock: { name: string } | null) => Promise<T> | T): Promise<T>;
}

export interface HeldLock {
  release(): void;
}

/**
 * Takes a lock and keeps it until `release()` is called. Resolves null when `ifAvailable`
 * is set and the lock is held elsewhere.
 */
export function acquire(locks: LockManagerLike, name: string, options: LockOptions = {}): Promise<HeldLock | null> {
  return new Promise<HeldLock | null>((resolve, reject) => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    locks
      .request(name, options, (lock) => {
        if (!lock) {
          resolve(null);
          return undefined;
        }
        resolve({ release });
        return held;
      })
      .catch(reject);
  });
}

/** Web Locks of the current context, or an in-memory manager where they are missing. */
export function defaultLocks(): LockManagerLike {
  const nav = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator;
  return nav?.locks ?? new MemoryLocks();
}

type Waiter = { mode: "exclusive" | "shared"; grant: () => void };

/**
 * An in-memory lock manager with the Web Locks semantics the storage needs (exclusive and
 * shared modes, ifAvailable, abort while waiting). Used where navigator.locks is missing and
 * in tests, where several engines share one instance to stand for several tabs.
 */
export class MemoryLocks implements LockManagerLike {
  readonly #held = new Map<string, { mode: "exclusive" | "shared"; count: number }>();
  readonly #queue = new Map<string, Waiter[]>();

  async request<T>(name: string, options: LockOptions, callback: (lock: { name: string } | null) => Promise<T> | T): Promise<T> {
    const mode = options.mode ?? "exclusive";
    if (options.ifAvailable && options.signal) throw new DOMException("ifAvailable and signal cannot be used together", "NotSupportedError");
    if (!this.#grantable(name, mode)) {
      if (options.ifAvailable) return callback(null);
      await new Promise<void>((resolve, reject) => {
        const waiter: Waiter = { mode, grant: resolve };
        const q = this.#queue.get(name) ?? [];
        q.push(waiter);
        this.#queue.set(name, q);
        options.signal?.addEventListener(
          "abort",
          () => {
            const list = this.#queue.get(name);
            const i = list?.indexOf(waiter) ?? -1;
            if (list && i >= 0) {
              list.splice(i, 1);
              reject(options.signal!.reason ?? new DOMException("aborted", "AbortError"));
            }
          },
          { once: true },
        );
      });
    } else {
      this.#take(name, mode);
    }
    try {
      return await callback({ name });
    } finally {
      this.#drop(name);
    }
  }

  /** Names currently held, for tests and diagnostics. */
  held(): string[] {
    return [...this.#held.keys()];
  }

  #grantable(name: string, mode: "exclusive" | "shared"): boolean {
    const h = this.#held.get(name);
    const waiting = (this.#queue.get(name)?.length ?? 0) > 0;
    if (!h) return !waiting;
    return mode === "shared" && h.mode === "shared" && !waiting;
  }

  #take(name: string, mode: "exclusive" | "shared"): void {
    const h = this.#held.get(name);
    if (h) h.count++;
    else this.#held.set(name, { mode, count: 1 });
  }

  #drop(name: string): void {
    const h = this.#held.get(name)!;
    if (--h.count > 0) return;
    this.#held.delete(name);
    const q = this.#queue.get(name);
    if (!q || q.length === 0) return;
    const first = q.shift()!;
    this.#take(name, first.mode);
    first.grant();
    if (first.mode === "shared") {
      while (q.length > 0 && q[0]!.mode === "shared") {
        const next = q.shift()!;
        this.#take(name, "shared");
        next.grant();
      }
    }
    if (q.length === 0) this.#queue.delete(name);
  }
}
