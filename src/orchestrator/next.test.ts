// One test per step transition of docs/MVP.md, plus the rules of docs/ORCHESTRATOR.md.
import { BRANCH_MOVED, canRetry } from "../state/flags.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { InvalidReport } from "./handlers.ts";
import { commandEffects } from "./commands.ts";
import { landingState } from "../state/landing.ts";
import type { Command } from "../types.ts";
import type { JobPlan } from "./plan.ts";
import type { EventInput } from "../state/events.ts";
import { afterTheirDeps, commitsOf, itemWorktrees, keptOrder, LOST_TOGETHER, pendingDebugPush, resumeAuthorPlan, similarMessages, stackId } from "./next.ts";
import { config, HOUR, ID, Scenario, sha } from "./testkit.ts";
import { shortHash } from "./plan.ts";
import { needsMetaBug, sameBugDraft } from "../state/meta-bug.ts";
import { foldEvents, folder } from "../state/fold.ts";
import { buildView, viewBuilder } from "./view.ts";

const none = { verdict: "none", quote: "no bug", feedback: [] };
const ok = { verdict: "ok", findings: [], feedback: [] };
const bugDraft = { product: "Core", component: "XPCOM", summary: "s", description: "d" };
const lintOk = { ok: true, violations: [] };
const fixed = (commits: string[], extra = {}) => ({ state: "fix verified locally", summary: "fixed", cause: "c", verification: "v", commits, landsAfter: [], feedback: [], ...extra });
const imported = (s: string, title: string, files: string[], bug: number | null = null) => [{ sha: s, title, bug, reviewers: [], files, insertions: 1, deletions: 0, testOnly: true }];
const table = (rows: unknown[] = [], unparsed: unknown[] = []) => ({ rev: "abc", pushId: 1, project: "try", complete: true, pending: 0, configs: [], rows, unparsed });
const failure = (test: string, message: string) => ({ test, config: "linux/opt-xpcshell", message, taskIds: ["T1"], count: 1 });
const group = (key: string, test: string, message: string, rate = 1) => ({ key, message, tests: [test], configs: ["linux/opt-xpcshell"], ratePerWeek: rate, taskIds: ["T1"] });
// The key of the latest job whose key starts with prefix (order and reorder keys end with a hash of the order's input).
const keyOf = (sc: Scenario, prefix: string) => sc.view().jobs.findLast((j) => j.purpose.key.startsWith(prefix))!.purpose.key;

// The textual deps the landing order finds again on the stack (none), then the job ordering it for landing.
function landingOrderKey(sc: Scenario, which: (j: { end?: unknown; purpose: { key: string } }) => boolean = () => true, last = false): string {
  for (let k; (k = sc.view().jobs.find((j) => !j.end && /^deps:[^:]+:landing:/.test(j.purpose.key))?.purpose.key); ) {
    sc.complete(k, { output: [] });
    sc.settle();
  }
  const ord = (j: { end?: unknown; purpose: { key: string } }) => j.purpose.key.startsWith("order-landable:") && which(j);
  return (last ? sc.view().jobs.findLast(ord) : sc.view().jobs.find(ord))!.purpose.key;
}

// A try-push request whose initial push has finished.
function tryPushFinished(): Scenario {
  const sc = new Scenario("try-push", { rev: "abc" });
  sc.step();
  sc.settle();
  sc.complete("watch:initial", { output: "" });
  sc.add({ type: "try-finished", request: ID, push: "initial", result: "failures", summary: "2 failures" });
  return sc;
}

// The work list of tryPushFinished, with these groups.
function workList(groups: ReturnType<typeof group>[]): Scenario {
  const sc = tryPushFinished();
  sc.step();
  sc.complete("try-table:initial:final", { output: table() });
  sc.complete("collect:initial:final", { output: groups.map((g) => failure(g.tests[0], g.message)) });
  sc.step();
  sc.complete("cluster:initial:final", { output: { groups, singles: [] } });
  if (groups.length > 1) {
    sc.step();
    sc.complete("merge:initial:final", { report: { groups: groups.map((g) => ({ message: g.message, tests: g.tests, configs: g.configs, from: [g.key], reason: "unchanged" })), feedback: [] } });
  }
  sc.settle();
  return sc;
}

describe("failures the request says not to fix", () => {
  const TIMEOUT = "This test exceeded the timeout threshold. It should be rewritten or split up. Test ran for <n>s";
  it("make no item, single or not", () => {
    const sc = tryPushFinished();
    sc.add({ type: "config-set", request: ID, config: { ignoreFailures: ["this test exceeded  the timeout threshold"] } });
    sc.step();
    sc.complete("try-table:initial:final", { output: table() });
    sc.complete("collect:initial:final", { output: [failure("a/test_a.js", TIMEOUT), failure("b/test_b.js", "boom")] });
    sc.step();
    sc.complete("cluster:initial:final", { output: { groups: [], singles: [group("ka", "a/test_a.js", TIMEOUT), group("kb", "b/test_b.js", "boom")] } });
    sc.settle();
    assert.deepEqual(Object.values(sc.state().items).map((i) => i.group.tests[0]), ["b/test_b.js"]);
  });
  it("close the items already made for them, before their author starts", () => {
    const sc = workList([group("ka", "a/test_a.js", TIMEOUT)]);
    sc.add({ type: "config-set", request: ID, config: { ...sc.state().config, ignoreFailures: ["This test exceeded the timeout threshold"] } });
    sc.settle();
    const item = Object.values(sc.state().items)[0];
    assert.deepEqual([item.state, item.detail], ["left as-is", "The request says not to fix this failure"]);
    assert.ok(!sc.view().jobs.some((j) => j.item === item.id && j.purpose.what === "author"));
  });
});

describe("tests the request leaves out", () => {
  it("make no item, a group keeping its other tests", () => {
    const sc = tryPushFinished();
    sc.add({ type: "config-set", request: ID, config: { excludePaths: ["a/sub/"] } });
    sc.step();
    sc.complete("try-table:initial:final", { output: table() });
    sc.complete("collect:initial:final", { output: [failure("a/sub/test_x.js", "boom"), failure("a/test_a.js", "bang"), failure("b/test_b.js", "bang")] });
    sc.step();
    sc.complete("cluster:initial:final", { output: { groups: [], singles: [group("kx", "a/sub/test_x.js", "boom"), { ...group("ka", "a/test_a.js", "bang"), tests: ["a/test_a.js", "a/sub/test_y.js"] }] } });
    sc.settle();
    assert.deepEqual(Object.values(sc.state().items).map((i) => i.group.tests), [["a/test_a.js"]]);
  });
  it("close the items already made for them before their author starts, with what they asked you", () => {
    const sc = workList([group("ka", "a/sub/test_a.js", "boom")]);
    const item = Object.values(sc.state().items)[0];
    sc.add({ type: "needs-user", request: ID, key: `take-it:${item.id}`, action: "Someone else may be fixing test_a.js", detail: "", item: item.id });
    sc.add({ type: "config-set", request: ID, config: { ...sc.state().config, excludePaths: ["a/sub"] } });
    sc.settle();
    const after = sc.state().items[item.id];
    assert.deepEqual([after.state, after.detail], ["left as-is", "The request leaves its tests out"]);
    assert.ok(!sc.open().includes(`take-it:${item.id}`));
  });
});

// An item through prior art to its investigate-and-fix run.
function investigating(sc: Scenario, item: string): void {
  sc.settle();
  sc.complete(`prior-art:${item}`, { output: { bugs: [] } });
  sc.settle();
  sc.complete(`prior-art-verdict:${item}`, { report: none });
  sc.settle();
  sc.complete(`wt:${item}`, { output: { name: `${ID}-${item}`, path: `/wt/${ID}-${item}`, branch: `${ID}-${item}` } });
  sc.settle();
}

// The author reports a fix; import, lint and review all pass.
function reviewed(sc: Scenario, item: string, commit: string, test: string, opts: { title?: string; bug?: number | null; report?: object; newReviewLeft?: boolean } = {}): void {
  // A fix has a bug of its own: the one its title gives, or else one to file.
  sc.complete(`author:${item}:initial`, { report: fixed([commit], opts.bug ? opts.report : { bugDraft: { ...bugDraft, summary: `Fix ${test}` }, ...opts.report }) });
  sc.settle();
  const author = sc.view().byKey.get(`author:${item}:initial`)![0].job;
  sc.complete(`import:${author}`, { output: imported(commit, opts.title ?? `Bug XXXXXXX - Fix ${test}, r=smaug.`, [test], opts.bug ?? null) });
  sc.settle();
  const patch = `p-${item.slice(2)}`;
  sc.complete(`msg:${patch}:${commit}`, { output: "Bug XXXXXXX - Fix\n\nBody.\n" });
  sc.settle();
  sc.complete(`lint:${patch}:${commit}`, { output: lintOk });
  if (sc.view().byKey.has(`lint-bug:${author}`)) sc.complete(`lint-bug:${author}`, { output: lintOk });
  sc.settle();
  sc.complete(`review:${patch}:${author}`, { report: ok });
  sc.settle();
  if (!opts.newReviewLeft) newPatchesReviewed(sc);
}

const noStackFindings = { findings: [], addDeps: [], removeDeps: [], feedback: [] };

// A review of new patches before they go on top of a submitted stack, finding nothing.
function newPatchesReviewed(sc: Scenario): void {
  for (const j of sc.view().jobs.filter((j) => !j.end && j.purpose.key.startsWith("review-new:"))) sc.complete(j.purpose.key, { report: noStackFindings });
  sc.settle();
}

describe("similarMessages", () => {
  it("is true when 3/4 of the smaller message's words are shared, ignoring the harness's wording", () => {
    const bf = "Waiting for * entry is in BFCache";
    assert.ok(similarMessages(bf, "Waiting for example.org entry is in BFCache"));
    assert.ok(similarMessages(`Uncaught exception in test - ${bf} - timed out after 50 tries.`, "Waiting for example.org entry is in BFCache"));
    assert.ok(!similarMessages(bf, "Waiting for workers to respond"));
    assert.ok(!similarMessages(bf, "sw-error: registration failed"));
  });

  it("is false when either message has no word", () => {
    assert.ok(!similarMessages("", ""));
    assert.ok(!similarMessages("* 12", "* 12"));
    assert.ok(!similarMessages("", "Waiting for workers"));
  });
});

describe("1. request", () => {
  const routed = (fields: object) => ({ config: { folders: [], tests: [], platforms: [], constraints: [] }, questions: [], feedback: [], ...fields });

  it("routes text from the main box: a try push gets its kind, revision and title, as a request of its own named by its title", () => {
    const sc = new Scenario("unrouted", { text: "fix the failures of try push abcdef123456" });
    sc.activeRequests = [{ id: "r-20261014-other", summary: "Flakiness burndown of dom/base/test (step: work list)" }];
    assert.deepEqual(sc.step(), ["route"]);
    const plan = sc.plan("route");
    assert.equal(plan.name, "route-request");
    const requestsFile = `/state/requests/${ID}/data/requests.txt`;
    assert.deepEqual(plan.agent?.vars, { text: "fix the failures of try push abcdef123456", requestsFile });
    assert.deepEqual(plan.files, [{ path: requestsFile, content: "r-20261014-other  Flakiness burndown of dom/base/test (step: work list)\n" }]);
    assert.deepEqual(plan.purpose.requests, ["r-20261014-other"]);
    assert.deepEqual(sc.step(), []);
    assert.throws(() => sc.complete("route", { report: routed({ kind: "try-push", rev: "abcdef123456" }) }), /needs a title/);
    const job = sc.complete("route", { report: routed({ kind: "try-push", rev: "abcdef123456", title: "xpcshell: try abcdef12 failures", questions: ["which platforms?"] }) });
    assert.deepEqual(sc.commands, [
      {
        id: `new-${job}`,
        cmd: "tell-factory",
        text: "fix the failures of try push abcdef123456",
        routed: { from: ID, title: "xpcshell: try abcdef12 failures", kind: "try-push", rev: "abcdef123456", config: { folders: [], tests: [], platforms: [], constraints: [], questions: ["which platforms?"] } },
      },
    ]);
  });

  it("a try push whose patches its fixes need is pushed with them: tryWith, its revision", () => {
    const sc = new Scenario("unrouted", { text: "fix what the repeat jobs of try push abcdef123456 find" });
    sc.step();
    sc.complete("route", { report: routed({ kind: "try-push", rev: "abcdef123456", title: "repeat failures", config: { folders: [], tests: [], platforms: [], constraints: [], withPushCommits: true } }) });
    assert.equal((sc.commands[0] as { routed: { config: { tryWith?: string } } }).routed.config.tryWith, "abcdef123456");
  });

  it("routes anything else to a plan, with neither folder nor revision", () => {
    const sc = new Scenario("unrouted", { text: "Fix the harness issues listed in /home/me/issues.md" });
    sc.step();
    sc.complete("route", { report: routed({ kind: "plan", title: "xpcshell harness issues" }) });
    assert.deepEqual((sc.commands[0] as { routed: object }).routed, { from: ID, title: "xpcshell harness issues", kind: "plan", config: { folders: [], tests: [], platforms: [], constraints: [] } });
  });

  it("a routed try push goes to the work list with its push", () => {
    const sc = new Scenario("try-push", { rev: "abcdef123456", text: "fix the failures of try push abcdef123456" });
    assert.deepEqual(sc.settle(), ["watch:initial"]);
    const s = sc.state();
    assert.equal(s.step, "work list");
    assert.equal(s.pushes.initial.rev, "abcdef123456");
    assert.equal(sc.plan("watch:initial").kind, "try-watch");
    assert.deepEqual(sc.plan("watch:initial").cli, { tool: "try.ts", args: ["watch", "abcdef123456"] });
  });

  it("routes a burndown to the first signal", () => {
    const sc = new Scenario("burndown", { folder: "dom/base/test", text: "burn down dom/base/test" });
    sc.step();
    const s = sc.state();
    assert.deepEqual([s.kind, s.folder, s.step], ["burndown", "dom/base/test", "first signal"]);
  });

  it("forwards text about an existing request to recover on it, and closes the new one", () => {
    const sc = new Scenario("unrouted", { text: "Lando was down, re-push" });
    sc.activeRequests = [{ id: "r-20261014-other", summary: "s" }];
    sc.step();
    const job = sc.complete("route", { report: { existing: "r-20261014-other", feedback: [] } });
    assert.deepEqual(sc.commands, [{ id: `forward-${job}`, cmd: "tell-factory", request: "r-20261014-other", text: "Lando was down, re-push" }]);
    const s = sc.state();
    assert.equal(s.step, "done");
    assert.equal(s.forwardedTo, "r-20261014-other");
    assert.deepEqual(sc.step(), []);
  });

  it("refuses a route to a request it wasn't given, or without a folder or revision", () => {
    const sc = new Scenario("unrouted", { text: "x" });
    sc.step();
    assert.throws(() => sc.complete("route", { report: { existing: "r-nope", feedback: [] } }), /not one of the active requests/);
    assert.throws(() => sc.complete("route", { report: routed({ kind: "burndown" }) }), /needs a folder/);
    assert.throws(() => sc.complete("route", { report: { feedback: [] } }), /neither existing nor kind/);
    for (const folder of ["/etc", "dom/../../x", ".."]) assert.throws(() => sc.complete("route", { report: routed({ kind: "burndown", folder }) }), /folder/, folder);
    for (const rev of ["abc", "main", "g".repeat(12), "a".repeat(41)]) assert.throws(() => sc.complete("route", { report: routed({ kind: "try-push", rev }) }), /revision/, rev);
  });

  it("when route-request fails twice, asks you to rephrase it in the main box, and the request stays open", () => {
    const sc = new Scenario("unrouted", { text: "hmm" });
    sc.step();
    sc.complete("route", { error: "no result line" });
    sc.step();
    const job = sc.complete("route", { error: "no result line" });
    sc.step();
    const s = sc.state();
    assert.equal(s.step, "request");
    assert.deepEqual(s.needsUser.map((n) => [n.key, n.action]), [[`failed:${job}`, "The factory couldn't tell what this is: rephrase it in the main box"]]);
    assert.deepEqual(sc.step(), []);
  });
});

describe("2. first signal", () => {
  const ann = (condition: string, kind = "skip-if") => ({ manifest: "dom/base/test/mochitest.toml", test: "test_a.html", kind, condition, line: 3, commit: null, bug: { id: 123, summary: "Skip test_a.html", status: "RESOLVED", resolution: "FIXED", firstComment: "fails" }, commentBugs: [] as { id: number }[] });

  function burndown(): Scenario {
    const sc = new Scenario("burndown", { folder: "dom/base/test" });
    sc.step();
    sc.settle();
    return sc;
  }

  function signalWorktree(sc: Scenario): void {
    sc.complete("wt:signal", { output: { name: `${ID}-signal`, path: `/wt/${ID}-signal`, branch: `${ID}-signal` } });
    assert.deepEqual(sc.settle(), ["annotations"]);
  }

  it("a job that failed twice asks you; once it succeeds (run again by you), what it asked is gone", () => {
    const sc = burndown();
    const plan = sc.plan("wt:signal");
    sc.complete("wt:signal", { exitCode: 1, error: "boom" });
    sc.settle();
    sc.complete("wt:signal", { exitCode: 1, error: "boom" });
    sc.settle();
    assert.equal(sc.open().filter((k) => k.startsWith("failed:")).length, 1);
    sc.startJob({ ...plan, purpose: { ...plan.purpose } });
    sc.complete("wt:signal", { output: { name: `${ID}-signal`, path: `/wt/${ID}-signal`, branch: `${ID}-signal` } });
    sc.settle();
    assert.deepEqual(sc.open().filter((k) => k.startsWith("failed:")), []);
  });

  it("a script that failed twice runs once more after a change to what it runs, not again without another", () => {
    const sc = burndown();
    for (let n = 0; n < 2; n++) {
      sc.complete("wt:signal", { exitCode: 1, error: "boom" });
      sc.settle();
    }
    const [first] = sc.open().filter((k) => k.startsWith("failed:"));
    assert.ok(first);
    // A change to the factory, but not to what it runs: nothing happens.
    sc.scriptChangedAt = sc.now - 3_600_000;
    sc.settle();
    assert.deepEqual(sc.open().filter((k) => k.startsWith("failed:")), [first]);
    // A fix to its script: run once more, its ⚑ gone.
    sc.now += 60_000;
    sc.scriptChangedAt = sc.now;
    sc.now += 60_000;
    sc.settle();
    assert.deepEqual(sc.open().filter((k) => k.startsWith("failed:")), []);
    sc.complete("wt:signal", { exitCode: 1, error: "boom again" });
    sc.settle();
    const again = sc.open().filter((k) => k.startsWith("failed:"));
    assert.equal(again.length, 1, "failing with the fix, it asks you again");
    assert.notEqual(again[0], first);
  });

  it("a job lost with the other jobs at a restart runs again without counting, up to 3 times", () => {
    const sc = burndown();
    for (let n = 0; n < 4; n++) {
      sc.complete("wt:signal", { exitCode: 1, error: `${LOST_TOGETHER} (12): no process and no exit.json` });
      sc.settle();
      assert.equal(sc.open().filter((k) => k.startsWith("failed:")).length, 0, `run ${n + 2} started`);
    }
    sc.complete("wt:signal", { exitCode: 1, error: "boom" });
    sc.settle();
    assert.equal(sc.open().filter((k) => k.startsWith("failed:")).length, 1, "then counted");
  });

  it("lists the skips, classifies each, writes the annotation patches, reviews the run-if and plans the un-skip push", () => {
    const sc = burndown();
    // The folder's failures on central from the start: they need no push.
    assert.deepEqual(sc.view().jobs.filter((j) => !j.end && !j.purpose.key.startsWith("test-plan:")).map((j) => j.purpose.key), ["wt:signal", "collect:folder:folder"]);
    signalWorktree(sc);
    // Listed in the worktree, not in your checkout: it may be days behind.
    assert.deepEqual(sc.plan("annotations").cli?.args, ["list", "dom/base/test", "--repo", `/wt/${ID}-signal`]);
    assert.equal(sc.plan("annotations").cwd, `/wt/${ID}-signal`);
    sc.complete("annotations", { output: [ann("os == 'mac'"), ann("debug", "fail-if"), ann("tsan")] });
    assert.deepEqual(sc.settle().sort(), ["classify:0", "classify:2"]);
    assert.equal(sc.plan("classify:0").name, "classify-annotation");
    assert.deepEqual(sc.plan("classify:0").agent?.vars, {
      annotation: "skip-if = os == 'mac'",
      manifest: "dom/base/test/mochitest.toml [test_a.html]",
      worktree: `/wt/${ID}-signal`,
      commit: "not found",
      bug: "bug 123 (RESOLVED FIXED, “Skip test_a.html”), whose first comment is: fails",
    });
    assert.equal(sc.plan("classify:0").cwd, `/wt/${ID}-signal`);
    sc.complete("classify:0", { report: { kind: "scoping", reason: "no mac", feedback: [] } });
    sc.complete("classify:2", { report: { kind: "flakiness", reason: "races", feedback: [] } });
    assert.deepEqual(sc.settle(), ["author:i-annotations:initial"]);
    const author = sc.plan("author:i-annotations:initial");
    assert.equal(author.name, "write-annotation-patches");
    assert.equal(author.cwd, `/wt/${ID}-signal`);
    const annotations = JSON.parse(author.files![0].content);
    assert.deepEqual(annotations.map((a: { kind: string }) => a.kind), ["scoping", "flakiness"]);
    assert.equal(sc.state().items["i-annotations"].state, "investigating");

    // The run-if commit goes through import, lint and critical review like any fix; the un-skip push doesn't wait.
    sc.complete("author:i-annotations:initial", { report: { runIf: sha("1"), debug: sha("2"), summary: "done", feedback: [] } });
    const authorJob = sc.view().byKey.get("author:i-annotations:initial")![0].job;
    assert.deepEqual(sc.settle(), ["plan:unskip", `import:${authorJob}`]);
    sc.complete(`import:${authorJob}`, { output: imported(sha("1"), "Bug XXXXXXX - Turn scoping skips into run-if, r=jmaher.", ["dom/base/test/mochitest.toml"]) });
    sc.settle();
    sc.complete(`msg:p-annotations:${sha("1")}`, { output: "msg" });
    sc.settle();
    sc.complete(`lint:p-annotations:${sha("1")}`, { output: lintOk });
    assert.deepEqual(sc.settle(), [`review:p-annotations:${authorJob}`]);
    sc.complete(`review:p-annotations:${authorJob}`, { report: ok });
    assert.deepEqual(sc.settle(), []);
    assert.equal(sc.state().items["i-annotations"].state, "reviewed");
    const plan = sc.plan("plan:unskip");
    assert.equal(plan.agent?.vars?.branch, sha("2"), "its DEBUG commit, whatever branch its author made it on");
    assert.equal(plan.agent?.vars?.failuresFile, "/state/requests/r-20261015-test/data/annotations.json");

    sc.complete("plan:unskip", { report: { pushes: [{ purpose: "reproduce", tryArgs: ["fuzzy", "-q", "xpcshell"], rebuild: 10 }], feedback: [] } });
    assert.deepEqual(sc.settle(), ["dry-run:unskip"]);
    assert.deepEqual(sc.plan("dry-run:unskip").cli?.args, ["dry-run", "--cwd", `/wt/${ID}-signal`, "--ref", sha("2"), "--pending", `/state/requests/${ID}/data/pending-unskip.json`, "--", "fuzzy", "-q", "xpcshell", "--rebuild", "10"], "its rebuild count, which its arguments didn't say");
    sc.complete("dry-run:unskip", { output: { command: ["./mach", "try", "fuzzy", "-q", "xpcshell"], taskCount: 40, tasks: [], tryTaskConfig: {}, commits: [sha("2"), "c1"], warnings: ["artifact push"] } });
    sc.settle();
    assert.deepEqual(sc.open(), ["approve-push:unskip"]);
    assert.equal(sc.state().needsUser[0].detail, "40 tasks · reproduce · artifact push");
    assert.equal(sc.state().step, "first signal");

    // Approved: pushed, watched, and the step moves on once the push exists.
    sc.add({ type: "user-done", request: ID, key: "approve-push:unskip" });
    assert.deepEqual(sc.settle(), ["push:unskip"]);
    assert.deepEqual(sc.plan("push:unskip").cli?.args, ["push", "--cwd", `/wt/${ID}-signal`, "--no-wait", "--expect-commits", `${sha("2")},c1`, "--", "fuzzy", "-q", "xpcshell", "--rebuild", "10"]);
    sc.complete("push:unskip", { output: { landoJobId: 7, landoUrl: "l", treeherderUrl: "t" } });
    assert.deepEqual(sc.settle(), ["watch:unskip"]);
    assert.deepEqual(sc.plan("watch:unskip").cli?.args, ["watch", "--lando", "7"]);
    sc.add({ type: "try-pushed", request: ID, push: "unskip", rev: "def", url: "u" });
    sc.settle();
    assert.equal(sc.state().step, "work list");
  });

  it("a skip-if whose comment names an intermittent bug is a failure skip, without an agent; one naming another bug (a feature not implemented) is the classifier's", () => {
    const sc = burndown();
    signalWorktree(sc);
    const bug = (id: number, summary: string) => ({ id, summary, status: "NEW", resolution: "", firstComment: "" });
    sc.complete("annotations", { output: [{ ...ann("tsan"), comment: "Bug 456", commentBugs: [bug(456, "Intermittent test_a.html | timed out")] }, { ...ann("true"), comment: "Bug 457 - not implemented", commentBugs: [bug(457, "Implement tabs.Tab.lastAccessed on Android")] }] });
    assert.deepEqual(sc.settle(), ["classify:1"]);
    assert.match(String(sc.plan("classify:1").agent?.vars?.annotation), /its comment names bug 457 \(“Implement tabs\.Tab\.lastAccessed on Android”, NEW\)/);
    sc.complete("classify:1", { report: { kind: "unsupported", reason: "not implemented", feedback: [] } });
    sc.settle();
    const [a] = JSON.parse(sc.plan("author:i-annotations:initial").files![0].content);
    assert.deepEqual([a.kind, a.reason], ["flakiness", "its comment names intermittent bug 456"]);
  });

  it("a skip-if its annotations author already got as flakiness by the earlier rule (any bug its comment names) stays so: no classifier for it", () => {
    const sc = burndown();
    signalWorktree(sc);
    sc.add({ type: "job-started", request: ID, job: "j-ann-author", kind: "agent", name: "write-annotation-patches", pid: 1, pidStartTime: 1, cmd: ["claude"], cwd: "/wt", codeVersion: "t", purpose: { key: "author:i-annotations:initial", what: "author" } } as EventInput);
    sc.complete("annotations", { output: [{ ...ann("true"), comment: "Bug 457", commentBugs: [{ id: 457, summary: "Implement it", status: "NEW", resolution: "", firstComment: "" }] }] });
    assert.ok(!sc.settle().some((k) => k.startsWith("classify:")));
  });

  it("a skip-if added in an Intermittent bug is a failure skip, without an agent", () => {
    const sc = burndown();
    signalWorktree(sc);
    sc.complete("annotations", { output: [{ ...ann("tsan"), bug: { id: 789, summary: "Intermittent test_a.html | timed out", status: "NEW", resolution: "", firstComment: "" } }] });
    assert.deepEqual(sc.settle(), ["author:i-annotations:initial"]);
    assert.equal(JSON.parse(sc.plan("author:i-annotations:initial").files![0].content)[0].kind, "flakiness");
  });

  it("otherwise, the classify agent reads the commit and bug in the signal worktree", () => {
    const sc = burndown();
    signalWorktree(sc);
    const commit = { sha: "0123456789abcdef", date: "2024-03-05T10:00:00Z", author: "A", subject: "Bug 123 - Convert to toml" };
    sc.complete("annotations", { output: [{ ...ann("asan"), comment: "slow", commit, bug: { id: 123 } }] });
    assert.deepEqual(sc.settle(), ["classify:0"]);
    assert.equal(sc.plan("classify:0").cwd, `/wt/${ID}-signal`);
    assert.deepEqual(sc.plan("classify:0").agent?.vars, {
      annotation: "skip-if = asan # slow",
      manifest: "dom/base/test/mochitest.toml [test_a.html]",
      worktree: `/wt/${ID}-signal`,
      commit: "0123456789ab (2024-03-05, “Bug 123 - Convert to toml”)",
      bug: "bug 123",
    });
  });

  it("a push plan naming a path its tree lacks is an invalid report: its planner is told, rather than its dry run failing", () => {
    const sc = burndown();
    signalWorktree(sc);
    sc.complete("annotations", { output: [ann("debug", "fail-if")] });
    sc.settle();
    sc.pathExists = (_cwd, path) => path === "dom/base/test";
    const report = (path: string) => ({ pushes: [{ purpose: "test-verify", tryArgs: ["fuzzy", "-q", "'test-verify-path", "dom/base/test", path], rebuild: 1 }], feedback: [] });
    assert.throws(() => sc.complete("plan:verifypath", { report: report("dom/base/tests") }), /dom\/base\/tests isn't a path in .*is not a valid path/);
    // As one try.ts refuses: it would fail its dry run every time too.
    const noPush = { pushes: [{ purpose: "test-verify", tryArgs: ["fuzzy", "--no-push", "-q", "'test-verify-path", "dom/base/test"], rebuild: 1 }], feedback: [] };
    assert.throws(() => sc.complete("plan:verifypath", { report: noPush }), /--no-push is not allowed/);
  });

  it("a push made again after its Lando landing failed is watched anew", () => {
    const sc = burndown();
    signalWorktree(sc);
    sc.complete("annotations", { output: [ann("debug", "fail-if")] });
    sc.settle();
    sc.complete("plan:verifypath", { report: { pushes: [{ purpose: "test-verify", tryArgs: ["fuzzy", "-q", "'test-verify-path", "dom/base/test"], rebuild: 1 }], feedback: [] } });
    sc.settle();
    sc.complete("dry-run:verifypath", { output: { command: ["./mach", "try", "fuzzy"], taskCount: 9, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.settle();
    sc.add({ type: "user-done", request: ID, key: "approve-push:verifypath" });
    sc.settle();
    sc.complete("push:verifypath", { output: { landoJobId: 7, landoUrl: "l", treeherderUrl: "t" } });
    assert.deepEqual(sc.settle(), ["watch:verifypath"]);
    sc.complete("watch:verifypath", { exitCode: 1, error: "Lando job 7 failed: hg push: Connection closed" });
    sc.settle();
    sc.complete("watch:verifypath", { exitCode: 1, error: "Lando job 7 failed: hg push: Connection closed" });
    sc.settle();
    // You asked for it again (a recovery plan's retry-job): another landing.
    sc.startJob(sc.plan("push:verifypath"));
    const again = sc.complete("push:verifypath", { output: { landoJobId: 8, landoUrl: "l", treeherderUrl: "t" } });
    assert.deepEqual(sc.settle(), [`watch:verifypath:${again}`]);
    assert.deepEqual(sc.plan(`watch:verifypath:${again}`).cli?.args.slice(0, 3), ["watch", "--lando", "8"]);
  });

  it("a push whose worktree was removed while it waited brings it back first, then is made from it; one that couldn't start there runs again", () => {
    const sc = burndown();
    signalWorktree(sc);
    sc.complete("annotations", { output: [ann("debug", "fail-if")] });
    sc.settle();
    sc.complete("plan:verifypath", { report: { pushes: [{ purpose: "test-verify", tryArgs: ["fuzzy", "-q", "'test-verify-path", "dom/base/test"], rebuild: 1 }], feedback: [] } });
    sc.settle();
    sc.complete("dry-run:verifypath", { output: { command: ["./mach", "try", "fuzzy"], taskCount: 9, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.settle();
    const cwd = sc.plan("dry-run:verifypath").cwd!;
    const name = cwd.split("/").pop()!;
    // Removed by an earlier version, which didn't keep it for the push, and the push tried there.
    sc.startJob({ purpose: { key: `remove:${name}`, what: "remove" }, kind: "script", name: "worktree.ts remove", cwd: "/repo" } as never);
    sc.complete(`remove:${name}`, { output: { name, removed: true } });
    sc.add({ type: "user-done", request: ID, key: "approve-push:verifypath" });
    sc.startJob({ purpose: { key: "push:verifypath", what: "push", push: "verifypath" }, kind: "script", name: "try.ts push", cwd } as never);
    sc.complete("push:verifypath", { exitCode: 127, error: `It couldn't start: ${cwd} doesn't exist anymore` });
    const restore = sc.settle().find((k) => k.startsWith(`wt-restore:${name}:`));
    assert.ok(restore, "brought back");
    assert.deepEqual(sc.plan(restore).cli?.args, ["create", name, "--build", "none"]);
    sc.complete(restore, { output: { name, path: cwd } });
    assert.ok(sc.settle().includes("push:verifypath"), "made again where it was");
    assert.equal(sc.plan("push:verifypath").cwd, cwd);
    assert.ok(!sc.open().some((k) => k.startsWith("failed:")));
  });

  it("with a try push its text gives (signalPush), reads that push's failures of its folder's tests, and plans no test-verify-path push", () => {
    const sc = burndown();
    sc.add({ type: "config-set", request: ID, config: { signalPush: "abc123" } });
    sc.settle();
    signalWorktree(sc);
    sc.complete("annotations", { output: [ann("debug", "fail-if")] });
    const started = sc.settle();
    assert.ok(!started.some((k) => k.startsWith("plan:verifypath")), "no push of its own");
    assert.equal(sc.state().pushes["verifypath-given"].rev, "abc123");
    assert.ok(sc.view().byKey.has("watch:verifypath-given"), "watched like one it made");
    sc.add({ type: "try-finished", request: ID, push: "verifypath-given", result: "failures", summary: "2 failed" });
    sc.settle();
    sc.complete("collect:verifypath-given:final", { output: [failure("dom/base/test/test_c.html", "bang"), failure("toolkit/other/test_x.js", "bang")] });
    sc.settle();
    sc.complete("cluster:verifypath-given:final", { output: { groups: [], singles: [group("kc", "dom/base/test/test_c.html", "bang"), group("kx", "toolkit/other/test_x.js", "bang")] } });
    sc.complete("try-table:verifypath-given:final", { output: { rev: "abc123", rows: [], unparsed: [] } });
    sc.settle();
    const tests = Object.values(sc.state().items).flatMap((i) => i.group.tests);
    assert.ok(tests.includes("dom/base/test/test_c.html"));
    assert.ok(!tests.includes("toolkit/other/test_x.js"), "another folder's test, for another request");
  });

  it("without skip-ifs, the work list comes from the folder's history on central", () => {
    const sc = burndown();
    // Central's failures are investigated from the start, while the first signal's push is planned and runs.
    assert.deepEqual(sc.plan("collect:folder:folder").cli?.args, ["collect", "dom/base/test"]);
    sc.complete("collect:folder:folder", { output: [failure("dom/base/test/test_b.html", "boom")] });
    sc.settle();
    sc.complete("cluster:folder:folder", { output: { groups: [group("kb", "dom/base/test/test_b.html", "boom")], singles: [] } });
    sc.settle();
    const item = Object.keys(sc.state().items).find((i) => i !== "i-annotations")!;
    assert.ok(sc.view().byKey.has(`prior-art:${item}`), "its investigation starts");
    assert.equal(sc.state().step, "first signal");
    signalWorktree(sc);
    sc.complete("annotations", { output: [ann("debug", "fail-if")] });
    // Then a push of test-verify-path tasks on the folder: what fails test-verify before anything is fixed.
    assert.deepEqual(sc.settle(), ["plan:verifypath"]);
    assert.match(String(sc.plan("plan:verifypath").agent!.vars!.goal), /'test-verify-path"` with dom\/base\/test as its only path and no `--rebuild`/);
    sc.complete("plan:verifypath", { report: { pushes: [{ purpose: "test-verify", tryArgs: ["fuzzy", "-q", "'test-verify-path", "dom/base/test"], rebuild: 1 }], feedback: [] } });
    sc.settle();
    sc.complete("dry-run:verifypath", { output: { command: ["./mach", "try", "fuzzy"], taskCount: 9, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.settle();
    assert.deepEqual(sc.open(), ["approve-push:verifypath"]);
    assert.equal(sc.state().step, "first signal");
    sc.add({ type: "user-done", request: ID, key: "approve-push:verifypath" });
    sc.settle();
    sc.complete("push:verifypath", { output: { landoJobId: 7, landoUrl: "l", treeherderUrl: "t" } });
    sc.settle();
    sc.add({ type: "try-pushed", request: ID, push: "verifypath", rev: "def", url: "u" });
    sc.settle();
    // Its items already there, the request moves on to them; the push's failures come as it runs.
    assert.equal(sc.state().step, "investigate and fix");
  });

  it("redone at investigate and fix, lists and classifies today's skip-ifs, reruns the author and plans the un-skip push, without a step event", () => {
    const sc = burndown();
    signalWorktree(sc);
    sc.complete("annotations", { output: [ann("tsan")] });
    sc.settle();
    sc.complete("classify:0", { report: { kind: "flakiness", reason: "races", feedback: [] } });
    assert.deepEqual(sc.settle(), ["author:i-annotations:initial"]);
    // No DEBUG commit: the group closes and the work list comes from central.
    sc.complete("author:i-annotations:initial", { report: { summary: "the skip-if was already gone", feedback: [] } });
    sc.settle();
    sc.complete("plan:verifypath", { report: { pushes: [], feedback: [] } });
    sc.settle();
    assert.equal(sc.state().step, "work list");
    sc.complete("collect:folder:folder", { output: [failure("dom/base/test/test_b.html", "boom")] });
    sc.settle();
    sc.complete("cluster:folder:folder", { output: { groups: [group("kb", "dom/base/test/test_b.html", "boom")], singles: [] } });
    sc.settle();
    assert.equal(sc.state().step, "investigate and fix");
    const closed = sc.state().items["i-annotations"].state;
    assert.ok(["left as-is", "fixed", "handed back", "landed"].includes(closed), closed);
    const steps = sc.of("step").length;

    sc.add({ type: "item-state", request: ID, item: "i-annotations", state: "not started", detail: "Keep the tsan skip; no wayland" });
    // A fresh worktree: the first one is as old as the request.
    assert.ok(sc.settle().includes("wt:signal@1"));
    sc.complete("wt:signal@1", { output: { name: `${ID}-signal-1`, path: `/wt/${ID}-signal-1`, branch: `${ID}-signal-1` } });
    assert.ok(sc.settle().includes("annotations@1"));
    assert.deepEqual(sc.plan("annotations@1").cli?.args, ["list", "dom/base/test", "--repo", `/wt/${ID}-signal-1`]);
    sc.complete("annotations@1", { output: [ann("tsan"), ann("asan")] });
    assert.deepEqual(sc.settle().filter((k) => k.startsWith("classify")).sort(), ["classify:0@1", "classify:1@1"]);
    sc.complete("classify:0@1", { report: { kind: "flakiness", reason: "races", feedback: [] } });
    sc.complete("classify:1@1", { report: { kind: "flakiness", reason: "races", feedback: [] } });
    // Started once every skip-if is classified, not as soon as the group is reset.
    assert.ok(sc.settle().includes("author:i-annotations@1:initial"));
    const author = sc.plan("author:i-annotations@1:initial");
    assert.equal(author.cwd, `/wt/${ID}-signal-1`);
    assert.equal(JSON.parse(author.files![0].content).length, 2);
    // What you said redoing it reaches the DEBUG commit too, not only the push planner.
    assert.equal(author.agent?.vars?.redone, " The user redid this step saying: “Keep the tsan skip; no wayland”. That comes before these instructions and the classifications.");
    assert.equal(sc.plan("author:i-annotations:initial").agent?.vars?.redone, "");
    sc.complete("author:i-annotations@1:initial", { report: { debug: sha("9"), summary: "un-skip", feedback: [] } });
    assert.ok(sc.settle().includes("plan:unskip@1"));
    assert.equal(sc.plan("plan:unskip@1").agent?.vars?.branch, sha("9"));
    assert.match(String(sc.plan("plan:unskip@1").agent?.vars?.goal ?? ""), /The user redid this step saying: “Keep the tsan skip; no wayland”/);
    sc.complete("plan:unskip@1", { report: { pushes: [{ purpose: "reproduce", tryArgs: ["fuzzy", "-q", "xpcshell"], rebuild: 10 }], feedback: [] } });
    assert.ok(sc.settle().includes("dry-run:unskip-1"));
    sc.complete("dry-run:unskip-1", { output: { command: ["./mach", "try", "fuzzy"], taskCount: 4, tasks: [], tryTaskConfig: {}, commits: [sha("9")], warnings: [] } });
    sc.settle();
    assert.ok(sc.open().includes("approve-push:unskip-1"));
    sc.add({ type: "user-done", request: ID, key: "approve-push:unskip-1" });
    sc.settle();
    sc.add({ type: "try-pushed", request: ID, push: "unskip-1", rev: "def", url: "u" });
    sc.settle();
    assert.equal(sc.state().step, "investigate and fix");
    assert.equal(sc.of("step").length, steps);
  });

  it("redone, an approved un-skip push whose push failed is withdrawn with its ⚑, replaced by the new plan's", () => {
    const sc = burndown();
    signalWorktree(sc);
    sc.complete("annotations", { output: [ann("tsan")] });
    sc.settle();
    sc.complete("classify:0", { report: { kind: "flakiness", reason: "races", feedback: [] } });
    sc.settle();
    sc.complete("author:i-annotations:initial", { report: { debug: sha("9"), summary: "un-skip", feedback: [] } });
    sc.settle();
    sc.complete("plan:unskip", { report: { pushes: [{ purpose: "reproduce", tryArgs: ["fuzzy", "-q", "xpcshell"], rebuild: 10 }], feedback: [] } });
    sc.settle();
    sc.complete("dry-run:unskip", { output: { command: ["./mach", "try", "fuzzy"], taskCount: 4, tasks: [], tryTaskConfig: {}, commits: [sha("9")], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: "approve-push:unskip" });
    sc.settle();
    const push = sc.complete("push:unskip", { exitCode: 1, error: "abort: error submitting patches to Lando." });
    sc.settle();
    assert.ok(sc.open().includes(`failed:${push}`));
    sc.add({ type: "item-state", request: ID, item: "i-annotations", state: "not started", detail: "again" });
    sc.settle();
    sc.complete("wt:signal@1", { output: { name: `${ID}-signal-1`, path: `/wt/${ID}-signal-1`, branch: `${ID}-signal-1` } });
    sc.settle();
    sc.complete("annotations@1", { output: [ann("tsan")] });
    sc.settle();
    sc.complete("classify:0@1", { report: { kind: "flakiness", reason: "races", feedback: [] } });
    sc.settle();
    sc.complete("author:i-annotations@1:initial", { report: { debug: sha("8"), summary: "un-skip", feedback: [] } });
    sc.settle();
    sc.complete("plan:unskip@1", { report: { pushes: [{ purpose: "reproduce", tryArgs: ["fuzzy", "-q", "xpcshell"], rebuild: 10 }], feedback: [] } });
    sc.settle();
    assert.equal(sc.state().pushes.unskip.declined, "replaced: the un-skip step was redone");
    assert.ok(!sc.open().includes(`failed:${push}`));
  });

  it("redone without a DEBUG commit, says so once, not on every run", () => {
    const sc = burndown();
    signalWorktree(sc);
    sc.complete("annotations", { output: [ann("tsan")] });
    sc.settle();
    sc.complete("classify:0", { report: { kind: "flakiness", reason: "races", feedback: [] } });
    sc.settle();
    sc.complete("author:i-annotations:initial", { report: { summary: "the skip-if was already gone", feedback: [] } });
    sc.settle();
    sc.complete("plan:verifypath", { report: { pushes: [], feedback: [] } });
    sc.settle();
    sc.complete("collect:folder:folder", { output: [failure("dom/base/test/test_b.html", "boom")] });
    sc.settle();
    sc.complete("cluster:folder:folder", { output: { groups: [group("kb", "dom/base/test/test_b.html", "boom")], singles: [] } });
    sc.settle();
    sc.add({ type: "item-state", request: ID, item: "i-annotations", state: "not started", detail: "again" });
    sc.settle();
    sc.complete("wt:signal@1", { output: { name: `${ID}-signal-1`, path: `/wt/${ID}-signal-1`, branch: `${ID}-signal-1` } });
    sc.settle();
    sc.complete("annotations@1", { output: [ann("tsan")] });
    sc.settle();
    sc.complete("classify:0@1", { report: { kind: "flakiness", reason: "races", feedback: [] } });
    sc.settle();
    sc.complete("author:i-annotations@1:initial", { report: { summary: "still nothing to remove", feedback: [] } });
    sc.settle();
    sc.add({ type: "note", request: ID, text: "something else" });
    sc.settle();
    assert.equal(sc.of("note").filter((n) => n.text.includes("(still nothing to remove)")).length, 1);
  });
});

describe("try pushes", () => {
  it("fetches the artifacts of each failed job as it arrives, once", () => {
    const sc = new Scenario("try-push", { rev: "abc" });
    sc.step();
    sc.settle();
    sc.add({ type: "try-job-failed", request: ID, push: "initial", taskId: "T1", retryId: 0, jobName: "j", platform: "p", result: "testfailed" });
    assert.deepEqual(sc.step(), ["artifacts:T1:0"]);
    assert.deepEqual(sc.plan("artifacts:T1:0").cli?.args, ["fetch", "T1", "--run", "0", "--into", "/state/cache/artifacts/T1"]);
    assert.deepEqual(sc.step(), []);
  });
});

describe("try pushes, failing", () => {
  it("never retries a failed push by itself: it may have pushed", () => {
    const sc = new Scenario("try-push", { rev: "abc" });
    sc.step();
    sc.settle();
    sc.add({ type: "try-planned", request: ID, push: "A", purpose: "p", command: ["./mach", "try", "fuzzy"] });
    sc.startJob({ purpose: { key: "dry-run:A", what: "dry-run", push: "A", args: ["fuzzy", "-q", "x"], cwd: "/wt/s" }, kind: "script", name: "try.ts dry-run", cwd: "/wt/s", cli: { tool: "try.ts", args: [] } });
    sc.complete("dry-run:A", { output: { command: ["./mach", "try", "fuzzy"], taskCount: 1, tasks: [], tryTaskConfig: {}, commits: ["c1"], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: "approve-push:A" });
    assert.deepEqual(sc.settle(), ["push:A"]);
    const job = sc.complete("push:A", { exitCode: 1, error: "Lando timed out" });
    assert.deepEqual(sc.settle(), []);
    assert.deepEqual(sc.open(), [`failed:${job}`]);
    assert.match(sc.state().needsUser[0].action, /not retried/);
  });

  it("asks for a new plan when the push was refused because the stack changed since its dry run", () => {
    const sc = new Scenario("try-push", { rev: "abc" });
    sc.step();
    sc.settle();
    sc.add({ type: "try-planned", request: ID, push: "A", purpose: "p", command: ["./mach", "try", "fuzzy"] });
    sc.startJob({ purpose: { key: "dry-run:A", what: "dry-run", push: "A", args: ["fuzzy", "-q", "x"], cwd: "/wt/s" }, kind: "script", name: "try.ts dry-run", cwd: "/wt/s", cli: { tool: "try.ts", args: [] } });
    sc.complete("dry-run:A", { output: { command: ["./mach", "try", "fuzzy"], taskCount: 1, tasks: [], tryTaskConfig: {}, commits: ["a"], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: "approve-push:A" });
    sc.settle();
    const job = sc.complete("push:A", { exitCode: 1, error: "not pushed: commits changed since the approved dry run: expected a, found b" });
    assert.deepEqual(sc.settle(), []);
    assert.deepEqual(sc.open(), [`failed:${job}`]);
    assert.match(sc.state().needsUser[0].action, /^Push A not made: the stack's code changed since its dry run/);
  });

  it("offers to retry a push Lando refused as unavailable (HTTP 503): nothing was pushed", () => {
    const sc = new Scenario("try-push", { rev: "abc" });
    sc.step();
    sc.settle();
    sc.add({ type: "try-planned", request: ID, push: "A", purpose: "p", command: ["./mach", "try", "fuzzy"] });
    sc.startJob({ purpose: { key: "dry-run:A", what: "dry-run", push: "A", args: ["fuzzy", "-q", "x"], cwd: "/wt/s" }, kind: "script", name: "try.ts dry-run", cwd: "/wt/s", cli: { tool: "try.ts", args: [] } });
    sc.complete("dry-run:A", { output: { command: ["./mach", "try", "fuzzy"], taskCount: 1, tasks: [], tryTaskConfig: {}, commits: ["a"], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: "approve-push:A" });
    sc.settle();
    const job = sc.complete("push:A", { exitCode: 1, error: `mach try exited with 1: ${"x".repeat(600)}\nabort: error submitting patches to Lando.\nLando returned HTTP 503 (Service Unavailable) for https://lando.moz.tools/try/patches.` });
    assert.deepEqual(sc.settle(), [], "not on its own");
    assert.deepEqual(sc.open(), [`failed:${job}`]);
    assert.match(sc.state().needsUser[0].action, /^Push A not made: Lando was unavailable/);
    assert.ok(canRetry(sc.state(), sc.state().jobs[job]));
  });
});

describe("3. work list", () => {
  it("runs when the push finishes: results table, failures, clusters, merge, items, then step 4", () => {
    const sc = tryPushFinished();
    assert.deepEqual(sc.step().sort(), ["collect:initial:final", "try-table:initial:final"]);
    sc.complete("try-table:initial:final", { output: table() });
    sc.complete("collect:initial:final", { output: [failure("a/test_a.js", "boom"), failure("b/test_b.js", "bang")] });
    assert.deepEqual(sc.step(), ["cluster:initial:final"]);
    assert.deepEqual(sc.plan("cluster:initial:final").cli?.args, ["cluster", `/state/jobs/${sc.view().byKey.get("collect:initial:final")![0].job}/out.log`]);
    sc.complete("cluster:initial:final", {
      output: { groups: [group("ka", "a/test_a.js", "boom", 2), group("kb", "b/test_b.js", "boom 2")], singles: [group("kc", "c/browser_c.js", "Test timed out")] },
    });
    assert.deepEqual(sc.step(), ["merge:initial:final"]);
    // Singles are never merged: merge-clusters only sees the groups.
    const merge = sc.plan("merge:initial:final");
    assert.deepEqual(merge.files?.map((f) => f.path), [merge.agent?.vars?.clustersFile]);
    assert.deepEqual(JSON.parse(merge.files![0].content).groups.map((g: { key: string }) => g.key), ["ka", "kb"]);
    sc.complete("merge:initial:final", {
      report: { groups: [{ message: "boom", tests: ["a/test_a.js", "b/test_b.js"], configs: ["c"], from: ["ka", "kb"], reason: "same crash" }], feedback: [] },
    });
    sc.step();
    const s = sc.state();
    assert.equal(s.step, "investigate and fix");
    assert.deepEqual(Object.keys(s.items), ["i-test-a", "i-browser-c"]);
    assert.equal(s.items["i-test-a"].folder, "a");
    assert.equal(s.items["i-test-a"].group.ratePerWeek, 3);
    assert.deepEqual(s.items["i-test-a"].group.tests, ["a/test_a.js", "b/test_b.js"]);
    assert.equal(s.items["i-browser-c"].group.message, "Test timed out");
  });

  it("makes items of one group and the singles without merge-clusters", () => {
    const sc = tryPushFinished();
    sc.step();
    sc.complete("try-table:initial:final", { output: table() });
    sc.complete("collect:initial:final", { output: [failure("a/test_a.js", "boom"), failure("b/test_b.js", "Test timed out"), failure("c/test_c.js", "Test timed out")] });
    sc.step();
    sc.complete("cluster:initial:final", { output: { groups: [group("ka", "a/test_a.js", "boom")], singles: [group("kt", "b/test_b.js", "Test timed out"), group("kt", "c/test_c.js", "Test timed out")] } });
    assert.ok(!sc.settle().some((k) => k.startsWith("merge:")));
    assert.deepEqual(Object.keys(sc.state().items).sort(), ["i-test-a", "i-test-b", "i-test-c"]);
  });

  it("adds no item for a single that an earlier version's merge report folded into a group", () => {
    const sc = tryPushFinished();
    sc.step();
    sc.complete("try-table:initial:final", { output: table() });
    sc.complete("collect:initial:final", { output: [failure("a/test_a.js", "boom"), failure("b/test_b.js", "bang"), failure("c/browser_c.js", "Test timed out")] });
    sc.step();
    sc.complete("cluster:initial:final", { output: { groups: [group("ka", "a/test_a.js", "boom"), group("kb", "b/test_b.js", "bang")], singles: [group("kc", "c/browser_c.js", "Test timed out")] } });
    sc.step();
    // Recorded by an earlier version, which sent the singles too: no check of its tests.
    const job = sc.running("merge:initial:final");
    const report = {
      groups: [
        { message: "boom", tests: ["a/test_a.js", "c/browser_c.js"], configs: [], from: ["ka", "kc"], reason: "same" },
        { message: "bang", tests: ["b/test_b.js"], configs: [], from: ["kb"], reason: "unchanged" },
      ],
      feedback: [],
    };
    sc.reports.set(job, report);
    sc.add({ type: "agent-report", request: ID, job, prompt: "merge-clusters", report });
    sc.add({ type: "job-finished", request: ID, job, exitCode: 0, durationMs: 1 });
    sc.settle();
    assert.deepEqual(Object.keys(sc.state().items), ["i-test-a", "i-test-b"]);
    assert.deepEqual(sc.state().items["i-test-a"].group.tests, ["a/test_a.js", "c/browser_c.js"]);
  });

  it("rejects a merge-clusters report that adds a test: one retry with the error, then it comes to you", () => {
    const sc = tryPushFinished();
    sc.step();
    sc.complete("try-table:initial:final", { output: table() });
    sc.complete("collect:initial:final", { output: [failure("a/test_a.js", "boom"), failure("b/test_b.js", "bang")] });
    sc.step();
    sc.complete("cluster:initial:final", { output: { groups: [group("ka", "a/test_a.js", "boom"), group("kb", "b/test_b.js", "bang")], singles: [] } });
    sc.step();
    const added = { groups: [{ message: "boom", tests: ["a/test_a.js", "b/test_b.js", "z/test_z.js"], configs: [], from: ["ka", "kb"], reason: "same" }], feedback: [] };
    assert.throws(() => sc.complete("merge:initial:final", { report: added }), (e: Error) => e instanceof InvalidReport && /weren't in the input groups: z\/test_z\.js/.test(e.message));
    assert.deepEqual(sc.of("agent-report"), []);
    // What the runner records for it.
    sc.complete("merge:initial:final", { error: "invalid report: tests that weren't in the input groups: z/test_z.js" });
    assert.deepEqual(sc.step(), ["merge:initial:final"]);
    const retry = sc.plan("merge:initial:final");
    assert.equal(retry.agent?.resume, true);
    assert.match(retry.agent?.message ?? "", /weren't in the input groups: z\/test_z\.js/);
    sc.complete("merge:initial:final", { error: "invalid report: tests that weren't in the input groups: z/test_z.js" });
    sc.step();
    assert.ok(sc.open()[0].startsWith("failed:"));
    assert.deepEqual(Object.keys(sc.state().items), []);
  });

  it("keeps a test a merge-clusters report leaves out in its own cluster: with thousands of them, an agent can't list every one", () => {
    const sc = tryPushFinished();
    sc.step();
    sc.complete("try-table:initial:final", { output: table() });
    sc.complete("collect:initial:final", { output: [failure("a/test_a.js", "boom"), failure("b/test_b.js", "bang"), failure("c/test_c.js", "bang")] });
    sc.step();
    sc.complete("cluster:initial:final", { output: { groups: [group("ka", "a/test_a.js", "boom"), { ...group("kb", "b/test_b.js", "bang"), tests: ["b/test_b.js", "c/test_c.js"] }], singles: [] } });
    sc.step();
    sc.complete("merge:initial:final", { report: { groups: [{ message: "boom", tests: ["a/test_a.js", "b/test_b.js"], configs: [], from: ["ka"], reason: "same" }], feedback: [] } });
    sc.settle();
    assert.deepEqual(Object.values(sc.state().items).map((i) => [i.group.message, i.group.tests]).sort(), [["bang", ["c/test_c.js"]], ["boom", ["a/test_a.js", "b/test_b.js"]]]);
  });

  // The clusters of tryPushFinished: two groups failing on different configs and tasks.
  function clustered(): Scenario {
    const sc = tryPushFinished();
    sc.step();
    sc.complete("try-table:initial:final", { output: table() });
    sc.complete("collect:initial:final", { output: [failure("a/test_a.js", "boom"), failure("b/test_b.js", "bang")] });
    sc.step();
    sc.complete("cluster:initial:final", {
      output: {
        groups: [
          { ...group("ka", "a/test_a.js", "boom", 2), configs: ["win/debug-xpcshell", "linux/opt-xpcshell"], taskIds: ["T1", "T2"] },
          { ...group("kb", "b/test_b.js", "bang", 1.5), configs: ["linux/opt-xpcshell", "mac/opt-xpcshell"], taskIds: ["T2", "T3"] },
        ],
        singles: [],
      },
    });
    sc.step();
    return sc;
  }

  it("takes a merged group's configs, rate and task ids from the clusters it merges, never from the agent", () => {
    const sc = clustered();
    sc.complete("merge:initial:final", {
      report: { groups: [{ message: "boom", tests: ["a/test_a.js", "b/test_b.js"], configs: ["every/folder-config"], from: ["ka", "kb"], reason: "same crash" }], feedback: [] },
    });
    sc.step();
    const g = sc.state().items["i-test-a"].group;
    assert.deepEqual(g.configs, ["linux/opt-xpcshell", "mac/opt-xpcshell", "win/debug-xpcshell"]);
    assert.equal(g.ratePerWeek, 3.5);
    assert.deepEqual(g.taskIds, ["T1", "T2", "T3"]);
  });

  it("rejects a merge-clusters report whose `from` names clusters that don't exist", () => {
    const sc = clustered();
    const report = { groups: [{ message: "boom", tests: ["a/test_a.js", "b/test_b.js"], configs: [], from: ["ka", "nope", "nope"], reason: "same" }], feedback: [] };
    assert.throws(
      () => sc.complete("merge:initial:final", { report }),
      (e: Error) => e instanceof InvalidReport && /`from` names clusters that don't exist: nope \(use the input groups' `key` values\)/.test(e.message) && !/missing|weren't/.test(e.message),
    );
    assert.deepEqual(sc.of("agent-report"), []);
  });

  it("takes a merge-clusters report naming clusters by their messages, as by their keys", () => {
    const sc = clustered();
    sc.complete("merge:initial:final", { report: { groups: [{ message: "boom", tests: ["a/test_a.js", "b/test_b.js"], configs: [], from: ["boom", "bang"], reason: "same crash" }], feedback: [] } });
    sc.step();
    assert.deepEqual(sc.state().items["i-test-a"].group.configs, ["linux/opt-xpcshell", "mac/opt-xpcshell", "win/debug-xpcshell"]);
  });

  it("takes the configs of a merged group that names no existing cluster from the clusters of its tests", () => {
    const sc = clustered();
    // Recorded before unknown keys were rejected.
    const job = sc.running("merge:initial:final");
    const report = {
      groups: [
        { message: "boom", tests: ["a/test_a.js"], configs: ["every/folder-config"], from: ["a/test_a.js"], reason: "unchanged" },
        { message: "bang", tests: ["b/test_b.js"], configs: ["every/folder-config"], from: ["kb", "gone"], reason: "unchanged" },
      ],
      feedback: [],
    };
    sc.reports.set(job, report);
    sc.add({ type: "agent-report", request: ID, job, prompt: "merge-clusters", report });
    sc.add({ type: "job-finished", request: ID, job, exitCode: 0, durationMs: 1 });
    sc.settle();
    const { items } = sc.state();
    assert.deepEqual(items["i-test-a"].group.configs, ["linux/opt-xpcshell", "win/debug-xpcshell"]);
    assert.equal(items["i-test-a"].group.ratePerWeek, 2);
    assert.deepEqual(items["i-test-a"].group.taskIds, ["T1", "T2"]);
    // One named cluster exists: only it counts.
    assert.deepEqual(items["i-test-b"].group.configs, ["linux/opt-xpcshell", "mac/opt-xpcshell"]);
  });

  it("takes a merged group naming no existing cluster from those of its tests whose message is alike", () => {
    const sc = tryPushFinished();
    sc.step();
    sc.complete("try-table:initial:final", { output: table() });
    sc.complete("collect:initial:final", { output: [failure("a/test_a.js", "x")] });
    sc.step();
    sc.complete("cluster:initial:final", {
      output: {
        groups: [
          { ...group("k1", "a/test_a.js", "Waiting for example.org entry is in BFCache", 2), configs: ["win/debug-xpcshell"], taskIds: ["T1"] },
          { ...group("k2", "a/test_a.js", "sw-error: registration failed", 5), configs: ["mac/opt-xpcshell"], taskIds: ["T2"] },
        ],
        singles: [],
      },
    });
    sc.step();
    const job = sc.running("merge:initial:final");
    // Recorded before unknown keys were rejected.
    const report = { groups: [{ message: "Waiting for * entry is in BFCache", tests: ["a/test_a.js"], configs: ["every/folder-config"], from: ["gone"], reason: "r" }], feedback: [] };
    sc.reports.set(job, report);
    sc.add({ type: "agent-report", request: ID, job, prompt: "merge-clusters", report });
    sc.add({ type: "job-finished", request: ID, job, exitCode: 0, durationMs: 1 });
    sc.settle();
    const g = sc.state().items["i-test-a"].group;
    assert.deepEqual(g.configs, ["win/debug-xpcshell"]);
    assert.equal(g.ratePerWeek, 2);
    assert.deepEqual(g.taskIds, ["T1"]);
  });

  it("runs at 2 h when the push hasn't finished, then again when it finishes, adding only new groups", () => {
    const sc = new Scenario("try-push", { rev: "abc" });
    sc.step();
    sc.settle();
    sc.now += HOUR;
    assert.deepEqual(sc.step(), []);
    sc.now += HOUR;
    assert.deepEqual(sc.step().sort(), ["collect:initial:early", "try-table:initial:early"]);
    sc.complete("try-table:initial:early", { output: table() });
    sc.complete("collect:initial:early", { output: [failure("a/test_a.js", "boom")] });
    sc.step();
    sc.complete("cluster:initial:early", { output: { groups: [group("ka", "a/test_a.js", "boom")], singles: [] } });
    sc.settle();
    assert.deepEqual(Object.keys(sc.state().items), ["i-test-a"]);
    assert.equal(sc.state().step, "investigate and fix");

    sc.add({ type: "try-finished", request: ID, push: "initial", result: "failures", summary: "s" });
    assert.ok(sc.step().includes("collect:initial:final"));
    sc.complete("try-table:initial:final", { output: table() });
    sc.complete("collect:initial:final", { output: [failure("a/test_a.js", "boom"), failure("b/test_b.js", "bang")] });
    sc.step();
    sc.complete("cluster:initial:final", { output: { groups: [group("ka", "a/test_a.js", "boom"), group("kb", "b/test_b.js", "bang")], singles: [] } });
    sc.step();
    sc.complete("merge:initial:final", { report: { groups: [{ message: "boom", tests: ["a/test_a.js"], configs: [], from: ["ka"], reason: "unchanged" }, { message: "bang", tests: ["b/test_b.js"], configs: [], from: ["kb"], reason: "unchanged" }], feedback: [] } });
    sc.step();
    assert.deepEqual(Object.keys(sc.state().items), ["i-test-a", "i-test-b"]);
  });

  it("reads a running push's results again every 10 min as its jobs finish, for its row, without triaging them again", () => {
    const sc = new Scenario("try-push", { rev: "abc" });
    sc.step();
    sc.settle();
    sc.add({ type: "try-progress", request: ID, push: "initial", done: 30, total: 50, failures: 1, tests: { done: 10, total: 20 } });
    assert.ok(sc.step().includes("try-table:initial:early"));
    sc.complete("try-table:initial:early", { output: table([{ test: "a/test_a.js", config: "linux/opt", result: "fail", failures: ["boom"], taskIds: ["T1"] }]) });
    sc.settle();
    sc.now += 9 * 60_000;
    assert.ok(!sc.step().some((k) => k.startsWith("try-table:")), "not before 10 min");
    sc.now += 60_000;
    assert.ok(sc.step().includes("try-table:initial:seen-30"));
    sc.complete("try-table:initial:seen-30", { output: table([{ test: "a/test_a.js", config: "linux/opt", result: "fail", failures: ["boom"], taskIds: ["T1"] }, { test: "b/test_b.js", config: "linux/opt", result: "fail", failures: ["bang"], taskIds: ["T2"] }]) });
    const started = sc.settle();
    assert.deepEqual(sc.state().pushes.initial.failing?.map((f) => f.test), ["a/test_a.js", "b/test_b.js"]);
    assert.ok(!started.some((k) => /^(collect|triage|cluster):initial:seen/.test(k)), String(started));
    // Nothing finished since: no read.
    sc.now += 20 * 60_000;
    assert.ok(!sc.step().some((k) => k.startsWith("try-table:")));
  });

  it("runs early once half the requested test tasks finished, without waiting 2 h", () => {
    const sc = new Scenario("try-push", { rev: "abc" });
    sc.step();
    sc.settle();
    sc.now += HOUR / 2;
    // Treeherder's job count would say half, but the test tasks say otherwise.
    sc.add({ type: "try-progress", request: ID, push: "initial", done: 30, total: 50, failures: 1, tests: { done: 9, total: 20 } });
    assert.deepEqual(sc.step(), []);
    sc.add({ type: "try-progress", request: ID, push: "initial", done: 31, total: 50, failures: 1, tests: { done: 10, total: 20 } });
    assert.deepEqual(sc.step().sort(), ["collect:initial:early", "try-table:initial:early"]);
  });

  it("without the requested test tasks, runs early once half of Treeherder's jobs finished", () => {
    const sc = new Scenario("try-push", { rev: "abc" });
    sc.step();
    sc.settle();
    sc.add({ type: "try-progress", request: ID, push: "initial", done: 24, total: 50, failures: 1 });
    assert.deepEqual(sc.step(), []);
    sc.add({ type: "try-progress", request: ID, push: "initial", done: 25, total: 50, failures: 1 });
    assert.deepEqual(sc.step().sort(), ["collect:initial:early", "try-table:initial:early"]);
  });

  it("triages the jobs fx-tests couldn't parse: new failures become items, the rest is noted", () => {
    const sc = tryPushFinished();
    sc.step();
    sc.complete("try-table:initial:final", { output: table([], [{ taskId: "T9", retryId: 0, jobName: "j", config: "c", result: "busted", reason: "crash" }]) });
    sc.complete("collect:initial:final", { output: [] });
    assert.deepEqual(sc.step(), ["triage:initial:final"]);
    assert.equal(sc.plan("triage:initial:final").agent?.vars?.logsDir, "/state/cache/artifacts");
    sc.complete("triage:initial:final", {
      report: {
        cells: [
          { test: "c/test_c.js", config: "linux", verdict: "still failing", evidence: "TEST-UNEXPECTED-FAIL | c/test_c.js | crash" },
          { taskId: "T8", verdict: "infra", evidence: "worker lost" },
        ],
        feedback: [],
      },
    });
    sc.step();
    assert.deepEqual(Object.keys(sc.state().items), ["i-test-c"]);
    assert.match(sc.of("note")[0].text, /^Infra failures/);
    assert.equal(sc.state().step, "investigate and fix");
  });

  it("tests triage finds failing in the same code (its cause) make one work item", () => {
    const sc = tryPushFinished();
    sc.step();
    sc.complete("try-table:initial:final", { output: table([], [{ taskId: "T9", retryId: 0, jobName: "j", config: "c", result: "busted", reason: "crash" }]) });
    sc.complete("collect:initial:final", { output: [] });
    sc.step();
    const cause = "devtools/server/actors/descriptors/webextension.js#createFallbackDocument";
    sc.complete("triage:initial:final", {
      report: {
        cells: [
          { test: "c/browser_a.js", config: "linux", verdict: "still failing", cause, evidence: "timed out" },
          { test: "c/browser_b.js", config: "mac", verdict: "still failing", cause: `${cause} `, evidence: "timed out" },
          { test: "c/browser_c.js", config: "linux", verdict: "still failing", evidence: "timed out" },
        ],
        feedback: [],
      },
    });
    sc.step();
    const items = sc.state().items;
    assert.deepEqual(Object.keys(items).sort(), ["i-browser-a", "i-browser-c"]);
    assert.deepEqual(items["i-browser-a"].group.tests, ["c/browser_a.js", "c/browser_b.js"]);
    assert.deepEqual(items["i-browser-a"].group.configs, ["linux", "mac"]);
  });

  it("ends the request when there's nothing to fix", () => {
    const sc = tryPushFinished();
    sc.step();
    sc.complete("try-table:initial:final", { output: table() });
    sc.complete("collect:initial:final", { output: [] });
    sc.step();
    assert.equal(sc.state().step, "done");
  });
});

describe("4. investigate and fix", () => {
  it("someone active: take-it waits for you, take it lets the item go on", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    assert.deepEqual(sc.view().jobs.filter((j) => !j.end && !j.purpose.key.startsWith("test-plan:")).map((j) => j.purpose.key), ["prior-art:i-test-a"]);
    sc.complete("prior-art:i-test-a", { output: { bugs: [] } });
    sc.settle();
    assert.match(String(sc.plan("prior-art-verdict:i-test-a").agent?.vars?.facts), /^in \/state\/jobs\/j-\d+\/out.log$/);
    sc.complete("prior-art-verdict:i-test-a", { report: { verdict: "active", quote: "revision in review by janv", feedback: [] } });
    assert.deepEqual(sc.settle(), []);
    assert.deepEqual(sc.open(), ["take-it:i-test-a"]);
    sc.add({ type: "user-done", request: ID, key: "take-it:i-test-a" });
    assert.deepEqual(sc.settle(), ["wt:i-test-a"]);
    const wt = sc.plan("wt:i-test-a");
    assert.equal(wt.kind, "build");
    assert.deepEqual(wt.cli?.args, ["create", `${ID}-i-test-a`, "--base", "origin/main", "--build", "artifact"]);
  });

  it("someone active: what you say with take-it goes to its author, with what the other fix is", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    sc.complete("prior-art:i-test-a", { output: { bugs: [] } });
    sc.settle();
    sc.complete("prior-art-verdict:i-test-a", { report: { verdict: "active", quote: "revision in review by janv", feedback: [] } });
    sc.settle();
    sc.add({ type: "user-done", request: ID, key: "take-it:i-test-a", text: "Check whether their patch fixes the repeat failure." });
    sc.settle();
    sc.complete("wt:i-test-a", { output: { name: `${ID}-i-test-a`, path: `/wt/${ID}-i-test-a`, branch: `${ID}-i-test-a` } });
    sc.settle();
    assert.match(String(sc.plan("author:i-test-a:initial").agent?.vars?.failureSummary), /Someone else may be fixing this test \(revision in review by janv\)\. The user asked you to work on it anyway, saying: “Check whether their patch fixes the repeat failure\.”\.$/);
  });

  it("two groups of one test that haven't started are one: the first gets both failures, the second closes", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom"), { ...group("kb", "a/test_a.js", "bang"), configs: ["mac/opt-xpcshell"], taskIds: ["T2"] }]);
    assert.equal(sc.state().items["i-test-a-2"].state, "left as-is");
    const g = sc.state().items["i-test-a"].group;
    assert.equal(g.message, "boom | bang");
    assert.deepEqual(g.configs, ["linux/opt-xpcshell", "mac/opt-xpcshell"]);
    assert.deepEqual(g.taskIds, ["T1", "T2"]);
    assert.deepEqual(sc.view().jobs.filter((j) => !j.end && !j.purpose.key.startsWith("test-plan:")).map((j) => j.purpose.key), ["prior-art:i-test-a"]);
  });

  it("messages with \" | \" in them merge once: the next run doesn't find them as new groups", () => {
    const sc = workList([group("ka", "a/test_a.js", "monitorConsole | boom"), group("kb", "a/test_a.js", "monitorConsole | bang")]);
    assert.equal(sc.state().items["i-test-a"].group.message, "monitorConsole | boom | monitorConsole | bang");
    const before = sc.of("item-created").length;
    // Planned again: the same push's failures.
    sc.settle();
    assert.equal(sc.of("item-created").length, before);
  });

  it("a request has as many groups investigating in worktrees as it can run agents (4 here); reviewed ones don't count", () => {
    const tests = ["a", "b", "c", "d", "e", "f"];
    const sc = workList(tests.map((t) => group(`k${t}`, `a/test_${t}.js`, "boom")));
    for (const t of tests) sc.complete(`prior-art:i-test-${t}`, { output: { bugs: [] } });
    sc.settle();
    for (const t of tests) sc.complete(`prior-art-verdict:i-test-${t}`, { report: none });
    assert.deepEqual(sc.settle().sort(), ["wt:i-test-a", "wt:i-test-b", "wt:i-test-c", "wt:i-test-d"]);
    sc.complete("wt:i-test-a", { output: { name: `${ID}-i-test-a`, path: `/wt/${ID}-i-test-a`, branch: `${ID}-i-test-a` } });
    sc.settle();
    reviewed(sc, "i-test-a", "c1", "a/test_a.js");
    assert.ok(sc.view().byKey.has("wt:i-test-e"), "a's fix is reviewed: e gets its worktree");
    assert.ok(!sc.view().byKey.has("wt:i-test-f"));
  });

  it("with the free disk known, as many groups get a worktree as it has room for, 6 GB each over 20 GB, not as many as agents", () => {
    const tests = ["a", "b", "c", "d", "e", "f"];
    const sc = workList(tests.map((t) => group(`k${t}`, `a/test_${t}.js`, "boom")));
    sc.freeDiskGB = 39;
    for (const t of tests) sc.complete(`prior-art:i-test-${t}`, { output: { bugs: [] } });
    sc.settle();
    for (const t of tests) sc.complete(`prior-art-verdict:i-test-${t}`, { report: none });
    assert.deepEqual(sc.settle().sort(), ["wt:i-test-a", "wt:i-test-b", "wt:i-test-c"], "39 GB: room for 3 over 20 GB");
    sc.freeDiskGB = 1000;
    sc.complete("wt:i-test-a", { output: { name: `${ID}-i-test-a`, path: `/wt/${ID}-i-test-a`, branch: `${ID}-i-test-a` } });
    assert.deepEqual(sc.settle().filter((k) => k.startsWith("wt:")).sort(), ["wt:i-test-d", "wt:i-test-e", "wt:i-test-f"], "more than the 4 agents");
  });

  it("a test's group found after its first group started joins it, and the first group's author is told once its run ends", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    // A group found later (a try push's triage…), once the first one's author started.
    sc.add({ type: "item-created", request: ID, item: "i-test-a-2", folder: "a", group: { ...group("kb", "a/test_a.js", "bang"), configs: ["mac/opt-xpcshell"] } } as never);
    sc.settle();
    assert.equal(sc.state().items["i-test-a-2"].state, "left as-is");
    assert.deepEqual(sc.state().items["i-test-a"].group.late, ["bang"]);
    assert.deepEqual(Object.keys(sc.state().items), ["i-test-a", "i-test-a-2"], "boom isn't found again as a new group");
    sc.complete("author:i-test-a:initial", { report: fixed(["c1"]) });
    const started = sc.settle();
    const late = started.find((k) => k.startsWith("author:i-test-a:late:"))!;
    assert.ok(late, String(started));
    assert.ok(!started.some((k) => k.startsWith("import:")), "the fix waits for the author's answer");
    assert.match(sc.plan(late).agent?.message ?? "", /also failed with: "bang" \(the test's failures are now on linux\/opt-xpcshell, mac\/opt-xpcshell/);
    sc.complete(late, { report: fixed(["c2"]) });
    const next = sc.view().byKey.get(late)![0].job;
    assert.ok(sc.settle().includes(`import:${next}`), "told once");
  });

  it("failures of other tests an author reports become work items of their own, once; one an item has already isn't", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { otherFailures: [{ test: "a/test_c.js", message: "reads Fluent text before translation", configs: ["linux/opt"] }, { test: "a/test_a.js", message: "boom", configs: [] }] }) });
    sc.settle();
    const made = Object.values(sc.state().items).filter((i) => i.group.tests[0] === "a/test_c.js");
    assert.deepEqual(made.map((i) => [i.id, i.group.message, i.group.configs]), [["i-test-c", "reads Fluent text before translation", ["linux/opt"]]]);
    sc.settle();
    assert.equal(Object.values(sc.state().items).filter((i) => i.group.tests[0] === "a/test_c.js").length, 1);
  });

  it("a failure an author reports of a test another request has a work item for is left to that request, with a note", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    sc.testsElsewhere.set("a/test_c.js", "r-other");
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { otherFailures: [{ test: "a/test_c.js", message: "boom", configs: [] }, { test: "a/test_d.js", message: "boom", configs: [] }] }) });
    sc.settle();
    assert.deepEqual(Object.values(sc.state().items).map((i) => i.group.tests[0]).filter((t) => t !== "a/test_a.js"), ["a/test_d.js"]);
    assert.ok(sc.state().notes.some((n) => n.text === "a/test_c.js failed here too, but r-other has a work item for it: left to that request."));
  });

  it("failures reported by the author of an item moved to another request aren't this request's", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.add({ type: "groups-moved", request: ID, to: "r-other", items: ["i-test-a"] });
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { otherFailures: [{ test: "a/test_c.js", message: "boom", configs: [] }] }) });
    sc.settle();
    assert.ok(!Object.values(sc.state().items).some((i) => i.group.tests[0] === "a/test_c.js"));
  });

  it("outside a burndown, a failure an author reports in a test that failed only intermittently in the request's pushes is only noted", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.add({ type: "job-started", request: ID, job: "j-table", kind: "script", name: "failures.ts try-table", pid: 1, pidStartTime: 1, cmd: ["failures.ts"], cwd: "/s", codeVersion: "t", purpose: { key: "try-table:p1:final", what: "try-table", push: "p1" } } as EventInput);
    sc.outputs.set("j-table", JSON.stringify({ rev: "r", pushId: 1, project: "try", complete: true, pending: 0, configs: ["linux"], rows: [{ test: "a/test_c.js", config: "linux", result: "fail", failures: ["boom"], taskIds: ["T1"], passedOnRerun: true }], unparsed: [] }));
    sc.add({ type: "job-finished", request: ID, job: "j-table", exitCode: 0, durationMs: 1 });
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { otherFailures: [{ test: "a/test_c.js", message: "boom", configs: ["linux"] }, { test: "a/test_d.js", message: "boom", configs: [] }] }) });
    sc.settle();
    assert.deepEqual(Object.values(sc.state().items).map((i) => i.group.tests[0]).filter((t) => t !== "a/test_a.js"), ["a/test_d.js"]);
    assert.ok(sc.state().notes.some((n) => n.text.startsWith("a/test_c.js, reported by the author of i-test-a, failed only intermittently")));
  });

  it("an author's answer to a message it got while it ran waits for you", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const run = sc.view().byKey.get("author:i-test-a:initial")![0];
    sc.add({ type: "agent-message", request: ID, item: "i-test-a", job: run.job, session: run.sessionId!, msg: "c1", text: "Isn't this the same as the other item?" });
    sc.add({ type: "agent-message-delivered", request: ID, msg: "c1", at: "2026-10-15T09:00:00.000Z" });
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { disagreement: "No: it changes another tier." }) });
    const n = sc.state().needsUser.find((x) => x.key === `disagrees:${run.job}`);
    assert.equal(n?.action, "Its author answers your message");
    assert.equal(n?.detail, "No: it changes another tier.");
  });

  it("a message to a running author that ended before getting it resumes its session with it, once", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const run = sc.view().byKey.get("author:i-test-a:initial")![0];
    sc.add({ type: "agent-message", request: ID, item: "i-test-a", job: run.job, session: run.sessionId!, msg: "c1", text: "Also check macOS." });
    sc.add({ type: "agent-message", request: ID, item: "i-test-a", job: run.job, session: run.sessionId!, msg: "c2", text: "It got this one." });
    sc.add({ type: "agent-message-delivered", request: ID, msg: "c2", at: "2026-10-15T09:00:00.000Z" });
    sc.complete("author:i-test-a:initial", { report: fixed(["c1"]) });
    const started = sc.settle();
    const key = started.find((k) => k.includes(":message:"))!;
    assert.equal(key, "author:i-test-a:message:c1");
    assert.equal(sc.plan(key).agent?.sessionId, run.sessionId);
    assert.match(sc.plan(key).agent?.message ?? "", /^A message from the user, sent while you were working, that reached you only as your run ended, or not at all:\nAlso check macOS\.\n\nDo what it says/);
    sc.complete(key, { report: fixed(["c1"]) });
    assert.ok(!sc.settle().some((k) => k.includes(":message:")), "once");
  });

  it("gives each bug draft to the commits it's for: 3 patches, 2 bugs; filing one sets it on all the patches it's for", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom", 2)]);
    investigating(sc, "i-test-a");
    const product = { product: "Core", component: "DOM: Navigation", summary: "Fix", description: "d", bugType: "defect" };
    const harness = { product: "Testing", component: "Mochitest", summary: "Leak paths", description: "d", bugType: "enhancement" };
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1"), sha("2"), sha("3")], { bugDrafts: [{ commits: [sha("1").slice(0, 12), sha("2").slice(0, 12)], draft: product }, { commits: [sha("3")], draft: harness }] }) });
    const job = sc.view().byKey.get("author:i-test-a:initial")![0].job;
    sc.settle();
    sc.complete(`import:${job}`, {
      output: [...imported(sha("1"), "Bug XXXXXXX - Part 1, r=a.", ["a.cpp"]), ...imported(sha("2"), "Bug XXXXXXX - Part 2, r=a.", ["b.cpp"]), ...imported(sha("3"), "Bug XXXXXXX - Leak paths, r=b.", ["c.py"])],
    });
    const p = sc.state().patches;
    assert.deepEqual([p["p-test-a"].bugDraft, p["p-test-a-2"].bugDraft, p["p-test-a-3"].bugDraft], [product, product, harness]);
    assert.deepEqual(sc.settle().filter((k) => k.startsWith("lint-bug:")).sort(), [`lint-bug:${job}`, `lint-bug:${job}:1`]);
    for (const e of commandEffects({ v: 1, id: "c-bug", t: "2026-10-15T09:00:00.000Z", request: ID, cmd: "set-bug", patch: "p-test-a-2", bug: 777 } as Command, { config, state: sc.state(), view: sc.view(), exists: () => false, fingerprint: () => undefined, report: () => undefined, plan: () => undefined })) {
      if (e.type === "event") sc.add(e.event);
    }
    const after = sc.state().patches;
    assert.deepEqual([after["p-test-a"].bug, after["p-test-a-2"].bug, after["p-test-a-3"].bug], [777, 777, null]);
  });

  it("keeps the bug you gave against its author's commit still saying the bug it had, not one it moved the patch to", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const round = (author: string, commit: string, title: string, bug: number) => {
      const job = sc.complete(author, { report: fixed([commit]) });
      sc.settle();
      sc.complete(`import:${job}`, { output: imported(commit, title, ["a/test_a.js"], bug) });
      sc.settle();
      return sc.state().patches["p-test-a"];
    };
    round("author:i-test-a:initial", sha("1"), "Bug 11 - Fix, r=a.", 11);
    for (const e of commandEffects({ v: 1, id: "c-bug", t: "2026-10-15T09:00:00.000Z", request: ID, cmd: "set-bug", patch: "p-test-a", bug: 22 } as Command, { config, state: sc.state(), view: sc.view(), exists: () => false, fingerprint: () => undefined, report: () => undefined, plan: () => undefined })) {
      if (e.type === "event") sc.add(e.event);
    }
    const answer = (text: string) => {
      command(sc, { cmd: "comment-fix", patch: "p-test-a", text });
      return sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("author:i-test-a:comment:"))!.purpose.key;
    };
    const stale = round(answer("reword it"), sha("2"), "Bug 11 - Fix it, r=a.", 11);
    assert.deepEqual([stale.bug, stale.title], [22, "Bug 22 - Fix it, r=a."], "the bug it had before yours");
    const moved = round(answer("move it to bug 33"), sha("3"), "Bug 33 - Fix it, r=a.", 33);
    assert.deepEqual([moved.bug, moved.title, moved.bugFromYou], [33, "Bug 33 - Fix it, r=a.", undefined], "its author moved it");
  });

  it("makes patches only of the commits its author reported, not of another item's commit between them", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const harness = { product: "Testing", component: "Mochitest", summary: "Pre test commands", description: "d", bugType: "task" };
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1"), sha("3")], { bugDrafts: [{ commits: [sha("1")], draft: bugDraft }, { commits: [sha("3")], draft: harness }] }) });
    const job = sc.view().byKey.get("author:i-test-a:initial")![0].job;
    sc.settle();
    sc.complete(`import:${job}`, { output: [...imported(sha("1"), "Bug XXXXXXX - Mine, r=a.", ["a.py"]), ...imported(sha("2"), "Bug XXXXXXX - Another item's, r=b.", ["b.py"]), ...imported(sha("3"), "Bug XXXXXXX - Mine too, r=a.", ["c.py"])] });
    const patches = Object.values(sc.state().patches).filter((p) => p.item === "i-test-a");
    assert.deepEqual(patches.map((p) => [p.sha, p.bugDraft?.summary]), [[sha("1"), bugDraft.summary], [sha("3"), harness.summary]]);
  });

  it("gives one bug to patches of different items whose drafts are the same", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom"), group("kb", "b/test_b.js", "slow")]);
    const draft = { product: "Firefox Build System", component: "General", summary: "Traverse tiers in parallel", description: "d", bugType: "task" };
    sc.add({ type: "patch", request: ID, patch: "p-a", item: "i-test-a", sha: sha("1"), worktree: "/wt/a", title: "Bug XXXXXXX - A, r=x.", bug: null, bugDraft: draft } as never);
    sc.add({ type: "patch", request: ID, patch: "p-b", item: "i-test-b", sha: sha("2"), worktree: "/wt/b", title: "Bug XXXXXXX - B, r=x.", bug: null, bugDraft: { ...draft } } as never);
    sc.add({ type: "patch", request: ID, patch: "p-c", item: "i-test-b", sha: sha("3"), worktree: "/wt/b", title: "Bug XXXXXXX - C, r=x.", bug: null, bugDraft: { ...draft, summary: "Other" } } as never);
    for (const e of commandEffects({ v: 1, id: "c-bug", t: "2026-10-15T09:00:00.000Z", request: ID, cmd: "set-bug", patch: "p-b", bug: 778 } as Command, { config, state: sc.state(), view: sc.view(), exists: () => false, fingerprint: () => undefined, report: () => undefined, plan: () => undefined })) {
      if (e.type === "event") sc.add(e.event);
    }
    const after = sc.state().patches;
    assert.deepEqual([after["p-a"].bug, after["p-b"].bug, after["p-c"].bug], [778, 778, null]);
  });

  it("gives no bug to a patch its author dropped since, whose draft is the same as a kept one's", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    const draft = { product: "Testing", component: "Mozharness", summary: "Markers", description: "d", bugType: "task" };
    sc.add({ type: "patch", request: ID, patch: "p-old", item: "i-test-a", sha: sha("1"), worktree: "/wt/a", title: "Bug XXXXXXX - A, r=x.", bug: null, bugDraft: draft } as never);
    sc.add({ type: "patch", request: ID, patch: "p-new", item: "i-test-a", sha: sha("2"), worktree: "/wt/a", title: "Bug XXXXXXX - A, r=x.", bug: null, bugDraft: { ...draft } } as never);
    sc.add({ type: "item-patches", request: ID, item: "i-test-a", job: "j-x", patches: ["p-new"] });
    assert.deepEqual(sameBugDraft(sc.state(), "p-new").map((p) => p.id), ["p-new"]);
  });

  it("tells a new author about the request's fixes of product or harness code, which may fix its failure too, not those closed or test-only", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom"), group("kb", "b/test_b.js", "slow")]);
    investigating(sc, "i-test-a");
    sc.add({ type: "patch", request: ID, patch: "p-harness", item: "i-test-a", sha: sha("9"), worktree: `/wt/${ID}-i-test-a`, title: "Bug XXXXXXX - Shorten chaos mode's delays, r=xpcom.", bug: null, testOnly: false } as never);
    sc.add({ type: "patch", request: ID, patch: "p-test", item: "i-test-a", sha: sha("8"), worktree: `/wt/${ID}-i-test-a`, title: "Bug XXXXXXX - Wait in test_a.js, r=x.", bug: null, testOnly: true } as never);
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "reviewed" });
    investigating(sc, "i-test-b");
    const summary = String(sc.plan("author:i-test-b:initial").agent?.vars?.failureSummary);
    assert.match(summary, new RegExp(` Other fixes of this request change product or harness code, and may fix your failure too: ${sha("9").slice(0, 12)} "Bug XXXXXXX - Shorten chaos mode's delays, r=xpcom\\." \\(for test_a\\.js: \`git show ${sha("9").slice(0, 12)}\`\\)\\. First check whether one has your failure's cause; if it does, change nothing and report "left as-is", with its sha in \`coveredBy\`\\.`));
    assert.doesNotMatch(summary, /Wait in test_a/);
  });

  it("gives its authors the request's constraints with its text: a cause found already, a bug to check first", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom", 2)]);
    sc.add({ type: "config-set", request: ID, config: { ...sc.state().config, constraints: ["Bug 2096673 explains chaos mode timeouts on macOS."] } });
    investigating(sc, "i-test-a");
    assert.equal(sc.plan("author:i-test-a:initial").agent?.vars?.request, `${sc.state().text.trim()}” Its constraints, which stand over what you find: “Bug 2096673 explains chaos mode timeouts on macOS.`);
  });

  it("investigates in the worktree, imports the commits, lints, reviews; a bug draft doesn't ask you to file it yet", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom", 2)]);
    investigating(sc, "i-test-a");
    const author = sc.plan("author:i-test-a:initial");
    assert.equal(author.name, "investigate-and-fix");
    assert.equal(author.cwd, `/wt/${ID}-i-test-a`);
    assert.equal(author.agent?.resume, false);
    assert.match(String(author.agent?.vars?.failureSummary), /^"boom" on 1 configs, 2 failures\/week; the full group, with its configs and task ids, is in \/state\/requests\/.*\/data\/items\/i-test-a.json\.$/);
    assert.equal(author.agent?.vars?.request, sc.state().text.trim(), "the request as you wrote it, with any file it points at");
    assert.equal(sc.state().items["i-test-a"].state, "investigating");

    const draft = { product: "Core", component: "XPCOM", summary: "s", description: "d" };
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { bugDraft: draft, landsAfter: [{ what: "D123", reason: "uses its helper" }] }) });
    assert.equal(sc.state().items["i-test-a"].state, "fix verified locally");
    const job = sc.view().byKey.get("author:i-test-a:initial")![0].job;
    assert.deepEqual(sc.settle(), [`import:${job}`]);
    assert.deepEqual(sc.plan(`import:${job}`).cli?.args, ["import", "--cwd", `/wt/${ID}-i-test-a`, `${sha("1")}^..${sha("1")}`]);
    sc.complete(`import:${job}`, { output: imported(sha("1"), "Bug XXXXXXX - Fix test_a, r=smaug.", ["a/test_a.js"]) });
    const patch = sc.state().patches["p-test-a"];
    assert.equal(patch.bug, null);
    assert.deepEqual(patch.bugDraft, draft);
    assert.deepEqual(patch.deps.map((d) => d.needs), ["D123"]);
    assert.deepEqual(sc.settle().sort(), [`lint-bug:${job}`, `msg:p-test-a:${sha("1")}`]);
    sc.complete(`msg:p-test-a:${sha("1")}`, { output: "Bug XXXXXXX - Fix\n" });
    assert.deepEqual(sc.settle(), [`lint:p-test-a:${sha("1")}`]);
    sc.complete(`lint:p-test-a:${sha("1")}`, { output: lintOk });
    sc.complete(`lint-bug:${job}`, { output: lintOk });
    assert.deepEqual(sc.settle(), [`review:p-test-a:${job}`]);
    assert.deepEqual(sc.open(), []);
    const review = sc.plan(`review:p-test-a:${job}`);
    assert.deepEqual(review.agent?.vars, { sha: sha("1"), worktree: `/wt/${ID}-i-test-a`, report: `/state/requests/${ID}/reports/${job}.json`, comments: "" });
    assert.notEqual(review.agent?.sessionId, author.agent?.sessionId);
    assert.equal(sc.state().items["i-test-a"].state, "in critical review");
    sc.complete(`review:p-test-a:${job}`, { report: ok });
    sc.settle();
    assert.equal(sc.state().items["i-test-a"].state, "reviewed");
  });

  it("lint violations go back to the author at most twice, then come to you", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const session = sc.plan("author:i-test-a:initial").agent!.sessionId;
    let author = "author:i-test-a:initial";
    for (let round = 0; round < 3; round++) {
      const commit = sha(String(round + 1));
      sc.complete(author, { report: fixed([commit]) });
      sc.settle();
      const job = sc.view().byKey.get(author)!.at(-1)!.job;
      sc.complete(`import:${job}`, { output: imported(commit, "Bug 1 - Fix", ["a/test_a.js"], 1) });
      sc.settle();
      sc.complete(`msg:p-test-a:${commit}`, { output: "m" });
      sc.settle();
      sc.complete(`lint:p-test-a:${commit}`, { output: { ok: false, violations: [{ rule: "noAiAttribution", line: 3, text: "Co-Authored-By: Claude" }] } });
      const started = sc.settle();
      if (round < 2) {
        author = `author:i-test-a:lint:${job}`;
        assert.deepEqual(started, [author]);
        const plan = sc.plan(author);
        assert.equal(plan.agent?.resume, true);
        assert.equal(plan.agent?.sessionId, session);
        assert.equal(plan.name, "investigate-and-fix");
        assert.match(plan.agent?.message ?? "", /noAiAttribution \(line 3\): Co-Authored-By: Claude/);
      } else {
        assert.deepEqual(started, []);
        assert.ok(sc.open()[0].startsWith("failed:"));
        assert.equal(sc.state().items["i-test-a"].state, "blocked");
      }
    }
  });

  it("a run you started (your comment) gets its own lint rounds: the earlier ones don't count", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const bad = { output: { ok: false, violations: [{ rule: "noAiAttribution", line: 3, text: "Co-Authored-By: Claude" }] } };
    const round = (author: string, commit: string, lint: object) => {
      const job = sc.complete(author, { report: fixed([commit]) });
      sc.settle();
      sc.complete(`import:${job}`, { output: imported(commit, "Bug 1 - Fix", ["a/test_a.js"], 1) });
      sc.settle();
      sc.complete(`msg:p-test-a:${commit}`, { output: "m" });
      sc.settle();
      sc.complete(`lint:p-test-a:${commit}`, lint);
      return { job, started: sc.settle() };
    };
    // Two rounds used, the third version clean.
    let r = round("author:i-test-a:initial", sha("1"), bad);
    r = round(`author:i-test-a:lint:${r.job}`, sha("2"), bad);
    round(`author:i-test-a:lint:${r.job}`, sha("3"), { output: lintOk });
    command(sc, { cmd: "comment-fix", patch: "p-test-a", text: "reword it" });
    const answer = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("author:i-test-a:comment:"))!.purpose.key;
    r = round(answer, sha("4"), bad);
    assert.deepEqual(r.started, [`author:i-test-a:lint:${r.job}`], "back to its author, not to you");
    assert.notEqual(sc.state().items["i-test-a"].state, "blocked");
  });

  it("lint violations that came to you are answered once a later run of its author passes the lint", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const bad = { output: { ok: false, violations: [{ rule: "noAiAttribution", line: 3, text: "Co-Authored-By: Claude" }] } };
    const round = (author: string, commit: string, lint: object) => {
      const job = sc.complete(author, { report: fixed([commit]) });
      sc.settle();
      sc.complete(`import:${job}`, { output: imported(commit, "Bug 1 - Fix", ["a/test_a.js"], 1) });
      sc.settle();
      sc.complete(`msg:p-test-a:${commit}`, { output: "m" });
      sc.settle();
      sc.complete(`lint:p-test-a:${commit}`, lint);
      sc.settle();
      return job;
    };
    let job = round("author:i-test-a:initial", sha("1"), bad);
    job = round(`author:i-test-a:lint:${job}`, sha("2"), bad);
    round(`author:i-test-a:lint:${job}`, sha("3"), bad);
    assert.equal(sc.open().filter((k) => k.startsWith("failed:")).length, 1);
    command(sc, { cmd: "comment-fix", patch: "p-test-a", text: "fix the message" });
    const answer = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("author:i-test-a:comment:"))!.purpose.key;
    round(answer, sha("4"), { output: lintOk });
    assert.deepEqual(sc.open().filter((k) => k.startsWith("failed:")), []);
  });

  it("a commit message only a little long, or saying what its evidence doesn't show, goes back to its author twice, then on as it is, not to you", () => {
    for (const violation of [{ rule: "bodyLength", text: "body has 9 lines, max 8" }, { rule: "noHedging", text: "the dump doesn't show which call" }]) {
      const sc = workList([group("ka", "a/test_a.js", "boom")]);
      investigating(sc, "i-test-a");
      let author = "author:i-test-a:initial";
      for (let round = 0; round < 3; round++) {
        const commit = sha(String(round + 1));
        sc.complete(author, { report: fixed([commit]) });
        sc.settle();
        const job = sc.view().byKey.get(author)!.at(-1)!.job;
        sc.complete(`import:${job}`, { output: imported(commit, "Bug 1 - Fix", ["a/test_a.js"], 1) });
        sc.settle();
        sc.complete(`msg:p-test-a:${commit}`, { output: "m" });
        sc.settle();
        sc.complete(`lint:p-test-a:${commit}`, { output: { ok: false, violations: [violation] } });
        const started = sc.settle();
        if (round < 2) {
          author = `author:i-test-a:lint:${job}`;
          assert.deepEqual(started, [author]);
        } else {
          assert.ok(!started.some((k) => k.startsWith("author:")), "not sent back a third time");
          assert.ok(!sc.open().some((k) => k.startsWith("failed:")), "nothing for you");
          assert.notEqual(sc.state().items["i-test-a"].state, "blocked");
        }
      }
    }
  });

  it("a DEBUG commit among a fix's commits goes back to its author, before its bug or its lint", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { bugDraft }) });
    sc.settle();
    const job = sc.view().byKey.get("author:i-test-a:initial")![0].job;
    sc.complete(`import:${job}`, { output: imported(sha("1"), "Bug XXXXXXX - DEBUG - Log test_a, r=smaug.", ["a/test_a.js"]) });
    const resumed = `author:i-test-a:debug-commit:${job}`;
    assert.deepEqual(sc.settle(), [resumed]);
    assert.match(sc.plan(resumed).agent?.message ?? "", /is a DEBUG commit: it never lands/);
    assert.ok(![...sc.view().byKey.keys()].some((k) => k.startsWith("msg:") || k.startsWith("lint:")));
  });

  it("a fix without a bug or a draft goes back to its author once, before anything else; with a draft it goes on", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")]) });
    sc.settle();
    const job = sc.view().byKey.get("author:i-test-a:initial")![0].job;
    sc.complete(`import:${job}`, { output: imported(sha("1"), "Bug XXXXXXX - Fix test_a, r=smaug.", ["a/test_a.js"]) });
    const resumed = `author:i-test-a:bug:${job}`;
    assert.deepEqual(sc.settle(), [resumed]);
    const plan = sc.plan(resumed);
    assert.equal(plan.agent?.resume, true);
    assert.match(plan.agent?.message ?? "", /no bug: only annotation patches go under the meta bug/);
    assert.ok(![...sc.view().byKey.keys()].some((k) => k.startsWith("msg:") || k.startsWith("lint:") || k.startsWith("review:")));
    sc.complete(resumed, { report: fixed([sha("2")], { bugDraft }) });
    sc.settle();
    const again = sc.view().byKey.get(resumed)![0].job;
    sc.complete(`import:${again}`, { output: imported(sha("2"), "Bug XXXXXXX - Fix test_a, r=smaug.", ["a/test_a.js"]) });
    assert.deepEqual(sc.settle().sort(), [`lint-bug:${again}`, `msg:p-test-a:${sha("2")}`]);
    sc.complete(`msg:p-test-a:${sha("2")}`, { output: "Bug XXXXXXX - Fix\n" });
    sc.complete(`lint-bug:${again}`, { output: lintOk });
    assert.deepEqual(sc.settle(), [`lint:p-test-a:${sha("2")}`]);
    sc.complete(`lint:p-test-a:${sha("2")}`, { output: lintOk });
    assert.deepEqual(sc.settle(), [`review:p-test-a:${again}`]);
  });

  it("a reworded commit whose code a review accepted gets the lint again, no new critical review; changed code does", () => {
    for (const code of ["P1", "P2"]) {
      const sc = workList([group("ka", "a/test_a.js", "boom")]);
      investigating(sc, "i-test-a");
      const withCode = (c: string, patchId: string) => imported(c, "Bug 7 - Fix test_a, r=smaug.", ["a/test_a.js"], 7).map((x) => ({ ...x, patchId }));
      sc.complete("author:i-test-a:initial", { report: fixed([sha("1")]) });
      sc.settle();
      const first = sc.view().byKey.get("author:i-test-a:initial")![0].job;
      sc.complete(`import:${first}`, { output: withCode(sha("1"), "P1") });
      sc.settle();
      sc.complete(`msg:p-test-a:${sha("1")}`, { output: "Bug 7 - Fix\n" });
      sc.settle();
      sc.complete(`lint:p-test-a:${sha("1")}`, { output: lintOk });
      sc.settle();
      sc.complete(`review:p-test-a:${first}`, { report: ok });
      sc.settle();
      assert.equal(sc.state().items["i-test-a"].state, "reviewed");
      // You ask for a new message (or the factory for a bug): the author rewords its commit.
      const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "shorter message" }, "investigating");
      assert.ok(plan && plan !== "busy");
      plan.purpose.key = "author:i-test-a:continue:c-1";
      sc.startJob(plan);
      sc.complete("author:i-test-a:continue:c-1", { report: fixed([sha("2")]) });
      sc.settle();
      const second = sc.view().byKey.get("author:i-test-a:continue:c-1")![0].job;
      sc.complete(`import:${second}`, { output: withCode(sha("2"), code) });
      sc.settle();
      sc.complete(`msg:p-test-a:${sha("2")}`, { output: "Bug 7 - Fix\n" });
      sc.settle();
      sc.complete(`lint:p-test-a:${sha("2")}`, { output: lintOk });
      const next = sc.settle();
      if (code === "P1") {
        assert.deepEqual(next, []);
        assert.equal(sc.state().items["i-test-a"].state, "reviewed");
      } else {
        assert.deepEqual(next, [`review:p-test-a:${second}`]);
      }
    }
  });

  it("critical review findings go back to the author for at most 3 rounds, then come to you", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    let author = "author:i-test-a:initial";
    for (let round = 0; round < 4; round++) {
      const commit = sha(String(round + 1));
      sc.complete(author, { report: fixed([commit]) });
      sc.settle();
      const job = sc.view().byKey.get(author)!.at(-1)!.job;
      sc.complete(`import:${job}`, { output: imported(commit, "Bug 1 - Fix", ["a/test_a.js"], 1) });
      sc.settle();
      sc.complete(`msg:p-test-a:${commit}`, { output: "m" });
      sc.settle();
      sc.complete(`lint:p-test-a:${commit}`, { output: lintOk });
      sc.settle();
      sc.complete(`review:p-test-a:${job}`, { report: { verdict: "findings", findings: [{ severity: "must-fix", file: "a.js", line: 2, text: "guard on the victim's side" }], feedback: [] } });
      const started = sc.settle();
      if (round < 3) {
        author = `author:i-test-a:review:${job}`;
        assert.deepEqual(started, [author]);
        assert.match(sc.plan(author).agent?.message ?? "", /\[must-fix\] a.js:2 guard on the victim's side/);
        assert.equal(sc.state().items["i-test-a"].state, "review findings");
      } else {
        // It goes on into the stack; its findings wait for you on its row.
        assert.ok(!started.some((k) => k.startsWith("author:")));
        assert.equal(sc.state().items["i-test-a"].state, "reviewed");
        assert.equal(sc.state().needsUser[0].action, "No ok after 3 critical review rounds");
      }
    }
    // What accept-review does (commands.ts): it stays reviewed.
    const flag = sc.open()[0];
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "reviewed", detail: "accepted by you" });
    sc.add({ type: "user-done", request: ID, key: flag });
    sc.settle();
    assert.equal(sc.state().items["i-test-a"].state, "reviewed");
    assert.deepEqual(sc.open(), []);
  });

  it("a job you stopped stays stopped until a continue or retry reopens its key", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const commit = sha("1");
    sc.complete("author:i-test-a:initial", { report: fixed([commit]) });
    sc.settle();
    const author = sc.view().byKey.get("author:i-test-a:initial")!.at(-1)!.job;
    sc.complete(`import:${author}`, { output: imported(commit, "Bug 1 - Fix", ["a/test_a.js"], 1) });
    sc.settle();
    sc.complete(`msg:p-test-a:${commit}`, { output: "m" });
    sc.settle();
    const lint = sc.complete(`lint:p-test-a:${commit}`, { exitCode: -1, error: "cancelled by you" });
    assert.deepEqual(sc.settle(), []);
    sc.add({ type: "user-done", request: ID, key: `reopen:${lint}` });
    assert.deepEqual(sc.settle(), [`lint:p-test-a:${commit}`]);
  });

  it("after the review limit, your continue starts a new count of review rounds", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    let author = "author:i-test-a:initial";
    const round = (n: number) => {
      const commit = sha(String(n));
      sc.complete(author, { report: fixed([commit]) });
      sc.settle();
      const job = sc.view().byKey.get(author)!.at(-1)!.job;
      sc.complete(`import:${job}`, { output: imported(commit, "Bug 1 - Fix", ["a/test_a.js"], 1) });
      sc.settle();
      sc.complete(`msg:p-test-a:${commit}`, { output: "m" });
      sc.settle();
      sc.complete(`lint:p-test-a:${commit}`, { output: lintOk });
      sc.settle();
      sc.complete(`review:p-test-a:${job}`, { report: { verdict: "findings", findings: [{ severity: "must-fix", text: "racy" }], feedback: [] } });
      return { job, started: sc.settle() };
    };
    for (let n = 1; n <= 4; n++) {
      const { job } = round(n);
      author = `author:i-test-a:review:${job}`;
    }
    assert.equal(sc.state().items["i-test-a"].state, "reviewed");
    // What continue does (commands.ts): the author resumed with reason "continue".
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "keep the wait" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = author = "author:i-test-a:continue:c-1";
    sc.startJob(plan);
    const { job, started } = round(5);
    assert.deepEqual(started, [`author:i-test-a:review:${job}`]);
  });

  it("puts what an author's commit lands after on that commit's patch, its last one's when it doesn't say", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const landsAfter = [{ what: "D123", reason: "uses its helper" }, { what: "D456", reason: "builds on it", commit: sha("1").slice(0, 12) }];
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1"), sha("2")], { landsAfter }) });
    const job = sc.view().byKey.get("author:i-test-a:initial")![0].job;
    sc.settle();
    sc.complete(`import:${job}`, { output: [...imported(sha("1"), "Bug XXXXXXX - First, r=a.", ["a.py"]), ...imported(sha("2"), "Bug XXXXXXX - Second, r=a.", ["b.py"])] });
    const deps = (sha: string) => Object.values(sc.state().patches).find((p) => p.sha === sha)!.deps.map((d) => d.needs);
    assert.deepEqual([deps(sha("1")), deps(sha("2"))], [["D456"], ["D123"]]);
  });

  it("an author's report replaces what its earlier ones said the patch lands after", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { landsAfter: [{ what: "D123", reason: "uses its helper" }, { what: "D456", reason: "stale" }] }) });
    const job = sc.view().byKey.get("author:i-test-a:initial")![0].job;
    sc.settle();
    sc.complete(`import:${job}`, { output: imported(sha("1"), "Bug XXXXXXX - Fix test_a, r=smaug.", ["a/test_a.js"]) });
    assert.deepEqual(sc.state().patches["p-test-a"].deps.map((d) => d.needs), ["D123", "D456"]);
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "m" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-1";
    sc.startJob(plan);
    sc.complete("author:i-test-a:continue:c-1", { report: fixed([sha("1")], { landsAfter: [{ what: "D123", reason: "uses its helper" }] }) });
    const again = sc.view().byKey.get("author:i-test-a:continue:c-1")![0].job;
    sc.settle();
    sc.complete(`import:${again}`, { output: imported(sha("1"), "Bug XXXXXXX - Fix test_a, r=smaug.", ["a/test_a.js"]) });
    assert.deepEqual(sc.state().patches["p-test-a"].deps.map((d) => d.needs), ["D123"]);
  });

  it("puts what a commit its author moved lands after on that commit's patch, not on the one its place had", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1"), sha("2")]) });
    const job = sc.view().byKey.get("author:i-test-a:initial")![0].job;
    sc.settle();
    sc.complete(`import:${job}`, { output: [...imported(sha("1"), "Bug XXXXXXX - First, r=a.", ["a.py"]), ...imported(sha("2"), "Bug XXXXXXX - Second, r=a.", ["b.py"])] });
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "m" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-1";
    sc.startJob(plan);
    const landsAfter = [{ what: "the second commit", reason: "builds on it", commit: sha("4").slice(0, 12) }];
    sc.complete("author:i-test-a:continue:c-1", { report: fixed([sha("3"), sha("4")], { landsAfter }) });
    const again = sc.view().byKey.get("author:i-test-a:continue:c-1")![0].job;
    sc.settle();
    sc.complete(`import:${again}`, { output: [...imported(sha("3"), "Bug XXXXXXX - Second, r=a.", ["b.py"]), ...imported(sha("4"), "Bug XXXXXXX - First, r=a.", ["a.py"])] });
    assert.deepEqual(sc.state().patches["p-test-a"].deps.map((d) => d.needs), ["the second commit"]);
    assert.deepEqual(sc.state().patches["p-test-a-2"].deps, []);
  });

  it("asks an author whose commit lands after a patch of its own to list that patch in its commits", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")]) });
    const job = sc.view().byKey.get("author:i-test-a:initial")![0].job;
    sc.settle();
    sc.complete(`import:${job}`, { output: imported(sha("1"), "Bug XXXXXXX - Fix test_a, r=smaug.", ["a/test_a.js"]) });
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "m" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-1";
    sc.startJob(plan);
    const report = fixed([sha("2")], { landsAfter: [{ what: `${sha("1").slice(0, 12)} Fix test_a`, reason: "builds on it" }] });
    assert.throws(() => sc.complete("author:i-test-a:continue:c-1", { report }), (e: Error) => e instanceof InvalidReport && /^111111111111 is a patch of your own fix/.test(e.message));
  });

  it("an author that disagrees with your message waits for you, its answer on its job's line", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")]) });
    sc.settle();
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "fix the leak instead" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-1";
    sc.startJob(plan);
    sc.complete("author:i-test-a:continue:c-1", { report: fixed([sha("1")], { disagreement: "there is no leak" }) });
    const job = sc.view().byKey.get("author:i-test-a:continue:c-1")![0].job;
    assert.ok(sc.open().includes(`disagrees:${job}`));
    assert.equal(sc.state().jobs[job].outcome, "fix verified locally: disagrees with you: there is no leak", "its answer on its job's line");
    assert.ok(!sc.settle().includes(`import:${job}`), "nothing goes on");
    sc.add({ type: "user-done", request: ID, key: `disagrees:${job}` });
    assert.ok(sc.settle().includes(`import:${job}`), "go ahead with its patch");
  });

  it("an author that leaves you a decision asks it as a ⚑ on its group, which your answer to it clears", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { question: "Fix it in the harness instead? It would fix two other tests too." }) });
    const job = sc.view().byKey.get("author:i-test-a:initial")![0].job;
    const n = sc.state().needsUser.find((x) => x.key === `question:${job}`)!;
    assert.deepEqual([n.action, n.item, n.detail], ["Its author asks you", "i-test-a", "Fix it in the harness instead? It would fix two other tests too."]);
    assert.ok(!sc.settle().includes(`import:${job}`), "nothing goes on");
    command(sc, { cmd: "continue", item: "i-test-a", text: "Yes, in the harness." });
    assert.ok(!sc.open().includes(`question:${job}`), "answered");
  });

  it("an author's later report replaces its earlier question, and one you let its patch go ahead past isn't asked again", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const question = "Do you want the harness refactor? 6 of its callers would need changes.\n- No\n- Yes";
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { question }) });
    const first = sc.view().byKey.get("author:i-test-a:initial")![0].job;
    command(sc, { cmd: "continue", item: "i-test-a", text: "Study all the callers." });
    const asked = sc.view().jobs.find((j) => j.purpose.key.startsWith("author:i-test-a:continue:"))!;
    sc.complete(asked.purpose.key, { report: fixed([sha("1")], { question: "Do you want the harness refactor? 6 of its 89 callers finish late." }) });
    const flags = () => sc.state().needsUser.filter((n) => n.key.startsWith("question:")).map((n) => n.key);
    assert.deepEqual(flags(), [`question:${asked.job}`], `the earlier run's, question:${first}, is withdrawn`);
    command(sc, { cmd: "dismiss", key: `question:${asked.job}` });
    sc.settle();
    command(sc, { cmd: "continue", item: "i-test-a", text: "Reword the comment." });
    const again = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("author:i-test-a:continue:"))!;
    assert.notEqual(again.job, asked.job);
    assert.match(sc.plan(again.purpose.key).agent!.message!, /^You asked the user:\n\nDo you want the harness refactor\? 6 of its 89 callers finish late\.\n\nThey let your patch go ahead as it was: that's decided, don't ask it again\./, "told, so it doesn't ask it in other words");
    sc.complete(again.purpose.key, { report: fixed([sha("2")], { question: "Do you want the harness refactor? 6 of its 89 callers finish late." }) });
    assert.deepEqual(flags(), [], "you went ahead without it");
  });

  it("an author asking for a try repro while its fix isn't in the stack says what the push carries", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    linted(sc, "author:i-test-a:initial", sha("1"));
    sc.settle();
    command(sc, { cmd: "continue", item: "i-test-a", text: "Find why it still fails." });
    const key = sc.view().jobs.find((j) => j.purpose.key.startsWith("author:i-test-a:continue:"))!.purpose.key;
    const repro = { state: "needs a try repro", summary: "the race only shows on mac debug", profiles: [{ profile: "profile_test_a.js.json.gz", finding: "no marker says which race" }], profileGap: "no marker says which load won" } as const;
    assert.throws(() => sc.complete(key, { report: fixed([sha("d")], repro) }), (e: Error) => e instanceof InvalidReport && /^Your fix isn't in the stack \(111111111111\), .*list in `tryCommits` what the push carries/.test(e.message));
    sc.complete(key, { report: fixed([sha("d")], { ...repro, tryCommits: [sha("1"), sha("d")] }) });
    assert.equal(sc.state().items["i-test-a"].state, "waiting for a try repro");
  });

  // The author's commit through import and a clean lint; returns the author job.
  function linted(sc: Scenario, author: string, commit: string): string {
    sc.complete(author, { report: fixed([commit]) });
    sc.settle();
    const job = sc.view().byKey.get(author)!.at(-1)!.job;
    sc.complete(`import:${job}`, { output: imported(commit, "Bug 1 - Fix", ["a/test_a.js"], 1) });
    sc.settle();
    sc.complete(`msg:p-test-a:${commit}`, { output: "m" });
    sc.settle();
    sc.complete(`lint:p-test-a:${commit}`, { output: lintOk });
    return job;
  }
  const nit = { severity: "nit", file: "a.js", line: 2, text: "wordy comment" } as const;

  it("a review with must-fix findings sends the nits back with them", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const job = linted(sc, "author:i-test-a:initial", sha("1"));
    sc.settle();
    sc.complete(`review:p-test-a:${job}`, { report: { verdict: "findings", findings: [{ severity: "must-fix", file: "a.js", line: 5, text: "dead code" }, nit], feedback: [] } });
    assert.deepEqual(sc.settle(), [`author:i-test-a:review:${job}`]);
    const message = sc.plan(`author:i-test-a:review:${job}`).agent?.message ?? "";
    assert.match(message, /\[must-fix\] a.js:5 dead code/);
    assert.match(message, /\[nit\] a.js:2 wordy comment/);
  });

  it("a review with only nits gets one author pass, then only the lint, and the item is reviewed", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const job = linted(sc, "author:i-test-a:initial", sha("1"));
    sc.settle();
    sc.complete(`review:p-test-a:${job}`, { report: { verdict: "findings", findings: [nit], feedback: [] } });
    assert.equal(sc.of("note").length, 0, "the nits are in the review's report, on its job's line");
    assert.equal(sc.state().jobs[sc.view().byKey.get(`review:p-test-a:${job}`)![0].job].outcome, "findings: 1 nit");
    const nits = `author:i-test-a:nits:${job}`;
    assert.deepEqual(sc.settle(), [nits]);
    assert.match(sc.plan(nits).agent?.message ?? "", /\[nit\] a.js:2 wordy comment[\s\S]*address those that make the patch better[\s\S]*in one line each/);
    assert.match(sc.plan(nits).agent?.message ?? "", /^A critical reviewer/, "no D number before it's submitted");
    assert.equal(sc.state().items["i-test-a"].state, "review findings");
    const second = linted(sc, nits, sha("2"));
    assert.ok(!sc.settle().some((k) => k.startsWith("review:") || k.startsWith("author:")), "no second review");
    assert.ok(!sc.view().byKey.has(`review:p-test-a:${second}`));
    assert.equal(sc.state().items["i-test-a"].state, "reviewed");
    assert.deepEqual(sc.open(), []);
  });

  it("a nits pass that is blocked or fails comes to you", () => {
    for (const blocked of [true, false]) {
      const sc = workList([group("ka", "a/test_a.js", "boom")]);
      investigating(sc, "i-test-a");
      const job = linted(sc, "author:i-test-a:initial", sha("1"));
      sc.settle();
      sc.complete(`review:p-test-a:${job}`, { report: { verdict: "findings", findings: [nit], feedback: [] } });
      const nits = `author:i-test-a:nits:${job}`;
      assert.deepEqual(sc.settle(), [nits]);
      if (blocked) sc.complete(nits, { report: { ...fixed([]), state: "blocked", summary: "can't reword it" } });
      else {
        sc.complete(nits, { error: "invalid report: $.commits: required" });
        sc.settle();
        sc.complete(nits, { error: "invalid report: $.commits: required" });
      }
      assert.deepEqual(sc.settle(), []);
      assert.equal(sc.state().items["i-test-a"].state, "blocked");
      assert.ok(sc.open()[0].startsWith("failed:"));
    }
  });

  it("an author that stopped asks nothing anymore once its item moved on with a later run of it", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([], { state: "blocked" }) });
    sc.settle();
    const flag = sc.open().find((k) => k.startsWith("failed:"))!;
    assert.ok(flag, "asked while it's blocked");
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "go on" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-1";
    sc.startJob(plan);
    sc.settle();
    assert.ok(sc.open().includes(flag), "not while its next run runs");
    sc.complete("author:i-test-a:continue:c-1", { report: fixed([sha("1")]) });
    sc.settle();
    assert.ok(!sc.open().includes(flag));
  });

  const dryOut = { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] };
  // The author asks for a try push; returns its job and the push plan's key.
  // An author you've been talking to: it gets the push it asks for.
  function asking(sc: Scenario): { job: string; planKey: string } {
    sc.complete("author:i-test-a:initial", { report: fixed([], { state: "blocked" }) });
    sc.settle();
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "push it on linux" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-1";
    sc.startJob(plan);
    sc.complete("author:i-test-a:continue:c-1", { report: fixed([sha("1")], { tryRequest: "test_a.js on linux debug, to see the race", bugDraft }) });
    const job = sc.view().byKey.get("author:i-test-a:continue:c-1")![0].job;
    const planKey = `plan:asked:i-test-a:${job}`;
    // Its fix's critical review first: the push tests what it passed.
    assert.deepEqual(sc.settle(), [`import:${job}`], "review first");
    sc.complete(`import:${job}`, { output: imported(sha("1"), "Bug XXXXXXX - Fix a/test_a.js, r=smaug.", ["a/test_a.js"], null) });
    sc.settle();
    sc.complete(`msg:p-test-a:${sha("1")}`, { output: "Bug XXXXXXX - Fix\n\nBody.\n" });
    sc.settle();
    sc.complete(`lint:p-test-a:${sha("1")}`, { output: lintOk });
    if (sc.view().jobs.some((j) => j.purpose.key === `lint-bug:${job}` && !j.end)) sc.complete(`lint-bug:${job}`, { output: lintOk });
    sc.settle();
    assert.ok(!sc.view().byKey.has("wt:asked"), "no push while it's in review");
    sc.complete(`review:p-test-a:${job}`, { report: ok });
    // In the request's worktree of asked pushes, its commits on today's central.
    assert.deepEqual(sc.settle().filter((k) => !k.startsWith("test-plan:")), ["wt:asked"]);
    sc.complete("wt:asked", { output: { name: `${ID}-asked`, path: `/wt/${ID}-asked`, branch: `${ID}-asked` } });
    const tag = `i-test-a-${shortHash([job]).slice(0, 4)}`;
    assert.deepEqual(sc.settle(), [`try-branch:asked:${tag}`]);
    assert.deepEqual(sc.plan(`try-branch:asked:${tag}`).cli?.args, ["assemble", "--cwd", `/wt/${ID}-asked`, "--branch", `${ID}-asked-${tag.replace(/^i-/, "")}`, "--base", config.baseRef, "--leave-conflict", sha("1")]);
    sc.complete(`try-branch:asked:${tag}`, { output: { branch: `${ID}-asked-${tag.replace(/^i-/, "")}`, head: sha("2"), commits: [{ sha: sha("1"), newSha: sha("2") }] } });
    assert.deepEqual(sc.settle(), [planKey]);
    return { job, planKey };
  }

  it("a try push its author asks for is planned on its commits on today's central, approved by you once its fix passed critical review, and its results resume the author", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    // One made for an earlier ask: what changed since is compared with it.
    sc.add({ type: "try-planned", request: ID, push: "test-a-ask-1111", purpose: "p", command: ["./mach", "try", "fuzzy"] });
    sc.startJob({ purpose: { key: "dry-run:test-a-ask-1111", what: "dry-run", push: "test-a-ask-1111", args: ["fuzzy"], cwd: "/wt/s" }, kind: "script", name: "try.ts dry-run", cwd: "/wt/s", cli: { tool: "try.ts", args: [] } });
    sc.complete("dry-run:test-a-ask-1111", { output: { ...dryOut, commits: ["c0ffee"] } });
    sc.add({ type: "user-done", request: ID, key: "approve-push:test-a-ask-1111" });
    sc.add({ type: "try-pushed", request: ID, push: "test-a-ask-1111", rev: "old", url: "u" });
    sc.add({ type: "try-finished", request: ID, push: "test-a-ask-1111", result: "failures", summary: "1 failure" });
    // An earlier run's ask still waiting for your approval: this one's replaces it.
    sc.add({ type: "try-planned", request: ID, push: "test-a-ask-0000", purpose: "p", command: ["./mach", "try", "fuzzy"] });
    sc.add({ type: "needs-user", request: ID, key: "approve-push:test-a-ask-0000", action: "Approve", detail: "", item: "i-test-a" });
    const { job, planKey } = asking(sc);
    const plan = sc.plan(planKey);
    assert.equal(plan.name, "plan-try-pushes");
    assert.equal(plan.cwd, `/wt/${ID}-asked`);
    assert.equal(plan.agent?.vars?.branch, `${ID}-asked-test-a-${shortHash([job]).slice(0, 4)}`);
    assert.equal(plan.agent?.vars?.worktree, `/wt/${ID}-asked`);
    assert.match(String(plan.agent?.vars?.goal), /what the author of a\/test_a.js asked for: test_a.js on linux debug, to see the race/);
    sc.complete(planKey, { report: { pushes: [{ purpose: "p", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const push = `test-a-ask-${shortHash([job]).slice(0, 4)}`;
    assert.deepEqual(sc.settle(), [`dry-run:${push}`]);
    const args = sc.plan(`dry-run:${push}`).cli?.args ?? [];
    assert.equal(args[args.indexOf("--ref") + 1], `${ID}-asked-test-a-${shortHash([job]).slice(0, 4)}`);
    sc.complete(`dry-run:${push}`, { output: dryOut });
    sc.settle();
    assert.deepEqual(sc.open().filter((k) => k.startsWith("approve-push:")), [`approve-push:${push}`]);
    assert.ok(sc.state().pushes["test-a-ask-0000"].withdrawn, "the earlier ask is withdrawn");
    const since = [...sc.view().byKey.keys()].find((k) => k.startsWith("since:asked:i-test-a:test-a-ask-1111:"));
    assert.ok(since, "its changes since the push of its earlier ask, for its row");
    assert.deepEqual(JSON.parse(sc.plan(since).files![0].content).old, ["c0ffee"]);
    assert.equal(sc.state().needsUser.find((n) => n.key === `approve-push:${push}`)?.item, "i-test-a", "its group waits for it");
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    assert.deepEqual(sc.settle(), [`push:${push}`]);
    sc.complete(`push:${push}`, { output: { rev: "fed" } });
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    const waiting = sc.settle();
    assert.ok(!waiting.some((k) => k.startsWith("author:") || k.startsWith("review:") || k.startsWith("import:")), String(waiting));
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "2 failures" });
    const resumed = `author:i-test-a:asked:${job}`;
    const started = sc.settle();
    assert.ok(started.includes(resumed));
    // Its results read too, for its row to say where each test that failed went.
    assert.ok(started.includes(`try-table:${push}:final`), String(started));
    sc.complete(`try-table:${push}:final`, { output: { rev: "fed", complete: true, pending: 0, configs: [], rows: [{ test: "b/test_b.js", config: "linux/debug", result: "fail", failures: ["x"], taskIds: ["t"] }], unparsed: [] } });
    sc.settle();
    // With its message and its jobs, as try.html shows a test.
    assert.deepEqual(sc.state().pushes[push].failing, [{ test: "b/test_b.js", configs: ["linux/debug"], jobs: 1, failures: ["x"] }]);
    const r = sc.plan(resumed);
    assert.equal(r.agent?.resume, true);
    assert.equal(r.agent?.sessionId, sc.plan("author:i-test-a:initial").agent?.sessionId);
    assert.match(r.agent?.message ?? "", /^The try push you asked for ran: fed \(2 failures\)\./);
    assert.equal(sc.state().stacks.root, undefined, "not in a stack while its push runs");
    // Its next report, without a tryRequest, goes on to import and review.
    sc.complete(resumed, { report: fixed([sha("2")]) });
    const next = sc.view().byKey.get(resumed)![0].job;
    assert.ok(sc.settle().includes(`import:${next}`));
  });

  it("a try push its author asks for on its own isn't made: with commits it goes on to review, without it's told once to add DEBUG commits", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { tryRequest: "linux debug" }) });
    const job = sc.view().byKey.get("author:i-test-a:initial")![0].job;
    assert.ok(sc.settle().includes(`import:${job}`));
    assert.ok(![...sc.view().byKey.keys()].some((k) => k.startsWith("plan:asked:")));

    const sc2 = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc2, "i-test-a");
    sc2.complete("author:i-test-a:initial", { report: fixed([], { state: "blocked", tryRequest: "linux debug" }) });
    const job2 = sc2.view().byKey.get("author:i-test-a:initial")![0].job;
    const told = `author:i-test-a:no-push:${job2}`;
    assert.deepEqual(sc2.settle(), [told]);
    assert.match(sc2.plan(told).agent?.message ?? "", /no try push for one fix[^]*"needs a try repro"/);
    sc2.complete(told, { report: fixed([], { state: "blocked", tryRequest: "linux debug again" }) });
    assert.deepEqual(sc2.settle(), [], "told once");
  });

  it("a try push its author asks for after your comment on its patch is one you asked for: prepared like after a message", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([], { state: "blocked" }) });
    sc.settle();
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "comment", { message: "push only the fix on media-nogpu" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:comment:c-2";
    sc.startJob(plan);
    sc.complete("author:i-test-a:comment:c-2", { report: fixed([sha("1")], { tryRequest: "the fix alone on media-nogpu" }) });
    // Made once its fix is reviewed (asking's steps), not told there's no push of its own.
    const job = sc.view().byKey.get("author:i-test-a:comment:c-2")![0].job;
    assert.deepEqual(sc.settle(), [`import:${job}`]);
    assert.ok(!sc.view().byKey.has(`author:i-test-a:no-push:${job}`));
  });

  it("a try push its author asks for tests its fix as review left it: a must-fix finding's amended commit, not the one that asked", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([], { state: "blocked" }) });
    sc.settle();
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "push it on linux" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-1";
    sc.startJob(plan);
    sc.complete("author:i-test-a:continue:c-1", { report: fixed([sha("1")], { tryRequest: "linux debug", bugDraft }) });
    const ask = sc.view().byKey.get("author:i-test-a:continue:c-1")![0].job;
    sc.settle();
    const round = (job: string, commit: string, review: object) => {
      sc.complete(`import:${job}`, { output: imported(commit, "Bug XXXXXXX - Fix a/test_a.js, r=smaug.", ["a/test_a.js"], null) });
      sc.settle();
      sc.complete(`msg:p-test-a:${commit}`, { output: "Bug XXXXXXX - Fix\n\nBody.\n" });
      sc.settle();
      sc.complete(`lint:p-test-a:${commit}`, { output: lintOk });
      if (sc.view().jobs.some((j) => j.purpose.key === `lint-bug:${job}` && !j.end)) sc.complete(`lint-bug:${job}`, { output: lintOk });
      sc.settle();
      sc.complete(`review:p-test-a:${job}`, { report: review });
      return sc.settle();
    };
    assert.deepEqual(round(ask, sha("1"), { verdict: "findings", findings: [{ severity: "must-fix", text: "racy" }], feedback: [] }), [`author:i-test-a:review:${ask}`]);
    const amended = sc.complete(`author:i-test-a:review:${ask}`, { report: fixed([sha("3")], { bugDraft }) });
    sc.settle();
    const started = round(amended, sha("3"), ok).filter((k) => !k.startsWith("test-plan:"));
    assert.deepEqual(started, ["wt:asked"], "its push, still asked for");
    sc.complete("wt:asked", { output: { name: `${ID}-asked`, path: `/wt/${ID}-asked`, branch: `${ID}-asked` } });
    const tag = `i-test-a-${shortHash([ask]).slice(0, 4)}`;
    assert.deepEqual(sc.settle(), [`try-branch:asked:${tag}`]);
    assert.equal(sc.plan(`try-branch:asked:${tag}`).cli?.args.at(-1), sha("3"));
  });

  it("an author's ask that a later run of its own went past isn't made", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const { planKey } = asking(sc);
    // Told something else before its push was planned: that later run asks for nothing.
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "drop the push, keep the wait" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-9";
    sc.startJob(plan);
    const later = sc.complete("author:i-test-a:continue:c-9", { report: fixed([sha("4")], { bugDraft }) });
    sc.settle();
    // Its fix reviewed: nothing else holds a push back.
    sc.complete(`import:${later}`, { output: imported(sha("4"), "Bug XXXXXXX - Fix a/test_a.js, r=smaug.", ["a/test_a.js"], null) });
    sc.settle();
    sc.complete(`msg:p-test-a:${sha("4")}`, { output: "Bug XXXXXXX - Fix\n\nBody.\n" });
    sc.settle();
    sc.complete(`lint:p-test-a:${sha("4")}`, { output: lintOk });
    if (sc.view().jobs.some((j) => j.purpose.key === `lint-bug:${later}` && !j.end)) sc.complete(`lint-bug:${later}`, { output: lintOk });
    sc.settle();
    sc.complete(`review:p-test-a:${later}`, { report: ok });
    sc.settle();
    assert.equal(sc.state().items["i-test-a"].state, "reviewed");
    sc.complete(planKey, { report: { pushes: [{ purpose: "p", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const started = sc.settle();
    assert.ok(!started.some((k) => k.startsWith("dry-run:")), String(started));
    assert.ok(sc.view().byKey.has(`import:${later}`));
  });

  it("a try push of DEBUG commits its author asks for goes as they are, without a review", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([], { state: "blocked" }) });
    sc.settle();
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "log it on try" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-3";
    sc.startJob(plan);
    sc.complete("author:i-test-a:continue:c-3", { report: fixed([sha("1")], { tryRequest: "the logging on linux", tryCommits: [sha("9")] }) });
    assert.deepEqual(sc.settle(), ["wt:asked"]);
  });

  it("a try push its author asked for that you revise goes back to its planner, after a later run of its author that answered something else", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const { job, planKey } = asking(sc);
    sc.complete(planKey, { report: { pushes: [{ purpose: "p", tryArgs: ["fuzzy", "-q", "x"], rebuild: 1 }], feedback: [] } });
    const push = `test-a-ask-${shortHash([job]).slice(0, 4)}`;
    sc.settle();
    sc.complete(`dry-run:${push}`, { output: dryOut });
    sc.settle();
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "move that line" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-2";
    sc.startJob(plan);
    sc.complete("author:i-test-a:continue:c-2", { report: fixed([sha("1")]) });
    const later = sc.view().byKey.get("author:i-test-a:continue:c-2")![0].job;
    sc.settle();
    sc.complete(`import:${later}`, { output: imported(sha("1"), "Bug XXXXXXX - Fix a/test_a.js, r=smaug.", ["a/test_a.js"], null) });
    sc.settle();
    sc.complete(`review:p-test-a:${later}`, { report: ok });
    sc.settle();
    sc.add({ type: "try-declined", request: ID, push, text: "why both?", replan: true });
    assert.ok(sc.settle().some((k) => k.startsWith(`${planKey}:revise:`)));
  });

  it("a try push its author asked for that you decline resumes it with your text; discarding one says nothing", () => {
    for (const text of ["not worth it", "discarded"]) {
      const sc = workList([group("ka", "a/test_a.js", "boom")]);
      investigating(sc, "i-test-a");
      const { job, planKey } = asking(sc);
      sc.complete(planKey, { report: { pushes: [1, 2].map((n) => ({ purpose: `p${n}`, tryArgs: ["fuzzy", "-q", `x${n}`], rebuild: 5 })), feedback: [] } });
      const h = shortHash([job]).slice(0, 4);
      const dries = sc.settle();
      assert.deepEqual(dries, [`dry-run:test-a-ask-${h}-1`, `dry-run:test-a-ask-${h}-2`]);
      for (const d of dries) sc.complete(d, { output: dryOut });
      sc.settle();
      sc.add({ type: "try-declined", request: ID, push: `test-a-ask-${h}-1`, text });
      assert.deepEqual(sc.settle(), []);
      sc.add({ type: "try-declined", request: ID, push: `test-a-ask-${h}-2`, text: "discarded" });
      const resumed = `author:i-test-a:asked:${job}`;
      assert.deepEqual(sc.settle(), [resumed]);
      const message = sc.plan(resumed).agent?.message ?? "";
      if (text === "discarded") assert.match(message, /^The user didn't make the try push you asked for\. Go on without it/);
      else assert.match(message, /^The user didn't make the try push you asked for: “not worth it”\./);
    }
  });

  it("after your message to its author, its unchanged patch is reviewed again: your message may answer the findings", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const job = linted(sc, "author:i-test-a:initial", sha("1"));
    sc.settle();
    sc.complete(`review:p-test-a:${job}`, { report: { verdict: "findings", findings: [{ severity: "must-fix", text: "nobody ran it" }], feedback: [] } });
    const again = `author:i-test-a:review:${job}`;
    sc.settle();
    sc.complete(again, { report: fixed([sha("1")], { summary: "can't run it here" }) });
    const second = sc.view().byKey.get(again)![0].job;
    sc.settle();
    sc.complete(`import:${second}`, { output: imported(sha("1"), "Bug 1 - Fix", ["a/test_a.js"], 1) });
    sc.settle();
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "run it on a display" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-1";
    sc.startJob(plan);
    sc.complete("author:i-test-a:continue:c-1", { report: fixed([sha("1")], { summary: "ran it: 0 of 6 with the fix" }) });
    const third = sc.view().byKey.get("author:i-test-a:continue:c-1")![0].job;
    sc.settle();
    sc.complete(`import:${third}`, { output: imported(sha("1"), "Bug 1 - Fix", ["a/test_a.js"], 1) });
    assert.ok(sc.settle().includes(`review:p-test-a:${third}`));
  });

  it("an author that leaves its patch unchanged after a review's findings comes to you instead of another review, once", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const job = linted(sc, "author:i-test-a:initial", sha("1"));
    sc.settle();
    const review = sc.complete(`review:p-test-a:${job}`, { report: { verdict: "findings", findings: [{ severity: "must-fix", text: "racy" }], feedback: [] } });
    const again = `author:i-test-a:review:${job}`;
    assert.deepEqual(sc.settle(), [again]);
    sc.complete(again, { report: fixed([sha("1")], { summary: "the race can't happen" }) });
    const second = sc.view().byKey.get(again)![0].job;
    sc.settle();
    sc.complete(`import:${second}`, { output: imported(sha("1"), "Bug 1 - Fix", ["a/test_a.js"], 1) });
    assert.deepEqual(sc.settle(), ["wt:root"], "the same commit's lint stands; no new review, on to the stack");
    assert.ok(!sc.view().byKey.has(`review:p-test-a:${second}`));
    assert.deepEqual(sc.open(), [`failed:${review}`]);
    const flag = sc.state().needsUser[0];
    assert.equal(flag.action, "Its author left the patch unchanged after the critical review");
    assert.equal(flag.detail, "the race can't happen");
    assert.equal(flag.item, "i-test-a");
    assert.equal(sc.state().items["i-test-a"].state, "reviewed", "into the stack all the same, the question on its row");
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "reviewed", detail: "accepted by you" });
    sc.add({ type: "user-done", request: ID, key: `failed:${review}` });
    assert.deepEqual(sc.settle(), [], "no review");
    assert.deepEqual(sc.open(), [], "not raised again once answered");
    assert.equal(sc.state().items["i-test-a"].state, "reviewed");
  });

  it("an author that leaves it as is ends the item; a blocked one comes to you", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom"), group("kb", "b/test_b.js", "bang")]);
    investigating(sc, "i-test-a");
    investigating(sc, "i-test-b");
    sc.complete("author:i-test-a:initial", { report: { ...fixed([]), state: "left as-is", summary: "fixed on central" } });
    sc.complete("author:i-test-b:initial", { report: { ...fixed([]), state: "blocked", summary: "needs a mac" } });
    // The closed group's worktree goes right away; the blocked one's stays for you.
    assert.deepEqual(sc.settle(), ["remove:r-20261015-test-i-test-a"]);
    assert.deepEqual(sc.plan("remove:r-20261015-test-i-test-a").cli?.args, ["remove", "r-20261015-test-i-test-a"]);
    assert.equal(sc.state().items["i-test-a"].state, "left as-is");
    assert.equal(sc.state().items["i-test-b"].state, "blocked");
    assert.equal(sc.state().needsUser.find((n) => n.item === "i-test-b")?.detail, "needs a mac");
  });
});

describe("a bug an author names", () => {
  it("may be an inactive one closed as INCOMPLETE, which you reopen", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    sc.incompleteBugs.add(1800000);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")]) });
    sc.settle();
    const author = sc.view().byKey.get("author:i-test-a:initial")![0].job;
    sc.complete(`import:${author}`, { output: imported(sha("1"), "Bug 1800000 - Fix a/test_a.js, r=smaug.", ["a/test_a.js"], 1800000) });
    sc.settle();
    assert.ok(sc.view().byKey.has(`msg:p-test-a:${sha("1")}`), "checked on as usual");
    assert.equal(sc.state().needsUser.find((n) => n.key === "reopen-bug:1800000")?.action, "Reopen bug 1800000", "for you to reopen");
  });

  it("can't be a FIXED one: it goes back to the author, then to you", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    sc.resolvedBugs.add(2026600);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")]) });
    sc.settle();
    const author = sc.view().byKey.get("author:i-test-a:initial")![0].job;
    sc.complete(`import:${author}`, { output: imported(sha("1"), "Bug 2026600 - Fix a/test_a.js, r=smaug.", ["a/test_a.js"], 2026600) });
    sc.settle();
    const told = sc.view().jobs.find((j) => j.purpose.key === `author:i-test-a:bug-resolved:${author}`)!;
    assert.match(sc.plan(told.purpose.key).agent?.message ?? "", /names bug 2026600 \(“bug 2026600”, RESOLVED FIXED\), which is already fixed/);
    assert.ok(!sc.view().jobs.some((j) => j.purpose.key.startsWith("lint:")), "nothing checked further meanwhile");
    // Named again: you decide.
    const again = sc.complete(told.purpose.key, { report: fixed([sha("2")]) });
    sc.settle();
    sc.complete(`import:${again}`, { output: imported(sha("2"), "Bug 2026600 - Fix a/test_a.js, r=smaug.", ["a/test_a.js"], 2026600) });
    sc.settle();
    assert.ok(sc.open().includes("bug-resolved:p-test-a"));
  });
});

describe("failures", () => {
  it("retries a script once, then blocks it and shows you the error", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    sc.complete("prior-art:i-test-a", { exitCode: 1, error: "bugzilla is down" });
    assert.deepEqual(sc.step(), ["prior-art:i-test-a"]);
    assert.deepEqual(sc.plan("prior-art:i-test-a").cli?.args, ["prior-art", "a/test_a.js"]);
    const second = sc.complete("prior-art:i-test-a", { exitCode: 1, error: "bugzilla is still down" });
    assert.deepEqual(sc.step(), []);
    const n = sc.state().needsUser[0];
    assert.equal(n.key, `failed:${second}`);
    assert.equal(n.detail, "bugzilla is still down");
    assert.equal(n.job, second);
    assert.equal(sc.state().items["i-test-a"].state, "blocked");
    assert.deepEqual(sc.step(), []);
  });

  it("resumes an agent whose report doesn't match its schema with the errors, once", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const session = sc.plan("author:i-test-a:initial").agent!.sessionId;
    sc.complete("author:i-test-a:initial", { error: "invalid report: $.commits: required" });
    assert.deepEqual(sc.step(), ["author:i-test-a:initial"]);
    const retry = sc.plan("author:i-test-a:initial");
    assert.equal(retry.agent?.resume, true);
    assert.equal(retry.agent?.sessionId, session);
    assert.match(retry.agent?.message ?? "", /\$\.commits: required/);
    sc.complete("author:i-test-a:initial", { error: "invalid report: $.commits: required" });
    sc.step();
    assert.ok(sc.open()[0].startsWith("failed:"));
  });

  it("does nothing after you cancel a job", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    sc.complete("prior-art:i-test-a", { exitCode: 143, error: "cancelled by you" });
    assert.deepEqual(sc.step(), []);
    assert.deepEqual(sc.open(), []);
  });
});

// Two reviewed items in one folder, ready for step 5.
function twoReviewed(reportA?: object): Scenario {
  const sc = workList([group("ka", "a/test_a.js", "boom", 3), group("kb", "a/test_b.js", "bang", 1)]);
  investigating(sc, "i-test-a");
  investigating(sc, "i-test-b");
  reviewed(sc, "i-test-a", sha("1"), "a/test_a.js", reportA ? { report: reportA } : {});
  reviewed(sc, "i-test-b", sha("2"), "a/test_b.js", { title: "Bug 22 - Fix test_b, r=smaug.", bug: 22 });
  return sc;
}

// twoReviewed, assembled, ordered b then a, reviewed and summarized: step 6.
function stacked(reportA?: object, config?: Record<string, unknown>, before?: (sc: Scenario) => void): Scenario {
  const sc = twoReviewed(reportA);
  before?.(sc);
  if (config) sc.add({ type: "config-set", request: ID, config: { ...sc.state().config, ...config } });
  // Git, mach try and file-info only: no build.
  assert.deepEqual(sc.plan("wt:root").cli?.args.slice(-2), ["--build", "none"]);
  sc.complete("wt:root", { output: { name: `${ID}-root`, path: `/wt/${ID}-root`, branch: `${ID}-root` } });
  sc.settle();
  const key = sc.view().jobs.find((j) => j.purpose.what === "assemble")!.purpose.key;
  sc.complete(key, { output: { branch: `${ID}-root`, commits: [{ sha: sha("1"), newSha: sha("a") }, { sha: sha("2"), newSha: sha("b") }], skipped: [], empty: [] } });
  sc.settle();
  const hash = key.split(":")[2];
  sc.complete(`deps:root:${hash}`, { output: [] });
  sc.complete(`effort:p-test-a:${sha("1")}`, { report: { effort: 2, reason: "r", feedback: [] } });
  sc.complete(`effort:p-test-b:${sha("2")}`, { report: { effort: 1, reason: "r", feedback: [] } });
  sc.settle();
  sc.complete(keyOf(sc, `order:root:${hash}:`), { output: { order: ["p-test-b", "p-test-a"], flippedSoftDeps: [] } });
  sc.settle();
  sc.complete(keyOf(sc, `reorder:root:${hash}:`), { output: { mapping: { [sha("2")]: sha("c"), [sha("1")]: sha("d") } } });
  sc.settle();
  sc.complete(keyOf(sc, `review-stack:root:${hash}:`), { report: { findings: [], addDeps: [], removeDeps: [], feedback: [] } });
  sc.settle();
  sc.complete(`summary:root:${hash}`, { output: { markdown: "| table |", metaComment: "This stack fixes 2 failures." } });
  sc.settle();
  return sc;
}

describe("an author's answer that keeps its commits", () => {
  it("\"left as-is\" with the stack's commits (try failures not its patch's): its patch stays in the stack", () => {
    const sc = stacked();
    sc.startJob({ purpose: { key: "author:i-test-b:try:x", what: "author", item: "i-test-b", reason: "try" }, kind: "agent", name: "investigate-and-fix", item: "i-test-b", cwd: "/wt/b", agent: { sessionId: "s-b", resume: true, message: "x" } });
    sc.complete("author:i-test-b:try:x", { report: { state: "left as-is", summary: "those try failures aren't my patch's", cause: "c", verification: "v", commits: [sha("c")], landsAfter: [], feedback: [] } });
    sc.settle();
    assert.equal(sc.state().items["i-test-b"].state, "reviewed");
    const assembles = sc.view().jobs.filter((j) => j.purpose.what === "assemble");
    assert.ok(assembles.every((j) => Object.values(j.purpose.patches ?? {}).includes("p-test-b")), "no stack made without it");
  });
});

describe("5. a patch that landed while the stack was being built", () => {
  it("leaves the order once the reorder onto central made no commit for it", () => {
    const sc = twoReviewed();
    sc.complete("wt:root", { output: { name: `${ID}-root`, path: `/wt/${ID}-root`, branch: `${ID}-root` } });
    sc.settle();
    const key = sc.view().jobs.find((j) => j.purpose.what === "assemble")!.purpose.key;
    sc.complete(key, { output: { branch: `${ID}-root`, commits: [{ sha: sha("1"), newSha: sha("a") }, { sha: sha("2"), newSha: sha("b") }], skipped: [], empty: [] } });
    sc.settle();
    const hash = key.split(":")[2];
    sc.complete(`deps:root:${hash}`, { output: [] });
    sc.complete(`effort:p-test-a:${sha("1")}`, { report: { effort: 2, reason: "r", feedback: [] } });
    sc.complete(`effort:p-test-b:${sha("2")}`, { report: { effort: 1, reason: "r", feedback: [] } });
    sc.settle();
    // test_b's patch landed on central: the reorder onto it finds its change there.
    sc.add({ type: "review-status", request: ID, patch: "p-test-b", revision: 500, status: "published", reviewers: [], comments: [] });
    sc.settle();
    sc.complete(keyOf(sc, `order:root:${hash}:`), { output: { order: ["p-test-b", "p-test-a"], flippedSoftDeps: [] } });
    sc.settle();
    sc.complete(keyOf(sc, `reorder:root:${hash}:`), { output: { mapping: { [sha("1")]: sha("d") }, empty: [sha("2")] } });
    sc.settle();
    assert.deepEqual(sc.state().stacks.root.order, ["p-test-a"]);
  });

  it("a stack rewrite that failed twice, retried by you, is made again from what the planner has now, not its saved plan", () => {
    const sc = twoReviewed();
    sc.complete("wt:root", { output: { name: `${ID}-root`, path: `/wt/${ID}-root`, branch: `${ID}-root` } });
    const [assemble] = sc.settle();
    const hash = assemble.split(":")[2];
    sc.complete(assemble, { output: { branch: `${ID}-root`, commits: [{ sha: sha("1"), newSha: sha("a") }, { sha: sha("2"), newSha: sha("b") }], skipped: [], empty: [] } });
    sc.settle();
    sc.complete(`deps:root:${hash}`, { output: [] });
    sc.complete(`effort:p-test-a:${sha("1")}`, { report: { effort: 2, reason: "r", feedback: [] } });
    sc.complete(`effort:p-test-b:${sha("2")}`, { report: { effort: 1, reason: "r", feedback: [] } });
    const [ord] = sc.settle();
    sc.complete(ord, { output: { order: ["p-test-b", "p-test-a"], flippedSoftDeps: [] } });
    const re = `re${ord}`;
    sc.settle();
    // Its saved plan, as an earlier planner made it.
    sc.plans.set(sc.running(re), { ...sc.plan(re), cli: { tool: "stack.ts", args: ["rewrite", "--stale"] } });
    const failed = sc.complete(re, { exitCode: 1, error: "edit for a commit not in the order" });
    sc.settle();
    sc.complete(re, { exitCode: 1, error: "edit for a commit not in the order" });
    sc.settle();
    const flag = sc.state().needsUser.find((n) => n.key.startsWith("failed:"))!;
    assert.match(flag.action, /failed twice/);
    command(sc, { cmd: "retry", job: flag.job });
    assert.ok(!sc.state().needsUser.some((n) => n.key === flag.key));
    assert.deepEqual(sc.settle(), [re]);
    assert.ok(sc.plan(re).cli!.args.includes("--order"), "the planner's plan, not the saved one");
    assert.notEqual(sc.running(re), failed);
  });

  it("a reorder leaving out a patch the order dropped gives no edit for it: the rewrite would refuse one for a commit it isn't given", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom", 3), group("kb", "a/test_b.js", "bang", 1), group("kc", "a/test_c.js", "crash", 2)]);
    for (const i of ["i-test-a", "i-test-b", "i-test-c"]) investigating(sc, i);
    reviewed(sc, "i-test-a", sha("1"), "a/test_a.js");
    reviewed(sc, "i-test-b", sha("2"), "a/test_b.js", { title: "Bug 22 - Fix test_b, r=smaug.", bug: 22 });
    reviewed(sc, "i-test-c", sha("3"), "a/test_c.js");
    sc.complete("wt:root", { output: { name: `${ID}-root`, path: `/wt/${ID}-root`, branch: `${ID}-root` } });
    sc.settle();
    const key = sc.view().jobs.find((j) => j.purpose.what === "assemble")!.purpose.key;
    const newShas: Record<string, string> = { [sha("1")]: sha("a"), [sha("2")]: sha("b"), [sha("3")]: sha("c") };
    const order = sc.plan(key).cli!.args.filter((a) => a in newShas);
    sc.complete(key, { output: { branch: `${ID}-root`, commits: order.map((x) => ({ sha: x, newSha: newShas[x] })), skipped: [], empty: [] } });
    sc.settle();
    const hash = key.split(":")[2];
    sc.complete(`deps:root:${hash}`, { output: [] });
    for (const [p, x] of [["a", "1"], ["b", "2"], ["c", "3"]]) sc.complete(`effort:p-test-${p}:${sha(x)}`, { report: { effort: 2, reason: "r", feedback: [] } });
    sc.settle();
    // test_b's patch (bug 22, an edit of its own) left the order; the other two swap.
    const ranked = order.filter((x) => x !== sha("2")).reverse();
    const pid = (x: string) => `p-test-${{ [sha("1")]: "a", [sha("3")]: "c" }[x]}`;
    sc.complete(keyOf(sc, `order:root:${hash}:`), { output: { order: ranked.map(pid), flippedSoftDeps: [] } });
    sc.settle();
    const re = sc.plan(keyOf(sc, `reorder:root:${hash}:`));
    assert.equal(re.cli!.args[re.cli!.args.indexOf("--order") + 1], ranked.join(","));
    assert.ok(!Object.keys(JSON.parse(re.files![0].content)).includes(sha("2")));
  });
});

describe("4b. try repro", () => {
  const open = (sc: Scenario) => sc.view().jobs.filter((j) => !j.end && !j.purpose.key.startsWith("test-plan:")).map((j) => j.purpose.key);
  // Groups a (and c, in a/test_c.js, given DEBUG commits) wait for a try repro with DEBUG commit d (and e); b is
  // reviewed: the stack is built with b's patch alone, up to its verify push's try branch.
  // noTasks: its first work item has no failure of its own (one you added: look for others like these).
  const waitingStack = (two = false, tryCommits?: string[], noTasks = false) => {
    const groups = [{ ...group("ka", "a/test_a.js", "boom"), ...(noTasks ? { taskIds: [] } : {}) }, group("kb", "a/test_b.js", "bang"), ...(two ? [group("kc", "a/test_c.js", "crash")] : [])];
    const sc = workList(groups);
    for (const g of groups) investigating(sc, `i-${g.tests[0].slice(2, -3).replace("_", "-")}`);
    const repro = (item: string, commit: string) => {
      sc.complete(`author:${item}:initial`, { report: fixed([commit], { state: "needs a try repro", summary: "the race only shows on mac debug", profiles: [{ profile: "profile_test_a.js.json.gz", finding: "no marker says which race" }], profileGap: "no marker says which of the two loads won; a DEBUG log of both", ...(tryCommits && item === "i-test-a" ? { tryCommits } : {}) }) });
      sc.settle();
      assert.equal(sc.state().items[item].state, "waiting for a try repro");
    };
    repro("i-test-a", sha("d"));
    if (two) repro("i-test-c", sha("e"));
    reviewed(sc, "i-test-b", sha("2"), "a/test_b.js");
    assert.deepEqual(open(sc), ["wt:root"], "a group waiting for its repro doesn't hold the stack back");
    sc.complete("wt:root", { output: { name: `${ID}-root`, path: `/wt/${ID}-root`, branch: `${ID}-root` } });
    sc.settle();
    const assemble = keyOf(sc, "assemble:root:");
    assert.deepEqual(sc.plan(assemble).cli?.args.slice(-2), ["--leave-conflict", sha("2")]);
    const hash = assemble.split(":")[2];
    sc.complete(assemble, { output: { branch: `${ID}-root`, commits: [{ sha: sha("2"), newSha: sha("b") }], skipped: [], empty: [] } });
    sc.settle();
    sc.complete(`deps:root:${hash}`, { output: [] });
    sc.complete(`effort:p-test-b:${sha("2")}`, { report: { effort: 1, reason: "r", feedback: [] } });
    sc.settle();
    sc.complete(keyOf(sc, `order:root:${hash}:`), { output: { order: ["p-test-b"], flippedSoftDeps: [] } });
    sc.settle();
    sc.complete(keyOf(sc, `review-stack:root:${hash}:`), { report: { findings: [], addDeps: [], removeDeps: [], feedback: [] } });
    sc.settle();
    sc.complete(`summary:root:${hash}`, { output: { markdown: "t", metaComment: "m" } });
    sc.settle();
    assert.equal(sc.state().step, "verify on try");
    return sc;
  };

  it("refuses a DEBUG push from an author that didn't read the failing jobs' profiles", () => {
    const sc = new Scenario("try-push", { rev: "abc" });
    sc.add({ type: "item-created", request: ID, item: "i-x", folder: "x", group: { message: "m", tests: ["x/test_x.js"], configs: [] } });
    sc.add({ type: "job-started", request: ID, job: "j-a", item: "i-x", kind: "agent", name: "investigate-and-fix", pid: 1, pidStartTime: 1, cmd: [], cwd: "/wt/x", codeVersion: "t", sessionId: "s", purpose: { key: "author:i-x:initial", what: "author", item: "i-x", reason: "initial" } } as never);
    assert.throws(() => sc.complete("author:i-x:initial", { report: fixed([sha("d")], { state: "needs a try repro", summary: "logs only" }) }), (e: Error) => e instanceof InvalidReport && /profiles of the failing tasks first/.test(e.message));
    // Read, but without saying what they lack: what it gets instead must be argued, a marker considered.
    const profiles = [{ profile: "profile_x.json.gz", finding: "a ScriptError IPC, then nothing" }];
    assert.throws(() => sc.complete("author:i-x:initial", { report: fixed([sha("d")], { state: "needs a try repro", summary: "logs only", profiles }) }), (e: Error) => e instanceof InvalidReport && /profileGap/.test(e.message));
  });

  it("pushes the stack with the commits of the try push it was asked with on top (the jobs its fixes need)", () => {
    const sc = stacked(undefined, { tryWith: "164da8583219" });
    assert.ok(!sc.view().jobs.some((j) => j.purpose.what === "plan-pushes"), "not before they're imported");
    assert.deepEqual(sc.plan("try-with:164da8583219").cli?.args, ["import-push", "164da8583219", "--cwd", config.firefoxRepo, "--base", config.baseRef, "--branch", `${ID}-try-with`]);
    sc.complete("try-with:164da8583219", { output: { branch: `${ID}-try-with`, shas: [sha("7"), sha("8")] } });
    sc.settle();
    // Imported again for the stack: those that landed since are left out.
    const fresh = keyOf(sc, "try-with:164da8583219:");
    sc.complete(fresh, { output: { branch: `${ID}-try-with`, shas: [sha("7"), sha("8")] } });
    sc.settle();
    const tb = keyOf(sc, "try-branch:root:");
    assert.deepEqual(sc.plan(tb).cli?.args.slice(-2), [sha("7"), sha("8")]);
    sc.complete(tb, { output: { branch: `${ID}-root-try-${tb.split(":")[2]}`, head: sha("f"), commits: [] } });
    sc.settle();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    assert.equal(sc.plan(planKey).agent?.vars?.branch, `${ID}-root-try-${tb.split(":")[2]}`);
    // Its pushes have ids of their own: not those of a plan made without them.
    const without = stacked();
    const withoutKey = without.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    for (const s of [sc, without]) s.complete(s === sc ? planKey : withoutKey, { report: { pushes: [{ purpose: "p", tryArgs: ["fuzzy", "-q", "x"], rebuild: 1 }], feedback: [] } });
    const ids = [sc, without].map((s) => s.purpose(s.settle().find((k) => k.startsWith("dry-run:"))!).push);
    assert.notEqual(ids[0], ids[1]);
  });

  it("a commit a patch is built on that only autoland has goes in the request's baseCommits: its stack is assembled again on central with it", () => {
    const sc = twoReviewed();
    sc.complete("wt:root", { output: { name: `${ID}-root`, path: `/wt/${ID}-root`, branch: `${ID}-root` } });
    const first = sc.settle().find((k) => k.startsWith("assemble:"))!;
    // Its author cherry-picked Bug 2100535 under its commit; the stack's base doesn't have it.
    sc.complete(first, { output: { branch: `${ID}-root`, commits: [{ sha: sha("2"), newSha: sha("b") }], skipped: [], empty: [], conflict: { sha: sha("1"), files: ["a/x.sh"] }, conflictLeft: true, remaining: [] } });
    const resolve = sc.settle().find((k) => k.startsWith("resolve:"))!;
    const job = sc.complete(resolve, { report: { state: "semantic", explanation: "built on 10d171625f03, not in the base", feedback: [] } });
    // Not left in progress in the stack's worktree.
    sc.complete(sc.settle().find((k) => k === `abort:${job}`)!, { output: "" });
    sc.settle();
    assert.ok(sc.open().includes(`failed:${job}`));
    sc.add({ type: "dep", request: ID, dep: { patch: "p-test-a", needs: "Bug 2100535 (10d171625f03 on autoland)", kind: "hard", reason: "adds the prompt it changes", source: "agent" } });
    const only = sc.settle().find((k) => k.startsWith("only-on:"))!;
    assert.deepEqual(sc.plan(only).cli?.args, ["only-on", "--cwd", config.firefoxRepo, "--base", config.baseRef, "--onto", "origin/autoland", "10d171625f03"]);
    sc.complete(only, { output: { shas: [sha("9")] } });
    const base = sc.settle().find((k) => k.startsWith("base:"))!;
    assert.deepEqual(sc.state().config.baseCommits, [sha("9")]);
    assert.ok(sc.state().notes.some((n) => n.text.includes("on autoland only: its base is now central with it")));
    sc.complete(base, { output: { branch: `${ID}-base`, onto: sha("8"), shas: [sha("7")], head: sha("7") } });
    // The earlier assembly's conflict is aborted before the next one (again: nothing is left to abort).
    sc.complete(sc.settle().find((k) => k.startsWith("abort:"))!, { output: "" });
    const again = sc.settle().find((k) => k.startsWith("assemble:"));
    assert.ok(again && again !== first, String(again));
    const args = sc.plan(again).cli!.args;
    assert.equal(args[args.indexOf("--base") + 1], `${ID}-base`);
    assert.ok(!sc.open().includes(`failed:${job}`), "the earlier base's conflict is moot");
  });

  it("a request's own baseRef, or its baseCommits (patches only autoland has yet) on it, is its stack's base", () => {
    const base = (sc: Scenario) => {
      const args = sc.plan(sc.view().jobs.find((j) => j.purpose.key.startsWith("assemble:"))!.purpose.key).cli!.args;
      return args[args.indexOf("--base") + 1];
    };
    assert.equal(base(stacked(undefined, { baseRef: "origin/autoland" })), "origin/autoland");
    const sc = new Scenario("burndown", { folder: "a" });
    sc.add({ type: "config-set", request: ID, config: { baseCommits: [sha("9")] } });
    const [job] = sc.settle().filter((k) => k.startsWith("base:"));
    assert.deepEqual(sc.plan(job).cli?.args, ["base", "--cwd", config.firefoxRepo, "--onto", config.baseRef, "--branch", `${ID}-base`, sha("9")]);
    assert.deepEqual(sc.settle().filter((k) => !k.startsWith("base:")), [], "nothing else before it");
    sc.complete(job, { output: { branch: `${ID}-base`, onto: sha("1"), shas: [sha("8")], head: sha("8") } });
    const wt = sc.settle().find((k) => sc.plan(k).cli?.args.includes("--base"));
    const args = sc.plan(wt!).cli!.args;
    assert.equal(args[args.indexOf("--base") + 1], `${ID}-base`);
  });

  it("a submitted stack whose authors' commits conflict on its new base is made again from its own, a conflict with the base going to resolve-conflict", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    const own = sc.state().stacks.root.order.map((pid) => sc.state().patches[pid].sha);
    sc.add({ type: "config-set", request: ID, config: { ...sc.state().config, baseCommits: [sha("c")] } });
    const base = sc.settle().find((k) => k.startsWith("base:"))!;
    sc.complete(base, { output: { branch: `${ID}-base`, onto: sha("1"), shas: [sha("c")], head: sha("c") } });
    const authors = `rebase-stack:root:${ID}-base`;
    assert.ok(sc.settle().includes(authors));
    sc.complete(authors, { output: { mapping: {}, conflict: { sha: sha("e"), files: ["a/x.js"] }, conflictLeft: false } });
    const ownKey = `${authors}:own`;
    assert.ok(sc.settle().includes(ownKey));
    const args = sc.plan(ownKey).cli!.args;
    assert.equal(args[args.indexOf("--order") + 1], own.join(","));
    assert.ok(args.includes("--leave-conflict"));
    assert.ok(!sc.open().some((k) => k.startsWith("failed:")), "nothing asked of you");
    sc.complete(ownKey, { output: { mapping: {}, conflict: { sha: own[1], files: ["a/y.js"] }, conflictLeft: true } });
    const resolve = sc.settle().find((k) => k.startsWith("resolve:root:rebase-"))!;
    assert.ok(resolve);
    // The commit that conflicted, its cherry-pick not continued: back to its agent.
    assert.throws(() => sc.complete(resolve, { report: { state: "resolved", commit: own[1], explanation: "kept both", feedback: [] } }), (e: Error) => e instanceof InvalidReport && /is the commit that conflicted, not your resolution/.test(e.message));
    sc.complete(resolve, { report: { state: "resolved", commit: sha("d"), explanation: "kept both", feedback: [] } });
    const again = sc.settle().find((k) => k === `${ownKey}:resolved-${own[1].slice(0, 12)}`)!;
    assert.ok(again);
    sc.complete(again, { output: { mapping: {} } });
    sc.settle();
    assert.equal(sc.state().stacks.root.base, `${ID}-base`);
  });

  it("a conflict a rewrite left that nothing goes on to resolve (the stack changed meanwhile) is aborted, and that rewrite, wanted again, runs again", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    const own = sc.state().stacks.root.order.map((pid) => sc.state().patches[pid].sha);
    sc.add({ type: "config-set", request: ID, config: { ...sc.state().config, baseCommits: [sha("c")] } });
    const base = sc.settle().find((k) => k.startsWith("base:"))!;
    sc.complete(base, { output: { branch: `${ID}-base`, onto: sha("1"), shas: [sha("c")], head: sha("c") } });
    const authors = `rebase-stack:root:${ID}-base`;
    sc.settle();
    sc.complete(authors, { output: { mapping: {}, conflict: { sha: sha("e"), files: ["a/x.js"] }, conflictLeft: false } });
    const ownKey = `${authors}:own`;
    sc.settle();
    const left = sc.complete(ownKey, { output: { mapping: {}, conflict: { sha: own[1], files: ["a/y.js"] }, conflictLeft: true } });
    // Its request stopped before resolve-conflict started: nothing goes on to resolve it.
    sc.add({ type: "config-set", request: ID, config: { ...sc.state().config, baseCommits: [] } });
    const started = sc.settle();
    assert.ok(started.includes(`abort:${left}:abandoned`), started.join(" "));
    assert.ok(!started.some((k) => k.startsWith("resolve:")));
    sc.complete(`abort:${left}:abandoned`, { output: "" });
    // Back on that base: the rewrite runs again rather than its conflict, aborted, going to resolve-conflict.
    sc.add({ type: "config-set", request: ID, config: { ...sc.state().config, baseCommits: [sha("c")] } });
    sc.settle();
    assert.equal(sc.of("job-started").filter((e) => e.purpose?.key === ownKey).length, 2);
  });

  it("a conflict resolve-conflict found already fixed, the stack changed before the rule that made it acts on that, is aborted", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    const own = sc.state().stacks.root.order.map((pid) => sc.state().patches[pid].sha);
    sc.add({ type: "config-set", request: ID, config: { ...sc.state().config, baseCommits: [sha("c")] } });
    const base = sc.settle().find((k) => k.startsWith("base:"))!;
    sc.complete(base, { output: { branch: `${ID}-base`, onto: sha("1"), shas: [sha("c")], head: sha("c") } });
    const authors = `rebase-stack:root:${ID}-base`;
    sc.settle();
    sc.complete(authors, { output: { mapping: {}, conflict: { sha: sha("e"), files: ["a/x.js"] }, conflictLeft: false } });
    const ownKey = `${authors}:own`;
    sc.settle();
    const left = sc.complete(ownKey, { output: { mapping: {}, conflict: { sha: own[1], files: ["a/y.js"] }, conflictLeft: true } });
    const resolve = sc.settle().find((k) => k.startsWith("resolve:root:rebase-"))!;
    sc.complete(resolve, { report: { state: "already fixed", explanation: "the patch under it does the same", feedback: [] } });
    sc.add({ type: "config-set", request: ID, config: { ...sc.state().config, baseCommits: [] } });
    // A rewrite started meanwhile fails twice on that cherry-pick.
    const failing = `${ownKey}:other`;
    sc.add({ type: "job-started", request: ID, job: "j-failing-1", kind: "script", name: "stack.ts rewrite", purpose: { key: failing, what: "rewrite", stack: "root" }, cwd: sc.state().stacks.root.worktree } as EventInput);
    sc.add({ type: "job-finished", request: ID, job: "j-failing-1", exitCode: 1, error: "a cherry-pick is in progress in /wt; resolve it (git cherry-pick --continue) or abort it first" } as EventInput);
    sc.add({ type: "needs-user", request: ID, key: "failed:j-failing-1", action: "stack.ts rewrite failed twice", job: "j-failing-1" } as EventInput);
    const started = sc.settle();
    assert.ok(started.includes(`abort:${left}:abandoned`), started.join(" "));
    assert.ok(sc.open().includes("failed:j-failing-1"));
    sc.complete(`abort:${left}:abandoned`, { output: "" });
    sc.settle();
    assert.ok(!sc.open().includes("failed:j-failing-1"), "what failed on it asks nothing once it's aborted");
  });

  it("pushes the stack with the request's own DEBUG commits (debugCommits) on top, after tryWith's", () => {
    const sc = stacked(undefined, { tryWith: "164da8583219", debugCommits: [sha("9")] });
    sc.complete("try-with:164da8583219", { output: { branch: `${ID}-try-with`, shas: [sha("7")] } });
    sc.settle();
    sc.complete(keyOf(sc, "try-with:164da8583219:"), { output: { branch: `${ID}-try-with`, shas: [sha("7")] } });
    sc.settle();
    assert.deepEqual(sc.plan(keyOf(sc, "try-branch:root:")).cli?.args.slice(-2), [sha("7"), sha("9")]);
    const only = stacked(undefined, { debugCommits: [sha("9")] });
    assert.deepEqual(only.plan(keyOf(only, "try-branch:root:")).cli?.args.slice(-1), [sha("9")]);
  });

  it("pushes the stack with the DEBUG commits of a push whose failures made its open work items, until a push with them shows those tests passing", () => {
    const debug = sha("9");
    const carried = (sc: Scenario, push: string, commits: string[]) => {
      sc.add({ type: "job-started", request: ID, job: `j-dry-${push}`, kind: "script", name: "try.ts dry-run", cwd: "/wt/x", purpose: { key: `dry-run:${push}`, what: "dry-run", push } } as EventInput);
      sc.outputs.set(`j-dry-${push}`, JSON.stringify({ command: [], taskCount: 1, tasks: [], tryTaskConfig: {}, commits, warnings: [] }));
      sc.add({ type: "job-finished", request: ID, job: `j-dry-${push}`, exitCode: 0 } as EventInput);
    };
    const found = (verified: boolean) =>
      stacked(undefined, undefined, (sc) => {
        // The author of a work item since closed asked try to run its DEBUG commit; the request's push had it, and showed
        // test_a failing.
        sc.add({ type: "job-started", request: ID, job: "j-disc", kind: "agent", name: "investigate", item: "i-disc", cwd: "/wt/x", purpose: { key: "author:i-disc:initial", what: "author", item: "i-disc" } } as EventInput);
        sc.reports.set("j-disc", { state: "needs a try repro", commits: [debug], tryCommits: [debug] });
        sc.add({ type: "job-finished", request: ID, job: "j-disc", exitCode: 0 } as EventInput);
        carried(sc, "initial", [debug]);
        sc.add({ type: "item-group", request: ID, item: "i-test-a", group: { ...sc.state().items["i-test-a"].group, foundOn: "initial" } });
        if (!verified) return;
        // A push with it since, test_a passing.
        sc.add({ type: "try-planned", request: ID, push: "verify-1", purpose: "p", command: ["./mach", "try"] });
        carried(sc, "verify-1", [sha("1"), debug]);
        sc.add({ type: "try-pushed", request: ID, push: "verify-1", rev: "v1", url: "u" });
        sc.add({ type: "try-finished", request: ID, push: "verify-1", result: "green", summary: "green" });
        for (const k of ["watch:verify-1", "try-table:verify-1:final"]) sc.add({ type: "job-started", request: ID, job: `j-${k}`, kind: "script", name: k, cwd: "/wt/x", purpose: { key: k, what: k.split(":")[0] } } as EventInput);
      });
    const branch = (sc: Scenario) => sc.view().jobs.find((j) => j.purpose.key.startsWith("try-branch:root:"));
    assert.ok(found(false).state().pushes.initial.rev, "the request's push was made");
    const sc = found(false);
    assert.deepEqual(sc.plan(branch(sc)!.purpose.key).cli?.args.slice(-1), [debug]);
    assert.equal(branch(found(true)), undefined, "the stack alone");
  });

  it("a push commit that conflicts on top of the stack (central changed its lines since) goes to resolve-conflict, then the rest is assembled; one it can't resolve asks you", () => {
    const sc = stacked(undefined, { tryWith: "164da8583219" });
    sc.complete("try-with:164da8583219", { output: { branch: `${ID}-try-with`, shas: [sha("7"), sha("8")] } });
    sc.settle();
    sc.complete(keyOf(sc, "try-with:164da8583219:"), { output: { branch: `${ID}-try-with`, shas: [sha("7"), sha("8")], onPushBase: ["n7"] } });
    sc.settle();
    const tb = keyOf(sc, "try-branch:root:");
    const h = tb.split(":")[2];
    sc.complete(tb, { output: { branch: "b", head: sha("f"), commits: [], conflict: { sha: sha("7"), files: ["testing/mochitest/runtests.py"] }, conflictLeft: true, remaining: [sha("8")] } });
    const resolve = `resolve:root:try-${h}:${sha("7")}`;
    assert.ok(sc.settle().includes(resolve));
    assert.equal(sc.plan(resolve).cwd, `/wt/${ID}-root`);
    sc.complete(resolve, { report: { state: "resolved", commit: sha("9"), explanation: "kept both checks", feedback: [] } });
    const after = `try-branch:root:${h}:after:${sha("7").slice(0, 12)}`;
    assert.ok(sc.settle().includes(after));
    assert.deepEqual(sc.plan(after).cli?.args.slice(-1), [sha("8")]);

    const other = stacked(undefined, { tryWith: "164da8583219" });
    other.complete("try-with:164da8583219", { output: { branch: `${ID}-try-with`, shas: [sha("7")] } });
    other.settle();
    other.complete(keyOf(other, "try-with:164da8583219:"), { output: { branch: `${ID}-try-with`, shas: [sha("7")] } });
    other.settle();
    const tb2 = keyOf(other, "try-branch:root:");
    other.complete(tb2, { output: { branch: "b", head: sha("f"), commits: [], conflict: { sha: sha("7"), files: ["taskcluster/config.yml"] }, conflictLeft: true } });
    other.settle();
    const job = other.complete(`resolve:root:try-${tb2.split(":")[2]}:${sha("7")}`, { report: { state: "semantic", explanation: "the jobs it adds were redone differently", feedback: [] } });
    other.settle();
    other.complete(`abort:${job}`, { output: "" });
    other.settle();
    const n = other.state().needsUser.find((x) => x.key === `failed:${job}`)!;
    assert.deepEqual([n.action, n.item], ["A commit of try push 164da8583219 doesn't apply on top of the stack", undefined]);
  });

  it("puts a waiting group's DEBUG commits on top of the stack's verify push, then gives its author the results", () => {
    const sc = waitingStack();
    const tb = keyOf(sc, "try-branch:root:");
    assert.match(tb, /^try-branch:root:[0-9a-f]{6}$/);
    assert.deepEqual(sc.plan(tb).cli?.args, ["assemble", "--cwd", `/wt/${ID}-root`, "--branch", `${ID}-root-try-${tb.split(":")[2]}`, "--base", `${ID}-root`, "--leave-conflict", sha("d")]);
    sc.complete(tb, { output: { branch: `${ID}-root-try-${tb.split(":")[2]}`, head: sha("f"), commits: [{ sha: sha("d"), newSha: sha("f") }] } });
    sc.settle();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    assert.equal(sc.plan(planKey).agent?.vars?.branch, `${ID}-root-try-${tb.split(":")[2]}`);
    const failures = JSON.parse(sc.plan(planKey).files![0].content);
    assert.deepEqual(failures.map((f: { patch?: string; toReproduce?: boolean; debugCommits?: string[]; tests: string[] }) => [f.patch, f.toReproduce, f.debugCommits, f.tests]), [
      ["p-test-b", undefined, undefined, ["a/test_b.js"]],
      [undefined, true, [sha("d")], ["a/test_a.js"]],
    ]);
    assert.match(String(sc.plan(planKey).agent?.vars?.goal), /their authors wait for a try run of their `debugCommits`/, "owed a push even when no fix changed");
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [sha("f"), sha("b")], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    sc.settle();
    assert.ok(!open(sc).some((k) => k.startsWith("author:i-test-a:")), "its author waits for the push's results");
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "3 failures" });
    sc.settle();
    sc.complete(`try-table:${push}:final`, { output: table([{ test: "a/test_a.js", config: "mac", result: "fail", failures: ["boom"], taskIds: ["T1"] }]) });
    sc.settle();
    const resumed = open(sc).filter((k) => k.startsWith("author:i-test-a:"));
    assert.equal(resumed.length, 1);
    assert.match(resumed[0], /^author:i-test-a:repro:[0-9a-f]{8}$/);
    assert.match(sc.plan(resumed[0]).agent?.message ?? "", /^The factory pushed your DEBUG commits to try on top of the stack: fed \(3 failures\)[^]*drop your DEBUG commits/);
    assert.equal(sc.state().items["i-test-a"].state, "investigating");
    // Its test failing is its results: not a failure of the stack's patches, not triaged.
    assert.ok(!open(sc).some((k) => k.startsWith("triage:") || k.startsWith("author:i-test-b:")));
  });

  it("a waiting group's author gets the results of every push that carried its DEBUG commits, also once the stack was verified before the first of them finished", () => {
    const sc = waitingStack();
    const pushOnce = (summary?: string) => {
      const tb = sc.view().jobs.findLast((j) => !j.end && j.purpose.key.startsWith("try-branch:root:"))!.purpose.key;
      sc.complete(tb, { output: { branch: `${ID}-root-try-${tb.split(":")[2]}`, head: sha("f"), commits: [{ sha: sha("d"), newSha: sha("f") }] } });
      // After the first push, still running: what changed since it.
      for (const k of sc.settle().filter((k) => k.startsWith("since:"))) sc.complete(k, { output: { changes: [], removed: [] } });
      sc.settle();
      const planKey = sc.view().jobs.findLast((j) => !j.end && j.purpose.what === "plan-pushes")!.purpose.key;
      sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
      const dry = sc.settle().find((k) => k.startsWith("dry-run:"))!;
      const push = sc.purpose(dry).push!;
      sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [sha("f"), sha("b")], warnings: [] } });
      sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
      sc.add({ type: "try-pushed", request: ID, push, rev: summary ? "abc" : "fed", url: "u" });
      if (summary) sc.add({ type: "try-finished", request: ID, push, result: "green", summary });
      sc.settle();
      return push;
    };
    const first = pushOnce();
    // Planned again while the first runs (here: with a try push's commits), the second push is green: verified.
    sc.add({ type: "config-set", request: ID, config: { ...sc.state().config, tryWith: "164da8583219" } });
    sc.settle();
    sc.complete("try-with:164da8583219", { output: { branch: `${ID}-try-with`, shas: [sha("7")] } });
    sc.settle();
    sc.complete(keyOf(sc, "try-with:164da8583219:"), { output: { branch: `${ID}-try-with`, shas: [sha("7")] } });
    sc.settle();
    const second = pushOnce("all green");
    assert.notEqual(first, second);
    assert.equal(sc.state().step, "meta bug");
    assert.ok(!open(sc).some((k) => k.startsWith("author:i-test-a:")), "its author waits for the first push too");
    sc.add({ type: "try-finished", request: ID, push: first, result: "failures", summary: "3 failures" });
    sc.settle();
    const resumed = open(sc).filter((k) => k.startsWith("author:i-test-a:"));
    assert.equal(resumed.length, 1);
    assert.match(resumed[0], /^author:i-test-a:repro:[0-9a-f]{8}$/);
    assert.match(sc.plan(resumed[0]).agent?.message ?? "", /^The factory pushed your DEBUG commits to try on top of the stack: (fed \(3 failures\), abc \(all green\)|abc \(all green\), fed \(3 failures\))\./);
  });

  it("a waiting group's author hears nothing when the stack's push is discarded or sent back to its planner; your reason when it's declined", () => {
    for (const declined of ["discarded", "not now", "tv not tvp"]) {
      const sc = waitingStack();
      const tb = keyOf(sc, "try-branch:root:");
      sc.complete(tb, { output: { branch: `${ID}-root-try-${tb.split(":")[2]}`, head: sha("f"), commits: [{ sha: sha("d"), newSha: sha("f") }] } });
      sc.settle();
      const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
      sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
      const [dry] = sc.settle();
      const push = sc.purpose(dry).push!;
      sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [sha("f"), sha("b")], warnings: [] } });
      sc.add({ type: "try-declined", request: ID, push, text: declined, ...(declined === "tv not tvp" ? { replan: true as const } : {}) });
      sc.settle();
      const resumed = open(sc).filter((k) => k.startsWith("author:i-test-a:"));
      if (declined !== "not now") assert.deepEqual(resumed, [], declined);
      else assert.match(sc.plan(resumed[0]).agent?.message ?? "", /^The user declined the stack's try push your DEBUG commits were to go on: “not now”/);
    }
  });

  // The stack's verify push from its try branch, approved and made (finished: with that result).
  const stackPush = (sc: Scenario, result?: "green" | "failures") => {
    const tb = sc.view().jobs.findLast((j) => !j.end && j.purpose.key.startsWith("try-branch:root:"))!.purpose.key;
    sc.complete(tb, { output: { branch: `${ID}-root-try-${tb.split(":")[2]}`, head: sha("f"), commits: [{ sha: sha("d"), newSha: sha("f") }] } });
    sc.settle();
    const planKey = sc.view().jobs.findLast((j) => !j.end && j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const dry = sc.settle().find((k) => k.startsWith("dry-run:"))!;
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [sha("f"), sha("b")], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    if (result) sc.add({ type: "try-finished", request: ID, push, result, summary: result === "green" ? "all green" : "3 failures" });
    sc.settle();
    return push;
  };
  const debugKeys = (sc: Scenario) => sc.view().jobs.map((j) => j.purpose.key).filter((k) => /^(plan|try-branch|dry-run|push):debug/.test(k));
  const askRepro = (commit: string) => fixed([commit], { state: "needs a try repro", summary: "not seen yet", profiles: [{ profile: "p.json.gz", finding: "no marker" }], profileGap: "a DEBUG log of the race" });

  it("the stack's push still carries them by default: no push of their own while one of the stack is coming", () => {
    const sc = waitingStack();
    assert.deepEqual(sc.plan(keyOf(sc, "try-branch:root:")).cli?.args.slice(-1), [sha("d")]);
    stackPush(sc);
    assert.deepEqual(debugKeys(sc), []);
  });

  it("once the stack was verified, a group asking for another try repro gets a push of its own, on top of the stack when its failure was only seen on the stack's pushes, approved by you", () => {
    const sc = waitingStack();
    const first = stackPush(sc);
    // Its failure is only seen on the stack's push.
    sc.add({ type: "try-job-failed", request: ID, push: first, taskId: "T1", jobName: "test-macosx/debug-xpcshell", platform: "mac", result: "testfailed" });
    sc.add({ type: "try-finished", request: ID, push: first, result: "green", summary: "all green" });
    sc.settle();
    assert.equal(sc.state().step, "meta bug");
    const resumed = keyOf(sc, "author:i-test-a:repro:");
    sc.complete(resumed, { report: askRepro(sha("e")) });
    sc.settle();
    assert.equal(sc.state().items["i-test-a"].state, "waiting for a try repro");
    const tb = keyOf(sc, "try-branch:debug:");
    const h = tb.split(":")[2];
    assert.deepEqual(sc.plan(tb).cli?.args, ["assemble", "--cwd", `/wt/${ID}-root`, "--branch", `${ID}-debug-${h}`, "--base", `${ID}-root`, "--leave-conflict", sha("e")]);
    sc.complete(tb, { output: { branch: `${ID}-debug-${h}`, head: sha("9"), commits: [{ sha: sha("e"), newSha: sha("9") }] } });
    sc.settle();
    const plan = sc.plan(`plan:debug:${h}`);
    assert.deepEqual([plan.name, plan.purpose.items, plan.purpose.onto, plan.agent?.vars?.branch], ["plan-try-pushes", ["i-test-a"], "the stack", `${ID}-debug-${h}`]);
    assert.match(String(plan.agent?.vars?.goal), /on top of the stack/);
    const failures = JSON.parse(plan.files![0].content);
    assert.deepEqual(failures.map((f: { item: string; debugCommits: string[]; toReproduce: boolean; configs: string[] }) => [f.item, f.debugCommits, f.toReproduce, f.configs]), [["i-test-a", [sha("e")], true, ["linux/opt-xpcshell"]]]);
    sc.complete(`plan:debug:${h}`, { report: { pushes: [{ purpose: "repro", tryArgs: ["fuzzy", "-q", "mac xpcshell"], rebuild: 10, scope: "debug" }], feedback: [] } });
    const dry = `dry-run:debug-${h}-1`;
    assert.ok(sc.settle().includes(dry));
    assert.ok(sc.plan(dry).cli?.args.includes(`${ID}-debug-${h}`), "dry-run of its branch");
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 10, tasks: [], tryTaskConfig: {}, commits: [sha("9"), sha("b")], warnings: [] } });
    sc.settle();
    assert.ok(sc.open().includes(`approve-push:debug-${h}-1`));
    assert.match(sc.state().needsUser.find((n) => n.key === `approve-push:debug-${h}-1`)!.detail, /repro \(on top of the stack\)/, "its ⚑ says what it's on top of");
    assert.ok(!debugKeys(sc).some((k) => k.startsWith("push:")), "nothing pushed before you approve");
    sc.add({ type: "user-done", request: ID, key: `approve-push:debug-${h}-1` });
    assert.ok(sc.settle().includes(`push:debug-${h}-1`));
    sc.add({ type: "try-pushed", request: ID, push: `debug-${h}-1`, rev: "dbg", url: "u" });
    sc.settle();
    assert.equal(sc.view().jobs.filter((j) => j.purpose.key.startsWith("author:i-test-a:repro:")).length, 1, "its author waits for the push's results");
    sc.add({ type: "try-finished", request: ID, push: `debug-${h}-1`, result: "failures", summary: "2 failures" });
    sc.settle();
    const again = sc.view().jobs.filter((j) => j.purpose.key.startsWith("author:i-test-a:repro:")).at(-1)!;
    assert.notEqual(again.purpose.key, resumed);
    assert.match(sc.plan(again.purpose.key).agent?.message ?? "", /^The factory pushed your DEBUG commits to try on top of the stack: dbg \(2 failures\)\./);
  });

  it("a push of the stack you asked for, being planned, carries a DEBUG commit asked for meanwhile: no push of its own", () => {
    const sc = waitingStack();
    const first = stackPush(sc);
    sc.add({ type: "try-job-failed", request: ID, push: first, taskId: "T1", jobName: "test-macosx/debug-xpcshell", platform: "mac", result: "testfailed" });
    sc.add({ type: "try-finished", request: ID, push: first, result: "green", summary: "all green" });
    sc.settle();
    command(sc, { cmd: "verify-stack", reason: "the stack with the DEBUG commit" });
    sc.settle();
    sc.complete(keyOf(sc, "author:i-test-a:repro:"), { report: askRepro(sha("e")) });
    sc.settle();
    assert.deepEqual(debugKeys(sc), [], "the stack's push being planned carries it");
    const tb = keyOf(sc, "try-branch:root:");
    assert.deepEqual(sc.plan(tb).cli?.args.slice(-1), [sha("e")]);
  });

  it("Push now plans a push of their own on top of the stack for a work item without a failure of its own: its DEBUG commit looks for more like the stack's", () => {
    const sc = waitingStack(false, undefined, true);
    command(sc, { cmd: "push-debug", item: "i-test-a" });
    sc.settle();
    const tb = keyOf(sc, "try-branch:debug:");
    assert.deepEqual(sc.plan(tb).cli?.args.slice(-4), ["--base", `${ID}-root`, "--leave-conflict", sha("d")]);
  });

  it("a request whose only work item waits for a try repro plans a push of their own on central, without asking: no stack will carry its DEBUG commit", () => {
    const sc = workList([{ ...group("ka", "a/test_a.js", "boom"), taskIds: [] }]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([sha("d")], { state: "needs a try repro", summary: "a forced GC after each registration", profiles: [{ profile: "profile_test_a.js.json.gz", finding: "no marker" }], profileGap: "which listener was collected; a DEBUG log of each" }) });
    sc.settle();
    assert.equal(sc.state().step, "investigate and fix");
    assert.ok(!sc.state().needsUser.some((n) => n.key === "repro-only"));
    sc.complete("wt:debug", { output: { name: `${ID}-debug`, path: `/wt/${ID}-debug`, branch: `${ID}-debug` } });
    sc.settle();
    const tb = keyOf(sc, "try-branch:debug:");
    assert.deepEqual(sc.plan(tb).cli?.args.slice(-4), ["--base", config.baseRef, "--leave-conflict", sha("d")]);
  });

  it("Push now plans a push of their own on central when the failure was seen on central's code (test-verify)", () => {
    const sc = waitingStack();
    sc.add({ type: "try-job-failed", request: ID, push: "verifypath", taskId: "T1", jobName: "test-verify", platform: "linux", result: "testfailed" });
    command(sc, { cmd: "push-debug", item: "i-test-a" });
    sc.settle();
    const tb = keyOf(sc, "try-branch:debug:");
    assert.deepEqual(sc.plan(tb).cli?.args.slice(-4), ["--base", config.baseRef, "--leave-conflict", sha("d")]);
    assert.ok(!sc.view().byKey.has("try-with:abc"));
  });

  it("Push now plans a push of their own right away, in a try-push request on top of that push's commits; the stack's next push doesn't carry them; a second click is refused; your reason for declining goes to their author", () => {
    const sc = waitingStack();
    const tbRoot = keyOf(sc, "try-branch:root:");
    sc.complete(tbRoot, { output: { branch: `${ID}-root-try-${tbRoot.split(":")[2]}`, head: sha("f"), commits: [{ sha: sha("d"), newSha: sha("f") }] } });
    sc.settle();
    command(sc, { cmd: "push-debug", item: "i-test-b" });
    assert.match(sc.of("command-executed").at(-1)!.detail ?? "", /isn't waiting for a try repro/);
    command(sc, { cmd: "push-debug", item: "i-test-a" });
    // Its failure came from the try push the request was made from (abc): its commits are imported first.
    assert.ok(sc.settle().includes("try-with:abc"));
    assert.deepEqual(sc.plan("try-with:abc").cli?.args, ["import-push", "abc", "--cwd", config.firefoxRepo, "--base", config.baseRef, "--branch", `${ID}-try-abc`]);
    sc.complete("try-with:abc", { output: { branch: `${ID}-try-abc`, shas: [sha("7")] } });
    sc.settle();
    const tb = keyOf(sc, "try-branch:debug:");
    const h = tb.split(":")[2];
    assert.deepEqual(sc.plan(tb).cli?.args, ["assemble", "--cwd", `/wt/${ID}-root`, "--branch", `${ID}-debug-${h}`, "--base", `${ID}-try-abc`, "--leave-conflict", sha("d")]);
    command(sc, { cmd: "push-debug", item: "i-test-a" });
    assert.deepEqual([sc.of("command-executed").at(-1)!.ok, sc.of("command-executed").at(-1)!.detail], [false, "A try push of DEBUG commits is being prepared: the next one waits until it's on try"]);
    sc.complete(tb, { output: { branch: `${ID}-debug-${h}`, head: sha("9"), commits: [{ sha: sha("d"), newSha: sha("9") }] } });
    sc.settle();
    assert.equal(sc.plan(`plan:debug:${h}`).purpose.onto, "try push abc's commits");
    // The stack's push is planned again, without them.
    const verify = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("plan:verify:root:"))!;
    assert.equal(sc.plan(verify.purpose.key).agent?.vars?.branch, `${ID}-root`);
    assert.ok(!JSON.parse(sc.plan(verify.purpose.key).files![0].content).some((f: { toReproduce?: boolean }) => f.toReproduce));
    assert.doesNotMatch(String(sc.plan(verify.purpose.key).agent?.vars?.goal), /toReproduce/);
    // A patch's author's word on what its verification needs goes with it.
    assert.equal(JSON.parse(sc.plan(verify.purpose.key).files![0].content).find((f: { patch?: string }) => f.patch === "p-test-b")?.itsAuthorSays, "v");
    sc.complete(`plan:debug:${h}`, { report: { pushes: [{ purpose: "repro", tryArgs: ["fuzzy", "-q", "mac xpcshell"], rebuild: 10 }], feedback: [] } });
    sc.settle();
    sc.complete(`dry-run:debug-${h}-1`, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 10, tasks: [], tryTaskConfig: {}, commits: [sha("9")], warnings: [] } });
    sc.settle();
    // Once the tests it asked for have finished, a task still running doesn't hold up the next one.
    assert.equal(pendingDebugPush(sc.state(), sc.view()), `debug-${h}-1`);
    sc.add({ type: "try-progress", request: ID, push: `debug-${h}-1`, done: 18, total: 19, failures: 0, tests: { done: 10, total: 10 } });
    assert.equal(pendingDebugPush(sc.state(), sc.view()), undefined);
    sc.add({ type: "try-declined", request: ID, push: `debug-${h}-1`, text: "not now" });
    sc.settle();
    const resumed = keyOf(sc, "author:i-test-a:repro:");
    assert.match(sc.plan(resumed).agent?.message ?? "", /^The user declined the try push of your DEBUG commits: “not now”/);
    // The next DEBUG commits' planner is a new one: it learns what you said from the history it's given.
    sc.complete(resumed, { report: fixed([sha("8")], { state: "needs a try repro", summary: "s", profiles: [{ profile: "profile_test_a.js.json.gz", finding: "no marker" }], profileGap: "a DEBUG log" }) });
    sc.settle();
    command(sc, { cmd: "push-debug", item: "i-test-a" });
    sc.settle();
    const tb2 = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("try-branch:debug:"))!.purpose.key;
    const h2 = tb2.split(":")[2];
    assert.notEqual(h2, h);
    sc.complete(tb2, { output: { branch: `${ID}-debug-${h2}`, head: sha("6"), commits: [{ sha: sha("8"), newSha: sha("6") }] } });
    sc.settle();
    // What its author says the push must run goes to its planner, over its test's configs.
    assert.equal(JSON.parse(sc.plan(`plan:debug:${h2}`).files!.find((f) => f.path.endsWith(`failures-debug-${h2}.json`))!.content)[0].itsAuthorSays, "v");
    assert.match(String(sc.plan(`plan:debug:${h2}`).agent?.vars?.goal), /Run what each one's author says its push must run/);
    const history = JSON.parse(sc.plan(`plan:debug:${h2}`).files!.find((f) => f.path.endsWith(`pushes-debug-${h2}.json`))!.content);
    assert.deepEqual(history.find((x: { push: string }) => x.push === `debug-${h}-1`), { push: `debug-${h}-1`, purpose: "repro (on top of try push abc's commits)", command: ["./mach", "try", "fuzzy"], declinedByTheUser: "not now" });
    // Asked again while it waits for your approval, it's replaced: withdrawn, its author not told it was declined.
    sc.complete(`plan:debug:${h2}`, { report: { pushes: [{ purpose: "repro", tryArgs: ["fuzzy", "-q", "mac xpcshell"], rebuild: 10 }], feedback: [] } });
    sc.settle();
    sc.complete(`dry-run:debug-${h2}-1`, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 10, tasks: [], tryTaskConfig: {}, commits: [sha("6")], warnings: [] } });
    sc.settle();
    const authorRuns = sc.view().jobs.filter((j) => j.purpose.key.startsWith("author:i-test-a:")).length;
    command(sc, { cmd: "push-debug", item: "i-test-a" });
    assert.deepEqual([sc.of("command-executed").at(-1)!.ok, sc.of("command-executed").at(-1)!.detail], [true, `It replaces push debug-${h2}-1`]);
    assert.equal(sc.state().pushes[`debug-${h2}-1`].withdrawn, true);
    assert.ok(!sc.open().includes(`approve-push:debug-${h2}-1`));
    sc.settle();
    assert.equal(sc.view().jobs.filter((j) => j.purpose.key.startsWith("author:i-test-a:")).length, authorRuns);
    const tbR = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("try-branch:debug:"))!.purpose.key;
    assert.notEqual(tbR, tb2);
    const hR = tbR.split(":")[2];
    sc.complete(tbR, { output: { branch: `${ID}-debug-${hR}`, head: sha("6"), commits: [{ sha: sha("8"), newSha: sha("6") }] } });
    sc.settle();
    sc.complete(`plan:debug:${hR}`, { report: { pushes: [{ purpose: "repro", tryArgs: ["fuzzy", "-q", "mac xpcshell"], rebuild: 10 }], feedback: [] } });
    sc.settle();
    sc.complete(`dry-run:debug-${hR}-1`, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 10, tasks: [], tryTaskConfig: {}, commits: [sha("6")], warnings: [] } });
    sc.settle();
    // On try, it doesn't hold up another push, of the same DEBUG commits (with other jobs) or of newer ones.
    sc.add({ type: "try-pushed", request: ID, push: `debug-${hR}-1`, rev: sha("5"), url: "u" });
    command(sc, { cmd: "push-debug", item: "i-test-a" });
    assert.deepEqual([sc.of("command-executed").at(-1)!.ok, sc.of("command-executed").at(-1)!.detail], [true, undefined]);
    sc.settle();
    const tb3 = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("try-branch:debug:"))!.purpose.key;
    assert.notEqual(tb3, tbR);
    const h3 = tb3.split(":")[2];
    sc.complete(tb3, { output: { branch: `${ID}-debug-${h3}`, head: sha("3"), commits: [{ sha: sha("8"), newSha: sha("3") }] } });
    sc.settle();
    assert.match(String(sc.plan(`plan:debug:${h3}`).agent?.vars?.goal), /The user asked for another push of these DEBUG commits/);
  });

  it("a push of DEBUG commits planned before you wrote to their author still carries them when it reports them again: its results go to it, and no other push is planned", () => {
    const sc = waitingStack();
    const tbRoot = keyOf(sc, "try-branch:root:");
    sc.complete(tbRoot, { output: { branch: `${ID}-root-try-${tbRoot.split(":")[2]}`, head: sha("f"), commits: [{ sha: sha("d"), newSha: sha("f") }] } });
    sc.settle();
    command(sc, { cmd: "push-debug", item: "i-test-a" });
    sc.settle();
    sc.complete("try-with:abc", { output: { branch: `${ID}-try-abc`, shas: [] } });
    sc.settle();
    const tb = keyOf(sc, "try-branch:debug:");
    const h = tb.split(":")[2];
    sc.complete(tb, { output: { branch: `${ID}-debug-${h}`, head: sha("9"), commits: [{ sha: sha("d"), newSha: sha("9") }] } });
    sc.settle();
    sc.complete(`plan:debug:${h}`, { report: { pushes: [{ purpose: "repro", tryArgs: ["fuzzy", "-q", "mac xpcshell"], rebuild: 10 }], feedback: [] } });
    sc.settle();
    sc.complete(`dry-run:debug-${h}-1`, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 10, tasks: [], tryTaskConfig: {}, commits: [sha("9")], warnings: [] } });
    sc.settle();
    // You write to its author meanwhile; it reports the same DEBUG commits.
    command(sc, { cmd: "continue", item: "i-test-a", text: "also log the phase" });
    sc.settle();
    sc.complete(keyOf(sc, "author:i-test-a:continue:"), { report: fixed([sha("d")], { state: "needs a try repro", summary: "s", profiles: [{ profile: "profile_test_a.js.json.gz", finding: "no marker" }], profileGap: "a DEBUG log" }) });
    sc.settle();
    assert.equal(keyOf(sc, "try-branch:debug:"), tb, "no other push of them");
    sc.add({ type: "user-done", request: ID, key: `approve-push:debug-${h}-1` });
    sc.settle();
    sc.complete(`push:debug-${h}-1`, { output: { rev: "fed" } });
    sc.add({ type: "try-pushed", request: ID, push: `debug-${h}-1`, rev: "fed", url: "u" });
    sc.add({ type: "try-finished", request: ID, push: `debug-${h}-1`, result: "failures", summary: "1 failure" });
    assert.ok(sc.settle().some((k) => k.startsWith("author:i-test-a:repro:")), "its results go to its author");
  });

  it("a DEBUG commit built on its author's fix not in the stack yet goes to try on that fix, but for what the stack has", () => {
    const sc = waitingStack(false, [sha("2"), sha("f"), sha("d")]);
    assert.deepEqual(sc.plan(keyOf(sc, "try-branch:root:")).cli?.args.slice(-3), ["--leave-conflict", sha("f"), sha("d")]);
  });

  it("a DEBUG commit conflicting on the try branch is its author's however short a sha either side names it by", () => {
    const sc = waitingStack(true);
    const tb = keyOf(sc, "try-branch:root:");
    sc.complete(tb, { output: { commits: [], conflict: { sha: sha("d").slice(0, 12), files: ["a/head.js"] }, remaining: [sha("e")] } });
    assert.deepEqual(sc.settle(), [`resolve:root:try-${tb.split(":")[2]}:${sha("d").slice(0, 12)}`]);
  });

  it("a conflict on the try branch goes to resolve-conflict, then the rest is assembled; an unresolvable one asks you on the group's row and the push waits", () => {
    const conflicted = () => {
      const sc = waitingStack(true);
      const tb = keyOf(sc, "try-branch:root:");
      const h = tb.split(":")[2];
      assert.deepEqual(sc.plan(tb).cli?.args.slice(-3), ["--leave-conflict", sha("d"), sha("e")]);
      sc.complete(tb, { output: { commits: [], conflict: { sha: sha("d"), files: ["a/head.js"] }, remaining: [sha("e")] } });
      const resolve = `resolve:root:try-${h}:${sha("d")}`;
      assert.deepEqual(sc.settle(), [resolve]);
      assert.deepEqual(sc.plan(resolve).agent?.vars, { sha: sha("d"), base: `${ID}-root-try-${h}`, files: "a/head.js" });
      return { sc, h, resolve };
    };
    const plans = (sc: Scenario) => sc.view().jobs.filter((j) => j.purpose.what === "plan-pushes");

    const { sc, h, resolve } = conflicted();
    sc.complete(resolve, { report: { state: "resolved", commit: sha("f"), explanation: "kept both", feedback: [] } });
    const rest = `try-branch:root:${h}:after:${sha("d").slice(0, 12)}`;
    assert.deepEqual(sc.settle(), [rest]);
    assert.deepEqual(sc.plan(rest).cli?.args, ["assemble", "--cwd", `/wt/${ID}-root`, "--branch", `${ID}-root-try-${h}`, "--leave-conflict", sha("e")]);
    sc.complete(rest, { output: { commits: [{ sha: sha("e"), newSha: sha("9") }] } });
    sc.settle();
    const [plan] = plans(sc);
    assert.equal(sc.plan(plan.purpose.key).agent?.vars?.branch, `${ID}-root-try-${h}`);
    const failures = JSON.parse(sc.plan(plan.purpose.key).files![0].content);
    assert.deepEqual(failures.filter((f: { toReproduce?: boolean }) => f.toReproduce).map((f: { tests: string[] }) => f.tests), [["a/test_a.js"], ["a/test_c.js"]]);

    const { sc: sc2, resolve: resolve2 } = conflicted();
    const resolved2 = sc2.complete(resolve2, { report: { state: "semantic", explanation: "both rewrite the same setup", feedback: [] } });
    assert.deepEqual(sc2.settle(), [`abort:${resolved2}`], "not left in progress in the stack's worktree");
    sc2.complete(`abort:${resolved2}`, { output: "" });
    assert.deepEqual(sc2.settle(), []);
    const n = sc2.state().needsUser.find((x) => x.key.startsWith("failed:"))!;
    assert.deepEqual([n.action, n.item, n.detail], ["Its DEBUG commits don't apply on top of the stack", "i-test-a", "both rewrite the same setup"]);
    assert.deepEqual(plans(sc2), [], "the push waits");
    // Told by you through its fix's patch, its author reports again: that conflict asks nothing anymore. While another
    // item's author changes its fix: the stack waits for it, its push branch isn't made again yet.
    command(sc2, { cmd: "continue", item: "i-test-b", text: "Reword the comment." });
    sc2.add({ type: "patch", request: ID, patch: "p-test-a", item: "i-test-a", sha: sha("c"), worktree: `/wt/${ID}-i-test-a`, title: "Bug 5 - Fix test_a, r=x.", bug: 5 });
    command(sc2, { cmd: "comment-fix", patch: "p-test-a", text: "List in tryCommits your fix commit, then the DEBUG commit." });
    const again = sc2.view().jobs.find((j) => j.purpose.key.startsWith("author:i-test-a:comment:"))!.purpose.key;
    sc2.complete(again, { report: fixed([sha("f")], { state: "needs a try repro", summary: "the race only shows on mac debug", profiles: [{ profile: "profile_test_a.js.json.gz", finding: "no marker says which race" }], profileGap: "no marker says which load won", tryCommits: [sha("c"), sha("f")] }) });
    sc2.settle();
    assert.ok(!sc2.open().includes(n.key), "the earlier commits' conflict is moot");

    // Already on the base, its group having a revision still in review: that commit is left out, the group goes on.
    const { sc: sc3, h: h3, resolve: resolve3 } = conflicted();
    sc3.add({ type: "patch", request: ID, patch: "p-reviewed", item: "i-test-a", sha: sha("c"), worktree: `/wt/${ID}-i-test-a`, title: "Bug 5 - Other half, r=x.", bug: 5, revision: 500 });
    sc3.add({ type: "review-status", request: ID, patch: "p-reviewed", revision: 500, status: "needs-revision", reviewers: [], comments: [] });
    const state = sc3.state().items["i-test-a"].state;
    sc3.complete(resolve3, { report: { state: "already fixed", explanation: "its first commit landed", feedback: [] } });
    const abort = sc3.settle().find((k) => k.startsWith("abort:"))!;
    sc3.complete(abort, { output: "" });
    assert.deepEqual(sc3.settle(), [`try-branch:root:${h3}:after:${sha("d").slice(0, 12)}`], "the rest assembled");
    assert.equal(sc3.state().items["i-test-a"].state, state, "not left as-is");
  });

  it("a group waiting for a try repro joins a group of its test that has a fix, whose author checks it once its run ends (also when one names the test by file name alone)", () => {
    for (const test of ["a/test_a.js", "test_a.js"]) {
    // z, still investigating, keeps the request from ending.
    const sc = workList([group("ka", "a/test_a.js", "boom"), group("kz", "a/test_z.js", "zap")]);
    investigating(sc, "i-test-a");
    // Out of the way (in the real flow: in the stack), so a later group of its test starts on its own.
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "left as-is", detail: "by you" });
    sc.add({ type: "item-created", request: ID, item: "i-test-a-2", folder: "a", group: group("kb", test, "bang") } as never);
    investigating(sc, "i-test-a-2");
    sc.complete("author:i-test-a-2:initial", { report: fixed([sha("d")], { state: "needs a try repro", summary: "mac only", profiles: [{ profile: "none", finding: "the failing tasks have none" }], profileGap: "no profile to read: a DEBUG log of the race" }) });
    sc.settle();
    assert.equal(sc.state().items["i-test-a-2"].state, "waiting for a try repro");
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")]) });
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "reviewed", detail: "accepted by you" });
    const started = sc.settle();
    assert.equal(sc.state().items["i-test-a-2"].state, "left as-is");
    assert.match(sc.state().items["i-test-a-2"].detail ?? "", /another group of test_a\.js has a fix: its author checks whether it covers this failure/);
    assert.deepEqual(sc.state().items["i-test-a"].group.late, ["bang"]);
    const late = started.find((k) => k.startsWith("author:i-test-a:late:"));
    assert.match(late ?? String(started), /^author:i-test-a:late:[0-9a-f]{8}$/);
    assert.match(sc.plan(late!).agent?.message ?? "", /also failed with: "bang"/);
    }
  });
});

describe("4. author reports", () => {
  it("a patch whose code a critical review accepted isn't reviewed again when its author changes another one", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const two = (a: string, b: string, pa: string, pb: string) => [
      { ...imported(a, "Bug 9 - Fix a, r=smaug.", ["a/test_a.js"], 9)[0], patchId: pa },
      { ...imported(b, "Bug 9 - Fix the race, r=smaug.", ["a/b.mjs"], 9)[0], patchId: pb },
    ];
    const drive = (job: string, out: unknown) => {
      sc.complete(`import:${job}`, { output: out });
      for (let i = 0; i < 5; i++) {
        for (const k of sc.settle()) {
          if (k.startsWith("msg:")) sc.complete(k, { output: "m" });
          else if (k.startsWith("lint")) sc.complete(k, { output: lintOk });
          else if (k.startsWith("review:")) sc.complete(k, { report: ok });
        }
      }
    };
    const first = sc.complete("author:i-test-a:initial", { report: fixed([sha("1"), sha("2")]) });
    sc.settle();
    drive(first, two(sha("1"), sha("2"), "pa", "pb"));
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "longer timeout" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-3";
    sc.startJob(plan);
    const second = sc.complete("author:i-test-a:continue:c-3", { report: fixed([sha("3"), sha("4")]) });
    sc.settle();
    drive(second, two(sha("3"), sha("4"), "pa", "pb2"));
    const reviews = sc.view().jobs.filter((j) => j.purpose.what === "review" && j.purpose.key.endsWith(`:${second}`)).map((j) => j.purpose.patch);
    assert.deepEqual(reviews, ["p-test-a-2"]);
  });

  it("a reported commit its worktree doesn't have (a sha half made up) is an invalid report", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const real = sha("1");
    sc.commitExists = (_cwd, c) => c === real;
    const bad = sha("1").slice(0, 12) + "0".repeat(28);
    const report = { state: "fix verified locally", summary: "s", cause: "c", verification: "v", commits: [bad], landsAfter: [], feedback: [] };
    const key = sc.view().jobs.find((j) => !j.end && j.purpose.what === "author")!.purpose.key;
    assert.throws(() => sc.complete(key, { report }), (e: Error) => e instanceof InvalidReport && e.message.startsWith(`${bad} isn't a commit in `));
  });
});

describe("5. stack", () => {
  it("a reorder, from its authors' commits, whose commit doesn't apply in its new place has resolve-conflict resolve it, then is made again with that resolution", () => {
    const sc = twoReviewed();
    sc.complete("wt:root", { output: { name: `${ID}-root`, path: `/wt/${ID}-root`, branch: `${ID}-root` } });
    const [assemble] = sc.settle();
    const hash = assemble.split(":")[2];
    sc.complete(assemble, { output: { branch: `${ID}-root`, commits: [{ sha: sha("1"), newSha: sha("a") }, { sha: sha("2"), newSha: sha("b") }], skipped: [], empty: [] } });
    sc.settle();
    sc.complete(`deps:root:${hash}`, { output: [] });
    sc.complete(`effort:p-test-a:${sha("1")}`, { report: { effort: 2, reason: "r", feedback: [] } });
    sc.complete(`effort:p-test-b:${sha("2")}`, { report: { effort: 1, reason: "r", feedback: [] } });
    const [ord] = sc.settle();
    sc.complete(ord, { output: { order: ["p-test-b", "p-test-a"], flippedSoftDeps: [] } });
    const [re] = sc.settle();
    assert.equal(re, `re${ord}`);
    const args = sc.plan(re).cli!.args;
    assert.ok(args.includes("--leave-conflict"));
    // Its authors' commits, each keeping the stack's commit of it to pick first.
    assert.equal(args[args.indexOf("--order") + 1], `${sha("2")},${sha("1")}`);
    const edits = JSON.parse(sc.plan(re).files![0].content);
    assert.deepEqual([edits[sha("1")].current, edits[sha("2")].current, edits[sha("2")].bug], [sha("a"), sha("b"), 22]);
    // test_b's commit applies first; test_a's doesn't on top of it.
    sc.complete(re, { output: { mapping: { [sha("2")]: sha("c") }, conflict: { sha: sha("1"), files: ["a/test.toml"] }, remaining: [], conflictLeft: true } });
    const [resolve] = sc.settle();
    assert.match(resolve, new RegExp(`^resolve:root:${hash}:[0-9a-f]{6}:${sha("1")}$`));
    sc.complete(resolve, { report: { state: "resolved", commit: sha("d"), explanation: "kept both lines", feedback: [] } });
    const [again] = sc.settle();
    assert.equal(again, `${re}:resolved-${sha("1").slice(0, 12)}`);
    assert.equal(JSON.parse(sc.plan(again).files![0].content)[sha("1")].resolved, sha("d"));
    sc.complete(again, { output: { mapping: { [sha("2")]: sha("c"), [sha("1")]: sha("d") } } });
    sc.settle();
    assert.deepEqual(sc.state().stacks.root.order, ["p-test-b", "p-test-a"]);
    assert.deepEqual([sc.state().patches["p-test-b"].sha, sc.state().patches["p-test-a"].sha], [sha("c"), sha("d")]);
    assert.ok(!sc.state().needsUser.some((n) => n.action.startsWith("Conflict while reordering")));
  });

  it("a reorder whose conflicting commit is already made aborts the cherry-pick and has its author keep only what isn't", () => {
    const sc = twoReviewed();
    sc.complete("wt:root", { output: { name: `${ID}-root`, path: `/wt/${ID}-root`, branch: `${ID}-root` } });
    const [assemble] = sc.settle();
    const hash = assemble.split(":")[2];
    sc.complete(assemble, { output: { branch: `${ID}-root`, commits: [{ sha: sha("1"), newSha: sha("a") }, { sha: sha("2"), newSha: sha("b") }], skipped: [], empty: [] } });
    sc.settle();
    sc.complete(`deps:root:${hash}`, { output: [] });
    sc.complete(`effort:p-test-a:${sha("1")}`, { report: { effort: 2, reason: "r", feedback: [] } });
    sc.complete(`effort:p-test-b:${sha("2")}`, { report: { effort: 1, reason: "r", feedback: [] } });
    const [ord] = sc.settle();
    sc.complete(ord, { output: { order: ["p-test-b", "p-test-a"], flippedSoftDeps: [] } });
    const [re] = sc.settle();
    sc.complete(re, { output: { mapping: { [sha("2")]: sha("c") }, conflict: { sha: sha("1"), files: ["a/test.toml"] }, remaining: [], conflictLeft: true } });
    const [resolve] = sc.settle();
    sc.complete(resolve, { report: { state: "already fixed", commit: sha("e"), explanation: "landed as e", feedback: [] } });
    const [abort] = sc.settle();
    assert.match(abort, /^abort:/);
    sc.complete(abort, { output: "" });
    const author = sc.settle().find((k) => k.startsWith("author:i-test-a:"));
    assert.match(sc.plan(author!).agent?.message ?? "", /your commit [0-9a-f]{12} conflicted with a change that already does what it does: landed as e/);
    assert.ok(!sc.state().needsUser.some((n) => n.action.startsWith("Conflict while reordering")));
  });

  it("a stack reordered after its summary isn't ready while its branch is rewritten: nothing reads that branch until then", () => {
    const sc = stacked();
    const hash = keyOf(sc, "summary:root:").split(":")[2];
    const syncs = () => sc.view().jobs.filter((j) => j.purpose.key.startsWith("sync:")).length;
    const before = syncs();
    // A dep found since puts test_a's patch first again; test_b's commit doesn't apply after it, and is made already.
    sc.add({ type: "dep", request: ID, dep: { patch: "p-test-b", needs: "p-test-a", kind: "hard", reason: "r", source: "reviewer" } });
    const ord = sc.settle().find((k) => k.startsWith(`order:root:${hash}:`))!;
    sc.complete(ord, { output: { order: ["p-test-a", "p-test-b"], flippedSoftDeps: [] } });
    const re = sc.settle().find((k) => k.startsWith(`reorder:root:${hash}:`))!;
    sc.complete(re, { output: { mapping: { [sha("1")]: sha("g") }, conflict: { sha: sha("2"), files: ["a/test.toml"] }, remaining: [], conflictLeft: true } });
    const resolve = sc.settle().find((k) => k.startsWith("resolve:"))!;
    sc.complete(resolve, { report: { state: "already fixed", commit: sha("e"), explanation: "landed as e", feedback: [] } });
    const started = sc.settle();
    assert.ok(started.some((k) => k.startsWith("abort:")), started.join(", "));
    sc.complete(started.find((k) => k.startsWith("abort:"))!, { output: "" });
    const later = [...sc.settle(), ...sc.settle()];
    assert.ok(later.some((k) => k.startsWith("author:i-test-b:covered:")), later.join(", "));
    assert.equal(syncs(), before);
  });

  it("assembles a settled folder, finds deps and efforts, orders, reviews the stack and summarizes it", () => {
    const sc = twoReviewed();
    assert.equal(sc.state().step, "stack");
    assert.deepEqual(sc.view().jobs.filter((j) => !j.end && !j.purpose.key.startsWith("test-plan:")).map((j) => j.purpose.key), ["wt:root"]);
    sc.complete("wt:root", { output: { name: `${ID}-root`, path: `/wt/${ID}-root`, branch: `${ID}-root` } });
    const [assemble] = sc.settle();
    assert.match(assemble, /^assemble:root:[0-9a-f]{10}$/);
    assert.deepEqual(sc.plan(assemble).cli?.args, ["assemble", "--cwd", `/wt/${ID}-root`, "--branch", `${ID}-root`, "--base", "origin/main", "--leave-conflict", sha("1"), sha("2")]);
    sc.complete(assemble, { output: { branch: `${ID}-root`, commits: [{ sha: sha("1"), newSha: sha("a") }, { sha: sha("2"), newSha: sha("b") }], skipped: [], empty: [] } });
    assert.equal(sc.state().patches["p-test-a"].sha, sha("a"));
    assert.equal(sc.state().patches["p-test-a"].worktree, `/wt/${ID}-root`);
    const hash = assemble.split(":")[2];
    assert.deepEqual(sc.settle().sort(), [`deps:root:${hash}`, `effort:p-test-a:${sha("1")}`, `effort:p-test-b:${sha("2")}`]);
    sc.complete(`deps:root:${hash}`, { output: [{ patch: sha("a"), needs: sha("b"), kind: "hard", reason: "textual", source: "textual" }] });
    assert.deepEqual(sc.state().patches["p-test-a"].deps.map((d) => d.needs), ["p-test-b"]);
    sc.complete(`effort:p-test-a:${sha("1")}`, { report: { effort: 2, reason: "r", feedback: [] } });
    sc.complete(`effort:p-test-b:${sha("2")}`, { report: { effort: 1, reason: "r", feedback: [] } });
    const [ord] = sc.settle();
    assert.match(ord, new RegExp(`^order:root:${hash}:[0-9a-f]{6}$`));
    const input = JSON.parse(sc.plan(ord).files![0].content);
    assert.deepEqual(input.patches, [{ id: "p-test-a", effort: 2, value: 3, testOnly: true, fix: "i-test-a", accepted: false, commentsAddressed: true }, { id: "p-test-b", effort: 1, value: 1, testOnly: true, fix: "i-test-b", accepted: false, commentsAddressed: true }]);
    sc.complete(ord, { output: { order: ["p-test-b", "p-test-a"], flippedSoftDeps: [] } });
    assert.deepEqual(sc.settle(), [`re${ord}`]);
    const args = sc.plan(`re${ord}`).cli!.args;
    assert.equal(args[args.indexOf("--order") + 1], `${sha("2")},${sha("1")}`);
    sc.complete(`re${ord}`, { output: { mapping: { [sha("2")]: sha("c"), [sha("1")]: sha("d") } } });
    assert.deepEqual(sc.settle(), [keyOf(sc, `review-stack:root:${hash}:`)]);
    assert.deepEqual(sc.state().stacks.root.order, ["p-test-b", "p-test-a"]);
    assert.equal(sc.state().patches["p-test-b"].sha, sha("c"));
    sc.complete(keyOf(sc, `review-stack:root:${hash}:`), { report: { findings: [{ patch: sha("c"), severity: "nit", text: "typo" }], addDeps: [], removeDeps: [], feedback: [] } });
    assert.deepEqual(sc.settle(), [`summary:root:${hash}`]);
    sc.complete(`summary:root:${hash}`, { output: { markdown: "| table |", metaComment: "This stack fixes 2 failures." } });
    sc.settle();
    const s = sc.state();
    assert.equal(s.stacks.root.summary, "This stack fixes 2 failures.");
    assert.equal(s.items["i-test-a"].state, "in stack");
    assert.equal(s.step, "verify on try");
  });

  it("a stack review finding its author answered without changing its patch comes to you; dismissed, the stack goes on", () => {
    const sc = twoReviewed();
    sc.complete("wt:root", { output: { name: `${ID}-root`, path: `/wt/${ID}-root`, branch: `${ID}-root` } });
    sc.settle();
    const key = sc.view().jobs.find((j) => j.purpose.what === "assemble")!.purpose.key;
    sc.complete(key, { output: { branch: `${ID}-root`, commits: [{ sha: sha("1"), newSha: sha("a") }, { sha: sha("2"), newSha: sha("b") }], skipped: [], empty: [] } });
    sc.settle();
    const hash = key.split(":")[2];
    sc.complete(`deps:root:${hash}`, { output: [] });
    sc.complete(`effort:p-test-a:${sha("1")}`, { report: { effort: 2, reason: "r", feedback: [] } });
    sc.complete(`effort:p-test-b:${sha("2")}`, { report: { effort: 1, reason: "r", feedback: [] } });
    sc.settle();
    sc.complete(keyOf(sc, `order:root:${hash}:`), { output: { order: ["p-test-a", "p-test-b"], flippedSoftDeps: [] } });
    sc.settle();
    const review = sc.complete(keyOf(sc, `review-stack:root:${hash}:`), { report: { findings: [{ patch: sha("a"), severity: "must-fix", text: "file its bug" }], addDeps: [], removeDeps: [], feedback: [] } });
    const author = `author:i-test-a:stack-review:${review}`;
    assert.ok(sc.settle().includes(author));
    // It can't: its commit stays as it is, so does the review.
    const answer = sc.complete(author, { report: fixed([sha("1")]) });
    sc.settle();
    sc.complete(`import:${answer}`, { output: imported(sha("1"), "Bug XXXXXXX - Fix a/test_a.js, r=smaug.", ["a/test_a.js"]) });
    for (const k of sc.settle()) {
      if (k.startsWith("lint")) sc.complete(k, { output: lintOk });
      else if (k.startsWith("review:")) sc.complete(k, { report: ok });
      else if (k.startsWith("msg:")) sc.complete(k, { output: "m" });
    }
    for (const k of sc.settle()) if (k.startsWith("review:")) sc.complete(k, { report: ok });
    const flag = sc.state().needsUser.find((n) => n.key === `stack-review:i-test-a:${review}`)!;
    assert.equal(flag.action, "The stack review still flags its patch after its author's answer");
    assert.ok(!sc.view().byKey.has(`summary:root:${hash}`));
    sc.add({ type: "user-done", request: ID, key: flag.key });
    assert.ok(sc.settle().includes(`summary:root:${hash}`));
  });

  it("assembles a stack again when it comes back to patches it had before: its branch was rewritten since", () => {
    const sc = twoReviewed();
    sc.complete("wt:root", { output: { name: `${ID}-root`, path: `/wt/${ID}-root`, branch: `${ID}-root` } });
    const [both] = sc.settle();
    sc.complete(both, { output: { branch: `${ID}-root`, commits: [{ sha: sha("1"), newSha: sha("a") }, { sha: sha("2"), newSha: sha("b") }], skipped: [], empty: [] } });
    sc.add({ type: "item-state", request: ID, item: "i-test-b", state: "taken over" });
    const alone = sc.settle().find((k) => k.startsWith("assemble:root:"))!;
    assert.notEqual(alone, both);
    sc.complete(alone, { output: { mapping: { [sha("a")]: sha("c") } } });
    sc.add({ type: "item-state", request: ID, item: "i-test-b", state: "reviewed" });
    const again = sc.settle().find((k) => k.startsWith("assemble:root:"));
    assert.equal(again, `${both}-2`);
  });

  it("names a stack after its folder, cutting its first parts to one letter so the last ones fit", () => {
    assert.equal(stackId("dom/base/test"), "dom-base-test");
    assert.equal(stackId("browser/components/enterprisepolicies/tests/browser"), "b-c-enterprisepolicies-tests-browser");
    assert.equal(stackId("browser/components/enterprisepolicies/tests/xpcshell"), "b-c-enterprisepolicies-tests-xpcshell");
    assert.equal(stackId(""), "root");
  });

  it("gives a try-push request's two folders, even ones whose names start alike, one stack", () => {
    const long = "a".repeat(45);
    const sc = workList([group("ka", `${long}/x/test_a.js`, "boom"), group("kb", `${long}/y/test_b.js`, "bang")]);
    investigating(sc, "i-test-a");
    investigating(sc, "i-test-b");
    reviewed(sc, "i-test-a", sha("1"), `${long}/x/test_a.js`);
    reviewed(sc, "i-test-b", sha("2"), `${long}/y/test_b.js`);
    const wts = sc.view().jobs.filter((j) => j.purpose.key.startsWith("wt:") && !j.purpose.key.startsWith("wt:i-")).map((j) => j.purpose.key);
    assert.deepEqual(wts, ["wt:root"]);
  });

  it("puts a try-push request's patches of two folders in one stack; a stack made per folder before, without a revision, is gone", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom"), group("kb", "b/test_b.js", "bang")]);
    sc.add({ type: "stack", request: ID, stack: "a", folder: "a", branch: `${ID}-a`, worktree: `/wt/${ID}-a`, order: ["p-test-a"] });
    investigating(sc, "i-test-a");
    investigating(sc, "i-test-b");
    reviewed(sc, "i-test-a", sha("1"), "a/test_a.js");
    reviewed(sc, "i-test-b", sha("2"), "b/test_b.js");
    sc.complete("wt:root", { output: { name: `${ID}-root`, path: `/wt/${ID}-root`, branch: `${ID}-root` } });
    const [assemble] = sc.settle();
    assert.match(assemble, /^assemble:root:/);
    assert.deepEqual(sc.plan(assemble).cli?.args.slice(-2), [sha("1"), sha("2")]);
    sc.complete(assemble, { output: { branch: `${ID}-root`, commits: [{ sha: sha("1"), newSha: sha("a") }, { sha: sha("2"), newSha: sha("b") }], skipped: [], empty: [] } });
    sc.settle();
    const hash = assemble.split(":")[2];
    sc.complete(`deps:root:${hash}`, { output: [] });
    sc.complete(`effort:p-test-a:${sha("1")}`, { report: { effort: 2, reason: "r", feedback: [] } });
    sc.complete(`effort:p-test-b:${sha("2")}`, { report: { effort: 1, reason: "r", feedback: [] } });
    sc.settle();
    sc.complete(keyOf(sc, `order:root:${hash}:`), { output: { order: ["p-test-a", "p-test-b"], flippedSoftDeps: [] } });
    sc.settle();
    sc.complete(keyOf(sc, `review-stack:root:${hash}:`), { report: { findings: [], addDeps: [], removeDeps: [], feedback: [] } });
    sc.settle();
    sc.complete(`summary:root:${hash}`, { output: { markdown: "| table |", metaComment: "This stack fixes 2 failures." } });
    sc.settle();
    const s = sc.state();
    assert.equal(s.step, "verify on try");
    assert.deepEqual(s.stacks.root.order, ["p-test-a", "p-test-b"]);
    assert.deepEqual(Object.keys(s.stacks), ["root"], "the per-folder stack is dropped");
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    sc.add({ type: "try-finished", request: ID, push, result: "green", summary: "green" });
    sc.settle();
    sc.complete(`try-table:${push}:final`, { output: table() });
    sc.settle();
    assert.deepEqual(sc.open().sort(), ["file-bug:p-test-a:meta-bug-step", "file-bug:p-test-b:meta-bug-step"], "nothing for the per-folder stack");
    const keys = sc.view().jobs.map((j) => j.purpose.key);
    assert.ok(!keys.some((k) => /^[a-z-]+:a(:|$)/.test(k)), JSON.stringify(keys));
    assert.ok(!sc.state().needsUser.some((n) => n.stack === "a"));
  });

  it("orders by an author's lands-after that names another patch by an earlier sha, or by its title", () => {
    for (const what of [`${sha("2").slice(0, 12)} (stack: 1d1e0248d718) the other fix`, "Fix test_b"]) {
      const sc = twoReviewed({ landsAfter: [{ what, reason: "fails without it" }] });
      sc.complete("wt:root", { output: { name: `${ID}-root`, path: `/wt/${ID}-root`, branch: `${ID}-root` } });
      sc.settle();
      const key = sc.view().jobs.find((j) => j.purpose.what === "assemble")!.purpose.key;
      sc.complete(key, { output: { branch: `${ID}-root`, commits: [{ sha: sha("1"), newSha: sha("a") }, { sha: sha("2"), newSha: sha("b") }], skipped: [], empty: [] } });
      sc.settle();
      const hash = key.split(":")[2];
      sc.complete(`deps:root:${hash}`, { output: [] });
      sc.complete(`effort:p-test-a:${sha("1")}`, { report: { effort: 2, reason: "r", feedback: [] } });
      sc.complete(`effort:p-test-b:${sha("2")}`, { report: { effort: 1, reason: "r", feedback: [] } });
      sc.settle();
      const input = JSON.parse(sc.plan(keyOf(sc, `order:root:${hash}:`)).files![0].content);
      assert.deepEqual(input.deps.map((d: { patch: string; needs: string; kind: string }) => [d.patch, d.needs, d.kind]), [["p-test-a", "p-test-b", "hard"]], what);
    }
  });

  it("goes on when an author reported its commit by a short sha (12 or 7 characters)", () => {
    for (const length of [12, 7]) {
      const sc = workList([group("ka", "a/test_a.js", "boom")]);
      investigating(sc, "i-test-a");
      reviewed(sc, "i-test-a", sha("1").slice(0, length), "a/test_a.js");
      sc.complete("wt:root", { output: { name: `${ID}-root`, path: `/wt/${ID}-root`, branch: `${ID}-root` } });
      const [assemble] = sc.settle();
      sc.complete(assemble, { output: { branch: `${ID}-root`, commits: [{ sha: sha("1"), newSha: sha("a") }], skipped: [], empty: [] } });
      assert.equal(sc.state().patches["p-test-a"].worktree, `/wt/${ID}-root`, `${length} characters`);
      assert.ok(sc.settle().includes(`deps:root:${assemble.split(":")[2]}`));
    }
  });

  it("drops the ⚑ of a job of an earlier version of the stack", () => {
    const sc = twoReviewed();
    sc.startJob({ purpose: { key: "review-stack:root:0123456789", what: "review-stack", stack: "root" }, kind: "agent", name: "review-stack", cwd: "/wt", agent: { sessionId: "s-old", resume: false, message: "x" } });
    const old = sc.running("review-stack:root:0123456789");
    sc.complete("review-stack:root:0123456789", { exitCode: -1, error: "cancelled by you" });
    sc.add({ type: "needs-user", request: ID, key: `stopped:${old}`, action: "stopped", detail: "", job: old });
    sc.settle();
    assert.ok(!sc.open().includes(`stopped:${old}`));
  });

  it("waits for every item of the folder", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom"), group("kb", "a/test_b.js", "bang")]);
    investigating(sc, "i-test-a");
    investigating(sc, "i-test-b");
    reviewed(sc, "i-test-a", sha("1"), "a/test_a.js");
    assert.ok(!sc.view().byKey.has("wt:root"));
  });

  it("sends a stack review's must-fix finding to that patch's author", () => {
    const sc = twoReviewed();
    sc.complete("wt:root", { output: { path: `/wt/${ID}-root` } });
    sc.settle();
    const key = sc.view().jobs.find((j) => j.purpose.what === "assemble")!.purpose.key;
    const hash = key.split(":")[2];
    sc.complete(key, { output: { commits: [{ sha: sha("1"), newSha: sha("a") }, { sha: sha("2"), newSha: sha("b") }] } });
    sc.settle();
    sc.complete(`deps:root:${hash}`, { output: [] });
    sc.complete(`effort:p-test-a:${sha("1")}`, { report: { effort: 2, reason: "r", feedback: [] } });
    sc.complete(`effort:p-test-b:${sha("2")}`, { report: { effort: 1, reason: "r", feedback: [] } });
    sc.settle();
    sc.complete(keyOf(sc, `order:root:${hash}:`), { output: { order: ["p-test-a", "p-test-b"], flippedSoftDeps: [] } });
    assert.deepEqual(sc.settle(), [keyOf(sc, `review-stack:root:${hash}:`)]);
    const review = sc.complete(keyOf(sc, `review-stack:root:${hash}:`), { report: { findings: [{ patch: sha("b"), severity: "must-fix", text: "same approach as test_a" }], addDeps: [], removeDeps: [], feedback: [] } });
    assert.deepEqual(sc.settle(), [`author:i-test-b:stack-review:${review}`]);
    assert.match(sc.plan(`author:i-test-b:stack-review:${review}`).agent?.message ?? "", /same approach as test_a[^]*drop your commits and report "left as-is"/);
    assert.equal(sc.state().items["i-test-b"].state, "investigating");
  });

  it("sends a change the stack review wants folded into another item's commit to that commit's author", () => {
    const sc = twoReviewed();
    sc.complete("wt:root", { output: { path: `/wt/${ID}-root` } });
    sc.settle();
    const key = sc.view().jobs.find((j) => j.purpose.what === "assemble")!.purpose.key;
    const hash = key.split(":")[2];
    sc.complete(key, { output: { commits: [{ sha: sha("1"), newSha: sha("a") }, { sha: sha("2"), newSha: sha("b") }] } });
    sc.settle();
    sc.complete(`deps:root:${hash}`, { output: [] });
    sc.complete(`effort:p-test-a:${sha("1")}`, { report: { effort: 2, reason: "r", feedback: [] } });
    sc.complete(`effort:p-test-b:${sha("2")}`, { report: { effort: 1, reason: "r", feedback: [] } });
    sc.settle();
    sc.complete(keyOf(sc, `order:root:${hash}:`), { output: { order: ["p-test-a", "p-test-b"], flippedSoftDeps: [] } });
    sc.settle();
    const review = sc.complete(keyOf(sc, `review-stack:root:${hash}:`), { report: { findings: [{ patch: sha("b"), into: sha("a"), severity: "must-fix", text: "the threshold belongs in the GC patch" }], addDeps: [], removeDeps: [], feedback: [] } });
    assert.deepEqual(sc.settle(), [`author:i-test-a:stack-review:${review}`], "not test_b's author, who can't amend test_a's commit");
    assert.match(sc.plan(`author:i-test-a:stack-review:${review}`).agent?.message ?? "", new RegExp(`take in the change of [^]*git show ${sha("b").slice(0, 12)}[^]*the threshold belongs in the GC patch`));
    // Its commit unchanged, as it already had the change: the duplicate's author drops it, not you.
    const answer = sc.complete(`author:i-test-a:stack-review:${review}`, { report: { state: "fix verified locally", summary: "My commit already has the threshold.", cause: "c", verification: "v", commits: [sha("1")], landsAfter: [], feedback: [] } });
    sc.settle();
    sc.complete(`import:${answer}`, { output: imported(sha("1"), "Bug XXXXXXX - Fix a/test_a.js, r=smaug.", ["a/test_a.js"]) });
    // Its unchanged commit's checks again.
    let next = sc.settle();
    for (let n = 0; n < 10 && !next.includes(`author:i-test-b:stack-review:${review}`); n++) {
      for (const k of next) {
        if (k.startsWith("msg:")) sc.complete(k, { output: "Bug XXXXXXX - Fix\n\nBody.\n" });
        else if (k.startsWith("lint")) sc.complete(k, { output: lintOk });
        else if (k.startsWith("review:")) sc.complete(k, { report: ok });
      }
      next = sc.settle();
    }
    assert.ok(next.includes(`author:i-test-b:stack-review:${review}`), next.join(", "));
    assert.match(sc.plan(`author:i-test-b:stack-review:${review}`).agent?.message ?? "", /already makes this change, and stays: drop yours[^]*That patch's author: My commit already has the threshold\./);
    assert.ok(!sc.state().needsUser.some((n) => n.key.startsWith("stack-review:")), "nothing for you yet");
  });

  it("a patch the stack review keeps flagging after rounds with its author comes to you on its group's row; the others' authors are still told", () => {
    const sc = twoReviewed();
    sc.complete("wt:root", { output: { path: `/wt/${ID}-root` } });
    sc.settle();
    const key = sc.view().jobs.find((j) => j.purpose.what === "assemble")!.purpose.key;
    const hash = key.split(":")[2];
    sc.complete(key, { output: { commits: [{ sha: sha("1"), newSha: sha("a") }, { sha: sha("2"), newSha: sha("b") }] } });
    sc.settle();
    sc.complete(`deps:root:${hash}`, { output: [] });
    sc.complete(`effort:p-test-a:${sha("1")}`, { report: { effort: 2, reason: "r", feedback: [] } });
    sc.complete(`effort:p-test-b:${sha("2")}`, { report: { effort: 1, reason: "r", feedback: [] } });
    sc.settle();
    sc.complete(keyOf(sc, `order:root:${hash}:`), { output: { order: ["p-test-a", "p-test-b"], flippedSoftDeps: [] } });
    sc.settle();
    // Its author already answered three stack reviews flagging the same patch (other reviews of the stack don't count).
    for (const n of [1, 2, 3]) {
      sc.add({ type: "job-started", request: ID, job: `j-r${n}`, kind: "agent", name: "review-stack", pid: 1, pidStartTime: 1, cmd: [], cwd: "/wt", codeVersion: "t", sessionId: `s-r${n}`, purpose: { key: `review-stack:old:${n}`, what: "review-stack", stack: "root" } } as never);
      sc.reports.set(`j-r${n}`, { findings: [{ patch: sha("b"), severity: "must-fix", text: "duplicates test_a's fix" }], addDeps: [], removeDeps: [], feedback: [] });
      sc.add({ type: "job-finished", request: ID, job: `j-r${n}`, exitCode: 0, durationMs: 1 });
      sc.add({ type: "job-started", request: ID, job: `j-sr${n}`, item: "i-test-b", kind: "agent", name: "investigate-and-fix", pid: 1, pidStartTime: 1, cmd: [], cwd: "/wt", codeVersion: "t", sessionId: "s", purpose: { key: `author:i-test-b:stack-review:j-r${n}`, what: "author", item: "i-test-b", reason: "stack review" } } as never);
      sc.reports.set(`j-sr${n}`, fixed([sha("2")]));
      sc.add({ type: "job-finished", request: ID, job: `j-sr${n}`, exitCode: 0, durationMs: 1 });
    }
    const review = sc.complete(keyOf(sc, `review-stack:root:${hash}:`), {
      report: { findings: [{ patch: sha("b"), severity: "must-fix", text: "duplicates test_a's fix" }, { patch: sha("a"), severity: "must-fix", text: "typo in the message" }], addDeps: [], removeDeps: [], feedback: [] },
    });
    assert.deepEqual(sc.settle().filter((k) => k.startsWith("author:")), [`author:i-test-a:stack-review:${review}`]);
    const flag = sc.state().needsUser.find((n) => n.key === `stack-review:i-test-b:${review}`);
    assert.equal(flag?.item, "i-test-b");
    assert.match(flag?.detail ?? "", /duplicates test_a's fix/);
    // Its author running again since (your message to it): that run answers the ⚑.
    sc.now += 60_000;
    sc.add({ type: "job-started", request: ID, job: "j-told", item: "i-test-b", kind: "agent", name: "investigate-and-fix", pid: 1, pidStartTime: 1, cmd: [], cwd: "/wt", codeVersion: "t", sessionId: "s", purpose: { key: "author:i-test-b:continue:c-1", what: "author", item: "i-test-b", reason: "continue" } } as never);
    sc.settle();
    assert.ok(!sc.state().needsUser.some((n) => n.key === `stack-review:i-test-b:${review}`));
  });

  it("rounds an author spent on one stack review finding don't count against another: it's asked about that one", () => {
    const sc = twoReviewed();
    sc.complete("wt:root", { output: { path: `/wt/${ID}-root` } });
    sc.settle();
    const key = sc.view().jobs.find((j) => j.purpose.what === "assemble")!.purpose.key;
    const hash = key.split(":")[2];
    sc.complete(key, { output: { commits: [{ sha: sha("1"), newSha: sha("a") }, { sha: sha("2"), newSha: sha("b") }] } });
    sc.settle();
    sc.complete(`deps:root:${hash}`, { output: [] });
    sc.complete(`effort:p-test-a:${sha("1")}`, { report: { effort: 2, reason: "r", feedback: [] } });
    sc.complete(`effort:p-test-b:${sha("2")}`, { report: { effort: 1, reason: "r", feedback: [] } });
    sc.settle();
    sc.complete(keyOf(sc, `order:root:${hash}:`), { output: { order: ["p-test-a", "p-test-b"], flippedSoftDeps: [] } });
    sc.settle();
    for (const n of [1, 2, 3]) {
      sc.add({ type: "job-started", request: ID, job: `j-r${n}`, kind: "agent", name: "review-stack", pid: 1, pidStartTime: 1, cmd: [], cwd: "/wt", codeVersion: "t", sessionId: `s-r${n}`, purpose: { key: `review-stack:old:${n}`, what: "review-stack", stack: "root" } } as never);
      sc.reports.set(`j-r${n}`, { findings: [{ patch: sha("a"), severity: "must-fix", text: "typo in the message" }], addDeps: [], removeDeps: [], feedback: [] });
      sc.add({ type: "job-finished", request: ID, job: `j-r${n}`, exitCode: 0, durationMs: 1 });
      sc.add({ type: "job-started", request: ID, job: `j-sr${n}`, item: "i-test-a", kind: "agent", name: "investigate-and-fix", pid: 1, pidStartTime: 1, cmd: [], cwd: "/wt", codeVersion: "t", sessionId: "s", purpose: { key: `author:i-test-a:stack-review:j-r${n}`, what: "author", item: "i-test-a", reason: "stack review" } } as never);
      sc.reports.set(`j-sr${n}`, fixed([sha("1")]));
      sc.add({ type: "job-finished", request: ID, job: `j-sr${n}`, exitCode: 0, durationMs: 1 });
    }
    const review = sc.complete(keyOf(sc, `review-stack:root:${hash}:`), { report: { findings: [{ patch: sha("b"), into: sha("a"), severity: "must-fix", text: "test_b's tests belong in test_a's fix" }], addDeps: [], removeDeps: [], feedback: [] } });
    assert.deepEqual(sc.settle().filter((k) => k.startsWith("author:")), [`author:i-test-a:stack-review:${review}`]);
    assert.ok(!sc.state().needsUser.some((n) => n.key.startsWith("stack-review:")));
  });

  it("a patch whose commit comes out empty in the stack goes back to its author, told another commit covers it", () => {
    const sc = twoReviewed();
    sc.complete("wt:root", { output: { path: `/wt/${ID}-root` } });
    sc.settle();
    const key = sc.view().jobs.find((j) => j.purpose.what === "assemble")!.purpose.key;
    sc.complete(key, { output: { commits: [{ sha: sha("1"), newSha: sha("a") }], empty: [sha("2")] } });
    const started = sc.settle();
    const told = started.find((k) => k.startsWith("author:i-test-b:empty:"))!;
    assert.ok(told, String(started));
    assert.match(sc.plan(told).agent?.message ?? "", /made no change[^]*report "left as-is", with that commit's sha in `coveredBy`/);
    assert.equal(sc.state().items["i-test-b"].state, "investigating");
    // Its answer names the covering patch, which then fixes its tests too: by its author's sha, before the stack
    // rebased it.
    sc.complete(told, { report: { ...fixed([]), state: "left as-is", summary: "covered by test_a's fix", coveredBy: sha("1").slice(0, 12) } });
    assert.equal(sc.state().items["i-test-b"].coveredBy, "p-test-a");
  });

  it("a landed patch whose commit comes out empty in the stack (the base has it) goes to nobody", () => {
    const sc = twoReviewed();
    sc.add({ type: "review-status", request: ID, patch: "p-test-b", revision: 500, status: "published", reviewers: [], comments: [] });
    sc.complete("wt:root", { output: { path: `/wt/${ID}-root` } });
    sc.settle();
    const key = sc.view().jobs.find((j) => j.purpose.what === "assemble")!.purpose.key;
    sc.complete(key, { output: { commits: [{ sha: sha("1"), newSha: sha("a") }], empty: [sha("2")] } });
    const started = sc.settle();
    assert.ok(!started.some((k) => k.startsWith("author:i-test-b:")), String(started));
  });

  it("hands a text conflict to resolve-conflict, then assembles the rest", () => {
    const sc = twoReviewed();
    sc.complete("wt:root", { output: { path: `/wt/${ID}-root` } });
    sc.settle();
    const key = sc.view().jobs.find((j) => j.purpose.what === "assemble")!.purpose.key;
    const hash = key.split(":")[2];
    sc.complete(key, { output: { commits: [], conflict: { sha: sha("1"), files: ["a/test_a.js"] }, remaining: [sha("2")] } });
    assert.deepEqual(sc.settle(), [`resolve:root:${hash}:${sha("1")}`]);
    assert.deepEqual(sc.plan(`resolve:root:${hash}:${sha("1")}`).agent?.vars, { sha: sha("1"), base: `${ID}-root`, files: "a/test_a.js" });
    sc.complete(`resolve:root:${hash}:${sha("1")}`, { report: { state: "resolved", commit: sha("a"), explanation: "kept both", feedback: [] } });
    assert.equal(sc.state().patches["p-test-a"].sha, sha("a"));
    const rest = `assemble:root:${hash}:after:${sha("1").slice(0, 12)}`;
    assert.deepEqual(sc.settle(), [rest]);
    assert.deepEqual(sc.plan(rest).cli?.args, ["assemble", "--cwd", `/wt/${ID}-root`, "--branch", `${ID}-root`, "--leave-conflict", sha("2")]);
    sc.complete(rest, { output: { commits: [{ sha: sha("2"), newSha: sha("b") }] } });
    assert.ok(sc.settle().includes(`deps:root:${hash}`));
  });
  it("a conflict an assembly in another order meets again gets a resolution of its own, not the earlier one's", () => {
    const sc = twoReviewed();
    sc.complete("wt:root", { output: { path: `/wt/${ID}-root` } });
    sc.settle();
    const key = sc.view().jobs.find((j) => j.purpose.what === "assemble")!.purpose.key;
    const hash = key.split(":")[2];
    sc.complete(key, { output: { commits: [], conflict: { sha: sha("1"), files: ["a/test_a.js"] }, remaining: [sha("2")] } });
    sc.settle();
    sc.complete(`resolve:root:${hash}:${sha("1")}`, { report: { state: "resolved", commit: sha("a"), explanation: "kept both", feedback: [] } });
    sc.settle();
    sc.complete(`${key}:after:${sha("1").slice(0, 12)}`, { output: { commits: [{ sha: sha("2"), newSha: sha("b") }] } });
    sc.settle();
    // test_a's patch needs test_b's: assembled again, test_b's first, and test_a's conflicts again.
    sc.complete(`deps:root:${hash}`, { output: [{ patch: sha("a"), needs: sha("b"), kind: "hard", reason: "textual", source: "textual" }] });
    const deps = sc.settle().find((k) => k.startsWith(`${key}:deps-`))!;
    assert.ok(deps);
    const rewrite = sc.complete(deps, { output: { mapping: { [sha("2")]: sha("c") }, conflict: { sha: sha("1"), files: ["a/test_a.js"] }, remaining: [], conflictLeft: true } });
    const resolve = `resolve:root:${hash}:${sha("1")}:${rewrite}`;
    assert.deepEqual(sc.settle(), [resolve], "the cherry-pick it left in progress is resolved, not taken as done");
  });
  it("a conflict left in progress by an assembly the stack changed past before its resolve-conflict ran is aborted before the next assembly", () => {
    const sc = twoReviewed();
    sc.complete("wt:root", { output: { path: `/wt/${ID}-root` } });
    sc.settle();
    const key = sc.view().jobs.find((j) => j.purpose.what === "assemble")!.purpose.key;
    const left = sc.complete(key, { output: { commits: [], conflict: { sha: sha("1"), files: ["a/test_a.js"] }, remaining: [sha("2")], conflictLeft: true } });
    // Before its resolve-conflict starts, the stack goes on to its next version (redo-step: a new epoch).
    sc.add({ type: "step", request: ID, step: "stack" });
    assert.deepEqual(sc.settle(), [`abort:${left}`], "the cherry-pick it left goes first");
    sc.complete(`abort:${left}`, { output: "" });
    const next = sc.settle();
    assert.equal(next.length, 1);
    assert.ok(next[0].startsWith("assemble:root:") && next[0] !== key, next.join(", "));
  });
  it("a patch whose fix is already there (an earlier stack patch, or the base): its author keeps only what isn't covered", () => {
    const sc = twoReviewed();
    sc.complete("wt:root", { output: { path: `/wt/${ID}-root` } });
    sc.settle();
    const key = sc.view().jobs.find((j) => j.purpose.what === "assemble")!.purpose.key;
    const hash = key.split(":")[2];
    sc.complete(key, { output: { commits: [], conflict: { sha: sha("1"), files: ["a/test_a.js"] }, remaining: [sha("2")] } });
    sc.settle();
    sc.complete(`resolve:root:${hash}:${sha("1")}`, { report: { state: "already fixed", explanation: "stack patch 5bda7bf makes the same change", feedback: [] } });
    const resolve = sc.view().byKey.get(`resolve:root:${hash}:${sha("1")}`)![0].job;
    assert.deepEqual(sc.settle(), [`abort:${resolve}:v2`], "the cherry-pick left in progress goes first");
    assert.deepEqual(sc.plan(`abort:${resolve}:v2`).cli, { tool: "sh", args: ["-c", 'test ! -e "$(git rev-parse --git-path CHERRY_PICK_HEAD)" || git cherry-pick --abort'] });
    sc.complete(`abort:${resolve}:v2`, { output: "" });
    const covered = `author:i-test-a:covered:${resolve}`;
    assert.deepEqual(sc.settle(), [covered]);
    assert.match(sc.plan(covered).agent?.message ?? "", /stack patch 5bda7bf makes the same change[^]*keep only what it doesn't already do[^]*"left as-is"/);
    assert.deepEqual(sc.state().needsUser, []);
  });

  it("a conflict on a patch whose author reported a short sha goes to resolve-conflict too", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom", 3), group("kb", "a/test_b.js", "bang", 1)]);
    investigating(sc, "i-test-a");
    investigating(sc, "i-test-b");
    reviewed(sc, "i-test-a", sha("1").slice(0, 12), "a/test_a.js");
    reviewed(sc, "i-test-b", sha("2"), "a/test_b.js", { title: "Bug 22 - Fix test_b, r=smaug.", bug: 22 });
    sc.complete("wt:root", { output: { path: `/wt/${ID}-root` } });
    sc.settle();
    const key = sc.view().jobs.find((j) => j.purpose.what === "assemble")!.purpose.key;
    const hash = key.split(":")[2];
    sc.complete(key, { output: { commits: [], conflict: { sha: sha("1"), files: ["a/test_a.js"] }, remaining: [sha("2")] } });
    assert.deepEqual(sc.settle(), [`resolve:root:${hash}:${sha("1")}`]);
    assert.deepEqual(sc.purpose(`resolve:root:${hash}:${sha("1")}`).patches, { [sha("1").slice(0, 12)]: "p-test-a" });
  });
});

describe("a fix on a bug of its own", () => {
  it("replaces the one its first commit had; a commit added after it shares that bug", () => {
    const sc = stacked();
    assert.equal(sc.state().patches["p-test-b"].bug, 22);
    command(sc, { cmd: "continue", item: "i-test-b", text: "Fix it in the harness instead, on a bug of its own." });
    const key = sc.state().queuedAuthors?.[0]?.key ?? sc.view().jobs.findLast((j) => j.purpose.key.startsWith("author:i-test-b:") && !j.end)!.purpose.key;
    sc.settle();
    const draft = (c: string) => ({ bugDrafts: [{ commits: [c], draft: bugDraft }] });
    assert.throws(() => sc.complete(key, { report: fixed([sha("2"), sha("e")], draft(sha("e"))) }), /Your first commit is on Bug 22/);
    sc.complete(key, { report: fixed([sha("e")], draft(sha("e"))) });
  });
});

describe("6. verify on try", () => {
  it("a failure you leave as a follow-up doesn't go to its author", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.settle();
    sc.complete(`push:${push}`, { output: { rev: "fed", landoJobId: 1, treeherderUrl: "t" } });
    sc.settle();
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "s" });
    sc.settle();
    command(sc, { cmd: "follow-up", push, patch: "p-test-a" });
    sc.complete(`try-table:${push}:final`, { output: table([{ test: "a/test_a.js", config: "linux", result: "fail", failures: ["slow in chaos mode"], taskIds: ["T1"] }]) });
    assert.ok(!sc.settle().some((k) => k.startsWith("author:i-test-a:try:")));
  });

  it("asks you when its planner plans no push while the stack's pushes so far, triaged, aren't green", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.settle();
    sc.complete(`push:${push}`, { output: { rev: "fed", landoJobId: 1, treeherderUrl: "t" } });
    sc.settle();
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "5 jobs, 1 failed: linux (testfailed)" });
    sc.settle();
    sc.complete(`try-table:${push}:final`, { output: table([{ test: "x/test_other.js", config: "linux", result: "fail", failures: ["boom"], taskIds: ["T1"] }]) });
    sc.settle();
    sc.complete(`triage:${push}:final:v2`, { report: { cells: [{ test: "x/test_other.js", verdict: "still failing", evidence: "boom" }], feedback: [] } });
    sc.settle();
    // Its work item, made from the triage, ends without a fix.
    sc.add({ type: "item-state", request: ID, item: "i-test-other", state: "left as-is" });
    sc.add({ type: "step", request: ID, step: "verify on try" });
    const since = sc.settle().find((k) => k.startsWith("since:"))!;
    sc.complete(since, { output: { changes: [], removed: [] } });
    const plan2 = sc.settle().find((k) => k.startsWith("plan:verify:"))!;
    sc.complete(plan2, { report: { pushes: [], feedback: [] } });
    sc.settle();
    assert.equal(sc.state().step, "verify on try");
    const flag = sc.state().needsUser.find((n) => n.key.startsWith("no-push:"));
    assert.equal(flag?.detail, "fed (5 jobs, 1 failed). Its planner judged that they already cover what changed since. Tell the factory what to do.");
  });

  it("plans the push you ask for while the stack is verified at once, not with its next verification", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.settle();
    sc.complete(`push:${push}`, { output: { rev: "fed", landoJobId: 1, treeherderUrl: "t" } });
    sc.settle();
    // Still running, the stack unchanged: you ask for a push of it.
    sc.now += 60_000;
    command(sc, { cmd: "verify-stack", reason: "the whole stack again" });
    const since = sc.settle().find((k) => k.startsWith("since:"));
    assert.ok(since, "what changed since the running push, for the plan of your push");
    sc.complete(since, { output: { changes: [], removed: [] } });
    const asked = sc.settle().find((k) => k.startsWith("plan:verify:root:") && k.includes(":ask1"));
    assert.ok(asked, "planned now");
    assert.match(String(sc.plan(asked).agent?.vars?.goal), /The user asked for this push: “the whole stack again”/);
  });

  it("doesn't triage a finished push again when the request comes back to verify on try, only on your redo-step", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.settle();
    sc.complete(`push:${push}`, { output: { rev: "fed", landoJobId: 1, treeherderUrl: "t" } });
    sc.settle();
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "s" });
    sc.settle();
    sc.complete(`try-table:${push}:final`, { output: table([{ test: "x/test_other.js", config: "linux", result: "fail", failures: ["boom"], taskIds: ["T1"] }]) });
    assert.ok(sc.settle().includes(`triage:${push}:final:v2`));
    // Back through the stack with more fixes: a new step event, the push's results unchanged.
    sc.add({ type: "step", request: ID, step: "investigate and fix" });
    sc.add({ type: "step", request: ID, step: "stack" });
    sc.add({ type: "step", request: ID, step: "verify on try" });
    assert.ok(!sc.settle().some((k) => k.startsWith(`try-table:${push}:`) || k.startsWith(`triage:${push}:`)));
    // Your redo-step reads it again.
    sc.add({ type: "step", request: ID, step: "verify on try", redo: true });
    assert.ok(sc.settle().includes(`try-table:${push}:final@2`));
  });

  it("doesn't resume an author you stopped with the failures a push found, until you answer its ⚑", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.settle();
    sc.complete(`push:${push}`, { output: { rev: "fed", landoJobId: 1, treeherderUrl: "t" } });
    sc.settle();
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "s" });
    sc.settle();
    sc.add({ type: "needs-user", request: ID, key: "stopped:j-x", action: "investigate-and-fix stopped by you", detail: "d", job: "j-x", item: "i-test-a" });
    sc.complete(`try-table:${push}:final`, { output: table([{ test: "a/test_a.js", config: "linux", result: "fail", failures: ["boom"], taskIds: ["T1"] }]) });
    assert.ok(!sc.settle().some((k) => k.startsWith("author:i-test-a:try:")));
    sc.add({ type: "user-done", request: ID, key: "stopped:j-x" });
    assert.ok(sc.settle().some((k) => k.startsWith("author:i-test-a:try:")));
  });

  it("plans the pushes, then routes matched failures to their author and the rest to triage", () => {
    const sc = stacked();
    assert.equal(sc.state().step, "verify on try");
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    const vars = sc.plan(planKey).agent!.vars!;
    assert.equal(vars.branch, `${ID}-root`);
    const failures = JSON.parse(sc.plan(planKey).files![0].content);
    assert.deepEqual(failures.map((f: { patch: string }) => f.patch), ["p-test-a", "p-test-b"]);
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [sha("c"), sha("d")], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    assert.deepEqual(sc.settle(), [`push:${push}`]);
    sc.complete(`push:${push}`, { output: { rev: "fed", landoJobId: 1, treeherderUrl: "t" } });
    assert.equal(sc.state().items["i-test-a"].state, "in try");
    assert.deepEqual(sc.settle(), [`watch:${push}`]);
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "s" });
    sc.settle();
    sc.complete(`try-table:${push}:final`, {
      output: table([
        { test: "a/test_a.js", config: "linux", result: "fail", failures: ["still boom"], taskIds: ["T1"] },
        { test: "z/test_z.js", config: "linux", result: "fail", failures: ["zap"], taskIds: ["T2"] },
      ]),
    });
    const started = sc.settle();
    assert.deepEqual(started.sort(), [`author:i-test-a:try:${push}`, `triage:${push}:final:v2`].sort());
    assert.match(sc.plan(`author:i-test-a:try:${push}`).agent?.message ?? "", /a\/test_a.js on linux: still boom/);
    const input = JSON.parse(sc.plan(`triage:${push}:final:v2`).files![0].content);
    // The push's patches and their files, so triage can tell a failure one of them caused.
    assert.deepEqual(input.patches, [
      { id: "p-test-b", sha: sha("c"), title: "Bug 22 - Fix test_b, r=smaug.", files: ["a/test_b.js"] },
      { id: "p-test-a", sha: sha("d"), title: "Bug XXXXXXX - Fix a/test_a.js, r=smaug.", files: ["a/test_a.js"] },
    ]);
    assert.deepEqual([input.rev, input.rows.map((r: { test: string }) => r.test), input.unparsed], ["fed", ["z/test_z.js"], []]);
    // The factory reorders the stack after the push: its patch's sha changes, not what its author pushed.
    const b = sc.state().patches["p-test-b"];
    sc.add({ type: "patch", request: ID, patch: b.id, item: b.item, sha: sha("e"), worktree: b.worktree, title: b.title, bug: b.bug });
    sc.complete(`triage:${push}:final:v2`, { report: { cells: [{ test: "z/test_z.js", verdict: "broken by patch", patch: sha("c"), evidence: "TypeError" }], feedback: [] } });
    assert.deepEqual(sc.settle(), [`author:i-test-b:try:${push}`]);
    assert.equal(sc.state().step, "verify on try");
  });

  // A test a patch fixes, still failing on its push, goes to its author; one an author disowns without a change is
  // settled by an agent of its own.
  function disowned(): { sc: Scenario; push: string; settle: string } {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [sha("c"), sha("d")], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.settle();
    sc.complete(`push:${push}`, { output: { rev: "fed", landoJobId: 1, treeherderUrl: "t" } });
    sc.settle();
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "s" });
    sc.settle();
    // Nothing parsed: triage reads the logs.
    sc.complete(`try-table:${push}:final`, { output: table([], [{ taskId: "T1", jobName: "mac", reason: "no profile" }]) });
    sc.settle();
    sc.complete(`triage:${push}:final:v2`, {
      report: {
        cells: [
          { test: "a/test_a.js", config: "mac", verdict: "still failing", evidence: "menu not scrolled" },
          { test: "z/test_z.js", config: "linux", verdict: "broken by patch", patch: "p-test-b", evidence: "submenu closed" },
        ],
        feedback: [],
      },
    });
    assert.deepEqual(sc.settle().sort(), [`author:i-test-a:try:${push}`, `author:i-test-b:try:${push}`]);
    assert.match(sc.plan(`author:i-test-a:try:${push}`).agent?.message ?? "", /a\/test_a.js on mac \(still failing with your fix\): menu not scrolled/);
    const b = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("author:i-test-b:") && j.end)!;
    sc.complete(`author:i-test-b:try:${push}`, { report: fixed(commitsOf(b.name, sc.reports.get(b.job)), { summary: "Not mine: test_a's harness change moves the frame." }) });
    sc.settle();
    // Its commit as it was: the patch stays where the stack has it.
    const inStack = sc.state().patches["p-test-b"];
    const answer = sc.view().byKey.get(`author:i-test-b:try:${push}`)![0].job;
    sc.complete(`import:${answer}`, { output: imported(commitsOf(b.name, sc.reports.get(b.job))[0], inStack.title, ["a/test_b.js"], 22) });
    sc.settle();
    assert.deepEqual([sc.state().patches["p-test-b"].sha, sc.state().patches["p-test-b"].worktree], [inStack.sha, inStack.worktree]);
    const settle = `settle:${push}:i-test-b:${answer}`;
    assert.equal(sc.plan(settle).name, "settle-disowned");
    assert.equal(JSON.parse(sc.plan(settle).files![0].content).authorAnswer, "Not mine: test_a's harness change moves the frame.");
    return { sc, push, settle };
  }

  it("a patch whose hard dependency's item closed without landing has its author told, once: what it took from it is gone", () => {
    const sc = stacked();
    sc.add({ type: "dep", request: ID, dep: { patch: "p-test-b", needs: "p-test-a", kind: "hard", reason: "its head.js wait fixes this race", source: "agent", reported: "abc" } });
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "left as-is", detail: "already fixed on central" });
    const started = sc.settle();
    const key = started.find((k) => k.startsWith("author:i-test-b:dep-dropped:p-test-a"));
    assert.ok(key, "its author is resumed");
    assert.match(sc.plan(key!).agent?.message ?? "", /its head\.js wait fixes this race\nThat commit left the stack: its item is left as-is \(already fixed on central\)\. What your fix took from it is gone/);
    sc.complete(key!, { report: fixed([sha("b2")]) });
    assert.ok(!sc.settle().some((k) => k.includes("dep-dropped")), "once");
  });

  it("a build a patch broke goes to its author even when it changed its commits since the push: those may not touch it", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [sha("c"), sha("d")], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.settle();
    sc.complete(`push:${push}`, { output: { rev: "fed", landoJobId: 1, treeherderUrl: "t" } });
    sc.settle();
    // Its author amended its commit since (a later run of its own).
    sc.add({ type: "job-started", request: ID, job: "j-amend", item: "i-test-b", kind: "agent", name: "investigate-and-fix", pid: 1, pidStartTime: 1, cmd: ["claude"], cwd: "/wt/b", codeVersion: "t", sessionId: "s-b", purpose: { key: "author:i-test-b:continue:x", what: "author", item: "i-test-b", reason: "continue" } } as EventInput);
    sc.reports.set("j-amend", fixed([sha("e")]));
    sc.add({ type: "job-finished", request: ID, job: "j-amend", exitCode: 0, durationMs: 1 });
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "s" });
    sc.settle();
    sc.complete(`try-table:${push}:final`, { output: table([], [{ taskId: "T1", jobName: "build-linux64/debug", reason: "busted" }]) });
    sc.settle();
    sc.complete(`triage:${push}:final:v2`, {
      report: {
        cells: [
          { test: "z/test_z.js", config: "linux", verdict: "broken by patch", patch: "p-test-b", evidence: "submenu closed" },
          { test: "b/x.cpp", config: "build-linux64/debug", taskId: "T1", verdict: "broken by patch", patch: "p-test-b", evidence: "x.cpp:3: error: unreachable" },
        ],
        feedback: [],
      },
    });
    const started = sc.settle();
    assert.ok(started.includes(`author:i-test-b:try:${push}:build`));
    const message = sc.plan(`author:i-test-b:try:${push}:build`).agent?.message ?? "";
    assert.match(message, /an earlier version of your commits: check whether your change since fixed them/);
    assert.match(message, /b\/x\.cpp on build-linux64\/debug: x\.cpp:3: error: unreachable/);
    assert.doesNotMatch(message, /submenu closed/, "a test failure of the older version may be fixed: only the build");
  });

  it("an author's disowned failures, settled as not its patch, are only noted: no work item you didn't ask for", () => {
    const { sc, push, settle } = disowned();
    sc.complete(settle, { report: { verdict: "not its patch", reason: "The profile shows the patched code never ran.", feedback: [] } });
    sc.settle();
    assert.ok(!sc.state().needsUser.some((x) => x.key === `disowned:${push}:i-test-b`));
    assert.ok(!Object.values(sc.state().items).some((i) => i.group.tests.includes("z/test_z.js")), "no item for the disowned failure");
    assert.deepEqual(sc.of("tests-asked"), []);
    assert.ok(sc.of("note").some((e) => /z\/test_z\.js/.test(e.text)), "noted");
  });

  it("settled as its patch, go back to its author with what decided it; still disowned, or unclear, they're yours", () => {
    const { sc, push, settle } = disowned();
    sc.complete(settle, { report: { verdict: "its patch", reason: "The profile shows the patched menu code closing the submenu.", feedback: [] } });
    const told = `author:i-test-b:try:${push}:settled`;
    assert.ok(sc.settle().includes(told));
    assert.match(sc.plan(told).agent?.message ?? "", /they are your patch's:\n- z\/test_z.js on linux: submenu closed[^]*What decided it: The profile shows the patched menu code/);
    assert.ok(!sc.state().needsUser.some((x) => x.key === `disowned:${push}:i-test-b`));
    const b = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("author:i-test-b:") && j.end && j.purpose.key !== told)!;
    sc.complete(told, { report: fixed(commitsOf(b.name, sc.reports.get(b.job)), { disagreement: "Still not mine: the submenu code isn't in the profile." }) });
    sc.settle();
    const n = sc.state().needsUser.find((x) => x.key === `disowned:${push}:i-test-b`)!;
    assert.equal(n.action, "Its author says these try failures aren't its patch's, and the factory couldn't settle it");
    assert.match(n.detail ?? "", /^- z\/test_z.js on linux: submenu closed.*\n\nIts author: Not mine.*Its author, told so: Still not mine/s);

    const unclear = disowned();
    unclear.sc.complete(unclear.settle, { report: { verdict: "unclear", reason: "No profile of the failing task.", feedback: [] } });
    unclear.sc.settle();
    const flag = unclear.sc.state().needsUser.find((x) => x.key === `disowned:${unclear.push}:i-test-b`)!;
    assert.match(flag.detail ?? "", /Settling it: No profile of the failing task\./);
    // You settle it: its author is right, and the failure is noted, not made a work item.
    command(unclear.sc, { cmd: "not-its-patch", key: flag.key });
    unclear.sc.settle();
    assert.ok(!Object.values(unclear.sc.state().items).some((i) => i.group.tests.includes("z/test_z.js")));
  });

  it("a push whose only failures are pre-existing or infra passes, and the request moves on", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.settle();
    sc.complete(`push:${push}`, { output: { rev: "fed", landoJobId: 1, treeherderUrl: "t" } });
    sc.settle();
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "s" });
    sc.settle();
    sc.complete(`try-table:${push}:final`, { output: table([{ test: "z/test_z.js", config: "linux", result: "fail", failures: ["zap"], taskIds: ["T2"] }]) });
    sc.settle();
    assert.equal(sc.state().step, "verify on try", "not before its triage");
    sc.complete(`triage:${push}:final:v2`, { report: { cells: [{ test: "z/test_z.js", config: "linux", verdict: "pre-existing", evidence: "fails on central too" }], feedback: [] } });
    sc.settle();
    assert.equal(sc.state().step, "meta bug");
  });

  it("a push whose only other failure is still failing in a test another request has an item for passes: that request fixes it", () => {
    const sc = stacked();
    sc.testsElsewhere.set("z/test_z.js", "r-other");
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.settle();
    sc.complete(`push:${push}`, { output: { rev: "fed", landoJobId: 1, treeherderUrl: "t" } });
    sc.settle();
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "s" });
    sc.settle();
    sc.complete(`try-table:${push}:final`, { output: table([{ test: "z/test_z.js", config: "linux", result: "fail", failures: ["zap"], taskIds: ["T2"] }]) });
    sc.settle();
    assert.equal(sc.state().step, "verify on try", "not before its triage");
    sc.complete(`triage:${push}:final:v2`, { report: { cells: [{ test: "z/test_z.js", config: "linux", verdict: "still failing", evidence: "fails in the other request's push too" }], feedback: [] } });
    sc.settle();
    assert.equal(sc.state().step, "meta bug");
  });

  it("the pushes of a stack merged into this one, which carried its patches, are its earlier pushes for the planner", () => {
    const sc = stacked(undefined, undefined, (sc) => {
      sc.add({ type: "job-started", request: ID, job: "j-olddry", kind: "script", name: "try.ts dry-run", pid: 1, pidStartTime: 1, cmd: ["try.ts"], cwd: "/wt", codeVersion: "t", purpose: { key: "dry-run:old-1", what: "dry-run", stack: "old", push: "old-1" } } as EventInput);
      sc.plans.set("j-olddry", { purpose: { key: "dry-run:old-1", what: "dry-run" }, kind: "script", name: "try.ts dry-run", cwd: "/wt" } as JobPlan);
      sc.outputs.set("j-olddry", JSON.stringify({ command: ["./mach", "try"], taskCount: 1, tasks: [], tryTaskConfig: {}, commits: [sha("1")], warnings: [] }));
      sc.add({ type: "job-finished", request: ID, job: "j-olddry", exitCode: 0, durationMs: 1 });
      sc.add({ type: "try-planned", request: ID, push: "old-1", purpose: "old stack", command: ["./mach", "try"] });
      sc.add({ type: "try-pushed", request: ID, push: "old-1", rev: "abc123", url: "u" });
    });
    const since = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("since:"))!;
    assert.equal(since.purpose.push, "old-1", "still running, it's the push to compare with");
    sc.complete(since.purpose.key, { output: { changes: [], removed: [] } });
    sc.settle();
    const plan = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!;
    assert.match(String(sc.plan(plan.purpose.key).agent?.vars?.since), /The stack was pushed before \(abc123: still running\)/);
    const file = sc.plan(plan.purpose.key).files!.find((f) => f.path.endsWith("initial-pushes.json"))!;
    assert.ok(JSON.parse(file.content).some((p: { push: string; earlierVerificationOfThisStack?: boolean }) => p.push === "old-1" && p.earlierVerificationOfThisStack));
  });

  it("a push waiting for your approval is withdrawn once an item is being fixed again: the stack takes its fix first", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.settle();
    assert.ok(sc.open().includes(`approve-push:${push}`));
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "investigating" });
    sc.settle();
    assert.equal((sc.events.find((e) => e.type === "try-declined" && e.push === push) as { text?: string } | undefined)?.text, "not needed anymore: the stack takes new fixes first");
  });

  it("a plan whose pushes were withdrawn while an item was fixed again is planned again when its fix changed nothing", () => {
    const sc = stacked();
    const before = sc.state().items["i-test-a"].state;
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.settle();
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "investigating" });
    sc.settle();
    assert.ok(sc.state().pushes[push].declined);
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: before });
    sc.settle();
    const again = sc.view().jobs.find((j) => j.purpose.key === `${planKey}:again1`);
    assert.ok(again, "a new plan");
    sc.complete(again.purpose.key, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry2] = sc.settle();
    assert.equal(sc.purpose(dry2).push, push.replace(/-1$/, "-a1-1"));
    sc.complete(dry2, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.settle();
    assert.ok(sc.open().includes(`approve-push:${push.replace(/-1$/, "-a1-1")}`));
  });

  it("the stack's items aren't on try anymore once its push finished, while it's verified", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.settle();
    sc.complete(`push:${push}`, { output: { rev: "fed", landoJobId: 1, treeherderUrl: "t" } });
    sc.settle();
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    sc.settle();
    assert.equal(sc.state().items["i-test-a"].state, "in try");
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "s" });
    sc.settle();
    assert.equal(sc.state().step, "verify on try");
    assert.equal(sc.state().items["i-test-a"].state, "in stack");
  });

  it("a failure already on central becomes a work item when the request asks for those (fixCentralFailures), not for carrying your commits (tryWith) alone", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.settle();
    sc.complete(`push:${push}`, { output: { rev: "fed", landoJobId: 1, treeherderUrl: "t" } });
    sc.settle();
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "s" });
    sc.settle();
    sc.complete(`try-table:${push}:final`, { output: table([{ test: "z/test_z.js", config: "linux", result: "fail", failures: ["zap"], taskIds: ["T2"] }]) });
    sc.settle();
    sc.add({ type: "config-set", request: ID, config: { ...sc.state().config, tryWith: "abc" } } as EventInput);
    sc.complete(`triage:${push}:final:v2`, { report: { cells: [{ test: "z/test_z.js", config: "linux", verdict: "pre-existing", evidence: "fails on central too" }], feedback: [] } });
    sc.settle();
    assert.equal(Object.values(sc.state().items).find((i) => i.group.tests.includes("z/test_z.js")), undefined);
    sc.add({ type: "config-set", request: ID, config: { ...sc.state().config, fixCentralFailures: true } } as EventInput);
    sc.settle();
    assert.equal(Object.values(sc.state().items).find((i) => i.group.tests.includes("z/test_z.js"))?.group.message, "fails on central too");
  });

  // Up to the triage of its stack's push, under your commits (tryWith), with that table and that triage.
  function triagedUnderTryWith(config: Record<string, unknown>, rows: object[], cells: object[]): Scenario {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.settle();
    sc.complete(`push:${push}`, { output: { rev: "fed", landoJobId: 1, treeherderUrl: "t" } });
    sc.settle();
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "s" });
    sc.settle();
    sc.complete(`try-table:${push}:final`, { output: table(rows) });
    sc.settle();
    sc.add({ type: "config-set", request: ID, config: { ...sc.state().config, tryWith: "abc", ...config } } as EventInput);
    sc.complete(`triage:${push}:final:v2`, { report: { cells, feedback: [] } });
    sc.settle();
    return sc;
  }

  it("outside a burndown, a failure whose every failing job passed on rerun is intermittent: only noted, whether on central or not", () => {
    const rows = [
      { test: "z/test_z.js", config: "linux", result: "fail", failures: ["zap"], taskIds: ["T2"], passedOnRerun: true },
      { test: "y/test_y.js", config: "linux", result: "fail", failures: ["new"], taskIds: ["T3"], passedOnRerun: true },
      { test: "x/test_x.js", config: "linux", result: "fail", failures: ["every run"], taskIds: ["T4", "T5", "T6"] },
    ];
    const cells = [
      { test: "z/test_z.js", config: "linux", verdict: "pre-existing", evidence: "fails on central too" },
      { test: "y/test_y.js", config: "linux", verdict: "still failing", evidence: "not on central" },
      { test: "x/test_x.js", config: "linux", verdict: "pre-existing", evidence: "on central, every run here" },
    ];
    const sc = triagedUnderTryWith({ fixCentralFailures: true }, rows, cells);
    const tests = Object.values(sc.state().items).flatMap((i) => i.group.tests).filter((t) => !t.startsWith("a/"));
    assert.deepEqual(tests, ["x/test_x.js"], "only the one failing every run under the request's commits");
    assert.ok(sc.state().notes.some((n) => /y\/test_y\.js failed on push .*, then passed on rerun: an intermittent failure/.test(n.text)));
  });

  it("a failure already on central becomes a group when you ask to fix it too, and the request goes back to fixing", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.settle();
    sc.complete(`push:${push}`, { output: { rev: "fed", landoJobId: 1, treeherderUrl: "t" } });
    sc.settle();
    // You moved on (submitted) while it ran: its failures are still triaged.
    sc.add({ type: "step", request: ID, step: "review comments" });
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "s" });
    sc.settle();
    sc.complete(`try-table:${push}:final`, { output: table([{ test: "z/test_z.js", config: "linux", result: "fail", failures: ["zap"], taskIds: ["T2"] }]) });
    sc.settle();
    sc.complete(`triage:${push}:final:v2`, { report: { cells: [{ test: "z/test_z.js", config: "linux", verdict: "pre-existing", evidence: "fails on central too" }], feedback: [] } });
    sc.settle();
    assert.ok(!Object.values(sc.state().items).some((i) => i.group.tests.includes("z/test_z.js")), "only noted");
    sc.add({ type: "tests-asked", request: ID, tests: ["z/test_z.js"] });
    sc.settle();
    const item = Object.values(sc.state().items).find((i) => i.group.tests.includes("z/test_z.js"));
    assert.equal(item?.group.message, "fails on central too");
    assert.equal(sc.state().step, "investigate and fix");
  });

  it("moves to the meta bug once every push is green", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    sc.add({ type: "try-finished", request: ID, push, result: "green", summary: "green" });
    sc.settle();
    sc.complete(`try-table:${push}:final`, { output: table() });
    sc.settle();
    assert.equal(sc.state().step, "meta bug");
  });
});

// A verify push whose early run told i-test-a about a/test_a.js on linux; the push then finishes with these rows.
function earlyThenFinal(finalRows: unknown[]): { sc: Scenario; push: string } {
  const sc = stacked();
  const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
  sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
  const [dry] = sc.settle();
  const push = sc.purpose(dry).push!;
  sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
  sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
  sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
  sc.add({ type: "try-progress", request: ID, push, done: 2, total: 9, failures: 1, tests: { done: 3, total: 5 } });
  assert.ok(sc.settle().includes(`try-table:${push}:early`));
  sc.complete(`try-table:${push}:early`, { output: table([{ test: "a/test_a.js", config: "linux", result: "fail", failures: ["boom"], taskIds: ["T1"] }]) });
  assert.deepEqual(sc.settle(), [`author:i-test-a:try:${push}`]);
  sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "s" });
  sc.settle();
  sc.complete(`try-table:${push}:final`, { output: table(finalRows) });
  // A resume waits for the author's previous run to end.
  assert.ok(!sc.settle().includes(`author:i-test-a:try:${push}:final`));
  sc.complete(`author:i-test-a:try:${push}`, { report: fixed([sha("1")]) });
  sc.settle();
  const author = sc.view().byKey.get(`author:i-test-a:try:${push}`)![0].job;
  sc.complete(`import:${author}`, { output: imported(sha("1"), "Bug XXXXXXX - Fix a/test_a.js, r=smaug.", ["a/test_a.js"]) });
  return { sc, push };
}

describe("6. verify on try, watched", () => {
  it("the watch counts the test tasks the dry run asked for", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    const job = (label: string, build?: string) => ({ label, platform: "linux", collection: "opt", group: "", symbol: "X", tier: 1, ...(build ? { build } : {}) });
    const jobs = [job("build-linux/opt"), job("test-linux/opt-xpcshell-1", "build-linux/opt"), job("test-linux/opt-xpcshell-2", "build-linux/opt")];
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 3, tasks: [], tryTaskConfig: { rebuild: 5 }, commits: [], warnings: [], jobs } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    assert.ok(sc.settle().includes(`watch:${push}`));
    const file = `/state/requests/${ID}/data/expect-${push}.json`;
    const plan = sc.plan(`watch:${push}`);
    assert.deepEqual(plan.cli?.args, ["watch", "fed", "--expect", file]);
    assert.deepEqual(plan.files, [{ path: file, content: JSON.stringify({ "test-linux/opt-xpcshell-1": 5, "test-linux/opt-xpcshell-2": 5 }) + "\n" }]);
  });
});

describe("6. verify on try, early then final", () => {
  const old = { test: "a/test_a.js", config: "linux", result: "fail", failures: ["boom"], taskIds: ["T1"] };
  it("the final run resumes the author with only the rows the early one didn't have", () => {
    const { sc, push } = earlyThenFinal([old, { test: "a/test_a.js", config: "mac", result: "fail", failures: ["bang"], taskIds: ["T2"] }]);
    sc.settle();
    // Matched by its group's test, not its folder: it goes as soon as the author's last run ends.
    assert.ok(sc.view().byKey.has(`author:i-test-a:try:${push}:final`));
    assert.ok(!sc.view().jobs.some((j) => j.purpose.key.startsWith(`author:i-test-b:try:${push}`)));
    const message = sc.plan(`author:i-test-a:try:${push}:final`).agent?.message ?? "";
    assert.match(message, /a\/test_a.js on mac: bang/);
    assert.doesNotMatch(message, /on linux/);
  });

  it("the final run doesn't resume the author when nothing is new", () => {
    const { sc, push } = earlyThenFinal([old]);
    assert.ok(!sc.settle().includes(`author:i-test-a:try:${push}:final`));
    assert.ok(!sc.view().byKey.has(`author:i-test-a:try:${push}:final`));
  });
});

describe("6. verify on try, the patches a push carried", () => {
  it("a failure is triaged against the patches the push carried, not one made since", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    // It carried p-test-b's commit only (p-test-a's came after it).
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [sc.state().patches["p-test-b"].sha], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    sc.add({ type: "try-progress", request: ID, push, done: 2, total: 9, failures: 1, tests: { done: 3, total: 5 } });
    sc.settle();
    sc.complete(`try-table:${push}:early`, { output: table([{ test: "z/test_z.js", config: "linux", result: "fail", failures: ["zap"], taskIds: ["T2"] }]) });
    const triage = sc.settle().find((k) => k.startsWith(`triage:${push}:early`))!;
    assert.deepEqual(JSON.parse(sc.plan(triage).files![0].content).patches.map((p: { id: string }) => p.id), ["p-test-b"]);
  });
  it("a patch leaving the stack since doesn't triage the push again, nor send its failures to another patch's author", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    const { patches } = sc.state();
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy", "-q", "x"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [patches["p-test-a"].sha, patches["p-test-b"].sha], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.settle();
    sc.complete(`push:${push}`, { output: { rev: "fed", landoJobId: 1, treeherderUrl: "t" } });
    sc.settle();
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "s" });
    sc.settle();
    const rows = [
      { test: "a/test_a.js", config: "linux", result: "fail", failures: ["boom"], taskIds: ["T1"] },
      { test: "a/test_b.js", config: "linux", result: "fail", failures: ["bang"], taskIds: ["T2"] },
      { test: "z/test_z.js", config: "linux", result: "fail", failures: ["zap"], taskIds: ["T3"] },
    ];
    sc.complete(`try-table:${push}:final`, { output: table(rows) });
    sc.settle();
    // i-test-a's author says its failure isn't its patch's: triaged again, with what it said.
    sc.complete(`triage:${push}:final:v2`, { report: { cells: [{ test: "z/test_z.js", config: "linux", verdict: "infra", evidence: "worker lost" }], feedback: [] } });
    const a = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("author:i-test-a:") && j.end)!;
    const inStack = sc.state().patches["p-test-a"];
    sc.complete(`author:i-test-a:try:${push}`, { report: fixed(commitsOf(a.name, sc.reports.get(a.job)), { disagreement: "Not mine: the harness." }) });
    sc.settle();
    const answer = sc.view().byKey.get(`author:i-test-a:try:${push}`)![0].job;
    if (sc.view().byKey.has(`import:${answer}`)) sc.complete(`import:${answer}`, { output: imported(commitsOf(a.name, sc.reports.get(a.job))[0], inStack.title, ["a/test_a.js"], 11) });
    sc.settle();
    const triages = () => sc.view().jobs.filter((j) => j.purpose.key.startsWith(`triage:${push}:`)).map((j) => j.purpose.key);
    const again = triages().find((k) => k.includes(":said-"))!;
    assert.ok(again, "triaged again for the answer");
    sc.complete(again, { report: { cells: [{ test: "z/test_z.js", config: "linux", verdict: "infra", evidence: "worker lost" }], feedback: [] } });
    sc.settle();
    const before = triages().length;
    const authors = sc.view().jobs.filter((j) => j.purpose.key.startsWith("author:")).length;
    // i-test-b is closed and its patch leaves the stack.
    sc.add({ type: "item-state", request: ID, item: "i-test-b", state: "handed back" });
    const { id, ...st } = sc.state().stacks.root;
    sc.add({ type: "stack", request: ID, stack: id, ...st, order: st.order.filter((p) => p !== "p-test-b") });
    sc.settle();
    assert.equal(triages().length, before, "no new triage");
    assert.equal(sc.view().jobs.filter((j) => j.purpose.key.startsWith("author:")).length, authors, "no author resumed");
  });
});

describe("6. verify on try, the request's rules", () => {
  it("go to the push planner with its goal: the constraints and platforms you gave", () => {
    const sc = stacked(undefined, { constraints: ["Run no wayland jobs on try."], platforms: ["linux", "mac"] });
    const plan = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!;
    assert.match(String(sc.plan(plan.purpose.key).agent?.vars?.goal), /The request's rules, which every push follows: Run no wayland jobs on try\. Platforms: linux, mac\.$/);
  });
});

describe("6. verify on try, an author's answer", () => {
  it("“left as-is” with its commits unchanged, before submission, keeps its fix in the stack", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    sc.add({ type: "try-progress", request: ID, push, done: 2, total: 9, failures: 1, tests: { done: 3, total: 5 } });
    sc.settle();
    sc.complete(`try-table:${push}:early`, { output: table([{ test: "z/test_z.js", config: "android", result: "fail", failures: ["zap"], taskIds: ["T2"] }]) });
    sc.settle();
    sc.complete(`triage:${push}:early:v2`, { report: { cells: [{ test: "z/test_z.js", config: "android", verdict: "broken by patch", patch: "p-test-b", evidence: "same group" }], feedback: [] } });
    sc.settle();
    const b = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("author:i-test-b:") && j.end)!;
    sc.complete(`author:i-test-b:try:${push}`, { report: fixed(commitsOf(b.name, sc.reports.get(b.job)), { state: "left as-is", disagreement: "Not mine: the test lost its Android exclusion." }) });
    assert.equal(sc.state().items["i-test-b"].state, "reviewed");
  });


  it("the final run's triage reads what an author answered about a failure the early one pinned on its patch", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    sc.add({ type: "try-progress", request: ID, push, done: 2, total: 9, failures: 1, tests: { done: 3, total: 5 } });
    sc.settle();
    const z = { test: "z/test_z.js", config: "linux", result: "fail", failures: ["zap"], taskIds: ["T2"] };
    sc.complete(`try-table:${push}:early`, { output: table([z]) });
    sc.settle();
    sc.complete(`triage:${push}:early:v2`, { report: { cells: [{ test: "z/test_z.js", config: "linux", verdict: "broken by patch", patch: "p-test-b", evidence: "same group" }], feedback: [] } });
    assert.deepEqual(sc.settle(), [`author:i-test-b:try:${push}`]);
    const b = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("author:i-test-b:") && j.end)!;
    sc.complete(`author:i-test-b:try:${push}`, { report: fixed(commitsOf(b.name, sc.reports.get(b.job)), { disagreement: "Not mine: test_z leaves its state set." }) });
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "s" });
    sc.settle();
    sc.complete(`try-table:${push}:final`, { output: table([z]) });
    const key = sc.settle().find((k) => k.startsWith(`triage:${push}:final:v2:said-`))!;
    assert.deepEqual(JSON.parse(sc.plan(key).files![0].content).authorsSaid, [{ test: "z/test_z.js", patches: ["p-test-b"], said: "Not mine: test_z leaves its state set." }]);
    // Not its patch's: a group of its own.
    sc.complete(key, { report: { cells: [{ test: "z/test_z.js", config: "linux", verdict: "still failing", evidence: "test_z leaves its state set" }], feedback: [] } });
    sc.settle();
    assert.ok(Object.values(sc.state().items).some((i) => i.group.tests.includes("z/test_z.js")));
  });
});

function verified(reportA?: object, before?: (sc: Scenario) => void): Scenario {
  const sc = stacked(reportA, undefined, before);
  const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
  sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
  const [dry] = sc.settle();
  const push = sc.purpose(dry).push!;
  sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
  sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
  sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
  sc.add({ type: "try-finished", request: ID, push, result: "green", summary: "green" });
  sc.settle();
  sc.complete(`try-table:${push}:final`, { output: table() });
  sc.settle();
  return sc;
}

describe("since you approved it", () => {
  const changed = (sc: Scenario, to: string) => {
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...p } = sc.state().patches["p-test-a"];
    sc.add({ type: "patch", request: ID, patch: id, ...p, sha: to });
  };
  it("a patch changed since you approved it gets its interdiff from the version you approved; a rebase of it doesn't", () => {
    const sc = verified();
    const approved = sc.state().patches["p-test-a"].sha;
    sc.add({ type: "patch-approved", request: ID, patch: "p-test-a", sha: approved, fingerprint: approved });
    assert.ok(!sc.settle().some((k) => k.startsWith("interdiff-approved:")), "approved as it is");
    sc.fingerprints.set(sha("r"), approved);
    changed(sc, sha("r"));
    assert.ok(!sc.settle().some((k) => k.startsWith("interdiff-approved:")), "a rebase keeps it approved");
    changed(sc, sha("n"));
    const key = sc.settle().find((k) => k.startsWith("interdiff-approved:p-test-a:"))!;
    assert.deepEqual(sc.plan(key).cli!.args.slice(-2), [approved, sha("n")]);
  });

  it("isn't asked for when Phabricator has the version you approved", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    const p = sc.state().patches["p-test-a"];
    sc.add({ type: "patch-approved", request: ID, patch: "p-test-a", sha: p.sha, fingerprint: p.sha });
    sc.add({ type: "review-status", request: ID, patch: "p-test-a", ...p.review!, diff: { id: 1, commit: p.sha, created: "2026-01-01T00:00:00.000Z" } });
    changed(sc, sha("n"));
    assert.ok(!sc.settle().some((k) => k.startsWith("interdiff-approved:")));
  });
});

describe("a push you ask for before the stack is verified", () => {
  it("goes in the stack's verification push, which answers it: no push of its own after", () => {
    const sc = verified(undefined, (sc) => sc.add({ type: "verify-asked", request: ID, text: "run test-verify too" }));
    const plan = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    assert.match(String(sc.plan(plan).agent?.vars?.goal), /The user asked for a push of the stack before it was verified, and this one answers it: “run test-verify too”/);
    assert.notEqual(sc.state().step, "verify on try");
    // What changed since the stack's push, which a push of its own would be planned from: read only if one is.
    const since = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("since:"));
    if (since) sc.complete(since.purpose.key, { output: { changes: [], removed: [] } });
    sc.settle();
    sc.settle();
    assert.deepEqual(sc.view().jobs.filter((j) => j.purpose.key.includes(":ask")).map((j) => j.purpose.key), []);
  });
});

describe("a try push from the stack's worktree", () => {
  it("waits while you submit: moz-phab rewrites the branch mach try commits on and moves back", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "submit-copied", request: ID, stack: "root" });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    assert.ok(!sc.settle().includes(`push:${push}`), "not while moz-phab may run");
    // A command copied but not run holds it up for a while only.
    sc.now += 16 * 60_000;
    assert.ok(sc.settle().includes(`push:${push}`));
  });
});

describe("patches submitted before the rest", () => {
  it("have their reviews read while the request still waits for bugs to file", () => {
    const sc = verified({ bugDraft });
    assert.equal(sc.state().step, "meta bug");
    const p = sc.state().patches["p-test-b"];
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...fields } = p;
    sc.add({ type: "patch", request: ID, patch: id, ...fields, revision: 100 });
    sc.add({ type: "review-status", request: ID, patch: id, revision: 100, status: "accepted", reviewers: [{ name: "smaug", status: "accepted" }], comments: [{ id: 7, author: "smaug", text: "Thanks!", done: false }], author: "me" });
    assert.ok(sc.settle().some((k) => k.startsWith(`classify-comments:${id}:`)), "its reviewer's comment is classified");
  });
});

describe("landing on autoland", () => {
  it("puts in the base a commit landed on autoland only that changes an accepted patch's files, and rewrites the stack on it: what goes to Phabricator applies where Lando lands it", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("accepted") });
    const settled = sc.settle();
    assert.equal(sc.state().step, "landing");
    const touching = settled.find((k) => k.startsWith("autoland-touching:"))!;
    const args = sc.plan(touching).cli!.args;
    assert.deepEqual(args.slice(0, 9), ["touching", "--cwd", config.firefoxRepo, "--base", config.baseRef, "--onto", "origin/autoland", "--revisions", "101,100"]);
    const key = landingOrderKey(sc);
    sc.complete(key, { output: { order: ["p-test-b", "p-test-a"], flippedSoftDeps: [], landable: ["p-test-b", "p-test-a"] } });
    sc.settle();
    sc.complete(touching, { output: { shas: [sha("9")] } });
    const base = sc.settle().find((k) => k.startsWith("base:"))!;
    assert.deepEqual(sc.state().config.baseCommits, [sha("9")]);
    assert.ok(sc.state().notes.some((n) => n.text.includes("on autoland only, changes files of its accepted patches")));
    sc.complete(base, { output: { branch: `${ID}-base`, onto: sha("8"), shas: [sha("7")], head: sha("7") } });
    const rewrite = sc.settle().find((k) => k.startsWith("rewrite-land:"));
    assert.ok(rewrite?.endsWith(`:${sha("7")}`), String(rewrite));
    assert.equal(sc.plan(rewrite!).cli!.args[sc.plan(rewrite!).cli!.args.indexOf("--base") + 1], `${ID}-base`);
    // The autoland commit changed lines of one of them: its agent resolves the conflict, and the rewrite runs again.
    const conflicted = sc.state().patches["p-test-a"].sha;
    sc.complete(rewrite!, { output: { mapping: {}, conflict: { sha: conflicted, files: ["a/x.sh"] }, conflictLeft: true, remaining: [] } });
    const resolve = sc.settle().find((k) => k.startsWith("resolve:root:land-"))!;
    sc.complete(resolve, { report: { state: "resolved", commit: sha("3"), explanation: "kept both", feedback: [] } });
    assert.equal(sc.state().patches["p-test-a"].sha, sha("3"));
    const again = sc.settle().find((k) => k.startsWith("rewrite-land:"))!;
    assert.equal(again, `${rewrite}:resolved-${conflicted.slice(0, 12)}`);
    assert.ok(sc.plan(again).cli!.args.join(" ").includes(sha("3")));
    sc.complete(again, { output: { mapping: {} } });
    sc.settle();
    assert.equal(sc.state().stacks.root.base, `${ID}-base`);
  });
});

describe("review fixes", () => {
  it("asks you for a reviewer when mach's suggestion is the one Phabricator doesn't know", () => {
    const sc = submitting();
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...p } = sc.state().patches["p-test-a"];
    sc.add({ type: "patch", request: ID, patch: id, ...p, title: "Bug 999 - Fix a, r=#gone-reviewers." });
    reviewersChecked(sc, ["#gone-reviewers"]);
    sc.complete("reviewers:root", { output: { files: [], suggestions: [{ name: "#gone-reviewers", source: "recent" }] } });
    const [own] = sc.settle();
    sc.complete(own, { output: { files: [], suggestions: [{ name: "#gone-reviewers", source: "recent" }] } });
    // Its rotation is tried too.
    const [candidates] = sc.settle();
    assert.deepEqual(sc.plan(candidates).cli?.args, ["check-reviewers", "#gone-reviewers", "#gone-reviewers-rotation"]);
    sc.complete(candidates, { output: { unknown: ["#gone-reviewers", "#gone-reviewers-rotation"] } });
    assert.ok(!sc.settle().some((k) => k.startsWith("rewrite-reviewers:")), "no rewrite that can't help");
    assert.ok(sc.open().includes("reviewers:root:p-test-a"));
    // The one you give is used.
    sc.add({ type: "reviewer-set", request: ID, patch: "p-test-a", reviewer: "smaug" });
    sc.add({ type: "user-done", request: ID, key: "reviewers:root:p-test-a" });
    const [rewrite] = sc.settle();
    assert.match(JSON.parse(sc.plan(rewrite).files![0].content)[sha("f")].message, /^Bug 999 - Fix a, r=smaug\./);
  });

  it("uses a group's rotation when Phabricator doesn't know the group mach suggests", () => {
    const sc = submitting();
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...p } = sc.state().patches["p-test-a"];
    sc.add({ type: "patch", request: ID, patch: id, ...p, title: "Bug 999 - Fix a" });
    reviewersChecked(sc);
    sc.complete("reviewers:root", { output: { files: [], suggestions: [{ name: "#ai-frontend-reviewers", source: "mots" }] } });
    // Its rotation before mach's next suggestion.
    sc.complete(sc.settle()[0], { output: { files: [], suggestions: [{ name: "#ai-frontend-reviewers", source: "mots" }, { name: "#firefox-desktop-core-reviewers", source: "mots" }] } });
    sc.complete(sc.settle()[0], { output: { unknown: ["#ai-frontend-reviewers"] } });
    const [rewrite] = sc.settle();
    assert.match(JSON.parse(sc.plan(rewrite).files![0].content)[sha("f")].message, /^Bug 999 - Fix a, r=#ai-frontend-reviewers-rotation\./);
  });
});

describe("6. verify on try, again", () => {
  it("leaves out a push you declined, without planning again; the plan's others still count", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    const two = [1, 2].map((n) => ({ purpose: `p${n}`, tryArgs: ["fuzzy", "-q", `x${n}`], rebuild: 5 }));
    sc.complete(planKey, { report: { pushes: two, feedback: [] } });
    const dries = sc.settle();
    for (const d of dries) sc.complete(d, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.settle();
    const [keep, drop] = dries.map((d) => sc.purpose(d).push!);
    sc.add({ type: "try-declined", request: ID, push: drop, text: "too slow" });
    assert.deepEqual(sc.settle(), [], "no new plan");
    assert.deepEqual(sc.open(), [`approve-push:${keep}`]);
    sc.add({ type: "user-done", request: ID, key: `approve-push:${keep}` });
    sc.add({ type: "try-pushed", request: ID, push: keep, rev: "fed", url: "u" });
    sc.add({ type: "try-finished", request: ID, push: keep, result: "green", summary: "green" });
    sc.settle();
    sc.complete(`try-table:${keep}:final`, { output: table() });
    sc.settle();
    assert.equal(sc.state().step, "meta bug");
  });

  it("sends a push you revise back to the agent that planned it, in its session; what it returns replaces that push and the plan's others still waiting; and its replacement too", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    const two = [1, 2].map((n) => ({ purpose: `p${n}`, tryArgs: ["fuzzy", "-q", `x${n}`], rebuild: 5 }));
    sc.complete(planKey, { report: { pushes: two, feedback: [] } });
    const dryOut = { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] };
    const dries = sc.settle();
    for (const d of dries) sc.complete(d, { output: dryOut });
    sc.settle();
    const [keep, drop] = dries.map((d) => sc.purpose(d).push!);
    sc.add({ type: "try-declined", request: ID, push: drop, text: "on mac instead", replan: true });
    const [rev1] = sc.settle();
    assert.equal(rev1, `${planKey}:revise:${shortHash([drop]).slice(0, 8)}`);
    const p1 = sc.plan(rev1);
    assert.equal(p1.name, "plan-try-pushes");
    assert.equal(p1.cwd, sc.plan(planKey).cwd);
    assert.equal(p1.agent?.sessionId, sc.plan(planKey).agent?.sessionId);
    assert.equal(p1.agent?.resume, true);
    assert.ok(p1.agent?.message?.includes(`push ${drop} (\`./mach try fuzzy\`): “on mac instead”`), String(p1.agent?.message));
    assert.deepEqual(sc.open(), [`approve-push:${keep}`], "the plan's other push still waits for you");
    assert.ok(p1.agent?.message?.includes(`still waiting for the user's approval: ${keep} (`), "its planner may replace it too");

    sc.complete(rev1, { report: { pushes: [{ purpose: "mac", tryArgs: ["fuzzy", "-q", "mac"], rebuild: 5 }], feedback: [] } });
    const [dry1] = sc.settle();
    const v1 = sc.purpose(dry1).push!;
    assert.equal(v1, `${keep}-v1`);
    sc.complete(dry1, { output: dryOut });
    sc.settle();
    assert.deepEqual(sc.open(), [`approve-push:${v1}`], "the other push replaced by the revision");
    assert.equal(sc.state().pushes[keep].withdrawn, true);
    assert.deepEqual(sc.state().pushes[v1].revises, [drop], "its row says what you asked");
    assert.match(String(p1.agent?.message), /Say in `answer` what you changed and why/);

    // Its replacement revised the same way: a second round, in the same session, the earlier ones standing.
    sc.add({ type: "try-declined", request: ID, push: v1, text: "fewer jobs", replan: true });
    const [rev2] = sc.settle();
    assert.equal(rev2, `${planKey}:revise:${shortHash([v1]).slice(0, 8)}`);
    assert.equal(sc.plan(rev2).agent?.sessionId, p1.agent?.sessionId);
    assert.match(String(sc.plan(rev2).agent?.message), new RegExp(`push ${v1} .*“fewer jobs”`));
    const two2 = [1, 2].map((n) => ({ purpose: `q${n}`, tryArgs: ["fuzzy", "-q", `y${n}`], rebuild: 5 }));
    sc.complete(rev2, { report: { pushes: two2, feedback: [] } });
    const dries2 = sc.settle();
    assert.deepEqual(dries2.map((d) => sc.purpose(d).push), [`${keep}-v2-1`, `${keep}-v2-2`]);
  });

  it("a push whose query selected nothing goes back to its planner, once, before you see it", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "mac", tryArgs: ["fuzzy", "-q", "'mac"], rebuild: 1 }], feedback: [] } });
    const nothing = { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [`-q "'mac" selected nothing: no task of the push matches it (…those need --full).`] };
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: nothing });
    const [rev] = sc.settle();
    assert.equal(rev, `${planKey}:revise:${shortHash([push]).slice(0, 8)}`);
    assert.match(String(sc.plan(rev).agent?.message), /its dry run: -q "'mac" selected nothing/);
    assert.equal(sc.state().pushes[push].withdrawn, true);
    sc.complete(rev, { report: { pushes: [{ purpose: "mac", tryArgs: ["fuzzy", "--full", "-q", "'mac"], rebuild: 1 }], answer: "added --full", feedback: [] } });
    const [dry2] = sc.settle();
    sc.complete(dry2, { output: nothing });
    sc.settle();
    assert.deepEqual(sc.open(), [`approve-push:${sc.purpose(dry2).push}`], "not twice: you see it, with its warning");
  });

  it("a revision of a first-round push made after the second round exists is handled in the third, the second standing", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    const two = [1, 2].map((n) => ({ purpose: `p${n}`, tryArgs: ["fuzzy", "-q", `x${n}`], rebuild: 5 }));
    sc.complete(planKey, { report: { pushes: two, feedback: [] } });
    const dryOut = { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] };
    const dries = sc.settle();
    for (const d of dries) sc.complete(d, { output: dryOut });
    sc.settle();
    const [first, second] = dries.map((d) => sc.purpose(d).push!);
    sc.add({ type: "try-declined", request: ID, push: second, text: "on mac", replan: true });
    const [rev1] = sc.settle();
    sc.complete(rev1, { report: { pushes: [{ purpose: "mac", tryArgs: ["fuzzy", "-q", "mac"], rebuild: 5 }], feedback: [] } });
    const [dry1] = sc.settle();
    sc.complete(dry1, { output: dryOut });
    sc.settle();
    const v1 = sc.purpose(dry1).push!;

    sc.add({ type: "try-declined", request: ID, push: first, text: "on windows", replan: true });
    const [rev2] = sc.settle();
    assert.equal(rev2, `${planKey}:revise:${shortHash([first]).slice(0, 8)}`);
    assert.match(String(sc.plan(rev2).agent?.message), new RegExp(`push ${first} .*“on windows”`));
    assert.doesNotMatch(String(sc.plan(rev2).agent?.message), /on mac/);
    assert.deepEqual(sc.open(), [`approve-push:${v1}`], "the second round stands");
    sc.complete(rev2, { report: { pushes: [{ purpose: "win", tryArgs: ["fuzzy", "-q", "win"], rebuild: 5 }], feedback: [] } });
    const [dry2] = sc.settle();
    assert.equal(sc.purpose(dry2).push, `${first}-v2`);
  });

  it("verifies nothing until the work list read an un-skip push you didn't decline, at half its tests, not at its end", () => {
    const sc = stacked();
    sc.add({ type: "try-planned", request: ID, push: "unskip", purpose: "reproduce", command: ["./mach", "try"] });
    sc.add({ type: "try-pushed", request: ID, push: "unskip", rev: "def", url: "u" });
    sc.settle();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    assert.ok(!sc.settle().some((k) => k.startsWith("dry-run:")), "waits for the un-skip push's results");
    // Half its tests ran (the rest waiting on a slow pool): read once, then verification goes on.
    sc.add({ type: "try-progress", request: ID, push: "unskip", done: 10, total: 20, failures: 0, tests: { done: 10, total: 20 } });
    assert.ok(!sc.settle().some((k) => k.startsWith("dry-run:")), "not while the work list reads it");
    sc.complete("try-table:unskip:early", { output: { rev: "def", pushId: 1, project: "try", complete: false, pending: 10, configs: [], rows: [], unparsed: [] } });
    sc.complete("collect:unskip:early", { output: [] });
    assert.ok(sc.settle().some((k) => k.startsWith("dry-run:")));
  });

  it("an un-skip push you declined doesn't hold verification back", () => {
    const sc = stacked();
    sc.add({ type: "try-planned", request: ID, push: "unskip", purpose: "reproduce", command: ["./mach", "try"] });
    sc.add({ type: "try-declined", request: ID, push: "unskip", text: "no" });
    sc.settle();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    assert.ok(sc.settle().some((k) => k.startsWith("dry-run:")));
  });

  it("with nothing left to push, counts the stack's pushes already made, and asks you when there are none", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    assert.match(String(sc.plan(planKey).files?.[1].content), /^\[/);
    sc.complete(planKey, { report: { pushes: [], feedback: [] } });
    sc.settle();
    assert.equal(sc.state().step, "verify on try", "nothing verified it");
    assert.deepEqual(sc.open(), ["unverified:root"]);

    // Planned again (the step redone): a push made and green, then a plan with nothing more to push.
    sc.add({ type: "step", request: ID, step: "verify on try" });
    const plan2 = sc.settle().find((k) => k.startsWith("plan:verify:"))!;
    sc.complete(plan2, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    sc.add({ type: "try-finished", request: ID, push, result: "green", summary: "green" });
    sc.add({ type: "step", request: ID, step: "verify on try" });
    // A new plan after an earlier push first finds what changed since.
    const sinceKey = sc.settle().find((k) => k.startsWith("since:"))!;
    assert.ok(sinceKey, "the stack's changes since its last push");
    assert.deepEqual(sc.plan(sinceKey).cli?.args.slice(0, 1), ["since"]);
    const p = Object.keys(sc.state().patches)[0];
    const input = JSON.parse(String(sc.plan(sinceKey).files?.[0].content));
    assert.equal(input.patches[0].shas[0], sc.state().patches[input.patches[0].id].sha, "each patch as the stack has it");
    sc.complete(sinceKey, { output: { changes: [{ patch: p, status: "changed", old: "a".repeat(40), new: "b".repeat(40), interdiff: { diff: "-old\n+new\n", method: "same-parent" } }], removed: [] } });
    assert.equal(sc.state().pushChanges.root.since, push);
    assert.match(sc.state().pushChanges.root.changes[0].interdiffFile!, /^requests\/.*interdiff-.*-since-/);
    const plan3 = sc.settle().find((k) => k.startsWith("plan:verify:"))!;
    assert.match(String(sc.plan(plan3).agent?.vars?.since), /The stack was pushed before \(fed: green\)/);
    const sinceFile = JSON.parse(String(sc.plan(plan3).files?.find((f) => f.path.includes("/since-"))?.content));
    assert.equal(sinceFile.previousPush.rev, "fed");
    assert.equal(sinceFile.changes[0].status, "changed");
    sc.complete(plan3, { report: { pushes: [], feedback: [] } });
    sc.settle();
    assert.equal(sc.state().step, "meta bug");
  });

  it("withdraws the pushes planned for the stack's earlier code that weren't made", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.settle();
    assert.deepEqual(sc.open(), [`approve-push:${push}`]);
    sc.add({ type: "step", request: ID, step: "verify on try" });
    sc.settle();
    assert.match(sc.state().pushes[push].declined ?? "", /^not needed anymore/);
    assert.equal(sc.state().pushes[push].withdrawn, true, "by the factory, not you");
    assert.deepEqual(sc.open(), []);
  });
});

describe("7. meta bug", () => {
  // verified() with test_a's patch made the skip-ifs group's annotation patch, and test_b's without a bug or draft if bugless.
  function annotated(bugless = false): Scenario {
    const sc = verified();
    const { deps: _d, review: _r, replyDrafts: _rd, bugDraft: _b, id, ...a } = sc.state().patches["p-test-a"];
    sc.add({ type: "patch", request: ID, patch: id, ...a, item: "i-annotations" });
    const { deps: _d2, review: _r2, replyDrafts: _rd2, id: idB, ...b } = sc.state().patches["p-test-b"];
    if (bugless) sc.add({ type: "patch", request: ID, patch: idB, ...b, bug: null, title: "Bug XXXXXXX - Fix test_b, r=smaug." });
    sc.add({ type: "user-done", request: ID, key: "file-bug:p-test-a:meta-bug-step" });
    return sc;
  }

  it("asks for the meta bug (no draft outside burndowns) for an annotation patch, and its number goes only in the annotation patches", () => {
    const sc = annotated(true);
    assert.ok(sc.settle().some((k) => k.startsWith("author:i-test-b:bug:")), "test_b's fix gets a bug from its author instead");
    assert.equal(sc.state().metaBug, undefined);
    assert.ok(!sc.view().jobs.some((j) => j.purpose.what === "meta-draft"));
    assert.deepEqual(sc.open(), ["meta-bug:root"]);
    sc.add({ type: "meta-bug", request: ID, bug: 999 });
    sc.add({ type: "user-done", request: ID, key: "meta-bug:root" });
    const [rewrite] = sc.settle();
    assert.match(rewrite, /^rewrite-bugs:root:/);
    assert.deepEqual(JSON.parse(sc.plan(rewrite).files![0].content), { [sha("d")]: { bug: 999 } }, "not test_b's fix, which has no bug");
    sc.complete(rewrite, { output: { mapping: { [sha("c")]: sha("e"), [sha("d")]: sha("f") }, diffChanged: [sha("c")] } });
    assert.equal(sc.state().patches["p-test-a"].title, "Bug 999 - Fix a/test_a.js, r=smaug.");
    assert.equal(sc.state().patches["p-test-a"].diffSha, sha("d"), "only its message changed: it keeps its diff's commit");
    assert.equal(sc.state().patches["p-test-b"].diffSha, undefined);
    assert.equal(sc.state().patches["p-test-a"].bug, 999);
    assert.equal(sc.state().patches["p-test-b"].bug, null);
  });

  it("a patch rebuilt from its author's commit, which says Bug XXXXXXX again, gets its bug back", () => {
    const sc = annotated();
    sc.add({ type: "meta-bug", request: ID, bug: 999 });
    sc.add({ type: "user-done", request: ID, key: "meta-bug:root" });
    const [rewrite] = sc.settle();
    sc.complete(rewrite, { output: { mapping: { [sha("c")]: sha("e"), [sha("d")]: sha("f") }, titles: { [sha("e")]: "Bug 1 - Fix b/test_b.js, r=smaug.", [sha("f")]: "Bug XXXXXXX - Fix a/test_a.js, r=smaug." } } });
    assert.equal(sc.state().patches["p-test-a"].title, "Bug XXXXXXX - Fix a/test_a.js, r=smaug.", "the commit's own title");
    assert.equal(sc.state().patches["p-test-a"].bug, 999);
    const [again] = sc.settle();
    assert.match(again, /^rewrite-bugs:root:/);
    assert.deepEqual(JSON.parse(sc.plan(again).files![0].content), { [sha("f")]: { bug: 999 } });
  });

  it("a rewrite refused because you submitted without copying the command reads the branch, then rewrites from it", () => {
    const sc = annotated();
    sc.add({ type: "meta-bug", request: ID, bug: 999 });
    sc.add({ type: "user-done", request: ID, key: "meta-bug:root" });
    sc.settle();
    const rewrite = keyOf(sc, "rewrite-bugs:");
    sc.complete(rewrite, { exitCode: 1, error: `${BRANCH_MOVED}: it has ${sha("g").slice(0, 12)} (D7), which the order has as ${sha("d").slice(0, 12)} without its revision` });
    sc.settle();
    assert.deepEqual(sc.open(), [], "nothing for you to do");
    assert.equal(sc.view().byKey.get(rewrite)!.length, 1, "not retried as it is");
    // The stack's sync started since reads the branch moz-phab left.
    const [b, a] = sc.state().stacks.root.order.map((pid) => sc.state().patches[pid]);
    const read = sc.view().jobs.filter((j) => j.name === "stack.ts import" && !j.end).map((j) => j.purpose.key);
    for (const k of read) sc.complete(k, { output: [...imported(b.sha, b.title, [], b.bug), { ...imported(sha("g"), a.title, [], a.bug)[0], revision: 7 }] });
    assert.equal(sc.state().patches["p-test-a"].revision, 7);
    const again = sc.settle().find((k) => k.startsWith("rewrite-bugs:root:"))!;
    assert.deepEqual(JSON.parse(sc.plan(again).files![0].content), { [sha("g")]: { bug: 999, revision: "https://phabricator.services.mozilla.com/D7" } });
  });

  it("waits for a patch its author dropped to leave the stack: rebuilt with it, the commit it was folded into would lose it", () => {
    const sc = annotated();
    // test_b's author folded its patch into another commit; its item isn't reviewed yet, so it's still in the stack.
    sc.add({ type: "item-patches", request: ID, item: "i-test-b", job: "j-x", patches: [] });
    sc.add({ type: "meta-bug", request: ID, bug: 999 });
    sc.add({ type: "user-done", request: ID, key: "meta-bug:root" });
    assert.ok(sc.state().stacks.root.order.includes("p-test-b"));
    assert.ok(!sc.settle().some((k) => k.startsWith("rewrite-bugs:")));
  });

  it("a patch already on Phabricator gets its Differential Revision line along with its bug", () => {
    const sc = annotated();
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...p } = sc.state().patches["p-test-a"];
    sc.add({ type: "patch", request: ID, patch: id, ...p, revision: 7 });
    sc.add({ type: "meta-bug", request: ID, bug: 999 });
    sc.add({ type: "user-done", request: ID, key: "meta-bug:root" });
    const [rewrite] = sc.settle();
    assert.match(rewrite, /^rewrite-bugs:root:/);
    const plan = sc.plan(rewrite);
    assert.deepEqual(plan.cli?.args.slice(-2), ["--edits", plan.files![0].path]);
    assert.deepEqual(JSON.parse(plan.files![0].content), { [sha("d")]: { bug: 999, revision: "https://phabricator.services.mozilla.com/D7" } });
  });

  it("asks you to file each patch's drafted bug only now; no meta bug when every patch has its own", () => {
    const draft = { product: "Core", component: "XPCOM", summary: "s", description: "d" };
    const sc = verified({ bugDraft: draft });
    assert.equal(sc.state().step, "meta bug");
    const step7 = sc.events.findIndex((e) => e.type === "step" && e.step === "meta bug");
    assert.deepEqual(sc.events.flatMap((e, i) => (e.type === "needs-user" && e.key.startsWith("file-bug:") ? [i > step7] : [])), [true]);
    assert.deepEqual(sc.open().sort(), ["file-bug:p-test-a:meta-bug-step"]);
    assert.equal(sc.state().metaBug, undefined);
    const n = sc.state().needsUser.find((x) => x.key.startsWith("file-bug:"))!;
    assert.equal(n.patch, "p-test-a");
    assert.equal(n.item, "i-test-a");
    // The bug number arrives some other way than set-bug (e.g. a rewrite): the ⚑ goes.
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...p } = sc.state().patches["p-test-a"];
    sc.add({ type: "patch", request: ID, patch: id, ...p, bug: 555, title: p.title.replace(/^Bug X+/, "Bug 555") });
    sc.settle();
    assert.deepEqual(sc.open(), []);
    assert.equal(sc.state().step, "submit");
    // Its group dropping it (covered by another patch): no bug to file.
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "left as-is", detail: "covered" });
    sc.settle();
    assert.ok(!sc.open().includes("file-bug:p-test-a:meta-bug-step"));
  });
});

describe("file-bug raised before step 7 by an earlier version", () => {
  it("is cleared when the orchestrator next plans the request", () => {
    const draft = { product: "Core", component: "XPCOM", summary: "s", description: "d" };
    const sc = twoReviewed({ bugDraft: draft });
    // As the earlier version left it: the patch's bug to file, open during step 5.
    sc.add({ type: "needs-user", request: ID, key: "file-bug:p-test-a", action: "File the bug", detail: "", patch: "p-test-a", item: "i-test-a" });
    assert.equal(sc.state().step, "stack");
    sc.step();
    assert.deepEqual(sc.of("user-done").map((e) => e.key), ["file-bug:p-test-a"]);
    assert.deepEqual(sc.open(), []);
  });

  it("is cleared at step 7, leaving one ⚑ for the patch", () => {
    const sc = verified({ bugDraft: { product: "Core", component: "XPCOM", summary: "s", description: "d" } });
    sc.add({ type: "needs-user", request: ID, key: "file-bug:p-test-a", action: "File the bug", detail: "", patch: "p-test-a", item: "i-test-a" });
    sc.settle();
    assert.deepEqual(sc.open().sort(), ["file-bug:p-test-a:meta-bug-step"]);
  });
});

describe("file-bug at a redone step 7", () => {
  it("is cleared when the step is redone, and asked again when step 7 comes back", () => {
    const sc = verified({ bugDraft: { product: "Core", component: "XPCOM", summary: "s", description: "d" } });
    assert.ok(sc.open().includes("file-bug:p-test-a:meta-bug-step"));
    sc.add({ type: "step", request: ID, step: "verify on try" });
    sc.settle();
    assert.ok(!sc.open().some((k) => k.startsWith("file-bug:")));
    // As if the new pushes were green.
    sc.add({ type: "step", request: ID, step: "meta bug" });
    sc.settle();
    assert.ok(sc.open().includes("file-bug:p-test-a:meta-bug-step@1"));
  });
});

function submitting(): Scenario {
  const sc = verified();
  // You file test_a's drafted bug: 999.
  const { deps: _d, review: _r, replyDrafts: _rd, id, ...p } = sc.state().patches["p-test-a"];
  sc.add({ type: "patch", request: ID, patch: id, ...p, bug: 999, bugFromYou: true });
  sc.add({ type: "user-done", request: ID, key: "file-bug:p-test-a:meta-bug-step" });
  sc.settle();
  const rewrite = sc.view().jobs.find((j) => j.purpose.key.startsWith("rewrite-bugs:"))!.purpose.key;
  sc.complete(rewrite, { output: { mapping: { [sha("c")]: sha("e"), [sha("d")]: sha("f") } } });
  reviewersChecked(sc);
  return sc;
}

// Since the stack, its branch is read back from git and its reviewers checked: git as the state has it, every
// reviewer known (unless unknown says otherwise).
function reviewersChecked(sc: Scenario, unknown: string[] = []): void {
  for (;;) {
    sc.settle();
    const jobs = sc.view().jobs.filter((x) => !x.end && (x.purpose.key.startsWith("sync:") || x.purpose.what === "check-reviewers"));
    if (!jobs.length) return;
    for (const j of jobs) {
      if (j.purpose.what === "check-reviewers") {
        sc.complete(j.purpose.key, { output: { unknown } });
        continue;
      }
      const s = sc.state();
      sc.complete(j.purpose.key, {
        output: s.stacks[j.purpose.stack!].order.map((pid) => {
          const p = s.patches[pid];
          return { sha: p.sha, title: p.title, bug: p.bug, reviewers: [], files: [], insertions: 1, deletions: 0, testOnly: true, ...(p.revision !== undefined ? { revision: p.revision } : {}) };
        }),
      });
    }
  }
}

describe("8. submit", () => {
  // A patch event changing these fields of a patch, as an effort estimate or an import would.
  const setPatch = (sc: Scenario, pid: string, fields: object) => {
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...p } = sc.state().patches[pid];
    sc.add({ type: "patch", request: ID, patch: id, ...p, ...fields });
  };
  const orderKeys = (sc: Scenario) => sc.view().jobs.filter((j) => j.purpose.key.startsWith("order:root:")).map((j) => j.purpose.key);

  it("a stack you submitted before the factory asked (at verify on try) goes to review once its revisions show up", () => {
    const sc = stacked();
    assert.equal(sc.state().step, "verify on try");
    setPatch(sc, "p-test-a", { revision: 11 });
    sc.settle();
    assert.equal(sc.state().step, "verify on try", "not all its patches are on Phabricator yet");
    setPatch(sc, "p-test-b", { revision: 12 });
    sc.settle();
    assert.equal(sc.state().step, "review comments");
    assert.equal(sc.state().items["i-test-a"].state, "waiting for review");
    // Verifying again after review (a redo-step): it stays there to plan its push.
    sc.add({ type: "step", request: ID, step: "verify on try" });
    assert.deepEqual(sc.settle().filter((k) => k.startsWith("plan:verify:")).length, 1);
    assert.equal(sc.state().step, "verify on try");
  });

  it("orders an unsubmitted stack again when a patch's effort changes, and reorders it", () => {
    const sc = submitting();
    assert.equal(sc.state().step, "submit");
    assert.deepEqual(sc.state().stacks.root.order, ["p-test-b", "p-test-a"]);
    const before = orderKeys(sc);
    setPatch(sc, "p-test-b", { effort: 5 });
    const ord = sc.settle().find((k) => k.startsWith("order:root:"))!;
    assert.ok(ord && !before.includes(ord), "ordered again");
    const input = JSON.parse(sc.plan(ord).files![0].content);
    assert.deepEqual(input.patches.find((p: { id: string }) => p.id === "p-test-b").effort, 5);
    assert.deepEqual(input.previous, ["p-test-b", "p-test-a"]);
    sc.complete(ord, { output: { order: ["p-test-a", "p-test-b"], flippedSoftDeps: [] } });
    const [re] = sc.settle();
    assert.equal(re, `re${ord}`);
    const args = sc.plan(re).cli!.args;
    assert.equal(args[args.indexOf("--order") + 1], `${sha("1")},${sha("2")}`);
  });

  it("doesn't order a stack again once a patch of it has a revision", () => {
    const sc = submitting();
    setPatch(sc, "p-test-b", { revision: 100 });
    sc.settle();
    const before = orderKeys(sc);
    setPatch(sc, "p-test-b", { effort: 5 });
    assert.ok(!sc.settle().some((k) => k.startsWith("order:") || k.startsWith("reorder:")));
    assert.deepEqual(orderKeys(sc), before);
  });

  it("stops reading the branch for revisions once those you submitted are there and the branch is settled, others still unsubmitted", () => {
    const sc = submitting();
    sc.complete("reviewers:root", { output: { files: [], suggestions: [{ name: "smaug", source: "mots" }] } });
    const [check] = sc.settle();
    sc.complete(check, { output: { ok: true, failures: [] } });
    sc.add({ type: "submit-copied", request: ID, stack: "root" });
    // Only test_b's patch submitted: test_a's has no revision.
    const read = [{ ...imported(sha("e"), "Bug 22 - Fix test_b, r=smaug.", [], 22)[0], revision: 100 }, ...imported(sha("f"), "Bug 999 - Fix a, r=smaug.", [], 999)];
    for (const n of [0, 1]) {
      sc.now += 2 * 60_000;
      assert.ok(sc.settle().includes(`import-submit:root:${n}`));
      sc.complete(`import-submit:root:${n}`, { output: read });
    }
    sc.now += 2 * 60_000;
    assert.ok(!sc.settle().some((k) => k.startsWith("import-submit:")), "the same twice: moz-phab is done");
  });

  it("reads the branch for revisions right away once the page's moz-phab run ended well, once", () => {
    const sc = submitting();
    sc.complete("reviewers:root", { output: { files: [], suggestions: [{ name: "smaug", source: "mots" }] } });
    const [check] = sc.settle();
    sc.complete(check, { output: { ok: true, failures: [] } });
    sc.add({ type: "submit-copied", request: ID, stack: "root" });
    sc.now += 1000;
    const job = "j-mozphab";
    sc.add({ type: "job-started", request: ID, job, kind: "script", name: "moz-phab submit", pid: 0, pidStartTime: 0, cmd: [], cwd: "/wt", codeVersion: "t", purpose: { key: `mozphab:${job}`, what: "mozphab", stack: "root" } } as EventInput);
    sc.add({ type: "job-finished", request: ID, job, exitCode: 0, durationMs: 1000 });
    assert.ok(sc.settle().includes(`import-submit:root:ran-${job}`), "not waiting for the next read");
    const read = [{ ...imported(sha("e"), "Bug 22 - Fix test_b, r=smaug.", [], 22)[0], revision: 100 }, ...imported(sha("f"), "Bug 999 - Fix a, r=smaug.", [], 999)];
    sc.complete(`import-submit:root:ran-${job}`, { output: read });
    sc.now += 2 * 60_000;
    assert.ok(!sc.settle().some((k) => k.startsWith("import-submit:")), "moz-phab is done with the branch: one read is enough");
  });

  it("checks the stack, asks you to submit, and notices the Differential Revision trailers", () => {
    const sc = submitting();
    assert.equal(sc.state().step, "submit");
    assert.deepEqual(sc.plan("reviewers:root").cli?.args, ["reviewers", "a/test_b.js", "a/test_a.js", "--repo", `/wt/${ID}-root`]);
    sc.complete("reviewers:root", { output: { files: [], suggestions: [{ name: "smaug", source: "mots" }] } });
    const [check] = sc.settle();
    assert.match(check, /^check:root:/);
    assert.deepEqual(JSON.parse(sc.plan(check).files![0].content).map((p: { result: string }) => p.result), ["green"]);
    sc.complete(check, { output: { ok: true, failures: [] } });
    assert.deepEqual(sc.settle(), [], "nothing looks for revisions before you copy the moz-phab command");
    // Not before you approved each patch in stack-viewer: that's what it asks.
    const [approve] = sc.open();
    assert.match(approve, /^approve:root:/);
    assert.match(sc.state().needsUser[0].detail, /^0 of 2 approved: the moz-phab command comes once every patch is/);
    const p = sc.state().patches;
    sc.add({ type: "patch-approved", request: ID, patch: "p-test-b", sha: p["p-test-b"].sha, fingerprint: "fp-b" });
    sc.settle();
    const [approveA] = sc.open();
    assert.ok(approveA !== approve && approveA.startsWith("approve:root:"), "one patch left");
    // An earlier version approved, the same code and message rebased: approved too.
    sc.fingerprints.set(p["p-test-a"].sha, "fp-a");
    sc.add({ type: "patch-approved", request: ID, patch: "p-test-a", sha: sha("9"), fingerprint: "fp-a" });
    sc.settle();
    assert.deepEqual(sc.open(), ["submit:root"]);
    sc.add({ type: "submit-copied", request: ID, stack: "root" });
    assert.deepEqual(sc.settle(), ["import-submit:root:0"]);
    sc.complete("import-submit:root:0", { output: imported(sha("e"), "Bug 22 - Fix test_b, r=smaug.", [], 22).concat(imported(sha("f"), "Bug 999 - Fix a, r=smaug.", [], 999)) });
    assert.deepEqual(sc.settle(), []);
    sc.now += 2 * 60_000;
    assert.deepEqual(sc.settle(), ["import-submit:root:1"]);
    const withRevisions = [
      { ...imported(sha("e"), "Bug 22 - Fix test_b, r=smaug.", [], 22)[0], revision: 100 },
      { ...imported(sha("f"), "Bug 999 - Fix a, r=smaug.", [], 999)[0], revision: 101 },
    ];
    sc.complete("import-submit:root:1", { output: withRevisions });
    sc.settle();
    assert.equal(sc.state().patches["p-test-a"].revision, 101);
    assert.deepEqual(sc.open(), []);
    assert.equal(sc.state().items["i-test-a"].state, "waiting for review");
    assert.equal(sc.state().step, "review comments");
  });

  it("replaces a reviewer Phabricator doesn't know with the suggested one", () => {
    const sc = submitting();
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...p } = sc.state().patches["p-test-a"];
    sc.add({ type: "patch", request: ID, patch: id, ...p, title: "Bug 999 - Fix a, r=#testing-reviewers." });
    const [known] = sc.settle();
    assert.deepEqual(sc.plan(known).cli?.args, ["check-reviewers", "smaug", "#testing-reviewers"]);
    sc.complete(known, { output: { unknown: ["#testing-reviewers"] } });
    sc.complete("reviewers:root", { output: { files: [], suggestions: [{ name: "#dom-core", source: "mots" }] } });
    const [own] = sc.settle();
    assert.deepEqual(sc.plan(own).cli?.args, ["reviewers", "a/test_a.js", "--repo", `/wt/${ID}-root`], "the suggestion for its own files");
    sc.complete(own, { output: { files: [], suggestions: [{ name: "#xpcshell-reviewers", source: "mots" }] } });
    sc.complete(sc.settle()[0], { output: { unknown: [] } });
    const [rewrite] = sc.settle();
    assert.equal(JSON.parse(sc.plan(rewrite).files![0].content)[sha("f")].message, "Bug 999 - Fix a, r=#xpcshell-reviewers.\n\nBody.\n");
    sc.complete(rewrite, { output: { mapping: { [sha("f")]: sha("9") } } });
    assert.equal(sc.state().patches["p-test-a"].title, "Bug 999 - Fix a, r=#xpcshell-reviewers.", "the page shows the new reviewer");
    reviewersChecked(sc);
    assert.equal(sc.view().jobs.filter((j) => j.purpose.key.startsWith("rewrite-reviewers:")).length, 1, "rewritten once");
  });

  it("a reviewer rewrite gives a submitted patch its Differential Revision line, merged with its new message", () => {
    const sc = submitting();
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...p } = sc.state().patches["p-test-a"];
    sc.add({ type: "patch", request: ID, patch: id, ...p, title: "Bug 999 - Fix a", revision: 101 });
    sc.complete("reviewers:root", { output: { files: [], suggestions: [{ name: "#dom-core", source: "mots" }] } });
    const own = sc.settle().find((k) => k.startsWith("reviewers:"))!;
    sc.complete(own, { output: { files: [], suggestions: [] } });
    sc.complete(sc.settle()[0], { output: { unknown: [] } });
    const [rewrite] = sc.settle();
    assert.match(rewrite, /^rewrite-reviewers:root:/);
    assert.deepEqual(JSON.parse(sc.plan(rewrite).files![0].content), {
      [sha("f")]: { message: "Bug 999 - Fix a, r=#dom-core.\n\nBody.\n", bug: 999, revision: "https://phabricator.services.mozilla.com/D101" },
    });
  });

  it("adds the suggested reviewer to patches without r=, then shows failed checks to you", () => {
    const sc = submitting();
    const s = sc.state();
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...p } = s.patches["p-test-a"];
    sc.add({ type: "patch", request: ID, patch: id, ...p, title: "Bug 999 - Fix a" });
    sc.complete("reviewers:root", { output: { files: [], suggestions: [{ name: "#dom-core", source: "mots" }] } });
    sc.complete(sc.settle()[0], { output: { files: [], suggestions: [] } });
    sc.complete(sc.settle()[0], { output: { unknown: [] } });
    const [rewrite] = sc.settle();
    assert.match(rewrite, /^rewrite-reviewers:root:/, "without a suggestion for its own files, the stack's");
    const edits = JSON.parse(sc.plan(rewrite).files![0].content);
    assert.equal(edits[sha("f")].message, "Bug 999 - Fix a, r=#dom-core.\n\nBody.\n");
    sc.complete(rewrite, { output: { mapping: { [sha("f")]: sha("9") } } });
    assert.equal(sc.state().patches["p-test-a"].title, "Bug 999 - Fix a, r=#dom-core.");
    reviewersChecked(sc);
    assert.deepEqual(sc.plan(sc.view().jobs.filter((j) => j.purpose.what === "check-reviewers").at(-1)!.purpose.key).cli?.args, ["check-reviewers", "smaug", "#dom-core"]);
    const check = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("check:root:"))!.purpose.key;
    const job = sc.complete(check, { output: { ok: false, failures: [{ rule: "try", message: "try isn't green" }] } });
    sc.settle();
    assert.deepEqual(sc.open(), [`failed:${job}`]);
  });
});

function inReview(): Scenario {
  const sc = submitting();
  sc.complete("reviewers:root", { output: { files: [], suggestions: [] } });
  const [check] = sc.settle();
  sc.complete(check, { output: { ok: true, failures: [] } });
  sc.add({ type: "submit-copied", request: ID, stack: "root" });
  sc.settle();
  sc.complete("import-submit:root:0", {
    output: [
      { ...imported(sha("e"), "Bug 22 - Fix test_b, r=smaug.", [], 22)[0], revision: 100 },
      { ...imported(sha("f"), "Bug 999 - Fix a, r=smaug.", [], 999)[0], revision: 101 },
    ],
  });
  sc.settle();
  return sc;
}

describe("a stack submitted while bugs are still to file", () => {
  it("asks for a reorg when Phabricator has its submitted patches in another order", () => {
    const sc = verified({ bugDraft });
    const [first, second] = sc.state().stacks.root.order;
    const rev = (pid: string, revision: number, parent?: number) => {
      const { deps: _d, review: _r, replyDrafts: _rd, id, ...fields } = sc.state().patches[pid];
      sc.add({ type: "patch", request: ID, patch: id, ...fields, revision });
      sc.add({ type: "review-status", request: ID, patch: id, revision, status: "needs-review", reviewers: [], comments: [], author: "me", ...(parent ? { parent } : {}) });
    };
    // On Phabricator the other way around.
    rev(second, 200);
    rev(first, 201, 200);
    sc.settle();
    const flag = sc.state().needsUser.find((x) => x.key.startsWith("land:root:"))!;
    assert.match(flag.action, /submitted patches in another order/);
    // You copied the command but didn't run it: Phabricator's next check still has the old order.
    const at = (revision: number, parent?: number) => ({ revision, phid: `P${revision}`, title: "t", status: "needs-review", reviewers: [], comments: [], author: "me", ...(parent ? { parent } : {}) });
    const poll = () => {
      sc.now += 60 * 60_000;
      sc.settle();
      sc.complete(sc.view().jobs.find((j) => j.purpose.what === "poll" && !j.end)!.purpose.key, { output: [at(200), at(201, 200)] });
      sc.settle();
    };
    poll();
    sc.add({ type: "user-done", request: ID, key: flag.key, reorg: true });
    assert.ok(!sc.state().needsUser.some((x) => x.key.startsWith("land:root:")), "taken as run");
    poll(); // started before you copied it
    assert.ok(!sc.state().needsUser.some((x) => x.key.startsWith("land:root:")));
    poll();
    const again = sc.state().needsUser.find((x) => x.key.startsWith("land:root:"))!;
    assert.equal(again.key.startsWith(`${flag.key}:after-`), true, "asked again");
    assert.match(again.detail ?? "", /still has the old order/);
    // Reorganized: nothing to ask.
    rev(first, 201);
    rev(second, 200, 201);
    sc.settle();
    assert.ok(!sc.state().needsUser.some((x) => x.key.startsWith("land:root:")));
  });
});

describe("a stack partly landed", () => {
  it("asks no reorg for a landed patch elsewhere in Phabricator's order than in the stack's, which ranks the landed ones its own way", () => {
    const sc = verified({ bugDraft });
    const [first, second] = sc.state().stacks.root.order;
    const rev = (pid: string, revision: number, parent: number | undefined, status: string) => {
      const { deps: _d, review: _r, replyDrafts: _rd, id, ...fields } = sc.state().patches[pid];
      sc.add({ type: "patch", request: ID, patch: id, ...fields, revision });
      sc.add({ type: "review-status", request: ID, patch: id, revision, status, reviewers: [], comments: [], author: "me", ...(parent ? { parent } : {}) } as EventInput);
    };
    rev(second, 200, undefined, "needs-review");
    rev(first, 201, 200, "published");
    sc.settle();
    assert.notEqual(sc.state().step, "done");
    assert.ok(!sc.state().needsUser.some((x) => x.key.startsWith("land:root:")), "it's in central");
  });
});

describe("a group landed before the stack's bugs are all filed", () => {
  it("is landed, out of the stack: rebuilt on a base that has it, its empty commit doesn't go back to its author", () => {
    const sc = verified({ bugDraft });
    assert.equal(sc.state().step, "meta bug");
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...fields } = sc.state().patches["p-test-a"];
    sc.add({ type: "patch", request: ID, patch: id, ...fields, revision: 201 });
    sc.add({ type: "review-status", request: ID, patch: id, revision: 201, status: "published", reviewers: [], comments: [], author: "me" } as EventInput);
    sc.settle();
    assert.equal(sc.state().items["i-test-a"].state, "landed");
    assert.ok(!sc.view().jobs.some((j) => j.purpose.key.startsWith("author:i-test-a:") && j.purpose.reason === "covered"));
  });
});

describe("a group whose fix dropped one of its submitted patches", () => {
  it("is landed once the others are: the dropped one, abandoned, never lands", () => {
    const sc = verified({ bugDraft });
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...fields } = sc.state().patches["p-test-a"];
    assert.deepEqual(sc.state().items["i-test-a"].latestPatchIds, ["p-test-a"]);
    sc.add({ type: "patch", request: ID, ...fields, patch: "p-test-a-2", sha: sha("d"), title: "Bug 33 - An approach dropped since, r=smaug.", revision: 202 });
    sc.add({ type: "review-status", request: ID, patch: "p-test-a-2", revision: 202, status: "abandoned", reviewers: [], comments: [], author: "me" } as EventInput);
    sc.add({ type: "patch", request: ID, patch: id, ...fields, revision: 201 });
    sc.add({ type: "review-status", request: ID, patch: id, revision: 201, status: "published", reviewers: [], comments: [], author: "me" } as EventInput);
    sc.settle();
    assert.equal(sc.state().items["i-test-a"].state, "landed");
  });

  it("doesn't keep its request from being done", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    const fields = (pid: string) => {
      const { deps: _d, review: _r, replyDrafts: _rd, id: _id, ...f } = sc.state().patches[pid];
      return f;
    };
    sc.add({ type: "patch", request: ID, ...fields("p-test-a"), patch: "p-test-a-2", sha: sha("d"), title: "Bug 33 - An approach dropped since, r=smaug.", revision: 299 });
    sc.add({ type: "review-status", request: ID, patch: "p-test-a-2", revision: 299, status: "abandoned", reviewers: [], comments: [], author: "me" } as EventInput);
    for (const pid of sc.state().stacks.root.order) {
      const revision = sc.state().patches[pid].revision!;
      sc.add({ type: "review-status", request: ID, patch: pid, revision, status: "published", reviewers: [], comments: [], author: "me" } as EventInput);
    }
    sc.settle();
    assert.equal(sc.state().step, "done");
  });
});

describe("a push asked after the stack was verified", () => {
  it("once finished, its groups are no longer on try: back in the stack, or waiting for review once submitted", () => {
    const sc = verified({ bugDraft });
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...fields } = sc.state().patches["p-test-b"];
    sc.add({ type: "patch", request: ID, patch: id, ...fields, revision: 202 });
    // Its push started (the items went on try), then finished.
    for (const item of ["i-test-a", "i-test-b"]) sc.add({ type: "item-state", request: ID, item, state: "in try" });
    sc.settle();
    assert.deepEqual([sc.state().items["i-test-a"].state, sc.state().items["i-test-b"].state], ["in stack", "waiting for review"]);
  });
});

describe("a bug you give a patch", () => {
  it("replaces the one its author put in its commit's message", () => {
    const sc = stacked();
    const b = sc.state().patches["p-test-b"];
    assert.match(b.title, /^Bug 22 /);
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...fields } = b;
    sc.add({ type: "patch", request: ID, patch: id, ...fields, bug: 33, bugFromYou: true });
    const key = sc.settle().find((k) => k.startsWith("rewrite-bugs:root:"))!;
    const args = sc.plan(key).cli!.args;
    assert.deepEqual(JSON.parse(sc.plan(key).files!.find((f) => f.path === args[args.indexOf("--edits") + 1])!.content)[b.sha], { bug: 33 });
  });
});

describe("a rewrite refused because the branch moved", () => {
  it("in review, where nothing else reads the branch, gets a read of its own", () => {
    const sc = inReview();
    const b = sc.state().patches["p-test-b"];
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...fields } = b;
    sc.add({ type: "patch", request: ID, patch: id, ...fields, bug: 33, bugFromYou: true });
    const key = sc.settle().find((k) => k.startsWith("rewrite-bugs:root:"))!;
    sc.complete(key, { exitCode: 1, error: `${BRANCH_MOVED}: it has ${sha("g").slice(0, 12)} (D7), which the order has as ${b.sha.slice(0, 12)} without its revision` });
    const read = sc.settle().filter((k) => k.startsWith("import-submit:root:moved-"));
    assert.equal(read.length, 1);
    const a = sc.state().patches["p-test-a"];
    sc.complete(read[0], { output: [{ ...imported(sha("g"), b.title, [], 22)[0], revision: 7 }, { ...imported(a.sha, a.title, [], a.bug)[0], revision: a.revision }] });
    assert.deepEqual([sc.state().patches[id].sha, sc.state().patches[id].revision], [sha("g"), 7]);
    assert.ok(!sc.settle().some((k) => k.startsWith("import-submit:")), "once");
  });
});

describe("8. submit, an author's newer commit", () => {
  it("isn't replaced by the stack's older commit when the branch is read before the stack has it", () => {
    const sc = inReview();
    const b = sc.state().patches["p-test-b"];
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...fields } = b;
    // Its author amended it (another bug): its worktree's commit, not in the stack yet.
    sc.add({ type: "patch", request: ID, patch: id, ...fields, sha: sha("9"), worktree: "/wt/author-b", title: "Bug XXXXXXX - Fix test_b, r=smaug.", bug: null });
    sc.startJob({ purpose: { key: "refresh:root:y", what: "refresh", stack: "root" }, kind: "script", name: "stack.ts import", cwd: `/wt/${ID}-root`, cli: { tool: "stack.ts", args: ["import"] } });
    sc.complete("refresh:root:y", { output: [{ ...imported(sha("e"), "Bug 22 - Fix test_b, r=smaug.", [], 22)[0], revision: 100 }, { ...imported(sha("f"), "Bug 999 - Fix a, r=smaug.", [], 999)[0], revision: 101 }] });
    const now = sc.state().patches[id];
    assert.deepEqual([now.sha, now.bug, now.worktree], [sha("9"), null, "/wt/author-b"]);
  });
});

describe("8. submit, a rebuilt stack", () => {
  it("gives back the Differential Revision trailer a submitted patch's commit lost, its bug already in its title", () => {
    const sc = inReview();
    // The branch as read again: test_b's commit (sha e) rebuilt from its author's, without its trailer.
    sc.startJob({ purpose: { key: "refresh:root:x", what: "refresh", stack: "root" }, kind: "script", name: "stack.ts import", cwd: `/wt/${ID}-root`, cli: { tool: "stack.ts", args: ["import"] } });
    sc.complete("refresh:root:x", { output: [imported(sha("e"), "Bug 22 - Fix test_b, r=smaug.", [], 22)[0], { ...imported(sha("f"), "Bug 999 - Fix a, r=smaug.", [], 999)[0], revision: 101 }] });
    const key = sc.settle().find((k) => k.startsWith("rewrite-bugs:root:"))!;
    const args = sc.plan(key).cli!.args;
    const edits = JSON.parse(sc.plan(key).files!.find((f) => f.path === args[args.indexOf("--edits") + 1])!.content);
    assert.equal(edits[sha("e")].revision, "https://phabricator.services.mozilla.com/D100");
  });
});

const polled = (status: string, comments: unknown[] = [], reviewer = "accepted") => [
  { revision: 100, phid: "x", title: "t", status, reviewers: [{ name: "smaug", status: reviewer }], comments: [] },
  { revision: 101, phid: "y", title: "t", status, reviewers: [{ name: "smaug", status: reviewer }], comments },
];

function command(sc: Scenario, c: Record<string, unknown>): void {
  const cmd = { v: 1, id: `c-${sc.events.length}`, t: new Date(sc.now).toISOString(), request: ID, ...c } as Command;
  for (const e of commandEffects(cmd, { config, state: sc.state(), view: sc.view(), exists: () => false, fingerprint: () => undefined, report: () => undefined, plan: (j) => sc.plans.get(j) })) {
    if (e.type === "event") sc.add(e.event);
    if (e.type === "start") sc.startJob(e.plan);
  }
}

describe("10. landing with a patch landed", () => {
  it("leaves the landed patch out of the rewrite, its Differential Revision edit too", () => {
    const sc = inReview();
    const [d100, d101] = polled("accepted");
    sc.complete("poll:0", { output: [{ ...d100, status: "published" }, d101] });
    sc.settle();
    const key = landingOrderKey(sc, (j) => !j.end);
    sc.complete(key, { output: { order: ["p-test-a"], flippedSoftDeps: [], landable: ["p-test-a"] } });
    const rw = sc.settle().find((k) => k.startsWith("rewrite-land:"))!;
    const plan = sc.plan(rw);
    assert.deepEqual(Object.keys(JSON.parse(plan.files![0].content)), [sc.state().patches["p-test-a"].sha]);
  });
});

function backedOutAndAsked(early?: string[]): Scenario {
  const sc = inReview();
  sc.complete("poll:0", { output: polled("published") });
  sc.settle();
  sc.now += 4 * 3_600_000;
  sc.settle();
  const poll = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("poll:"))!.purpose.key;
  sc.complete(poll, { output: polled("accepted") });
  sc.settle();
  const pushes = [{ t: "2026-10-15T10:00:00Z", kind: "landed", by: "me", title: "t" }, { t: "2026-10-15T11:00:00Z", kind: "backed out", by: "sheriff", title: "r" }];
  const backout = { t: new Date(sc.now).toISOString(), by: "sheriff", text: "Backed out for causing mochitest failures @test_b.js." };
  for (const [p, bug] of [["p-test-b", 22], ["p-test-a", 999]] as const) sc.complete(sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith(`backout-reason:${p}:`))!.purpose.key, { output: [{ bug, pushes, backout }] });
  sc.settle();
  const told = sc.view().jobs.find((j) => j.purpose.key.startsWith("author:i-test-b:backout:"))!.purpose.key;
  const job = sc.complete(told, { report: fixed([sha("5"), sha("7")]) });
  sc.settle();
  sc.complete(`import:${job}`, { output: [...imported(sha("5"), "Bug 22 - Fix test_b, r=smaug.", ["a/test_b.js"], 22).map((c) => ({ ...c, revision: 100 })), ...imported(sha("7"), "Bug 23 - Fix the product race, r=smaug.", ["a/b.mjs"], 23)] });
  // You ask for a try push of the stack meanwhile.
  if (early) command(sc, { cmd: "verify-stack", reason: "with the new fix" });
  // The append runs long: what else would start meanwhile.
  const held: string[] = [];
  for (let i = 0; i < 8; i++) {
    const keys = [...sc.settle(), ...(early && i === 6 ? held.splice(0) : [])];
    for (const k of keys) {
      if (early && i < 6 && k.startsWith("append:")) {
        held.push(k);
        continue;
      }
      // A try branch started while the stack still lacks a new patch.
      if (/^(try-branch|plan:verify|since):/.test(k) && sc.view().jobs.some((j) => !j.end && j.purpose.key.startsWith("append:"))) early?.push(k);
      if (k.startsWith("msg:")) sc.complete(k, { output: "m" });
      else if (k.startsWith("since:")) sc.complete(k, { output: { changes: [], removed: [] } });
      else if (k.startsWith("lint:")) sc.complete(k, { output: lintOk });
      else if (k.startsWith("review:")) sc.complete(k, { report: ok });
      else if (k.startsWith("review-new:")) sc.complete(k, { report: noStackFindings });
      else if (k.startsWith("rewrite-review:")) sc.complete(k, { output: { mapping: { [sha("5")]: sha("6") } } });
      else if (k.startsWith("interdiff:")) sc.complete(k, { output: { diff: "-a\n+b\n", method: "same-parent" } });
      else if (k.startsWith("append:")) sc.complete(k, { output: { mapping: { [sha("7")]: sha("8") } } });
    }
  }
  return sc;
}

describe("an answer changing several of an item's submitted patches", () => {
  it("asks a resubmit for each, the others too once the first asked put the item waiting for review", () => {
    const sc = backedOutAndAsked();
    // Both of i-test-b's patches on Phabricator.
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...fields } = sc.state().patches["p-test-b-2"];
    sc.add({ type: "patch", request: ID, patch: id, ...fields, revision: 102 });
    sc.add({ type: "review-status", request: ID, patch: id, revision: 102, status: "needs-review", reviewers: [], comments: [], author: "me" } as EventInput);
    sc.settle();
    sc.now += 60_000;
    command(sc, { cmd: "comment-fix", patch: "p-test-b", text: "Rename the helper in both" });
    const answer = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("author:i-test-b:comment:"))!.purpose.key;
    const job = sc.complete(answer, { report: fixed([sha("c"), sha("d")]) });
    sc.settle();
    sc.complete(`import:${job}`, {
      output: [
        { ...imported(sha("c"), "Bug 22 - Fix test_b, r=smaug.", ["a/test_b.js"], 22)[0], revision: 100 },
        { ...imported(sha("d"), "Bug 23 - Fix the product race, r=smaug.", ["a/b.mjs"], 23)[0], revision: 102 },
      ],
    });
    // The stack's worktree runs one script at a time: the other patch's interdiff waits for the first one's ask.
    const first = () => sc.state().needsUser.some((n) => n.key === `resubmit:root:${job}:p-test-b`);
    for (let i = 0; i < 16; i++) {
      const actions = sc.next();
      for (const a of actions) if (a.type === "event") sc.add(a.event);
      for (const a of actions) {
        if (a.type !== "start") continue;
        const k = a.plan.purpose.key;
        if (k.startsWith("interdiff:p-test-b-2:") && !first()) continue;
        sc.startJob(a.plan);
        if (k.startsWith("msg:")) sc.complete(k, { output: "m" });
        else if (k.startsWith("lint")) sc.complete(k, { output: lintOk });
        else if (k.startsWith("review:")) sc.complete(k, { report: ok });
        else if (k.startsWith("review-new:")) sc.complete(k, { report: noStackFindings });
        else if (k.startsWith("rewrite-review:")) sc.complete(k, { output: { mapping: { [sha("c")]: sha("c"), [sha("d")]: sha("d") } } });
        else if (k.startsWith("interdiff:")) sc.complete(k, { output: { diff: "-a\n+b\n", method: "same-parent" } });
        else if (k.startsWith("test-plan:")) sc.complete(k, { report: { testPlan: "- Ran it.", feedback: [] } });
      }
    }
    const asked = sc.state().needsUser.filter((n) => n.key.startsWith(`resubmit:root:${job}:`)).map((n) => n.action).sort();
    assert.deepEqual(asked, ["Resubmit D100", "Resubmit D102"]);
  });
});

describe("10. an author dropping a patch of its fix", () => {
  it("keeps each remaining commit on its own patch, drops the other from the stack, and asks you to abandon its revision", () => {
    const sc = backedOutAndAsked();
    assert.ok(sc.state().stacks.root.order.includes("p-test-b") && sc.state().stacks.root.order.includes("p-test-b-2"));
    sc.add({ type: "dep", request: ID, dep: { patch: "p-test-b-2", needs: "p-test-b", kind: "hard", reason: "r", source: "reviewer" } });
    command(sc, { cmd: "comment-fix", patch: "p-test-b", text: "Abandon the test fix, keep the product fix in a new bug" });
    const answer = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("author:i-test-b:comment:"))!.purpose.key;
    // "left as-is" with a changed commit is a new version: refused.
    assert.throws(() => sc.complete(answer, { report: { ...fixed([sha("c")]), state: "left as-is" } }), (e: Error) => e instanceof InvalidReport && /report "fix verified locally"/.test(e.message));
    const job = sc.complete(answer, { report: fixed([sha("c")], { bugDrafts: [{ commits: [sha("c")], draft: bugDraft, separateBecause: "You asked for a new bug." }] }) });
    sc.settle();
    sc.complete(`import:${job}`, { output: imported(sha("c"), "Bug XXXXXXX - Fix the product race, r=smaug.", ["a/b.mjs"], null) });
    for (let i = 0; i < 4; i++)
      for (const k of sc.settle()) {
        if (k.startsWith("msg:")) sc.complete(k, { output: "m" });
        else if (k.startsWith("lint")) sc.complete(k, { output: lintOk });
        else if (k.startsWith("review:")) sc.complete(k, { report: ok });
      }
    const b2 = sc.state().patches["p-test-b-2"];
    assert.equal(b2.sha, sha("c"), "the product fix's commit stays on its patch");
    assert.deepEqual(b2.deps.map((d) => d.needs), [], "nor waits for the dropped one to land");
    assert.ok(b2.bugDraft, "with its bug to file");
    assert.equal(sc.state().patches["p-test-b"].sha, sha("6"), "the dropped patch keeps its last version");
    assert.ok(!sc.state().stacks.root.order.includes("p-test-b"), "out of the stack");
    const flag = sc.state().needsUser.find((n) => n.key === "abandon:p-test-b");
    assert.equal(flag?.action, "Abandon D100 on Phabricator");
    // A resubmit it was asked before its author dropped it goes: nothing to resubmit.
    sc.add({ type: "needs-user", request: ID, key: "resubmit:root:phab-1:x", action: "Resubmit D100", detail: "d", stack: "root", patch: "p-test-b" });
    sc.settle();
    assert.ok(sc.open().includes("abandon:p-test-b"), "until you abandon it");
    assert.ok(!sc.open().includes("resubmit:root:phab-1:x"));
  });

  it("takes a dropped patch back into the stack, below the others of its fix, once a corrected report has it again, and asks no abandon", () => {
    const sc = backedOutAndAsked();
    command(sc, { cmd: "comment-fix", patch: "p-test-b", text: "Abandon the test fix" });
    const drop = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("author:i-test-b:comment:"))!.purpose.key;
    const dropJob = sc.complete(drop, { report: fixed([sha("c")]) });
    sc.settle();
    sc.complete(`import:${dropJob}`, { output: imported(sha("c"), "Bug 23 - Fix the product race, r=smaug.", ["a/b.mjs"], 23) });
    for (let i = 0; i < 4; i++)
      for (const k of sc.settle()) {
        if (k.startsWith("msg:")) sc.complete(k, { output: "m" });
        else if (k.startsWith("lint")) sc.complete(k, { output: lintOk });
        else if (k.startsWith("review:")) sc.complete(k, { report: ok });
      }
    assert.ok(sc.open().includes("abandon:p-test-b") && !sc.state().stacks.root.order.includes("p-test-b"));
    // Its report had left out the test fix, still on its commit: corrected, it has both again.
    command(sc, { cmd: "comment-fix", patch: "p-test-b-2", text: "Report the test fix too" });
    const back = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("author:i-test-b:comment:"))!.purpose.key;
    const backJob = sc.complete(back, { report: fixed([sha("6"), sha("c")]) });
    sc.settle();
    sc.complete(`import:${backJob}`, {
      output: [
        { ...imported(sha("6"), "Bug 22 - Fix test_b, r=smaug.", ["a/test_b.js"], 22)[0], revision: 100 },
        ...imported(sha("c"), "Bug 23 - Fix the product race, r=smaug.", ["a/b.mjs"], 23),
      ],
    });
    let append: string | undefined;
    for (let i = 0; i < 6 && !append; i++)
      for (const k of sc.settle()) {
        if (k.startsWith("msg:")) sc.complete(k, { output: "m" });
        else if (k.startsWith("lint")) sc.complete(k, { output: lintOk });
        else if (k.startsWith("review:")) sc.complete(k, { report: ok });
        else if (k.startsWith("append:")) append = k;
      }
    assert.ok(!sc.open().includes("abandon:p-test-b"), "its abandon asks nothing anymore");
    assert.ok(append, "the stack takes it back");
    assert.ok(!sc.view().jobs.some((j) => j.purpose.key.startsWith("review-new:") && j.startedAt > sc.view().jobs.find((x) => x.purpose.key === back)!.startedAt), "without reviewing it again");
    const order = Object.values(sc.view().jobs.find((j) => j.purpose.key === append)!.purpose.patches!);
    assert.ok(order.indexOf("p-test-b") < order.indexOf("p-test-b-2"), "below the other patch of its fix");
  });
});

describe("10. done", () => {
  it("is done once its patches landed, but for those of an item handed back to you: nothing of the request's to wait for", () => {
    const sc = inReview();
    const [a, b] = polled("published");
    sc.complete("poll:0", { output: [a, { ...b, status: "changes-planned" }] });
    sc.settle();
    assert.notEqual(sc.state().step, "done");
    const other = Object.values(sc.state().patches).find((p) => p.revision === 101)!;
    command(sc, { cmd: "hand-back", item: other.item });
    sc.settle();
    assert.equal(sc.state().step, "done");
  });

  it("done, it drops the failures of an item that landed since: nothing of it is left to do", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("published") });
    sc.settle();
    assert.equal(sc.state().step, "done");
    sc.add({ type: "needs-user", request: ID, key: "failed:j-old", action: "The author is blocked", detail: "d", job: "j-old", item: "i-test-a" });
    sc.settle();
    assert.ok(!sc.state().needsUser.some((n) => n.key === "failed:j-old"));
    assert.equal(sc.state().step, "done");
  });

  it("done, it asks no reorg it asked for while its patches landed", () => {
    const sc = inReview();
    sc.add({ type: "needs-user", request: ID, key: "land:root:x", action: "Stack reordered: 2 landable patches moved to the bottom", detail: "d", stack: "root" });
    sc.complete("poll:0", { output: polled("published") });
    sc.settle();
    assert.equal(sc.state().step, "done");
    assert.ok(!sc.open().includes("land:root:x"));
  });
});

describe("10. backouts", () => {
  it("an author's question still waiting for you keeps the request open after its patches landed, and reopens one already done", () => {
    const sc = inReview();
    sc.add({ type: "needs-user", request: ID, key: "question:j-x", action: "Its author asks you", detail: "file a bug elsewhere?" });
    sc.complete("poll:0", { output: polled("published") });
    sc.settle();
    assert.notEqual(sc.state().step, "done");
    sc.add({ type: "user-done", request: ID, key: "question:j-x" });
    sc.settle();
    assert.equal(sc.state().step, "done");
    sc.add({ type: "needs-user", request: ID, key: "disagrees:j-y", action: "Its author disagrees", detail: "d" });
    sc.settle();
    assert.equal(sc.state().step, "landing");
    // Every patch landed: no stack left to put in landing order.
    sc.settle();
    const order = landingOrderKey(sc, undefined, true);
    sc.complete(order, { output: { order: [], flippedSoftDeps: [], landable: [], metDeps: [] } });
    assert.ok(!sc.settle().some((k) => k.startsWith("rewrite-land:")));
  });

  it("once done, removes a worktree restored after an earlier removal", () => {
    const sc = inReview();
    const name = `${ID}-i-test-a`;
    const cli = (key: string, args: string[]) => sc.startJob({ purpose: { key, what: key.startsWith("remove:") ? "remove" : "worktree", item: "i-test-a" }, kind: "script", name: `worktree.ts ${args[0]}`, item: "i-test-a", cwd: config.firefoxRepo, cli: { tool: "worktree.ts", args } });
    cli(`remove:${name}`, ["remove", name]);
    const removal = sc.complete(`remove:${name}`, { output: { name, removed: true } });
    cli(`wt-restore:${name}:${removal}:v2`, ["create", name]);
    const restore = sc.complete(`wt-restore:${name}:${removal}:v2`, { output: { name, path: `/wt/${name}` } });
    sc.complete("poll:0", { output: polled("published") });
    sc.settle();
    assert.equal(sc.state().step, "done");
    assert.ok(sc.view().byKey.has(`remove:${name}:after:${restore}`), "its removal is one of its own, not the earlier one");
  });

  it("tests you ask to fix once it's done reopen it, an item each from why you asked, even unseen by its pushes", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("published") });
    sc.settle();
    assert.equal(sc.state().step, "done");
    sc.now += 3_600_000;
    sc.add({ type: "tests-asked", request: ID, tests: ["z/test_z.js"], reason: "fails on its second run in your try push" });
    sc.settle();
    const item = Object.values(sc.state().items).find((i) => i.group.tests.includes("z/test_z.js"));
    assert.equal(item?.group.message, "fails on its second run in your try push");
    assert.equal(sc.state().step, "landing", "its stack is on Phabricator: the fix goes on top");
    assert.ok(sc.view().jobs.some((j) => j.purpose.key === `prior-art:${item!.id}`), "its investigation starts");
    sc.settle();
    assert.equal(sc.state().step, "landing", "it stays open while the item is fixed");
    // Done again before its item was worked on (an earlier factory): asking again reopens it.
    sc.add({ type: "step", request: ID, step: "done" });
    sc.now += 60_000;
    sc.add({ type: "tests-asked", request: ID, tests: ["z/test_z.js"], reason: "fails on its second run in your try push" });
    sc.settle();
    assert.equal(sc.state().step, "landing");
  });

  it("a test you ask to fix whose item was closed reopens it: its author goes on with why you asked", () => {
    const sc = inReview();
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "left as-is", detail: "covered by another fix" });
    sc.now += 3_600_000;
    sc.add({ type: "tests-asked", request: ID, tests: ["a/test_a.js"], reason: "still times out on try" });
    const started = sc.settle();
    const key = started.find((k) => k.startsWith("author:i-test-a:continue:asked-"))!;
    assert.ok(key, started.join(", "));
    assert.equal(sc.plan(key).agent?.resume, true);
    assert.match(sc.plan(key).agent?.message ?? "", /fixed again[\s\S]*covered by another fix[\s\S]*still times out on try/);
    assert.equal(Object.values(sc.state().items).filter((i) => i.group.tests.includes("a/test_a.js")).length, 1, "no new item");
    sc.settle();
    assert.equal(sc.view().jobs.filter((j) => j.purpose.key === key).length, 1, "once");
  });

  it("an item of a test you asked to fix, closed by you since you asked (its reopening stuck on its worktree), stays closed", () => {
    const sc = inReview();
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "left as-is", detail: "covered by another fix" });
    sc.now += 3_600_000;
    sc.add({ type: "tests-asked", request: ID, tests: ["a/test_a.js"], reason: "still times out on try" });
    sc.now += 3_600_000;
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "handed back" });
    assert.ok(!sc.settle().some((k) => k.startsWith("author:i-test-a:continue:asked-")));
    assert.equal(sc.state().items["i-test-a"].state, "handed back");
  });

  it("an item reopened for a test you asked to fix whose build waited at the build cap is still reopened", () => {
    const sc = inReview();
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "left as-is", detail: "covered by another fix" });
    sc.now += 3_600_000;
    sc.add({ type: "tests-asked", request: ID, tests: ["a/test_a.js"], reason: "still times out on try" });
    // What main.ts writes when it holds the item's build at the cap, before anything of the reopening started.
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "waiting for a build slot" });
    const key = sc.settle().find((k) => k.startsWith("author:i-test-a:continue:asked-"));
    assert.ok(key, "its author is resumed once a slot is free");
  });

  it("an item reopened for a test you asked to fix, closed again by its author, stays closed: the request doesn't go back to fixing at each pass", () => {
    const sc = stacked();
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "left as-is", detail: "covered by another fix" });
    sc.now += 3_600_000;
    sc.add({ type: "tests-asked", request: ID, tests: ["a/test_a.js"], reason: "still times out on try" });
    const key = sc.settle().find((k) => k.startsWith("author:i-test-a:continue:asked-"))!;
    sc.complete(key, { report: fixed([], { state: "left as-is", summary: "the harness, not the test" }) });
    sc.settle();
    const steps = () => sc.events.filter((e) => e.type === "step").length;
    const before = steps();
    sc.settle();
    sc.settle();
    assert.equal(steps(), before);
  });

  it("an item reopened for a test you asked to fix, closed by you while its author runs, doesn't send the request back to fixing at each pass", () => {
    const sc = stacked();
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "left as-is", detail: "covered by another fix" });
    sc.now += 3_600_000;
    sc.add({ type: "tests-asked", request: ID, tests: ["a/test_a.js"], reason: "still times out on try" });
    assert.ok(sc.settle().some((k) => k.startsWith("author:i-test-a:continue:asked-")));
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "left as-is", detail: "the harness, not the test" });
    sc.settle();
    const steps = () => sc.events.filter((e) => e.type === "step").length;
    const before = steps();
    sc.settle();
    sc.settle();
    assert.equal(steps(), before);
  });

  it("a patch titled with zeros for its bug (from before the lint refused them) goes back to its author to retitle, once", () => {
    const sc = stacked();
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...p } = sc.state().patches["p-test-a"];
    sc.add({ type: "patch", request: ID, patch: id, ...p, title: "Bug 0000000 - Fix test_a, r=me." });
    const key = sc.settle().find((k) => k.includes(":zero-bug:"))!;
    assert.match(sc.plan(key).agent?.message ?? "", /Lando refuses a push naming bug 0\. Title it Bug XXXXXXX/);
    sc.complete(key, { report: fixed([p.sha]) });
    assert.ok(!sc.settle().some((k) => k.includes(":zero-bug:")), "once for that commit");
  });

  it("a stack's ask to review each patch, left from before it was submitted, goes once its patches are on Phabricator", () => {
    const sc = inReview();
    sc.add({ type: "needs-user", request: ID, key: "approve:root:abcd1234", action: "Review each patch", detail: "1 of 2 approved", stack: "root" });
    sc.settle();
    assert.ok(!sc.open().includes("approve:root:abcd1234"));
  });

  it("a backout no poll saw land is found from Phabricator's reopen", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("accepted") });
    sc.settle();
    sc.now += 4 * 3_600_000;
    sc.settle();
    const poll = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("poll:"))!.purpose.key;
    const reopenedAt = new Date(sc.now - 3_600_000).toISOString();
    sc.complete(poll, { output: polled("accepted").map((x) => ({ ...x, reopenedAt })) });
    sc.settle();
    assert.equal(sc.state().reopened["p-test-a"], reopenedAt);
    assert.ok(sc.view().jobs.some((j) => j.purpose.key.startsWith("backout-reason:p-test-a:")));
  });

  // Both patches landed, then a sheriff backed both out for test_b's failure: their revisions reopen.
  function backedOut(text = "Backed out for causing mochitest failures @test_b.js.\n* [Failure Log](https://treeherder.mozilla.org/logviewer?job_id=1)"): Scenario {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("published") });
    sc.settle();
    assert.equal(sc.state().step, "done");
    assert.ok(!sc.view().jobs.some((j) => j.purpose.key.startsWith("backout-reason:")), "Bugzilla isn't asked while nothing reopens");
    sc.now += 4 * 3_600_000;
    sc.settle();
    const poll = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("poll:"))!.purpose.key;
    sc.complete(poll, { output: polled("accepted") });
    sc.settle();
    assert.equal(sc.state().step, "landing");
    const key = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("backout-reason:p-test-b:"))!.purpose.key;
    assert.deepEqual(sc.plan(key).cli?.args, ["landings", "22"]);
    const pushes = [
      { t: "2026-10-15T10:00:00Z", kind: "landed", by: "me", title: "t" },
      { t: "2026-10-15T11:00:00Z", kind: "backed out", by: "sheriff", title: 'Revert "Bug 22, Bug 999 - …"' },
    ];
    const backout = { t: new Date(sc.now).toISOString(), by: "sheriff", text };
    sc.complete(key, { output: [{ bug: 22, pushes, backout }] });
    sc.complete(sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("backout-reason:p-test-a:"))!.purpose.key, { output: [{ bug: 999, pushes, backout }] });
    sc.settle();
    return sc;
  }

  it("a backout whose patches landed again before the sheriff said why is over: the request stays done, Bugzilla no longer asked", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("published") });
    sc.settle();
    sc.now += 4 * 3_600_000;
    sc.settle();
    const poll = () => sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("poll:"))!.purpose.key;
    sc.complete(poll(), { output: polled("accepted") });
    sc.settle();
    assert.equal(sc.state().step, "landing");
    // Relanded, Bugzilla never having said why.
    for (const j of sc.view().jobs.filter((x) => !x.end && x.purpose.key.startsWith("backout-reason:"))) sc.complete(j.purpose.key, { output: [] });
    sc.now += 4 * 3_600_000;
    sc.settle();
    sc.complete(poll(), { output: polled("published") });
    sc.settle();
    assert.equal(sc.state().step, "done");
    const steps = sc.events.filter((e) => e.type === "step").length;
    sc.now += 3_600_000;
    assert.ok(!sc.settle().some((k) => k.startsWith("backout-reason:")));
    assert.equal(sc.events.filter((e) => e.type === "step").length, steps, "no step back and forth");
  });

  it("puts a backed out patch that had left the stack back at its bottom", () => {
    const sc = inReview();
    const { id, ...st } = sc.state().stacks.root;
    // Landed first, it left the stack.
    sc.add({ type: "stack", request: ID, stack: id, ...st, order: st.order.filter((p) => p !== "p-test-b") });
    sc.complete("poll:0", { output: polled("published") });
    sc.settle();
    sc.now += 4 * 3_600_000;
    sc.settle();
    sc.complete(sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("poll:"))!.purpose.key, { output: polled("accepted") });
    sc.settle();
    const pushes = [{ t: "2026-10-15T10:00:00Z", kind: "landed", by: "me", title: "t" }, { t: "2026-10-15T11:00:00Z", kind: "backed out", by: "sheriff", title: "r" }];
    const backout = { t: new Date(sc.now).toISOString(), by: "sheriff", text: "Backed out for causing mochitest failures @test_b.js." };
    for (const [p, bug] of [["p-test-b", 22], ["p-test-a", 999]] as const) sc.complete(sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith(`backout-reason:${p}:`))!.purpose.key, { output: [{ bug, pushes, backout }] });
    const rw = sc.settle().find((k) => k.startsWith("backout-stack:root:"))!;
    assert.deepEqual(sc.plan(rw).cli!.args.at(sc.plan(rw).cli!.args.indexOf("--order") + 1)?.split(",").length, 2);
    sc.complete(rw, { output: { mapping: {} } });
    sc.settle();
    assert.deepEqual(sc.state().stacks.root.order, ["p-test-b", "p-test-a"]);
  });

  it("takes the request back to landing: the patch the failure names goes to its author, the other may land again", () => {
    const sc = backedOut();
    assert.equal(sc.state().step, "landing");
    assert.equal(sc.state().backouts["p-test-b"].reason, "Backed out for causing mochitest failures @test_b.js.\n* [Failure Log](https://treeherder.mozilla.org/logviewer?job_id=1)");
    assert.equal(sc.state().backouts["p-test-b"].culprit, true);
    assert.equal(sc.state().backouts["p-test-a"].culprit, false);
    assert.equal(sc.state().items["i-test-a"].state, "waiting for review", "not landed anymore");
    const told = sc.view().jobs.find((j) => j.purpose.key.startsWith("author:i-test-b:backout:"))!;
    assert.match(sc.plan(told.purpose.key).agent?.message ?? "", /landed, then was backed out:\nBacked out for causing mochitest failures @test_b\.js/);
    assert.ok(!sc.view().jobs.some((j) => j.purpose.key.startsWith("author:i-test-a:backout:")));
    const s = sc.state();
    assert.deepEqual(landingState(s, s.patches["p-test-a"]), { accepted: true, commentsAddressed: true, landed: false });
    assert.equal(landingState(s, s.patches["p-test-b"]).accepted, false, "not before a green try run of its fix");
  });

  it("the sheriff's comment on one bug only tells the backout of every patch it took, its cause from its failure line", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("published") });
    sc.settle();
    sc.now += 4 * 3_600_000;
    sc.settle();
    sc.complete(sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("poll:"))!.purpose.key, { output: polled("accepted") });
    sc.settle();
    const pushes = [{ t: "2026-10-15T10:00:00Z", kind: "landed", by: "me", title: "t" }, { t: "2026-10-15T11:00:00Z", kind: "backed out", by: "sheriff", title: "r" }];
    const text = "Backed out for causing mochitests failures at b.html\nFailure line  TEST-UNEXPECTED-FAIL | a/test_b.js | it changed.";
    const backout = { t: new Date(sc.now).toISOString(), by: "sheriff", text };
    sc.complete(sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("backout-reason:p-test-a:"))!.purpose.key, { output: [{ bug: 999, pushes, backout }] });
    sc.complete(sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("backout-reason:p-test-b:"))!.purpose.key, { output: [{ bug: 22, pushes }] });
    sc.settle();
    assert.equal(sc.state().backouts["p-test-b"]?.reason, text);
    assert.equal(sc.state().backouts["p-test-b"].culprit, true);
    assert.equal(sc.state().backouts["p-test-a"].culprit, false);
  });

  it("a backout naming neither patch asks both authors; one finding it isn't its patch's may land again", () => {
    const sc = backedOut("Backed out for causing failures at test_other.html.");
    assert.equal(sc.state().backouts["p-test-a"].culprit, true);
    assert.equal(sc.state().backouts["p-test-b"].culprit, true);
    const told = sc.view().jobs.find((j) => j.purpose.key.startsWith("author:i-test-a:backout:"))!.purpose.key;
    sc.complete(told, { report: fixed([], { state: "left as-is", summary: "the log shows another test, which my patch doesn't touch" }) });
    sc.settle();
    assert.equal(sc.state().backouts["p-test-a"].culprit, false);
    assert.equal(landingState(sc.state(), sc.state().patches["p-test-a"]).accepted, true);
    assert.equal(sc.state().backouts["p-test-b"].culprit, true);
  });

  it("an author saying why the failure isn't its patch's clears it; one leaving it unchanged doesn't", () => {
    const sc = backedOut("Backed out for causing failures at test_other.html.");
    for (const [item, report] of [["i-test-a", (c: string[]) => fixed(c)], ["i-test-b", (c: string[]) => fixed(c, { disagreement: "test_other.html fails from another patch" })]] as const) {
      const told = sc.view().jobs.find((j) => j.purpose.key.startsWith(`author:${item}:backout:`))!.purpose.key;
      sc.complete(told, { report: report(sc.state().items[item].investigation!.commits) });
      sc.settle();
    }
    assert.equal(sc.state().backouts["p-test-a"].culprit, true, "unchanged: maybe fixed by an earlier answer");
    assert.equal(sc.state().backouts["p-test-b"].culprit, false);
  });

  it("asks once about all of a fix's backed out patches: its author fixing them answers for both", () => {
    const sc = backedOut();
    const b = sc.state().backouts["p-test-b"];
    const { deps: _d, review: _r, replyDrafts: _rd, id: _id, ...rest } = sc.state().patches["p-test-b"];
    sc.add({ type: "patch", request: ID, ...rest, patch: "p-test-b-2", sha: sha("8"), title: "Bug 22 - Fix the race too, r=smaug.", revision: 102 });
    sc.add({ type: "backout", request: ID, patch: "p-test-b-2", at: b.at, reason: b.reason, culprit: true });
    sc.settle();
    const asked = sc.view().jobs.filter((j) => j.purpose.key.startsWith("author:i-test-b:backout:"));
    assert.equal(asked.length, 1);
    sc.complete(asked[0].purpose.key, { report: fixed([sha("5"), sha("9")]) });
    sc.settle();
    assert.equal(sc.view().jobs.filter((j) => j.purpose.key.startsWith("author:i-test-b:backout:")).length, 1, "not asked again for its second patch");
    assert.deepEqual([sc.state().backouts["p-test-b"].culprit, sc.state().backouts["p-test-b-2"].culprit], [true, true]);
  });

  it("its fix goes to try even with a local reproduction of the failure", () => {
    const sc = backedOut();
    const told = sc.view().jobs.find((j) => j.purpose.key.startsWith("author:i-test-b:backout:"))!.purpose.key;
    sc.complete(told, { report: fixed([sha("5")], { disagreement: null, reproduction: { reproduced: true, where: "locally", before: "2 of 2 at 1600x1200", after: "0 of 6" } }) });
    sc.settle();
    assert.ok(!sc.state().backouts["p-test-b"].verified);
  });

  it("its fix, once reviewed, gets a try push of the failing jobs; green, it may land again", () => {
    const sc = backedOut();
    const told = sc.view().jobs.find((j) => j.purpose.key.startsWith("author:i-test-b:backout:"))!.purpose.key;
    const job = sc.complete(told, { report: fixed([sha("5")]) });
    sc.settle();
    sc.complete(`import:${job}`, { output: imported(sha("5"), "Bug 22 - Fix test_b, r=smaug.", ["a/test_b.js"], 22).map((c) => ({ ...c, revision: 100 })) });
    sc.settle();
    sc.complete(`msg:p-test-b:${sha("5")}`, { output: "m" });
    sc.settle();
    sc.complete(`lint:p-test-b:${sha("5")}`, { output: lintOk });
    sc.settle();
    sc.complete(`review:p-test-b:${job}`, { report: ok });
    const rw = sc.settle().find((k) => k.startsWith("rewrite-review:"))!;
    sc.complete(rw, { output: { mapping: { [sha("5")]: sha("6") } } });
    for (const k of sc.settle().filter((k) => k.startsWith("interdiff:"))) sc.complete(k, { output: { diff: "-a\n+b\n", method: "same-parent" } });
    sc.settle();
    assert.equal(sc.state().items["i-test-b"].state, "waiting for review");
    assert.match(sc.state().verifyAsked?.at(-1) ?? "", /^Verify D100 \(Bug 22 - Fix test_b, r=smaug\.\) after its backout/);
    sc.settle();
    const since = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("since:root:"));
    if (since) sc.complete(since.purpose.key, { output: { changes: [], removed: [] } });
    sc.settle();
    const plan = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("plan:verify:root:"))!.purpose.key;
    assert.match(String(sc.plan(plan).agent?.vars?.goal), /The user asked for this push: “Verify D100/);
    sc.complete(plan, { report: { pushes: [{ purpose: "rerun the failing job", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const dry = sc.settle().find((k) => k.startsWith("dry-run:"))!;
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    sc.add({ type: "try-finished", request: ID, push, result: "green", summary: "green" });
    sc.settle();
    assert.equal(sc.state().backouts["p-test-b"].verified, true);
    assert.equal(landingState(sc.state(), sc.state().patches["p-test-b"]).accepted, true, "it may land again");
  });

  it("a push whose only failures are another test's still clears the backout's fix", () => {
    const sc = backedOut();
    const told = sc.view().jobs.find((j) => j.purpose.key.startsWith("author:i-test-b:backout:"))!.purpose.key;
    const job = sc.complete(told, { report: fixed([sha("5")]) });
    sc.settle();
    sc.complete(`import:${job}`, { output: imported(sha("5"), "Bug 22 - Fix test_b, r=smaug.", ["a/test_b.js"], 22).map((c) => ({ ...c, revision: 100 })) });
    sc.settle();
    sc.complete(`msg:p-test-b:${sha("5")}`, { output: "m" });
    sc.settle();
    sc.complete(`lint:p-test-b:${sha("5")}`, { output: lintOk });
    sc.settle();
    sc.complete(`review:p-test-b:${job}`, { report: ok });
    const rw = sc.settle().find((k) => k.startsWith("rewrite-review:"))!;
    sc.complete(rw, { output: { mapping: { [sha("5")]: sha("6") } } });
    for (const k of sc.settle().filter((k) => k.startsWith("interdiff:"))) sc.complete(k, { output: { diff: "-a\n+b\n", method: "same-parent" } });
    sc.settle();
    assert.equal(sc.state().items["i-test-b"].state, "waiting for review");
    assert.match(sc.state().verifyAsked?.at(-1) ?? "", /^Verify D100 \(Bug 22 - Fix test_b, r=smaug\.\) after its backout/);
    sc.settle();
    const since = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("since:root:"));
    if (since) sc.complete(since.purpose.key, { output: { changes: [], removed: [] } });
    sc.settle();
    const plan = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("plan:verify:root:"))!.purpose.key;
    assert.match(String(sc.plan(plan).agent?.vars?.goal), /The user asked for this push: “Verify D100/);
    sc.complete(plan, { report: { pushes: [{ purpose: "rerun the failing job", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const dry = sc.settle().find((k) => k.startsWith("dry-run:"))!;
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "1 failure" });
    sc.settle();
    for (const k of sc.view().jobs.filter((j) => !j.end && j.purpose.key.startsWith("collect:")).map((j) => j.purpose.key)) sc.complete(k, { output: [] });
    sc.complete(`try-table:${push}:final`, { output: table([{ test: "z/test_z.js", config: "linux", result: "fail", failures: ["zap"], taskIds: ["T2"] }]) });
    sc.settle();
    sc.complete(`triage:${push}:final:v2`, { report: { cells: [{ test: "z/test_z.js", config: "linux", verdict: "still failing", evidence: "unrelated" }], feedback: [] } });
    sc.settle();
    assert.equal(sc.state().backouts["p-test-b"].verified, true);
    assert.equal(landingState(sc.state(), sc.state().patches["p-test-b"]).accepted, true, "it may land again");
  });
});

describe("4. a request pushed with a try push's commits", () => {
  it("gives its authors those commits to apply uncommitted, to run their tests as that push did", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    sc.add({ type: "config-set", request: ID, config: { tryWith: "164da8583219" } });
    investigating(sc, "i-test-a");
    assert.ok(!sc.view().byKey.has("author:i-test-a:initial"), "not before they're imported");
    sc.complete("try-with:164da8583219", { output: { branch: `${ID}-try-with`, shas: [sha("7")] } });
    sc.settle();
    assert.match(String(sc.plan("author:i-test-a:initial").agent?.vars?.failureSummary), new RegExp(`git diff origin/main ${ID}-try-with \\| git apply\\b`));
  });
});

describe("4. a fix for a failure only try shows", () => {
  it("is reported as a fix for the stack's try push, not as not reproduced", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    assert.throws(
      () => sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { state: "not reproduced", reproduction: { reproduced: true, where: "on try", before: "2 of 2 on win11" } }) }),
      (e: Error) => e instanceof InvalidReport && /report it as "fix verified locally"/.test(e.message),
    );
  });
});

describe("4. the worktree pool (worktreePool)", () => {
  it("makes an item's worktree only with a place in the pool, lists the idle ones, and removes one the loop picks, which comes back when its author does", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom"), group("kb", "b/test_b.js", "slow")]);
    let room = 1;
    const asked: string[] = [];
    sc.pool = { claim: (k) => (asked.push(k), room-- > 0), evicting: new Set() };
    investigating(sc, "i-test-a");
    sc.settle();
    sc.complete("prior-art:i-test-b", { output: { bugs: [] } });
    sc.settle();
    sc.complete("prior-art-verdict:i-test-b", { report: none });
    sc.settle();
    assert.ok(asked.includes("wt:i-test-b"), "it asked for a place");
    assert.ok(!sc.view().byKey.has("wt:i-test-b"), "none left: it waits");
    const name = `${ID}-i-test-a`;
    assert.deepEqual(itemWorktrees(sc.state(), sc.view(), config.worktreesDir).map((w) => [w.name, w.idle]), [[name, false]], "its author runs in it");
    // Its author asks you something: nothing runs in it until you answer.
    sc.complete("author:i-test-a:initial", { report: fixed([], { state: "blocked", summary: "which way?" }) });
    assert.equal(sc.state().items["i-test-a"].state, "blocked");
    assert.deepEqual(itemWorktrees(sc.state(), sc.view(), config.worktreesDir).map((w) => [w.name, w.idle]), [[name, true]]);
    sc.pool.evicting.add(name);
    assert.ok(sc.settle().includes(`remove:${name}`));
    sc.complete(`remove:${name}`, { output: { name, removed: true } });
    assert.deepEqual(itemWorktrees(sc.state(), sc.view(), config.worktreesDir), [], "gone from the pool");
    room = 1;
    assert.ok(sc.settle().includes("wt:i-test-b"), "the waiting item gets its place");
    // You answer test_a's author: its worktree comes back once there's a place for it.
    command(sc, { cmd: "continue", item: "i-test-a", text: "the first way" });
    sc.settle();
    assert.ok(asked.includes(`wt-restore:${name}`));
    assert.ok(!sc.view().jobs.some((j) => j.purpose.key.startsWith(`wt-restore:${name}:`)), "no place: it waits");
    room = 1;
    assert.ok(sc.settle().some((k) => k.startsWith(`wt-restore:${name}:`)));
  });
});

describe("4. an author that needs a build compiled locally", () => {
  it("gets its worktree back at the same path on a tree with that build, then is resumed; later restores keep that build", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    const builds: (string | undefined)[] = [];
    sc.pool = { claim: (_k, build) => (builds.push(build), true), evicting: new Set() };
    investigating(sc, "i-test-a");
    const name = `${ID}-i-test-a`;
    assert.throws(() => sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { state: "needs a build" }) }), /says which build/);
    const job = sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { state: "needs a build", build: "debug" }) });
    assert.equal(sc.state().items["i-test-a"].state, "investigating");
    assert.ok(sc.settle().includes(`remove:${name}:for:${job}`));
    sc.complete(`remove:${name}:for:${job}`, { output: { name, removed: true } });
    const restore = sc.settle().find((k) => k.startsWith(`wt-restore:${name}:`))!;
    assert.deepEqual(sc.plan(restore).cli?.args.slice(0, 4), ["create", name, "--build", "full"]);
    assert.equal(builds.at(-1), "full", "claimed as a debug tree");
    sc.complete(restore, { output: { name, path: `/wt/${name}` } });
    const resumed = sc.settle().find((k) => k.startsWith("author:i-test-a:build:"))!;
    assert.match(String(sc.plan(resumed).agent?.message), /now has a debug build compiled locally/);
    assert.deepEqual(itemWorktrees(sc.state(), sc.view(), config.worktreesDir).map((w) => [w.name, w.build]), [[name, "full"]]);
  });
  it("whose build fails gets its tree all the same, and is told to fix what doesn't compile", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    sc.pool = { claim: () => true, evicting: new Set() };
    investigating(sc, "i-test-a");
    const name = `${ID}-i-test-a`;
    const job = sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { state: "needs a build", build: "debug" }) });
    sc.settle();
    sc.complete(`remove:${name}:for:${job}`, { output: { name, removed: true } });
    const restore = sc.settle().find((k) => k.startsWith(`wt-restore:${name}:`))!;
    assert.equal(sc.plan(restore).cli?.args.at(-1), "--keep-failed-build");
    sc.complete(restore, { output: { name, path: `/wt/${name}`, buildFailed: "./mach build exited with 2" } });
    const resumed = sc.settle().find((k) => k.startsWith("author:i-test-a:build:"))!;
    assert.match(String(sc.plan(resumed).agent?.message), /but that build failed \(\.\/mach build exited with 2\): your commits may be what doesn't compile/);
    assert.ok(!sc.open().some((k) => k.startsWith("failed:")));
  });
  it("a restore that failed under an earlier key asks nothing once a later restore of that tree went through", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    sc.pool = { claim: () => true, evicting: new Set() };
    investigating(sc, "i-test-a");
    const name = `${ID}-i-test-a`;
    const job = sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { state: "needs a build", build: "debug" }) });
    sc.settle();
    const removal = sc.complete(`remove:${name}:for:${job}`, { output: { name, removed: true } });
    const restore = sc.settle().find((k) => k.startsWith(`wt-restore:${name}:`))!;
    // An earlier version's restore, which failed and asked you.
    sc.startJob({ purpose: { key: `wt-restore:${name}:${removal}:v2`, what: "worktree", item: "i-test-a" }, kind: "build", name: "worktree.ts create", cwd: "/repo", item: "i-test-a" } as never);
    const old = sc.complete(`wt-restore:${name}:${removal}:v2`, { exitCode: 1, error: "build failed" });
    sc.add({ type: "needs-user", request: ID, key: `failed:${old}`, action: "worktree.ts create failed twice", detail: "d", job: old, item: "i-test-a" });
    sc.complete(restore, { output: { name, path: `/wt/${name}` } });
    sc.settle();
    assert.ok(!sc.open().includes(`failed:${old}`));
  });
});

describe("4. the worktree pool: a retry", () => {
  it("of an author whose worktree the pool freed brings the worktree back first, then resumes it", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    sc.pool = { claim: () => true, evicting: new Set() };
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { error: "no result line (exit code 1)" });
    sc.settle();
    const job = sc.complete("author:i-test-a:initial", { error: "no result line (exit code 1)" });
    sc.settle();
    assert.ok(sc.open().includes(`failed:${job}`));
    const name = `${ID}-i-test-a`;
    sc.pool.evicting.add(name);
    assert.ok(sc.settle().includes(`remove:${name}`), "idle: the pool frees it");
    sc.complete(`remove:${name}`, { output: { name, removed: true } });
    command(sc, { cmd: "retry", job });
    assert.ok(!sc.open().includes(`failed:${job}`));
    const restore = sc.settle().find((k) => k.startsWith(`wt-restore:${name}:`))!;
    assert.ok(restore, "its worktree comes back first");
    sc.complete(restore, { output: { name, path: `/wt/${name}` } });
    const resumed = sc.settle().find((k) => k.startsWith("author:i-test-a:retry:"))!;
    assert.equal(sc.plan(resumed).agent?.resume, true);
  });
});

describe("4. the worktree pool: an item moved from another request", () => {
  it("counts the worktree its author's session runs in, made by that request, and removes it when the loop picks it", () => {
    const sc = new Scenario("burndown", { folder: "x" });
    sc.add({ type: "item-created", request: ID, item: "i-x", folder: "x", group: { message: "m", tests: ["x/test_x.js"], configs: [] } });
    const cwd = `${config.worktreesDir}/r-old-i-x`;
    sc.startJob({ purpose: { key: "author:i-x:initial", what: "author", item: "i-x", reason: "initial" }, kind: "agent", name: "investigate-and-fix", item: "i-x", cwd, agent: { sessionId: "s", resume: false, vars: { test: "x/test_x.js", worktree: cwd, notes: "/state/notes", failureSummary: "f", request: "r" } } });
    sc.complete("author:i-x:initial", { report: fixed([], { state: "blocked", summary: "which way?" }) });
    assert.deepEqual(itemWorktrees(sc.state(), sc.view(), config.worktreesDir).map((w) => [w.name, w.item, w.idle]), [["r-old-i-x", "i-x", true]]);
    sc.pool = { claim: () => true, evicting: new Set(["r-old-i-x"]) };
    assert.ok(sc.settle().includes("remove:r-old-i-x"));
    sc.complete("remove:r-old-i-x", { output: { name: "r-old-i-x", removed: true } });
    assert.deepEqual(itemWorktrees(sc.state(), sc.view(), config.worktreesDir), []);
  });
});

describe("4. a fix of a failure its author couldn't reproduce", () => {
  // Through import and lint to its critical review.
  const toReview = (sc: Scenario) => {
    assert.ok(sc.settle().some((k) => k.startsWith("import:")), "its commits are imported");
    sc.complete(keyOf(sc, "import:"), { output: [{ sha: sha("1"), title: "Bug XXXXXXX - Fix it, r=x.", bug: null, reviewers: ["x"], files: ["a/test_a.js"], insertions: 1, deletions: 0, testOnly: true }] });
    sc.settle();
    for (let round = 0; round < 3; round++) {
      for (const k of sc.view().jobs.filter((j) => !j.end && (j.purpose.what === "msg" || j.purpose.what === "lint")).map((j) => j.purpose.key)) sc.complete(k, { output: k.startsWith("msg:") ? "Bug XXXXXXX - Fix it, r=x.\n" : { ok: true, violations: [] } });
      sc.settle();
    }
    return sc.view().jobs.find((j) => j.purpose.what === "review" && !j.end)!.purpose.key;
  };
  const bugDraft = { product: "Core", component: "XPCOM", summary: "s", description: "d" };

  it("goes on to its critical review, which is told nobody reproduced it and drops it when its evidence doesn't hold it up", () => {
    for (const report of [fixed([sha("1")], { state: "not reproduced", reproduction: { reproduced: false }, bugDraft }), fixed([sha("1")], { reproduction: { reproduced: false }, bugDraft })]) {
      const sc = workList([group("ka", "a/test_a.js", "boom")]);
      investigating(sc, "i-test-a");
      sc.complete("author:i-test-a:initial", { report });
      assert.equal(sc.state().items["i-test-a"].state, "fix verified locally");
      assert.ok(!sc.open().some((k) => k.startsWith("failed:")), "nothing to ask you");
      const review = toReview(sc);
      assert.match(String(sc.plan(review).agent?.vars?.comments), /Nobody reproduced the failure, locally or on try[^]*verdict `drop`/);
      sc.complete(review, { report: { verdict: "drop", dropReason: "the log shows another crash", findings: [], feedback: [] } });
      sc.settle();
      assert.deepEqual([sc.state().items["i-test-a"].state, sc.state().items["i-test-a"].detail], ["left as-is", "dropped by its critical review: the log shows another crash"]);
    }
  });

  it("one its critical review accepts goes on to the stack", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { state: "not reproduced", reproduction: { reproduced: false }, bugDraft }) });
    sc.complete(toReview(sc), { report: ok });
    sc.settle();
    assert.equal(sc.state().items["i-test-a"].state, "reviewed");
  });

  it("only a fix nobody reproduced can be dropped: otherwise the reason goes back to its author as a must-fix", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { reproduction: { reproduced: true, before: "3/10" }, bugDraft }) });
    const review = toReview(sc);
    assert.doesNotMatch(String(sc.plan(review).agent?.vars?.comments), /verdict `drop`/);
    sc.complete(review, { report: { verdict: "drop", dropReason: "no", findings: [], feedback: [] } });
    const [back] = sc.settle();
    assert.match(String(sc.plan(back).agent?.message), /\[must-fix\] no/);
  });

  it("with nothing to change, the item closes with what its author found, asking you nothing", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: fixed([], { state: "not reproduced", summary: "a victim of the GPU process crash", reproduction: { reproduced: false } }) });
    assert.deepEqual([sc.state().items["i-test-a"].state, sc.state().items["i-test-a"].detail], ["left as-is", "a victim of the GPU process crash"]);
    assert.deepEqual(sc.open().filter((k) => k.startsWith("failed:")), []);
  });
});

describe("10. an answer after submission adding a commit", () => {
  it("doesn't put the new commit on a bug of its own when the first is on one", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "fix the race too" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-7";
    sc.startJob(plan);
    const draft = { product: "Firefox", component: "General", bugType: "defect", summary: "s", description: "d" };
    assert.throws(() => sc.complete("author:i-test-a:continue:c-7", { report: fixed([sha("f"), sha("7")], { bugDrafts: [{ commits: [sha("7")], draft }] }) }), (e: Error) => e instanceof InvalidReport && /first commit is on Bug 999/.test(e.message));
  });

  it("puts a commit that's a fix of its own, as you asked, on a bug of its own when its draft says why", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "and fail fast, in a new bug" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-7";
    sc.startJob(plan);
    const draft = { product: "Firefox", component: "General", bugType: "defect", summary: "s", description: "d" };
    sc.complete("author:i-test-a:continue:c-7", { report: fixed([sha("f"), sha("7")], { bugDrafts: [{ commits: [sha("7")], draft, separateBecause: "You asked for it in a new bug: it changes the harness, not this test." }] }) });
  });

  it("ignores a bug draft its author carried over from an earlier report, naming none of its commits", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "is the backout yours?" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-7";
    sc.startJob(plan);
    const draft = { product: "Firefox", component: "General", bugType: "defect", summary: "s", description: "d" };
    sc.complete("author:i-test-a:continue:c-7", { report: fixed([sha("f")], { bugDrafts: [{ commits: [sha("0")], draft }] }) });
  });

  it("isn't sent back to its author for the commit's reviewer, which the stack's replaces once submitted", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "backout", { message: "is the backout yours?" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:backout:c-8";
    sc.startJob(plan);
    sc.complete("author:i-test-a:backout:c-8", { report: fixed([sha("8")]) });
    sc.settle();
    const job = sc.view().byKey.get("author:i-test-a:backout:c-8")!.at(-1)!.job;
    sc.complete(`import:${job}`, { output: imported(sha("8"), "Bug 999 - Fix, r=gone.", ["a/test_a.js"], 999) });
    sc.settle();
    sc.complete(`msg:p-test-a:${sha("8")}`, { output: "Bug 999 - Fix, r=gone.\n" });
    sc.settle();
    sc.complete(`lint:p-test-a:${sha("8")}`, { output: { ok: false, violations: [{ rule: "unknownReviewer", line: 1, text: "Phabricator has no user or group gone" }] } });
    assert.ok(!sc.settle().some((k) => k.startsWith("author:i-test-a:lint:")));
  });

  it("puts the new commit on top of the stack, for you to submit, before any try push of it is planned", () => {
    const early: string[] = [];
    const sc = backedOutAndAsked(early);
    assert.deepEqual(early, []);
    assert.ok(sc.view().jobs.some((j) => j.purpose.key.startsWith("plan:verify:")), "planned once it's on the stack");
    // Its bug filed since: the flag says it with its number.
    const p = sc.state().patches["p-test-b-2"];
    sc.add({ type: "patch", request: ID, patch: p.id, item: p.item!, sha: p.sha, worktree: p.worktree, title: "Bug 24 - Fix the product race, r=smaug.", bug: 24 });
    sc.settle();
    assert.match(sc.state().needsUser.find((n) => n.key.startsWith("submit-new:root:"))!.detail, /^Bug 24 - Fix the product race: on top of the stack/);
    assert.ok(sc.state().stacks.root.order.includes("p-test-b-2"), String(sc.state().stacks.root.order));
    assert.ok(sc.state().needsUser.some((n) => n.key.startsWith("submit-new:root:")));
  });
});

describe("9. a try push of a submitted stack", () => {
  it("you ask for doesn't wait for a work item that only waits for your answer: its patches go as the stack has them", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    const sent = sc.state().patches["p-test-a"].sha;
    // Its author's next answer, waiting for yours.
    const author = sc.view().jobs.findLast((j) => j.purpose.what === "author" && j.purpose.item === "i-test-a")!.job;
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "fix verified locally" });
    sc.add({ type: "needs-user", request: ID, key: `question:${author}`, action: "Its author asks you", detail: "Land as is?", item: "i-test-a", job: author });
    command(sc, { cmd: "verify-stack", reason: "the harness change, across browser-chrome" });
    const sinceKey = sc.settle().find((k) => k.startsWith("since:root:"));
    assert.ok(sinceKey, "planned");
    sc.complete(sinceKey, { output: { changes: [], removed: [] } });
    const after = sc.settle();
    assert.equal(sc.state().items["i-test-a"].state, "fix verified locally", "still waiting for your answer");
    const planKey = after.find((k) => k.startsWith("plan:verify:root:"))!;
    const failures = JSON.parse(sc.plan(planKey).files!.find((f) => f.path.includes("failures-root"))!.content) as { patch?: string }[];
    assert.ok(failures.some((f) => f.patch === "p-test-a"), "with its patch");
    assert.equal(sc.state().patches["p-test-a"].sha, sent);
  });

  it("you ask for doesn't wait for your approval of a try push a work item's author asked for", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "push it" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-9";
    sc.startJob(plan);
    sc.complete("author:i-test-a:continue:c-9", { report: fixed([sha("9")], { tryRequest: "test_a.js on linux debug", tryCommits: [sha("8")] }) });
    sc.settle();
    sc.complete("wt:asked", { output: { name: `${ID}-asked`, path: `/wt/${ID}-asked`, branch: `${ID}-asked` } });
    const keys = sc.settle();
    sc.complete(keys.find((k) => k.startsWith("try-branch:asked:"))!, { output: { branch: "b", head: sha("7") } });
    sc.complete(sc.settle().find((k) => k.startsWith("plan:asked:"))!, { report: { pushes: [{ purpose: "p", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    sc.complete(sc.settle().find((k) => k.startsWith("dry-run:"))!, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.settle();
    assert.ok(sc.open().some((k) => k.startsWith("approve-push:test-a-ask-")), "its author's push waits for you");
    command(sc, { cmd: "verify-stack", reason: "the amended patch" });
    assert.ok(sc.settle().some((k) => k.startsWith("since:root:")), "yours is planned");
  });

  it("is planned when you ask, once, without the step going back", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    command(sc, { cmd: "verify-stack", reason: "after the review fixes" });
    // What changed since the stack's last push comes first.
    const sinceKey = sc.settle().find((k) => k.startsWith("since:root:"))!;
    sc.complete(sinceKey, { output: { changes: [], removed: [] } });
    const planKey = sc.settle().find((k) => k.startsWith("plan:verify:root:"))!;
    assert.match(planKey, /:ask1$/);
    assert.match(String(sc.plan(planKey).agent?.vars?.goal), /The user asked for this push: “after the review fixes”/);
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const dry = sc.settle().find((k) => k.startsWith("dry-run:"))!;
    const push = sc.purpose(dry).push!;
    assert.match(push, /^root-ask1-/);
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.settle();
    assert.ok(sc.open().includes(`approve-push:${push}`), "not withdrawn for being past verification");
    assert.equal(sc.state().step, "review comments");
    // Asked to revise, its planner revises it: that's not declining the ask.
    sc.add({ type: "try-declined", request: ID, push, text: "add mac", replan: true });
    const rev = sc.settle().find((k) => k.startsWith(`${planKey}:revise:`));
    assert.ok(rev, "revised");
    sc.complete(rev!, { report: { pushes: [{ purpose: "verify with mac", tryArgs: ["fuzzy", "-q", "mac"], rebuild: 5 }], answer: "added mac", feedback: [] } });
    const dry2 = sc.settle().find((k) => k.startsWith("dry-run:"))!;
    const v1 = sc.purpose(dry2).push!;
    sc.complete(dry2, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [], warnings: [] } });
    sc.settle();
    assert.ok(sc.open().includes(`approve-push:${v1}`));
    sc.add({ type: "user-done", request: ID, key: `approve-push:${v1}` });
    assert.ok(sc.settle().includes(`push:${v1}`));
    assert.deepEqual(Object.values(sc.state().items).map((i) => i.state), ["waiting for review", "waiting for review"], "its groups stay where their review is");
    sc.add({ type: "try-pushed", request: ID, push: v1, rev: "fed", url: "u" });
    sc.add({ type: "try-finished", request: ID, push: v1, result: "green", summary: "green" });
    sc.settle();
    assert.equal(sc.state().step, "review comments");
    assert.equal(sc.view().jobs.filter((j) => j.purpose.what === "plan-pushes" && j.purpose.key.includes(":ask")).length, 2, "that ask is answered: its plan and its revision");
  });

  it("an author pointing a push's failure at a change it made since for your message makes that change wait for try", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    sc.add({ type: "try-planned", request: ID, push: "root-abcd-1", purpose: "p", command: ["./mach", "try"], taskCount: 1 });
    sc.add({ type: "try-pushed", request: ID, push: "root-abcd-1", rev: "fed", url: "u" });
    sc.add({ type: "try-finished", request: ID, push: "root-abcd-1", result: "failures", summary: "1 failure" });
    sc.now += 60_000;
    const run = (reason: string, key: string, commits: string[]) => {
      const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", reason, { message: "m" }, "investigating");
      assert.ok(plan && plan !== "busy");
      plan.purpose.key = key;
      sc.startJob(plan);
      sc.complete(key, { report: fixed(commits) });
      sc.settle();
      sc.now += 60_000;
    };
    run("continue", "author:i-test-a:continue:c-1", [sha("9")]);
    assert.equal(sc.state().tryNeeded["p-test-a"], undefined, "your message isn't a try failure");
    run("try", "author:i-test-a:try:root-abcd-1", [sha("9")]);
    assert.equal(sc.state().tryNeeded["p-test-a"]?.verified, undefined);
    assert.ok(sc.state().tryNeeded["p-test-a"]);
  });

  it("an author answering a push's failure with its commits unchanged asks for no new push", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    const initial = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("author:i-test-a:") && j.end)!;
    const commits = commitsOf(initial.name, sc.reports.get(initial.job));
    sc.add({ type: "try-planned", request: ID, push: "root-abcd-1", purpose: "p", command: ["./mach", "try"], taskCount: 1 });
    sc.add({ type: "try-pushed", request: ID, push: "root-abcd-1", rev: "fed", url: "u" });
    sc.add({ type: "try-finished", request: ID, push: "root-abcd-1", result: "failures", summary: "1 failure" });
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "try", { message: "fix it" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:try:root-abcd-1";
    sc.startJob(plan);
    sc.complete(plan.purpose.key, { report: fixed(commits) });
    sc.settle();
    assert.equal(sc.state().tryNeeded["p-test-a"], undefined);
  });

  // A fix for what a push past verification found, reviewed and back for review: its verification push being planned.
  const verifying = () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    sc.add({ type: "try-planned", request: ID, push: "root-abcd-1", purpose: "p", command: ["./mach", "try"], taskCount: 1 });
    sc.add({ type: "try-pushed", request: ID, push: "root-abcd-1", rev: "fed", url: "u" });
    sc.add({ type: "try-finished", request: ID, push: "root-abcd-1", result: "failures", summary: "1 failure" });
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "try", { message: "fix it" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:try:root-abcd-1";
    sc.startJob(plan);
    sc.complete(plan.purpose.key, { report: fixed([sha("9")]) });
    sc.settle();
    assert.deepEqual(sc.state().verifyAsked ?? [], [], "not before it's reviewed and back for review");
    assert.equal(landingState(sc.state(), sc.state().patches["p-test-a"]).accepted, false, "it lands once green on try");
    const job = sc.view().byKey.get(plan.purpose.key)![0].job;
    sc.complete(`import:${job}`, { output: imported(sha("9"), "Bug 999 - Fix a, r=smaug.", ["a/test_a.js"], 999).map((c) => ({ ...c, revision: 101 })) });
    for (let i = 0; i < 6; i++) {
      for (const k of sc.settle()) {
        if (k.startsWith("msg:")) sc.complete(k, { output: "m" });
        else if (k.startsWith("lint:")) sc.complete(k, { output: lintOk });
        else if (k.startsWith("review:")) sc.complete(k, { report: ok });
        else if (k.startsWith("rewrite-review:")) sc.complete(k, { output: { mapping: { [sha("9")]: sha("8") } } });
        else if (k.startsWith("interdiff:")) sc.complete(k, { output: { diff: "-a\n+b\n", method: "same-parent" } });
        else if (k.startsWith("test-plan:")) sc.complete(k, { report: { testPlan: "- Ran it.", feedback: [] } });
      }
    }
    assert.equal(sc.state().items["i-test-a"].state, "waiting for review");
    assert.match(sc.state().verifyAsked?.at(-1) ?? "", /^Verify the fix of D101 for what try push fed found broken by it/);
    for (const j of sc.view().jobs.filter((j) => !j.end && j.purpose.key.startsWith("test-plan:"))) sc.complete(j.purpose.key, { report: { testPlan: "- Ran it.", feedback: [] } });
    // A new failure that push found, being investigated, doesn't hold the push up.
    sc.add({ type: "item-created", request: ID, item: "i-test-c", folder: "a", group: { message: "crash", tests: ["a/test_c.js"], configs: [] } });
    sc.add({ type: "item-state", request: ID, item: "i-test-c", state: "investigating" });
    sc.settle();
    const since = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("since:root:"));
    if (since) sc.complete(since.purpose.key, { output: { changes: [], removed: [] } });
    const started = sc.settle();
    const planKey = started.find((k) => k.startsWith("plan:verify:root:"))!;
    assert.ok(planKey, `${String(started)} | open: ${sc.view().jobs.filter((j) => !j.end).map((j) => j.purpose.key)}`);
    assert.match(String(sc.plan(planKey).agent?.vars?.goal), /Verify the fix of D101/);
    return { sc, planKey };
  };

  it("a later ask's plan withdraws an earlier ask's push still waiting for you: it carries what that one asked", () => {
    const { sc, planKey } = verifying();
    sc.complete(planKey, { report: { pushes: [{ purpose: "the failing jobs", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const dry = sc.settle().find((k) => k.startsWith("dry-run:"))!;
    const first = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [sc.state().patches["p-test-a"].sha], warnings: [] } });
    sc.settle();
    assert.ok(sc.open().includes(`approve-push:${first}`));
    command(sc, { cmd: "verify-stack", reason: "and check the backout job too" });
    for (const k of sc.settle().filter((k) => k.startsWith("since:"))) sc.complete(k, { output: { changes: [], removed: [] } });
    const again = [...sc.settle(), ...sc.view().jobs.filter((j) => !j.end).map((j) => j.purpose.key)].find((k) => k.startsWith("plan:verify:root:") && k !== planKey)!;
    assert.ok(again);
    assert.match(String(sc.plan(again).agent?.vars?.goal), /Verify the fix of D101[^]*and check the backout job too/, "it carries the earlier ask");
    sc.complete(again, { report: { pushes: [{ purpose: "both", tryArgs: ["fuzzy", "-q", "x", "-q", "y"], rebuild: 5 }], feedback: [] } });
    const dry2 = sc.settle().find((k) => k.startsWith("dry-run:"))!;
    sc.complete(dry2, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 7, tasks: [], tryTaskConfig: {}, commits: [sc.state().patches["p-test-a"].sha], warnings: [] } });
    sc.settle();
    assert.ok(sc.open().includes(`approve-push:${sc.purpose(dry2).push}`));
    assert.ok(!sc.open().includes(`approve-push:${first}`));
    assert.match(String(sc.state().pushes[first].declined), /carries what it asked/);
  });

  it("a fix whose verification push you decline may land without it", () => {
    const { sc, planKey } = verifying();
    sc.complete(planKey, { report: { pushes: [{ purpose: "the failing jobs", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const dry = sc.settle().find((k) => k.startsWith("dry-run:"))!;
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [sc.state().patches["p-test-a"].sha], warnings: [] } });
    sc.settle();
    assert.equal(sc.state().tryNeeded["p-test-a"].verified, undefined);
    sc.add({ type: "try-declined", request: ID, push, text: "that change is being undone" });
    sc.settle();
    assert.equal(sc.state().tryNeeded["p-test-a"].verified, true);
  });

  it("a fix no push can verify (nothing in the stack fixes what the push found) comes to you; dismissed, it may land", () => {
    const { sc, planKey } = verifying();
    sc.complete(planKey, { report: { pushes: [], regressions: [{ failure: "test_a.js timed out", causedBy: "p-test-a", status: "not fixed", how: "Nothing since fixes the timeout." }], feedback: [] } });
    sc.settle();
    const flag = sc.state().needsUser.find((n) => n.key.startsWith("try-waive:p-test-a:"))!;
    assert.equal(flag.action, "No try push will verify D101: nothing in the stack fixes what try push fed found");
    assert.match(flag.detail, /Dismiss to let it land without one, or tell its author\. Nothing since fixes the timeout\./);
    command(sc, { cmd: "dismiss", key: flag.key });
    sc.settle();
    assert.equal(sc.state().tryNeeded["p-test-a"].verified, true);
  });

  it("an author's fix for what a push past verification found broken by it goes to try again once back for review", () => {
    const { sc, planKey } = verifying();
    const pushOf = (key: string, commits: string[], rev: string) => {
      sc.complete(key, { report: { pushes: [{ purpose: "the failing jobs", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
      const dry = sc.settle().find((k) => k.startsWith("dry-run:"))!;
      const push = sc.purpose(dry).push!;
      sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits, warnings: [] } });
      sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
      sc.now += 60_000;
      sc.add({ type: "try-pushed", request: ID, push, rev, url: "u" });
      sc.add({ type: "try-finished", request: ID, push, result: "green", summary: "green" });
      return sc.settle();
    };
    // Green, but without the fix (planned before it was in the stack): asked again.
    const next = pushOf(planKey, [], "abc");
    assert.ok(!sc.state().tryNeeded["p-test-a"].verified);
    assert.match(sc.state().verifyAsked?.at(-1) ?? "", /didn't carry the fix: this one must\.$/);
    for (const k of next.filter((k) => k.startsWith("since:"))) sc.complete(k, { output: { changes: [], removed: [] } });
    const again = [...next, ...sc.settle()].find((k) => k.startsWith("plan:verify:root:") && k !== planKey)!;
    assert.ok(again, String(next));
    // It carries the fix as the stack has it now.
    pushOf(again, [sc.state().patches["p-test-a"].sha], "abd");
    assert.equal(sc.state().tryNeeded["p-test-a"].verified, true);
    assert.equal(landingState(sc.state(), sc.state().patches["p-test-a"]).accepted, sc.state().patches["p-test-a"].review!.reviewers.every((r) => r.status === "accepted"));
  });

  it("a new patch on top of a submitted stack, changed after your comment, is put in the stack again", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    sc.add({ type: "item-created", request: ID, item: "i-test-c", folder: "a", group: { message: "crash", tests: ["a/test_c.js"], configs: [] } });
    investigating(sc, "i-test-c");
    reviewed(sc, "i-test-c", sha("3"), "a/test_c.js", { title: "Bug 33 - Fix test_c, r=smaug.", bug: 33 });
    const first = sc.view().jobs.find((j) => j.purpose.key.startsWith("append:root:"))!.purpose.key;
    sc.complete(first, { output: { mapping: { [sha("3")]: sha("9") } } });
    sc.settle();
    assert.equal(sc.state().patches["p-test-c"].sha, sha("9"));
    // Your comment on it, answered with an amended commit.
    command(sc, { cmd: "comment-fix", patch: "p-test-c", text: "reword it" });
    const answer = sc.view().jobs.find((j) => j.purpose.key.startsWith("author:i-test-c:comment:"))?.purpose.key;
    assert.ok(answer);
    const job = sc.complete(answer!, { report: fixed([sha("a")]) });
    sc.settle();
    sc.complete(`import:${job}`, { output: imported(sha("a"), "Bug 33 - Fix test_c better, r=smaug.", ["a/test_c.js"], 33) });
    for (let i = 0; i < 4; i++)
      for (const k of sc.settle()) {
        if (k.startsWith("msg:")) sc.complete(k, { output: "m" });
        else if (k.startsWith("lint:")) sc.complete(k, { output: lintOk });
        else if (k.startsWith("review:")) sc.complete(k, { report: ok });
      }
    const again = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("append:root:"))!;
    assert.notEqual(again.purpose.key, first, "the stack is rewritten with its new commit");
    assert.ok(sc.plan(again.purpose.key).cli!.args.join(" ").includes(sha("a")));
    sc.complete(again.purpose.key, { output: { mapping: { [sha("a")]: sha("b") } } });
    sc.settle();
    assert.equal(sc.state().patches["p-test-c"].sha, sha("b"));
    assert.equal(sc.view().jobs.filter((j) => j.purpose.key.startsWith("append:root:")).length, 2, "once");
  });

  it("a patch you gave a bug keeps it in its title when its author's commit, changed since, says another", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    sc.add({ type: "item-created", request: ID, item: "i-test-c", folder: "a", group: { message: "crash", tests: ["a/test_c.js"], configs: [] } });
    investigating(sc, "i-test-c");
    reviewed(sc, "i-test-c", sha("3"), "a/test_c.js", { title: "Bug 33 - Fix test_c, r=smaug.", bug: 33 });
    sc.complete(sc.view().jobs.find((j) => j.purpose.key.startsWith("append:root:"))!.purpose.key, { output: { mapping: { [sha("3")]: sha("9") } } });
    sc.settle();
    command(sc, { cmd: "set-bug", patch: "p-test-c", bug: 77 });
    command(sc, { cmd: "comment-fix", patch: "p-test-c", text: "reword it" });
    const answer = sc.view().jobs.find((j) => j.purpose.key.startsWith("author:i-test-c:comment:"))!.purpose.key;
    const job = sc.complete(answer, { report: fixed([sha("a")]) });
    sc.settle();
    sc.complete(`import:${job}`, { output: imported(sha("a"), "Bug 33 - Fix test_c better, r=smaug.", ["a/test_c.js"], 33) });
    assert.equal(sc.state().patches["p-test-c"].title, "Bug 77 - Fix test_c better, r=smaug.");
    assert.equal(sc.state().patches["p-test-c"].bug, 77);
  });

  it("new patches wait to be put in a submitted stack while one of its items has a new commit, still in review, under one in the stack", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    sc.add({ type: "item-created", request: ID, item: "i-test-c", folder: "a", group: { message: "crash", tests: ["a/test_c.js"], configs: [] } });
    investigating(sc, "i-test-c");
    reviewed(sc, "i-test-c", sha("3"), "a/test_c.js", { title: "Bug 33 - Fix test_c, r=smaug.", bug: 33 });
    sc.complete(sc.view().jobs.find((j) => j.purpose.key.startsWith("append:root:"))!.purpose.key, { output: { mapping: { [sha("3")]: sha("9") } } });
    sc.settle();
    // Your comment on it, answered with a new commit under its amended one: built on it, the amended one is in review.
    command(sc, { cmd: "comment-fix", patch: "p-test-c", text: "split it" });
    const answer = sc.view().jobs.find((j) => j.purpose.key.startsWith("author:i-test-c:comment:"))!.purpose.key;
    const job = sc.complete(answer, { report: fixed([sha("n"), sha("a")]) });
    sc.settle();
    sc.complete(`import:${job}`, { output: [...imported(sha("n"), "Bug 33 - Prepare test_c, r=smaug.", ["a/head.js"], 33), ...imported(sha("a"), "Bug 33 - Fix test_c, r=smaug.", ["a/test_c.js"], 33)] });
    const done = (k: string, reviews: boolean) => {
      if (k.startsWith("msg:")) sc.complete(k, { output: "m" });
      else if (k.startsWith("lint:")) sc.complete(k, { output: lintOk });
      else if (reviews && k.startsWith("review:")) sc.complete(k, { report: ok });
      else if (k.startsWith("review-new:")) sc.complete(k, { report: noStackFindings });
    };
    for (let i = 0; i < 4; i++) for (const k of sc.settle()) done(k, false);
    assert.ok(sc.view().jobs.some((j) => j.purpose.key.startsWith("review:p-test-c") && !j.end), "in review");
    const appends = () => sc.view().jobs.filter((j) => j.purpose.key.startsWith("append:root:")).length;
    const before = appends();
    // Another item's new patch: not put in the stack with test_c's amended commit and without the one under it.
    sc.add({ type: "item-created", request: ID, item: "i-test-d", folder: "a", group: { message: "hang", tests: ["a/test_d.js"], configs: [] } });
    investigating(sc, "i-test-d");
    reviewed(sc, "i-test-d", sha("4"), "a/test_d.js", { title: "Bug 44 - Fix test_d, r=smaug.", bug: 44 });
    assert.equal(appends(), before);
    // test_c's review done: both go in, its new commit under its amended one.
    for (let i = 0; i < 4; i++) for (const k of [...sc.settle(), ...sc.view().jobs.filter((j) => !j.end && j.purpose.key.startsWith("review:")).map((j) => j.purpose.key)]) done(k, true);
    const again = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("append:root:"))!;
    assert.equal(appends(), before + 1);
    const order = sc.plan(again.purpose.key).cli!.args.at(sc.plan(again.purpose.key).cli!.args.indexOf("--order") + 1)!.split(",");
    assert.ok(order.indexOf(sha("n")) >= 0 && order.indexOf(sha("n")) < order.indexOf(sha("a")) && order.includes(sha("4")), String(order));
  });

  it("new patches on top of a submitted stack: a conflict goes to resolve-conflict, and one flag asks to submit them all", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    const st = sc.state().stacks.root;
    // A first new patch, added.
    sc.add({ type: "item-created", request: ID, item: "i-test-c", folder: "a", group: { message: "crash", tests: ["a/test_c.js"], configs: [] } });
    investigating(sc, "i-test-c");
    reviewed(sc, "i-test-c", sha("3"), "a/test_c.js", { title: "Bug 33 - Fix test_c, r=smaug.", bug: 33 });
    const first = sc.view().jobs.find((j) => j.purpose.key.startsWith("append:root:"))!.purpose.key;
    assert.match(first, /:v5$/);
    assert.ok(sc.plan(first).cli!.args.includes("--leave-conflict"));
    sc.complete(first, { output: { mapping: { [sha("3")]: sha("9") } } });
    sc.settle();
    // A second one, conflicting with it.
    sc.add({ type: "item-created", request: ID, item: "i-test-d", folder: "a", group: { message: "hang", tests: ["a/test_d.js"], configs: [] } });
    investigating(sc, "i-test-d");
    reviewed(sc, "i-test-d", sha("4"), "a/test_d.js", { title: "Bug 44 - Fix test_d, r=smaug.", bug: 44 });
    const second = sc.view().jobs.findLast((j) => j.purpose.key.startsWith("append:root:"))!.purpose.key;
    assert.notEqual(second, first);
    sc.complete(second, { output: { mapping: {}, conflict: { sha: sha("4"), files: ["a/head.js"] }, conflictLeft: true } });
    const resolve = sc.settle().find((k) => k.startsWith("resolve:root:append-"))!;
    assert.ok(resolve, "to resolve-conflict, not to you");
    sc.complete(resolve, { report: { state: "resolved", commit: sha("5"), explanation: "kept both helpers", feedback: [] } });
    const again = sc.settle().find((k) => k === `${second}:resolved`)!;
    assert.ok(again);
    sc.complete(again, { output: { mapping: { [sha("5")]: sha("6") } } });
    sc.settle();
    assert.deepEqual(sc.state().stacks.root.order, [...st.order, "p-test-c", "p-test-d"]);
    const flags = sc.state().needsUser.filter((n) => n.key.startsWith("submit-new:root:"));
    assert.deepEqual(flags.map((n) => n.action), ["Submit 2 new patches"]);
    // An earlier attempt's conflict, once nothing is left to add, asks nothing.
    sc.add({ type: "needs-user", request: ID, key: "failed:j-old", action: "Conflict while adding new patches on top of the stack", detail: "d", job: "j-old", stack: "root" });
    sc.settle();
    assert.ok(!sc.open().includes("failed:j-old"));
  });

  it("a new patch on top of a submitted stack whose item left the request leaves the stack, and its submit flag with it", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    const st = sc.state().stacks.root;
    sc.add({ type: "item-created", request: ID, item: "i-test-c", folder: "a", group: { message: "crash", tests: ["a/test_c.js"], configs: [] } });
    investigating(sc, "i-test-c");
    reviewed(sc, "i-test-c", sha("3"), "a/test_c.js", { title: "Bug 33 - Fix test_c, r=smaug.", bug: 33 });
    sc.complete(sc.view().jobs.find((j) => j.purpose.key.startsWith("append:root:"))!.purpose.key, { output: { mapping: { [sha("3")]: sha("9") } } });
    sc.settle();
    assert.ok(sc.open().some((k) => k.startsWith("submit-new:root:")));
    // Split off to a request of its own.
    sc.add({ type: "item-state", request: ID, item: "i-test-c", state: "taken over", detail: "moved to r-x" });
    const left = sc.settle().find((k) => k.startsWith("left:root:"))!;
    const args = sc.plan(left).cli!.args;
    assert.equal(args[args.indexOf("--order") + 1], st.order.map((pid) => sc.state().patches[pid].sha).join(","));
    sc.complete(left, { output: { mapping: {} } });
    sc.settle();
    assert.deepEqual(sc.state().stacks.root.order, st.order);
    assert.ok(!sc.open().some((k) => k.startsWith("submit-new:")), "nothing new left to submit");
  });

  it("a stack you submitted part of before the submit step loses the unsent patch of an item you closed", () => {
    const sc = stacked();
    assert.equal(sc.state().step, "verify on try");
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...a } = sc.state().patches["p-test-a"];
    sc.add({ type: "patch", request: ID, patch: id, ...a, revision: 101 });
    sc.add({ type: "item-state", request: ID, item: "i-test-b", state: "handed back" });
    const left = sc.settle().find((k) => k.startsWith("left:root:"))!;
    assert.ok(left, "taken out of the stack");
    const args = sc.plan(left).cli!.args;
    assert.equal(args[args.indexOf("--order") + 1], sc.state().patches["p-test-a"].sha);
  });

  it("a new patch on top of a submitted stack that another patch of it already covers goes back to its author", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    sc.add({ type: "item-created", request: ID, item: "i-test-c", folder: "a", group: { message: "crash", tests: ["a/test_c.js"], configs: [] } });
    investigating(sc, "i-test-c");
    reviewed(sc, "i-test-c", sha("3"), "a/test_c.js", { title: "Bug 33 - Fix test_c, r=smaug.", bug: 33 });
    const append = sc.view().jobs.find((j) => j.purpose.key.startsWith("append:root:"))!.purpose.key;
    sc.complete(append, { output: { mapping: {}, conflict: { sha: sha("3"), files: ["a/head.js"] }, conflictLeft: true } });
    const resolve = sc.settle().find((k) => k.startsWith("resolve:root:append-"))!;
    const job = sc.complete(resolve, { report: { state: "already fixed", explanation: "D100 makes the same change", feedback: [] } });
    sc.complete(sc.settle().find((k) => k === `abort:${job}`)!, { output: "" });
    const started = sc.settle();
    assert.ok(started.includes(`author:i-test-c:covered:${job}`), String(started));
    assert.ok(!sc.open().some((k) => k.startsWith("failed:")), "nothing asked of you");
  });

  it("a new patch on top of a submitted stack is reviewed with it first: one doing what the stack does already goes back to its author before any rewrite", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    sc.add({ type: "item-created", request: ID, item: "i-test-c", folder: "a", group: { message: "crash", tests: ["a/test_c.js"], configs: [] } });
    investigating(sc, "i-test-c");
    reviewed(sc, "i-test-c", sha("3"), "a/test_c.js", { title: "Bug 33 - Fix test_c, r=smaug.", bug: 33, newReviewLeft: true });
    const review = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("review-new:root:"))!.purpose.key;
    assert.equal(sc.plan(review).agent?.vars?.shas, sha("3"));
    assert.ok(!sc.view().jobs.some((j) => j.purpose.key.startsWith("append:")), "not on the stack before its review");
    const job = sc.complete(review, { report: { ...noStackFindings, findings: [{ patch: sha("3"), severity: "must-fix", text: `${sha("1").slice(0, 12)} makes the same change` }] } });
    const started = sc.settle();
    assert.ok(started.includes(`author:i-test-c:stack-review:${job}`), String(started));
    assert.ok(!started.some((k) => k.startsWith("append:")));
  });

  it("a fix made after submission goes on top of the stack once reviewed, for you to submit, without the step going back", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    sc.add({ type: "item-created", request: ID, item: "i-test-c", folder: "a", group: { message: "crash", tests: ["a/test_c.js"], configs: [] } });
    investigating(sc, "i-test-c");
    reviewed(sc, "i-test-c", sha("3"), "a/test_c.js", { title: "Bug 33 - Fix test_c, r=smaug.", bug: 33 });
    assert.equal(sc.state().step, "review comments");
    const st = sc.state().stacks.root;
    const append = sc.view().jobs.find((j) => j.purpose.key.startsWith("append:root:"))!;
    const args = sc.plan(append.purpose.key).cli!.args;
    assert.equal(args[args.indexOf("--order") + 1], [...st.order.map((pid) => sc.state().patches[pid].sha), sha("3")].join(","));
    assert.ok(args.includes("--edits"), "the submitted patches keep their Differential Revision lines");
    sc.complete(append.purpose.key, { output: { mapping: { [sha("3")]: sha("9") } } });
    sc.settle();
    assert.deepEqual(sc.state().stacks.root.order, [...st.order, "p-test-c"]);
    assert.equal(sc.state().items["i-test-c"].state, "in stack");
    const flag = sc.state().needsUser.find((n) => n.key.startsWith("submit-new:root:"))!;
    assert.equal(flag.action, "Submit 1 new patch");
    assert.equal(sc.view().jobs.filter((j) => j.purpose.key.startsWith("append:")).length, 1, "added once");
    // You submit it: its revision is found, and it waits for review like the others.
    sc.add({ type: "submit-copied", request: ID, stack: "root" });
    sc.settle();
    const imp = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("import-submit:root:"))!.purpose.key;
    sc.complete(imp, {
      output: [
        { ...imported(sha("e"), "Bug 22 - Fix test_b, r=smaug.", [], 22)[0], revision: 100 },
        { ...imported(sha("f"), "Bug 999 - Fix a, r=smaug.", [], 999)[0], revision: 101 },
        { ...imported(sha("9"), "Bug 33 - Fix test_c, r=smaug.", [], 33)[0], revision: 102 },
      ],
    });
    sc.settle();
    assert.equal(sc.state().patches["p-test-c"].revision, 102);
    assert.equal(sc.state().items["i-test-c"].state, "waiting for review");
    assert.ok(!sc.open().some((k) => k.startsWith("submit-new:")));
    assert.equal(sc.state().step, "review comments");
  });

  it("an author told of a push's failure that isn't its own keeps its submitted patch waiting for review", () => {
    const sc = inReview();
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "try", { message: "Try push fed found these failures" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:try:x";
    sc.startJob(plan);
    sc.complete(plan.purpose.key, { report: { ...fixed([sha("f")]), state: "left as-is", summary: "that failure isn't from this patch" } });
    assert.equal(sc.state().items["i-test-a"].state, "waiting for review");
  });

  it("a message to an author whose worktree was removed waits for it to be restored", () => {
    const sc = inReview();
    const name = `${ID}-i-test-a`;
    sc.startJob({ purpose: { key: `remove:${name}`, what: "remove" }, kind: "script", name: "worktree.ts remove", cwd: config.firefoxRepo, cli: { tool: "worktree.ts", args: ["remove", name] } });
    sc.complete(`remove:${name}`, { output: { name, removed: true } });
    command(sc, { cmd: "continue", item: "i-test-a", text: "Post the reply." });
    const queued = sc.state().queuedAuthors![0].key;
    assert.ok(!sc.view().byKey.has(queued), "not resumed in a missing worktree");
    const restore = sc.settle().find((k) => k.startsWith(`wt-restore:${name}:`))!;
    assert.deepEqual(sc.plan(restore).cli?.args, ["create", name, "--build", "artifact", "--notes", `${config.stateDir}/requests/${ID}/items/i-test-a`], "on its kept branch: no --base, its notes back");
    sc.complete(restore, { output: { name, path: `/wt/${name}` } });
    assert.deepEqual(itemWorktrees(sc.state(), sc.view(), config.worktreesDir).filter((w) => w.name === name).map((w) => w.idle), [false], "restored for its author: not one the pool frees again before it starts");
    assert.ok(sc.settle().includes(queued));
    assert.match(sc.plan(queued).agent?.message ?? "", /Post the reply\./);
  });

  it("a restart of an author whose worktree was removed waits for it to be restored, then starts afresh", () => {
    const sc = inReview();
    const name = `${ID}-i-test-a`;
    sc.startJob({ purpose: { key: `remove:${name}`, what: "remove" }, kind: "script", name: "worktree.ts remove", cwd: config.firefoxRepo, cli: { tool: "worktree.ts", args: ["remove", name] } });
    sc.complete(`remove:${name}`, { output: { name, removed: true } });
    // Closed: its worktree would go once nothing runs in it.
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "left as-is", detail: "a one-off" });
    command(sc, { cmd: "start-agent", item: "i-test-a", prompt: "Fix it in the product.", reason: "not with a wait" });
    const queued = sc.state().queuedAuthors![0];
    assert.equal(queued.reason, "start");
    assert.ok(!sc.view().byKey.has(queued.key), "not started in a missing worktree");
    const restore = sc.settle().find((k) => k.startsWith(`wt-restore:${name}:`))!;
    sc.complete(restore, { output: { name, path: `/wt/${name}` } });
    const started = sc.settle();
    assert.ok(started.includes(queued.key));
    assert.ok(!started.some((k) => k.startsWith(`remove:${name}`)), "kept for the author it was brought back for");
    const plan = sc.plan(queued.key);
    assert.equal(plan.agent?.resume, false, "a fresh session");
    assert.match(String(plan.agent?.vars?.failureSummary), /Instructions for this run: Fix it in the product\./);
    // Its runs fail; you restart it again, and that run reports: the first restart's failures no longer block the item.
    sc.complete(queued.key, { exitCode: 127, error: "no result line (exit code 127)" });
    sc.settle();
    sc.complete(queued.key, { exitCode: 127, error: "no result line (exit code 127)" });
    sc.settle();
    command(sc, { cmd: "start-agent", item: "i-test-a", prompt: "Try again.", reason: "r" });
    const again = sc.view().jobs.findLast((j) => j.purpose.key.includes(":start:") && j.purpose.key !== queued.key && !j.end)!.purpose.key;
    sc.complete(again, { report: { state: "left as-is", summary: "s", cause: "c", verification: "v", commits: [], landsAfter: [], feedback: [] } });
    sc.settle();
    assert.equal(sc.state().items["i-test-a"].state, "left as-is");
    assert.deepEqual(sc.next().filter((x) => x.type === "event" && x.event.type === "item-state"), [], "settled, not flipping");
  });

  it("an answer that changes no code asks only to post its replies; comments from anyone but you count", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-revision", [{ id: 7, author: "emilio", text: "Why not CheckForAnchorChange?", done: false, length: 0 }, { id: 8, author: "florian", text: "my note", done: false, length: 0 }], "blocking").map((x) => ({ ...x, author: "florian" })) });
    const classify = sc.settle().find((k) => k.startsWith("classify-comments:p-test-a:"));
    assert.ok(classify, "emilio isn't a listed reviewer, but his question is answered");
    assert.ok(!sc.view().jobs.some((j) => j.purpose.key.startsWith("classify-comments:p-test-b:")));
    const p = sc.state().patches["p-test-a"];
    // Submitted from an earlier commit of it.
    const past = p.pastShas![0];
    sc.add({ type: "reply-draft", request: ID, patch: "p-test-a", commentId: 7, text: "Menus don't follow their anchor." });
    sc.add({ type: "needs-user", request: ID, key: "resubmit:root:jx", action: "Post 1 reply, then resubmit D101", detail: "", stack: "root", patch: "p-test-a" });
    sc.add({ type: "review-status", request: ID, patch: "p-test-a", ...p.review!, diff: { id: 1, commit: past, created: "2026-01-01T00:00:00.000Z" } });
    const inter = sc.settle().find((k) => k.startsWith("interdiff:p-test-a:phab-"))!;
    sc.complete(inter, { output: { diff: "", method: "same-parent" } });
    sc.settle();
    assert.ok(!sc.open().includes("resubmit:root:jx"));
    assert.equal(sc.state().needsUser.find((n) => n.key === "reply:resubmit:root:jx")?.action, "Post 1 reply on D101");
    // Once Phabricator has your reply, it goes.
    const review = sc.state().patches["p-test-a"].review!;
    sc.add({ type: "review-status", request: ID, patch: "p-test-a", ...review, comments: [...review.comments, { id: 9, author: "florian", text: "Menus don't follow their anchor.", done: false }] });
    sc.settle();
    assert.ok(!sc.open().includes("reply:resubmit:root:jx"));
  });

  it("an answer that leaves a patch at the commit Phabricator has asks for no resubmit, only to post its replies", () => {
    const run = (action: string) => {
      const sc = inReview();
      sc.complete("poll:0", { output: polled("needs-review", [{ id: 7, author: "emilio", text: "Why not CheckForAnchorChange?", done: false, length: 0 }], "pending") });
      const p = sc.state().patches["p-test-a"];
      if (action.startsWith("Post ")) sc.add({ type: "reply-draft", request: ID, patch: "p-test-a", commentId: 7, text: "Menus don't follow their anchor." });
      sc.add({ type: "needs-user", request: ID, key: "resubmit:root:jx", action, detail: "", stack: "root", patch: "p-test-a" });
      sc.add({ type: "review-status", request: ID, patch: "p-test-a", ...p.review!, diff: { id: 1, commit: p.sha, created: "2026-01-01T00:00:00.000Z" } });
      assert.ok(!sc.settle().some((k) => k.startsWith("interdiff:p-test-a:phab-")), "nothing to compare");
      return sc;
    };
    assert.ok(!run("Resubmit D101").open().includes("resubmit:root:jx"));
    const sc = run("Post 1 reply, then resubmit D101");
    assert.ok(!sc.open().includes("resubmit:root:jx"));
    assert.equal(sc.state().needsUser.find((n) => n.key === "reply:resubmit:root:jx")?.action, "Post 1 reply on D101");
  });

  it("a commit message whose only change is reviewers Phabricator already has asks for no resubmit; another reviewer does", () => {
    const run = (added: string) => {
      const sc = inReview();
      sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
      const p = sc.state().patches["p-test-a"];
      sc.add({ type: "needs-user", request: ID, key: "resubmit:root:jx", action: "Resubmit D101", detail: "", stack: "root", patch: "p-test-a" });
      sc.add({ type: "review-status", request: ID, patch: "p-test-a", ...p.review!, reviewers: [{ name: "smaug", status: "pending" }, { name: "#omc-reviewers", status: "pending" }], diff: { id: 1, commit: p.pastShas![0], created: "2026-01-01T00:00:00.000Z" } });
      const inter = sc.settle().find((k) => k.startsWith("interdiff:p-test-a:phab-"))!;
      sc.complete(inter, { output: { diff: `diff --git a/COMMIT_MSG b/COMMIT_MSG\n--- a/COMMIT_MSG\n+++ b/COMMIT_MSG\n@@ -1,3 +1,3 @@\n-Bug 999 - Fix a, r=smaug.\n+Bug 999 - Fix a, r=smaug,${added}.\n \n Body.\n`, method: "same-parent" } });
      sc.settle();
      return sc.open().includes("resubmit:root:jx");
    };
    assert.equal(run("#omc-reviewers"), false, "Phabricator has it: nothing to send");
    assert.equal(run("#dom-core-reviewers"), true, "a reviewer it doesn't have");
  });

  it("a commit message whose only change is in its body asks for no resubmit, unless its author changed it as asked; a new title does", () => {
    const run = (diff: string, answer = false) => {
      const sc = inReview();
      sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
      const p = sc.state().patches["p-test-a"];
      if (answer) {
        // Its author's run on your comment, since it was submitted.
        const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "comment", { message: "explain it in the commit message" }, "investigating");
        assert.ok(plan && plan !== "busy");
        plan.purpose.key = "author:i-test-a:comment:c-1";
        sc.startJob(plan);
        sc.complete(plan.purpose.key, { report: fixed([p.sha]) });
      }
      sc.add({ type: "needs-user", request: ID, key: "resubmit:root:jx", action: "Resubmit D101", detail: "", stack: "root", patch: "p-test-a" });
      sc.add({ type: "review-status", request: ID, patch: "p-test-a", ...p.review!, diff: { id: 1, commit: p.pastShas![0], created: "2026-01-01T00:00:00.000Z" } });
      const inter = sc.settle().find((k) => k.startsWith("interdiff:p-test-a:phab-"))!;
      sc.complete(inter, { output: { diff: `diff --git a/COMMIT_MSG b/COMMIT_MSG\n--- a/COMMIT_MSG\n+++ b/COMMIT_MSG\n${diff}`, method: "same-parent" } });
      sc.settle();
      return sc.open().includes("resubmit:root:jx");
    };
    assert.equal(run("@@ -1,3 +1,5 @@\n Bug 999 - Fix a, r=smaug.\n \n Body.\n+\n+More body.\n"), false, "a paragraph more");
    assert.equal(run("@@ -3,1 +3,2 @@\n Body.\n+More body.\n"), false, "a hunk below the title");
    assert.equal(run("@@ -1,3 +1,5 @@\n Bug 999 - Fix a, r=smaug.\n \n Body.\n+\n+More body.\n", true), true, "what you asked its author for");
    assert.equal(run("@@ -1,3 +1,3 @@\n-Bug 999 - Fix a, r=smaug.\n+Bug 998 - Fix a, r=smaug.\n \n Body.\n"), true, "another bug");
  });

  it("a waiting patch that differs from what Phabricator has asks to be resubmitted, flag or not", () => {
    const sc = inReview();
    const past = sc.state().patches["p-test-a"].pastShas![0];
    sc.complete("poll:0", { output: polled("needs-review", [], "pending").map((x) => ({ ...x, diff: { id: 9, commit: past, created: "2026-01-01T00:00:00.000Z" } })) });
    const inter = sc.settle().find((k) => k.startsWith("interdiff:p-test-a:phab-"))!;
    sc.complete(inter, { output: { diff: "-a\n+b\n", method: "same-parent" } });
    sc.settle();
    const flag = sc.state().needsUser.find((n) => n.patch === "p-test-a" && n.key.startsWith("resubmit:"))!;
    assert.equal(flag.action, "Resubmit D101");
    // Dismissed: a later diff on Phabricator (another patch resubmitted) doesn't bring the same change back.
    sc.now += 60_000;
    sc.add({ type: "user-done", request: ID, key: flag.key });
    const p = sc.state().patches["p-test-a"];
    sc.add({ type: "review-status", request: ID, patch: "p-test-a", ...p.review!, diff: { id: 10, commit: past, created: "2026-01-01T00:00:00.000Z" } });
    sc.settle();
    assert.ok(!sc.state().needsUser.some((n) => n.patch === "p-test-a" && n.key.startsWith("resubmit:")), "not asked again");
  });

  it("a rewrite that leaves a patch's diff as it was doesn't compare it with Phabricator's again; one that changes it does", () => {
    const sc = inReview();
    const p = sc.state().patches["p-test-a"];
    sc.complete("poll:0", { output: polled("needs-review", [], "pending").map((x) => ({ ...x, diff: { id: 9, commit: p.pastShas![0], created: "2026-01-01T00:00:00.000Z" } })) });
    const inter = sc.settle().find((k) => k.startsWith("interdiff:p-test-a:phab-"))!;
    sc.complete(inter, { output: { diff: "", method: "same-parent" } });
    sc.settle();
    // A rewrite of the stack (its landing order, bug numbers) gives it a new sha with the same diff (handlers: diffSha).
    const moved = (diffSha: boolean) => {
      const cur = sc.state().patches["p-test-a"];
      const { id, deps: _d, review: _r, replyDrafts: _rd, diffSha: _ds, ...rest } = cur;
      sc.add({ type: "patch", request: ID, patch: id, ...rest, sha: sha(String(cur.sha.charCodeAt(0) + 1)), ...(diffSha ? { diffSha: cur.diffSha ?? cur.sha } : {}) });
      return sc.settle().filter((k) => k.startsWith("interdiff:p-test-a:phab-") && !k.endsWith(":msg"));
    };
    assert.deepEqual(moved(true), [], "the same diff: compared already");
    assert.equal(moved(false).length, 1, "its diff changed: compared again");
  });

  it("a rewrite that leaves a patch's diff as it was, its earlier comparison having found a change, compares it again before asking you", () => {
    const sc = inReview();
    const p = sc.state().patches["p-test-a"];
    sc.complete("poll:0", { output: polled("needs-review", [], "pending").map((x) => ({ ...x, diff: { id: 9, commit: p.pastShas![0], created: "2026-01-01T00:00:00.000Z" } })) });
    const inter = sc.settle().find((k) => k.startsWith("interdiff:p-test-a:phab-"))!;
    // Phabricator's version rebased on the parent it had then: a patch under it since landed.
    sc.complete(inter, { output: { diff: "-a\n+b\n", method: "old-rebased" } });
    for (const n of sc.state().needsUser.filter((x) => x.key.startsWith("resubmit:"))) sc.add({ type: "user-done", request: ID, key: n.key, byFactory: true });
    const cur = sc.state().patches["p-test-a"];
    const { id, deps: _d, review: _r, replyDrafts: _rd, diffSha: _ds, ...rest } = cur;
    sc.add({ type: "patch", request: ID, patch: id, ...rest, sha: sha("9"), diffSha: cur.sha });
    const again = sc.settle().filter((k) => k.startsWith("interdiff:p-test-a:phab-") && k.includes(`:${sha("9").slice(0, 12)}:as-sent-v2`));
    assert.equal(again.length, 1, "compared again as it is now");
    assert.ok(!sc.state().needsUser.some((n) => n.key.startsWith("resubmit:")), "not asked before that");
    sc.complete(again[0], { output: { diff: "", method: "old-rebased" } });
    sc.settle();
    assert.ok(!sc.state().needsUser.some((n) => n.key.startsWith("resubmit:")), "nothing to resubmit");
  });

  it("a diff submitted from a commit this repository doesn't have is compared with what the factory sent", () => {
    const sc = inReview();
    const sent = sc.state().patches["p-test-a"].sentSha!;
    sc.complete("poll:0", { output: polled("needs-review", [], "pending").map((x) => ({ ...x, diff: { id: 9, commit: "75fcba685a34f24f98e8cad94c4ea933680747f6", created: "2026-01-01T00:00:00.000Z" } })) });
    const started = sc.settle();
    const inter = started.find((k) => k.startsWith("interdiff:p-test-a:phab-"));
    if (inter) assert.equal(sc.plan(inter).cli!.args.at(-2), sent);
  });

  it("a comment on a fix shows its author its draft replies, which its answer may rewrite", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-revision", [{ id: 7, author: "emilio", text: "Why not CheckForAnchorChange?", done: false, length: 0 }], "blocking") });
    sc.add({ type: "reply-draft", request: ID, patch: "p-test-a", commentId: 7, text: "Menus don't follow their anchor." });
    command(sc, { cmd: "comment-fix", patch: "p-test-a", text: "emilio means using CheckForAnchorChange for menus too" });
    const key = sc.view().jobs.findLast((j) => j.purpose.key.includes(":comment:"))!.purpose.key;
    assert.match(sc.plan(key).agent?.message ?? "", /Your draft replies to the reviewers, not posted yet:\n- comment 7 \(emilio: “Why not CheckForAnchorChange\?”\): Menus don't follow their anchor\./);
    sc.complete(key, { report: { ...fixed([sha("f")]), replies: [{ commentId: 7, text: "Done: menus now go through CheckForAnchorChange." }] } });
    assert.deepEqual(sc.state().patches["p-test-a"].replyDrafts, [{ commentId: 7, text: "Done: menus now go through CheckForAnchorChange." }]);
  });

  it("a reply its author rewrote after you posted one is asked again, on its own", () => {
    const sc = inReview();
    const thread = (done: boolean) => [
      { id: 7, author: "emilio", file: "a/test_a.js", line: 3, length: 1, text: "File a follow-up?", done },
      { id: 8, author: "florian", file: "a/test_a.js", line: 3, length: 1, text: "Will do.", done: false },
    ];
    sc.complete("poll:0", { output: polled("needs-review", thread(true), "pending").map((r) => ({ ...r, author: "florian" })) });
    sc.add({ type: "reply-draft", request: ID, patch: "p-test-a", commentId: 7, text: "Will do." });
    sc.settle();
    assert.ok(!sc.state().needsUser.some((n) => n.key.startsWith("reply:")), "posted");
    // Its author's next answer rewrites it (the follow-up bug's number): a later reply of yours posts it.
    sc.add({ type: "reply-draft", request: ID, patch: "p-test-a", commentId: 7, text: "Filed as bug 2012345." });
    sc.settle();
    const flag = sc.state().needsUser.find((n) => n.key.startsWith("reply:"))!;
    assert.equal(flag.action, "Post 1 reply on D101");
  });

  it("redo-step back before review is refused once the stack is on Phabricator", () => {
    const sc = inReview();
    command(sc, { cmd: "redo-step", step: "verify on try", reason: "another push" });
    assert.equal(sc.state().step, "review comments");
    assert.match(JSON.stringify(sc.events.at(-1)), /doesn't go back to verify on try/);
  });
});

describe("9. review comments", () => {
  it("keeps checking Phabricator while the stack is back on try", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review") });
    sc.add({ type: "step", request: ID, step: "verify on try" });
    sc.now += 4 * 3_600_000;
    assert.ok(sc.settle().includes("poll:1"));
  });

  it("looks for the revisions you submitted while the stack is still being reworked", () => {
    const sc = stacked();
    // A group being reworked: the stack isn't ready for this version, which never stopped you submitting.
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "investigating" });
    sc.add({ type: "submit-copied", request: ID, stack: "root" });
    assert.ok(sc.settle().some((k) => k.startsWith("import-submit:root:")));
  });

  it("keeps a plan already written up to date before the stack is verified (a split copies plans)", () => {
    const sc = stacked();
    assert.ok(!sc.view().jobs.some((j) => j.purpose.key.startsWith("test-plan:p-test-a:")), "none written before verification");
    sc.add({ type: "test-plan", request: ID, patch: "p-test-a", text: "- an old plan" });
    sc.showTestPlans = true;
    assert.ok(sc.settle().some((k) => k.startsWith("test-plan:p-test-a:")));
  });

  it("writes no test plan for a patch its author dropped", () => {
    const sc = stacked();
    const { deps: _d, review: _r, replyDrafts: _rd, id: _id, ...a } = sc.state().patches["p-test-a"];
    sc.add({ type: "patch", request: ID, ...a, patch: "p-test-a-2", sha: sha("e") });
    for (const patch of ["p-test-a", "p-test-a-2"]) sc.add({ type: "test-plan", request: ID, patch, text: "- an old plan" });
    sc.showTestPlans = true;
    const started = sc.settle();
    assert.ok(started.some((k) => k.startsWith("test-plan:p-test-a:")));
    assert.ok(!started.some((k) => k.startsWith("test-plan:p-test-a-2:")));
  });

  it("gives a test plan only the pushes that had its patch, saying whether they had this version of it, rewritten by the factory since or not", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    // Only test_a's patch, as it was then, went to try.
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [sha("d")], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    sc.add({ type: "try-finished", request: ID, push, result: "green", summary: "green" });
    sc.settle();
    sc.complete(`try-table:${push}:final`, { output: table() });
    sc.settle();
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...a } = sc.state().patches["p-test-a"];
    // The factory rewrites it (its bug in its message): the same version, a new sha.
    sc.add({ type: "patch", request: ID, patch: id, ...a, sha: sha("7") });
    sc.settle();
    const pushesOf = (pid: string) => JSON.parse(sc.plan(sc.view().jobs.findLast((j) => j.purpose.key.startsWith(`test-plan:${pid}:`))!.purpose.key).files![1].content);
    assert.deepEqual(pushesOf("p-test-a").map((x: { rev: string; thisVersion: boolean }) => [x.rev, x.thisVersion]), [["fed", true]]);
    assert.deepEqual(pushesOf("p-test-a")[0].runs, [{ test: "a/test_a.js", configs: [{ jobName: "test-linux2404-64/opt-mochitest-plain-1", jobs: 1, passed: 1, passedOnRetry: 0, failed: 0 }] }], "where its test ran, read by the factory");
    assert.deepEqual(pushesOf("p-test-b"), [], "that push didn't have test_b's patch");
  });

  it("reads where the tests of every patch a push had ran in one job for that push", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: Object.values(sc.state().patches).map((p) => p.sha), warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    sc.add({ type: "try-finished", request: ID, push, result: "green", summary: "green" });
    sc.settle();
    sc.complete(`try-table:${push}:final`, { output: table() });
    sc.settle();
    const runs = sc.view().jobs.filter((j) => j.purpose.what === "test-runs" && j.purpose.push === push);
    assert.deepEqual(runs.map((j) => sc.plan(j.purpose.key).cli!.args.slice(2)), [["a/test_a.js", "a/test_b.js"]]);
    const pushesOf = (pid: string) => JSON.parse(sc.plan(sc.view().jobs.findLast((j) => j.purpose.key.startsWith(`test-plan:${pid}:`))!.purpose.key).files![1].content);
    assert.deepEqual(pushesOf("p-test-b")[0].runs.map((r: { test: string }) => r.test), ["a/test_b.js"], "each plan gets its own tests' runs");
  });

  it("leaves out of a test plan a push that carried its patch but ran none of its tests", () => {
    const sc = stacked();
    sc.testRuns.set("a/test_b.js", []);
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: Object.values(sc.state().patches).map((p) => p.sha), warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    sc.add({ type: "try-finished", request: ID, push, result: "green", summary: "green" });
    sc.settle();
    sc.complete(`try-table:${push}:final`, { output: table() });
    sc.settle();
    const pushesOf = (pid: string) => JSON.parse(sc.plan(sc.view().jobs.findLast((j) => j.purpose.key.startsWith(`test-plan:${pid}:`))!.purpose.key).files![1].content);
    assert.deepEqual(pushesOf("p-test-a").map((x: { rev: string }) => x.rev), ["fed"]);
    assert.deepEqual(pushesOf("p-test-b"), [], "it ran none of test_b's tests");
  });

  it("links a test plan's push to the jobs where its tests failed, the other failed jobs left out", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [sha("d")], warnings: [] } });
    sc.testRuns.set("a/test_a.js", [{ jobName: "test-linux2404-64/opt-mochitest-plain-1", jobs: 2, passed: 1, passedOnRetry: 0, failed: 1 }]);
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    sc.add({ type: "try-job-failed", request: ID, push, taskId: "T1", retryId: 1, jobName: "test-linux2404-64/opt-mochitest-plain-1", platform: "linux2404-64/opt", result: "testfailed" });
    sc.add({ type: "try-job-failed", request: ID, push, taskId: "T2", jobName: "test-linux2404-64/opt-mochitest-plain-2", platform: "linux2404-64/opt", result: "testfailed" });
    sc.add({ type: "try-finished", request: ID, push, result: "failures", summary: "2 failed jobs" });
    sc.settle();
    sc.complete(`try-table:${push}:final`, { output: table() });
    sc.settle();
    const pushes = JSON.parse(sc.plan(sc.view().jobs.findLast((j) => j.purpose.key.startsWith("test-plan:p-test-a:"))!.purpose.key).files![1].content);
    assert.deepEqual(pushes[0].failedJobs, [{ jobName: "test-linux2404-64/opt-mochitest-plain-1", url: "https://treeherder.mozilla.org/jobs?repo=try&revision=fed&selectedTaskRun=T1.1" }]);
  });

  it("writes each accepted patch's test plan, which you set on its revision with a click", () => {
    const sc = inReview();
    const key = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("test-plan:p-test-a:"))!.purpose.key;
    const plan = sc.plan(key);
    assert.equal(plan.name, "write-test-plan");
    assert.equal(plan.agent?.vars?.firefoxRepo, config.firefoxRepo);
    assert.deepEqual(plan.files?.map((f) => f.path.split("/").pop()), ["test-plan-p-test-a-investigation.json", "test-plan-p-test-a-pushes.json"]);
    assert.throws(() => sc.complete(key, { report: { testPlan: "- Reproduced locally.\n- No try push has run this version; Windows is untested.\n", feedback: [] } }), /“No try push has run this version; Windows is untested”: a test plan says what was run/);
    assert.throws(() => sc.complete(key, { report: { testPlan: "- Reproduced locally. Debug builds were not tried.\n", feedback: [] } }), /“not tried\.?”|a test plan says what was run/);
    assert.throws(() => sc.complete(key, { report: { testPlan: "- Green on try; macOS was not in that push.\n", feedback: [] } }), /a test plan says what was run/);
    // Its line breaks escaped once too often (a literal \\n): real ones.
    sc.complete(key, { report: { testPlan: "- Reproduced by widening the race: 6/6 failures, 0/20 with the fix.\\n- Green on try.\n", feedback: [] } });
    assert.equal(sc.state().patches["p-test-a"].testPlan, "- Reproduced by widening the race: 6/6 failures, 0/20 with the fix.\n- Green on try.");
    assert.ok(!sc.settle().some((k) => k.startsWith("test-plan:p-test-a:")), "written once for the same investigation and try results");
    // Its bug set in its message, the stack rebased: a new sha, the same plan.
    const { deps: _d, review: _r, replyDrafts: _rd, id: pid, ...a } = sc.state().patches["p-test-a"];
    sc.add({ type: "patch", request: ID, patch: pid, ...a, sha: sha("9") });
    assert.ok(!sc.settle().some((k) => k.startsWith("test-plan:p-test-a:")), "not written again for a sha the factory gave it");

    const command = { v: 1, id: "c-plan", t: "2026-10-15T09:00:00.000Z", request: ID, cmd: "set-test-plan", patch: "p-test-a", text: "  Edited plan.\n" } as Command;
    const effects = commandEffects(command, { config, state: sc.state(), view: sc.view(), exists: () => false, fingerprint: () => undefined, report: () => undefined, plan: (j) => sc.plans.get(j) });
    const start = effects.find((e) => e.type === "start")!;
    assert.ok(start.type === "start");
    assert.deepEqual(start.plan.cli?.args.slice(0, 2), ["set-test-plan", "D101"]);
    assert.equal(start.plan.files?.[0].content, "Edited plan.\n");
    sc.startJob(start.plan);
    sc.complete("set-test-plan:p-test-a:c-plan", { output: { revision: 101, testPlan: "Edited plan." } });
    assert.deepEqual(sc.state().patches["p-test-a"].testPlanSent && { ...sc.state().patches["p-test-a"].testPlanSent, t: "" }, { revision: 101, text: "Edited plan.", t: "" });

    const refused = commandEffects({ ...command, id: "c-plan-2", patch: "p-nope" } as Command, { config, state: sc.state(), view: sc.view(), exists: () => false, fingerprint: () => undefined, report: () => undefined, plan: () => undefined });
    assert.ok(refused.some((e) => e.type === "event" && e.event.type === "command-executed" && !e.event.ok));

    // Revised by the agent that wrote it, in its session.
    const revise = commandEffects({ ...command, id: "c-rev", cmd: "revise-test-plan", text: "Name the platform." } as Command, { config, state: sc.state(), view: sc.view(), exists: () => false, fingerprint: () => undefined, report: () => undefined, plan: (j) => sc.plans.get(j) });
    const again = revise.find((e) => e.type === "start");
    assert.ok(again?.type === "start");
    assert.equal(again.plan.agent?.resume, true);
    assert.equal(again.plan.agent?.sessionId, sc.view().jobs.find((j) => j.purpose.key === key)!.sessionId);
    assert.match(again.plan.agent?.message ?? "", /Name the platform\./);
    sc.startJob(again.plan);
    sc.complete(again.plan.purpose.key, { report: { testPlan: "- Locally on Ubuntu 24.04 (debug): 6/6, 0/20 with the fix.", feedback: [] } });
    assert.equal(sc.state().patches["p-test-a"].testPlan, "- Locally on Ubuntu 24.04 (debug): 6/6, 0/20 with the fix.");
  });

  it("polls Phabricator every 2 min for 10 after you copied moz-phab, then every 10 min while you're present, every 3 h while you're away", () => {
    const sc = inReview();
    assert.deepEqual(sc.view().jobs.filter((j) => !j.end && !j.purpose.key.startsWith("test-plan:")).map((j) => j.purpose.key), ["poll:0"]);
    assert.deepEqual(sc.plan("poll:0").cli?.args, ["poll", "D100", "D101"]);
    assert.equal(sc.plan("poll:0").priority, 0);
    const pending = () => polled("needs-review", [], "pending");
    sc.complete("poll:0", { output: pending() });
    assert.equal(sc.state().patches["p-test-a"].review?.status, "needs-review");
    // You just copied moz-phab submit (inReview): every 2 minutes.
    sc.now += 2 * 60_000;
    assert.deepEqual(sc.settle(), ["poll:1"]);
    sc.complete("poll:1", { output: pending() });
    sc.now += 10 * 60_000;
    assert.deepEqual(sc.settle(), ["poll:2"]);
    sc.complete("poll:2", { output: pending() });
    // Then every 10 minutes.
    sc.now += 9 * 60_000;
    assert.deepEqual(sc.settle(), []);
    sc.now += 60_000;
    assert.deepEqual(sc.settle(), ["poll:3"]);
    sc.complete("poll:3", { output: pending() });
    sc.present = false;
    sc.now += 2 * HOUR;
    assert.deepEqual(sc.settle(), []);
    sc.now += HOUR;
    assert.deepEqual(sc.settle(), ["poll:4"]);
    sc.complete("poll:4", { output: pending() });
    // Back at the page: the 10 min rule again.
    sc.present = true;
    sc.presentSince = sc.now;
    sc.now += 10 * 60_000;
    assert.deepEqual(sc.settle(), ["poll:5"]);
  });

  it("polls right away when you ask, even while you're away, once per request", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.present = false;
    sc.now += 60_000;
    assert.deepEqual(sc.settle(), []);
    sc.add({ type: "poll-requested", request: ID });
    assert.equal(sc.state().pollRequested, new Date(sc.now - 1000).toISOString());
    assert.deepEqual(sc.settle(), ["poll:1"]);
    // Asked again while it runs: once more after it, then not again.
    sc.add({ type: "poll-requested", request: ID });
    assert.deepEqual(sc.settle(), []);
    sc.complete("poll:1", { output: polled("needs-review", [], "pending") });
    assert.deepEqual(sc.settle(), ["poll:2"]);
    sc.complete("poll:2", { output: polled("needs-review", [], "pending") });
    sc.now += 60_000;
    assert.deepEqual(sc.settle(), []);
  });

  it("a push its author asks for once its patch is on Phabricator is prepared at once, on its commits, while its change is imported and reviewed", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    sc.settle();
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "push it" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-9";
    sc.startJob(plan);
    sc.complete("author:i-test-a:continue:c-9", { report: fixed([sha("9")], { tryRequest: "test_a.js on linux debug, without its DEBUG commit", tryCommits: [sha("8")] }) });
    const started = sc.settle();
    assert.ok(started.includes("wt:asked"), String(started));
    assert.ok(started.some((k) => k.startsWith("import:")), String(started));
    assert.deepEqual(sc.state().verifyAsked ?? [], [], "not a push of the stack");
    sc.complete("wt:asked", { output: { name: `${ID}-asked`, path: `/wt/${ID}-asked`, branch: `${ID}-asked` } });
    const branch = sc.settle().find((k) => k.startsWith("try-branch:asked:"))!;
    const under = sc.state().stacks.root.order.slice(0, sc.state().stacks.root.order.indexOf("p-test-a")).map((pid) => sc.state().patches[pid].sha);
    assert.deepEqual(under, [sha("e")]);
    assert.deepEqual(sc.plan(branch).cli?.args.slice(-3), ["--leave-conflict", sha("e"), sha("8")], "the commits it named, on the stack's patches under its own");
  });

  it("review comments on a patch whose worktree was freed bring the worktree back before its author addresses them", () => {
    const sc = inReview();
    const name = `${ID}-i-test-a`;
    sc.startJob({ purpose: { key: `remove:${name}`, what: "remove" }, kind: "script", name: "worktree.ts remove", cwd: config.firefoxRepo, cli: { tool: "worktree.ts", args: ["remove", name] } });
    sc.complete(`remove:${name}`, { output: { name, removed: true } });
    sc.complete("poll:0", { output: polled("needs-revision", [{ id: 7, author: "smaug", file: "a/test_a.js", line: 3, length: 1, text: "Use waitForCondition", done: false }], "blocking") });
    const [classify] = sc.settle();
    sc.complete(classify, { report: { comments: [{ id: 7, kind: "change request", impliesChange: true }], feedback: [] } });
    const next = sc.settle();
    assert.ok(!next.some((k) => k.includes(":address:")), "not in a missing worktree");
    const restore = next.find((k) => k.startsWith(`wt-restore:${name}:`))!;
    sc.complete(restore, { output: { name, path: `/wt/${name}` } });
    const address = sc.settle().find((k) => k.includes(":address:"))!;
    assert.equal(sc.plan(address).name, "address-review");
  });

  it("retrying a run that answered review comments in a freed worktree brings it back, then runs it again as it was", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-revision", [{ id: 7, author: "smaug", file: "a/test_a.js", line: 3, length: 1, text: "Use waitForCondition", done: false }], "blocking") });
    const [classify] = sc.settle();
    sc.complete(classify, { report: { comments: [{ id: 7, kind: "change request", impliesChange: true }], feedback: [] } });
    const address = sc.settle().find((k) => k.includes(":address:"))!;
    const job = sc.complete(address, { exitCode: 127, error: "no result line (exit code 127)" });
    // Its worktree freed meanwhile.
    const name = `${ID}-i-test-a`;
    sc.startJob({ purpose: { key: `remove:${name}`, what: "remove" }, kind: "script", name: "worktree.ts remove", cwd: config.firefoxRepo, cli: { tool: "worktree.ts", args: ["remove", name] } });
    sc.complete(`remove:${name}`, { output: { name, removed: true } });
    command(sc, { cmd: "retry-job", job });
    const queued = sc.state().queuedAuthors!.at(-1)!;
    const restore = sc.settle().find((k) => k.startsWith(`wt-restore:${name}:`))!;
    sc.complete(restore, { output: { name, path: `/wt/${name}` } });
    assert.ok(sc.settle().includes(queued.key));
    assert.equal(sc.plan(queued.key).name, "address-review", "with its prompt and comments, not only a try again");
  });

  it("a run whose agent never started is retried as it was, its prompt and files again, by the planner and by you", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-revision", [{ id: 7, author: "smaug", file: "a/test_a.js", line: 3, length: 1, text: "Use waitForCondition", done: false }], "blocking") });
    const [classify] = sc.settle();
    sc.complete(classify, { report: { comments: [{ id: 7, kind: "change request", impliesChange: true }], feedback: [] } });
    const address = sc.settle().find((k) => k.includes(":address:"))!;
    const first = sc.plan(address);
    sc.complete(address, { exitCode: 127, error: "no result line, the agent never started (exit code 127)" });
    sc.settle();
    const retry = sc.view().byKey.get(address)!.at(-1)!;
    const again = sc.plans.get(retry.job)!;
    assert.deepEqual([again.name, again.agent?.vars, again.files], [first.name, first.agent?.vars, first.files], "not only a try again");
    const job = sc.complete(address, { exitCode: 127, error: "no result line, the agent never started (exit code 127)" });
    command(sc, { cmd: "retry", job });
    const yours = sc.plans.get(sc.view().byKey.get(address)!.at(-1)!.job)!;
    assert.deepEqual([yours.agent?.vars, yours.files, yours.purpose.retried], [first.agent?.vars, first.files, true]);
  });

  it("a follow-up bug the reviewer asked for is a ⚑ to file it, whose number goes to its author; one nobody asked for goes back", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-revision", [{ id: 7, author: "smaug", file: "a/test_a.js", line: 3, length: 1, text: "File a follow-up for the other callers", done: false }], "blocking") });
    const [classify] = sc.settle();
    sc.complete(classify, { report: { comments: [{ id: 7, kind: "change request", impliesChange: true }], feedback: [] } });
    const [address] = sc.settle();
    const draft = { product: "Firefox", component: "Address Bar", summary: "Other callers leak", description: "d" };
    const report = (commentId: number) => ({ state: "addressed", summary: "s", commits: [sha("7")], replies: [], followUpBugs: [{ commentId, ...draft }], feedback: [] });
    assert.throws(() => sc.complete(address, { report: report(9) }), (e: Error) => e instanceof InvalidReport && /only for a bug a reviewer's comment asks you to file/.test(e.message));
    const job = sc.complete(address, { report: report(7) });
    const flag = sc.state().needsUser.find((n) => n.key === `follow-up-bug:${job}:0`)!;
    assert.deepEqual([flag.item, flag.bugDraft, flag.detail], ["i-test-a", draft, "Other callers leak (Firefox :: Address Bar), for comment 7"]);
    // Its author, resumed (a critical review's findings), knows it's drafted: it doesn't suggest the same bug again.
    const resumed = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "review", { message: "Fix the findings." }, "review findings");
    assert.ok(resumed && resumed !== "busy");
    assert.match(resumed.agent!.message!, /These follow-up bugs are drafted already, for the user to file: “Other callers leak”\. Don't put one for the same issue in `followUpBugs`\.\n\nFix the findings\./);
    // Asked about it first: its author gets it, the ⚑ goes (its report suggests it again if it still should be filed).
    command(sc, { cmd: "follow-up-bug-comment", item: "i-test-a", key: flag.key, text: "How is it different from bug 2041420?" });
    assert.ok(!sc.state().needsUser.some((n) => n.key === flag.key));
    sc.add({ type: "needs-user", request: ID, key: flag.key, action: flag.action, detail: flag.detail, item: "i-test-a", patch: flag.patch, bugDraft: flag.bugDraft });
    const asked = sc.state().queuedAuthors?.at(-1)?.message ?? [...sc.plans.values()].at(-1)?.agent?.message ?? "";
    assert.match(asked, /About the follow-up bug you drafted, “Other callers leak” \(Firefox :: Address Bar\), not filed: How is it different from bug 2041420\?/);
    command(sc, { cmd: "follow-up-bug", item: "i-test-a", key: flag.key, bug: 2012345 });
    assert.ok(!sc.state().needsUser.some((n) => n.key === flag.key));
    // Its author is answering: the number goes to its session.
    const told = sc.state().agentMessages.at(-1)?.text ?? "";
    assert.match(told, /You suggested the follow-up bug “Other callers leak”: it is filed as bug 2012345\. Reference it where you said you would/);
  });

  it("an investigation's follow-up bugs only come with its fix, saying why they're unrelated to the failure", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    const followUpBugs = [{ product: "Core", component: "DOM", summary: "Leaky helper", description: "d", unrelatedBecause: "another test's helper" }];
    assert.throws(() => sc.complete("author:i-test-a:initial", { report: { ...fixed([], { state: "left as-is" }), followUpBugs } }), /only come with your fix of this failure/);
    const job = sc.complete("author:i-test-a:initial", { report: fixed([sha("1")], { followUpBugs }) });
    const flag = sc.state().needsUser.find((n) => n.key === `follow-up-bug:${job}:0`)!;
    assert.equal(flag.detail, "Leaky helper (Core :: DOM). Unrelated to this failure: another test's helper");
    assert.equal(flag.bugDraft?.summary, "Leaky helper");
    // Filed: its author, who never said where it would reference it, is told to only if its patch leaves that issue for it
    // somewhere, by the factory: an answer that it doesn't isn't disagreeing with you.
    const two = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(two, "i-test-a");
    const job2 = two.complete("author:i-test-a:initial", { report: fixed([sha("1")], { followUpBugs }) });
    command(two, { cmd: "follow-up-bug", item: "i-test-a", key: `follow-up-bug:${job2}:0`, bug: 2099268 });
    const filed = two.view().jobs.find((j) => j.purpose.key.startsWith("author:i-test-a:follow-up-bug:"))!;
    const message = two.plan(filed.purpose.key).agent?.message ?? "";
    assert.match(message, /it is filed as bug 2099268\. If your patch leaves that issue for it somewhere .* if nowhere, change nothing\./);
    assert.doesNotMatch(message, /A message from the user|where you said you would/);
    two.complete(filed.purpose.key, { report: fixed([sha("1")], { disagreement: "I never said I'd reference it." }) });
    assert.ok(!two.state().needsUser.some((n) => n.key.startsWith("disagrees:")));
    // A later run of its author, its fix changed, no longer suggests it: the draft goes.
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "m" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-1";
    sc.startJob(plan);
    sc.complete("author:i-test-a:continue:c-1", { report: fixed([sha("2")]) });
    assert.ok(!sc.state().needsUser.some((n) => n.key.startsWith("follow-up-bug:")));
  });

  it("lets a commit message a reviewer's suggested edit made long stay long", () => {
    const sc = inReview();
    const comment = { id: 7, author: "smaug", text: "Something like this would be clearer: > a longer paragraph", done: false };
    sc.complete("poll:0", { output: polled("needs-revision", [comment], "blocking") });
    const [classify] = sc.settle();
    sc.complete(classify, { report: { comments: [{ id: 7, kind: "suggested edit", impliesChange: true }], feedback: [] } });
    const [address] = sc.settle();
    const job = sc.complete(address, { report: { state: "addressed", summary: "s", commits: [sha("7")], replies: [], feedback: [] } });
    sc.settle();
    sc.complete(`import:${job}`, { output: imported(sha("7"), "Bug 999 - Fix a, r=smaug.", ["a/test_a.js"], 999).map((c) => ({ ...c, revision: 101 })) });
    sc.settle();
    sc.complete(`msg:p-test-a:${sha("7")}`, { output: "m" });
    sc.settle();
    sc.complete(`lint:p-test-a:${sha("7")}`, { output: { ok: false, violations: [{ rule: "bodyLength", text: "body has 12 lines, max 8" }] } });
    const keys = sc.settle();
    assert.ok(!keys.some((k) => k.startsWith("author:i-test-a:lint:")), keys.join(", "));
    assert.ok(keys.includes(`review:p-test-a:${job}`), keys.join(", "));
  });

  it("gives the classifier a reply with the comment it answers", () => {
    const sc = inReview();
    const bot = { id: 7, author: "reviewhelper-bot", file: "a/test_a.js", line: 3, length: 1, text: "Wait for the setup in uninit()", done: false };
    const agreed = { id: 9, author: "smaug", file: "a/test_a.js", line: 3, length: 1, text: "This looks correct to me.", done: false, replyTo: 7 };
    sc.complete("poll:0", { output: polled("needs-revision", [bot, agreed], "blocking") });
    const classify = sc.settle().find((k) => k.startsWith("classify-comments:p-test-a:"))!;
    const given = JSON.parse(sc.plan(classify).files![0].content) as { id: number; inReplyTo?: object }[];
    assert.deepEqual(given.map((c) => [c.id, c.inReplyTo]), [
      [7, undefined],
      [9, { author: "reviewhelper-bot", text: "Wait for the setup in uninit()" }],
    ]);
  });

  it("classifies new comments, the author addresses them first, then the stack is rewritten and you resubmit", () => {
    const sc = inReview();
    const comment = { id: 7, author: "smaug", file: "a/test_a.js", line: 3, length: 1, text: "Use waitForCondition", done: false };
    const mine = { id: 8, author: "florian", text: "ok", done: false, replyTo: 7, length: 1 };
    sc.complete("poll:0", { output: polled("needs-revision", [comment, mine], "blocking") });
    const [classify] = sc.settle();
    assert.match(classify, /^classify-comments:p-test-a:/);
    assert.equal(sc.plan(classify).priority, 0);
    sc.complete(classify, { report: { comments: [{ id: 7, kind: "change request", impliesChange: true }], feedback: [] } });
    assert.equal(sc.state().patches["p-test-a"].review?.comments[0].kind, "change request");
    const [address] = sc.settle();
    const plan = sc.plan(address);
    assert.equal(plan.name, "address-review");
    assert.equal(plan.agent?.resume, true);
    assert.equal(plan.agent?.sessionId, sc.plan("author:i-test-a:initial").agent?.sessionId);
    assert.equal(plan.priority, 0);
    assert.deepEqual(plan.purpose.comments, [7]);
    assert.deepEqual(JSON.parse(plan.files![0].content).map((c: { id: number }) => c.id), [7]);
    assert.equal(sc.state().items["i-test-a"].state, "addressing review comments");

    // A sha it made up (its git log cut off) goes back to it, whatever author it is.
    sc.commitExists = (_cwd, c) => c === sha("7");
    assert.throws(() => sc.complete(address, { report: { state: "addressed", summary: "s", commits: ["f1e9d2a8c47b"], replies: [], feedback: [] } }), (e: Error) => e instanceof InvalidReport && e.message.startsWith("f1e9d2a8c47b isn't a commit in "));
    const job = sc.complete(address, { report: { state: "addressed", summary: "s", commits: [sha("7")], replies: [{ commentId: 7, text: "waitForCondition hides the race." }], feedback: [] } });
    assert.deepEqual(sc.state().patches["p-test-a"].replyDrafts, [{ commentId: 7, text: "waitForCondition hides the race." }]);
    sc.settle();
    assert.equal(sc.plan(`import:${job}`).priority, 0);
    sc.complete(`import:${job}`, { output: imported(sha("7"), "Bug 999 - Fix a, r=smaug.", ["a/test_a.js"], 999).map((c) => ({ ...c, revision: 101 })) });
    sc.settle();
    sc.complete(`msg:p-test-a:${sha("7")}`, { output: "m" });
    sc.complete(`lint-reply:${job}:7`, { output: lintOk });
    sc.settle();
    sc.complete(`lint:p-test-a:${sha("7")}`, { output: lintOk });
    sc.settle();
    assert.equal(sc.plan(`review:p-test-a:${job}`).priority, 0);
    // Reviewed against the comments it answers (its reviewers', not yours).
    const reviewPlan = sc.plan(`review:p-test-a:${job}`);
    assert.match(String(reviewPlan.agent?.vars?.comments ?? ""), /`answeredByThisRun`: those the run under review answers.*A reviewer comment the patch neither deals with as its reviewer asked nor answers .* is a must-fix/);
    const asked = JSON.parse(reviewPlan.files![0].content);
    assert.deepEqual(asked.reviewers.map((c: { id: number; reply?: string; answeredByThisRun?: boolean }) => [c.id, c.reply, c.answeredByThisRun]), [[7, "waitForCondition hides the race.", true]], "its reply with it, yours not a reviewer's");
    assert.deepEqual(asked.user, []);
    sc.complete(`review:p-test-a:${job}`, { report: ok });
    // Copying the moz-phab command since doesn't change what the reviewer saw.
    sc.now += 60_000;
    sc.add({ type: "submit-copied", request: ID, stack: "root" });
    assert.deepEqual(sc.settle(), [`rewrite-review:root:${job}:v2`]);
    // Its commit lost its Differential Revision line: the rewrite gives every submitted patch its own back.
    const rw = sc.plan(`rewrite-review:root:${job}:v2`);
    assert.deepEqual(rw.cli?.args.slice(-5), ["--order", `${sha("e")},${sha("7")}`, "--leave-conflict", "--edits", rw.files![0].path]);
    assert.deepEqual(JSON.parse(rw.files![0].content), {
      [sha("e")]: { revision: "https://phabricator.services.mozilla.com/D100" },
      [sha("7")]: { revision: "https://phabricator.services.mozilla.com/D101" },
    });
    sc.complete(`rewrite-review:root:${job}:v2`, { output: { mapping: { [sha("e")]: sha("e"), [sha("7")]: sha("8") } } });
    // Against what Phabricator has (the commit D101 showed up on), not the author's previous commit.
    const key = `interdiff:p-test-a:${job}:${sha("f").slice(0, 12)}:msg`;
    assert.deepEqual(sc.settle(), [key]);
    assert.deepEqual(sc.plan(key).cli?.args, ["interdiff", "--cwd", `/wt/${ID}-root`, sha("f"), sha("8")]);
    // An earlier answer's reply-only flag: moot once this one is raised.
    sc.add({ type: "needs-user", request: ID, key: "reply:resubmit:root:jx", action: "Post 1 reply on D101", detail: "", stack: "root", patch: "p-test-a" });
    const inter = sc.complete(key, { output: { diff: "-a\n+b\n", method: "same-parent" } });
    assert.equal(sc.state().patches["p-test-a"].interdiffFile, `requests/${ID}/data/interdiff-p-test-a-${inter}.diff`);
    // Its author run again with nothing to change reports its commit as it was: the same version, its interdiff kept.
    const before = sc.state().patches["p-test-a"].sha;
    sc.startJob({ purpose: { key: "import:j-again", what: "import", item: "i-test-a" }, kind: "script", name: "stack.ts import", cwd: "/wt/a" });
    sc.complete("import:j-again", { output: [{ sha: sha("7"), title: sc.state().patches["p-test-a"].title, bug: 1, testOnly: true }] });
    assert.deepEqual([sc.state().patches["p-test-a"].sha, sc.state().patches["p-test-a"].interdiffFile], [before, `requests/${ID}/data/interdiff-p-test-a-${inter}.diff`]);
    sc.settle();
    const n = sc.state().needsUser.find((x) => x.key.startsWith("resubmit:"))!;
    assert.equal(n.key, `resubmit:root:${job}:p-test-a`, "one per patch: an answer to comments on several of its item's patches asks for each");
    assert.equal(n.action, "Post 1 reply, then resubmit D101");
    assert.ok(!sc.open().includes("reply:resubmit:root:jx"));
    assert.equal(n.stack, "root");
    assert.equal(sc.state().items["i-test-a"].state, "waiting for review");
    // It stays until Phabricator has a newer diff, however many polls go by.
    const pollWith = (created: string) => {
      sc.now += 11 * 60_000;
      const key = sc.settle().find((k) => k.startsWith("poll:"))!;
      sc.complete(key, { output: polled("needs-review", [], "pending").map((x) => ({ ...x, diff: { id: 1, commit: sha("f"), created } })) });
      sc.settle();
    };
    pollWith("2026-10-01T00:00:00.000Z");
    assert.ok(sc.open().includes(n.key), "an older diff: not resubmitted yet");
    const phabInter = `interdiff:p-test-a:phab-${sha("f").slice(0, 12)}:${sha("8").slice(0, 12)}:as-sent:msg-v3`;
    assert.ok(sc.view().byKey.has(phabInter), "what a resubmit sends, against what Phabricator has");
    sc.complete(phabInter, { output: { diff: "-a\n+b\n", method: "same-parent" } });
    sc.settle();
    assert.ok(sc.open().includes(n.key), "a change to send");
    pollWith(new Date(sc.now).toISOString());
    assert.ok(!sc.open().includes(n.key), "resubmitted");
  });

  it("a blocked author's draft replies (asking its reviewer which way to go) are kept, to post", () => {
    const sc = inReview();
    const comment = { id: 7, author: "smaug", file: "a/test_a.js", line: 3, length: 1, text: "Blur inside offsetWidth?", done: false };
    sc.complete("poll:0", { output: polled("needs-revision", [comment], "blocking") });
    const [classify] = sc.settle();
    sc.complete(classify, { report: { comments: [{ id: 7, kind: "question", impliesChange: false }], feedback: [] } });
    const [address] = sc.settle();
    sc.complete(address, { report: { state: "blocked", summary: "a design decision", commits: [sha("f")], replies: [{ commentId: 7, text: "Which way?" }], feedback: [] } });
    assert.deepEqual(sc.state().patches["p-test-a"].replyDrafts, [{ commentId: 7, text: "Which way?" }]);
    // Resumed by your message, blocked again with a new draft.
    command(sc, { cmd: "continue", item: "i-test-a", text: "Ask him." });
    const run = sc.view().jobs.find((j) => j.purpose.key.startsWith("author:i-test-a:continue:"))!;
    sc.complete(run.purpose.key, { report: fixed([sha("f")], { state: "blocked", replies: [{ commentId: 7, text: "Which of these three?" }] }) });
    assert.deepEqual(sc.state().patches["p-test-a"].replyDrafts, [{ commentId: 7, text: "Which of these three?" }]);
  });

  it("a later run's critical review still sees what the revision's reviewers and you asked for, so it doesn't ask to undo it", () => {
    const sc = inReview();
    const comment = { id: 7, author: "smaug", file: "a/test_a.js", line: 3, length: 1, text: "Add a try/catch here", done: true };
    sc.complete("poll:0", { output: polled("needs-revision", [comment], "blocking") });
    sc.settle();
    command(sc, { cmd: "continue", item: "i-test-a", text: "Return the value too." });
    const run = sc.view().jobs.find((j) => j.purpose.key.startsWith("author:i-test-a:continue:"))!;
    const job = sc.complete(run.purpose.key, { report: fixed([sha("7")]) });
    sc.settle();
    sc.complete(`import:${job}`, { output: imported(sha("7"), "Bug 999 - Fix a, r=smaug.", ["a/test_a.js"], 999).map((c) => ({ ...c, revision: 101 })) });
    sc.settle();
    sc.complete(`msg:p-test-a:${sha("7")}`, { output: "m" });
    sc.settle();
    sc.complete(`lint:p-test-a:${sha("7")}`, { output: lintOk });
    sc.settle();
    const plan = sc.plan(`review:p-test-a:${job}`);
    assert.match(String(plan.agent?.vars?.comments ?? ""), /`user`, the user's comments on it and messages to its author, oldest first\. What the patch does because one of them asked for it and its author agreed stands: report it, or ask to undo it, only if it breaks something/);
    const asked = JSON.parse(plan.files![0].content);
    assert.deepEqual(asked.reviewers.map((c: { id: number; answeredByThisRun?: boolean }) => [c.id, c.answeredByThisRun]), [[7, undefined]]);
    assert.deepEqual(asked.user.map((m: { message: string }) => m.message), ["Return the value too."]);
  });

it("an addressed commit that conflicts on today's central goes to resolve-conflict, then gets its Differential Revision line back", () => {
    const sc = inReview();
    const comment = { id: 7, author: "smaug", file: "a/test_a.js", line: 3, length: 1, text: "Use waitForCondition", done: false };
    const mine = { id: 8, author: "florian", text: "ok", done: false, replyTo: 7, length: 1 };
    sc.complete("poll:0", { output: polled("needs-revision", [comment, mine], "blocking") });
    const [classify] = sc.settle();
    assert.match(classify, /^classify-comments:p-test-a:/);
    assert.equal(sc.plan(classify).priority, 0);
    sc.complete(classify, { report: { comments: [{ id: 7, kind: "change request", impliesChange: true }], feedback: [] } });
    assert.equal(sc.state().patches["p-test-a"].review?.comments[0].kind, "change request");
    const [address] = sc.settle();
    const plan = sc.plan(address);
    assert.equal(plan.name, "address-review");
    assert.equal(plan.agent?.resume, true);
    assert.equal(plan.agent?.sessionId, sc.plan("author:i-test-a:initial").agent?.sessionId);
    assert.equal(plan.priority, 0);
    assert.deepEqual(plan.purpose.comments, [7]);
    assert.deepEqual(JSON.parse(plan.files![0].content).map((c: { id: number }) => c.id), [7]);
    assert.equal(sc.state().items["i-test-a"].state, "addressing review comments");

    // A sha it made up (its git log cut off) goes back to it, whatever author it is.
    sc.commitExists = (_cwd, c) => c === sha("7");
    assert.throws(() => sc.complete(address, { report: { state: "addressed", summary: "s", commits: ["f1e9d2a8c47b"], replies: [], feedback: [] } }), (e: Error) => e instanceof InvalidReport && e.message.startsWith("f1e9d2a8c47b isn't a commit in "));
    const job = sc.complete(address, { report: { state: "addressed", summary: "s", commits: [sha("7")], replies: [{ commentId: 7, text: "waitForCondition hides the race." }], feedback: [] } });
    assert.deepEqual(sc.state().patches["p-test-a"].replyDrafts, [{ commentId: 7, text: "waitForCondition hides the race." }]);
    sc.settle();
    assert.equal(sc.plan(`import:${job}`).priority, 0);
    sc.complete(`import:${job}`, { output: imported(sha("7"), "Bug 999 - Fix a, r=smaug.", ["a/test_a.js"], 999).map((c) => ({ ...c, revision: 101 })) });
    sc.settle();
    sc.complete(`msg:p-test-a:${sha("7")}`, { output: "m" });
    sc.complete(`lint-reply:${job}:7`, { output: lintOk });
    sc.settle();
    sc.complete(`lint:p-test-a:${sha("7")}`, { output: lintOk });
    sc.settle();
    assert.equal(sc.plan(`review:p-test-a:${job}`).priority, 0);
    sc.complete(`review:p-test-a:${job}`, { report: ok });
    assert.deepEqual(sc.settle(), [`rewrite-review:root:${job}:v2`]);
    // Its commit lost its Differential Revision line: the rewrite gives every submitted patch its own back.
    const rw = sc.plan(`rewrite-review:root:${job}:v2`);
    assert.deepEqual(rw.cli?.args.slice(-5), ["--order", `${sha("e")},${sha("7")}`, "--leave-conflict", "--edits", rw.files![0].path]);
    assert.deepEqual(JSON.parse(rw.files![0].content), {
      [sha("e")]: { revision: "https://phabricator.services.mozilla.com/D100" },
      [sha("7")]: { revision: "https://phabricator.services.mozilla.com/D101" },
    });
    sc.complete(`rewrite-review:root:${job}:v2`, { output: { mapping: { [sha("e")]: sha("e") }, conflict: { sha: sha("7"), files: ["a/browser.toml"] } } });
    const [resolve] = sc.settle();
    assert.equal(resolve, `resolve:root:review-${job}:${sha("7")}`);
    sc.complete(resolve, { report: { state: "resolved", commit: sha("c"), explanation: "kept both entries", feedback: [] } });
    assert.equal(sc.state().patches["p-test-a"].sha, sha("c"));
    const [again] = sc.settle();
    assert.equal(again, `rewrite-review:root:${job}:v2:resolved`);
    assert.deepEqual(Object.keys(JSON.parse(sc.plan(again).files![0].content)), [sha("e"), sha("c")]);
    // Another commit conflicts in that run: resolved too, not left in progress for the next rewrite to trip on.
    sc.complete(again, { output: { mapping: {}, conflict: { sha: sha("e"), files: ["a/x.js"] }, conflictLeft: true } });
    const second = sc.settle().find((k) => k.startsWith("resolve:"));
    assert.equal(second, `resolve:root:review-${job}:${sha("e")}`);
    sc.complete(second!, { report: { state: "resolved", commit: sha("d"), explanation: "kept both", feedback: [] } });
    assert.ok(sc.settle().includes(`rewrite-review:root:${job}:v2:resolved-${sha("e").slice(0, 12)}`));
  });

  it("comments that need nothing (thanks, an apology) don't wake the author, nor keep the patch from landing", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("accepted", [{ id: 7, author: "smaug", text: "Sorry for the delay, TPAC etc.", done: false, length: 1 }]) });
    const [classify] = sc.settle().filter((k) => !k.startsWith("autoland-touching:"));
    assert.match(String(sc.plan(classify).agent?.vars?.commentsFile), /comments-p-test-a-.*-new\.json$/);
    assert.match(sc.plan(classify).files![0].content, /Sorry for the delay/);
    sc.complete(classify, { report: { comments: [{ id: 7, kind: "none", impliesChange: false }], feedback: [] } });
    assert.deepEqual(sc.settle().filter((k) => k.startsWith("author:")), []);
    assert.equal(landingState(sc.state(), sc.state().patches["p-test-a"]).commentsAddressed, true);
  });

  it("a stack rebuilt before an answer to review comments is imported takes that answer's code, not the stack's earlier commit", () => {
    const sc = stacked();
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...p } = sc.state().patches["p-test-a"];
    sc.add({ type: "patch", request: ID, patch: id, ...p, revision: 101 });
    const comment = { id: 7, author: "smaug", file: "a/test_a.js", line: 3, length: 1, text: "Use waitForCondition", done: false };
    sc.add({ type: "review-status", request: ID, patch: "p-test-a", revision: 101, status: "needs-revision", reviewers: [], comments: [comment], author: "me" });
    const classify = sc.settle().find((k) => k.startsWith("classify-comments:"))!;
    sc.complete(classify, { report: { comments: [{ id: 7, kind: "change request", impliesChange: true }], feedback: [] } });
    const [address] = sc.settle();
    sc.complete(address, { report: { state: "addressed", summary: "s", commits: [sha("7")], replies: [], feedback: [] } });
    const assemble = sc.settle().find((k) => k.startsWith("assemble:"))!;
    const args = sc.plan(assemble).cli!.args;
    const edits = JSON.parse(sc.plan(assemble).files!.find((f) => f.path === args[args.indexOf("--edits") + 1])!.content);
    assert.deepEqual(edits[sha("7")], { revision: "https://phabricator.services.mozilla.com/D101" }, `no current: ${sha("d")} has the code it replaces`);
  });
  it("nits on an answer to review comments get one author pass, with no review after it, then the resubmit", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-revision", [{ id: 7, author: "smaug", text: "Use waitForCondition", done: false, length: 1 }], "blocking") });
    const [classify] = sc.settle();
    sc.complete(classify, { report: { comments: [{ id: 7, kind: "change request", impliesChange: true }], feedback: [] } });
    const [address] = sc.settle();
    const job = sc.complete(address, { report: { state: "addressed", summary: "s", commits: [sha("7")], replies: [{ commentId: 7, text: "Done." }], feedback: [] } });
    sc.settle();
    sc.complete(`import:${job}`, { output: imported(sha("7"), "Bug 999 - Fix a, r=smaug.", ["a/test_a.js"], 999).map((c) => ({ ...c, revision: 101 })) });
    sc.settle();
    sc.complete(`msg:p-test-a:${sha("7")}`, { output: "m" });
    sc.complete(`lint-reply:${job}:7`, { output: lintOk });
    sc.settle();
    sc.complete(`lint:p-test-a:${sha("7")}`, { output: lintOk });
    sc.settle();
    sc.complete(`review:p-test-a:${job}`, { report: { verdict: "findings", findings: [{ severity: "nit", text: "wordy" }], feedback: [] } });
    const [nits] = sc.settle();
    assert.match(nits, /^author:i-test-a:nits:/);
    assert.match(sc.plan(nits).agent?.message ?? "", /address those that make the patch better/);
    sc.complete(nits, { report: fixed([sha("8")]) });
    sc.settle();
    const pass = sc.view().byKey.get(nits)!.at(-1)!.job;
    sc.complete(`import:${pass}`, { output: imported(sha("8"), "Bug 999 - Fix a, r=smaug.", ["a/test_a.js"], 999).map((c) => ({ ...c, revision: 101 })) });
    sc.settle();
    sc.complete(`msg:p-test-a:${sha("8")}`, { output: "m" });
    sc.settle();
    sc.complete(`lint:p-test-a:${sha("8")}`, { output: lintOk });
    const next = sc.settle();
    assert.ok(!next.some((k) => k.startsWith("review:")), "no critical review of the nits pass");
    assert.ok(next.some((k) => k.startsWith("rewrite-review:root:")), next.join(", "));
  });
  it("an answer whose author still has its item's patch that landed since is resubmitted, not held for that patch to join the stack", () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("needs-revision", [{ id: 7, author: "smaug", text: "Use waitForCondition", done: false, length: 1 }], "blocking") });
    const [classify] = sc.settle();
    sc.complete(classify, { report: { comments: [{ id: 7, kind: "change request", impliesChange: true }], feedback: [] } });
    const [address] = sc.settle();
    // Its first commit, an earlier patch of the item on its own revision, landed: its worktree, on older central, has it.
    const job = sc.complete(address, { report: { state: "addressed", summary: "s", commits: [sha("6"), sha("7")], replies: [], feedback: [] } });
    sc.settle();
    sc.complete(`import:${job}`, {
      output: [
        { ...imported(sha("6"), "Bug 998 - Wait for it, r=smaug.", ["a/head.js"], 998)[0], revision: 102 },
        { ...imported(sha("7"), "Bug 999 - Fix a, r=smaug.", ["a/test_a.js"], 999)[0], revision: 101 },
      ],
    });
    let started = sc.settle();
    const landed = Object.values(sc.state().patches).find((p) => p.sha === sha("6"))!;
    sc.add({ type: "review-status", request: ID, patch: landed.id, revision: 102, status: "published", reviewers: [], comments: [], author: "me" });
    for (let n = 0; n < 6; n++, started = sc.settle()) {
      for (const k of started) {
        if (k.startsWith("msg:")) sc.complete(k, { output: "m" });
        else if (k.startsWith("lint:") || k.startsWith("lint-reply:")) sc.complete(k, { output: lintOk });
        else if (k.startsWith("review:")) sc.complete(k, { report: ok });
        else if (k.startsWith("test-plan:")) sc.complete(k, { report: { testPlan: "t", feedback: [] } });
      }
    }
    assert.ok(sc.view().byKey.has(`rewrite-review:root:${job}:v2`), [...sc.view().byKey.keys()].slice(-8).join(", "));
  });
});

describe("9. changes after submission", () => {
  // Its author runs for reason with a new commit, imported, linted and reviewed; started before or after the submission.
  function changed(reason: string, before = false): { sc: Scenario; job: string } {
    let sc: Scenario;
    const key = `author:i-test-a:${reason.replace(/\s+/g, "-")}:c-1`;
    const start = () => {
      const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", reason, { message: "m" }, "investigating");
      assert.ok(plan && plan !== "busy");
      plan.purpose.key = key;
      sc.startJob(plan);
    };
    if (before) {
      sc = submitting();
      sc.complete("reviewers:root", { output: { files: [], suggestions: [] } });
      const [check] = sc.settle();
      sc.complete(check, { output: { ok: true, failures: [] } });
      sc.add({ type: "submit-copied", request: ID, stack: "root" });
      sc.settle();
      // While you submit.
      start();
      sc.complete("import-submit:root:0", {
        output: [
          { ...imported(sha("e"), "Bug 22 - Fix test_b, r=smaug.", [], 22)[0], revision: 100 },
          { ...imported(sha("f"), "Bug 999 - Fix a, r=smaug.", [], 999)[0], revision: 101 },
        ],
      });
      sc.settle();
    } else {
      sc = inReview();
      start();
    }
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    const job = sc.complete(key, { report: fixed([sha("7")]) });
    sc.settle();
    sc.complete(`import:${job}`, { output: imported(sha("7"), "Bug 999 - Fix a, r=smaug.", ["a/test_a.js"], 999).map((c) => ({ ...c, revision: 101 })) });
    sc.settle();
    sc.complete(`msg:p-test-a:${sha("7")}`, { output: "m" });
    sc.settle();
    sc.complete(`lint:p-test-a:${sha("7")}`, { output: lintOk });
    sc.settle();
    sc.complete(`review:p-test-a:${job}`, { report: ok });
    return { sc, job };
  }

  it("a patch whose author changed its code since try verified it goes to try again; reworded, or for a reviewer, it doesn't", () => {
    const changedSince = (code: string, renamed = false, review?: "review" | "backed out" | "comment" | "nits") => {
      const sc = inReview();
      if (review === "backed out") sc.add({ type: "backout", request: ID, patch: "p-test-a", at: "2026-10-15T10:00:00Z", reason: "r", culprit: true });
      const verify = Object.values(sc.state().pushes).find((x) => x.rev && x.id !== "initial")!;
      // Its push had the stack's commits.
      const dry = sc.view().byKey.get(`dry-run:${verify.id}`)![0].job;
      sc.outputs.set(dry, JSON.stringify({ ...JSON.parse(sc.outputs.get(dry)!), commits: sc.state().stacks.root.order.map((pid) => sc.state().patches[pid].sha.slice(0, 12)) }));
      const first = sc.view().byKey.get("author:i-test-a:initial")![0].job;
      const imp = sc.view().byKey.get(`import:${first}`)![0].job;
      sc.outputs.set(imp, JSON.stringify(JSON.parse(sc.outputs.get(imp)!).map((c: object) => ({ ...c, patchId: "verified" }))));
      // Its author fixing another failure of its test.
      const reason = review === "comment" || review === "nits" ? review : "same test";
      const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", reason, { message: "m" }, "investigating");
      assert.ok(plan && plan !== "busy");
      plan.purpose.key = `author:i-test-a:${reason.replace(" ", "-")}:c-1`;
      // Or a reviewer's comments, addressed.
      if (review === "review" || review === "backed out") Object.assign(plan, { name: "address-review", purpose: { ...plan.purpose, patch: "p-test-a", comments: [] } });
      sc.startJob(plan);
      const job = sc.complete(plan.purpose.key, { report: review === "review" || review === "backed out" ? { state: "addressed", summary: "s", commits: [sha("7")], replies: [], feedback: [] } : fixed([sha("7")]) });
      sc.settle();
      sc.complete(`import:${job}`, { output: imported(sha("7"), "Bug 999 - Fix a, r=smaug.", ["a/test_a.js"], 999).map((c) => ({ ...c, revision: 101, patchId: code })) });
      sc.settle();
      if (renamed) {
        // Named otherwise since (another revision, its title): the same ask, not a new one.
        const p = sc.state().patches["p-test-a"];
        sc.add({ type: "patch", request: ID, patch: p.id, item: p.item!, sha: p.sha, worktree: p.worktree, title: "Bug 998 - Fix a, r=smaug.", bug: 998, revision: 105 });
        sc.settle();
      }
      return (sc.state().verifyAsked ?? []).filter((t) => /changed its code since its last try push/.test(t));
    };
    assert.deepEqual(changedSince("changed").map((t) => t.slice(0, 15)), ["Verify D101, wh"]);
    assert.deepEqual(changedSince("changed", true).map((t) => t.slice(0, 15)), ["Verify D101, wh"]);
    assert.deepEqual(changedSince("verified"), []);
    // A change a reviewer asked for: its author asks for a push when it's significant. Unless it was backed out before.
    assert.deepEqual(changedSince("changed", false, "review"), []);
    // So is one you asked for in a comment, or a critical reviewer's nits.
    assert.deepEqual(changedSince("changed", false, "comment"), []);
    assert.deepEqual(changedSince("changed", false, "nits"), []);
    assert.deepEqual(changedSince("changed", false, "backed out").map((t) => t.slice(0, 15)), ["Verify D101, wh"]);
  });

  it("a test plan keeps the pushes of a version its author's nits pass only reworded as this version's", () => {
    const thisVersion = (code: string) => {
      const sc = inReview();
      const verify = Object.values(sc.state().pushes).find((x) => x.rev && x.id !== "initial")!;
      const dry = sc.view().byKey.get(`dry-run:${verify.id}`)![0].job;
      sc.outputs.set(dry, JSON.stringify({ ...JSON.parse(sc.outputs.get(dry)!), commits: sc.state().stacks.root.order.map((pid) => sc.state().patches[pid].sha.slice(0, 12)) }));
      const first = sc.view().byKey.get("author:i-test-a:initial")![0].job;
      const imp = sc.view().byKey.get(`import:${first}`)![0].job;
      sc.outputs.set(imp, JSON.stringify(JSON.parse(sc.outputs.get(imp)!).map((c: object) => ({ ...c, patchId: "verified" }))));
      sc.showTestPlans = true;
      sc.settle();
      for (const j of sc.view().jobs.filter((j) => j.purpose.what === "test-plan" && !j.end)) sc.complete(j.purpose.key, { report: { testPlan: "- Try: [push](u) passed.", feedback: [] } });
      sc.settle();
      const before = sc.view().jobs.filter((j) => j.purpose.key.startsWith("test-plan:p-test-a:")).map((j) => j.job);
      const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "nits", { message: "m" }, "investigating");
      assert.ok(plan && plan !== "busy");
      plan.purpose.key = "author:i-test-a:nits:c-1";
      sc.startJob(plan);
      const job = sc.complete(plan.purpose.key, { report: fixed([sha("7")]) });
      sc.settle();
      sc.complete(`import:${job}`, { output: imported(sha("7"), "Bug 999 - Fix a, r=smaug.", ["a/test_a.js"], 999).map((c) => ({ ...c, revision: 101, patchId: code })) });
      sc.settle();
      sc.complete(`msg:p-test-a:${sha("7")}`, { output: "m" });
      sc.settle();
      sc.complete(`lint:p-test-a:${sha("7")}`, { output: lintOk });
      sc.settle();
      const plans = sc.view().jobs.filter((j) => j.purpose.key.startsWith("test-plan:p-test-a:"));
      return plans.filter((j) => !before.includes(j.job)).map((j) => JSON.parse(sc.plan(j.purpose.key).files![1].content).map((x: { thisVersion?: boolean; commit?: string; current?: string }) => [x.thisVersion, x.commit?.slice(0, 1), x.current?.slice(0, 1)]));
    };
    assert.deepEqual(thisVersion("verified"), [[[true, undefined, undefined]]]);
    // Another version: the commit it had and this one, for its writer to judge what changed since.
    assert.deepEqual(thisVersion("changed"), [[[false, "f", "7"]]]);
  });

  it("a patch's changed code pushed on its own (its item's push, on today's central) needs no stack push", () => {
    const run = (own: boolean) => {
      const sc = inReview();
      const verify = Object.values(sc.state().pushes).find((x) => x.rev && x.id !== "initial")!;
      const dry = sc.view().byKey.get(`dry-run:${verify.id}`)![0].job;
      sc.outputs.set(dry, JSON.stringify({ ...JSON.parse(sc.outputs.get(dry)!), commits: sc.state().stacks.root.order.map((pid) => sc.state().patches[pid].sha.slice(0, 12)) }));
      const first = sc.view().byKey.get("author:i-test-a:initial")![0].job;
      const imp = sc.view().byKey.get(`import:${first}`)![0].job;
      sc.outputs.set(imp, JSON.stringify(JSON.parse(sc.outputs.get(imp)!).map((c: object) => ({ ...c, patchId: "verified" }))));
      const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "same test", { message: "m" }, "investigating");
      assert.ok(plan && plan !== "busy");
      plan.purpose.key = "author:i-test-a:same-test:c-1";
      sc.startJob(plan);
      const job = sc.complete(plan.purpose.key, { report: fixed([sha("7")]) });
      sc.settle();
      sc.complete(`import:${job}`, { output: imported(sha("7"), "Bug 999 - Fix a, r=smaug.", ["a/test_a.js"], 999).map((c) => ({ ...c, revision: 101, patchId: "changed" })) });
      sc.settle();
      if (own) {
        // Its commit, cherry-picked onto its own try branch, is what that push had.
        sc.startJob({ purpose: { key: "try-branch:asked:i-test-a-x", what: "try-branch" }, kind: "script", name: "stack.ts assemble", cwd: `/wt/${ID}-root`, cli: { tool: "stack.ts", args: [] } });
        sc.complete("try-branch:asked:i-test-a-x", { output: { branch: "b", head: sha("9"), commits: [{ sha: sha("7"), newSha: sha("9") }] } });
        sc.startJob({ purpose: { key: "dry-run:own", what: "dry-run", push: "own" }, kind: "script", name: "try.ts dry-run", cwd: `/wt/${ID}-root`, cli: { tool: "try.ts", args: [] } });
        sc.complete("dry-run:own", { output: { command: ["./mach", "try", "fuzzy"], taskCount: 4, tasks: [], tryTaskConfig: {}, commits: [sha("9").slice(0, 12)], warnings: [] } });
        sc.add({ type: "try-pushed", request: ID, push: "own", rev: "abc", url: "u" });
      }
      sc.complete(`msg:p-test-a:${sha("7")}`, { output: "m" });
      sc.settle();
      sc.complete(`lint:p-test-a:${sha("7")}`, { output: lintOk });
      sc.settle();
      sc.complete(`review:p-test-a:${job}`, { report: ok });
      // A stack push starts with what changed since the last one.
      return sc.settle().filter((k) => k.startsWith("since:root:") || k.startsWith("plan:verify:"));
    };
    assert.equal(run(false).length, 1);
    assert.deepEqual(run(true), []);
  });

  it("a push planned for a patch's changed code waiting for you goes once a push being made has that code", () => {
    const sc = inReview();
    const verify = Object.values(sc.state().pushes).find((x) => x.rev && x.id !== "initial")!;
    const dry = sc.view().byKey.get(`dry-run:${verify.id}`)![0].job;
    sc.outputs.set(dry, JSON.stringify({ ...JSON.parse(sc.outputs.get(dry)!), commits: sc.state().stacks.root.order.map((pid) => sc.state().patches[pid].sha.slice(0, 12)) }));
    const first = sc.view().byKey.get("author:i-test-a:initial")![0].job;
    const imp = sc.view().byKey.get(`import:${first}`)![0].job;
    sc.outputs.set(imp, JSON.stringify(JSON.parse(sc.outputs.get(imp)!).map((c: object) => ({ ...c, patchId: "verified" }))));
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "same test", { message: "m" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:same-test:c-1";
    sc.startJob(plan);
    const job = sc.complete(plan.purpose.key, { report: fixed([sha("7")]) });
    sc.settle();
    sc.complete(`import:${job}`, { output: imported(sha("7"), "Bug 999 - Fix a, r=smaug.", ["a/test_a.js"], 999).map((c) => ({ ...c, revision: 101, patchId: "changed" })) });
    sc.settle();
    sc.complete(`msg:p-test-a:${sha("7")}`, { output: "m" });
    sc.settle();
    sc.complete(`lint:p-test-a:${sha("7")}`, { output: lintOk });
    sc.settle();
    sc.complete(`review:p-test-a:${job}`, { report: ok });
    const since = sc.settle().find((k) => k.startsWith("since:root:"))!;
    sc.complete(since, { output: { changes: [], removed: [] } });
    const planKey = sc.settle().find((k) => k.startsWith("plan:verify:root:"))!;
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const asked = sc.settle().find((k) => k.startsWith("dry-run:"))!;
    const push = sc.purpose(asked).push!;
    sc.complete(asked, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [sha("7")], warnings: [] } });
    sc.settle();
    assert.ok(sc.open().includes(`approve-push:${push}`));
    // Another push with that code, approved, is being pushed (landing at Lando, no revision yet).
    sc.startJob({ purpose: { key: "dry-run:other", what: "dry-run", push: "other" }, kind: "script", name: "try.ts dry-run", cwd: `/wt/${ID}-root`, cli: { tool: "try.ts", args: [] } });
    sc.complete("dry-run:other", { output: { command: ["./mach", "try", "fuzzy"], taskCount: 4, tasks: [], tryTaskConfig: {}, commits: [sha("7").slice(0, 12)], warnings: [] } });
    sc.startJob({ purpose: { key: "push:other", what: "push", push: "other" }, kind: "script", name: "try.ts push", cwd: `/wt/${ID}-root`, cli: { tool: "try.ts", args: [] } });
    sc.settle();
    assert.equal(sc.state().pushes[push].declined, "not needed anymore: a push since has what it was asked for");
  });

  it("a patch not submitted yet whose author fixed what try found goes to try again with the fix", () => {
    const sc = verified();
    const verify = Object.values(sc.state().pushes).find((x) => x.rev && x.id !== "initial")!;
    const dry = sc.view().byKey.get(`dry-run:${verify.id}`)![0].job;
    sc.outputs.set(dry, JSON.stringify({ ...JSON.parse(sc.outputs.get(dry)!), commits: sc.state().stacks.root.order.map((pid) => sc.state().patches[pid].sha.slice(0, 12)) }));
    const first = sc.view().byKey.get("author:i-test-a:initial")![0].job;
    const imp = sc.view().byKey.get(`import:${first}`)![0].job;
    sc.outputs.set(imp, JSON.stringify(JSON.parse(sc.outputs.get(imp)!).map((c: object) => ({ ...c, patchId: "pushed" }))));
    assert.equal(sc.state().patches["p-test-a"].revision, undefined);
    // Its fix for what that push found.
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "try", { message: "m" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = `author:i-test-a:try:${verify.id}`;
    sc.startJob(plan);
    const job = sc.complete(plan.purpose.key, { report: fixed([sha("7")]) });
    sc.settle();
    sc.complete(`import:${job}`, { output: imported(sha("7"), "Bug 999 - Fix a, r=smaug.", ["a/test_a.js"], 999).map((c) => ({ ...c, patchId: "fixed" })) });
    sc.settle();
    assert.equal((sc.state().verifyAsked ?? []).filter((t) => /changed its code since its last try push/.test(t)).length, 1);
  });

  it("an author run putting a submitted patch's code back to what Phabricator has gets no critical review", () => {
    const sc = inReview();
    // The code of the author run you submitted.
    const first = sc.view().byKey.get("author:i-test-a:initial")![0].job;
    const imp = sc.view().byKey.get(`import:${first}`)![0].job;
    sc.outputs.set(imp, JSON.stringify(JSON.parse(sc.outputs.get(imp)!).map((c: object) => ({ ...c, patchId: "sent" }))));
    sc.complete("poll:0", { output: polled("needs-review", [], "pending") });
    const run = (n: number, code: string, review?: object, key = `author:i-test-a:continue:c-${n}`) => {
      sc.now += 60_000;
      if (!sc.view().byKey.has(key)) {
        const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "m" }, "investigating");
        assert.ok(plan && plan !== "busy");
        plan.purpose.key = key;
        sc.startJob(plan);
      }
      const job = sc.complete(key, { report: fixed([sha(String(n))]) });
      sc.settle();
      sc.complete(`import:${job}`, { output: imported(sha(String(n)), "Bug 999 - Fix a, r=smaug.", ["a/test_a.js"], 999).map((c) => ({ ...c, revision: 101, patchId: code })) });
      sc.settle();
      sc.complete(`msg:p-test-a:${sha(String(n))}`, { output: "m" });
      sc.settle();
      sc.complete(`lint:p-test-a:${sha(String(n))}`, { output: lintOk });
      const started = sc.settle();
      if (review) sc.complete(`review:p-test-a:${job}`, { report: review });
      return { job, started };
    };
    // A change a critical review found a must-fix in, then its author puts it back.
    const changed = run(7, "changed", { verdict: "findings", findings: [{ severity: "must-fix", text: "wrong" }], feedback: [] });
    assert.deepEqual(changed.started, [`review:p-test-a:${changed.job}`]);
    assert.deepEqual(sc.settle(), [`author:i-test-a:review:${changed.job}`]);
    const { job, started } = run(8, "sent", undefined, `author:i-test-a:review:${changed.job}`);
    assert.deepEqual(started, [`rewrite-review:root:${job}:v2`]);
  });

  for (const reason of ["continue", "comment", "stack comments", "asked push", "try"]) {
    it(`an author run for ${reason} after the submission is put in the stack, and asks you to resubmit`, () => {
      const { sc, job } = changed(reason);
      assert.deepEqual(sc.settle(), [`rewrite-review:root:${job}:v2`]);
      const rw = sc.plan(`rewrite-review:root:${job}:v2`);
      assert.deepEqual(JSON.parse(rw.files![0].content)[sha("7")], { revision: "https://phabricator.services.mozilla.com/D101" });
      sc.complete(`rewrite-review:root:${job}:v2`, { output: { mapping: { [sha("e")]: sha("e"), [sha("7")]: sha("8") } } });
      const [inter] = sc.settle();
      assert.equal(inter, `interdiff:p-test-a:${job}:${sha("f").slice(0, 12)}:msg`);
      assert.deepEqual(sc.plan(inter).cli?.args.slice(-2), [sha("f"), sha("8")]);
      sc.complete(inter, { output: { diff: "-a\n+b\n", method: "same-parent" } });
      sc.settle();
      const n = sc.state().needsUser.find((x) => x.key.startsWith("resubmit:"))!;
      assert.equal(n.action, "Resubmit D101");
      assert.equal(n.detail, "changed by its author since you submitted it (fixed), and re-reviewed (Opus) · interdiff below", "with why, in its author's words");
      assert.equal(sc.state().items["i-test-a"].state, "waiting for review");
      // Dismissed (it lands as it is): not asked again.
      sc.add({ type: "user-done", request: ID, key: n.key });
      sc.settle();
      assert.ok(!sc.open().some((k) => k.startsWith("resubmit:")));
    });
  }

  it("an answer leaving a patch's code as Phabricator has it, though rebased since its author's last run, gets no critical review", () => {
    const { sc, job } = changed("continue");
    sc.settle();
    sc.complete(`rewrite-review:root:${job}:v2`, { output: { mapping: { [sha("e")]: sha("e"), [sha("7")]: sha("8") } } });
    sc.settle();
    sc.complete(`interdiff:p-test-a:${job}:${sha("f").slice(0, 12)}:msg`, { output: { diff: "-a\n+b\n", method: "same-parent" } });
    sc.settle();
    sc.add({ type: "submit-copied", request: ID, stack: "root" });
    const review = sc.state().patches["p-test-a"].review!;
    sc.add({ type: "review-status", request: ID, patch: "p-test-a", ...review, diff: { id: 2, commit: sha("8"), created: new Date(sc.now).toISOString() } });
    sc.settle();
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "m" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-2";
    sc.startJob(plan);
    const again = sc.complete(plan.purpose.key, { report: fixed([sha("9")]) });
    sc.settle();
    // Rebased: its earlier import's patch-id differs, Phabricator's is the same.
    sc.complete(`import:${again}`, { output: imported(sha("9"), "Bug 999 - Fix a, r=smaug.", ["a/test_a.js"], 999).map((c) => ({ ...c, revision: 101, patchId: "same code" })) });
    sc.settle();
    sc.complete(`msg:p-test-a:${sha("9")}`, { output: "m" });
    sc.settle();
    // Earlier versions ran it in the author's worktree: freed since, it couldn't start twice. It's made again where it can.
    for (let n = 0; n < 2; n++) {
      sc.startJob({ purpose: { key: `patch-id:${sha("8")}`, what: "patch-id", item: "i-test-a" }, kind: "script", name: "stack.ts patch-id", item: "i-test-a", cwd: "/wt/gone", cli: { tool: "stack.ts", args: ["patch-id"] } });
      sc.complete(`patch-id:${sha("8")}`, { exitCode: 1, error: `job-wrapper: cannot run ["node"] in /wt/gone: spawn node ENOENT` });
    }
    sc.complete(`lint:p-test-a:${sha("9")}`, { output: lintOk });
    sc.settle();
    assert.ok(!sc.open().some((k) => k.startsWith("failed:")));
    // In the repository: the author's worktree may have been freed since it wrote the commit.
    assert.deepEqual([sc.plan(`patch-id:${sha("8")}`).cwd, sc.plan(`patch-id:${sha("8")}`).cli?.args], ["/ff", ["patch-id", "--cwd", "/ff", sha("8")]]);
    assert.equal(sc.plan(`msg:p-test-a:${sha("9")}`).cwd, "/ff");
    sc.complete(`patch-id:${sha("8")}`, { output: { patchId: "same code" } });
    assert.deepEqual(sc.settle(), [`rewrite-review:root:${again}:v2`]);
  });

  it("once Phabricator has the resubmitted commit, the next change's interdiff is against it", () => {
    const { sc, job } = changed("continue");
    sc.settle();
    sc.complete(`rewrite-review:root:${job}:v2`, { output: { mapping: { [sha("e")]: sha("e"), [sha("7")]: sha("8") } } });
    sc.settle();
    sc.complete(`interdiff:p-test-a:${job}:${sha("f").slice(0, 12)}:msg`, { output: { diff: "-a\n+b\n", method: "same-parent" } });
    sc.settle();
    sc.add({ type: "submit-copied", request: ID, stack: "root" });
    assert.equal(sc.state().patches["p-test-a"].sentSha, sha("8"));
    // Its next poll shows the diff moz-phab made from it.
    const review = sc.state().patches["p-test-a"].review!;
    sc.add({ type: "review-status", request: ID, patch: "p-test-a", ...review, diff: { id: 2, commit: sha("8"), created: new Date(sc.now).toISOString() } });
    sc.settle();
    // Its author changes it again.
    const plan = resumeAuthorPlan(sc.state(), sc.view(), "i-test-a", "continue", { message: "m" }, "investigating");
    assert.ok(plan && plan !== "busy");
    plan.purpose.key = "author:i-test-a:continue:c-2";
    sc.startJob(plan);
    const again = sc.complete(plan.purpose.key, { report: fixed([sha("9")]) });
    sc.settle();
    sc.complete(`import:${again}`, { output: imported(sha("9"), "Bug 999 - Fix a, r=smaug.", ["a/test_a.js"], 999).map((c) => ({ ...c, revision: 101 })) });
    sc.settle();
    sc.complete(`msg:p-test-a:${sha("9")}`, { output: "m" });
    sc.settle();
    sc.complete(`lint:p-test-a:${sha("9")}`, { output: lintOk });
    sc.settle();
    sc.complete(`patch-id:${sha("8")}`, { output: { patchId: "sent" } });
    sc.settle();
    sc.complete(`review:p-test-a:${again}`, { report: ok });
    assert.deepEqual(sc.settle(), [`rewrite-review:root:${again}:v2`]);
    sc.complete(`rewrite-review:root:${again}:v2`, { output: { mapping: { [sha("e")]: sha("e"), [sha("9")]: sha("a") } } });
    const inter = `interdiff:p-test-a:${again}:${sha("8").slice(0, 12)}:msg`;
    assert.deepEqual(sc.settle(), [inter]);
    assert.deepEqual(sc.plan(inter).cli?.args.slice(-2), [sha("8"), sha("a")]);
  });

  it("a patch whose author asks you something before its answer to its review goes on shows that answer's interdiff, asking no resubmit yet", () => {
    const sc = inReview();
    const [d100, d101] = polled("needs-review", [], "pending");
    sc.complete("poll:0", { output: [d100, { ...d101, diff: { id: 1, commit: sc.state().patches["p-test-a"].sha, created: "2026-10-15T09:00:00.000Z" } }] });
    sc.settle();
    const a = sc.state().patches["p-test-a"];
    // Its answer imported; its author then asks you something.
    sc.add({ type: "patch", request: ID, patch: a.id, item: a.item, sha: sha("7"), worktree: `/wt/${ID}-i-test-a`, title: a.title, bug: a.bug, revision: a.revision });
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "fix verified locally" });
    sc.add({ type: "needs-user", request: ID, key: "question:j-q", action: "Its author asks you", detail: "Land as is?", item: "i-test-a", job: "j-q" });
    const started = sc.settle();
    const inter = started.find((k) => k.startsWith("interdiff:p-test-a:phab-"));
    assert.ok(inter, "its interdiff against what Phabricator has");
    assert.equal(sc.plan(inter).cli?.args.at(-1), sha("7"));
    sc.complete(inter, { output: { diff: "-a\n+b\n", method: "same-parent" } });
    sc.settle();
    assert.ok(sc.state().patches["p-test-a"].interdiffFile, "on its row");
    assert.ok(!sc.open().some((k) => k.startsWith("resubmit:")), "your answer first");
  });

  it("an author run that started before the submission is neither rewritten nor resubmitted", () => {
    const { sc } = changed("continue", true);
    assert.ok(!sc.settle().some((k) => k.startsWith("rewrite-review:")));
    assert.ok(!sc.open().some((k) => k.startsWith("resubmit:")));
    assert.equal(sc.state().items["i-test-a"].state, "reviewed");
  });
});

describe("10. landing", () => {
  it("moves accepted patches to the bottom and asks you to land; done once everything has landed", () => {
    const sc = inReview();
    // Only D101 (p-test-a) accepted: D100 still waits for review.
    const [d100, d101] = polled("accepted");
    sc.complete("poll:0", { output: [{ ...d100, status: "needs-review", reviewers: [{ name: "smaug", status: "pending" }] }, d101] });
    sc.settle();
    assert.equal(sc.state().step, "landing");
    assert.deepEqual(sc.state().stacks.root.order, ["p-test-b", "p-test-a"]);
    const key = landingOrderKey(sc);
    sc.complete(key, { output: { order: ["p-test-a", "p-test-b"], flippedSoftDeps: [{ patch: "p-test-b", needs: "p-test-a", kind: "soft", reason: "shares a helper", source: "agent" }], landable: ["p-test-a"] } });
    sc.add({ type: "needs-user", request: ID, key: "failed:j-old", action: "Conflict while moving landable patches down", detail: "", stack: "root" });
    const [rewrite] = sc.settle();
    assert.match(rewrite, /^rewrite-land:root:/);
    assert.ok(sc.plan(rewrite).cli!.args.includes("--fetch"), "on the latest central");
    assert.deepEqual(JSON.parse(sc.plan(rewrite).files![0].content), { [sha("e")]: { revision: "https://phabricator.services.mozilla.com/D100" }, [sha("f")]: { revision: "https://phabricator.services.mozilla.com/D101" } });
    sc.complete(rewrite, { output: { mapping: { [sha("f")]: sha("5"), [sha("e")]: sha("6") } } });
    const [adapt] = sc.settle().filter((k) => !k.startsWith("autoland-touching:") && !k.startsWith("deps:"));
    assert.ok(!sc.open().includes("failed:j-old"), "an earlier reorder's conflict goes once one goes through");
    assert.equal(sc.plan(adapt).name, "adapt-soft-dep");
    assert.deepEqual(sc.plan(adapt).agent?.vars, { patchA: sha("6"), patchB: sha("5"), reason: "shares a helper" });
    sc.complete(adapt, { report: { state: "adapted", commits: [sha("5"), sha("4")], summary: "s", feedback: [] } });
    const [refresh] = sc.settle();
    sc.complete(refresh, { output: [{ ...imported(sha("5"), "Bug 999 - Fix a, r=smaug.", [], 999)[0], revision: 101 }, { ...imported(sha("4"), "Bug 22 - Fix test_b, r=smaug.", [], 22)[0], revision: 100 }] });
    sc.settle();
    const flag = sc.state().needsUser.find((n) => n.key.startsWith("land:root:"))!;
    assert.match(flag.key, /^land:root:[0-9a-f]{10}$/, "keyed by the stack's order");
    assert.equal(flag.action, "Stack reordered: 1 landable patch moved to the bottom");
    assert.equal(flag.detail, "Run moz-phab reorg so Phabricator has the new order (1 soft dependency adapted).");
    assert.equal(flag.stack, "root");
    // Cleared by the factory meanwhile (a patch back in review for a while), the same order again: asked again.
    sc.add({ type: "user-done", request: ID, key: flag.key, byFactory: true });
    sc.settle();
    const again = sc.state().needsUser.filter((n) => n.key.startsWith("land:root:"));
    assert.equal(again.length, 1);
    assert.match(again[0].key, new RegExp(`^${flag.key}:again-\\d+$`));
    assert.equal(again[0].action, flag.action);

    sc.now += 3 * HOUR;
    sc.settle();
    sc.complete("poll:1", { output: polled("published") });
    sc.settle();
    const s = sc.state();
    assert.equal(s.step, "done");
    assert.equal(s.items["i-test-a"].state, "landed");
    // Worktrees go, removed from the main checkout, never from inside themselves.
    const removes = sc.view().jobs.filter((j) => j.purpose.what === "remove");
    assert.deepEqual(removes.map((j) => j.purpose.key).sort(), [`remove:${ID}-i-test-a`, `remove:${ID}-i-test-b`].sort(), "the stack's stays while its landings are watched");
    assert.ok(removes.every((j) => j.cwd === config.firefoxRepo));
    sc.now += 4 * 24 * 3_600_000;
    assert.ok(sc.settle().includes(`remove:${ID}-root`), "then goes");
  });
});

describe("10. landing: what's still checked on Phabricator", () => {
  it("waits twice as long after each refused poll, up to an hour", () => {
    const sc = inReview();
    const key = () => sc.view().jobs.findLast((j) => j.purpose.key.startsWith("poll:"))?.purpose.key;
    const k0 = key()!;
    sc.complete(k0, { exitCode: 1, error: "differential.revision.search: HTTP 429" });
    sc.now += 15 * 60_000;
    sc.settle();
    assert.equal(key(), k0, "not after 15 minutes: it waits 20");
    sc.now += 6 * 60_000;
    sc.settle();
    assert.notEqual(key(), k0);
  });

  it("tries again a minute after a poll that couldn't reach Phabricator (no network yet), then doubling", () => {
    const sc = inReview();
    const key = () => sc.view().jobs.findLast((j) => j.purpose.key.startsWith("poll:"))?.purpose.key;
    const k0 = key()!;
    sc.complete(k0, { exitCode: 1, error: "fetch failed" });
    sc.now += 61_000;
    sc.settle();
    const k1 = key()!;
    assert.notEqual(k1, k0);
    sc.complete(k1, { exitCode: 1, error: "curl: (6) Could not resolve host: phabricator.services.mozilla.com" });
    sc.now += 61_000;
    sc.settle();
    assert.equal(key(), k1, "2 minutes after the second");
    sc.now += 60_000;
    sc.settle();
    assert.notEqual(key(), k1);
  });

  it("stops checking a revision a day after it landed: no backout comes that late", () => {
    const sc = inReview();
    const [d100, d101] = polled("accepted");
    sc.complete("poll:0", { output: [{ ...d100, status: "published" }, { ...d101, status: "needs-review", reviewers: [{ name: "smaug", status: "pending" }] }] });
    sc.settle();
    const lastPoll = () => sc.plan(sc.view().jobs.findLast((j) => j.purpose.key.startsWith("poll:"))!.purpose.key).cli!.args;
    const pollArgs = () => lastPoll().slice(0, lastPoll().indexOf("--previous"));
    sc.now += 4 * HOUR;
    sc.settle();
    assert.deepEqual(pollArgs(), ["poll", "D100", "D101"], "within a day: a backout may still reopen it");
    // With what the last poll read: what Phabricator hasn't modified since isn't read again.
    assert.match(lastPoll().at(-1)!, /\/jobs\/[^/]+\/out\.log$/);
    sc.complete(sc.view().jobs.findLast((j) => j.purpose.key.startsWith("poll:"))!.purpose.key, { output: [{ ...d100, status: "published" }, { ...d101, status: "needs-review", reviewers: [{ name: "smaug", status: "pending" }] }] });
    sc.now += 24 * HOUR;
    sc.settle();
    assert.deepEqual(pollArgs(), ["poll", "D101"]);
  });
});

describe("10. landing: a dependency outside the stack", () => {
  it("is removed for good once the order found the base has the commit it names", () => {
    const sc = inReview();
    const dep = { patch: "p-test-b", needs: "Bug 2088484 (D339216, 63102f7198e7)", kind: "hard", reason: "r", source: "agent" } as const;
    sc.add({ type: "dep", request: ID, dep });
    sc.complete("poll:0", { output: polled("accepted") });
    sc.settle();
    const key = landingOrderKey(sc);
    assert.deepEqual(sc.plan(key).cli?.args.slice(-4), ["--cwd", `/wt/${ID}-root`, "--base", "origin/main"]);
    sc.complete(key, { output: { order: sc.state().stacks.root.order, flippedSoftDeps: [], landable: sc.state().stacks.root.order, metDeps: [dep] } });
    sc.settle();
    assert.deepEqual(sc.state().patches["p-test-b"].deps, []);
  });
  it("is met once the patch it names landed, and removed for good", () => {
    const sc = inReview();
    const { deps: _d, review: _r, replyDrafts: _rd, id: _id, ...fields } = sc.state().patches["p-test-a"];
    sc.add({ type: "patch", request: ID, patch: "p-landed", ...fields, sha: sha("9"), revision: 99 });
    sc.add({ type: "review-status", request: ID, patch: "p-landed", revision: 99, status: "published", reviewers: [{ name: "smaug", status: "accepted" }], comments: [] });
    sc.add({ type: "dep", request: ID, dep: { patch: "p-test-b", needs: "p-landed", kind: "hard", reason: "r", source: "reviewer" } });
    sc.complete("poll:0", { output: polled("accepted") });
    sc.settle();
    const input = JSON.parse(sc.plan(landingOrderKey(sc)).files![0].content);
    assert.deepEqual(input.deps, []);
    assert.deepEqual(sc.state().patches["p-test-b"].deps, []);
  });
});

describe("10. landing: one fix's patches", () => {
  it("are ordered by the textual deps found on the stack as it is now, which replace those found on an earlier order", () => {
    const sc = inReview();
    const [first, second] = sc.state().stacks.root.order;
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...fields } = sc.state().patches[second];
    sc.add({ type: "patch", request: ID, patch: id, ...fields, item: sc.state().patches[first].item });
    // Found on an earlier order: the first needed the second.
    sc.add({ type: "dep", request: ID, dep: { patch: first, needs: second, kind: "hard", reason: "stale", source: "textual" } });
    sc.complete("poll:0", { output: polled("accepted") });
    sc.settle();
    const deps = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("deps:root:landing:"))!.purpose.key;
    assert.ok(!sc.view().jobs.some((j) => j.purpose.key.startsWith("order-landable:")), "ordered once they're found");
    const st = sc.state().stacks.root;
    assert.deepEqual(sc.plan(deps).cli!.args.slice(1), ["--cwd", st.worktree, "--base", st.base ?? "origin/main"]);
    const shaOf = (pid: string) => sc.state().patches[pid].sha;
    sc.complete(deps, { output: [{ patch: shaOf(second), needs: shaOf(first), kind: "hard", reason: "doesn't apply without it", source: "textual" }] });
    sc.settle();
    const input = JSON.parse(sc.plan(landingOrderKey(sc)).files![0].content);
    assert.deepEqual(input.deps.map((d: { patch: string; needs: string }) => [d.patch, d.needs]), [[second, first]]);
  });
  it("aren't made to need each other when nothing found says they do", () => {
    const sc = inReview();
    const [first, second] = sc.state().stacks.root.order;
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...fields } = sc.state().patches[second];
    sc.add({ type: "patch", request: ID, patch: id, ...fields, item: sc.state().patches[first].item });
    sc.complete("poll:0", { output: polled("accepted") });
    sc.settle();
    const input = JSON.parse(sc.plan(landingOrderKey(sc)).files![0].content);
    assert.deepEqual(input.deps, []);
  });
});

describe("10. landing: adapting a soft dependency", () => {
  it("refuses a branch whose commits an agent reordered: each patch would take the other's revision", () => {
    const sc = inReview();
    const [d100, d101] = polled("accepted");
    sc.complete("poll:0", { output: [{ ...d100, status: "needs-review", reviewers: [{ name: "smaug", status: "pending" }] }, d101] });
    sc.settle();
    const key = landingOrderKey(sc);
    sc.complete(key, { output: { order: ["p-test-a", "p-test-b"], flippedSoftDeps: [{ patch: "p-test-b", needs: "p-test-a", kind: "soft", reason: "shares a helper", source: "agent" }], landable: ["p-test-a"] } });
    const [rewrite] = sc.settle().filter((k) => !k.startsWith("deps:"));
    sc.complete(rewrite, { output: { mapping: { [sha("f")]: sha("5"), [sha("e")]: sha("6") } } });
    const [adapt] = sc.settle().filter((k) => !k.startsWith("autoland-touching:") && !k.startsWith("deps:"));
    sc.complete(adapt, { report: { state: "adapted", commits: [sha("4"), sha("5")], summary: "swapped them back", feedback: [] } });
    const [refresh] = sc.settle();
    const [a, b] = ["p-test-a", "p-test-b"].map((pid) => sc.state().patches[pid].title);
    assert.throws(() => sc.complete(refresh, { output: [{ ...imported(sha("4"), b, [], 22)[0] }, { ...imported(sha("5"), a, [], 999)[0] }] }), /isn't|aren't in the stack's order/);
  });
});

describe("10. landing: an item partly submitted", () => {
  it("isn't landed while one of its patches isn't submitted yet, even once all its submitted ones landed", () => {
    const sc = inReview();
    sc.add({ type: "patch", request: ID, patch: "p-test-b-2", item: "i-test-b", sha: sha("9"), worktree: "/wt/b", title: "Bug XXXXXXX - More, r=x.", bug: null } as never);
    sc.add({ type: "item-patches", request: ID, item: "i-test-b", job: "j-x", patches: ["p-test-b", "p-test-b-2"] });
    const [d100, d101] = polled("accepted");
    sc.complete("poll:0", { output: [{ ...d100, status: "published" }, { ...d101, status: "published" }] });
    sc.settle();
    const s = sc.state();
    assert.equal(s.patches["p-test-b"].review?.status, "published");
    assert.notEqual(s.items["i-test-b"].state, "landed");
  });
});

describe("10. landing: worktrees", () => {
  it("a landed item's worktree goes 4 hours after it landed, while the request goes on", () => {
    const sc = inReview();
    const [d100, d101] = polled("accepted");
    sc.complete("poll:0", { output: [{ ...d100, status: "needs-review", reviewers: [{ name: "smaug", status: "pending" }] }, { ...d101, status: "published" }] });
    sc.settle();
    assert.equal(sc.state().items["i-test-a"].state, "landed");
    assert.ok(!sc.view().byKey.has(`remove:${ID}-i-test-a`), "not while a backout may still come");
    sc.now += 3 * HOUR;
    sc.settle();
    assert.ok(!sc.view().byKey.has(`remove:${ID}-i-test-a`));
    sc.now += 2 * HOUR;
    sc.settle();
    assert.ok(sc.view().byKey.has(`remove:${ID}-i-test-a`));
    assert.ok(!sc.view().byKey.has(`remove:${ID}-i-test-b`), "its sibling still in review keeps its own");
  });
});

describe("10. landing: a landed patch with nothing landable", () => {
  const landedOne = () => {
    const sc = inReview();
    const [d100, d101] = polled("accepted");
    // D101 landed, D100 accepted but can't land (a hard dep on one in review, say).
    sc.complete("poll:0", { output: [d100, { ...d101, status: "published" }] });
    sc.settle();
    const key = landingOrderKey(sc);
    sc.complete(key, { output: { order: ["p-test-b"], flippedSoftDeps: [], landable: [] } });
    const rewrite = sc.settle().find((k) => k.startsWith("rewrite-land:"))!;
    // Rebuilt on central with the landed one at the bottom: the patches above it may build on it.
    assert.equal(sc.plan(rewrite).cli!.args[sc.plan(rewrite).cli!.args.indexOf("--order") + 1], `${sha("f")},${sha("e")}`);
    return { sc, rewrite };
  };

  it("leaves the stack once central has it: rebuilt without it, nothing asked of you", () => {
    const { sc, rewrite } = landedOne();
    sc.complete(rewrite, { output: { mapping: { [sha("e")]: sha("6") }, empty: [sha("f")] } });
    sc.settle();
    assert.deepEqual(sc.state().stacks.root.order, ["p-test-b"]);
    assert.deepEqual(sc.open().filter((k) => k.startsWith("land:")), []);
  });

  it("stays at the bottom of the stack while only autoland has it", () => {
    const { sc, rewrite } = landedOne();
    sc.complete(rewrite, { output: { mapping: { [sha("f")]: sha("5"), [sha("e")]: sha("6") }, empty: [] } });
    sc.settle();
    assert.deepEqual(sc.state().stacks.root.order, ["p-test-a", "p-test-b"]);
    assert.deepEqual(sc.open().filter((k) => k.startsWith("failed:")), []);
  });
});

describe("10. landing: a rewrite while a patch changes", () => {
  it("leaves a patch its author answered meanwhile with the answer, not the rewrite's copy of the old commit", () => {
    const sc = inReview();
    // D101 (p-test-a) accepted, moved below D100 (p-test-b), whose author answers a review comment.
    const [d100, d101] = polled("accepted");
    sc.complete("poll:0", { output: [{ ...d100, status: "needs-review", reviewers: [{ name: "smaug", status: "pending" }] }, d101] });
    sc.settle();
    const key = landingOrderKey(sc);
    sc.complete(key, { output: { order: ["p-test-a", "p-test-b"], flippedSoftDeps: [], landable: ["p-test-a"] } });
    const rewrite = sc.settle().find((k) => k.startsWith("rewrite-land:"))!;
    // The answer, imported while the rewrite runs.
    const b = sc.state().patches["p-test-b"];
    sc.add({ type: "patch", request: ID, patch: b.id, item: b.item, sha: sha("9"), worktree: `/wt/${ID}-${b.item}`, title: b.title, bug: b.bug });
    sc.complete(rewrite, { output: { mapping: { [sha("e")]: sha("6"), [sha("f")]: sha("5") }, empty: [] } });
    sc.settle();
    assert.equal(sc.state().patches["p-test-b"].sha, sha("9"));
    assert.equal(sc.state().patches["p-test-a"].sha, sha("5"));
  });
});

describe("10. landing: the reorg flag", () => {
  const accepted = () => {
    const sc = inReview();
    sc.complete("poll:0", { output: polled("accepted") });
    sc.settle();
    return { sc, key: landingOrderKey(sc) };
  };

  it("asks for nothing when the landable patches are already at the bottom, and clears an earlier reorg flag; goes on the latest central once, as a patch switched to landable", () => {
    const { sc, key } = accepted();
    sc.add({ type: "needs-user", request: ID, key: "land:root:old", action: "Stack reordered", detail: "", stack: "root" });
    const order = sc.state().stacks.root.order;
    sc.complete(key, { output: { order, flippedSoftDeps: [], landable: ["p-test-b"] } });
    const [rewrite] = sc.settle();
    assert.match(rewrite, /^rewrite-land:root:/);
    assert.deepEqual(sc.plan(rewrite).cli?.args.slice(0, 1), ["rewrite"]);
    assert.ok(sc.plan(rewrite).cli?.args.includes("--fetch"), "on the latest central");
    sc.complete(rewrite, { output: { mapping: Object.fromEntries(order.map((pid) => [sc.state().patches[pid].sha, sc.state().patches[pid].sha])) } });
    assert.deepEqual(sc.settle(), []);
    assert.deepEqual(sc.open().filter((k) => k.startsWith("land:")), []);
  });

  it("says nothing about soft dependencies when none was adapted, and stays answered once you copied the reorg", () => {
    const { sc, key } = accepted();
    const order = [...sc.state().stacks.root.order].reverse();
    sc.complete(key, { output: { order, flippedSoftDeps: [], landable: [order[0]] } });
    const [rewrite] = sc.settle();
    sc.complete(rewrite, { output: { mapping: { [sha("f")]: sha("5"), [sha("e")]: sha("6") } } });
    sc.settle();
    const flag = sc.state().needsUser.find((n) => n.key.startsWith("land:root:"))!;
    assert.equal(flag.action, "Stack reordered: 1 landable patch moved to the bottom");
    assert.equal(flag.detail, "Run moz-phab reorg so Phabricator has the new order.");
    sc.add({ type: "user-done", request: ID, key: flag.key });
    sc.settle();
    assert.deepEqual(sc.open().filter((k) => k.startsWith("land:")), [], "not raised again");
  });

  const reordered = () => {
    const { sc, key } = accepted();
    const order = [...sc.state().stacks.root.order].reverse();
    sc.complete(key, { output: { order, flippedSoftDeps: [], landable: [order[0]] } });
    const [rewrite] = sc.settle();
    sc.complete(rewrite, { output: { mapping: { [sha("f")]: sha("5"), [sha("e")]: sha("6") } } });
    sc.settle();
    assert.ok(sc.open().some((k) => k.startsWith("land:root:")));
    return { sc, order };
  };
  it("asks no reorg once every patch is landable: the stack lands as Phabricator has it", () => {
    const { sc, order } = reordered();
    // Something that makes them landable changes (a dep): ordered again, the same order, one more landable.
    sc.add({ type: "dep", request: ID, dep: { patch: order[1], needs: "elsewhere", kind: "hard", reason: "r", source: "agent" } });
    sc.settle();
    const key = landingOrderKey(sc, (j) => !j.end);
    sc.complete(key, { output: { order: sc.state().stacks.root.order, flippedSoftDeps: [], landable: [...order] } });
    // Back in Phabricator's order, which lands as it is.
    const back = sc.settle().find((k) => k.startsWith("rewrite-land:"))!;
    const args = sc.plan(back).cli!.args;
    assert.equal(args[args.indexOf("--order") + 1], sc.state().stacks.root.submittedOrder!.map((pid) => sc.state().patches[pid].sha).join(","));
    assert.deepEqual(sc.state().needsUser.filter((n) => n.key.startsWith("land:root:")), [], "the earlier flag withdrawn");
  });

  const pollAgain = (sc: Scenario, out: unknown) => {
    sc.now += 3 * HOUR;
    sc.settle();
    sc.complete(sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("poll:"))!.purpose.key, { output: out });
    sc.settle();
  };

  it("asks again for the same order once Phabricator has another one again", () => {
    const { sc, order } = reordered();
    const [bottom, top] = order.map((pid) => sc.state().patches[pid].revision);
    const first = sc.open().find((k) => k.startsWith("land:root:"))!;
    pollAgain(sc, polled("accepted").map((r: { revision: number }) => ({ ...r, ...(r.revision === top ? { parent: bottom } : {}) })));
    assert.ok(!sc.open().includes(first), "answered by the reorg");
    // Phabricator's order changed back (a resubmit from elsewhere): the stack's order is asked for again.
    pollAgain(sc, polled("accepted").map((r: { revision: number }) => ({ ...r, ...(r.revision === bottom ? { parent: top } : {}) })));
    assert.ok(sc.open().some((k) => k.startsWith("land:root:")));
  });

  it("is answered by a reorg however you ran it: Phabricator's parents have the new order", () => {
    const { sc, order } = reordered();
    const [bottom, top] = order.map((pid) => sc.state().patches[pid].revision);
    pollAgain(sc, polled("accepted").map((r: { revision: number }) => ({ ...r, ...(r.revision === top ? { parent: bottom } : {}) })));
    assert.deepEqual(sc.open().filter((k) => k.startsWith("land:")), []);
  });

  it("is asked again when the reorg you ran from the page failed, until one succeeds", () => {
    const { sc } = reordered();
    const flag = sc.state().needsUser.find((n) => n.key.startsWith("land:root:"))!;
    const ran = (job: string, exitCode: number) => {
      sc.now += 60_000;
      sc.add({ type: "user-done", request: ID, key: sc.open().find((k) => k.startsWith("land:root:"))!, reorg: true });
      sc.add({ type: "job-started", request: ID, job, kind: "script", name: "moz-phab reorg", pid: 0, pidStartTime: 0, cmd: ["moz-phab reorg"], cwd: "/wt", codeVersion: "t", purpose: { key: `mozphab:${job}`, what: "mozphab", stack: "root" } } as EventInput);
      sc.add({ type: "job-finished", request: ID, job, exitCode, durationMs: 1 } as EventInput);
      sc.settle();
    };
    ran("j-r1", 1);
    assert.deepEqual(sc.open().filter((k) => k.startsWith("land:")), [`${flag.key}:failed-j-r1`]);
    assert.equal(sc.state().needsUser.find((n) => n.key === `${flag.key}:failed-j-r1`)!.action, flag.action);
    ran("j-r2", 1);
    assert.deepEqual(sc.open().filter((k) => k.startsWith("land:")), [`${flag.key}:failed-j-r2`]);
    ran("j-r3", 0);
    assert.deepEqual(sc.open().filter((k) => k.startsWith("land:")), []);
  });

  it("goes once its landable patch landed", () => {
    const { sc, order } = reordered();
    const landed = sc.state().patches[order[0]].revision;
    pollAgain(sc, polled("accepted").map((r: { revision: number }) => (r.revision === landed ? { ...r, status: "published" } : { ...r, status: "needs-review", reviewers: [{ name: "smaug", status: "pending" }] })));
    const ord = landingOrderKey(sc, (j) => !j.end);
    sc.complete(ord, { output: { order, flippedSoftDeps: [], landable: [] } });
    sc.settle();
    assert.deepEqual(sc.open().filter((k) => k.startsWith("land:")), []);
  });

  it("keeps the order you submitted (moz-phab or reorg) across stack events", () => {
    const { sc, key } = accepted();
    assert.deepEqual(sc.state().stacks.root.submittedOrder, ["p-test-b", "p-test-a"]);
    sc.complete(key, { output: { order: ["p-test-a", "p-test-b"], flippedSoftDeps: [], landable: ["p-test-a"] } });
    const [rewrite] = sc.settle();
    sc.complete(rewrite, { output: { mapping: { [sha("f")]: sha("5"), [sha("e")]: sha("6") } } });
    sc.settle();
    assert.deepEqual(sc.state().stacks.root.order, ["p-test-a", "p-test-b"]);
    assert.deepEqual(sc.state().stacks.root.submittedOrder, ["p-test-b", "p-test-a"], "kept on a stack event");
    const flag = sc.state().needsUser.find((n) => n.key.startsWith("land:root:"))!;
    sc.add({ type: "user-done", request: ID, key: flag.key, reorg: true });
    assert.deepEqual(sc.state().stacks.root.submittedOrder, ["p-test-a", "p-test-b"], "copying the reorg gives Phabricator the new order");
    // Another stack event keeps it.
    const { id, ...rest } = sc.state().stacks.root;
    sc.add({ type: "stack", request: ID, stack: id, ...rest, order: ["p-test-b", "p-test-a"] });
    assert.deepEqual(sc.state().stacks.root.submittedOrder, ["p-test-a", "p-test-b"]);
    sc.add({ type: "submit-copied", request: ID, stack: "root" });
    assert.deepEqual(sc.state().stacks.root.submittedOrder, ["p-test-b", "p-test-a"], "copying moz-phab submit records the order");
  });

  it("once every patch is landable, the stack goes back to its ranked order, the one you submitted, and the reorg is moot", () => {
    const sc = inReview();
    const [d100, d101] = polled("accepted");
    sc.complete("poll:0", { output: [{ ...d100, status: "needs-review", reviewers: [{ name: "smaug", status: "pending" }] }, d101] });
    sc.settle();
    const key = landingOrderKey(sc);
    sc.complete(key, { output: { order: ["p-test-a", "p-test-b"], flippedSoftDeps: [], landable: ["p-test-a"] } });
    const [rewrite] = sc.settle();
    sc.complete(rewrite, { output: { mapping: { [sha("f")]: sha("5"), [sha("e")]: sha("6") } } });
    sc.settle();
    assert.ok(sc.open().some((k) => k.startsWith("land:root:")));
    // D100 gets accepted too: landable patches keep their ranked order among themselves.
    sc.now += 10 * 60_000;
    sc.settle();
    sc.complete("poll:1", { output: polled("accepted") });
    sc.settle();
    const again = landingOrderKey(sc, (j) => j.purpose.key !== key);
    sc.complete(again, { output: { order: ["p-test-b", "p-test-a"], flippedSoftDeps: [], landable: ["p-test-b", "p-test-a"] } });
    const [back] = sc.settle();
    assert.equal(back, `rewrite-land:root:${again.split(":").at(-1)}:v6`);
    const args = sc.plan(back).cli!.args;
    assert.equal(args[args.indexOf("--order") + 1], [sha("6"), sha("5")].join(","));
    sc.complete(back, { output: { mapping: { [sha("6")]: sha("7"), [sha("5")]: sha("8") } } });
    sc.settle();
    assert.deepEqual(sc.state().stacks.root.order, ["p-test-b", "p-test-a"]);
    assert.deepEqual(sc.settle(), []);
    assert.deepEqual(sc.open().filter((k) => k.startsWith("land:")), [], "Phabricator has that order already");
  });

  it("a rewrite that failed twice asks you; once the stack's landing order needs no rewrite, it asks nothing", () => {
    const sc = inReview();
    const [d100, d101] = polled("accepted");
    sc.complete("poll:0", { output: [{ ...d100, status: "needs-review", reviewers: [{ name: "smaug", status: "pending" }] }, d101] });
    sc.settle();
    const key = landingOrderKey(sc);
    sc.complete(key, { output: { order: ["p-test-a", "p-test-b"], flippedSoftDeps: [], landable: ["p-test-a"] } });
    const [rewrite] = sc.settle();
    sc.complete(rewrite, { exitCode: 1, error: "a cherry-pick is in progress" });
    sc.settle();
    sc.complete(rewrite, { exitCode: 1, error: "a cherry-pick is in progress" });
    sc.settle();
    assert.equal(sc.open().filter((k) => k.startsWith("failed:")).length, 1);
    // D100 gets accepted too: the stack is rewritten in another order, which goes through.
    sc.now += 10 * 60_000;
    sc.settle();
    sc.complete("poll:1", { output: polled("accepted") });
    sc.settle();
    const again = landingOrderKey(sc, (j) => j.purpose.key !== key);
    sc.complete(again, { output: { order: ["p-test-a", "p-test-b"], flippedSoftDeps: [], landable: ["p-test-a", "p-test-b"] } });
    // Accepted on Phabricator in its order: the stack keeps that order, on the latest central (D100 switched to
    // landable), and the failure asks nothing.
    const onCentral = sc.settle().find((k) => k.startsWith("rewrite-land:"))!;
    assert.ok(onCentral);
    sc.complete(onCentral, { output: { mapping: {} } });
    sc.settle();
    assert.deepEqual(sc.open().filter((k) => k.startsWith("failed:") || k.startsWith("land:")), []);
  });

  it("asks for no reorg when the landing reorder gives back the order you submitted", () => {
    const { sc, key } = accepted();
    const { id, ...rest } = sc.state().stacks.root;
    sc.add({ type: "stack", request: ID, stack: id, ...rest, order: ["p-test-a", "p-test-b"] });
    sc.complete(key, { output: { order: ["p-test-b", "p-test-a"], flippedSoftDeps: [], landable: ["p-test-b"] } });
    const [rewrite] = sc.settle().filter((k) => !k.startsWith("deps:"));
    assert.match(rewrite, /^rewrite-land:root:/);
    sc.complete(rewrite, { output: { mapping: {} } });
    sc.settle();
    assert.deepEqual(sc.state().stacks.root.order, ["p-test-b", "p-test-a"]);
    assert.deepEqual(sc.open().filter((k) => k.startsWith("land:")), []);
  });
});

describe("burndown stack", () => {
  for (const folder of ["a", "a/"]) it(`is one stack for the request's folder (${folder}), its subfolders' groups included`, () => {
    const sc = new Scenario("burndown", { folder });
    sc.step();
    sc.settle();
    sc.complete("wt:signal", { output: { name: `${ID}-signal`, path: `/wt/${ID}-signal`, branch: `${ID}-signal` } });
    sc.settle();
    sc.complete("annotations", { output: [] });
    sc.settle();
    sc.complete("plan:verifypath", { report: { pushes: [], feedback: [] } });
    sc.settle();
    sc.complete("collect:folder:folder", { output: [failure("a/test_a.js", "boom"), failure("a/sub/test_b.js", "bang")] });
    sc.settle();
    sc.complete("cluster:folder:folder", { output: { groups: [group("ka", "a/test_a.js", "boom"), group("kb", "a/sub/test_b.js", "bang")], singles: [] } });
    sc.settle();
    const merge = sc.view().jobs.find((j) => j.purpose.key.startsWith("merge:") && !j.end)?.purpose.key;
    if (merge) {
      sc.complete(merge, { report: { groups: [group("ka", "a/test_a.js", "boom"), group("kb", "a/sub/test_b.js", "bang")].map((g) => ({ message: g.message, tests: g.tests, configs: g.configs, from: [g.key], reason: "unchanged" })), feedback: [] } });
      sc.settle();
    }
    investigating(sc, "i-test-a");
    investigating(sc, "i-test-b");
    reviewed(sc, "i-test-a", sha("1"), "a/test_a.js");
    reviewed(sc, "i-test-b", sha("2"), "a/sub/test_b.js");
    assert.deepEqual(sc.view().jobs.filter((j) => j.purpose.key.startsWith("wt:a")).map((j) => j.purpose.key), ["wt:a"]);
    sc.complete("wt:a", { output: { name: `${ID}-a`, path: `/wt/${ID}-a`, branch: `${ID}-a` } });
    const [assemble] = sc.settle();
    assert.deepEqual(sc.plan(assemble).cli?.args.slice(-2), [sha("1"), sha("2")]);
  });
});

describe("a stack of an earlier rule", () => {
  it("is dropped with its pushes waiting for your approval", () => {
    const sc = new Scenario("burndown", { folder: "a" });
    sc.add({ type: "stack", request: ID, stack: "a-sub", folder: "a/sub/", branch: `${ID}-a-sub`, worktree: `/wt/${ID}-a-sub`, order: [] });
    sc.add({ type: "job-started", request: ID, job: "j-dry", kind: "script", name: "try.ts dry-run", pid: 1, pidStartTime: 1, cmd: ["try.ts"], cwd: "/wt", codeVersion: "test", purpose: { key: "dry-run:a-sub-1", what: "dry-run", stack: "a-sub" } } as EventInput);
    sc.add({ type: "job-finished", request: ID, job: "j-dry", exitCode: 0, durationMs: 1 });
    for (const push of ["a-sub-1", "other-1"]) sc.add({ type: "try-planned", request: ID, push, purpose: "p", command: ["./mach", "try", "fuzzy"] });
    sc.add({ type: "needs-user", request: ID, key: "approve-push:a-sub-1", action: "Approve try push a-sub-1", detail: "" });
    sc.add({ type: "needs-user", request: ID, key: "approve-push:other-1", action: "Approve try push other-1", detail: "" });
    const events = sc.next().flatMap((a) => (a.type === "event" ? [a.event] : []));
    assert.deepEqual(events.filter((e) => e.type === "stack-dropped" || e.type === "try-declined").map((e) => e.type === "try-declined" ? e.push : e.type), ["stack-dropped", "a-sub-1"]);
  });
});

// Completes the running write-meta-bug agent, as the burndown's meta bug draft.
function metaDrafted(sc: Scenario, description = "Reviewers: patch by patch."): string {
  const key = sc.view().jobs.find((j) => !j.end && j.purpose.what === "meta-draft")!.purpose.key;
  sc.complete(key, { report: { description, feedback: [] } });
  sc.settle();
  return key;
}

describe("burndown verification", () => {
  // A burndown whose stack was verified on try with the DEBUG commit on top, waiting for its meta bug.
  const verified = (check = false, bug: number | null = null, result: "green" | "failures" = "green", conflict = false, removedSignal = false, rows: object[] = []) => {
    const sc = new Scenario("burndown", { folder: "a" });
    sc.step();
    sc.settle();
    sc.complete("wt:signal", { output: { name: `${ID}-signal`, path: `/wt/${ID}-signal`, branch: `${ID}-signal` } });
    sc.settle();
    sc.complete("annotations", { output: [{ manifest: "a/xpcshell.toml", test: "test_a.js", kind: "skip-if", condition: "os == 'win'", line: 2, commit: null, bug: null, commentBugs: [] }] });
    sc.settle();
    sc.complete("classify:0", { report: { kind: "flakiness", reason: "intermittent", feedback: [] } });
    sc.settle();
    // Only a DEBUG commit: nothing to review, the annotations item is done.
    sc.complete("author:i-annotations:initial", { report: { debug: sha("9"), summary: "un-skip", feedback: [] } });
    sc.settle();
    sc.complete("plan:unskip", { report: { pushes: [{ purpose: "reproduce", tryArgs: ["fuzzy", "-q", "xpcshell"], rebuild: 10 }], feedback: [] } });
    sc.settle();
    sc.complete("dry-run:unskip", { output: { command: ["./mach", "try", "fuzzy"], taskCount: 4, tasks: [], tryTaskConfig: {}, commits: [sha("9")], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: "approve-push:unskip" });
    sc.settle();
    sc.complete("push:unskip", { output: { rev: "def", landoJobId: 1, treeherderUrl: "t" } });
    sc.settle();
    assert.equal(sc.state().step, "work list");
    sc.complete("collect:folder:folder", { output: [] });
    sc.complete("watch:unskip", { output: "" });
    sc.add({ type: "try-finished", request: ID, push: "unskip", result: "failures", summary: "s" });
    sc.settle();
    sc.complete("try-table:unskip:final", { output: table() });
    sc.complete("collect:unskip:final", { output: [failure("a/test_a.js", "boom")] });
    sc.settle();
    sc.complete("cluster:unskip:final", { output: { groups: [group("ka", "a/test_a.js", "boom")], singles: [] } });
    investigating(sc, "i-test-a");
    reviewed(sc, "i-test-a", sha("1"), "a/test_a.js", bug ? { title: `Bug ${bug} - Fix a/test_a.js, r=smaug.`, bug } : {});
    sc.complete("wt:a", { output: { name: `${ID}-a`, path: `/wt/${ID}-a`, branch: `${ID}-a` } });
    sc.settle();
    const hash = sc.view().jobs.find((j) => j.purpose.what === "assemble")!.purpose.key.split(":")[2];
    sc.complete(`assemble:a:${hash}`, { output: { commits: [{ sha: sha("1"), newSha: sha("a") }] } });
    sc.settle();
    sc.complete(`deps:a:${hash}`, { output: [] });
    sc.complete(`effort:p-test-a:${sha("1")}`, { report: { effort: 1, reason: "r", feedback: [] } });
    sc.settle();
    sc.complete(keyOf(sc, `order:a:${hash}:`), { output: { order: ["p-test-a"], flippedSoftDeps: [] } });
    sc.settle();
    sc.complete(keyOf(sc, `review-stack:a:${hash}:`), { report: { findings: [], addDeps: [], removeDeps: [], feedback: [] } });
    sc.settle();
    sc.complete(`summary:a:${hash}`, { output: { markdown: "t", metaComment: "m" } });
    const started = sc.settle();
    const sync = started.find((k) => k.startsWith("sync:"))!;
    const tryBranch = started.find((k) => k.startsWith("try-branch:"))!;
    assert.equal(sc.state().step, "verify on try");
    metaDrafted(sc);
    if (removedSignal) {
      const name = `${ID}-signal`;
      sc.startJob({ purpose: { key: `remove:${name}`, what: "remove" }, kind: "script", name: "worktree.ts remove", cwd: config.firefoxRepo, cli: { tool: "worktree.ts", args: ["remove", name] } });
      sc.complete(`remove:${name}`, { output: { name, removed: true } });
    }
    if (check) assert.match(sync, /^sync:a:/, "its reviewers are right before you may submit");
    reviewersChecked(sc);
    sc.complete("reviewers:a", { output: { files: [], suggestions: [] } });

    // The stack branch plus the DEBUG commit, on a branch of its own: that's what try gets.
    if (check) assert.match(tryBranch, /^try-branch:a:[0-9a-f]{6}$/);
    const args = sc.plan(tryBranch).cli!.args;
    if (check) assert.deepEqual([args[0], args[4], ...args.slice(5)], ["assemble", `${ID}-a-try-${tryBranch.split(":")[2]}`, "--base", `${ID}-a`, "--leave-conflict", sha("9")]);
    if (conflict) {
      // The DEBUG commit conflicts with the stack's fix: resolve-conflict's commit is what goes to try.
      sc.complete(tryBranch, { output: { branch: args[4], head: sha("a"), commits: [], conflict: { sha: sha("9"), files: ["a/xpcshell.toml"] }, remaining: [] } });
      const [resolve] = sc.settle();
      sc.complete(resolve, { report: { state: "resolved", commit: sha("b"), explanation: "kept the fix's line", feedback: [] } });
    } else sc.complete(tryBranch, { output: { branch: args[4], head: sha("b"), commits: [{ sha: sha("9"), newSha: sha("b") }] } });
    const [planKey] = sc.settle();
    if (check) assert.equal(sc.plan(planKey).agent?.vars?.branch, args[4]);
    if (check) assert.equal(sc.state().patches["p-test-a"].sha, sha("a"));
    sc.complete(planKey, { report: { pushes: [{ purpose: "verify", tryArgs: ["fuzzy", "-q", "x"], rebuild: 5 }], feedback: [] } });
    const [dry] = sc.settle();
    const push = sc.purpose(dry).push!;
    sc.complete(dry, { output: { command: ["./mach", "try", "fuzzy"], taskCount: 5, tasks: [], tryTaskConfig: {}, commits: [sha("b"), sha("a")], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: `approve-push:${push}` });
    sc.add({ type: "try-pushed", request: ID, push, rev: "fed", url: "u" });
    sc.add({ type: "try-finished", request: ID, push, result, summary: result });
    sc.settle();
    sc.complete(`try-table:${push}:final`, { output: table(rows as never) });
    sc.settle();
    if (check) assert.equal(sc.state().step, "meta bug");
    return { sc, push };
  };

  it("a test of its folder failing on central too gets a work item; one outside it, or one with an item, doesn't", () => {
    const rows = ["a/test_p.js", "q/test_q.js", "a/test_a.js"].map((test) => ({ test, config: "linux", result: "fail", failures: ["boom"], taskIds: ["T2"] }));
    const { sc, push } = verified(false, null, "failures", false, false, rows);
    const key = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith(`triage:${push}:final`))!.purpose.key;
    sc.complete(key, { report: { cells: rows.map((r) => ({ test: r.test, config: "linux", verdict: "pre-existing", evidence: "same on central" })), feedback: [] } });
    sc.settle();
    const tests = Object.values(sc.state().items).flatMap((i) => i.group.tests);
    assert.ok(tests.includes("a/test_p.js"), "its folder's");
    assert.ok(!tests.includes("q/test_q.js"), "another folder's");
    assert.equal(tests.filter((t) => t === "a/test_a.js").length, 1, "an item already");
  });

  it("an early run of the un-skip push that finds nothing waits for its final run, and the folder's failures on central are in the work list", () => {
    const sc = new Scenario("burndown", { folder: "a" });
    sc.step();
    sc.settle();
    sc.complete("wt:signal", { output: { name: `${ID}-signal`, path: `/wt/${ID}-signal`, branch: `${ID}-signal` } });
    sc.settle();
    sc.complete("annotations", { output: [{ manifest: "a/xpcshell.toml", test: "test_a.js", kind: "skip-if", condition: "os == 'win'", line: 2, commit: null, bug: null, commentBugs: [] }] });
    sc.settle();
    sc.complete("classify:0", { report: { kind: "flakiness", reason: "intermittent", feedback: [] } });
    sc.settle();
    sc.complete("author:i-annotations:initial", { report: { debug: sha("9"), summary: "un-skip", feedback: [] } });
    sc.settle();
    sc.complete("plan:unskip", { report: { pushes: [{ purpose: "reproduce", tryArgs: ["fuzzy", "-q", "xpcshell"], rebuild: 10 }], feedback: [] } });
    sc.settle();
    sc.complete("dry-run:unskip", { output: { command: ["./mach", "try", "fuzzy"], taskCount: 4, tasks: [], tryTaskConfig: {}, commits: [sha("9")], warnings: [] } });
    sc.add({ type: "user-done", request: ID, key: "approve-push:unskip" });
    sc.settle();
    sc.complete("push:unskip", { output: { rev: "def", landoJobId: 1, treeherderUrl: "t" } });
    sc.settle();
    assert.equal(sc.plan("collect:folder:folder").cli?.args.join(" "), "collect a");
    sc.complete("collect:folder:folder", { output: [] });
    sc.add({ type: "try-progress", request: ID, push: "unskip", done: 10, total: 20, failures: 0, tests: { done: 10, total: 20 } });
    sc.settle();
    sc.complete("try-table:unskip:early", { output: table() });
    sc.complete("collect:unskip:early", { output: [] });
    sc.settle();
    assert.notEqual(sc.state().step, "done", "the push is still running");
    sc.add({ type: "try-finished", request: ID, push: "unskip", result: "failures", summary: "s" });
    sc.settle();
    const row = (config: string) => ({ test: "a/test_a.js", config, result: "fail", failures: ["boom"], taskIds: ["T1"] });
    sc.complete("try-table:unskip:final", { output: table([row("win/opt"), row("linux/opt"), row("win/opt")]) });
    sc.complete("collect:unskip:final", { output: [failure("a/test_a.js", "boom")] });
    sc.settle();
    assert.notEqual(sc.state().step, "done", "its final run is still clustering");
    // Its row says where each test that failed went.
    assert.deepEqual([sc.state().pushes.unskip.failing, sc.state().pushes.unskip.failingRun], [[{ test: "a/test_a.js", configs: ["linux/opt", "win/opt"], jobs: 1, failures: ["boom"] }], "final"]);
    const recorded = sc.events.filter((e) => e.type === "try-tests").length;
    sc.settle();
    assert.equal(sc.events.filter((e) => e.type === "try-tests").length, recorded, "once");
    sc.complete("cluster:unskip:final", { output: { groups: [group("ka", "a/test_a.js", "boom")], singles: [] } });
    sc.settle();
    assert.equal(sc.state().step, "investigate and fix");
    assert.ok(sc.state().items["i-test-a"]);
    // Its author is told the skip-if the un-skip push lifted hid it: its commit removes it.
    investigating(sc, "i-test-a");
    assert.match(String(sc.plan("author:i-test-a:initial").agent?.vars?.failureSummary), /un-skip push ran your tests without these skip-ifs: a\/xpcshell.toml \[test_a.js\]: skip-if = os == 'win'\..*your commit removes them/);
  });

  it("pushes the stack with the DEBUG commit on top, then checks the stack branch out again before submitting", () => {
    const { sc } = verified(true);
    // No skip to remove for real (followed with one in the next test).
    sc.complete("author:i-annotations:removal", { report: { summary: "every test still fails", feedback: [] } });
    sc.settle();
    // You file test_a's drafted bug, then the meta bug.
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...p } = sc.state().patches["p-test-a"];
    sc.add({ type: "patch", request: ID, patch: id, ...p, bug: 555, bugFromYou: true });
    sc.add({ type: "meta-bug", request: ID, bug: 999 });
    const [rewrite] = sc.settle();
    sc.complete(rewrite, { output: { mapping: { [sha("a")]: sha("c") } } });
    sc.settle();

    // Before submitting, the stack's own branch, without the DEBUG commit, is checked out again.
    assert.equal(sc.state().step, "submit");
    assert.deepEqual(sc.view().jobs.filter((j) => !j.end && !j.purpose.key.startsWith("sync:") && !j.purpose.key.startsWith("test-plan:")).map((j) => j.purpose.key), ["checkout:a"]);
    const checkout = sc.plan("checkout:a");
    assert.deepEqual([checkout.cli, checkout.cwd], [{ tool: "git", args: ["checkout", `${ID}-a`] }, `/wt/${ID}-a`]);
    sc.complete("checkout:a", { output: "" });
    reviewersChecked(sc);
    assert.ok(sc.view().jobs.some((j) => !j.end && j.purpose.key.startsWith("check:a:")));
  });
  it("the skip-ifs' author, its worktree freed, starts in it once restored, and it isn't freed again under it", () => {
    const { sc } = verified(false, null, "green", false, true);
    const name = `${ID}-signal`;
    const restore = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith(`wt-restore:${name}:`))!.purpose.key;
    sc.complete(restore, { output: { name, path: `/wt/${name}` } });
    const started = sc.settle();
    assert.ok(started.includes("author:i-annotations:removal"));
    assert.ok(!started.some((k) => k.startsWith(`remove:${name}`)), "kept for the author it was brought back for");
  });
  it("the skip-ifs' author, its runs failed and its worktree freed, retried by you: its retry's report is the removal's", () => {
    const { sc } = verified(false, null, "green", false, true);
    const name = `${ID}-signal`;
    const key = "author:i-annotations:removal";
    sc.complete(sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith(`wt-restore:${name}:`))!.purpose.key, { output: { name, path: `/wt/${name}` } });
    sc.settle();
    sc.complete(key, { exitCode: 127, error: "no result line, the agent never started (exit code 127)" });
    sc.settle();
    const failed = sc.complete(key, { exitCode: 127, error: "no result line, the agent never started (exit code 127)" });
    sc.settle();
    assert.equal(sc.state().items["i-annotations"].state, "blocked");
    sc.startJob({ purpose: { key: `remove:${name}:again`, what: "remove" }, kind: "script", name: "worktree.ts remove", cwd: config.firefoxRepo, cli: { tool: "worktree.ts", args: ["remove", name] } });
    sc.complete(`remove:${name}:again`, { output: { name, removed: true } });
    command(sc, { cmd: "retry", job: failed });
    const queued = sc.state().queuedAuthors!.at(-1)!.key;
    const restore = sc.settle().find((k) => k.startsWith(`wt-restore:${name}:`))!;
    sc.complete(restore, { output: { name, path: `/wt/${name}` } });
    assert.ok(sc.settle().includes(queued));
    assert.equal(sc.plan(queued).purpose.retryOf, key);
    sc.complete(queued, { report: { removal: sha("7"), summary: "removed one skip", feedback: [] } });
    const before = sc.events.length;
    sc.settle();
    sc.settle();
    const states = sc.events.slice(before).filter((e) => e.type === "item-state" && e.item === "i-annotations").map((e) => (e as { state: string }).state);
    assert.ok(!states.includes("blocked"), states.join(", "));
    assert.notEqual(sc.state().items["i-annotations"].state, "blocked");
  });
  it("a DEBUG commit that conflicted on top of the stack: the removal starts from resolve-conflict's commit", () => {
    const { sc } = verified(false, null, "green", true);
    assert.match(sc.plan("author:i-annotations:removal").agent!.message!, new RegExp(`On top of the stack it became ${sha("b").slice(0, 12)} \\(branch ${ID}-a-try-`));
  });
  it("then has the skip-ifs' author replace the DEBUG commit and write the removal, a patch that needs the meta bug", () => {
    // Its own patch has a bug: nothing needs the meta bug until the removal.
    const { sc } = verified(false, 22);
    assert.equal(sc.state().step, "meta bug", "waits for the removal before going on");
    const key = "author:i-annotations:removal";
    const open = () => sc.view().jobs.filter((j) => !j.end && !j.purpose.key.startsWith("test-plan:")).map((j) => j.purpose.key);
    assert.deepEqual(open(), [key]);
    const message = sc.plan(key).agent!.message!;
    assert.match(message, /DEBUG commit on top: fed \(green\)\. On top of the stack it became/);
    assert.match(message, /Bug XXXXXXX - Remove skip-if annotations that no longer fail in a/);
    sc.complete(key, { report: { removal: sha("7"), summary: "removed one skip", feedback: [] } });
    sc.settle();
    // The removal is a patch: imported and linted.
    const author = sc.view().byKey.get(key)![0].job;
    sc.complete(`import:${author}`, { output: imported(sha("7"), "Bug XXXXXXX - Remove skip-if annotations that no longer fail in a, r=smaug.", ["a/xpcshell.toml"]) });
    sc.settle();
    assert.equal(sc.state().patches["p-annotations"].sha, sha("7"));
    sc.complete(`msg:p-annotations:${sha("7")}`, { output: "Bug XXXXXXX - Remove\n\nBody.\n" });
    sc.settle();
    sc.complete(`lint:p-annotations:${sha("7")}`, { output: lintOk });
    if (sc.view().byKey.has(`lint-bug:${author}`)) sc.complete(`lint-bug:${author}`, { output: lintOk });
    sc.settle();
    // Without the skips the stack's fixes remove themselves: here none.
    const subtract = keyOf(sc, `subtract:${sha("7").slice(0, 12)}:`);
    assert.deepEqual(sc.plan(subtract).cli!.args.slice(-2), [sha("7"), sha("1")]);
    sc.complete(subtract, { output: { sha: sha("7"), dropped: [] } });
    sc.settle();
    // The commit try verified, only reworded: no critical review.
    assert.ok(!sc.view().byKey.has(`review:p-annotations:${author}`));
    assert.equal(sc.state().items["i-annotations"].state, "reviewed");
    assert.equal(sc.state().step, "meta bug");

    // It goes in the stack, first: it applies to the tree as it is.
    const [assemble] = open();
    assert.match(assemble, /^assemble:a:/);
    const hash = assemble.split(":")[2];
    const args = sc.plan(assemble).cli!.args;
    assert.deepEqual(args.slice(args.indexOf("--order"), args.indexOf("--order") + 2), ["--order", `${sha("7")},${sha("1")}`]);
    // Rebuilt from its authors' commits, each keeps the bug the stack's commit had, the stack's commit of it picked first.
    assert.deepEqual(JSON.parse(sc.plan(assemble).files!.find((f) => f.path === args[args.indexOf("--edits") + 1])!.content), { [sha("1")]: { bug: sc.state().patches["p-test-a"].bug, current: sc.state().patches["p-test-a"].sha } });
    sc.complete(assemble, { output: { mapping: { [sha("1")]: sha("a"), [sha("7")]: sha("d") } } });
    sc.settle();
    sc.complete(`deps:a:${hash}`, { output: [] });
    sc.settle();
    sc.complete(keyOf(sc, `order:a:${hash}:`), { output: { order: ["p-annotations", "p-test-a"], flippedSoftDeps: [] } });
    sc.settle();
    sc.complete(keyOf(sc, `review-stack:a:${hash}:`), { report: { findings: [], addDeps: [], removeDeps: [], feedback: [] } });
    sc.settle();
    const drafts = () => sc.view().jobs.filter((j) => j.purpose.what === "meta-draft").map((j) => j.purpose.key);
    assert.equal(drafts().length, 1, "not written again before the stack is ready");
    assert.ok(!sc.open().includes("meta-bug:a"));
    sc.complete(`summary:a:${hash}`, { output: { markdown: "t", metaComment: "m" } });
    sc.settle();
    // Written again for the stack with its removal.
    assert.equal(drafts().length, 2);
    const stackFile = JSON.parse(String(sc.plan(drafts()[1]).files![0].content));
    assert.deepEqual(stackFile.map((p: { bug: unknown }) => p.bug), ["the meta bug", 22]);
    metaDrafted(sc, "Now with the removal.");
    assert.equal(sc.state().metaBug?.draft?.description, "Now with the removal.");

    // That patch has no bug: the stack now needs the meta bug.
    const s = sc.state();
    assert.deepEqual(s.stacks.a.order, ["p-annotations", "p-test-a"]);
    assert.ok(needsMetaBug(s.stacks.a.order.map((pid) => s.patches[pid])));
    assert.equal(s.metaBug?.bug, null);
    assert.ok(s.needsUser.some((n) => n.key === "meta-bug:a"));
    assert.equal(s.step, "meta bug");
    assert.equal(sc.view().jobs.filter((j) => j.purpose.reason === "removal").length, 1, "not resumed again");
    sc.add({ type: "meta-bug", request: ID, bug: 999 });
    const [rewrite] = sc.settle();
    assert.match(rewrite, /^rewrite-bugs:a:/);
    assert.deepEqual(sc.purpose(rewrite).edits, { "p-annotations": 999 });
    assert.equal(sc.view().jobs.filter((j) => j.purpose.reason === "removal").length, 1, "not resumed again");
  });
  // Changes a patch, as an import would.
  const setPatch = (sc: Scenario, pid: string, fields: object) => {
    const { deps: _d, review: _r, replyDrafts: _rd, id, ...p } = sc.state().patches[pid];
    sc.add({ type: "patch", request: ID, patch: id, ...p, ...fields });
    sc.settle();
  };
  // The removal written, imported and assembled last in the stack, which is ready again.
  const withRemoval = (sc: Scenario, subtracted?: { sha: string | null; dropped: { file: string; lines: string[] }[] }) => {
    const key = "author:i-annotations:removal";
    sc.complete(key, { report: { removal: sha("7"), summary: "removed one skip", feedback: [] } });
    sc.settle();
    const author = sc.view().byKey.get(key)![0].job;
    sc.complete(`import:${author}`, { output: imported(sha("7"), "Bug XXXXXXX - Remove skip-if annotations that no longer fail in a, r=smaug.", ["a/xpcshell.toml"]) });
    sc.settle();
    sc.complete(`msg:p-annotations:${sha("7")}`, { output: "Bug XXXXXXX - Remove\n\nBody.\n" });
    sc.settle();
    sc.complete(`lint:p-annotations:${sha("7")}`, { output: lintOk });
    if (sc.view().byKey.has(`lint-bug:${author}`)) sc.complete(`lint-bug:${author}`, { output: lintOk });
    sc.settle();
    sc.complete(keyOf(sc, `subtract:${sha("7").slice(0, 12)}:`), { output: subtracted ?? { sha: sha("7"), dropped: [] } });
    sc.settle();
    if (subtracted?.sha === null) return;
    const assemble = sc.view().jobs.find((j) => !j.end && j.purpose.what === "assemble")!.purpose.key;
    const hash = assemble.split(":")[2];
    const removal = subtracted?.sha ?? sha("7");
    sc.complete(assemble, { output: { mapping: { [sha("1")]: sha("a"), [removal]: sha("d") } } });
    sc.settle();
    sc.complete(`deps:a:${hash}`, { output: [] });
    sc.settle();
    sc.complete(keyOf(sc, `order:a:${hash}:`), { output: { order: ["p-annotations", "p-test-a"], flippedSoftDeps: [] } });
    sc.settle();
    sc.complete(keyOf(sc, `review-stack:a:${hash}:`), { report: { findings: [], addDeps: [], removeDeps: [], feedback: [] } });
    sc.settle();
    sc.complete(`summary:a:${hash}`, { output: { markdown: "t", metaComment: "m" } });
    sc.settle();
  };

  const assembledFrom = (sc: Scenario) => sc.view().jobs.filter((j) => j.purpose.what === "assemble" || j.purpose.what === "rewrite").map((j) => sc.plan(j.purpose.key).cli!.args.join(" "));
  it("takes out of the skip-if removal the skips the stack's fixes remove themselves: it goes in the stack without them", () => {
    const { sc } = verified(false, 22);
    withRemoval(sc, { sha: sha("8"), dropped: [{ file: "a/xpcshell.toml", lines: ["skip-if = true"] }] });
    const last = assembledFrom(sc).at(-1)!;
    assert.ok(last.includes(sha("8")) && !last.includes(sha("7")), "assembled from the subtracted commit");
    assert.deepEqual(sc.state().stacks.a.order, ["p-annotations", "p-test-a"]);
  });
  it("with nothing left of the skip-if removal once its fixes' own skips are out, the stack goes on without it", () => {
    const { sc } = verified(false, 22);
    withRemoval(sc, { sha: null, dropped: [{ file: "a/xpcshell.toml", lines: ["skip-if = true"] }] });
    assert.ok(!assembledFrom(sc).some((x) => x.includes(sha("7"))));
    assert.ok(!(sc.state().stacks.a?.order ?? []).includes("p-annotations"));
  });
  it("ranks the skip-if removal before every fix: its effort is 0, without an estimate", () => {
    const { sc } = verified(false, 22);
    withRemoval(sc);
    assert.ok(!sc.view().jobs.some((j) => j.purpose.key.startsWith("effort:p-annotations:")));
    assert.equal(sc.state().patches["p-annotations"].effort, 0);
    const input = JSON.parse(sc.plan(keyOf(sc, "order:a:")).files![0].content);
    assert.equal(input.patches.find((p: { id: string }) => p.id === "p-annotations").effort, 0);
  });
  it("orders the skip-if removal without its textual deps: made on the base, they only say where it was assembled", () => {
    const { sc } = verified(false, 22);
    withRemoval(sc);
    sc.add({ type: "dep", request: ID, dep: { patch: "p-annotations", needs: "p-test-a", kind: "hard", reason: "textual", source: "textual" } });
    sc.add({ type: "dep", request: ID, dep: { patch: "p-test-a", needs: "p-annotations", kind: "hard", reason: "textual", source: "textual" } });
    sc.settle();
    const input = JSON.parse(sc.plan(sc.view().jobs.findLast((j) => j.purpose.key.startsWith("order:a:"))!.purpose.key).files![0].content);
    assert.deepEqual(input.deps.map((d: { patch: string; needs: string }) => `${d.patch}>${d.needs}`), ["p-test-a>p-annotations"]);
    // Gone from the state too: no other order (the landing one) reads it, nor one found again.
    assert.deepEqual(sc.state().patches["p-annotations"].deps, []);
    sc.add({ type: "dep", request: ID, dep: { patch: "p-annotations", needs: "p-test-a", kind: "hard", reason: "textual", source: "textual" } });
    sc.settle();
    assert.deepEqual(sc.state().patches["p-annotations"].deps, []);
  });
  const draftKeys = (sc: Scenario) => sc.view().jobs.filter((j) => j.purpose.what === "meta-draft").map((j) => j.purpose.key);

  it("the meta bug's component: its patches' when their drafts agree, else their test harness's", () => {
    const { sc } = verified(false, 22);
    withRemoval(sc);
    const meta = () => [sc.state().metaBug!.draft!.product, sc.state().metaBug!.draft!.component];
    const draft = (pid: string, component: string) => setPatch(sc, pid, { bug: null, bugDraft: { product: "Core", component, summary: "s", description: "d" } });
    const [one, other] = sc.state().stacks.a.order;
    draft(one, "DOM: Events");
    draft(other, "DOM: Events");
    sc.settle();
    assert.deepEqual(meta(), ["Core", "DOM: Events"]);
    draft(other, "Machine Learning: Frontend");
    sc.settle();
    assert.equal(meta()[0], "Testing", "not one patch's");
  });

  it("the meta bug's draft has the patches that landed too, test fixes before product fixes", () => {
    const { sc } = verified(false, 22);
    sc.complete("author:i-annotations:removal", { report: { summary: "every test still fails", feedback: [] } });
    sc.settle();
    const before = draftKeys(sc);
    const a = sc.state().patches["p-test-a"];
    // Landed, out of the stack (its base has it), and a product fix.
    sc.add({ type: "patch", request: ID, patch: "p-old", sha: sha("9"), worktree: a.worktree, title: "Bug 5 - Fix the product, r=smaug.", bug: 5, revision: 300, testOnly: false });
    sc.add({ type: "review-status", request: ID, patch: "p-old", revision: 300, status: "published", reviewers: [], comments: [], author: "me" } as EventInput);
    sc.settle();
    const key = draftKeys(sc).find((k) => !before.includes(k))!;
    const input = JSON.parse(sc.plan(key).files![0].content) as { sha: string; testOnly?: boolean }[];
    assert.ok(input.some((x) => x.sha === sha("9")), "the landed one");
    // Its session, started by this version of the prompt, is told how to list them.
    assert.match(sc.plan(key).agent?.message ?? "", /each kind once/);
    const kinds = input.map((x) => (x.sha === sha("9") || x.testOnly === false ? "product" : "test"));
    assert.deepEqual(kinds, [...kinds].sort((x, y) => (x === y ? 0 : x === "test" ? -1 : 1)));
  });

  it("the meta bug's draft: a task blocking the configured bugs, its text by an agent, written again when a patch's bug changes", () => {
    const blocks = config.metaBugBlocks;
    config.metaBugBlocks = [2063593];
    try {
      const { sc } = verified(false, 22);
      const [first] = draftKeys(sc);
      assert.match(first, /^meta-draft:a:/);
      const draft = sc.state().metaBug!.draft!;
      assert.deepEqual(
        [draft.summary, draft.bugType, draft.keywords, draft.blocks, draft.description],
        ["[meta] Fix the flakiness in a", "task", ["meta"], [2063593], "Reviewers: patch by patch."],
      );
      assert.equal(sc.state().metaBug!.bug, null);
      const plan = sc.plan(first);
      assert.equal(plan.agent?.vars?.stackFile, plan.files![0].path);
      assert.equal(JSON.parse(plan.files![0].content)[0].bug, 22);

      // No skip to remove: the stack is the same, ready again.
      sc.complete("author:i-annotations:removal", { report: { summary: "every test still fails", feedback: [] } });
      sc.settle();
      assert.deepEqual(draftKeys(sc), [first]);
      setPatch(sc, "p-test-a", { bug: 23, title: "Bug 23 - Fix a/test_a.js, r=smaug." });
      const keys = draftKeys(sc);
      assert.equal(keys.length, 2);
      assert.notEqual(keys[1], first);
      assert.equal(JSON.parse(sc.plan(keys[1]).files![0].content)[0].bug, 23);
    } finally {
      config.metaBugBlocks = blocks;
    }
  });

  it("no blocks without metaBugBlocks", () => {
    const { sc } = verified(false, 22);
    assert.equal(sc.state().metaBug!.draft!.blocks, undefined);
  });

  it("a draft that arrives after the meta bug is filed leaves it as it is", () => {
    const { sc } = verified(false, 22);
    sc.complete("author:i-annotations:removal", { report: { summary: "every test still fails", feedback: [] } });
    sc.settle();
    setPatch(sc, "p-test-a", { bug: 23, title: "Bug 23 - Fix a/test_a.js, r=smaug." });
    const draft = sc.state().metaBug!.draft;
    sc.add({ type: "meta-bug", request: ID, bug: 999, draft });
    metaDrafted(sc, "Too late.");
    assert.equal(sc.state().metaBug!.bug, 999);
    assert.equal(sc.state().metaBug!.draft!.description, "Reviewers: patch by patch.");
    setPatch(sc, "p-test-a", { bug: 24, title: "Bug 24 - Fix a/test_a.js, r=smaug." });
    assert.equal(draftKeys(sc).length, 2, "not written again once filed");
  });

  it("the meta bug is filed last: its ⚑ waits for the stack's other bugs to be filed", () => {
    const { sc } = verified(false, 22);
    setPatch(sc, "p-test-a", { bug: null, title: "Bug XXXXXXX - Fix a/test_a.js, r=smaug.", bugDraft: { product: "Core", component: "XPCOM", summary: "s", description: "d" } });
    withRemoval(sc);
    metaDrafted(sc);
    const s = sc.state();
    assert.deepEqual(s.stacks.a.order, ["p-annotations", "p-test-a"]);
    assert.ok(needsMetaBug(s.stacks.a.order.map((pid) => s.patches[pid])));
    assert.ok(s.metaBug?.draft);
    assert.deepEqual(sc.open().filter((k) => k.startsWith("meta-bug:") || k.startsWith("file-bug:")), ["file-bug:p-test-a:meta-bug-step"]);
    setPatch(sc, "p-test-a", { bug: 555, title: "Bug 555 - Fix a/test_a.js, r=smaug." });
    assert.ok(sc.open().includes("meta-bug:a"));
    assert.ok(!sc.open().some((k) => k.startsWith("file-bug:")));
  });

  it("all green, has the author cherry-pick the commit try ran on top of the stack, reword it, and put back the skips whose configs no push ran", () => {
    const { sc } = verified(false, 22);
    const message = sc.plan("author:i-annotations:removal").agent!.message!;
    assert.match(message, new RegExp(`git cherry-pick ${sha("b")}`));
    assert.match(message, new RegExp(`it became ${sha("b").slice(0, 12)} \\(branch ${ID}-a-try-`));
    assert.match(message, /Change no code but this: put back each skip whose configs none of these pushes ran/);
    assert.match(message, /If that leaves nothing to remove, drop the commit and report without `removal` or `debug`/);
    assert.doesNotMatch(message, /tryRequest|keepSkips|Drop the DEBUG commit/);
  });
  it("with failures, has the author cherry-pick the same commit and list the skips whose tests still fail", () => {
    const { sc } = verified(false, 22, "failures");
    // No failure of its result table is the stack's: it passes, and the request moves on.
    assert.equal(sc.state().step, "meta bug");
    sc.settle();
    const message = sc.plan("author:i-annotations:removal").agent!.message!;
    assert.match(message, /DEBUG commit on top: fed \(failures\)/);
    assert.match(message, new RegExp(`git rebase --onto ${sha("9")}\\^ ${sha("9")} && git cherry-pick ${sha("b")}`));
    assert.match(message, /Change no code/);
    assert.match(message, /fx-tests try <rev>/);
    assert.match(message, /`keepSkips`[^]*report without `removal`/);
  });

  // The removal's author listed a skip whose test still fails: you decide.
  const asking = (keepSkips: object[] = [{ skip: "a/xpcshell.toml test_a.js os == 'win'", failure: "boom on fed" }]) => {
    const { sc } = verified(false, 22, "failures");
    sc.add({ type: "step", request: ID, step: "meta bug" });
    sc.settle();
    const job = sc.complete("author:i-annotations:removal", { report: { summary: "one still fails", keepSkips, feedback: [] } });
    sc.settle();
    return { sc, job };
  };
  const runCommand = (sc: Scenario, c: Record<string, unknown>) => {
    const command = { v: 1, id: "c-keep", t: "2026-10-15T09:00:00.000Z", request: ID, ...c } as Command;
    for (const e of commandEffects(command, { config, state: sc.state(), view: sc.view(), exists: () => false, fingerprint: () => undefined, report: () => undefined, plan: (j) => sc.plans.get(j) })) {
      if (e.type === "event") sc.add(e.event);
      if (e.type === "start") sc.startJob(e.plan);
    }
  };

  it("a skip its author found isn't for flakiness (notFlakiness) goes back without asking you", () => {
    const { sc, job } = asking([{ skip: "a/xpcshell.toml test_a.js true", failure: "90/90 on fed", notFlakiness: "not implemented on Android" }]);
    assert.ok(!sc.state().needsUser.some((n) => n.key === `keep-skips:${job}`));
    const key = sc.view().jobs.find((j) => !j.end && j.purpose.key.startsWith("author:i-annotations:keep:"))!.purpose.key;
    assert.match(sc.plan(key).agent?.message ?? "", /aren't for flakiness[^]*test_a\.js true \(not implemented on Android\)[^]*Put exactly those back/);
  });

  it("a skip whose test still fails blocks the removal on your answer, and the meta bug waits", () => {
    const { sc, job } = asking();
    const s = sc.state();
    assert.equal(s.items["i-annotations"].state, "blocked");
    const flag = s.needsUser.find((n) => n.key === `keep-skips:${job}`);
    assert.ok(flag);
    assert.equal(flag.action, "Keep this skip-if? Their tests still fail on try");
    assert.equal(flag.detail, "a/xpcshell.toml test_a.js os == 'win': boom on fed");
    assert.equal(flag.item, "i-annotations");
    assert.equal(s.step, "meta bug");
    assert.ok(!s.needsUser.some((n) => n.key.startsWith("meta-bug:")), "the meta bug waits");
    assert.deepEqual(sc.view().jobs.filter((j) => !j.end && !j.purpose.key.startsWith("sync:") && !j.purpose.key.startsWith("test-plan:")).map((j) => j.purpose.key), []);
  });

  it("Keep them resumes its author, whose removal becomes the patch, and the question goes away", () => {
    const { sc, job } = asking();
    runCommand(sc, { cmd: "continue", item: "i-annotations", text: "Yes, keep them." });
    sc.settle();
    const key = "author:i-annotations:continue:c-keep";
    assert.match(sc.plan(key).agent!.message!, /Yes, keep them\./);
    sc.complete(key, { report: { removal: sha("7"), summary: "kept the failing skip", feedback: [] } });
    sc.settle();
    assert.equal(sc.state().items["i-annotations"].state, "fix verified locally");
    assert.ok(!sc.state().needsUser.some((n) => n.key.startsWith("keep-skips:")), `${job}'s question is answered`);
    const author = sc.view().byKey.get(key)![0].job;
    sc.complete(`import:${author}`, { output: imported(sha("7"), "Bug XXXXXXX - Remove skip-if annotations that no longer fail in a, r=smaug.", ["a/xpcshell.toml"]) });
    sc.settle();
    assert.equal(sc.state().patches["p-annotations"].sha, sha("7"));
    assert.equal(sc.state().step, "meta bug");
    assert.ok(!sc.state().needsUser.some((n) => n.key.startsWith("meta-bug:")), "waits for the removal in the stack");
  });
});

describe("redo-step", () => {
  it("on an item, starts it over with new keys", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    investigating(sc, "i-test-a");
    sc.complete("author:i-test-a:initial", { report: { ...fixed([]), state: "left as-is" } });
    sc.add({ type: "item-state", request: ID, item: "i-test-a", state: "not started", detail: "try again" });
    assert.deepEqual(sc.settle(), ["prior-art:i-test-a@1"]);
  });

  it("on the work list, runs it again", () => {
    const sc = workList([group("ka", "a/test_a.js", "boom")]);
    sc.add({ type: "step", request: ID, step: "work list" });
    assert.deepEqual(sc.step().sort(), ["collect:initial:final@1", "try-table:initial:final@1"]);
  });

  it("on the request, plans the step again", () => {
    const sc = stacked();
    const planKey = sc.view().jobs.find((j) => j.purpose.what === "plan-pushes")!.purpose.key;
    sc.complete(planKey, { report: { pushes: [], feedback: [] } });
    sc.settle();
    sc.add({ type: "step", request: ID, step: "verify on try" });
    assert.deepEqual(sc.settle(), [`${planKey}@1`]);
  });
});

describe("assembling a stack", () => {
  it("puts a patch after the patches of the stack it needs, the others keeping their places", () => {
    const needs: Record<string, string[]> = { b: ["e"], d: ["a", "x"] };
    assert.deepEqual(afterTheirDeps(["a", "b", "c", "d", "e"], (id) => needs[id] ?? []), ["a", "c", "d", "e", "b"]);
  });
});

describe("folding as events come", () => {
  it("gives at each event the state and view of folding them all at once", () => {
    const sc = inReview();
    const f = folder(sc.events[0]);
    const v = viewBuilder();
    sc.events.forEach((e, i) => {
      f.apply([e]);
      v.apply([e]);
      assert.deepEqual(f.state(), foldEvents(sc.events.slice(0, i + 1)), `after ${e.type}`);
    });
    assert.deepEqual(v.view, buildView(sc.events));
  });
});

describe("a plan request", () => {
  const title = "xpcshell: the Android kill timer starts before the launch";
  const task = "remotexpcshelltests.py starts each test's kill timer before launchProcess, which waits behind _launchLock: start it once the launch returns. Evidence: /state/requests/r-1/items/i-x/notes/evidence.md.";
  const planned = () => {
    const sc = new Scenario("plan", { text: "Make work items of /home/me/harness-issues.md" });
    assert.deepEqual(sc.settle(), ["recover:plan"]);
    return sc;
  };

  it("starts with the agent that answers your messages, on its text, and stays open while that plan waits for you", () => {
    const sc = planned();
    const plan = sc.plan("recover:plan");
    assert.equal(plan.name, "recover");
    assert.equal(plan.agent?.vars?.text, "Make work items of /home/me/harness-issues.md");
    sc.complete("recover:plan", { report: { answer: "One item: the other is bug 2096522.", plan: [{ cmd: "add-item", title, task, reason: "not filed anywhere" }], cannotDo: [], questions: [], feedback: [] } });
    sc.settle();
    assert.equal(sc.state().step, "investigate and fix");
    assert.ok(sc.state().needsUser.some((n) => n.key.startsWith("recovery:")), "its plan asks you");
    sc.now += HOUR;
    sc.settle();
    assert.equal(sc.state().step, "investigate and fix", "no item yet is no reason to end");
  });

  it("doesn't end when you approve its plan: the items it adds are still to be made", () => {
    const sc = planned();
    sc.complete("recover:plan", { report: { answer: "", plan: [{ cmd: "add-item", title, task, reason: "r" }], cannotDo: [], questions: [], feedback: [] } });
    sc.settle();
    const key = sc.state().needsUser.find((n) => n.key.startsWith("recovery:"))!.key;
    sc.add({ type: "user-done", request: ID, key });
    sc.add({ type: "item-asked", request: ID, title, task, tests: [], reason: "r" });
    const started = sc.settle();
    assert.equal(sc.state().step, "investigate and fix");
    const id = Object.keys(sc.state().items)[0];
    assert.ok(started.includes(`wt:${id}`), started.join(", "));
  });

  it("names a work item you accept by its title, even when it names tests", () => {
    const sc = planned();
    sc.complete("recover:plan", { report: { answer: "", plan: [], cannotDo: [], questions: [], feedback: [] } });
    sc.settle();
    sc.add({ type: "item-asked", request: ID, title: "Windows: hung children leave a stack", task: "t", tests: ["toolkit/components/extensions/test/xpcshell"], reason: "r" });
    sc.settle();
    assert.deepEqual(Object.keys(sc.state().items), ["i-Windows-hung-children-leave-a-stack"]);
  });

  it("makes each work item you accept once, and its author gets the task instead of a test failure", () => {
    const sc = planned();
    sc.complete("recover:plan", { report: { answer: "", plan: [], cannotDo: [], questions: [], feedback: [] } });
    sc.settle();
    sc.add({ type: "item-asked", request: ID, title, task, tests: [], reason: "not filed anywhere" });
    const started = sc.settle();
    const items = Object.values(sc.state().items);
    assert.deepEqual(items.map((i) => [i.id, i.group.message, i.group.task]), [["i-xpcshell-the-Android-kill-timer-starts-b", title, task]]);
    const id = items[0].id;
    assert.ok(started.includes(`wt:${id}`), started.join(", "));
    assert.ok(!started.some((k) => k.startsWith("prior-art")), "no test to look up bugs of");
    sc.complete(`wt:${id}`, { output: { name: `${ID}-${id}`, path: `/wt/${ID}-${id}`, branch: `${ID}-${id}` } });
    sc.settle();
    const author = sc.plan(`author:${id}:initial`);
    assert.equal(author.name, "investigate-and-fix");
    assert.match(String(author.agent?.vars?.test), /^the work item “xpcshell: the Android kill timer/);
    assert.match(String(author.agent?.vars?.failureSummary), /isn't a test failure[\s\S]*What to do: remotexpcshelltests\.py starts/);
    // Asked for by the user: this request's, whatever its text says of its scope.
    assert.match(String(author.agent?.vars?.failureSummary), /The user asked for this work item in this request: it is this request's to fix/);
    // What its author found outside its scope is the request's, its latest report's replacing an earlier one's.
    sc.complete(`author:${id}:initial`, { report: { state: "left as-is", summary: "s", cause: "c", verification: "v", commits: [], landsAfter: [], feedback: [], findings: [{ title: "mozdevice's pidof misses renamed processes", text: "In task abc." }] } });
    assert.deepEqual(sc.state().findings?.[id]?.list.map((f) => f.title), ["mozdevice's pidof misses renamed processes"]);
    // Accepted again (the same plan twice): no second item.
    sc.add({ type: "item-asked", request: ID, title, task, tests: [], reason: "not filed anywhere" });
    sc.settle();
    assert.equal(Object.keys(sc.state().items).length, 1);
  });
});

describe("keptOrder", () => {
  it("keeps the stack's order, each fix's patches in the ordering's", () => {
    const item = (pid: string) => pid.replace(/-\d$/, "");
    // The stack has fix a as its author first had it (a-2 under a-3); the ordering, as its author has it now.
    assert.deepEqual(keptOrder(["b", "a", "a-2", "a-3", "c"], ["a", "a-3", "a-2", "c", "b"], item), ["b", "a", "a-3", "a-2", "c"]);
    assert.deepEqual(keptOrder(["b"], ["a", "b"], item), ["b", "a"]);
  });
});
