// The outbox (src/lib/outboxCore.ts): order per record, no signal, refusals, Retry, Discard.
// Run: node tools/test-outbox.mjs   (Node 23.6+ reads the .ts file directly)
import { createOutbox } from "../src/lib/outboxCore.ts";

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok ${name}`); } catch (e) { failed += 1; console.log(`  FAIL ${name}\n       ${e.message}`); }
}
const expect = (c, m) => { if (!c) throw new Error(m); };
const tick = () => new Promise((r) => setTimeout(r, 0));

class Refused extends Error { constructor(message, code) { super(message); this.code = code; } }
function make() {
  let n = 0;
  const net = { up: true };
  const box = createOutbox({
    isRefusal: (e) => e instanceof Refused,
    describe: (e) => (e instanceof Refused ? e.message : "NO_CONNECTION"),
    code: (e) => (e instanceof Refused ? e.code : undefined),
    online: () => net.up,
    newId: () => `e${++n}`
  });
  return { box, net };
}
/** A send the test finishes by hand. */
function gate() {
  let resolve, reject;
  const p = new Promise((a, b) => { resolve = a; reject = b; });
  return { p, resolve, reject };
}

console.log("outbox, local test");

await test("a change is sent at once and leaves the outbox when saved", async () => {
  const { box } = make();
  let saved;
  const { done } = box.enqueue({ target: "a", scope: "p", label: "A", data: 1 }, { send: async () => "ok", onSaved: (r) => { saved = r; } });
  expect(box.entries().length === 1, "listed while going");
  expect(await done === "ok", "answer");
  expect(saved === "ok", "onSaved");
  expect(box.entries().length === 0, "gone when saved");
});

await test("changes to one record go one after another, in order", async () => {
  const { box } = make();
  const order = [];
  const g1 = gate();
  box.enqueue({ target: "a", scope: "p", label: "1", data: 1 }, { send: () => { order.push("1 start"); return g1.p; } });
  box.enqueue({ target: "a", scope: "p", label: "2", data: 2 }, { send: async () => { order.push("2 start"); return 2; } });
  await tick();
  expect(order.join() === "1 start", `second waited: ${order}`);
  expect(box.entries()[1].state === "waiting", "second waiting");
  g1.resolve(1);
  await tick(); await tick();
  expect(order.join() === "1 start,2 start", `then second: ${order}`);
});

await test("different records go side by side", async () => {
  const { box } = make();
  const started = [];
  const g = gate();
  box.enqueue({ target: "a", scope: "p", label: "a", data: 0 }, { send: () => { started.push("a"); return g.p; } });
  box.enqueue({ target: "b", scope: "p", label: "b", data: 0 }, { send: () => { started.push("b"); return g.p; } });
  await tick();
  expect(started.join() === "a,b", `both started: ${started}`);
  g.resolve();
});

await test("a refusal marks it failed with the reason, and later changes on that record wait", async () => {
  const { box } = make();
  let second = 0;
  const first = box.enqueue({ target: "a", scope: "p", label: "1", data: 1 }, { send: async () => { throw new Refused("Someone changed it meanwhile."); } });
  box.enqueue({ target: "a", scope: "p", label: "2", data: 2 }, { send: async () => { second += 1; } });
  let rejected = false;
  await first.done.catch(() => { rejected = true; });
  await tick();
  expect(rejected, "done rejects");
  const [e1, e2] = box.entries();
  expect(e1.state === "failed" && e1.error === "Someone changed it meanwhile.", `failed with reason: ${e1.state} ${e1.error}`);
  expect(e2.state === "waiting" && second === 0, "second held");
});

await test("Discard drops the failed change and lets the next one go", async () => {
  const { box } = make();
  let second = 0;
  let discarded = 0;
  const first = box.enqueue({ target: "a", scope: "p", label: "1", data: 1 }, { send: async () => { throw new Refused("no"); }, onDiscarded: () => { discarded += 1; } });
  box.enqueue({ target: "a", scope: "p", label: "2", data: 2 }, { send: async () => { second += 1; } });
  await first.done.catch(() => undefined);
  box.discard(first.id);
  await tick(); await tick();
  expect(discarded === 1, "onDiscarded");
  expect(second === 1, "second sent");
  expect(box.entries().length === 0, "outbox empty");
});

await test("Retry sends a failed change again", async () => {
  const { box } = make();
  let tries = 0;
  const first = box.enqueue({ target: "a", scope: "p", label: "1", data: 1 }, { send: async () => { tries += 1; if (tries === 1) throw new Refused("busy"); return "saved"; } });
  await first.done.catch(() => undefined);
  const again = await box.retry(first.id);
  expect(again === "saved" && tries === 2, `retried: ${again} ${tries}`);
  expect(box.entries().length === 0, "gone after the retry");
});

await test("a refusal keeps the server's code, and a Retry clears it", async () => {
  const { box } = make();
  let tries = 0;
  const g = gate();
  const first = box.enqueue({ target: "a", scope: "p", label: "1", data: 1 }, { send: () => { tries += 1; if (tries === 1) throw new Refused("Someone changed it.", "CONFLICT"); return g.p; } });
  await first.done.catch(() => undefined);
  expect(box.entries()[0].code === "CONFLICT", `code kept: ${box.entries()[0].code}`);
  const again = box.retry(first.id);
  await tick();
  expect(box.entries()[0].state === "sending" && box.entries()[0].code === undefined, "code cleared while it goes again");
  g.resolve("saved");
  expect(await again === "saved", "saved on the retry");
});

await test("a dropped line has no code", async () => {
  const { box } = make();
  const e = box.enqueue({ target: "a", scope: "p", label: "1", data: 1 }, { send: async () => { throw new TypeError("Failed to fetch"); } });
  await e.done.catch(() => undefined);
  expect(box.entries()[0].state === "failed" && box.entries()[0].code === undefined, "no code");
});

await test("Discard and Retry do nothing to a change that hasn't failed", async () => {
  const { box } = make();
  const g = gate();
  const e = box.enqueue({ target: "a", scope: "p", label: "1", data: 1 }, { send: () => g.p });
  box.discard(e.id);
  expect(await box.retry(e.id) === undefined, "retry no-op");
  expect(box.entries().length === 1 && box.entries()[0].state === "sending", "still sending");
  g.resolve();
});

await test("no signal: it waits, then goes when the device is online again", async () => {
  const { box, net } = make();
  net.up = false;
  let sent = 0;
  box.enqueue({ target: "a", scope: "p", label: "1", data: 1 }, { send: async () => { sent += 1; } });
  await tick();
  expect(sent === 0 && box.entries()[0].state === "waiting", "held while offline");
  net.up = true;
  box.pump();
  await tick(); await tick();
  expect(sent === 1 && box.entries().length === 0, "sent when online");
});

await test("signal lost during the call (not a refusal): back to waiting, not failed", async () => {
  const { box, net } = make();
  let tries = 0;
  box.enqueue({ target: "a", scope: "p", label: "1", data: 1 }, { send: async () => { tries += 1; if (tries === 1) { net.up = false; throw new TypeError("Failed to fetch"); } return "ok"; } });
  await tick(); await tick();
  expect(box.entries()[0].state === "waiting", `waiting: ${box.entries()[0].state}`);
  net.up = true;
  box.pump();
  await tick(); await tick();
  expect(tries === 2 && box.entries().length === 0, "sent again once online");
});

await test("line dropped while still online: failed, with the no-connection reason", async () => {
  const { box } = make();
  const e = box.enqueue({ target: "a", scope: "p", label: "1", data: 1 }, { send: async () => { throw new TypeError("Failed to fetch"); } });
  await e.done.catch(() => undefined);
  expect(box.entries()[0].state === "failed" && box.entries()[0].error === "NO_CONNECTION", "failed NO_CONNECTION");
});

await test("listeners hear every change", async () => {
  const { box } = make();
  let heard = 0;
  const stop = box.subscribe(() => { heard += 1; });
  await box.enqueue({ target: "a", scope: "p", label: "1", data: 1 }, { send: async () => 1 }).done;
  stop();
  expect(heard >= 3, `heard ${heard} (added, sending, saved)`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
