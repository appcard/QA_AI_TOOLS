import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, copyFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const POOLS = path.join(ROOT, "flows", "_number-pools.json");
const BAK = path.join(__dirname, "fixtures", "_number-pools.bak.json");

describe("number-pools allocate", () => {
  before(async () => {
    await copyFile(POOLS, BAK);
  });
  after(async () => {
    await copyFile(BAK, POOLS);
  });

  it("hands out unique numbers under concurrent allocate", async () => {
    const pools = await import("../server/number-pools.js");
    // Use enroll-phones pool; restore after.
    const values = await Promise.all(
      Array.from({ length: 8 }, () => pools.allocate("enroll-phones"))
    );
    assert.equal(new Set(values).size, values.length, "duplicate numbers: " + values.join(","));
  });
});
