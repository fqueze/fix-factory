import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyJsonDiff, jsonDiff } from "./json-diff.ts";

describe("jsonDiff", () => {
  it("gives the edits that make one value the other, leaving the first as it was", () => {
    const a = { x: 1, y: { z: [1, 2, 3], w: "s" }, gone: true, list: [{ k: 1 }, { k: 2 }], same: { deep: [1] } };
    const b = { x: 2, y: { z: [1, 5, 3], w: "s" }, list: [{ k: 1 }], same: { deep: [1] }, added: null };
    const copy = structuredClone(a);
    const edits = jsonDiff(a, b);
    assert.deepEqual(edits, [[["gone"]], [["x"], 2], [["y", "z", 1], 5], [["list"], [{ k: 1 }]], [["added"], null]]);
    const out = applyJsonDiff(a, JSON.parse(JSON.stringify(edits)));
    assert.deepEqual(out, b);
    assert.deepEqual(a, copy);
    assert.equal(out.same, a.same, "what didn't change is shared");
  });

  it("sets the whole value when its type changed, and nothing when equal", () => {
    assert.deepEqual(jsonDiff([1], { 0: 1 }), [[[], { 0: 1 }]]);
    assert.deepEqual(jsonDiff({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), []);
    assert.deepEqual(applyJsonDiff(1, [[[], 2]]), 2);
  });
});
