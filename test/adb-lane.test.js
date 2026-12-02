import { test } from "node:test";
import assert from "node:assert/strict";
import { schedule, inBackground, laneStats } from "../server/adb-lane.js";

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
const tick = () => new Promise((r) => setImmediate(r));

test("caps commands in flight per device", async () => {
  const serial = "10.0.0.1:5555";
  const gates = [deferred(), deferred(), deferred()];
  let running = 0, peak = 0;
  const jobs = gates.map((g) => schedule(serial, async () => {
    running++; peak = Math.max(peak, running);
    await g.promise;
    running--;
  }));
  await tick();
  assert.equal(laneStats(serial).active, 2);
  assert.equal(laneStats(serial).queued, 1);
  gates.forEach((g) => g.resolve());
  await Promise.all(jobs);
  assert.equal(peak, 2);
});

test("queued foreground work starts before queued background work", async () => {
  const serial = "10.0.0.2:5555";
  const hold = deferred();
  const order = [];
  const blockers = [schedule(serial, () => hold.promise), schedule(serial, () => hold.promise)];
  const bg = inBackground(() => schedule(serial, async () => order.push("mirror")));
  const fg = schedule(serial, async () => order.push("run"));
  await tick();
  assert.equal(laneStats(serial).queuedBackground, 1);
  hold.resolve();
  await Promise.all([...blockers, bg, fg]);
  assert.deepEqual(order, ["run", "mirror"]);
});

test("identical queued reads share one result; different keys do not", async () => {
  const serial = "10.0.0.3:5555";
  const hold = deferred();
  const blockers = [schedule(serial, () => hold.promise), schedule(serial, () => hold.promise)];
  let calls = 0;
  const read = () => schedule(serial, async () => ++calls, { key: "screencap" });
  const a = read(), b = read();
  const c = schedule(serial, async () => ++calls, { key: "other" });
  hold.resolve();
  await Promise.all(blockers);
  assert.equal(await a, await b);
  await c;
  assert.equal(calls, 2);
});

test("a failed command frees its slot", async () => {
  const serial = "10.0.0.4:5555";
  await assert.rejects(schedule(serial, async () => { throw new Error("closed"); }));
  assert.equal(await schedule(serial, async () => "ok"), "ok");
  await tick();
  assert.equal(laneStats(serial).active, 0);
});
