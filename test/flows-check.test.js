import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkFlows } from "../server/flows-check.js";

const run = (flows) => checkFlows(new Map(Object.entries(flows)));
const messages = (problems, level) => problems.filter((p) => !level || p.level === level).map((p) => `${p.flowId}: ${p.message}`);

describe("checkFlows", () => {
  it("passes a flow whose variables are declared, included or set by a step", () => {
    const problems = run({
      pos: {
        id: "pos",
        name: "Open the POS",
        target: "web",
        variables: [{ name: "guacUser", value: "user" }],
        screens: [{ name: "Login", steps: [{ type: "inputText", value: "{{guacUser}}" }] }],
      },
      sale: {
        id: "sale",
        name: "Sale",
        variables: [{ name: "item", value: "10003" }, { name: "phone", pool: "enroll-phones" }],
        screens: [
          { name: "Open the POS", includeFlow: "pos", steps: [] },
          { name: "Where", steps: [{ type: "checkDeviceBranch", saveAs: "lane" }] },
          { name: "Scan", steps: [{ type: "inputText", value: "{{item}} {{guacUser}} {{phone}} {{laneBranchId}}" }] },
        ],
      },
    });
    assert.deepEqual(messages(problems), []);
  });

  it("reports an include of a flow that does not exist", () => {
    const problems = run({
      sale: { id: "sale", name: "Sale", screens: [{ name: "Open the POS", includeFlow: "encor-v99", steps: [] }] },
    });
    assert.deepEqual(messages(problems, "error"), ['sale: screen "Open the POS" includes flow "encor-v99", which does not exist']);
  });

  it("reports a {{variable}} nobody declares or sets, once, with where it is first used", () => {
    const problems = run({
      sale: {
        id: "sale",
        name: "Sale",
        screens: [{ name: "Scan", steps: [{ type: "inputText", value: "{{itme}}" }, { type: "tapText", value: "{{itme}}" }] }],
      },
    });
    assert.deepEqual(messages(problems, "error"), [
      'sale: {{itme}} is used (screen "Scan" step 1) but no variable declares it and no step sets it',
    ]);
  });

  it("counts a screen's runIf as a use", () => {
    const problems = run({
      p: { id: "p", name: "P", screens: [{ name: "Code", runIf: "!provisionCode", steps: [{ type: "wait", ms: 1 }] }] },
    });
    assert.equal(messages(problems, "error").length, 1);
    assert.match(messages(problems, "error")[0], /\{\{provisionCode\}\} is used \(screen "Code" runIf\)/);
  });

  it("warns about a blank variable on a flow still waiting for its data, and fails an approved one", () => {
    const flow = (approved) => ({
      id: "f",
      name: "F",
      approved,
      variables: [{ name: "lid", value: "" }, { name: "phone", pool: "enroll-phones" }],
      screens: [{ name: "S", steps: [{ type: "inputText", value: "{{lid}}{{phone}}" }] }],
    });
    assert.deepEqual(messages(run({ f: flow(false) }), "warning"), ['f: variable "lid" has no value']);
    assert.deepEqual(messages(run({ f: flow(true) }), "error"), ['f: variable "lid" has no value']);
  });

  it("passes on the save-time validator's errors and a file name that doesn't match the id", () => {
    const problems = run({ a: { id: "b", name: "A", steps: [{ type: "hackThePlanet" }] } });
    const errs = messages(problems, "error");
    assert.ok(errs.some((e) => /unknown step type "hackThePlanet"/.test(e)));
    assert.ok(errs.includes('a: id "b" does not match the file name'));
  });
});
