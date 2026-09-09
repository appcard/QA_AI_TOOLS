import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseNodes, findNode, describeMiniScreen, MINI_ROOT_ID } from "../server/ui-tree.js";

describe("ui-tree", () => {
  it("tags mini vs main screens", async () => {
    const xml = await readFile(new URL("./fixtures/sample-ui.xml", import.meta.url), "utf8");
    const nodes = parseNodes(xml);
    assert.ok(nodes.some((n) => n.screen === "mini"));
    assert.ok(nodes.some((n) => n.screen === "main" && n.text === "3"));
    const mini = describeMiniScreen(nodes);
    assert.equal(mini.view, "Welcome");
  });

  it("prefers exact digit key over phone field containing the digit", async () => {
    const xml = await readFile(new URL("./fixtures/sample-ui.xml", import.meta.url), "utf8");
    const nodes = parseNodes(xml);
    const n = findNode(nodes, { by: "text", value: "3" });
    assert.ok(n);
    assert.equal(n.resourceId.endsWith("/key_3"), true);
    assert.notEqual(n.resourceId.endsWith("/phone_input"), true);
  });

  it("exports MINI_ROOT_ID", () => {
    assert.equal(MINI_ROOT_ID, "activity_main_mini_screen");
  });
});
