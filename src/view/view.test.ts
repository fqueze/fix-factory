import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { FixtureStateSource } from "../server/state-source.ts";
import { summaryParts } from "./html/summary.ts";
import { testPlansPanel } from "./html/test-plans.ts";
import { rowParts } from "./html/rows.ts";
import { buildRequestModel, modelVersion } from "./model/request.ts";
import { overviewOrder } from "./model/summary.ts";
import type { ModelEnv } from "./model/env.ts";
import { readFileSync } from "node:fs";
import { renderRequest } from "../server/pages/request.ts";
import { needsExtras, rowFold } from "./html/bodies.ts";
import { patchExtras } from "./model/bodies.ts";
import { pushExtras } from "./model/pushes.ts";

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

describe("a stack's test plans", () => {
  it("are each patch's plan, what its revision has, and why it can't be sent now", () => {
    const r = structuredClone(source.getRequest("r-20261005-newtab")!);
    assert.deepEqual(buildRequestModel(r, env).testPlans, [], "no plan, no panel");
    r.patches["p-panel"].testPlan = "- Widened the race.";
    const [m] = buildRequestModel(r, env).testPlans;
    assert.deepEqual(m.entries.map((e) => [e.patch, e.text, e.waits]), [["p-panel", "- Widened the race.", undefined]]);
    r.patches["p-panel"].testPlanSent = { revision: 327083, text: "- Widened the race.", t: "2026-10-16T08:00:00.000Z" };
    const html = testPlansPanel(buildRequestModel(r, env).testPlans[0], { ...view, lazy: (_f, c) => c() }).value;
    assert.match(html, /^<details class="tp-panel" data-fold="test-plans-[^"]+" data-view="tp:r-20261005-newtab:[^"]+">/);
    assert.match(html, /disabled title="D327083 has it">/);
  });
});

describe("a request's rows", () => {
  it("are each item's and patch's icon and state line, by fold", () => {
    const { rows } = buildRequestModel(source.getRequest("r-20261013-tab-failures")!, env);
    const spinner = rows.rows["item-i-spinner"];
    assert.equal(spinner.cls, "run");
    assert.equal(spinner.tip, "The factory is working on it");
    assert.deepEqual(spinner.state.map((s) => s.t), ["status"]);
    const parts = rowParts("r-20261013-tab-failures", rows, Date.parse("2026-10-15T09:00:00Z"));
    assert.equal(parts["st:r-20261013-tab-failures:item-i-spinner"].value, '<span class="st run" title="The factory is working on it" data-view="st:r-20261013-tab-failures:item-i-spinner"></span>');
    assert.match(parts["state:r-20261013-tab-failures:item-i-spinner"].value, /^<span class="state" data-view="[^"]+"><span class="working">investigating · <span data-since="[^"]+">6 h<\/span><\/span><\/span>$/);
  });
});

describe("a row's fold", () => {
  const ctx = { ...env, ...view, interdiff: (p: { interdiffFile?: string }) => readFileSync(resolve(import.meta.dirname, "../../test/fixtures/server", p.interdiffFile!), "utf8") };
  it("renders in the browser as the server renders it", () => {
    let n = 0;
    for (const r of source.listRequests()) {
      const model = buildRequestModel(r, env);
      const { bodies, pushes } = model;
      const folds = new Set([...renderRequest(r, ctx, true).value.matchAll(/data-fold="((?:item|patch|fix|jobs|push)-[^"]+|jobs|finished-rest|declined-pushes)"/g)].map((m) => m[1]));
      for (const fold of folds) {
        const server = /<!--fold-->([^]*?)<!--\/fold-->/.exec(renderRequest(r, { ...ctx, onlyFold: fold }, true).value)?.[1];
        // A push waiting for you has its body in sight, not in a fold: rendered with its row.
        if (server === undefined && fold.startsWith("push-") && pushes[fold.slice(5)].waiting) continue;
        const p = /^(?:patch-([^/]+)|fix-[^/]+\/(.+))$/.exec(fold)?.slice(1).find((x) => x !== undefined);
        const extras = { patch: (id: string) => (needsExtras(bodies.patches[id]) ? patchExtras(r, bodies.patches[id], () => undefined, () => ctx.interdiff(r.patches[id])) : {}), push: (id: string) => pushExtras(r, pushes[id], {}) };
        assert.equal(rowFold(r.id, model, fold, { ...view, lazy: (_f, content) => content() }, extras)?.value.replace(/ data-view="[^"]*"/g, ""), server?.replace(/ data-view="[^"]*"/g, ""), `${r.id} ${fold} ${p ?? ""}`);
        n++;
      }
    }
    assert.ok(n > 40, `${n} folds`);
  });

  it("has an item's jobs, a patch's review comments with where their answers stand", () => {
    const { bodies } = buildRequestModel(source.getRequest("r-20261005-newtab")!, env);
    const p = Object.values(bodies.patches).find((x) => x.review?.comments.length)!;
    assert.ok(p.review!.comments.every((c) => typeof c.id === "number" && c.author));
    const i = Object.values(bodies.items).find((x) => x.jobs)!;
    assert.ok(i.jobs!.lines.every((j) => j.job && j.startedAt));
  });
});
