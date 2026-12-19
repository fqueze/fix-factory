import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { FixtureStateSource } from "../server/state-source.ts";
import { summaryParts } from "./html/summary.ts";
import { buildRequestModel, modelVersion } from "./model/request.ts";
import { overviewOrder } from "./model/summary.ts";
import type { ModelEnv } from "./model/env.ts";

const source = new FixtureStateSource(resolve(import.meta.dirname, "../../test/fixtures/server"));
const env: ModelEnv = { maxAgents: 10 };
const view = { now: Date.parse("2026-10-15T09:00:00Z"), profilerOrigin: "http://localhost:4242", baseUrl: "http://factory:4300" };

describe("a request's summary", () => {
  it("is its line's data: name, progress, what its jobs do, its cost", () => {
    const { summary } = buildRequestModel(source.getRequest("r-20261010-xpcshell-cwd")!, env);
    assert.equal(summary.name, "xpcshell tests writing to the test directory");
    assert.equal(summary.section, "active");
    assert.equal(summary.needs, true);
    assert.deepEqual([summary.progress["needs you"], summary.progress.working, summary.progress["to review"]], [4, 1, 4]);
    assert.equal(summary.summary, "try: 291 failures, 12 groups");
    assert.equal(summary.cost, 6.4);
  });

  it("renders as the request's line, a part per span", () => {
    const parts = summaryParts(buildRequestModel(source.getRequest("r-20260930-errorsummary")!, env).summary, view);
    assert.deepEqual(Object.keys(parts), ["rname", "rsum", "rline", "rright"].map((p) => `${p}:r-20260930-errorsummary`));
    assert.equal(
      parts["rsum:r-20260930-errorsummary"].value,
      '<span class="rsum" data-view="rsum:r-20260930-errorsummary"><span class="rprog"><span class="pbar" title="1 landed"><span class="landed" style="flex-grow:1"></span></span><span class="landed">1 landed</span></span></span>',
    );
  });

  it("has a version that changes with its model only", () => {
    const r = source.getRequest("r-20261010-xpcshell-cwd")!;
    const a = modelVersion(buildRequestModel(r, env));
    assert.equal(modelVersion(buildRequestModel(r, env)), a);
    assert.notEqual(modelVersion(buildRequestModel({ ...r, title: "Another" }, env)), a);
  });

  it("lists the requests by section, in the overview's order", () => {
    const order = overviewOrder(source.listRequests());
    assert.ok(order.active.includes("r-20261010-xpcshell-cwd"));
    assert.ok(order.finished.includes("r-20260930-errorsummary"));
  });
});
