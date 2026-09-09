// Shared in-process mutex for serializing read-modify-write file operations.
// A file-backed store (flows, screens, number pools) loads a whole JSON file,
// mutates it in memory, and writes it back. Two callers racing that sequence —
// e.g. two browser tabs saving at once — can both read the same "before" state
// and each write back a version missing the other's change. withLock() chains
// callers so each read-modify-write runs to completion before the next starts.
export function createMutex() {
  let chain = Promise.resolve();
  return function withLock(fn) {
    const run = chain.then(fn, fn);
    chain = run.then(() => {}, () => {});
    return run;
  };
}
