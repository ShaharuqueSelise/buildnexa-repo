import { BlocksApiError } from "@seliseblocks/client";
import { blocksClient } from "./client";

// Deployed Blocks Functions this app calls (Development environment).
// Source code lives in web/functions/<name>; deploy with `blocks logic function save/deploy`.
export const FUNCTIONS = {
  companyPeople: "effd3557-ae9d-42ca-bd5b-4f1460024bf9",
  projects: "369dbe7b-61a5-443a-8f19-0abe7f15e0c0",
  platform: "fcf68e44-aa63-4306-8429-551fce3d8467",
  rfis: "d19216d3-7925-4aa1-bff6-cae9853b0ab0",
  documents: "7aa5c9d4-5ce6-486a-8df3-87d42db341d3",
  photos: "17490b4f-03f8-4e97-91e5-c51401347723",
  drawings: "7c0a2741-b718-4e22-9143-4722044e442e",
  punch: "7781b02d-b33f-4d45-94e8-af4b04417c1a",
  dailyLogs: "c569204e-e924-4ea2-91fa-4e78829da33d",
  submittals: "f990373c-930a-49ab-a4b1-8901f7363c80",
  // Block B, part 1: the reports Function (PDF reports kept in Storage, send, open).
  reports: "9af211a9-0055-4758-91b7-c62175ac385f",
  // Blocks C/D, basic version: the budget (cost codes, lines, lock) and change orders.
  budget: "052996c3-8afc-4b26-b62f-5eb1311d6fb1",
  changeOrders: "9baf2d8c-4321-4ba6-9ed3-18ead914b143",
  // Inspections (Part 1, 2026-12-13): pass/fail/N/A walks from templates, sign off, re-inspection.
  inspections: "bfe53cbf-3a85-403f-9551-0ba5b3dbf1a2",
  // Meetings and tasks (Release 2, E1; docs/R2_MEETINGS_PLAN.md): minutes that become tasks.
  meetings: "c951ce1f-88f3-46ec-bc8f-11ab629b7b29" as string
} as const;

// Every Buildnexa Function answers { ok: true, ... } or { ok: false, code, error }.
export class FunctionRefused extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

// How long the app waits for a queued run. The run itself is capped at 45 s by Blocks, but on a busy
// day a run can sit in the Blocks queue for over a minute first (seen 2026-11-24: 55-70 s), and the
// SDK's default of 60 s then shows "still QUEUED" although the run finishes a moment later.
const QUEUE_WAIT_MS = 150_000;
const POLL_MS = 1000;
// Blocks sometimes answers a result poll with 404 "No run with that id and poll token", or a 503,
// for a run that exists and finishes fine (seen three times on 2026-12-01, on different API nodes).
// The SDK's own `call` gives up on the first such answer, so the screen showed an error for a save
// that had gone through. This loop keeps polling through those answers for a while before it gives up.
const NOT_FOUND_GRACE_MS = 20_000;
// A poll answer that is worth trying again: the run not found yet, a gateway or server hiccup, or
// no answer at all (a network blip; fetch throws a TypeError then).
const isTransientPollError = (error: unknown) =>
  error instanceof TypeError || (error instanceof BlocksApiError && (error.status === 404 || error.status === 408 || error.status === 429 || error.status >= 500));
const FINISHED = new Set(["SUCCEEDED", "FAILED", "TIMED_OUT", "CANCELLED", "RESOURCE_EXCEEDED", "OUTPUT_FAILED"]);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The handler's answer, whether the run answered at once or was queued and polled. */
async function runFunction(id: string, body: Record<string, unknown>): Promise<unknown> {
  const fns = blocksClient.logic.functions;
  const outcome = await fns.invoke(id, { method: "POST", body });
  if (outcome.kind === "answered") return unwrap(outcome.body);
  if (!outcome.pollToken) throw new FunctionRefused("FAILED", "Blocks accepted the request but gave no way to read its result. Please try again.");
  const deadline = Date.now() + QUEUE_WAIT_MS;
  let notFoundSince: number | undefined;
  for (;;) {
    let run;
    try {
      run = await fns.getResult(outcome.runId, outcome.pollToken);
      notFoundSince = undefined;
    } catch (error) {
      if (isTransientPollError(error)) {
        notFoundSince ??= Date.now();
        if (Date.now() - notFoundSince < NOT_FOUND_GRACE_MS && Date.now() + POLL_MS < deadline) {
          await sleep(POLL_MS);
          continue;
        }
        throw new FunctionRefused("RESULT_LOST", "Blocks lost track of this request's result. The change may have gone through: reload the page before trying again.");
      }
      throw error;
    }
    if (FINISHED.has(run.status)) {
      if (run.status !== "SUCCEEDED" && run.status !== "OUTPUT_FAILED") {
        throw new FunctionRefused(run.errorCode || "FAILED", run.errorMessage || `The server run ${run.status.toLowerCase().replace("_", " ")}. Please try again.`);
      }
      return unwrap(parseResult(run.result));
    }
    if (Date.now() + POLL_MS > deadline) {
      throw new FunctionRefused("STILL_RUNNING", "Blocks is still working on this. Reload the page in a moment; the change may have gone through.");
    }
    await sleep(POLL_MS);
  }
}

function parseResult(result: unknown): unknown {
  if (result === null || result === undefined || result === "") return undefined;
  if (typeof result !== "string") return result;
  try {
    return JSON.parse(result);
  } catch {
    return result;
  }
}

// A handler may answer in the HTTP shape { statusCode, headers, body }: the body is the value.
function unwrap(value: unknown): unknown {
  if (value && typeof value === "object" && !Array.isArray(value) && typeof (value as { statusCode?: unknown }).statusCode === "number") {
    const keys = Object.keys(value);
    if (keys.every((k) => k === "statusCode" || k === "headers" || k === "body")) {
      const v = value as { statusCode: number; body?: unknown };
      if (v.statusCode >= 400) throw new BlocksApiError(v.statusCode, "", v.body);
      return v.body;
    }
  }
  return value;
}

export async function callFunction<T>(id: string, body: Record<string, unknown>): Promise<T> {
  const result = (await runFunction(id, body)) as ({ ok: boolean; code?: string; error?: string } & T) | undefined;
  if (!result || result.ok !== true) {
    throw new FunctionRefused(result?.code ?? "FAILED", result?.error ?? "Something went wrong. Please try again.");
  }
  return result;
}
