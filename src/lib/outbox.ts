// The app's outbox (Release 2 · A3 "instant saves", 17 Dec 2026).
//
// Every save is a Blocks Function call, and Blocks queues each call for 5-30 s before it runs. Everyday
// changes therefore go into this outbox: the screen shows them at once (each module lays its pending
// changes over the data it shows), and the outbox sends them in the background. The rules are in
// outboxCore.ts. The outbox lives while the app is open; closing the tab with anything in it asks first.
//
// Decisions with consequences (approve, sign off, void, lock, close) don't come here: they wait for the
// server's answer with a spinner, because the server can refuse them.

import { useSyncExternalStore } from "react";
import { FunctionRefused } from "./blocks/functions";
import { createOutbox } from "./outboxCore";
import type { OutboxEntry } from "./outboxCore";

export type { OutboxEntry, OutboxJob, OutboxState } from "./outboxCore";

export const newRequestId = () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

const outbox = createOutbox({
  isRefusal: (error) => error instanceof FunctionRefused,
  describe: (error) => (error instanceof FunctionRefused ? error.message : "NO_CONNECTION"),
  code: (error) => (error instanceof FunctionRefused ? error.code : undefined),
  online: () => (typeof navigator === "undefined" ? true : navigator.onLine !== false),
  newId: newRequestId
});

export const enqueue = outbox.enqueue;
export const retry = outbox.retry;
export const discard = outbox.discard;
export const outboxEntries = outbox.entries;

// The record changed on the server while this change was on its way (someone else saved it, or it
// moved to another state). The same change can never go through, so the screen offers Discard only:
// the person looks at the reloaded record and makes the change again.
const RECORD_CHANGED = new Set(["CONFLICT", "STATE_CHANGED", "CHANGED"]);
/** False for a failed change that sending again cannot save. */
export const canRetry = (e: OutboxEntry) => !RECORD_CHANGED.has(e.code ?? "");

/** All entries; screens filter by scope, target or data. */
export function useOutbox(): OutboxEntry[] {
  return useSyncExternalStore(outbox.subscribe, outbox.entries, outbox.entries);
}

if (typeof window !== "undefined") {
  window.addEventListener("online", () => outbox.pump());
  // Closing the app with changes not saved yet: the browser asks first.
  window.addEventListener("beforeunload", (e) => {
    if (outbox.entries().length) e.preventDefault();
  });
}
