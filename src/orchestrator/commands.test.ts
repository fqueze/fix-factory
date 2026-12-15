import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Command, Event, PlannedCommand, RequestState } from "../types.ts";
import { foldEvents } from "../state/fold.ts";
import { buildView } from "./view.ts";
import { commandEffects, newRequestId, type CommandContext, type Effect } from "./commands.ts";
import { config, ID, Scenario, sha } from "./testkit.ts";

let n = 0;
const cmd = (c: Record<string, unknown>): Command => ({ v: 1, id: `c-${++n}`, t: "2026-10-15T09:00:00.000Z", request: ID, ...c }) as Command;

function run(sc: Scenario, c: Command, more: Partial<CommandContext> = {}): Effect[] {
  const effects = commandEffects(c, { config, state: sc.state(), view: sc.view(), exists: () => false, fingerprint: () => undefined, report: () => undefined, plan: (job) => sc.plans.get(job), ...more });
  for (const e of effects) {
    if (e.type === "event") sc.add(e.event);
    if (e.type === "start") sc.startJob(e.plan);
  }
  return effects;
}

// A try-push request whose item i-a has a patch p-a from its investigate-and-fix run.
function withPatch(): Scenario {
  const sc = new Scenario("try-push", { rev: "abc" });
  sc.add({ type: "item-created", request: ID, item: "i-a", folder: "a", group: { message: "boom", tests: ["a/test_a.js"], configs: ["linux"] } });
  sc.startJob({ purpose: { key: "author:i-a:initial", what: "author", item: "i-a", reason: "initial" }, kind: "agent", name: "investigate-and-fix", item: "i-a", cwd: "/wt/a", agent: { sessionId: "s-1", resume: false, vars: { test: "a/test_a.js", worktree: "/wt/a", notes: "/state/notes", failureSummary: "boom", request: "r" } } });
  sc.complete("author:i-a:initial", { report: { state: "fix verified locally", summary: "s", cause: "c", verification: "v", commits: [sha("1")], landsAfter: [], feedback: [] } });
  sc.add({ type: "patch", request: ID, patch: "p-a", item: "i-a", sha: sha("1"), worktree: "/wt/a", title: "Bug XXXXXXX - Fix", bug: null, bugDraft: { product: "Core", component: "DOM", summary: "s", description: "d" } });
  return sc;
}

const executed = (sc: Scenario) => sc.of("command-executed").map((e) => ({ ok: e.ok, detail: e.detail }));

describe("commands", () => {
  it("names a new request from the first words of its text", () => {
    const t = "2026-10-15T09:00:00.000Z";
    assert.equal(newRequestId({ t, text: "Fix the xpcshell cwd failures" }, () => false), "r-20261015-fix-the-xpcshell-cwd");
    assert.equal(newRequestId({ t, text: "a b" }, (id) => id === "r-20261015-a-b"), "r-20261015-a-b-2");
    assert.equal(newRequestId({ t, text: "!!!" }, () => false), "r-20261015-request");
  });

  it("copied-submit records when you copied a stack's moz-phab command", () => {
    const sc = withPatch();
    sc.add({ type: "stack", request: ID, stack: "a", folder: "a", branch: "b", worktree: "/wt", order: ["p-a"] });
    run(sc, cmd({ cmd: "copied-submit", stack: "a" }));
    assert.equal(sc.state().stacks.a.submitCopied, sc.of("submit-copied")[0].t);
  });

  it("mozphab-ran records the page's moz-phab run as a job of the request's, and checks Phabricator now when it went well", () => {
    const sc = withPatch();
    const ran = { cmd: "mozphab-ran", job: "j-20261128-100000-abcdef", stack: "a", name: "moz-phab submit", command: "cd /wt && moz-phab submit", cwd: "/wt", startedAt: "2026-11-28T10:00:00.000Z", durationMs: 5000, profiles: 1, codeVersion: "v" } as const;
    run(sc, cmd({ ...ran, exitCode: 0 }));
    const j = sc.state().jobs[ran.job];
    assert.deepEqual([j.name, j.kind, j.startedAt, j.exitCode, j.durationMs, j.machProfiles], ["moz-phab submit", "script", ran.startedAt, 0, 5000, 1]);
    assert.equal(sc.of("poll-requested").length, 1);
    run(sc, cmd({ ...ran, job: "j-20261128-100100-abcdef", exitCode: 130 }));
    assert.equal(sc.of("poll-requested").length, 1, "nothing changed on Phabricator");
    run(sc, cmd({ ...ran, job: "j-20261128-100200-abcdef", name: "moz-phab submit --single", item: "i-a", exitCode: 0 }));
    assert.ok(sc.state().items["i-a"].jobs.includes("j-20261128-100200-abcdef"), "a --single run is its patch's item's");
  });

  it("copied-submit of a --single sends its patch only: the stack's others, and its order, stay as Phabricator has them", () => {
    const sc = withPatch();
    sc.add({ type: "patch", request: ID, patch: "p-b", item: "i-a", sha: sha("2"), worktree: "/wt/a", title: "Bug 2 - Other", bug: 2 });
    for (const [patch, revision] of [["p-a", 10], ["p-b", 11]] as const) sc.add({ type: "patch", request: ID, ...sc.state().patches[patch], patch, revision });
    sc.add({ type: "stack", request: ID, stack: "a", folder: "a", branch: "b", worktree: "/wt", order: ["p-a", "p-b"] });
    // Both changed since they were sent.
    for (const [patch, c] of [["p-a", "3"], ["p-b", "4"]] as const) sc.add({ type: "patch", request: ID, ...sc.state().patches[patch], patch, sha: sha(c) });
    const sent = sc.state().patches["p-a"].sentSha;
    run(sc, cmd({ cmd: "copied-submit", stack: "a", single: sha("4") }));
    assert.equal(sc.state().patches["p-b"].sentSha, sha("4"));
    assert.equal(sc.state().patches["p-a"].sentSha, sent, "the author's change to p-a still to send");
    assert.equal(sc.state().stacks.a.submittedOrder, undefined);
    run(sc, cmd({ cmd: "copied-submit", stack: "a" }));
    assert.equal(sc.state().patches["p-a"].sentSha, sha("3"));
    assert.deepEqual(sc.state().stacks.a.submittedOrder, ["p-a", "p-b"]);
  });

  it("copied-submit up to a patch sends it and those under it: those above it, and their place, stay as Phabricator has them", () => {
    const sc = withPatch();
    sc.add({ type: "patch", request: ID, patch: "p-b", item: "i-a", sha: sha("2"), worktree: "/wt/a", title: "Bug 2 - Other", bug: 2 });
    sc.add({ type: "patch", request: ID, patch: "p-c", item: "i-a", sha: sha("5"), worktree: "/wt/a", title: "Bug 3 - Top", bug: 3 });
    for (const [patch, revision] of [["p-a", 10], ["p-b", 11], ["p-c", 12]] as const) sc.add({ type: "patch", request: ID, ...sc.state().patches[patch], patch, revision });
    sc.add({ type: "stack", request: ID, stack: "a", folder: "a", branch: "b", worktree: "/wt", order: ["p-c", "p-a", "p-b"] });
    run(sc, cmd({ cmd: "copied-submit", stack: "a" }));
    sc.add({ type: "stack", request: ID, stack: "a", folder: "a", branch: "b", worktree: "/wt", order: ["p-a", "p-b", "p-c"] });
    for (const [patch, c] of [["p-a", "3"], ["p-b", "4"], ["p-c", "6"]] as const) sc.add({ type: "patch", request: ID, ...sc.state().patches[patch], patch, sha: sha(c) });
    run(sc, cmd({ cmd: "copied-submit", stack: "a", upTo: sha("4") }));
    assert.deepEqual(["p-a", "p-b", "p-c"].map((p) => sc.state().patches[p].sentSha), [sha("3"), sha("4"), sha("5")]);
    assert.deepEqual(sc.state().stacks.a.submittedOrder, ["p-a", "p-b", "p-c"]);
  });

  it("copied-reorg answers a land ⚑, and only a land ⚑", () => {
    const sc = withPatch();
    sc.add({ type: "needs-user", request: ID, key: "land:a:h", action: "Stack reordered", detail: "", stack: "a" });
    run(sc, cmd({ cmd: "copied-reorg", key: "land:a:h" }));
    assert.deepEqual(sc.open(), []);
    sc.add({ type: "needs-user", request: ID, key: "resubmit:a", action: "Resubmit", detail: "", stack: "a" });
    run(sc, cmd({ cmd: "copied-reorg", key: "resubmit:a" }));
    assert.deepEqual(sc.open(), ["resubmit:a"]);
    assert.deepEqual(executed(sc), [{ ok: true, detail: undefined }, { ok: false, detail: "resubmit:a isn't a reorg to run" }]);
  });

  it("not-its-patch sends a disowned failure to its test's own open item, and only notes the others: you didn't ask for them", () => {
    const sc = withPatch();
    sc.add({ type: "item-created", request: ID, item: "i-b", folder: "b", group: { message: "m", tests: ["b/test_b.js"], configs: [] } });
    const detail = "- a/test_a.js on linux: timed out\n- c/test_c.js on mac: leaked a window\n\nIts author: not mine, the profile shows why";
    sc.add({ type: "needs-user", request: ID, key: "disowned:root-1:i-b", action: "Its author says these try failures aren't its patch's", detail, item: "i-b" });
    run(sc, cmd({ cmd: "not-its-patch", key: "disowned:root-1:i-b" }));
    assert.deepEqual(sc.open(), []);
    const told = sc.view().jobs.find((j) => j.purpose.key.startsWith("author:i-a:continue:"))!;
    assert.match(JSON.stringify(sc.plan(told.purpose.key)), /a\/test_a.js on linux: timed out[^]*fix of b\/test_b.js[^]*not mine, the profile shows why/);
    assert.deepEqual(sc.of("tests-asked"), [], "no open item of its own: not asked to be fixed");
    assert.ok(sc.of("note").some((e) => /c\/test_c\.js/.test(e.text)), "noted");
  });

  it("decline-push declines a push waiting for you, with your reason", () => {
    const sc = withPatch();
    sc.add({ type: "needs-user", request: ID, key: "approve-push:A", action: "Approve", detail: "", push: "A" });
    run(sc, cmd({ cmd: "decline-push", push: "A", text: "too many rebuilds" }));
    assert.equal(sc.state().pushes.A.declined, "too many rebuilds");
    assert.deepEqual(sc.open(), []);
    run(sc, cmd({ cmd: "decline-push", push: "A", text: "again" }));
    assert.deepEqual(executed(sc).map((e) => e.ok), [true, false]);
  });

  it("revise-push asks for another in place of a push waiting for you, or one you declined, once", () => {
    const sc = withPatch();
    sc.add({ type: "needs-user", request: ID, key: "approve-push:A", action: "Approve", detail: "", push: "A" });
    sc.add({ type: "try-planned", request: ID, push: "A", purpose: "p", command: ["./mach", "try"] });
    run(sc, cmd({ cmd: "revise-push", push: "A", text: "on mac" }));
    assert.deepEqual([sc.state().pushes.A.declined, sc.state().pushes.A.replan], ["on mac", true]);
    assert.deepEqual(sc.open(), []);
    run(sc, cmd({ cmd: "revise-push", push: "A", text: "again" }));

    // Declined first, then asked for another.
    sc.add({ type: "try-planned", request: ID, push: "B", purpose: "p", command: ["./mach", "try"] });
    sc.add({ type: "try-declined", request: ID, push: "B", text: "too slow" });
    run(sc, cmd({ cmd: "revise-push", push: "B", text: "fewer jobs" }));
    assert.equal(sc.state().pushes.B.replan, true);

    // Not one the factory withdrew, one made, or one never waiting for you.
    sc.add({ type: "try-planned", request: ID, push: "C", purpose: "p", command: ["./mach", "try"] });
    sc.add({ type: "try-declined", request: ID, push: "C", text: "not needed anymore", by: "factory" });
    run(sc, cmd({ cmd: "revise-push", push: "C", text: "x" }));
    sc.add({ type: "try-planned", request: ID, push: "D", purpose: "p", command: ["./mach", "try"] });
    sc.add({ type: "try-pushed", request: ID, push: "D", rev: "fed", url: "u" });
    run(sc, cmd({ cmd: "revise-push", push: "D", text: "x" }));
    sc.add({ type: "try-planned", request: ID, push: "E", purpose: "p", command: ["./mach", "try"] });
    run(sc, cmd({ cmd: "revise-push", push: "E", text: "x" }));
    run(sc, cmd({ cmd: "revise-push", push: "nope", text: "x" }));
    assert.deepEqual(executed(sc).map((e) => e.ok), [true, false, true, false, false, false, false]);
    assert.equal(sc.state().pushes.C.replan, undefined);
  });

  it("approve-push, take-it and hand-back answer their needs-user", () => {
    const sc = withPatch();
    run(sc, cmd({ cmd: "approve-push", push: "A" }));
    run(sc, cmd({ cmd: "take-it", item: "i-a" }));
    assert.deepEqual(sc.of("user-done").map((e) => e.key), ["approve-push:A", "take-it:i-a"]);
    run(sc, cmd({ cmd: "hand-back", item: "i-a" }));
    assert.equal(sc.state().items["i-a"].state, "handed back");
    assert.ok(executed(sc).every((e) => e.ok));
  });

  it("hand-back on a take-it leaves every group of that test to them, and only those", () => {
    const sc = withPatch();
    const item = (id: string, test: string) => sc.add({ type: "item-created", request: ID, item: id, folder: "a", group: { message: id, tests: [test], configs: ["linux"] } });
    item("i-a-2", "a/test_a.js");
    item("i-b", "a/test_b.js");
    sc.add({ type: "needs-user", request: ID, key: "take-it:i-a", action: "Someone else may be fixing test_a.js", detail: "Bug 5 - Intermittent test_a.js (assigned to kzar).", item: "i-a" });
    run(sc, cmd({ cmd: "hand-back", item: "i-a" }));
    const s = sc.state();
    assert.deepEqual(["i-a", "i-a-2", "i-b"].map((i) => s.items[i].state), ["handed back", "handed back", "not started"]);
    assert.equal(s.items["i-a-2"].detail, "left to whoever is fixing it: Bug 5 - Intermittent test_a.js (assigned to kzar).", "who is, wherever it shows");
    assert.deepEqual(sc.open(), []);
  });

  it("redo-annotations starts the skip-ifs group over", () => {
    const sc = withPatch();
    sc.add({ type: "item-created", request: ID, item: "i-annotations", folder: "a", group: { message: "skip-if annotations", tests: ["a/test_a.js"], configs: ["linux"] } });
    sc.add({ type: "item-state", request: ID, item: "i-annotations", state: "left as-is" });
    run(sc, cmd({ cmd: "redo-annotations" }));
    assert.equal(sc.state().items["i-annotations"].state, "not started");
    assert.equal(sc.view().itemResets.get("i-annotations"), 1);
    assert.ok(executed(sc).every((e) => e.ok));
  });

  it("poll-phab asks for a Phabricator poll now", () => {
    const sc = withPatch();
    run(sc, cmd({ cmd: "poll-phab" }));
    assert.equal(sc.state().pollRequested, sc.of("poll-requested")[0].t);
    assert.deepEqual(executed(sc), [{ ok: true, detail: undefined }]);
  });

  it("set-bug sets a patch's bug, or the meta bug", () => {
    const sc = withPatch();
    sc.add({ type: "needs-user", request: ID, key: "file-bug:p-a:meta-bug-step", action: "File", detail: "", patch: "p-a" });
    sc.add({ type: "meta-bug", request: ID, bug: null, draft: { product: "Testing", component: "General", summary: "meta", description: "d" } });
    sc.add({ type: "needs-user", request: ID, key: "meta-bug:a", action: "File the meta bug", detail: "", stack: "a" });
    run(sc, cmd({ cmd: "set-bug", patch: "p-a", bug: 2081216 }));
    run(sc, cmd({ cmd: "set-bug", patch: "meta", bug: 2081200 }));
    const s = sc.state();
    assert.equal(s.patches["p-a"].bug, 2081216);
    assert.equal(s.patches["p-a"].title, "Bug XXXXXXX - Fix");
    assert.equal(s.metaBug?.bug, 2081200);
    assert.equal(s.metaBug?.draft?.summary, "meta");
    assert.deepEqual(s.needsUser, []);
  });

  it("comment-bug-draft revises the draft with Sonnet, and the result replaces it", () => {
    const sc = withPatch();
    const c = cmd({ cmd: "comment-bug-draft", patch: "p-a", text: "it's in DOM: Events" });
    run(sc, c);
    const key = `revise-draft:p-a:${c.id}`;
    assert.equal(sc.plan(key).name, "revise-bug-draft");
    assert.equal(sc.plan(key).agent?.vars?.comments, "it's in DOM: Events");
    assert.equal(sc.plan(key).purpose.reason, "it's in DOM: Events", "the page says what it revised it after");
    assert.equal(sc.plan(key).item, "i-a", "listed with its group's jobs");
    sc.complete(key, { report: { draft: { product: "Core", component: "DOM: Events", summary: "s", description: "d" }, feedback: [] } });
    assert.equal(sc.state().patches["p-a"].bugDraft?.component, "DOM: Events");
  });

  it("a comment on the meta bug draft goes to the session that wrote it, which looks up what it needs", () => {
    const sc = withPatch();
    sc.startJob({ purpose: { key: "meta-draft:root:h", what: "meta-draft", stack: "root" }, kind: "agent", name: "write-meta-bug", cwd: "/wt/root", agent: { sessionId: "s-meta", resume: false, vars: { subject: "s", worktree: "/wt/root", stackFile: "f", overall: "o", summary: "", sections: "s" } } });
    sc.complete("meta-draft:root:h", { report: { description: "d", summary: "[meta] x", feedback: [] } });
    sc.add({ type: "meta-bug", request: ID, bug: null, draft: { product: "Core", component: "DOM", summary: "[meta] x", description: "d", blocks: [2063593] } });
    const c = cmd({ cmd: "comment-bug-draft", patch: "meta", text: "reference the bugs that added the standalone jobs" });
    run(sc, c);
    const plan = sc.plan(`meta-draft:root:revise:${c.id}`);
    assert.deepEqual([plan.name, plan.agent?.sessionId, plan.agent?.resume, plan.cwd], ["write-meta-bug", "s-meta", true, "/wt/root"]);
    assert.match(plan.agent?.message ?? "", /reference the bugs that added the standalone jobs[\s\S]*Never ask them for something you can find/);
    // Bug fields it was asked to change go into the draft.
    sc.complete(`meta-draft:root:revise:${c.id}`, { report: { description: "d2", answer: "moved it", product: "Testing", component: "General", blocks: [1975728], feedback: [] } });
    const draft = sc.state().metaBug?.draft;
    assert.deepEqual([draft?.product, draft?.component, draft?.blocks, draft?.description, draft?.summary], ["Testing", "General", [2063593, 1975728], "d2", "[meta] x"]);
  });

  it("comment-fix and stack-comments resume the patch's author; while it runs, go to its inbox", () => {
    const sc = withPatch();
    const c = cmd({ cmd: "comment-fix", patch: "p-a", text: "drop the timeout" });
    run(sc, c);
    const plan = sc.plan(`author:i-a:comment:${c.id}`);
    assert.equal(plan.agent?.sessionId, "s-1");
    assert.equal(plan.agent?.resume, true);
    assert.match(plan.agent?.message ?? "", /^A comment on your fix:\ndrop the timeout/);
    assert.equal(sc.state().items["i-a"].state, "investigating");
    // It answers each point with what backs it; the page shows the comment with that answer.
    assert.match(plan.agent?.message ?? "", /answering each point of it in a line/);
    assert.deepEqual(sc.state().patches["p-a"].yourComments?.map((x) => [x.text, x.key]), [["drop the timeout", `author:i-a:comment:${c.id}`]]);
    const nit = cmd({ cmd: "stack-comments", stack: "a", comments: [{ patch: "p-a", text: "nit" }] });
    const effects = run(sc, nit);
    assert.equal(executed(sc).at(-1)!.ok, true);
    const inbox = effects.find((e) => e.type === "inbox");
    assert.ok(inbox?.type === "inbox" && inbox.session === "s-1" && /On .*: nit/.test(inbox.message.text) && inbox.message.id === nit.id);
    assert.deepEqual(sc.state().patches["p-a"].yourComments?.map((x) => [x.text, x.key]).at(-1), ["nit", `author:i-a:comment:${c.id}`], "answered by the run that has it");
  });

  it("approve records the version stack-viewer showed, by its fingerprint; a commit git can't read is refused", () => {
    const sc = withPatch();
    run(sc, cmd({ cmd: "approve", patch: "p-a", sha: sha("1") }), { fingerprint: (s) => (s === sha("1") ? "fp-1" : undefined) });
    assert.deepEqual(sc.state().patches["p-a"].approved, { sha: sha("1"), fingerprint: "fp-1", t: sc.of("patch-approved")[0].t });
    // Kept when its commit changes.
    sc.add({ type: "patch", request: ID, patch: "p-a", item: "i-a", sha: sha("2"), worktree: "/wt/a", title: "Bug XXXXXXX - Fix", bug: null });
    assert.equal(sc.state().patches["p-a"].approved?.sha, sha("1"));
    run(sc, cmd({ cmd: "approve", patch: "p-a", sha: sha("3") }));
    assert.deepEqual(executed(sc).at(-1), { ok: false, detail: `git can't read commit ${sha("3").slice(0, 12)}` });
  });

  it("review-send gives the author your new comments and what you want addressed; done, ignore and replies to post are only recorded", () => {
    const sc = withPatch();
    sc.add({ type: "test-plan", request: ID, patch: "p-a", text: "Ran it 20 times.\nGreen on try." });
    sc.add({ type: "review-status", request: ID, patch: "p-a", revision: 7, status: "needs-review", reviewers: [], comments: [{ id: 41, author: "smaug", file: "a/test_a.js", line: 3, text: "Why a timeout?", done: false }, { id: 42, author: "smaug", text: "nit: typo", done: false }] });
    sc.startJob({ purpose: { key: "review:p-a:x", what: "review", item: "i-a", patch: "p-a", sha: sha("1").slice(0, 12) }, kind: "agent", name: "review-patch", item: "i-a", cwd: "/wt/a" });
    sc.complete("review:p-a:x", { report: { verdict: "findings", findings: [{ severity: "nit", file: "a/test_a.js", line: 5, text: "Dead code" }], feedback: [] } });
    const review = sc.view().byKey.get("review:p-a:x")![0].job;
    sc.startJob({ purpose: { key: "test-plan:p-a:v1:h", what: "test-plan", patch: "p-a" }, kind: "agent", name: "write-test-plan", item: "i-a", cwd: "/wt/a", agent: { sessionId: "s-plan", resume: false } });
    sc.complete("test-plan:p-a:v1:h", { report: { testPlan: "Ran it 20 times.\nGreen on try.", feedback: [] } });
    const c = cmd({
      cmd: "review-send",
      comments: [
        { patch: "p-a", id: "c-new1", text: "Why?", quote: "x", anchor: { file: "a/test_a.js", line: 2 }, sha: sha("1") },
        { patch: "p-a", id: "c-new3", text: "Say why.", quote: "Fix", anchor: { file: "(commit)", line: 1 } },
        { patch: "p-a", id: "c-new2", text: "Say which platform", quote: "try", anchor: { file: "(section:test-plan)", line: 2 } },
      ],
      responses: [
        { patch: "p-a", id: "phab-41", response: "address" },
        { patch: "p-a", id: "phab-42", response: "reply", text: "Fixed, thanks." },
        { patch: "p-a", id: `f-${review}-0`, response: "address" },
        { patch: "p-a", id: "c-old", response: "done" },
      ],
    });
    run(sc, c, { report: (job) => sc.reports.get(job) });
    assert.deepEqual(executed(sc).at(-1), { ok: true, detail: undefined });
    const key = `author:i-a:stack-comments:${c.id}`;
    const message = sc.plan(key).agent?.message ?? "";
    assert.match(message, /- On [^:]+: a\/test_a\.js:2, on "x": Why\?/);
    assert.match(message, /the commit message, line 1, on "Fix": Say why\./);
    assert.doesNotMatch(message, /which platform/, "the test plan is its writer's");
    const plan = sc.plan(`test-plan:p-a:v1:review:${c.id}`);
    assert.equal(plan.agent?.resume, true);
    assert.match(plan.agent?.message ?? "", /- the test plan, line 2, on "try": Say which platform/);
    assert.match(message, /address this comment of smaug on Phabricator \(D7, a\/test_a\.js:3\): Why a timeout\?/);
    assert.match(message, /address this finding of a critical review \(nit, a\/test_a\.js:5\): Dead code/);
    assert.doesNotMatch(message, /typo|c-old/, "a reply to post and a done comment aren't the author's");
    const p = sc.state().patches["p-a"];
    assert.deepEqual(p.replyDrafts, [{ commentId: 42, text: "Fixed, thanks." }], "shown on the request page to post, like the factory's drafts");
    assert.deepEqual(Object.fromEntries(Object.entries(p.responses!).map(([id, x]) => [id, [x.response, x.key]])), { "c-old": ["done", undefined], "phab-42": ["reply", undefined], "phab-41": ["address", key], [`f-${review}-0`]: ["address", key] });
    assert.deepEqual(p.yourComments?.map((x) => [x.id, x.key, x.anchor?.file, x.lines]), [["c-new2", `test-plan:p-a:v1:review:${c.id}`, "(section:test-plan)", ["Green on try."]], ["c-new1", key, "a/test_a.js", undefined], ["c-new3", key, "(commit)", undefined]]);
    // A reply written, then done ticked: stack-viewer gives the reply with the latest response.
    run(sc, cmd({ cmd: "review-send", comments: [], responses: [{ patch: "p-a", id: "phab-42", response: "done", text: "Fixed now." }] }));
    const after = sc.state().patches["p-a"];
    assert.deepEqual([after.replyDrafts, after.responses?.["phab-42"].response], [[{ commentId: 42, text: "Fixed now." }], "done"]);
  });

  it("a global tell-factory creates a request to route, named from its text; one for an unknown request does nothing", () => {
    const { request: _r, ...global } = cmd({ cmd: "tell-factory", text: "Burn down dom/base/test, skip Android" });
    const effects = commandEffects(global as Command, { config, exists: () => false, fingerprint: () => undefined, report: () => undefined, plan: () => undefined });
    assert.deepEqual(effects, [{ type: "event", event: { type: "request-created", request: "r-20261015-burn-down-dom-base-test-skip", kind: "unrouted", text: "Burn down dom/base/test, skip Android", command: global.id } }]);
    assert.deepEqual(commandEffects(cmd({ cmd: "tell-factory", request: "r-nope", text: "x" }), { config, exists: () => false, fingerprint: () => undefined, report: () => undefined, plan: () => undefined }), []);
  });

  it("plan-findings makes a plan request of the findings not sent yet, each with its item and notes; add-item asks for a work item", () => {
    const sc = withPatch();
    sc.add({ type: "findings", request: ID, item: "i-a", job: "j-1", findings: [{ title: "The harness kills the next test", text: "See task abc." }] });
    const effects = commandEffects(cmd({ cmd: "plan-findings" }), { config, state: sc.state(), view: sc.view(), exists: () => false, fingerprint: () => undefined, report: () => undefined, plan: () => undefined });
    const created = effects.flatMap((e) => (e.type === "event" && e.event.type === "request-created" ? [e.event] : []))[0];
    assert.equal(created.kind, "plan");
    assert.equal(created.request, "r-20261015-findings-of-r-20261015-test");
    assert.match(created.text, /## The harness kills the next test\n\nFound by work item i-a \(a\/test_a\.js\) of request r-20261015-test; its notes are in \/state\/requests\/r-20261015-test\/items\/i-a\/notes\.\n\nSee task abc\./);
    for (const e of effects) if (e.type === "event" && e.event.request === ID) sc.add(e.event);
    assert.deepEqual(sc.state().findingsSent, { "j-1:0": created.request });
    run(sc, cmd({ cmd: "plan-findings" }));
    assert.equal(executed(sc).at(-1)?.ok, false, "nothing left to send");
    // One on topic after all: a work item here, once.
    sc.add({ type: "findings", request: ID, item: "i-a", job: "j-2", findings: [{ title: "pidof misses renamed processes", text: "In task def." }] });
    run(sc, cmd({ cmd: "fix-finding", key: "j-2:0" }));
    const asked = sc.state().askedItems!.at(-1)!;
    assert.equal(asked.title, "pidof misses renamed processes");
    assert.match(asked.task, /^In task def\.\n\nFound by work item i-a \(a\/test_a\.js\) of request r-20261015-test; its notes are in /);
    assert.equal(sc.state().findingsSent?.["j-2:0"], ID);
    run(sc, cmd({ cmd: "fix-finding", key: "j-2:0" }));
    assert.deepEqual(executed(sc).at(-1), { ok: false, detail: "that finding already went to a work item here" });
    // One that makes no sense: dropped, then neither fixed here nor sent.
    sc.add({ type: "findings", request: ID, item: "i-b", job: "j-3", findings: [{ title: "Nonsense", text: "No." }] });
    run(sc, cmd({ cmd: "drop-finding", key: "j-3:0" }));
    assert.deepEqual(sc.state().findingsDropped, ["j-3:0"]);
    run(sc, cmd({ cmd: "fix-finding", key: "j-3:0" }));
    assert.deepEqual(executed(sc).at(-1), { ok: false, detail: "that finding was dropped" });
    run(sc, cmd({ cmd: "plan-findings" }));
    assert.equal(executed(sc).at(-1)?.ok, false, "nothing left to send: the dropped one isn't");
    // One on a bug you filed: closed like a dropped one.
    sc.add({ type: "findings", request: ID, item: "i-e", job: "j-6", findings: [{ title: "Leak", text: "l", product: "Core", component: "DOM" }] });
    run(sc, cmd({ cmd: "file-finding", key: "j-6:0", bug: 2000123 }));
    assert.deepEqual(sc.state().findingsFiled, { "j-6:0": 2000123 });
    run(sc, cmd({ cmd: "fix-finding", key: "j-6:0" }));
    assert.deepEqual(executed(sc).at(-1), { ok: false, detail: "that finding is on bug 2000123" });
    run(sc, cmd({ cmd: "plan-findings" }));
    assert.equal(executed(sc).at(-1)?.ok, false, "nor the filed one");
    // An item a plan makes of some of them: those become its.
    sc.add({ type: "findings", request: ID, item: "i-c", job: "j-4", findings: [{ title: "A", text: "a" }, { title: "B", text: "b" }] });
    run(sc, cmd({ cmd: "add-item", title: "Fix A and B", task: "Both.", findings: ["j-4:0", "j-4:1", "j-3:0"], reason: "r" }));
    assert.deepEqual([sc.state().findingsSent?.["j-4:0"], sc.state().findingsSent?.["j-4:1"], sc.state().findingsSent?.["j-3:0"]], [ID, ID, undefined], "not the dropped one");
    // Some sent to a request already at work on them: its recover agent gets their texts.
    sc.add({ type: "findings", request: ID, item: "i-d", job: "j-5", findings: [{ title: "The emulator freezes", text: "In task xyz." }] });
    const other = { id: "r-harness" } as RequestState;
    const sent = commandEffects(cmd({ cmd: "send-findings", keys: ["j-5:0"], to: "r-harness", text: "Check these against your push." }), { config, state: sc.state(), view: sc.view(), exists: () => true, fingerprint: () => undefined, report: () => undefined, plan: () => undefined, other: (id) => (id === "r-harness" ? other : undefined) });
    const start = sent.find((e) => e.type === "start");
    assert.equal(start?.type === "start" && start.request, "r-harness");
    assert.match(String(start?.type === "start" && start.plan.agent?.vars?.text), /^Check these against your push\.\n\nIssues the work items of request[\s\S]*## The emulator freezes\n\nFound by work item i-d[\s\S]*In task xyz\./);
    assert.ok(sent.some((e) => e.type === "event" && e.event.type === "findings-sent" && e.event.to === "r-harness" && e.event.keys.join() === "j-5:0"));
    run(sc, cmd({ cmd: "add-item", title: "Fix the kill", task: "Kill the right process.", reason: "r" }));
    assert.deepEqual(sc.state().askedItems?.at(-1) && [sc.state().askedItems!.at(-1)!.title, sc.state().askedItems!.at(-1)!.task], ["Fix the kill", "Kill the right process."]);
  });

  it("open-request makes a request of its text, as the factory's box does, and notes it here", () => {
    const sc = withPatch();
    const made = commandEffects(cmd({ cmd: "open-request", text: "Audit the netwerk run-sequentially annotations.", reason: "the user wants it apart" }), { config, state: sc.state(), view: sc.view(), exists: () => false, fingerprint: () => undefined, report: () => undefined, plan: () => undefined });
    const created = made.find((e) => e.type === "event" && e.event.type === "request-created");
    assert.ok(created?.type === "event" && created.event.type === "request-created" && created.event.kind === "unrouted" && created.event.request !== ID && created.event.text === "Audit the netwerk run-sequentially annotations.");
    assert.ok(made.some((e) => e.type === "event" && e.event.request === ID && e.event.type === "note" && e.event.text.includes(created.event.request)));
  });

  it("tell-factory starts the recover agent, whose plan comes to you; a reply resumes it", () => {
    const sc = withPatch();
    const c = cmd({ cmd: "tell-factory", text: "Lando was down, re-push" });
    run(sc, c);
    const plan = sc.plan(`recover:${c.id}`);
    assert.equal(plan.name, "recover");
    assert.equal(plan.cwd, "/state");
    assert.deepEqual(plan.agent?.vars, { text: "Lando was down, re-push", id: ID, stateDir: `/state/requests/${ID}` });
    const retry: PlannedCommand = { cmd: "retry-job", job: "j-1", reason: "Lando error" };
    const job = sc.complete(`recover:${c.id}`, { report: { answer: "I'll retry the push.", plan: [retry], cannotDo: [], questions: ["which push?"], feedback: [] } });
    const s = sc.state();
    assert.deepEqual(s.recoveryPlans[0].plan, [retry]);
    assert.equal(s.recoveryPlans[0].answer, "I'll retry the push.");
    assert.equal(s.needsUser[0].action, "Its answer to you");
    assert.deepEqual(s.needsUser.map((x) => [x.key, x.job]), [[`recovery:${job}`, job]]);

    const reply = cmd({ cmd: "reply-recovery", job, text: "push A" });
    run(sc, reply);
    assert.equal(sc.plan(`recover:${reply.id}`).agent?.resume, true);
    const second = sc.complete(`recover:${reply.id}`, { report: { answer: "Done.", plan: [], cannotDo: [], questions: [], feedback: [] } });
    assert.deepEqual(sc.open(), [`recovery:${second}`]);
  });

  it("running a command of a recovery plan answers that plan; set-state answers the item's failed job", () => {
    const sc = withPatch();
    const c = cmd({ cmd: "tell-factory", text: "it's fixed on central" });
    run(sc, c);
    const planned: PlannedCommand = { cmd: "set-state", item: "i-a", state: "left as-is", reason: "fixed on central" };
    const job = sc.complete(`recover:${c.id}`, { report: { answer: "Done.", plan: [planned], cannotDo: [], questions: [], feedback: [] } });
    sc.add({ type: "needs-user", request: ID, key: "failed:j-9", action: "failed", detail: "d", job: "j-9", item: "i-a" });
    assert.deepEqual(sc.open(), [`recovery:${job}`, "failed:j-9"]);
    run(sc, cmd({ ...planned }));
    assert.deepEqual(sc.open(), []);
  });

  it("retry-job runs a script again as written and an agent by resuming it; cancel-job cancels", () => {
    const sc = withPatch();
    sc.startJob({ purpose: { key: "prior-art:i-a", what: "prior-art", item: "i-a" }, kind: "script", name: "bugzilla.ts prior-art", item: "i-a", cwd: "/r", cli: { tool: "bugzilla.ts", args: ["prior-art", "a/test_a.js"] } });
    const job = sc.complete("prior-art:i-a", { exitCode: 1, error: "down" });
    sc.add({ type: "needs-user", request: ID, key: `failed:${job}`, action: "failed", detail: "down", job });
    run(sc, cmd({ cmd: "retry-job", job, reason: "Bugzilla is back" }));
    assert.deepEqual(sc.plan("prior-art:i-a").cli, { tool: "bugzilla.ts", args: ["prior-art", "a/test_a.js"] });
    assert.deepEqual(sc.open(), []);

    const author = sc.view().byKey.get("author:i-a:initial")![0].job;
    run(sc, cmd({ cmd: "retry-job", job: author, reason: "r" }));
    assert.equal(sc.plan("author:i-a:initial").agent?.resume, true);
    // Its session is now running: a second retry waits.
    run(sc, cmd({ cmd: "retry-job", job: author, reason: "r" }));
    assert.equal(executed(sc).at(-1)?.ok, false);
    assert.deepEqual(run(sc, cmd({ cmd: "cancel-job", job: author, reason: "stuck" }))[0], { type: "cancel", job: author, request: ID, detail: "cancelled by you" });
  });

  it("retry starts another agent than an author afresh: its session may hold that it can't report", () => {
    const sc = withPatch();
    sc.startJob({ purpose: { key: "prior-art-verdict:i-a", what: "prior-art-verdict", item: "i-a" }, kind: "agent", name: "prior-art-verdict", item: "i-a", cwd: "/r", agent: { sessionId: "s-judge", resume: false, vars: { test: "a/test_a.js", facts: "f" } } });
    const job = sc.complete("prior-art-verdict:i-a", { error: "invalid report: $: no structured_output" });
    sc.add({ type: "needs-user", request: ID, key: `failed:${job}`, action: "prior-art-verdict failed twice", detail: "", job });
    run(sc, cmd({ cmd: "retry", job }));
    const plan = sc.plan("prior-art-verdict:i-a");
    assert.equal(plan.agent?.resume, false);
    assert.notEqual(plan.agent?.sessionId, "s-judge");
    assert.deepEqual(plan.agent?.vars, { test: "a/test_a.js", facts: "f" });
    // A retry of that retry starts afresh too.
    const again = sc.complete("prior-art-verdict:i-a", { error: "invalid report: $: no structured_output" });
    sc.add({ type: "needs-user", request: ID, key: `failed:${again}`, action: "prior-art-verdict failed twice", detail: "", job: again });
    run(sc, cmd({ cmd: "retry", job: again }));
    assert.equal(sc.plan("prior-art-verdict:i-a").agent?.resume, false);
    assert.deepEqual(sc.plan("prior-art-verdict:i-a").agent?.vars, { test: "a/test_a.js", facts: "f" });
  });

  it("retry starts an author afresh when its session has no conversation (its first run died before writing one)", () => {
    const sc = withPatch();
    sc.startJob({ purpose: { key: "author:i-b:initial", what: "author", item: "i-b", reason: "initial" }, kind: "agent", name: "investigate-and-fix", item: "i-b", cwd: "/wt/b", agent: { sessionId: "s-lost", resume: false, vars: { test: "b/test_b.js", worktree: "/wt/b", notes: "/state/notes", failureSummary: "f", request: "r" } } });
    sc.complete("author:i-b:initial", { error: "no result line (exit code 0): Configuration error in ~/.claude.json" });
    sc.startJob({ purpose: { key: "author:i-b:initial", what: "author", item: "i-b", reason: "initial" }, kind: "agent", name: "investigate-and-fix", item: "i-b", cwd: "/wt/b", agent: { sessionId: "s-lost", resume: true, message: "continue" } });
    const job = sc.complete("author:i-b:initial", { error: "claude reported an error: No conversation found with session ID: s-lost" });
    run(sc, cmd({ cmd: "retry", job }));
    const plan = sc.plan("author:i-b:initial");
    assert.equal(plan.agent?.resume, false);
    assert.notEqual(plan.agent?.sessionId, "s-lost");
    assert.equal(plan.agent?.vars?.test, "b/test_b.js");
  });

  it("land-before puts a patch under another, refusing patches the request doesn't have", () => {
    const sc = withPatch();
    sc.add({ type: "patch", request: ID, patch: "p-b", item: "i-a", sha: sha("2"), worktree: "/wt/a", title: "Bug XXXXXXX - Mark it", bug: null });
    sc.add({ type: "dep", request: ID, dep: { patch: "p-a", needs: "p-b", kind: "hard", reason: "doesn't apply without it", source: "textual" } });
    run(sc, cmd({ cmd: "land-before", patch: "p-x", before: "p-a", reason: "r" }));
    run(sc, cmd({ cmd: "land-before", patch: "p-a", before: "p-b", reason: "the user wants it first" }));
    assert.deepEqual(executed(sc).map((e) => e.ok), [false, true]);
    assert.deepEqual([sc.state().patches["p-a"].deps, sc.state().patches["p-b"].deps.map((d) => [d.needs, d.source])], [[], [["p-a", "user"]]]);
  });

  it("resume-agent, set-state, redo-step, edit-config and shell", () => {
    const sc = withPatch();
    const resume = cmd({ cmd: "resume-agent", item: "i-a", message: "stop and report what you have", reason: "6 hours" });
    run(sc, resume);
    assert.equal(sc.plan(`author:i-a:recovery:${resume.id}`).agent?.message, "stop and report what you have");
    sc.complete(`author:i-a:recovery:${resume.id}`, { report: { state: "handed back", summary: "s", cause: "c", verification: "v", commits: [], landsAfter: [], feedback: [] } });
    run(sc, cmd({ cmd: "set-state", item: "i-a", state: "left as-is", reason: "fixed on central" }));
    assert.equal(sc.state().items["i-a"].state, "left as-is");
    run(sc, cmd({ cmd: "redo-step", item: "i-a", step: "investigate and fix", reason: "new info" }));
    assert.equal(sc.view().itemResets.get("i-a"), 1);
    run(sc, cmd({ cmd: "redo-step", step: "verify on try", reason: "re-plan" }));
    assert.equal(sc.state().step, "verify on try");
    run(sc, cmd({ cmd: "edit-config", config: { platforms: ["linux"] }, reason: "r" }));
    assert.deepEqual(sc.state().config, { platforms: ["linux"] });
    const shell = cmd({ cmd: "shell", cwd: "/wt/a", command: "git status", reason: "look" });
    run(sc, shell);
    const plan = sc.plan(`shell:${shell.id}`);
    assert.deepEqual([plan.cwd, plan.cmd], ["/wt/a", ["sh", "-c", "git status"]]);
  });

  it("set-state closing an item stops its running author; one that doesn't close it leaves it running", () => {
    const sc = withPatch();
    const resume = cmd({ cmd: "resume-agent", item: "i-a", message: "look again", reason: "r" });
    run(sc, resume);
    const running = sc.view().byKey.get(`author:i-a:recovery:${resume.id}`)![0].job;
    assert.ok(!run(sc, cmd({ cmd: "set-state", item: "i-a", state: "reviewed", reason: "r" })).some((e) => e.type === "cancel"));
    const effects = run(sc, cmd({ cmd: "set-state", item: "i-a", state: "left as-is", reason: "the harness, not the test" }));
    assert.deepEqual(effects.find((e) => e.type === "cancel"), { type: "cancel", job: running, request: ID, detail: "cancelled by you" });
  });

  it("hand-off stops the factory's work on the groups, keeps them out of its hands, and writes the prompt for your session from all it knows", () => {
    const sc = withPatch();
    const resume = cmd({ cmd: "resume-agent", item: "i-a", message: "look again", reason: "r" });
    run(sc, resume);
    const running = sc.view().byKey.get(`author:i-a:recovery:${resume.id}`)![0].job;
    sc.add({ type: "needs-user", request: ID, key: "file-bug:p-a", action: "file", detail: "d", patch: "p-a", item: "i-a" });
    const c = cmd({ cmd: "hand-off", items: ["i-a"], reason: "GC/CC is mine now" });
    const effects = run(sc, c);
    assert.deepEqual(effects.find((e) => e.type === "cancel"), { type: "cancel", job: running, request: ID, detail: "cancelled by you" });
    assert.equal(sc.state().items["i-a"].state, "taken over");
    assert.deepEqual(sc.open(), []);
    const plan = sc.plan(`hand-off:${c.id}`);
    assert.equal(plan.name, "write-hand-off");
    const refs = JSON.parse(plan.files![0].content);
    assert.equal(plan.agent?.vars?.referencesFile, plan.files![0].path);
    assert.deepEqual(refs.groups[0].patches.map((p: { sha: string }) => p.sha), [sha("1")]);
    assert.deepEqual(refs.groups[0].sessions.map((x: { sessionId: string }) => x.sessionId), ["s-1", "s-1"]);
    assert.match(refs.groups[0].sessions[0].transcript, /\/\.claude\/projects\/-wt-a\/s-1\.jsonl$/);
    assert.equal(refs.groups[0].worktrees[0].keptCommits, "refs/fix-factory/a/");
    sc.complete(`hand-off:${c.id}`, { report: { prompt: "Take over test_a.js.\n", feedback: [] } });
    assert.deepEqual(sc.state().handOffs.map((h) => [h.items, h.text]), [[["i-a"], "Take over test_a.js."]]);
  });

  it("split-off moves some groups to a new request of their own, this one going on with the rest, unarchived", () => {
    const sc = withPatch();
    sc.add({ type: "item-created", request: ID, item: "i-b", folder: "b", group: { message: "bang", tests: ["b/test_b.js"], configs: ["linux"] } });
    sc.startJob({ purpose: { key: "author:i-b:initial", what: "author", item: "i-b", reason: "initial" }, kind: "agent", name: "investigate-and-fix", item: "i-b", cwd: "/wt/b", agent: { sessionId: "s-2", resume: false, vars: { test: "b/test_b.js", worktree: "/wt/b", notes: "/state/notes", failureSummary: "bang", request: "r" } } });
    sc.complete("author:i-b:initial", { report: { state: "fix verified locally", summary: "s", cause: "c", verification: "v", commits: [sha("2")], landsAfter: [], feedback: [] } });
    sc.add({ type: "patch", request: ID, patch: "p-b", item: "i-b", sha: sha("2"), worktree: "/wt/b", title: "Bug 5 - Fix b", bug: 5 });
    sc.add({ type: "review-status", request: ID, patch: "p-a", revision: 100, status: "published", reviewers: [], comments: [] } as never);
    for (const item of ["i-a", "i-b"]) sc.add({ type: "item-state", request: ID, item, state: "in stack" });
    const off = commandEffects(cmd({ cmd: "split-off", title: "Wayland failures", groups: [{ item: "i-b", why: "Wayland only" }], reason: "out of scope" }), { config, state: sc.state(), view: sc.view(), exists: () => false, fingerprint: () => undefined, report: () => undefined, plan: () => undefined, events: () => sc.events });
    const byRequest = new Map<string, Event[]>();
    for (const e of off) if (e.type === "event") byRequest.set(e.event.request, [...(byRequest.get(e.event.request) ?? []), { v: 1, t: "2026-10-27T10:00:00.000Z", ...e.event } as Event]);
    const [id] = [...byRequest.keys()].filter((x) => x !== ID);
    const made = foldEvents(byRequest.get(id)!);
    assert.deepEqual([made.text, made.splitFrom, Object.keys(made.items), Object.keys(made.patches)], ["Wayland failures", ID, ["i-b"], ["p-b"]]);
    const original = foldEvents([...sc.events, ...byRequest.get(ID)!]);
    assert.notEqual(original.step, "done", "not archived");
    assert.equal(original.splitInto, undefined);
    assert.equal(original.items["i-b"].state, "taken over");
    assert.equal(original.items["i-a"].state, "in stack", "its own, landed patch stays");
    assert.deepEqual(original.movedTo, { "i-b": id });
    // A group left behind moves there afterwards.
    sc.add({ type: "item-created", request: ID, item: "i-c", folder: "c", group: { message: "boom", tests: ["c/test_c.js"], configs: ["linux"] } });
    const all = [...sc.events, ...byRequest.get(ID)!];
    const move = commandEffects(cmd({ cmd: "move-groups", to: id, groups: [{ item: "i-c", why: "Wayland only too" }], reason: "left behind" }), {
      config, state: foldEvents(all), view: buildView(all), exists: () => true, fingerprint: () => undefined, report: () => undefined, plan: () => undefined, events: (x) => (x === ID ? all : byRequest.get(x)!), other: () => made,
    });
    assert.ok(move.some((e) => e.type === "event" && e.event.type === "groups-moved"), JSON.stringify(move.find((e) => e.type === "event" && e.event.type === "command-executed")));
  });

  it("split-request makes a request per part with its groups' history and the pushes made, and archives this one", () => {
    const sc = withPatch();
    sc.add({ type: "item-created", request: ID, item: "i-b", folder: "b", group: { message: "bang", tests: ["b/test_b.js"], configs: ["linux"] } });
    sc.startJob({ purpose: { key: "author:i-b:initial", what: "author", item: "i-b", reason: "initial" }, kind: "agent", name: "investigate-and-fix", item: "i-b", cwd: "/wt/b", agent: { sessionId: "s-2", resume: false, vars: { test: "b/test_b.js", worktree: "/wt/b", notes: "/state/notes", failureSummary: "bang", request: "r" } } });
    sc.complete("author:i-b:initial", { report: { state: "fix verified locally", summary: "s", cause: "c", verification: "v", commits: [sha("2")], landsAfter: [], feedback: [] } });
    sc.add({ type: "patch", request: ID, patch: "p-b", item: "i-b", sha: sha("2"), worktree: "/wt/b", title: "Bug 5 - Fix b", bug: 5 });
    for (const item of ["i-a", "i-b"]) sc.add({ type: "item-state", request: ID, item, state: "in stack" });
    sc.add({ type: "try-planned", request: ID, push: "root-1", purpose: "the stack", command: ["./mach", "try"] });
    sc.add({ type: "try-pushed", request: ID, push: "root-1", rev: "r1", url: "https://treeherder/r1" });
    sc.add({ type: "try-finished", request: ID, push: "root-1", result: "green", summary: "green" });
    sc.add({ type: "try-planned", request: ID, push: "root-2", purpose: "not made", command: ["./mach", "try"] });
    sc.add({ type: "needs-user", request: ID, key: "file-bug:p-a", action: "file", detail: "d", patch: "p-a", item: "i-a" });
    sc.add({ type: "needs-user", request: ID, key: "approve-push:root-2", action: "approve", detail: "d", push: "root-2" });
    const split = (parts: { title: string; groups: { item: string; why: string }[] }[]) =>
      commandEffects(cmd({ cmd: "split-request", parts, reason: "two topics" }), { config, state: sc.state(), view: sc.view(), exists: () => false, fingerprint: () => undefined, report: () => undefined, plan: () => undefined, events: () => sc.events });
    const parts = [{ title: "Fix the tests failing alone", groups: [{ item: "i-a", why: "removes a standalone skip-if" }] }, { title: "Fix intermittent failures", groups: [{ item: "i-b", why: "no skip-if" }] }];

    sc.add({ type: "dep", request: ID, dep: { patch: "p-b", needs: "p-a", kind: "hard", reason: "builds on it", source: "textual" } });
    const refused = split(parts);
    assert.match(refused.map((e) => (e.type === "event" && e.event.type === "command-executed" ? e.event.detail : "")).join(""), /Fix b needs Bug XXXXXXX - Fix \(builds on it\): put them in the same part/);
    sc.add({ type: "dep-removed", request: ID, patch: "p-b", needs: "p-a" });

    const byRequest = new Map<string, Event[]>();
    for (const e of split(parts)) if (e.type === "event") byRequest.set(e.event.request, [...(byRequest.get(e.event.request) ?? []), { v: 1, t: "2026-10-27T10:00:00.000Z", ...e.event } as Event]);
    const ids = [...byRequest.keys()].filter((id) => id !== ID);
    assert.deepEqual(ids, ["r-20261015-fix-the-tests-failing", "r-20261015-fix-intermittent-failures"]);
    const [a, b] = ids.map((id) => foldEvents(byRequest.get(id)!));
    assert.deepEqual([Object.keys(a.items), Object.keys(a.patches), Object.keys(b.items), Object.keys(b.patches)], [["i-a"], ["p-a"], ["i-b"], ["p-b"]]);
    assert.equal(a.splitFrom, ID);
    assert.equal(a.step, "stack");
    assert.equal(a.text, "Fix the tests failing alone");
    // The push made is evidence for both; the planned one isn't copied, nor the stack's flags.
    assert.deepEqual([Object.keys(a.pushes), Object.keys(b.pushes)], [["root-1"], ["root-1"]]);
    assert.equal(a.pushes["root-1"].result, "green");
    assert.deepEqual(a.needsUser.map((n) => n.key), ["file-bug:p-a"]);
    assert.deepEqual(b.needsUser, []);
    // Their sessions, which resumes use.
    assert.deepEqual(Object.values(b.jobs).map((j) => j.sessionId), ["s-2"]);
    // Its planner takes it from there: its own stack, from its groups' commits.
    const part = new Scenario("try-push", { rev: "abc" });
    const [created, ...rest] = byRequest.get(ids[1])!;
    part.events = [created, ...part.events.slice(1, 3).map((e) => ({ ...e, request: ids[1] })), ...rest];
    for (const [job, report] of sc.reports) part.reports.set(job, report);
    assert.ok(part.settle().includes("wt:root"), "a worktree for its stack");
    const original = foldEvents([...sc.events, ...byRequest.get(ID)!]);
    assert.deepEqual([original.splitInto, original.step, original.needsUser], [ids, "done", []]);
    assert.deepEqual(original.movedTo, { "i-a": ids[0], "i-b": ids[1] });
    // A group in the wrong part moves to another of the same split, with its history; its pushes are there already.
    const source = byRequest.get(ids[0])!;
    const move = commandEffects(cmd({ cmd: "move-groups", request: ids[0], to: ids[1], groups: [{ item: "i-a", why: "no skip-if" }], reason: "wrong part" }), {
      config, state: foldEvents(source), view: buildView(source), exists: () => true, plan: () => undefined, fingerprint: () => undefined, report: () => undefined,
      events: (id) => byRequest.get(id)!, other: (id) => foldEvents(byRequest.get(id)!),
    });
    for (const e of move) if (e.type === "event") byRequest.get(e.event.request)!.push({ v: 1, t: "2026-10-27T11:00:00.000Z", ...e.event } as Event);
    const [from, to] = [foldEvents(byRequest.get(ids[0])!), foldEvents(byRequest.get(ids[1])!)];
    assert.deepEqual([from.items["i-a"].state, from.movedTo], ["taken over", { "i-a": ids[1] }]);
    assert.deepEqual([Object.keys(to.items).sort(), Object.keys(to.patches).sort(), Object.keys(to.pushes)], [["i-a", "i-b"], ["p-a", "p-b"], ["root-1"]]);
    assert.ok(move.some((e) => e.type === "copy-report" && e.to === ids[1]), "its author's report goes along");
    // What's sent to it afterwards is refused: its groups go on elsewhere.
    for (const e of byRequest.get(ID)!) sc.add(e);
    run(sc, cmd({ cmd: "continue", item: "i-a", text: "remove the skip-if" }));
    assert.match(executed(sc).at(-1)?.detail ?? "", /this request was split into r-20261015-fix-the-tests-failing, r-20261015-fix-intermittent-failures: send it there/);
  });

  it("start-agent starts a fresh session on the item, which later resumes use", () => {
    const sc = withPatch();
    sc.add({ type: "needs-user", request: ID, key: "failed:j-old", action: "investigate-and-fix failed twice", detail: "x", item: "i-a" });
    const c = cmd({ cmd: "start-agent", item: "i-a", prompt: "Fix it in the product, not with a wait.", reason: "avoid the timeout approach" });
    run(sc, c);
    assert.ok(!sc.state().needsUser.some((n) => n.key === "failed:j-old"), "a fresh start answers its failed run's ⚑");
    const plan = sc.plan(`author:i-a:start:${c.id}`);
    assert.equal(plan.agent?.resume, false);
    assert.notEqual(plan.agent?.sessionId, "s-1");
    assert.equal(plan.name, "investigate-and-fix");
    assert.match(String(plan.agent?.vars?.failureSummary), /Instructions for this run: Fix it in the product, not with a wait\./);
    sc.complete(`author:i-a:start:${c.id}`, { report: { state: "left as-is", summary: "s", cause: "c", verification: "v", commits: [], landsAfter: [], feedback: [] } });
    const fix = cmd({ cmd: "comment-fix", patch: "p-a", text: "x" });
    run(sc, fix);
    assert.equal(sc.plan(`author:i-a:comment:${fix.id}`).agent?.sessionId, plan.agent?.sessionId);
    run(sc, cmd({ cmd: "start-agent", item: "i-nope", prompt: "x", reason: "r" }));
    assert.equal(executed(sc).at(-1)?.ok, false, "an item without an earlier run can't be started again");
  });

  it("start-agent on an item whose author is running tells that run instead of starting a second session in its worktree", () => {
    const sc = withPatch();
    sc.add({ type: "job-started", request: ID, job: "j-run", item: "i-a", kind: "agent", name: "investigate-and-fix", pid: 1, pidStartTime: 1, cmd: ["claude"], cwd: "/wt/a", codeVersion: "t", sessionId: "s-run", purpose: { key: "author:i-a:initial-2", what: "author", item: "i-a", reason: "initial" } } as never);
    const c = cmd({ cmd: "start-agent", item: "i-a", prompt: "Only add the Android skip-if.", reason: "r" });
    run(sc, c);
    assert.equal(sc.view().byKey.get(`author:i-a:start:${c.id}`), undefined, "no second session");
    const told = sc.events.find((e) => e.type === "agent-message" && e.msg === c.id);
    assert.deepEqual(told && told.type === "agent-message" && [told.job, told.text], ["j-run", "Only add the Android skip-if."]);
    assert.match(executed(sc).at(-1)?.detail ?? "", /^its author is running: told it this instead of starting another/);
  });

  it("command-executed names its cmd, so the page can say what was refused", () => {
    const sc = withPatch();
    run(sc, cmd({ cmd: "start-agent", item: "i-nope", prompt: "x", reason: "r" }));
    const refused = sc.state().refused!;
    assert.equal(refused.length, 1);
    assert.equal(refused[0].cmd, "start-agent");
    assert.equal(refused[0].detail, "the investigation of this item can only be restarted after a first one");
    run(sc, cmd({ cmd: "dismiss", key: refused[0].key }));
    assert.deepEqual(sc.state().refused, []);
  });

  it("accept-review makes the item reviewed and answers its ⚑, only after the review rounds", () => {
    const sc = withPatch();
    const review = (job: string, exitCode: number) => {
      sc.add({ type: "job-started", request: ID, job, item: "i-a", kind: "agent", name: "review-patch", pid: 1, pidStartTime: 1, cmd: ["claude"], cwd: "/wt/a", codeVersion: "t" });
      sc.add({ type: "job-finished", request: ID, job, exitCode, durationMs: 1 });
    };
    review("j-crash", 1);
    sc.add({ type: "needs-user", request: ID, key: "failed:j-crash", action: "review-patch failed twice", detail: "d", job: "j-crash", item: "i-a" });
    run(sc, cmd({ cmd: "accept-review", item: "i-a" }));
    assert.match(executed(sc).at(-1)!.detail!, /isn't waiting for you/, "a crashed review is retried, not accepted");
    sc.add({ type: "user-done", request: ID, key: "failed:j-crash" });
    review("j-rev", 0);
    sc.add({ type: "item-state", request: ID, item: "i-a", state: "blocked", detail: "critical review" });
    sc.add({ type: "needs-user", request: ID, key: "failed:j-rev", action: "No ok after 3 critical review rounds", detail: "d", job: "j-rev", item: "i-a" });
    run(sc, cmd({ cmd: "accept-review", item: "i-a" }));
    assert.equal(sc.state().items["i-a"].state, "reviewed");
    assert.deepEqual(sc.open(), []);
  });

  it("dismiss never answers a ⚑ whose user-done means something (an approval, a bug filed...)", () => {
    const sc = withPatch();
    sc.add({ type: "needs-user", request: ID, key: "approve-push:A", action: "Approve", detail: "", push: "A" });
    run(sc, cmd({ cmd: "dismiss", key: "approve-push:A" }));
    assert.deepEqual(sc.open(), ["approve-push:A"]);
    assert.equal(executed(sc).at(-1)?.ok, false);
  });

  it("dismiss answers a resubmit you decide against", () => {
    const sc = withPatch();
    sc.add({ type: "needs-user", request: ID, key: "resubmit:a", action: "Resubmit", detail: "", stack: "a" });
    run(sc, cmd({ cmd: "dismiss", key: "resubmit:a" }));
    assert.deepEqual(sc.open(), []);
    assert.equal(executed(sc).at(-1)?.ok, true);
  });

  it("tell-agent puts your message in a running agent's inbox, one without an item too; refused once it ended", () => {
    const sc = withPatch();
    sc.startJob({ purpose: { key: "plan-pushes", what: "plan-pushes" }, kind: "agent", name: "plan-try-pushes", cwd: "/r", agent: { sessionId: "s-p", resume: false, message: "x" } });
    const job = sc.running("plan-pushes");
    const hint = cmd({ cmd: "tell-agent", job, text: "mochitest-plain is enough" });
    const effects = run(sc, hint);
    assert.deepEqual(effects.find((e) => e.type === "inbox"), { type: "inbox", session: "s-p", message: { id: hint.id, text: "mochitest-plain is enough", t: hint.t, toAuthor: false } });
    assert.deepEqual(sc.state().agentMessages.map((m) => [m.job, m.item, m.text]), [[job, undefined, "mochitest-plain is enough"]]);
    sc.complete("plan-pushes", { exitCode: -1, error: "cancelled by you" });
    run(sc, cmd({ cmd: "tell-agent", job, text: "late" }));
    assert.equal(executed(sc).at(-1)?.ok, false);
  });

  it("stop raises a ⚑ for a job without an item too, refuses try pushes; retry answers it", () => {
    const sc = withPatch();
    sc.startJob({ purpose: { key: "plan-pushes", what: "plan-pushes" }, kind: "agent", name: "plan-try-pushes", cwd: "/r", agent: { sessionId: "s-p", resume: false, message: "x" } });
    const job = sc.running("plan-pushes");
    run(sc, cmd({ cmd: "stop", job }));
    assert.deepEqual(sc.open(), [`stopped:${job}`]);
    sc.complete("plan-pushes", { exitCode: -1, error: "cancelled by you" });
    run(sc, cmd({ cmd: "retry", job }));
    assert.ok(sc.running("plan-pushes"));
    assert.deepEqual(sc.open(), []);
    sc.startJob({ purpose: { key: "push:A", what: "push", push: "A" }, kind: "script", name: "try.ts push", cwd: "/r", cli: { tool: "try.ts", args: ["push"] } });
    const effects = run(sc, cmd({ cmd: "stop", job: sc.running("push:A") }));
    assert.ok(!effects.some((e) => e.type === "cancel"));
  });

  it("continue reopens the keys of the item's stopped jobs", () => {
    const sc = withPatch();
    sc.startJob({ purpose: { key: "lint:p-a:x", what: "lint", item: "i-a" }, kind: "script", name: "lint-text.ts commit", item: "i-a", cwd: "/r", cli: { tool: "lint-text.ts", args: [] } });
    const lint = sc.running("lint:p-a:x");
    run(sc, cmd({ cmd: "stop", job: lint }));
    sc.complete("lint:p-a:x", { exitCode: -1, error: "cancelled by you" });
    run(sc, cmd({ cmd: "continue", item: "i-a", text: "same commit, check it again" }));
    assert.ok(sc.view().done.has(`reopen:${lint}`));
  });

  it("retry after a stop takes the item out of the stopped state", () => {
    const sc = withPatch();
    const fix = cmd({ cmd: "comment-fix", patch: "p-a", text: "x" });
    run(sc, fix);
    const job = sc.running(`author:i-a:comment:${fix.id}`);
    run(sc, cmd({ cmd: "stop", job }));
    sc.complete(`author:i-a:comment:${fix.id}`, { exitCode: -1, error: "cancelled by you" });
    run(sc, cmd({ cmd: "retry", job }));
    assert.equal(sc.state().items["i-a"].state, "investigating");
    assert.deepEqual(sc.open(), []);
  });

  it("retry resumes an agent where it stopped, and says so rather than starting it again", () => {
    const sc = withPatch();
    const fix = cmd({ cmd: "comment-fix", patch: "p-a", text: "x" });
    run(sc, fix);
    const job = sc.running(`author:i-a:comment:${fix.id}`);
    sc.complete(`author:i-a:comment:${fix.id}`, { exitCode: 1, error: "killed" });
    const effects = run(sc, cmd({ cmd: "retry", job }));
    const start = effects.find((e) => e.type === "start");
    assert.ok(start?.type === "start" && start.plan.agent?.resume && start.plan.purpose.retried);
  });

  it("allow-push lets the item's author session make one push", () => {
    const sc = withPatch();
    const fix = cmd({ cmd: "comment-fix", patch: "p-a", text: "x" });
    run(sc, fix);
    const session = sc.view().jobs.find((j) => j.item === "i-a" && j.purpose.what === "author")!.sessionId;
    const effects = run(sc, cmd({ cmd: "allow-push", item: "i-a" }));
    assert.deepEqual(effects.filter((e) => e.type === "allow-push"), [{ type: "allow-push", sessionId: session }]);
    assert.equal(executed(sc).at(-1)?.ok, true);
  });

  it("hand-back closes a stuck group and answers all its ⚑s", () => {
    const sc = withPatch();
    sc.add({ type: "needs-user", request: ID, key: "failed:j-rev", action: "No ok", detail: "d", job: "j-rev", item: "i-a" });
    run(sc, cmd({ cmd: "hand-back", item: "i-a" }));
    assert.equal(sc.state().items["i-a"].state, "handed back");
    assert.deepEqual(sc.open(), []);
  });

  it("continue resumes the item's author with your message and answers its ⚑s; while it runs, goes to its inbox", () => {
    const sc = withPatch();
    sc.add({ type: "item-state", request: ID, item: "i-a", state: "left as-is" });
    sc.add({ type: "needs-user", request: ID, key: "failed:j-rev", action: "No ok", detail: "d", job: "j-rev", item: "i-a" });
    const c = cmd({ cmd: "continue", item: "i-a", text: "The wait is fine here, keep it and answer the reviewer." });
    run(sc, c);
    const plan = sc.plan(`author:i-a:continue:${c.id}`);
    assert.equal(plan.agent?.sessionId, "s-1");
    assert.equal(plan.agent?.resume, true);
    assert.match(String(plan.agent?.message), /keep it and answer the reviewer/);
    assert.equal(sc.state().items["i-a"].state, "investigating", "a closed item reopens");
    assert.deepEqual(sc.open(), []);
    const more = cmd({ cmd: "continue", item: "i-a", text: "more" });
    const effects = run(sc, more);
    assert.deepEqual(effects.find((e) => e.type === "inbox"), { type: "inbox", session: "s-1", message: { id: more.id, text: "more", t: more.t } });
    assert.deepEqual(sc.state().agentMessages.map((m) => [m.session, m.text, m.delivered]), [["s-1", "more", undefined]]);
    assert.equal(executed(sc).at(-1)!.ok, true);
  });

  it("continue from the factory tells its author the message is the factory's, not yours, also in its inbox", () => {
    const sc = withPatch();
    sc.add({ type: "item-state", request: ID, item: "i-a", state: "left as-is" });
    const c = cmd({ cmd: "continue", item: "i-a", text: "Write Bug XXXXXXX.", from: "factory" });
    run(sc, c);
    const plan = sc.plan(`author:i-a:continue:${c.id}`);
    assert.match(String(plan.agent?.message), /^A message from the factory \(not the user\):\nWrite Bug XXXXXXX\./);
    assert.equal(sc.state().items["i-a"].told, undefined, "not your words: its reviews don't hold it to them");
    const more = cmd({ cmd: "continue", item: "i-a", text: "more", from: "factory" });
    const effects = run(sc, more);
    assert.deepEqual(effects.find((e) => e.type === "inbox"), { type: "inbox", session: "s-1", message: { id: more.id, text: "more", t: more.t, from: "factory" } });
    assert.equal(sc.state().agentMessages[0].from, "factory");
  });

  it("a recovery plan's set-state and resume-agent answer the item's questions, as your message would", () => {
    const sc = withPatch();
    sc.add({ type: "item-state", request: ID, item: "i-a", state: "left as-is" });
    sc.add({ type: "needs-user", request: ID, key: "question:j-q", action: "Its author asks you", detail: "d", job: "j-q", item: "i-a" });
    run(sc, cmd({ cmd: "resume-agent", item: "i-a", message: "Do the harness fix.", reason: "r" } as never));
    assert.deepEqual(sc.open(), []);
    sc.add({ type: "needs-user", request: ID, key: "question:j-q2", action: "Its author asks you", detail: "d", job: "j-q2", item: "i-a" });
    run(sc, cmd({ cmd: "set-state", item: "i-a", state: "fixed", reason: "covered by the harness fix" } as never));
    assert.deepEqual(sc.open(), []);
    assert.equal(sc.state().items["i-a"].state, "fixed", "its own patch is in the stack");
    sc.add({ type: "item-created", request: ID, item: "i-b", folder: "a", group: { message: "boom", tests: ["a/test_b.js"], configs: ["linux"] } });
    run(sc, cmd({ cmd: "set-state", item: "i-b", state: "fixed", reason: "covered by i-a's fix" } as never));
    assert.equal(sc.state().items["i-b"].state, "left as-is", "no patch of its own: closed");
  });

  it("retry is retry-job without a reason, a script made again by the planner, never for a try push", () => {
    const sc = withPatch();
    sc.startJob({ purpose: { key: "prior-art:i-a", what: "prior-art", item: "i-a" }, kind: "script", name: "bugzilla.ts prior-art", item: "i-a", cwd: "/r", cli: { tool: "bugzilla.ts", args: ["prior-art"] } });
    const job = sc.complete("prior-art:i-a", { exitCode: 1, error: "down" });
    sc.add({ type: "needs-user", request: ID, key: `failed:${job}`, action: "failed", detail: "down", job, item: "i-a" });
    assert.ok(!run(sc, cmd({ cmd: "retry", job })).some((e) => e.type === "start"));
    assert.ok(sc.view().done.has(`reopen:${job}`));
    assert.deepEqual(sc.open(), []);
    sc.startJob({ purpose: { key: "push:A", what: "push", push: "A" }, kind: "script", name: "try.ts push", cwd: "/r", cli: { tool: "try.ts", args: ["push"] } });
    const push = sc.complete("push:A", { exitCode: 1, error: "lando" });
    const effects = run(sc, cmd({ cmd: "retry", job: push }));
    assert.ok(!effects.some((e) => e.type === "start"));
    assert.match(executed(sc).at(-1)!.detail!, /try push isn't retried/);
  });

  it("retries a refused try push once: not while it runs again, nor once it's made", () => {
    const sc = withPatch();
    sc.startJob({ purpose: { key: "push:A", what: "push", push: "A" }, kind: "script", name: "try.ts push", cwd: "/r", cli: { tool: "try.ts", args: ["push"] } });
    const refused = sc.complete("push:A", { exitCode: 1, error: "not pushed: commits changed since the approved dry run" });
    run(sc, cmd({ cmd: "retry", job: refused }));
    sc.running("push:A");
    const effects = run(sc, cmd({ cmd: "retry", job: refused }));
    assert.ok(!effects.some((e) => e.type === "start"));
    assert.match(executed(sc).at(-1)!.detail!, /try push isn't retried/);
    // The retry pushed, though it failed after: the push is made.
    sc.complete("push:A", { exitCode: 1, error: "lando timeout" });
    sc.add({ type: "try-pushed", request: ID, push: "A", rev: "r1", url: "u1" });
    assert.ok(!run(sc, cmd({ cmd: "retry", job: refused })).some((e) => e.type === "start"));
  });

  it("stop cancels a running job, blocks its item and raises a ⚑ that continue answers", () => {
    const sc = withPatch();
    const resume = cmd({ cmd: "comment-fix", patch: "p-a", text: "x" });
    run(sc, resume);
    const job = sc.running(`author:i-a:comment:${resume.id}`);
    const effects = run(sc, cmd({ cmd: "stop", job }));
    assert.deepEqual(effects[0], { type: "cancel", job, request: ID, detail: "cancelled by you" });
    assert.equal(sc.state().items["i-a"].state, "blocked");
    assert.equal(sc.state().items["i-a"].detail, "stopped by you");
    assert.deepEqual(sc.open(), [`stopped:${job}`]);
    sc.complete(`author:i-a:comment:${resume.id}`, { exitCode: -1, error: "cancelled by you" });
    run(sc, cmd({ cmd: "continue", item: "i-a", text: "go on" }));
    assert.deepEqual(sc.open(), []);
    assert.ok(!sc.view().done.has(`reopen:${job}`), "the stopped author run isn't started again beside the new one: they'd share its session");
    run(sc, cmd({ cmd: "stop", job }));
    assert.match(executed(sc).at(-1)!.detail!, /isn't running/);
  });
});
