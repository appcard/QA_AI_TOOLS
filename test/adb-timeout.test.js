// A killed adb still fires 'close', and that must not resolve a call that already
// timed out — otherwise the caller gets empty output instead of the timeout error.
// ADB_PATH points at node itself, and `-e <script>` is a command that just hangs.
import test from "node:test";
import assert from "node:assert";

process.env.ADB_PATH = process.execPath;
const { adbText } = await import("../server/adb.js");

test("a hanging adb command rejects rather than resolving empty", async () => {
  await assert.rejects(
    adbText(["-e", "setTimeout(() => {}, 9999)"], { timeout: 300 }),
    /timed out after 300ms/
  );
});
