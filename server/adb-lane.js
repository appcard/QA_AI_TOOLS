// Per-device traffic control for adb over Wi-Fi.
//
// A terminal on a weak Wi-Fi link (measured: 40% packet loss to the unit while the
// router answered every ping) turns each adb command into seconds. The server used
// to make that worse by firing everything at once: the live mirror's screencaps,
// the 15 s health check, a logcat pull, and the run's own dumps and taps all
// competed for the same lossy socket, and a run step waited behind a mirror frame.
//
// This lane sits in front of every `adb -s <host:port>` command:
//   - at most N commands in flight per device (default 2), the rest queue;
//   - queued foreground work (a run, the element picker, a button the user
//     pressed) always starts before queued background work (mirror, health);
//   - identical read-only requests that are still waiting share one result, so
//     two screencaps queued together cost one transfer.
// USB serials pass straight through: a cable has bandwidth to spare.
import { AsyncLocalStorage } from "node:async_hooks";

const priorityStore = new AsyncLocalStorage();

/** Run `fn` with every adb command it issues marked as background traffic. */
export function inBackground(fn) {
  return priorityStore.run("bg", fn);
}

/** "bg" inside inBackground(), otherwise "fg". */
export const currentPriority = () => priorityStore.getStore() || "fg";

const lanes = new Map(); // serial -> { active, queue: [] }

function concurrency() {
  const n = parseInt(process.env.NTR_ADB_WIRELESS_CONCURRENCY || "2", 10);
  return n > 0 ? n : 2;
}

function laneFor(serial) {
  let lane = lanes.get(serial);
  if (!lane) lanes.set(serial, (lane = { active: 0, queue: [] }));
  return lane;
}

function pump(serial) {
  const lane = laneFor(serial);
  while (lane.active < concurrency() && lane.queue.length) {
    // Foreground first; FIFO within a priority.
    let idx = lane.queue.findIndex((j) => j.priority === "fg");
    if (idx < 0) idx = 0;
    const [job] = lane.queue.splice(idx, 1);
    lane.active++;
    Promise.resolve()
      .then(job.fn)
      .then(job.resolve, job.reject)
      .finally(() => {
        lane.active--;
        pump(serial);
      });
  }
}

/**
 * Schedule `fn` on the device's lane.
 * @param {string} serial
 * @param {() => Promise<any>} fn       the adb command itself
 * @param {object} [opts]
 * @param {string} [opts.key]           set for idempotent reads: a queued job with
 *                                      the same key is shared instead of re-run
 * @param {"fg"|"bg"} [opts.priority]   defaults to the caller's async context
 */
export function schedule(serial, fn, { key, priority = currentPriority() } = {}) {
  const lane = laneFor(serial);
  if (key) {
    const twin = lane.queue.find((j) => j.key === key);
    if (twin) {
      if (priority === "fg") twin.priority = "fg"; // a waiting run must not sit behind the mirror
      return twin.promise;
    }
  }
  const job = { fn, key, priority };
  job.promise = new Promise((resolve, reject) => Object.assign(job, { resolve, reject }));
  lane.queue.push(job);
  pump(serial);
  return job.promise;
}

/** Queue depth and in-flight count, for diagnostics. */
export function laneStats(serial) {
  const lane = lanes.get(serial);
  if (!lane) return { active: 0, queued: 0, queuedBackground: 0 };
  return {
    active: lane.active,
    queued: lane.queue.length,
    queuedBackground: lane.queue.filter((j) => j.priority === "bg").length,
  };
}
