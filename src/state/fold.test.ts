import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Event } from "../types.ts";
import type { EventInput } from "./events.ts";
import { folder, foldEvents } from "./fold.ts";

const R = "r1";
let clock = 0;
type Input = EventInput extends infer E ? (E extends unknown ? Omit<E, "request"> & { request?: string } : never) : never;
// Builds events with increasing timestamps: minute n of 2026-10-15 09:00.
function ev(e: Input): Event {
  clock++;
  const t = new Date(Date.UTC(2026, 9, 15, 9, clock)).toISOString();
  return { request: R, v: 1, t, ...e } as Event;
}
function fold(...events: Event[]) {
  return foldEvents([ev({ type: "request-created", kind: "burndown", text: "burn down" }), ...events]);
}
const group = { message: "timed out", tests: ["test_a.js"], configs: ["linux"] };

test("empty input throws", () => {
  assert.throws(() => foldEvents([]), /no events/);
});

test("request-created, config, step, updatedAt", () => {
  const created = ev({ type: "request-created", kind: "try-push", text: "fix this push", rev: "abc" });
  const cfg1 = ev({ type: "config-set", config: { a: 1, b: 2 } });
  const cfg2 = ev({ type: "config-set", config: { a: 3 } });
  const step = ev({ type: "step", step: "verify on try" });
  const s = foldEvents([created, cfg1, cfg2, step]);
  assert.equal(s.id, R);
  assert.equal(s.kind, "try-push");
  assert.equal(s.text, "fix this push");
  assert.equal(s.rev, "abc");
  assert.equal("folder" in s, false);
  assert.equal(s.createdAt, created.t);
  assert.equal(s.updatedAt, step.t);
  assert.deepEqual(s.config, { a: 3 });
  assert.equal(s.step, "verify on try");
});

test("request-routed gives a request typed in the main box its kind, folder and revision", () => {
  const created = ev({ type: "request-created", kind: "unrouted", text: "burn down dom/base/test" });
  assert.equal(foldEvents([created]).kind, "unrouted");
  const s = foldEvents([created, ev({ type: "request-routed", kind: "burndown", folder: "dom/base/test" })]);
  assert.equal(s.kind, "burndown");
  assert.equal(s.folder, "dom/base/test");
  assert.equal(s.text, "burn down dom/base/test");
  assert.equal("rev" in s, false);
  const forwarded = foldEvents([ev({ type: "request-created", kind: "unrouted", text: "re-push", command: "c-1" }), ev({ type: "request-forwarded", to: "r-other" })]);
  assert.deepEqual([forwarded.fromCommand, forwarded.forwardedTo, forwarded.kind], ["c-1", "r-other", "unrouted"]);
});

test("unknown event types are ignored, and don't move updatedAt", () => {
  const note = ev({ type: "note", text: "n" });
  const unknown = { request: R, v: 1, t: "2030-01-01T00:00:00.000Z", type: "from-the-future", x: 1 } as unknown as Event;
  const s = fold(note, unknown);
  assert.equal(s.updatedAt, note.t);
  assert.deepEqual(s.notes, [{ t: note.t, text: "n" }]);
});

test("item-removed: a group made by mistake is gone", () => {
  const s = fold(ev({ type: "item-created", item: "i-a", folder: "f", group }), ev({ type: "item-created", item: "i-a-2", folder: "f", group }), ev({ type: "item-removed", item: "i-a-2", reason: "duplicate" }));
  assert.deepEqual(Object.keys(s.items), ["i-a"]);
});

test("items: created, state changes, detail cleared, unknown items ignored", () => {
  const s = fold(
    ev({ type: "item-created", item: "i1", folder: "f", group }),
    ev({ type: "item-state", item: "i1", state: "investigating", detail: "build 1/2" }),
    ev({ type: "item-state", item: "i1", state: "fix verified locally" }),
    ev({ type: "item-state", item: "nope", state: "blocked" }),
  );
  assert.deepEqual(s.items, { i1: { id: "i1", folder: "f", group, state: "fix verified locally", jobs: [], createdAt: "2026-10-15T09:15:00.000Z", stateAt: "2026-10-15T09:17:00.000Z" } });
});

test("jobs: started and finished, linked to their item, last report kept", () => {
  const started = ev({
    type: "job-started",
    job: "j1",
    item: "i1",
    kind: "agent",
    name: "investigate-and-fix",
    pid: 10,
    pidStartTime: 20,
    cmd: ["claude"],
    cwd: "/wt",
    codeVersion: "sha",
    model: "opus",
    sessionId: "s",
  });
  const finished = ev({ type: "job-finished", job: "j1", exitCode: 0, durationMs: 1000, costUsd: 2 });
  const s = fold(
    ev({ type: "item-created", item: "i1", folder: "f", group }),
    started,
    ev({ type: "agent-report", job: "j1", prompt: "investigate-and-fix", report: { state: "left as-is" } }),
    finished,
    ev({ type: "job-started", job: "j2", kind: "script", name: "failures.ts", pid: 11, pidStartTime: 21, cmd: ["node"], cwd: "/", codeVersion: "sha" }),
    ev({ type: "job-finished", job: "unknown", exitCode: 1, durationMs: 1 }),
  );
  assert.deepEqual(s.jobs.j1, {
    job: "j1",
    item: "i1",
    kind: "agent",
    name: "investigate-and-fix",
    cmd: ["claude"],
    cwd: "/wt",
    pid: 10,
    pidStartTime: 20,
    startedAt: started.t,
    endedAt: finished.t,
    exitCode: 0,
    durationMs: 1000,
    costUsd: 2,
    model: "opus",
    sessionId: "s",
    outcome: "left as-is",
  });
  assert.equal(s.jobs.j2.endedAt, undefined);
  assert.deepEqual(s.items.i1.jobs, ["j1"]);
  assert.deepEqual(s.items.i1.lastReport, { prompt: "investigate-and-fix", report: { state: "left as-is" }, job: "j1" });
  assert.equal(s.jobs.unknown, undefined);
});

test("patches: the latest event per id wins, with when it got its commit; deps and review survive rewrites", () => {
  const submitted = ev({ type: "patch", patch: "p1", sha: "b", worktree: "/wt", title: "Bug 1 - x", bug: 1, revision: 5 });
  const s = fold(
    ev({ type: "patch", patch: "p1", sha: "a", worktree: "/wt", title: "Bug XXXXXXX - x", bug: null, bugDraft: { product: "P", component: "C", summary: "s", description: "d" } }),
    ev({ type: "dep", dep: { patch: "p1", needs: "p0", kind: "hard", reason: "r", source: "agent" } }),
    ev({ type: "review-status", patch: "p1", revision: 5, status: "needs-review", reviewers: [{ name: "a", status: "pending" }], comments: [] }),
    submitted,
    ev({ type: "patch", patch: "p2", sha: "c", worktree: "/wt", title: "Bug 2 - y", bug: 2 }),
  );
  assert.deepEqual(s.patches.p1, {
    id: "p1",
    sha: "b",
    worktree: "/wt",
    title: "Bug 1 - x",
    bug: 1,
    revision: 5,
    submittedAt: submitted.t,
    sentSha: "b",
    pastShas: ["a"],
    shaAt: submitted.t,
    deps: [{ patch: "p1", needs: "p0", kind: "hard", reason: "r", source: "agent", reported: "p0" }],
    review: { revision: 5, status: "needs-review", reviewers: [{ name: "a", status: "pending" }], comments: [] },
    replyDrafts: [],
  });
  assert.deepEqual(Object.keys(s.patches), ["p1", "p2"]);
});

test("patches: submittedAt is when a revision first showed up, kept by later events with it", () => {
  const first = ev({ type: "patch", patch: "p1", sha: "b", worktree: "/wt", title: "t", bug: 1, revision: 5 });
  const s = fold(
    ev({ type: "patch", patch: "p1", sha: "a", worktree: "/wt", title: "t", bug: 1 }),
    first,
    ev({ type: "patch", patch: "p1", sha: "c", worktree: "/wt", title: "t", bug: 1, revision: 5 }),
    ev({ type: "patch", patch: "p2", sha: "d", worktree: "/wt", title: "t", bug: 2 }),
  );
  assert.equal(s.patches.p1.submittedAt, first.t);
  assert.equal(s.patches.p1.sha, "c");
  assert.equal("submittedAt" in s.patches.p2, false);
});

test("patches: sentSha is the commit their revision showed up on, kept by later events, then what you copied the submit for", () => {
  const patch = (patch: string, sha: string, revision?: number) =>
    ev({ type: "patch", patch, sha, worktree: "/wt", title: "t", bug: 1, ...(revision !== undefined ? { revision } : {}) });
  const events = [
    ev({ type: "stack", stack: "s1", folder: "f", branch: "b", worktree: "/wt", order: ["p1", "p2"] }),
    patch("p1", "a"),
    patch("p2", "d"),
    patch("p1", "b", 5),
    patch("p1", "c", 5),
  ];
  const s = fold(...events);
  assert.equal(s.patches.p1.sentSha, "b");
  assert.equal(s.patches.p1.sha, "c");
  assert.equal("sentSha" in s.patches.p2, false);
  // Copying the submit command: what Phabricator gets is their current commit; unsubmitted patches have none.
  const copied = fold(...events, ev({ type: "submit-copied", stack: "s1" }));
  assert.equal(copied.patches.p1.sentSha, "c");
  assert.equal(copied.patches.p2.sentSha, undefined);
  assert.equal(fold(...events, ev({ type: "submit-copied", stack: "s1" }), patch("p1", "e", 5)).patches.p1.sentSha, "c");
});

test("a split planned before groups said why gets each group's line of its reason", () => {
  const s = fold(
    ev({ type: "recovery-plan", job: "j-r", text: "split it", plan: [{ cmd: "split-request", parts: [{ title: "A", items: ["i-a"] }, { title: "B", items: ["i-b"] }], reason: "i-a: removes a skip-if.\ni-b: no skip-if." } as never], cannotDo: [], questions: [] }),
  );
  assert.deepEqual(s.recoveryPlans[0].plan[0], { cmd: "split-request", parts: [{ title: "A", groups: [{ item: "i-a", why: "removes a skip-if." }] }, { title: "B", groups: [{ item: "i-b", why: "no skip-if." }] }], reason: "" });
});

test("test plans: code in link text, which Phabricator doesn't render, becomes plain link text", () => {
  const s = fold(
    ev({ type: "patch", patch: "p1", sha: "a", worktree: "/wt", title: "t", bug: 1 }),
    ev({ type: "test-plan", patch: "p1", text: "Fixes [`browser_foo.js`](https://tests.firefox.dev/test.html?test=a%2Fbrowser_foo.js) in `bar`." }),
  );
  assert.equal(s.patches.p1.testPlan, "Fixes [browser_foo.js](https://tests.firefox.dev/test.html?test=a%2Fbrowser_foo.js) in `bar`.");
});

test("your comments on a patch, and the runs answering them, outlive its commits", () => {
  const s = fold(
    ev({ type: "patch", patch: "p1", sha: "a", worktree: "/wt", title: "t", bug: 1 }),
    ev({ type: "comment-sent", patch: "p1", text: "are you sure?", key: "author:i1:stack-comments:c1" }),
    ev({ type: "patch", patch: "p1", sha: "b", worktree: "/wt", title: "t", bug: 1 }),
  );
  assert.deepEqual(s.patches.p1.yourComments?.map((c) => c.key), ["author:i1:stack-comments:c1"]);
});

test("your comments get ids (derived for those from before ids) and their commit then; your answers and approval outlive its commits", () => {
  const s = fold(
    ev({ type: "patch", patch: "p1", sha: "a", worktree: "/wt", title: "t", bug: 1 }),
    ev({ type: "comment-sent", patch: "p1", text: "are you sure?", key: "author:i1:stack-comments:c1" }),
    ev({ type: "patch", patch: "p1", sha: "b", worktree: "/wt", title: "t", bug: 1 }),
    ev({ type: "comment-sent", patch: "p1", text: "one", key: "author:i1:stack-comments:c2", id: "c-x", anchor: { file: "(commit)", line: 3 }, sha: "b" }),
    ev({ type: "comment-sent", patch: "p1", text: "two", key: "author:i1:stack-comments:c2", id: "c-y", anchor: { file: "(section:test-plan)", line: 1 }, sha: "b", lines: ["Green."] }),
    ev({ type: "comment-response", patch: "p1", comment: "phab-4", response: "ignore" }),
    ev({ type: "comment-response", patch: "p1", comment: "c-x", response: "done" }),
    ev({ type: "comment-response", patch: "p1", comment: "c-x", response: "reopen" }),
    ev({ type: "patch-approved", patch: "p1", sha: "b", fingerprint: "fp" }),
    ev({ type: "patch", patch: "p1", sha: "c", worktree: "/wt", title: "t", bug: 1 }),
  );
  const again = fold(
    ev({ type: "patch", patch: "p1", sha: "a", worktree: "/wt", title: "t", bug: 1 }),
    ev({ type: "comment-sent", patch: "p1", text: "are you sure?", key: "author:i1:stack-comments:c1" }),
  );
  const [old, x, y] = s.patches.p1.yourComments!;
  assert.match(old.id, /^c-[0-9a-f]{12}$/);
  assert.equal(old.id, again.patches.p1.yourComments![0].id, "the same id every fold");
  assert.deepEqual([old.sha, x.id, x.sha, y.lines], ["a", "c-x", "b", ["Green."]]);
  assert.deepEqual(Object.fromEntries(Object.entries(s.patches.p1.responses!).map(([k, v]) => [k, v.response])), { "phab-4": "ignore", "c-x": "reopen" });
  assert.deepEqual(s.patches.p1.approved?.fingerprint, "fp");
});

test("pushes: triage-try reports of a push's jobs are its analysis, a re-triaged cell replacing the earlier one", () => {
  const triage = (job: string, push: string | undefined) =>
    ev({ type: "job-started", job, kind: "agent", name: "triage-try", pid: 1, pidStartTime: 1, cmd: ["claude"], cwd: "/", codeVersion: "sha", purpose: { key: job, what: "triage", ...(push ? { push } : {}) } });
  const cell = (test: string, verdict: "infra" | "pre-existing", config = "linux") => ({ test, config, verdict, evidence: `${test} ${verdict}` });
  const s = fold(
    ev({ type: "try-planned", push: "p", purpose: "p", command: [] }),
    triage("j1", "p"),
    ev({ type: "agent-report", job: "j1", prompt: "triage-try", report: { cells: [cell("a.js", "infra"), cell("b.js", "infra")], feedback: [] } }),
    triage("j2", "p"),
    ev({ type: "agent-report", job: "j2", prompt: "triage-try", report: { cells: [cell("a.js", "pre-existing"), cell("a.js", "infra", "mac")], feedback: [] } }),
    triage("j3", undefined),
    ev({ type: "agent-report", job: "j3", prompt: "triage-try", report: { cells: [cell("c.js", "infra")], feedback: [] } }),
  );
  assert.deepEqual(
    s.pushes.p.analysis?.map((c) => [c.test, c.config, c.verdict]),
    [
      ["b.js", "linux", "infra"],
      ["a.js", "linux", "pre-existing"],
      ["a.js", "mac", "infra"],
    ],
  );
});

test("deps: added before the patch exists, replaced by needs, removed", () => {
  const dep = (needs: string, kind: "hard" | "soft", reason = "r") => ev({ type: "dep", dep: { patch: "p1", needs, kind, reason, source: "textual" } });
  const s = fold(
    dep("p0", "soft"),
    dep("outside thing", "hard"),
    ev({ type: "patch", patch: "p1", sha: "a", worktree: "/wt", title: "t", bug: 1 }),
    dep("p0", "hard", "upgraded"),
    dep("p9", "soft"),
    ev({ type: "dep-removed", patch: "p1", needs: "p9" }),
    ev({ type: "dep-removed", patch: "nope", needs: "p9" }),
  );
  assert.deepEqual(
    s.patches.p1.deps.map((d) => [d.needs, d.kind, d.reason]),
    [
      ["outside thing", "hard", "r"],
      ["p0", "hard", "upgraded"],
    ],
  );
});

test("review status: latest wins; reply drafts replaced by comment id", () => {
  const comment = { id: 7, author: "a", text: "why?", done: false };
  const s = fold(
    ev({ type: "patch", patch: "p1", sha: "a", worktree: "/wt", title: "t", bug: 1 }),
    ev({ type: "review-status", patch: "p1", revision: 5, status: "needs-review", reviewers: [], comments: [] }),
    ev({ type: "review-status", patch: "p1", revision: 5, status: "needs-revision", reviewers: [{ name: "a", status: "blocking" }], comments: [comment] }),
    ev({ type: "reply-draft", patch: "p1", commentId: 7, text: "first" }),
    ev({ type: "reply-draft", patch: "p1", commentId: 8, text: "other" }),
    ev({ type: "reply-draft", patch: "p1", commentId: 7, text: "second" }),
  );
  assert.equal(s.patches.p1.review?.status, "needs-revision");
  assert.deepEqual(s.patches.p1.review?.comments, [comment]);
  assert.deepEqual(s.patches.p1.replyDrafts, [
    { commentId: 7, text: "second" },
    { commentId: 8, text: "other" },
  ]);
});

test("stacks: latest event per stack wins", () => {
  const s = fold(
    ev({ type: "stack", stack: "s1", folder: "f", branch: "b", worktree: "/wt", order: ["p1", "p2"] }),
    ev({ type: "stack", stack: "s1", folder: "f", branch: "b", worktree: "/wt", order: ["p2", "p1"], summary: "sum" }),
  );
  assert.deepEqual(s.stacks, { s1: { id: "s1", folder: "f", branch: "b", worktree: "/wt", order: ["p2", "p1"], summary: "sum" } });
});

test("pushes: creation order, numbered in the order made, progress, result, stubs for unplanned pushes", () => {
  const planned = ev({ type: "try-planned", push: "push-b", purpose: "product code", command: ["mach", "try"], taskCount: 10 });
  const s = fold(
    planned,
    ev({ type: "try-planned", push: "push-a", purpose: "tests", command: ["mach", "try", "x"] }),
    ev({ type: "try-pushed", push: "push-b", rev: "r1", url: "u1" }),
    ev({ type: "try-progress", push: "push-b", done: 3, total: 10, failures: 1 }),
    ev({ type: "try-progress", push: "push-b", done: 10, total: 10, failures: 2 }),
    ev({ type: "try-finished", push: "push-b", result: "failures", summary: "2 failures" }),
    ev({ type: "try-pushed", push: "existing", rev: "r0", url: "u0" }),
    ev({ type: "try-planned", push: "push-b", purpose: "product code, replanned", command: ["mach", "try"], taskCount: 10 }),
  );
  assert.deepEqual(Object.keys(s.pushes), ["push-b", "push-a", "existing"]);
  assert.deepEqual(s.pushes["push-b"], {
    id: "push-b",
    plannedAt: planned.t,
    purpose: "product code, replanned",
    command: ["mach", "try"],
    taskCount: 10,
    number: 1,
    rev: "r1",
    url: "u1",
    progress: { done: 10, total: 10, failures: 2 },
    result: "failures",
    summary: "2 failures",
  });
  assert.deepEqual(s.pushes.existing, { id: "existing", purpose: "", command: [], number: 2, rev: "r0", url: "u0" });
});

test("needs-user: opened and cleared by key, re-raising keeps since", () => {
  const first = ev({ type: "needs-user", key: "k1", action: "approve", detail: "d1", push: "push-1" });
  const s = fold(
    first,
    ev({ type: "needs-user", key: "k2", action: "file bug", detail: "d2", patch: "p1" }),
    ev({ type: "needs-user", key: "k1", action: "approve", detail: "d1 updated", push: "push-1" }),
    ev({ type: "user-done", key: "k2" }),
    ev({ type: "user-done", key: "never-opened" }),
  );
  assert.deepEqual(s.needsUser, [{ key: "k1", action: "approve", detail: "d1 updated", push: "push-1", since: first.t }]);
});

test("recovery plans and notes accumulate; command-executed changes nothing else", () => {
  const plan = ev({ type: "recovery-plan", job: "j9", text: "lando was down", plan: [{ cmd: "retry-job", job: "j1", reason: "lando" }], cannotDo: [], questions: ["sure?"] });
  const done = ev({ type: "command-executed", command: "c1", ok: true });
  const s = fold(plan, ev({ type: "note", text: "a" }), ev({ type: "note", text: "b" }), done);
  assert.deepEqual(s.recoveryPlans, [{ job: "j9", text: "lando was down", plan: [{ cmd: "retry-job", job: "j1", reason: "lando" }], cannotDo: [], questions: ["sure?"], t: plan.t }]);
  assert.deepEqual(
    s.notes.map((n) => n.text),
    ["a", "b"],
  );
  assert.equal(s.updatedAt, done.t);
});

test("a recovery plan keeps its answer; one recorded before answers existed has none", () => {
  const s = fold(
    ev({ type: "recovery-plan", job: "j1", text: "t", answer: "I'll retry it.", plan: [], cannotDo: [], questions: [] }),
    ev({ type: "recovery-plan", job: "j2", text: "t", plan: [], cannotDo: [], questions: [] }),
  );
  assert.equal(s.recoveryPlans[0].answer, "I'll retry it.");
  assert.ok(!("answer" in s.recoveryPlans[1]));
});

test("doesn't mutate its input, and the result shares no objects with it", () => {
  const events = [
    ev({ type: "request-created", kind: "burndown", text: "x" }),
    ev({ type: "item-created", item: "i1", folder: "f", group: { message: "m", tests: ["t"], configs: [] } }),
    ev({ type: "stack", stack: "s1", folder: "f", branch: "b", worktree: "/wt", order: ["p1"] }),
  ];
  const before = structuredClone(events);
  const s = foldEvents(events);
  s.items.i1.group.tests.push("t2");
  s.stacks.s1.order.push("p2");
  assert.deepEqual(events, before);
});

test("folds the fixture request (truncated last line excluded)", () => {
  const raw = readFileSync(join(import.meta.dirname, "../../test/fixtures/state/events.jsonl"), "utf8");
  const events = raw
    .split("\n")
    .slice(0, -1)
    .map((l) => JSON.parse(l) as Event);
  const s = foldEvents(events);
  assert.equal(s.id, "r-20261015-xpcshell-cwd");
  assert.equal(s.folder, "toolkit/foo");
  assert.equal(s.step, "work list");
  assert.equal(s.items.i1.state, "reviewed");
  assert.equal(s.patches.p1.sha, "bbb");
  assert.equal(s.patches.p1.bug, 2081216);
  assert.equal(s.patches.p1.bugDraft, undefined);
  assert.deepEqual(s.needsUser, []);
  assert.equal(s.pushes["push-1"].result, "green");
  assert.equal(s.jobs.j1.costUsd, 3.5);
  assert.equal(s.updatedAt, "2026-10-15T11:01:00.000Z");
  assert.equal(JSON.stringify(JSON.parse(JSON.stringify(s))), JSON.stringify(s));
});

test("meta bug, stack base, interdiff and needs-user stack/job fields", () => {
  const s = fold(
    ev({ type: "meta-bug", bug: null, draft: { product: "Testing", component: "General", summary: "[meta] x", description: "d" } }),
    ev({ type: "meta-bug", bug: 2081216 }),
    ev({ type: "stack", stack: "st", folder: "f", branch: "b", worktree: "/w", base: "abc", order: [] }),
    ev({ type: "patch", patch: "p", sha: "1", worktree: "/w", title: "t", bug: null, interdiffFile: "cache/interdiff/p.diff" }),
    ev({ type: "needs-user", key: "submit:st", action: "Submit", detail: "", stack: "st", job: "j1" }),
  );
  assert.deepEqual(s.metaBug, { bug: 2081216 });
  assert.equal(s.stacks.st.base, "abc");
  assert.equal(s.patches.p.interdiffFile, "cache/interdiff/p.diff");
  assert.equal(s.needsUser[0].stack, "st");
  assert.equal(s.needsUser[0].job, "j1");
});

test("a job keeps its purpose", () => {
  const purpose = { key: "recover:c-1", what: "recover", reason: "restart the serviceworkers item" };
  const s = fold(ev({ type: "job-started", job: "j1", kind: "agent", name: "recover", pid: 1, pidStartTime: 1, cmd: ["claude"], cwd: "/", codeVersion: "sha", purpose }));
  assert.deepEqual(s.jobs.j1.purpose, purpose);
});

test("refused commands: the last 5, until dismissed or a later command with the same cmd succeeds", () => {
  const refused = (n: number, cmd: "start-agent" | "retry" = "start-agent") => ev({ type: "command-executed", command: `c-${n}`, cmd, ok: false, detail: `no ${n}` });
  const s = fold(refused(1), refused(2), refused(3, "retry"), refused(4), refused(5), refused(6), ev({ type: "command-executed", command: "c-7", ok: false }));
  assert.deepEqual(
    s.refused?.map((x) => [x.key, x.cmd, x.detail]),
    [
      ["refused:c-3", "retry", "no 3"],
      ["refused:c-4", "start-agent", "no 4"],
      ["refused:c-5", "start-agent", "no 5"],
      ["refused:c-6", "start-agent", "no 6"],
      ["refused:c-7", undefined, undefined],
    ],
  );
  const later = fold(refused(1), refused(2, "retry"), ev({ type: "command-executed", command: "c-3", cmd: "start-agent", ok: true }), ev({ type: "user-done", key: "refused:c-2" }));
  assert.deepEqual(later.refused, []);
  assert.deepEqual(fold(refused(1), ev({ type: "command-executed", command: "c-2", ok: true })).refused?.length, 1, "a success without its cmd clears nothing");
});

test("keeps an agent's outcome on one line: its state or verdict, and its summary", () => {
  const s = fold(
    ev({ type: "job-started", job: "j1", kind: "agent", name: "investigate-and-fix", pid: 1, pidStartTime: 2, cmd: ["claude"], cwd: "/", codeVersion: "sha" }),
    ev({ type: "agent-report", job: "j1", prompt: "investigate-and-fix", report: { state: "blocked", summary: "the build failed" } }),
    ev({ type: "job-started", job: "j2", kind: "agent", name: "review-patch", pid: 1, pidStartTime: 2, cmd: ["claude"], cwd: "/", codeVersion: "sha" }),
    ev({ type: "agent-report", job: "j2", prompt: "review-patch", report: { verdict: "findings", findings: [{ severity: "must-fix", text: "a" }, { severity: "nit", text: "b" }] } }),
  );
  assert.equal(s.jobs.j1.outcome, "blocked: the build failed");
  assert.equal(s.jobs.j2.outcome, "findings: 1 must-fix, 1 nit");
});

test("drops the notes that used to repeat a job's report: review nits and answers to you", () => {
  const s = fold(ev({ type: "note", text: "Review nits for a.js: x" }), ev({ type: "note", text: "Stack review nits for s: y" }), ev({ type: "note", text: "Dry run: try push A not made." }));
  assert.deepEqual(s.notes.map((n) => n.text), ["Dry run: try push A not made."]);
});

test("a push declined along with another stays approved if you had approved it, declined otherwise", () => {
  const planned = (push: string) => [
    ev({ type: "try-planned", push, purpose: "p", command: [] }),
    ev({ type: "needs-user", key: `approve-push:${push}`, action: "Approve", detail: "", push }),
  ];
  const s = fold(
    ...planned("a"),
    ...planned("b"),
    ...planned("c"),
    ev({ type: "user-done", key: "approve-push:a" }),
    ev({ type: "try-declined", push: "c", text: "too slow" }),
    ev({ type: "try-declined", push: "a", text: "along with c" }),
    ev({ type: "try-declined", push: "b", text: "along with c" }),
  );
  assert.deepEqual([s.pushes.a.declined, s.pushes.b.declined, s.pushes.c.declined], [undefined, "along with c", "too slow"]);
  assert.deepEqual([s.pushes.b.withdrawn, s.pushes.c.withdrawn], [true, undefined], "the factory took b down, you declined c");
});

test("deps naming a patch by any sha it has had, or by its title, are on that patch, once", () => {
  const dep = (needs: string) => ev({ type: "dep", dep: { patch: "p2", needs, kind: "hard", reason: needs, source: "agent" } });
  const title = "Bug 2086755 - Reposition popups opening against an anchor that moves after reflow, r=#layout-reviewers.";
  const s = fold(
    ev({ type: "patch", patch: "p1", sha: "f7e1f0e81ab6aaaa", worktree: "/wt", title, bug: 2086755 }),
    ev({ type: "patch", patch: "p1", sha: "fc430068026abbbb", worktree: "/wt", title, bug: 2086755 }),
    ev({ type: "patch", patch: "p2", sha: "cccc", worktree: "/wt", title: "Bug 2086755 - Make test_bug632379.xhtml scroll its menu again, r=#layout-reviewers.", bug: 2086755 }),
    dep("f7e1f0e81ab6 Bug 2086755 - Reposition popups opening against an anchor that moves after reflow"),
    dep("fc430068026a Bug 2086755 - Reposition popups"),
    dep("“Reposition popups opening against an anchor that moves after reflow, r=#layout-reviewers.” (D337707)"),
  );
  assert.deepEqual(
    s.patches.p2.deps.map((d) => d.needs),
    ["p1"],
  );
});

test("a dep naming a revision of the request is on its patch, by the first revision it names", () => {
  const s = fold(
    ev({ type: "patch", patch: "p1", sha: "aaaa", worktree: "/wt", title: "Bug 1 - x", bug: 1, revision: 350870 }),
    ev({ type: "patch", patch: "p2", sha: "bbbb", worktree: "/wt", title: "Bug 2 - y", bug: 2, revision: 350871 }),
    ev({ type: "patch", patch: "p3", sha: "cccc", worktree: "/wt", title: "Bug 3 - z", bug: 3, revision: 350872 }),
    ev({ type: "dep", dep: { patch: "p3", needs: "D350870 (Bug 2103563), required by D350871", kind: "hard", reason: "r", source: "agent" } }),
    ev({ type: "dep", dep: { patch: "p3", needs: "D348239 (autoland 10d171625f03)", kind: "hard", reason: "r", source: "agent" } }),
  );
  assert.deepEqual(s.patches.p3.deps.map((d) => d.needs), ["p1", "D348239 (autoland 10d171625f03)"]);
});

test("a dep removed for good stays removed when its agent reports it again", () => {
  const dep = { patch: "p1", needs: "a stale fix", kind: "hard", reason: "r", source: "agent" } as const;
  const s = fold(
    ev({ type: "patch", patch: "p1", sha: "a", worktree: "/wt", title: "Bug 1 - x", bug: 1 }),
    ev({ type: "dep", dep }),
    ev({ type: "dep-removed", patch: "p1", needs: "a stale fix", final: true }),
    ev({ type: "dep", dep }),
  );
  assert.deepEqual(s.patches.p1.deps, []);
});

test("the order you asked for stands over a dep saying the reverse, and a later one replaces it", () => {
  const patches = [ev({ type: "patch", patch: "p1", sha: "a", worktree: "/wt", title: "Bug 1 - x", bug: 1 }), ev({ type: "patch", patch: "p2", sha: "b", worktree: "/wt", title: "Bug 2 - y", bug: 2 })];
  const textual = ev({ type: "dep", dep: { patch: "p1", needs: "p2", kind: "hard", reason: "doesn't apply without it", source: "textual" } });
  const yours = ev({ type: "dep", dep: { patch: "p2", needs: "p1", kind: "hard", reason: "you asked", source: "user" } });
  let s = fold(...patches, textual, yours, textual);
  assert.deepEqual([s.patches.p1.deps, s.patches.p2.deps.map((d) => d.needs)], [[], ["p1"]]);
  s = fold(...patches, textual, yours, ev({ type: "dep", dep: { patch: "p1", needs: "p2", kind: "hard", reason: "you asked", source: "user" } }));
  assert.deepEqual([s.patches.p1.deps.map((d) => d.source), s.patches.p2.deps], [["user"], []]);
});

test("a dep its author reported by sha and title is removed by the patch it names", () => {
  const dep = { patch: "p1", needs: "a080daa003ca (DEBUG - Deadlock one in content processes)", kind: "hard", reason: "r", source: "agent" } as const;
  const s = fold(
    ev({ type: "patch", patch: "p1", sha: "a", worktree: "/wt", title: "Bug 1 - x", bug: 1 }),
    ev({ type: "patch", patch: "p2", sha: "a080daa003ca1111", worktree: "/wt", title: "DEBUG - Deadlock one in content processes", bug: null }),
    ev({ type: "dep", dep }),
    ev({ type: "dep-removed", patch: "p1", needs: "p2", final: true }),
    ev({ type: "dep", dep }),
  );
  assert.deepEqual(s.patches.p1.deps, []);
});

test("an answer to a backout doesn't replace how the fix was found, even reported as a verified fix", () => {
  const fixRepro = { reproduced: true, where: "locally", widened: true, before: "6 of 6", after: "0 of 6" };
  const s = fold(
    ev({ type: "item-created", item: "i1", folder: "a", group: { message: "m", tests: ["a/t.js"], configs: [] } }),
    ev({ type: "agent-report", item: "i1", job: "j1", prompt: "investigate-and-fix", report: { state: "fix verified locally", commits: ["c"], cause: "the fix's cause", reproduction: fixRepro } }),
    ev({ type: "job-started", job: "j2", item: "i1", kind: "agent", name: "investigate-and-fix", pid: 1, pidStartTime: 1, cmd: ["claude"], cwd: "/", codeVersion: "sha", purpose: { key: "author:i1:backout:p1:t", what: "author", item: "i1", reason: "backout" } }),
    ev({ type: "agent-report", item: "i1", job: "j2", prompt: "investigate-and-fix", report: { state: "fix verified locally", commits: ["c"], cause: "Not caused by this patch", reproduction: fixRepro } }),
  );
  assert.equal(s.items.i1.investigation?.cause, "the fix's cause");
});

test("a later answer leaving the fix as it is doesn't replace how the fix was found and shown", () => {
  const fixRepro = { reproduced: true, where: "locally", widened: false, before: "6 of 6", after: "0 of 6" };
  const s = fold(
    ev({ type: "item-created", item: "i1", folder: "a", group: { message: "m", tests: ["a/t.js"], configs: [] } }),
    ev({ type: "agent-report", item: "i1", job: "j1", prompt: "investigate-and-fix", report: { state: "fix verified locally", commits: ["c"], reproduction: fixRepro } }),
    ev({ type: "agent-report", item: "i1", job: "j2", prompt: "investigate-and-fix", report: { state: "left as-is", commits: ["c"], reproduction: { reproduced: false, where: "locally", widened: false, before: "0", after: "n/a" } } }),
  );
  assert.deepEqual(s.items.i1.investigation?.reproduction, fixRepro);
});

test("an author's disagreement names whom it answers: you, or the try push's triage", () => {
  const run = (job: string, reason: string) => [
    ev({ type: "job-started", job, kind: "agent", name: "investigate-and-fix", pid: 1, pidStartTime: 1, cmd: ["claude"], cwd: "/", codeVersion: "sha", purpose: { key: `author:i:${reason}`, what: "author", reason } } as Input),
    ev({ type: "agent-report", job, prompt: "investigate-and-fix", report: { disagreement: "not my patch" } } as Input),
  ];
  const s = fold(ev({ type: "request-created", kind: "burndown", text: "t", folder: "a/" }), ...run("j1", "continue"), ...run("j2", "try"));
  assert.equal(s.folder, "a");
  assert.deepEqual([s.jobs.j1.said, s.jobs.j2.said], ["Disagrees with you: not my patch", "Disagrees with the try push's triage: not my patch"]);
});

test("a finding its author reports again keeps where you sent, dropped or filed it; a new one is up to you", () => {
  const f = (title: string) => ({ title, text: `${title}, seen in task x` });
  const s = fold(
    ev({ type: "findings", item: "i1", job: "j1", findings: [f("a"), f("b"), f("c")] }),
    ev({ type: "findings-sent", to: R, keys: ["j1:0"] }),
    ev({ type: "finding-dropped", key: "j1:1" }),
    ev({ type: "finding-filed", key: "j1:2", bug: 123 }),
    ev({ type: "findings", item: "i1", job: "j2", findings: [f("d"), { ...f("c"), text: "c, said again" }, f("b"), f("a")] }),
  );
  assert.equal(s.findingsSent?.["j2:3"], R);
  assert.ok(s.findingsDropped?.includes("j2:2"));
  assert.equal(s.findingsFiled?.["j2:1"], 123);
  assert.ok(!s.findingsSent?.["j2:0"] && !s.findingsDropped?.includes("j2:0") && s.findingsFiled?.["j2:0"] === undefined);
});

test("a fold that goes on: each state has its jobs as they were then, a job unchanged since shared", () => {
  const f = folder(ev({ type: "request-created", kind: "burndown", text: "burn down" }));
  const started = (job: string) => ev({ type: "job-started", job, kind: "script", name: "x", pid: 1, pidStartTime: 1, cmd: [], cwd: "/", codeVersion: "t" } as Input);
  f.apply([started("j1"), started("j2")]);
  const before = f.state();
  f.apply([ev({ type: "job-finished", job: "j1", exitCode: 0, durationMs: 1 })]);
  const after = f.state();
  assert.equal(before.jobs.j1.endedAt, undefined);
  assert.equal(after.jobs.j1.exitCode, 0);
  assert.equal(after.jobs.j2, before.jobs.j2);
  assert.deepEqual(Object.keys(after), Object.keys(before));
});
