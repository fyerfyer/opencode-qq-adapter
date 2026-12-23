export class KeyedMutexAbortedError extends Error {
  readonly key: string;

  constructor(key: string) {
    super(`Lock wait aborted for '${key}'`);
    this.name = "KeyedMutexAbortedError";
    this.key = key;
  }
}

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface Entry {
  locked: boolean;
  queue: Waiter[];
}

/**
 * In-memory per-key mutual exclusion with an abortable FIFO wait queue.
 *
 * A lock is only held by a live run; process exit naturally releases it.
 * There is no persistence, lease or recovery.
 */
export class KeyedMutex {
  readonly #entries = new Map<string, Entry>();

  get size(): number {
    return this.#entries.size;
  }

  locked(key: string): boolean {
    return this.#entries.get(key)?.locked === true;
  }

  async acquire(key: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted === true) {
      throw new KeyedMutexAbortedError(key);
    }
    const entry = this.#entry(key);
    if (!entry.locked) {
      entry.locked = true;
      return this.#releaser(key, entry);
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject };
      if (signal !== undefined) {
        waiter.signal = signal;
        waiter.onAbort = () => {
          const index = entry.queue.indexOf(waiter);
          if (index >= 0) entry.queue.splice(index, 1);
          if (!entry.locked && entry.queue.length === 0) {
            this.#entries.delete(key);
          }
          reject(new KeyedMutexAbortedError(key));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      entry.queue.push(waiter);
    });
  }

  async run<T>(key: string, signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
    const release = await this.acquire(key, signal);
    try {
      return await task();
    } finally {
      release();
    }
  }

  #entry(key: string): Entry {
    let entry = this.#entries.get(key);
    if (entry === undefined) {
      entry = { locked: false, queue: [] };
      this.#entries.set(key, entry);
    }
    return entry;
  }

  #releaser(key: string, entry: Entry): () => void {
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      const next = entry.queue.shift();
      if (next !== undefined) {
        if (next.signal !== undefined && next.onAbort !== undefined) {
          next.signal.removeEventListener("abort", next.onAbort);
        }
        next.resolve(this.#releaser(key, entry));
        return;
      }
      entry.locked = false;
      if (entry.queue.length === 0) {
        this.#entries.delete(key);
      }
    };
    return release;
  }
}
