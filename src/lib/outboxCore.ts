// The outbox's engine, with no imports so it can be tested in Node (tools/test-outbox.mjs).
// The app's single outbox, its React hook and the browser events are in outbox.ts.
//
// - Changes to one record (`target`) go one after another, in the order they were made; different
//   records go side by side.
// - No signal: the change waits and goes when the device is back online.
// - The server says no, or the line dropped mid-call: the change is marked "failed" with the reason,
//   and the changes after it on the same record wait. The person chooses Retry or Discard.

export type OutboxState = "waiting" | "sending" | "failed";

export type OutboxEntry<D = unknown> = {
  id: string;
  /** Changes with the same target are sent one after another. */
  target: string;
  /** What the entry belongs to (a project id), so a screen can pick its own. */
  scope: string;
  /** Shown in the outbox panel: the record ("PI-012 · Door frame"). */
  label: string;
  /** What kind of change, for the panel ("comment"): the app shows the words for "outbox.kind.<kind>". */
  kind?: string;
  state: OutboxState;
  /** The reason it failed, in words a person can read. */
  error?: string;
  /** The server's code for a refusal ("CONFLICT"), when it gave one. */
  code?: string;
  createdAt: number;
  /** The module's own description of the change, used to show it before it is saved. */
  data: D;
};

export type OutboxJob<R = unknown> = {
  send: () => Promise<R>;
  /** The server's answer, when it is saved. */
  onSaved?: (result: R) => void;
  /** Each time a send fails (also after a Retry). */
  onFailed?: (error: unknown) => void;
  /** The person discarded the change. */
  onDiscarded?: () => void;
};

export type OutboxOptions = {
  /** True when the server answered and said no (as opposed to the call not getting through). */
  isRefusal: (error: unknown) => boolean;
  /** The words shown for a failure. */
  describe: (error: unknown) => string;
  /** The server's code for a refusal, if it has one. */
  code?: (error: unknown) => string | undefined;
  /** False while the device has no signal. */
  online: () => boolean;
  newId: () => string;
};

type Waiter = { resolve: (value: unknown) => void; reject: (error: unknown) => void };

export function createOutbox(options: OutboxOptions) {
  let entries: OutboxEntry[] = [];
  const jobs = new Map<string, OutboxJob<unknown>>();
  const waiters = new Map<string, Waiter>();
  const listeners = new Set<() => void>();

  const emit = () => {
    entries = [...entries];
    for (const l of listeners) l();
  };
  const set = (id: string, change: Partial<OutboxEntry>) => {
    entries = entries.map((e) => (e.id === id ? { ...e, ...change } : e));
    emit();
  };
  const remove = (id: string) => {
    entries = entries.filter((e) => e.id !== id);
    jobs.delete(id);
    waiters.delete(id);
    emit();
  };
  const wait = <R>(id: string) => new Promise<R>((resolve, reject) => waiters.set(id, { resolve: resolve as (v: unknown) => void, reject }));

  /** Sends what can go now: the first entry of each target, unless it is sending or failed. */
  function pump() {
    if (!options.online()) return;
    const seen = new Set<string>();
    for (const e of entries) {
      if (seen.has(e.target)) continue;
      seen.add(e.target);
      if (e.state === "waiting") void sendOne(e.id);
    }
  }

  async function sendOne(id: string) {
    const job = jobs.get(id);
    if (!job) return;
    set(id, { state: "sending", error: undefined, code: undefined });
    try {
      const result = await job.send();
      try {
        job.onSaved?.(result);
      } finally {
        const w = waiters.get(id);
        remove(id);
        w?.resolve(result);
      }
    } catch (error) {
      if (!entries.some((e) => e.id === id)) return;
      // The device lost its signal before the call went out: it waits for the signal.
      if (!options.isRefusal(error) && !options.online()) {
        set(id, { state: "waiting" });
        return;
      }
      set(id, { state: "failed", error: options.describe(error), code: options.code?.(error) });
      job.onFailed?.(error);
      const w = waiters.get(id);
      waiters.delete(id);
      w?.reject(error);
    } finally {
      pump();
    }
  }

  return {
    /**
     * Puts a change in the outbox. `done` settles with the first outcome (saved, or failed);
     * a later Retry has its own promise.
     */
    enqueue<R, D>(entry: { target: string; scope: string; label: string; kind?: string; data: D; id?: string }, job: OutboxJob<R>): { id: string; done: Promise<R> } {
      const id = entry.id ?? options.newId();
      entries = [...entries, { id, target: entry.target, scope: entry.scope, label: entry.label, kind: entry.kind, data: entry.data, state: "waiting", createdAt: Date.now() }];
      jobs.set(id, job as OutboxJob<unknown>);
      const done = wait<R>(id);
      // Nobody has to listen: an unheard failure stays visible in the outbox.
      done.catch(() => undefined);
      emit();
      pump();
      return { id, done };
    },
    /** Sends a failed change again; resolves with the answer, or undefined if it failed again. */
    retry<R = unknown>(id: string): Promise<R | undefined> {
      const e = entries.find((x) => x.id === id);
      if (!e || e.state !== "failed") return Promise.resolve(undefined);
      const done = wait<R>(id);
      set(id, { state: "waiting", error: undefined, code: undefined });
      pump();
      return done.catch(() => undefined);
    },
    /** Drops a failed change (the screen goes back to what the server has). */
    discard(id: string) {
      const e = entries.find((x) => x.id === id);
      if (!e || e.state !== "failed") return;
      const job = jobs.get(id);
      remove(id);
      job?.onDiscarded?.();
      pump();
    },
    /** Call when the device is back online. */
    pump,
    entries: () => entries,
    subscribe(l: () => void) {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    }
  };
}

export type Outbox = ReturnType<typeof createOutbox>;
