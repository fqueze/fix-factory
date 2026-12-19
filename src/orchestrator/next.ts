// The pipeline of docs/MVP.md as a pure function: (request state, context) → actions.
//
// Every job has a key (JobPurpose.key). next() never starts a key that already has a job, so it can
// run as often as needed: it re-derives where each request stands from the events and the job
// outputs, and asks for what's missing. A failed job is retried once under the same key (an agent
// is resumed with what went wrong), then raises `failed:<job>` for you.
//
// Keys carry what makes the work different: an author round names the job it answers, a stack
// assembly names a hash of the commits it assembles. redo-step bumps an epoch that ends up in the
// keys of that step (step events per step) or of that item (item-state "not started" events).
import { MIN_FREE_GB, WORKTREE_GB } from "../lib/disk.ts";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { reviewStatus, unapproved, type Fingerprint } from "../state/approval.ts";
import type { Annotation } from "../cli/annotations.ts";
import { describePriorArt, type PriorArtBug } from "../cli/bugzilla.ts";
import type { ClusterGroup, CollectedFailure, TryRow, TryTable } from "../cli/failures.ts";
import type { ReviewerSuggestion } from "../cli/phab.ts";
import type { ImportedCommit } from "../cli/stack/import.ts";
import type { MessageEdit } from "../cli/stack/message.ts";
import type { OrderOutput } from "../cli/stack/order.ts";
import { expectedTests, type DryRunResult, type TestRuns } from "../cli/try.ts";
import type { BugInfo, BugLandings } from "../cli/bugzilla.ts";
import { itemDir, keptDir } from "../lib/kept.ts";
import { REQUEST_STEPS } from "../server/commands.ts";
import { isReviewComment, landingState, unpostedRedrafts, unpostedReplies } from "../state/landing.ts";
import { BRANCH_MOVED, CANNOT_START, COMMITS_CHANGED, disowned as disownedFlag, LANDO_UNAVAILABLE, unreachable } from "../state/flags.ts";
import type { SubtractResult } from "../cli/stack/subtract.ts";
import { ANNOTATIONS_ITEM, lacksBug, needsMetaBug, sameBugDraft } from "../state/meta-bug.ts";
import type { EventInput } from "../state/events.ts";
import type {
  AddressReviewReport,
  BugDraft,
  Dep,
  FactoryConfig,
  FailureGroup,
  InlineComment,
  InvestigateReport,
  ItemId,
  ItemState,
  ItemView,
  JobPurpose,
  JobId,
  NeedsUser,
  PatchId,
  PatchView,
  PushView,
  PushId,
  RequestId,
  RequestState,
  RequestStep,
  ReviewPatchReport,
  StackView,
} from "../types.ts";
import {
  artifactsDir,
  dataPath,
  outPath,
  reportPath,
  requestDir,
  DEFAULT_PRIORITY,
  REVIEW_PRIORITY,
  sessionIdFor,
  shortHash,
  slug,
  type JobPlan,
} from "./plan.ts";
import type {
  ClassifyAnnotationReport,
  ClassifyReviewCommentsReport,
  MergeClustersReport,
  PlanTryPushesReport,
  PriorArtVerdictReport,
  ResolveConflictReport,
  ReviewStackReport,
  TriageTryReport,
  SettleDisownedReport,
  TriageVerdict,
  WriteAnnotationPatchesReport,
} from "../types.ts";
import { succeeded, type JobRecord, type View } from "./view.ts";

export interface Ctx {
  config: FactoryConfig;
  now: number; // ms
  presence: { present: boolean; since?: number }; // since: when the current presence streak began
  view: View;
  output: (job: JobId) => string; // out.log of a finished job
  report: (job: JobId) => unknown; // the validated report of a finished agent job
  plan?: (job: JobId) => JobPlan | undefined; // what a job was started with (plan.json); absent (tests): retries don't need it
  activeRequests: () => { id: RequestId; summary: string }[]; // routed and not done, for route-request
  // Another active request with a work item for this test, not one it handed back: that request fixes it. Absent
  // (tests): none.
  testElsewhere?: (test: string, request: RequestId) => RequestId | undefined;
  freeDiskGB?: number; // where the worktrees go; absent (tests): as many worktrees as agents
  // With config.worktreePool: a place in the pool for an item's worktree to make (its key), false when there's none
  // now (the loop then frees the idle one unused the longest); and the worktrees the loop picked to free.
  claimWorktree?: (key: string, build?: WorktreeBuild) => boolean;
  evicting?: Set<string>;
  fingerprint: Fingerprint; // of a commit: an approved patch rebased since is still approved (src/lib/fingerprint.ts)
  // Whether the factory files a script job ran (its script and what it imports) changed after a time (ms). Absent
  // (tests): never.
  scriptChanged?: (job: JobId, since: number) => boolean;
}

// An item's worktree no agent of it needs now: nothing runs in it, and its item is past review or closed (its author
// comes back only for a review, try results or your answer, which restore it).
const IDLE_WORKTREE: ItemState[] = ["reviewed", "in stack", "in try", "waiting for review", "fixed", "landed", "left as-is", "handed back", "blocked", "waiting for a try repro"];

export type WorktreeBuild = "artifact" | "opt" | "full" | "none";

export interface ItemWorktree {
  name: string;
  build: WorktreeBuild;
  item: ItemId;
  idle: boolean;
  lastUsed: number; // when a job last ended in it (ms), or it was made
  made: boolean; // false while it's being made
}

// The request's items' worktrees there now or being made (a stack's own aren't items'), named as item() and
// resumeAuthor() name them.
// An item whose author waits for its worktree (your message, queued while it was freed): restored for it, the worktree
// isn't idle though the item's state still is, until its author starts.
// An item in a few words, for messages: its test's file name, or the title of one that isn't a test failure.
function groupShortName(g: FailureGroup): string {
  return g.task !== undefined || !g.tests.length ? g.message : basename(g.tests[0]);
}

function waitedFor(s: RequestState, view: View, item: ItemId): boolean {
  return (s.queuedAuthors ?? []).some((q) => q.item === item && !view.byKey.has(q.key));
}

// A push planned in the worktree, still waiting for you or to be made: try pushes from it.
function pushWaitsIn(s: RequestState, view: View, path: string): boolean {
  return Object.values(s.pushes).some((p) => !p.rev && p.declined === undefined && view.byKey.get(`dry-run:${p.id}`)?.find(succeeded)?.purpose.cwd === path);
}

// The worktree a directory is in (its top directory under worktreesDir), or undefined; each directory's found once.
const worktreeRoots = new Map<string, Map<string, string | undefined>>();
function worktreeRoot(worktreesDir: string, cwd: string): string | undefined {
  let roots = worktreeRoots.get(worktreesDir);
  if (!roots) worktreeRoots.set(worktreesDir, (roots = new Map()));
  if (roots.has(cwd)) return roots.get(cwd);
  const rel = relative(worktreesDir, cwd);
  const root = !rel.startsWith("..") && rel !== "" ? join(worktreesDir, rel.split("/")[0]) : undefined;
  roots.set(cwd, root);
  return root;
}

export function itemWorktrees(s: RequestState, view: View, worktreesDir: string): ItemWorktree[] {
  const out = new Map<string, ItemWorktree>();
  // Each worktree's jobs, and its latest removal, in one walk of the jobs.
  const jobsIn = new Map<string, JobRecord[]>();
  const removals = new Map<string, JobRecord>();
  const restores = new Map<string, JobRecord | null>(); // the latest successful one (null: none succeeded)
  const authors = new Map<ItemId, JobRecord[]>();
  for (const x of view.jobs) {
    const r = /^wt-restore:([^:]+):/.exec(x.purpose.key);
    if (r && x.purpose.what === "worktree") restores.set(r[1], succeeded(x) ? x : (restores.get(r[1]) ?? null));
    const a = x.purpose.what === "author" ? /^author:([^:@]+)(@\d+)?:/.exec(x.purpose.key) : null;
    if (a && (a[2] ?? "") === itemEpochOf(view, a[1])) {
      const list = authors.get(a[1]);
      if (list) list.push(x);
      else authors.set(a[1], [x]);
    }
    const root = worktreeRoot(worktreesDir, x.cwd);
    if (root !== undefined) {
      const list = jobsIn.get(root);
      if (list) list.push(x);
      else jobsIn.set(root, [x]);
    }
    const m = /^remove:([^:]+)/.exec(x.purpose.key);
    if (m && succeeded(x)) removals.set(m[1], x);
  }
  for (const j of view.jobs.filter((j) => j.purpose.what === "worktree" && j.purpose.item !== undefined && (!j.end || succeeded(j)))) {
    const key = j.purpose.key;
    const name = key.startsWith("wt-restore:") ? key.split(":")[1] : key.startsWith("wt:") ? `${s.id}-${key.slice(3).replace("@", "-")}` : undefined;
    if (!name) continue;
    const removed = removals.get(name);
    if (removed && removed.startedAt > j.startedAt) {
      out.delete(name);
      continue;
    }
    const path = join(worktreesDir, name);
    const item = s.items[j.purpose.item!];
    const inIt = jobsIn.get(path) ?? [];
    const lastUsed = Math.max(j.end?.at ?? j.startedAt, ...inIt.map((x) => x.end?.at ?? Infinity));
    const idle = j.end !== undefined && item !== undefined && IDLE_WORKTREE.includes(item.state) && inIt.every((x) => x.end) && !waitedFor(s, view, item.id) && !pushWaitsIn(s, view, path);
    out.set(name, { name, build: (j.purpose.reason as WorktreeBuild | undefined) ?? "artifact", item: j.purpose.item!, idle, lastUsed, made: j.end !== undefined });
  }
  // An item moved from another request keeps the worktree it was made there: its author's session runs in it.
  for (const item of Object.values(s.items)) {
    const session = (authors.get(item.id) ?? []).filter((j) => j.purpose.reason === "initial" || j.purpose.reason === "start").at(-1);
    if (!session || dirname(session.cwd) !== worktreesDir) continue;
    const name = basename(session.cwd);
    // Removed and not restored since (removedWorktree), from the walk above.
    const removed = removals.get(name);
    const restored = restores.get(name);
    if (out.has(name) || restores.has(name) || (removed && !(restored && restored.startedAt > removed.startedAt))) continue;
    const inIt = jobsIn.get(session.cwd) ?? [];
    const idle = IDLE_WORKTREE.includes(item.state) && inIt.every((x) => x.end) && !waitedFor(s, view, item.id) && !pushWaitsIn(s, view, session.cwd);
    out.set(name, { name, build: "artifact", item: item.id, idle, lastUsed: Math.max(...inIt.map((x) => x.end?.at ?? Infinity)), made: true });
  }
  return [...out.values()];
}


// One line for route-request's list of active requests.
export function requestSummary(s: RequestState): string {
  const what = s.kind === "burndown" ? `Flakiness burndown of ${s.folder}` : s.kind === "plan" ? `Plan: ${s.title ?? "work items from a list"}` : `Fix the failures of try push ${s.rev}`;
  const text = s.text.split("\n")[0].trim();
  return `${what} (step: ${s.step})${text ? `: ${text.slice(0, 200)}` : ""}`;
}

export type Action = { type: "event"; event: EventInput } | { type: "start"; plan: JobPlan };

export const HOUR = 3600_000;
export const EARLY_WORK_LIST_MS = 2 * HOUR;
const SHOWN_READ_MS = 10 * 60_000; // how often a running push's results are read again for its row
// How the meta bug's draft lists its patches: in its prompt, and in the message of a session writing it again.
const META_SECTIONS = 'under one section title per kind, each kind once, in this order: "Skip-if annotations" (patches that only change test manifests), "Test fixes", "Product fixes"; a section with no patch is left out, and within one the patches keep the given order. The patches of one fix (the same `fix`, next to each other) are one bullet, naming each patch\'s bug: a fix with a product patch is a product fix, under that section.';
export const SUBMIT_IMPORT_MS = 2 * 60_000;
export const SUBMIT_IMPORT_SOON_MS = 20_000; // the first minutes after you copy it, while moz-phab runs
export const SUBMIT_WATCH_MS = 60 * 60_000; // after you copy the moz-phab command
export const SUBMIT_HOLD_MS = 15 * 60_000; // no try push from its worktree meanwhile, while moz-phab may run
export { ANNOTATIONS_ITEM };
export const LINT_ROUNDS = 2;
// src/state/job-wrapper.ts, when a job can't be spawned (CANNOT_START: its directory is gone).
const CANNOT_RUN = "job-wrapper: cannot run ";
// Lint rules about style alone, or wording that can be right (a commit message saying what its evidence doesn't show):
// once the author's rounds are spent, they no longer hold a patch back. You judge them in review.
const SOFT_LINT_RULES = ["bodyLength", "noHedging"];
export const REVIEW_ROUNDS = 3;
export const STACK_REVIEW_ROUNDS = 3;
export const CANCELLED = "cancelled by you";
// Jobs with an external side effect that a failure doesn't undo: a try push can fail after mach try
// pushed (a Lando timeout), and a retry would push again. They come to you instead.
const NO_RETRY = new Set(["push"]);
const TEST_PLAN_VERSION = "v4";
// A test plan saying there were no retries, which "passed" already says.
const NO_RETRIES = /\b(none|no runs?|0) (passed )?on retry|\bno retries\b|without (a )?retr/i;
// A push whose failures triage found only these passes: they aren't the stack's.
const BENIGN = new Set<TriageVerdict>(["pre-existing", "infra", "fixed"]);
// A patch whose code was accepted gets a test plan; a landed one no longer needs it.
const TEST_PLAN_STATES = new Set<ItemState>(["reviewed", "in stack", "in try", "waiting for review", "addressing review comments", "fixed"]);

// The runs of an author answering its patch's checks and critical review.
const CHECK_RUNS = ["review", "nits", "lint", "bug"];
// The author runs that answer a review or a message rather than what try found: their changes ask for no push of their own.
const REVIEW_CHANGES = [...CHECK_RUNS, "comment", "stack comments", "stack review", "continue", "removal"];
// Past its critical review: what an asked try push of its fix waits for.
const REVIEWED: ItemState[] = ["reviewed", "in stack", "in try", "waiting for review"];
// A fix of its own, not in the stack yet.
const FIXING: ItemState[] = ["fix verified locally", "in critical review", "review findings", "reviewed"];
// The cherry-pick a conflict left in progress, if there's one: a rewrite may have left none.
// A finding that corrects the patch may correct what a draft reply to its reviewers says.
const REPLIES_TOO = " If your report has draft replies (`replies`), make each one still true of the amended patch: they're posted as they are.";
// Where commits land before central has them: a patch built on one of them needs it in its base.
const AUTOLAND = "origin/autoland";
// What stack.ts says when a cherry-pick is in progress where it runs.
const CHERRY_PICK_IN_PROGRESS = "a cherry-pick is in progress";
const ABORT_CHERRY_PICK = 'test ! -e "$(git rev-parse --git-path CHERRY_PICK_HEAD)" || git cherry-pick --abort';
const PRE_SUBMIT: ItemState[] = ["in stack", "in try"];
const STACKED: ItemState[] = ["in stack", "in try", "waiting for review", "addressing review comments", "fixed", "landed"];
export const SETTLED: ItemState[] = ["reviewed", "in stack", "in try", "waiting for review", "addressing review comments", "fixed", "landed", "left as-is", "handed back", "taken over", "waiting for a try repro"];
const WITH_PATCHES: ItemState[] = ["reviewed", "in stack", "in try", "waiting for review", "addressing review comments", "fixed", "landed"];
// Author runs that started from your message: a try push they ask for is one you asked for.
const USER_ASKED = ["continue", "comment", "stack comments", "asked push"];
// Author runs that can change a patch after it was submitted (besides address-review).
const CHANGES_AFTER_SUBMIT = ["continue", "comment", "stack comments", "asked push", "try", "backout"];
export const TERMINAL: ItemState[] = ["left as-is", "handed back", "taken over", "landed", "fixed"];

const at = (step: RequestStep) => REQUEST_STEPS.indexOf(step);

// A push of their own for DEBUG commits (debugPushes): planned as plan:debug:<h>, its pushes debug-<h>-<n>.
export const DEBUG_PLAN = /^plan:debug:[0-9a-f]+$/;
const DEBUG_PUSH = /^debug-([0-9a-f]+)-/;
// Why the factory withdraws a stack's pushes waiting for your approval while one of its items is being fixed again.
const HELD_STACK = "not needed anymore: the stack takes new fixes first";
type ReproGroup = { item: ItemView; commits: string[]; since: number; verification?: string };

export function debugPlanPushes(s: RequestState, planKey: string): PushView[] {
  const h = planKey.slice("plan:debug:".length);
  return Object.values(s.pushes).filter((p) => p.id.startsWith(`debug-${h}-`));
}

// The push of DEBUG commits of their own on its way (one plan's, or any): a push to approve, made or running, or a
// job making one (its worktree, branch, plan, dry runs). Its push id, or that job's key. A push whose tests asked for
// have all finished has given its results, though a task try added on its own (a perftest) may still run. Any plan's:
// one being prepared or waiting for your approval, as they share the debug worktree; a push already on try doesn't
// hold up one of other commits.
export function pendingDebugPush(s: RequestState, view: View, planKey?: string): string | undefined {
  const h = planKey?.slice("plan:debug:".length);
  const job = view.jobs.find((j) => !j.end && (h === undefined ? /^(wt:debug$|try-branch:debug:|resolve:debug:|plan:debug:|dry-run:debug-)/.test(j.purpose.key) : j.purpose.key.startsWith(`plan:debug:${h}`) || j.purpose.key.startsWith(`dry-run:debug-${h}-`)));
  if (job) return job.purpose.key;
  return Object.values(s.pushes).find((p) => p.id.startsWith(h === undefined ? "debug-" : `debug-${h}-`) && p.declined === undefined && p.result === undefined && (h !== undefined || !p.rev) && !(p.progress?.tests && p.progress.tests.total > 0 && p.progress.tests.done >= p.progress.tests.total))?.id;
}

export function next(s: RequestState, ctx: Ctx): Action[] {
  const p = new Planner(s, ctx);
  p.run();
  return p.actions;
}

// Ids and names other modules derive the same way.
import { droppedPatch, outOfLatestFix, patchAt, patchId, patchIndex } from "../state/patch-ids.ts";
export { droppedPatch, patchAt, patchId, patchIndex };

// ids (in the ordering's order) in the stack's order, each fix's patches in the ordering's: its author's latest order
// and what each lands after, which a fix its author reordered no longer has as the stack does. Each fix's patches go
// where the stack had them.
export function keptOrder(stack: PatchId[], ids: PatchId[], itemOf: (pid: PatchId) => string | undefined): PatchId[] {
  const seq = [...stack.filter((pid) => ids.includes(pid)), ...ids.filter((pid) => !stack.includes(pid))];
  const fix = (pid: PatchId) => itemOf(pid) ?? pid;
  const queues = new Map<string, PatchId[]>();
  for (const pid of ids) queues.set(fix(pid), [...(queues.get(fix(pid)) ?? []), pid]);
  return seq.map((pid) => queues.get(fix(pid))!.shift()!);
}

// Not file-bug:<patch>, which earlier versions raised too early, and with the step's epoch: a
// needs-user key is raised once, and a redone step 7 asks again.
export function fileBugKey(patch: PatchId, epoch: string): string {
  return `file-bug:${patch}:meta-bug-step${epoch}`;
}

// A folder's id: within slug's 40 characters, its first parts are cut to one letter, from the left,
// so that its last ones, which tell folders apart, stay whole.
export function stackId(folder: string): string {
  const parts = folder.split("/").filter(Boolean);
  for (let i = 0; i < parts.length - 1 && slug(parts.join("-")).length < parts.join("-").length; i++) {
    parts[i] = parts[i].charAt(0);
  }
  return slug(parts.join("-")) || "root";
}

// Most of their words in common: the same failure, worded with different names or numbers.
export function similarMessages(a: string, b: string): boolean {
  // The harness's wording around the failure says nothing about which failure it is.
  const core = (m: string) => m.replace(/^uncaught exception in test - /i, "").replace(/ - timed out after \d+ tries\.?$/i, "");
  const words = (m: string) => new Set(core(m).toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2));
  const x = words(a);
  const y = words(b);
  const common = [...x].filter((w) => y.has(w)).length;
  return x.size > 0 && y.size > 0 && common * 4 >= Math.min(x.size, y.size) * 3;
}

// A patch event's fields from its view, to change one of them.
type Ask = { n: number; text: string }; // your nth verify-stack, and why

const GIVEN_PUSH = "verifypath-given"; // a burndown's try push from its text (config signalPush)

function patchFields(p: PatchView): Omit<PatchView, "id" | "deps" | "review" | "replyDrafts"> & { patch: PatchId } {
  const { id, deps: _d, review: _r, replyDrafts: _rd, shaAt: _sa, ...rest } = p;
  return { patch: id, ...rest };
}

export function folderOf(test: string): string {
  return dirname(test);
}

// The commits an author's report hands over, by the prompt that produced it.
// A "not reproduced" report's commits are a fix like any other: its critical review judges it.
export function commitsOf(name: string, report: unknown): string[] {
  switch (name) {
    case "investigate-and-fix": {
      const r = report as InvestigateReport;
      return r.state === "fix verified locally" || r.state === "not reproduced" ? r.commits : [];
    }
    case "write-annotation-patches": {
      const r = report as WriteAnnotationPatchesReport;
      return [r.runIf, r.removal].filter((sha) => sha !== undefined);
    }
    case "address-review": {
      const r = report as AddressReviewReport;
      return r.state === "addressed" ? r.commits : [];
    }
  }
  return [];
}

export function itemEpochOf(view: View, item: ItemId): string {
  const n = view.itemResets.get(item) ?? 0;
  return n > 0 ? `@${n}` : "";
}

export function authorJobsOf(view: View, item: ItemId): JobRecord[] {
  const prefix = `author:${item}${itemEpochOf(view, item)}:`;
  return view.jobs.filter((j) => j.purpose.what === "author" && j.purpose.key.startsWith(prefix));
}

// Authors are resumed in their own session (the latest fresh one: start-agent begins a new one),
// one run at a time.
// A session Claude Code has no conversation of (its first run died before writing one: a config file another
// starting agent was writing, say): resuming it fails every time, so it's started again instead.
// What a run's error says when its agent never started (runner.ts): a retry sends its prompt again, not "try again".
export const NEVER_STARTED = "the agent never started";
// Several jobs found gone at once at startup: the machine or the session killed them all (systemd-oomd, a logout), not
// their own work. Run again without counting, up to LOST_TOGETHER_MAX times.
export const LOST_TOGETHER = "lost with the other jobs running then";
const LOST_TOGETHER_MAX = 3;

// The plan of a run its retries come from: the key's first, whose agent got the prompt (or should have).
export function firstPlan(view: View, key: string, plan: (job: JobId) => JobPlan | undefined): JobPlan | undefined {
  const first = view.byKey.get(key)?.[0];
  return first && plan(first.job);
}

export function lostSession(view: View, sessionId: string): boolean {
  return view.jobs.some((j) => j.sessionId === sessionId && j.end?.error?.includes("No conversation found with session ID") === true);
}

// A removal of worktree name: the first one, one after it was restored (remove:<name>:after:<job>), or one to move it
// onto another build (remove:<name>:for:<job>).
export const isRemoval = (key: string, name: string) => key === `remove:${name}` || key.startsWith(`remove:${name}:`);

// The worktree's name when it was removed (its group closed, to free the disk) and not restored since: its branch was
// kept, so creating it again brings the author's commits back.
export function removedWorktree(view: View, cwd: string): string | undefined {
  const name = basename(cwd);
  const removed = view.jobs.findLast((j) => isRemoval(j.purpose.key, name) && succeeded(j));
  if (!removed) return undefined;
  const restored = view.jobs.findLast((j) => j.purpose.key.startsWith(`wt-restore:${name}:`) && succeeded(j));
  return restored && restored.startedAt > removed.startedAt ? undefined : name;
}

// Its author's summary of a change, as the reason a submitted patch changed: " (<summary>)", at most a few sentences.
function changedWhy(summary: string | undefined): string {
  const text = summary?.trim();
  if (!text) return "";
  return ` (${text.length > 400 ? `${text.slice(0, 400).replace(/\s+\S*$/, "")}…` : text})`;
}

// What an item's author fixes, its prompt's {test} and {failureSummary}: its test's failure, or, for an item that isn't
// one (add-item), the problem its task describes. Such an item is one the user asked for in this request (an
// agent's finding they clicked Fix it on, an item they added or accepted from a plan): theirs to fix here, even where
// its text says it's outside the request or another request's to fix.
export function authorAssignment(group: FailureGroup, summary: string): { test: string; failureSummary: string } {
  const tests = group.tests;
  if (group.task !== undefined) {
    const named = tests.length ? ` Tests that fail because of it: ${tests.join(", ")}.` : "";
    const asked =
      " The user asked for this work item in this request: it is this request's to fix, whatever the request's text and constraints cover, even where what to do says it's outside this request or another request's to fix. Another request's patch that landed is in central: fix it here, as a follow-up on top of it; one not landed yet is a dependency of yours, not a reason to leave it.";
    return {
      test: `the work item “${group.message}”`,
      failureSummary: `it isn't a test failure: the guide's "failure" is the problem it describes, its reproduction a run that shows that problem, and its fix what it asks for. What to do: ${group.task}${named}${asked}${summary ? ` ${summary}` : ""}`,
    };
  }
  return { test: tests.length > 1 ? `${tests[0]} (and ${tests.length - 1} other tests)` : tests[0], failureSummary: summary };
}

// A fresh session of an item's author in its worktree, with its first run's inputs plus your instructions (start-agent).
export function freshAuthorPlan(s: RequestState, view: View, stateDir: string, item: ItemId, key: string, prompt: string): JobPlan | undefined {
  const session = authorJobsOf(view, item).find((j) => j.purpose.reason === "initial");
  const i = s.items[item];
  if (!session || !i) return undefined;
  return {
    purpose: { key, what: "author", item, reason: "start" },
    kind: "agent",
    name: session.name,
    item,
    cwd: session.cwd,
    agent: {
      sessionId: sessionIdFor(s.id, key),
      resume: false,
      vars: {
        ...authorAssignment(i.group, i.group.task !== undefined ? `\n\nInstructions for this run: ${prompt}` : `"${i.group.message}" on ${i.group.configs.length} configs.\n\nInstructions for this run: ${prompt}`),
        worktree: session.cwd,
        notes: join(itemDir(stateDir, s.id, item), "notes"),
        request: s.text.trim(),
      },
    },
    startEvents: [{ type: "item-state", request: s.id, item, state: "investigating", detail: "started again" }],
  };
}

export function resumeAuthorPlan(
  s: RequestState,
  view: View,
  item: ItemId,
  reason: string,
  input: { message: string } | { prompt: string; vars: Record<string, string | number> },
  state: ItemState,
): JobPlan | "busy" | undefined {
  const request = s.id;
  const jobs = authorJobsOf(view, item);
  const session = jobs.filter((j) => j.purpose.reason === "initial" || j.purpose.reason === "start").at(-1);
  if (!session?.sessionId) return undefined;
  if (jobs.at(-1)!.end === undefined) return "busy";
  // The questions you went ahead without answering: decided, not to be asked again in other words.
  // The follow-up bugs a reviewer asked for, drafted already and still to file: not suggested again in other words. (Its
  // own suggestions are its latest report's: each report replaces them.)
  const drafted = s.needsUser.filter((n) => n.key.startsWith("follow-up-bug:") && n.item === item && n.bugDraft && s.jobs[n.key.split(":")[1]]?.name !== "investigate-and-fix");
  const followUps = drafted.length ? `These follow-up bugs are drafted already, for the user to file: ${drafted.map((n) => `“${n.bugDraft!.summary}”`).join(", ")}. Don't put one for the same issue in \`followUpBugs\`.\n\n` : "";
  const decided = (s.wentAhead[item] ?? []).map((q) => `You asked the user:\n\n${q}\n\nThey let your patch go ahead as it was: that's decided, don't ask it again.\n\n`).join("") + followUps;
  const told = "prompt" in input ? { vars: { ...input.vars, decided } } : { message: `${decided}${input.message}` };
  return {
    purpose: { key: "", what: "author", item, reason },
    kind: "agent",
    name: "prompt" in input ? input.prompt : session.name,
    item,
    cwd: session.cwd,
    agent: { sessionId: session.sessionId, resume: true, ...told },
    startEvents: [{ type: "item-state", request, item, state, detail: reason }],
  };
}

interface StackInfo {
  id: string;
  folder: string;
  hash: string; // of the author commits it assembles
  code: string; // of their changes: a reworded commit keeps it, so its reviews and try pushes still count
  patches: { id: PatchId; source: string; item: ItemId }[];
  wt?: string;
  branch: string;
  ready: boolean; // assembled, ordered, reviewed and summarized for this hash
}

// A group's messages, merged ones joined by " | ": whether it has `message`, itself possibly with " | " in it
// ("monitorConsole | number of messages…").
function hasMessage(merged: string, message: string): boolean {
  return ` | ${merged} | `.includes(` | ${message} | `);
}

// Each job's output as parsed, while its text stays the same (a finished job's never changes): a pass read some of them
// a hundred times, and every pass reads them again. Frozen, as every reader shares it.
const parsedOutputs = new WeakMap<JobRecord, { text: string; value: unknown }>();
function deepFreeze<T>(v: T): T {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

// The view's jobs, indexed once per pass: a planner's lookups were each a walk of every job (thousands, in a big
// burndown), many of them once per item, patch or push.
interface JobsIndex {
  pos: Map<JobRecord, number>; // place in view.jobs
  byJob: Map<JobId, JobRecord>;
  byWhat: Map<string, JobRecord[]>;
  byRetryOf: Map<string, JobRecord[]>;
  retried: Map<ItemId | undefined, JobRecord[]>; // purpose.retried, by item
  byKeyStart: Map<string, JobRecord[]>; // by their key's first two parts ("a:b:"), of keys that have three or more
  running: JobRecord[];
}

function indexJobs(jobs: readonly JobRecord[]): JobsIndex {
  const ix: JobsIndex = { pos: new Map(), byJob: new Map(), byWhat: new Map(), byRetryOf: new Map(), retried: new Map(), byKeyStart: new Map(), running: [] };
  const add = <K>(m: Map<K, JobRecord[]>, k: K, j: JobRecord) => {
    const list = m.get(k);
    if (list) list.push(j);
    else m.set(k, [j]);
  };
  jobs.forEach((j, i) => {
    ix.pos.set(j, i);
    if (!ix.byJob.has(j.job)) ix.byJob.set(j.job, j);
    add(ix.byWhat, j.purpose.what, j);
    if (j.purpose.retryOf !== undefined) add(ix.byRetryOf, j.purpose.retryOf, j);
    if (j.purpose.retried) add(ix.retried, j.item, j);
    const start = keyStart(j.purpose.key);
    if (start !== undefined) add(ix.byKeyStart, start, j);
    if (j.end === undefined) ix.running.push(j);
  });
  return ix;
}

// ":b:c" of "…a:b:c"; the key itself when it has fewer parts.
function keyEnd(key: string): string {
  return key.slice(Math.max(0, key.lastIndexOf(":", key.lastIndexOf(":") - 1)));
}

// "a:b:" of "a:b:c…"; undefined for a key of fewer parts.
function keyStart(key: string): string | undefined {
  const second = key.indexOf(":", key.indexOf(":") + 1);
  return key.indexOf(":") === -1 || second === -1 ? undefined : key.slice(0, second + 1);
}

// Whether commits and shas have one in common, as testPlans tells two apart: by their first 12 characters, or one
// starting with the other when shorter. Each list of commits (a dry run's, parsed once) gets its prefixes once.
const commitPrefixes = new WeakMap<readonly string[], { twelve: Set<string>; short: string[] }>();
function sameCommit(a: string, b: string): boolean {
  return a.startsWith(b.slice(0, 12)) || b.startsWith(a.slice(0, 12));
}
function sharesCommit(commits: readonly string[], shas: readonly string[]): boolean {
  let p = commitPrefixes.get(commits);
  if (!p) commitPrefixes.set(commits, (p = { twelve: new Set(commits.filter((c) => c.length >= 12).map((c) => c.slice(0, 12))), short: commits.filter((c) => c.length < 12) }));
  const { twelve, short } = p;
  return shas.some((x) => (x.length >= 12 ? twelve.has(x.slice(0, 12)) || short.some((c) => sameCommit(c, x)) : commits.some((c) => sameCommit(c, x))));
}

// The place of the first of commits that a sha starts with, or that starts with it (Infinity: none), each sha's
// found once for a list of commits (a dry run's, parsed once).
const commitPlaces = new WeakMap<readonly string[], (sha: string) => number>();
function commitPlace(commits: readonly string[]): (sha: string) => number {
  let place = commitPlaces.get(commits);
  if (place) return place;
  const found = new Map<string, number>();
  place = (sha) => {
    let n = found.get(sha);
    if (n === undefined) {
      n = commits.findIndex((c) => sha.startsWith(c) || c.startsWith(sha));
      found.set(sha, (n = n === -1 ? Infinity : n));
    }
    return n;
  };
  commitPlaces.set(commits, place);
  return place;
}
// The first place in commits of any of a patch's shas: a list that only grows (one more commit it has been), known by
// its length and last sha.
const patchPlaces = new WeakMap<readonly string[], Map<string, number>>();
function patchPlace(commits: readonly string[], patch: PatchId, shas: readonly string[]): number {
  let places = patchPlaces.get(commits);
  if (!places) patchPlaces.set(commits, (places = new Map()));
  const key = `${patch} ${shas.length} ${shas.at(-1)}`;
  let n = places.get(key);
  if (n === undefined) places.set(key, (n = Math.min(...shas.map(commitPlace(commits)))));
  return n;
}
// The tests that failed in a read of a push's results, for its row; made once for each read.
const failingTables = new WeakMap<TryTable, { failing: NonNullable<PushView["failing"]>; json: string }>();
function failingOf(t: TryTable): { failing: NonNullable<PushView["failing"]>; json: string } {
  const known = failingTables.get(t);
  if (known) return known;
  const byTest = new Map<string, TryRow[]>();
  for (const row of t.rows.filter((x) => x.result === "fail")) byTest.set(row.test, [...(byTest.get(row.test) ?? []), row]);
  const failing = [...byTest].sort(([a], [b]) => a.localeCompare(b)).map(([test, rows]) => {
    const passed = new Set(rows.flatMap((x) => x.passTaskIds ?? [])).size;
    return {
      test,
      configs: [...new Set(rows.map((x) => x.config))].sort(),
      jobs: new Set(rows.flatMap((x) => x.taskIds)).size,
      ...(passed ? { passed } : {}),
      failures: [...new Set(rows.flatMap((x) => x.failures))].slice(0, 3).map((f) => f.slice(0, 300)),
      ...(rows.every((x) => x.passedOnRerun) ? { intermittent: true as const } : {}),
    };
  });
  const made = { failing: deepFreeze(failing), json: JSON.stringify(failing) };
  failingTables.set(t, made);
  return made;
}

// A list of annotations' places, by their test.
const annotationsByTest = new WeakMap<readonly Annotation[], Map<string, number[]>>();
// The failing rows of a list of try rows, by test.
const failingRows = new WeakMap<readonly TryRow[], Map<string, TryRow[]>>();

class Planner {
  readonly actions: Action[] = [];
  private readonly startedKeys = new Set<string>();
  private readonly wantedKeys = new Set<string>(); // the keys this run asked for (want)
  // Pushes whose failures are all pre-existing or infra (routeTryFailures, before stackGreen reads it).
  private readonly passing = new Set<PushId>();
  // Pushes whose final results were read, with the groups their failures point at (routeTryFailures).
  private readonly blamed = new Map<PushId, Set<ItemId>>();
  private readonly raisedKeys = new Set<string>();
  private readonly itemStates = new Map<ItemId, ItemState>();
  private readonly newItems = new Map<ItemId, FailureGroup>();
  // Set by the work list: a run of it hasn't finished, or a signal push hasn't, whose final run may add items.
  private workListPending = false;
  // Also set by the work list: a run of it hasn't finished, or a signal push has had none yet (not half its tests
  // done, nor 2 h old).
  private workListUnread = false;

  private stepSet = false;
  private readonly stackInfos = new Map<string, StackInfo>();
  // Stacks held back only by items waiting for your answer: a try push you ask for doesn't wait for it.
  private readonly heldStacks = new Map<string, StackInfo>();
  private removing = false; // a burndown's skip-if removal isn't in its stack yet
  // The skip-ifs removal's commit → that commit without what the stack's fixes remove themselves (null: nothing left).
  private readonly subtracted = new Map<string, string | null>();
  readonly s: RequestState;
  readonly ctx: Ctx;

  constructor(s: RequestState, ctx: Ctx) {
    this.s = s;
    this.ctx = ctx;
  }

  get view(): View {
    return this.ctx.view;
  }
  private jobsIndex?: JobsIndex;
  get jobs(): JobsIndex {
    return (this.jobsIndex ??= indexJobs(this.view.jobs));
  }
  // The jobs whose key starts with prefix, in start order.
  jobsKeyed(prefix: string): readonly JobRecord[] {
    const start = keyStart(prefix);
    // Of the form "a:b:", with nothing after: those of that start.
    if (start === prefix) return this.jobs.byKeyStart.get(prefix) ?? [];
    return (start === undefined ? this.view.jobs : (this.jobs.byKeyStart.get(start) ?? [])).filter((j) => j.purpose.key.startsWith(prefix));
  }
  // Whether a key of the view ends with end.
  private keyEndings?: Set<string>;
  keyEnds(end: string): boolean {
    // Of the form ":b:c": those with that end.
    if (!end.startsWith(":") || end.split(":").length !== 3) return [...this.view.byKey.keys()].some((k) => k.endsWith(end));
    this.keyEndings ??= new Set([...this.view.byKey.keys()].map(keyEnd));
    return this.keyEndings.has(end);
  }
  jobsOf(what: string): readonly JobRecord[] {
    return this.jobs.byWhat.get(what) ?? [];
  }
  jobById(job: JobId | undefined): JobRecord | undefined {
    return job === undefined ? undefined : this.jobs.byJob.get(job);
  }
  // A request's own base is where its worktrees, stack and pushes start from: its config baseRef, with the commits of
  // its config baseCommits on top (patches landed on autoland only whose lines its fixes change), made into branch
  // <request>-base before anything else starts (requestBase).
  private ownConfig?: FactoryConfig;
  private baseBranch?: string;
  private baseHead?: string; // its commit: the branch keeps its name when its commits change
  get config(): FactoryConfig {
    const base = this.baseBranch ?? this.s.config.baseRef;
    if (typeof base !== "string") return this.ctx.config;
    return (this.ownConfig ??= { ...this.ctx.config, baseRef: base });
  }

  // A commit outside the stack that a patch is built on (a hard dep naming its sha), landed on autoland only: it goes in
  // the request's baseCommits, so its stack, worktrees and pushes start on central with it (its authors cherry-picked
  // it under their commits, which the stack doesn't take).
  private autolandBase(): boolean {
    const own = Object.values(this.s.patches).flatMap((p) => [p.sha, ...(p.pastShas ?? [])]);
    // A sha has a letter: a bug number (7 digits) isn't one.
    const named = Object.values(this.s.patches).flatMap((p) => p.deps.filter((d) => d.kind === "hard" && !this.s.patches[d.needs]).flatMap((d) => d.needs.match(/\b(?=[0-9]*[a-f])[0-9a-f]{7,40}\b/g) ?? []));
    const shas = [...new Set(named.filter((sha) => !own.some((x) => x.startsWith(sha))))].sort();
    const onto = typeof this.s.config.baseRef === "string" ? this.s.config.baseRef : this.ctx.config.baseRef;
    const repo = this.ctx.config.firefoxRepo;
    const had = Array.isArray(this.s.config.baseCommits) ? this.s.config.baseCommits.filter((c): c is string => typeof c === "string") : [];
    const fresh = (job: JobRecord) => this.out<{ shas: string[] }>(job).shas.filter((sha) => !had.some((c) => c.startsWith(sha) || sha.startsWith(c)));
    // Nothing waits for these: what they find changes the base, on which the stack is made again.
    const job = shas.length ? this.want(`only-on:${shortHash([onto, ...shas]).slice(0, 10)}`, () => this.cli("only-on", "stack.ts", ["only-on", "--cwd", repo, "--base", onto, "--onto", AUTOLAND, ...shas], { cwd: repo })) : undefined;
    if (job && fresh(job).length) {
      this.event(this.ev("config-set", { config: { ...this.s.config, baseCommits: [...had, ...fresh(job)] } }));
      this.note(`Its patches are built on ${fresh(job).map((sha) => sha.slice(0, 12)).join(", ")}, on autoland only: its base is now central with ${fresh(job).length === 1 ? "it" : "them"}.`);
      return false;
    }
    // Accepted patches land with Lando, on autoland: a commit landed there only that changes their files may change
    // lines next to theirs, and Lando fail to apply what Phabricator has. Looked for after each Phabricator poll; found,
    // it goes in the base too, and the patches it moved are asked to be resubmitted.
    const accepted = Object.values(this.s.patches).filter((p) => p.review?.status === "accepted" && !droppedPatch(this.s, p));
    const poll = this.jobsOf("poll").filter((j) => succeeded(j)).at(-1);
    if (!accepted.length || !poll) return true;
    const revisions = Object.values(this.s.patches).flatMap((p) => (p.revision === undefined ? [] : [p.revision]));
    const touching = this.want(`autoland-touching:${poll.job}:${shortHash([onto, ...accepted.map((p) => p.sha)]).slice(0, 10)}`, () =>
      this.cli("autoland-touching", "stack.ts", ["touching", "--cwd", repo, "--base", onto, "--onto", AUTOLAND, "--revisions", revisions.join(","), ...accepted.map((p) => p.sha)], { cwd: repo }),
    );
    if (!touching || !fresh(touching).length) return true;
    this.event(this.ev("config-set", { config: { ...this.s.config, baseCommits: [...had, ...fresh(touching)] } }));
    this.note(`${fresh(touching).map((sha) => sha.slice(0, 12)).join(", ")}, on autoland only, ${fresh(touching).length === 1 ? "changes" : "change"} files of its accepted patches: its base is now central with ${fresh(touching).length === 1 ? "it" : "them"}, so that what goes to Phabricator applies where Lando lands it.`);
    return false;
  }

  private requestBase(): boolean {
    const commits = this.s.config.baseCommits;
    if (!Array.isArray(commits) || !commits.length) return true;
    const onto = this.config.baseRef;
    const shas = commits.filter((c): c is string => typeof c === "string");
    // Made again on the latest central each time a patch on Phabricator switches between waiting for review and
    // landable: Lando lands on it (landingOrder rebases the stacks then).
    const landing = Object.values(this.s.patches).filter((p) => p.revision !== undefined).map((p) => `${p.id}:${JSON.stringify(landingState(this.s, p))}`).sort();
    const job = this.want(`base:${shortHash([onto, ...shas]).slice(0, 10)}${landing.length ? `:landing-${shortHash(landing).slice(0, 8)}` : ""}`, () =>
      this.cli("base", "stack.ts", ["base", "--cwd", this.config.firefoxRepo, "--onto", onto, "--branch", `${this.s.id}-base`, ...shas], { cwd: this.config.firefoxRepo }),
    );
    if (!job) return false;
    const made = this.out<{ branch: string; head: string }>(job);
    this.baseBranch = made.branch;
    this.baseHead = made.head;
    this.ownConfig = undefined;
    return true;
  }

  run(): void {
    this.reopenForAskedTests();
    // Work items added once it was done reopen it, as tests you ask to fix do.
    if (this.s.step === "done" && this.unmadeItems().length) {
      this.setStep(Object.values(this.s.patches).some((p) => p.revision !== undefined) ? "landing" : "investigate and fix");
      return;
    }
    // An author's question or disagreement still waiting for you keeps the request open.
    if (this.s.step === "done" && this.asksYou()) {
      this.setStep(Object.keys(this.s.patches).length ? "landing" : "investigate and fix");
      return;
    }
    if (this.s.step === "done") {
      // A reorg asked for while its patches landed: nothing left to order.
      for (const n of this.s.needsUser) if (n.key.startsWith("land:")) this.clear(n.key);
      // Landed patches may still be backed out (their revisions reopen): watched for a few days.
      this.pollPhab();
      this.backouts();
      this.cleanup();
      this.evictPicked();
      this.testPlans();
      this.supersededFailures();
      return;
    }
    // Agents read CI's profiles with profiler-cli: one too old to load them has them guess. Nothing starts
    // before the tools are checked (and updated) for the request; a failed check is a flag to retry.
    // Routing a request needs none.
    if (this.s.kind !== "unrouted" && !this.want("tools:v1", () => this.cli("tools", "tools.ts", ["update"]))) return;
    if (!this.autolandBase() || !this.requestBase()) return;
    this.removalDeps();
    this.computeStacks();
    this.staleFileBugs();
    this.request();
    this.firstSignal();
    this.pushes();
    this.workList();
    this.mergeSameTest();
    const ignored = this.ignoredItems();
    for (const item of Object.values(this.s.items)) if (!ignored.has(item.id)) this.item(item);
    // Earlier, those DEBUG commits went to try in a push of their own, which could conflict.
    for (const n of this.s.needsUser) if (n.key.startsWith("repro-conflict:")) this.clear(n.key);
    this.zeroBugTitles();
    this.stacks();
    this.rebaseStacks();
    // A stack on Phabricator, each of its patches, past its submission: approving them before the moz-phab command is
    // over (a resubmission is the submit step's again).
    if (at(this.s.step) > at("submit")) for (const n of this.s.needsUser) {
      const st = n.key.startsWith("approve:") && n.stack ? this.s.stacks[n.stack] : undefined;
      if (st?.order.length && st.order.every((pid) => this.s.patches[pid]?.revision !== undefined)) this.clear(n.key);
    }
    this.bugEdits();
    this.verify();
    this.debugPushes();
    this.askedTests();
    this.askedItems();
    this.reportedFailures();
    this.depsDropped();
    this.recordFailing();
    // Your messages to authors whose worktree is being restored, and your restarts of them.
    for (const q of this.s.queuedAuthors ?? []) {
      // Superseded by a later run of its author (you restarted it again): that one's outcome is the item's.
      const ran = this.view.byKey.get(q.key)?.at(-1);
      if (ran && this.authorJobs(q.item).some((j) => j.startedAt > ran.startedAt && !j.purpose.key.startsWith(q.key))) continue;
      if (q.plan) {
        if (this.view.byKey.has(q.key)) this.want(q.key);
        else if (!this.restoreWorktree(q.item)) this.want(q.key, () => q.plan!);
      } else if (q.reason !== "start") this.resumeAuthor(q.item, q.key, q.reason, q.message);
      else if (this.view.byKey.has(q.key)) this.want(q.key);
      else if (!this.restoreWorktree(q.item)) this.want(q.key, () => freshAuthorPlan(this.s, this.view, this.config.stateDir, q.item, q.key, q.message)!);
    }
    this.undeliveredMessages();
    this.skipRemoval();
    this.metaDraft();
    this.metaBug();
    this.droppedPatches();
    this.staleDebugConflicts();
    this.submit();
    this.submitted();
    this.reviewComments();
    this.leftPatches();
    this.newPatches();
    this.backouts();
    this.landing();
    this.testPlans();
    this.sinceApproved();
    this.supersededFailures();
    this.abandonedConflicts();
    this.abortedConflictFailures();
    // Last: a worktree a job starts in this pass (an author resumed in the one just restored for it) stays.
    this.pruneWorktrees();
  }

  // The skip-ifs removal is made on the base: its textual deps only say where it was assembled. They go, for good, so
  // that no order (the stack's, the landing one) puts it back after the fixes it was assembled on.
  private removalDeps(): void {
    for (const p of Object.values(this.s.patches).filter((x) => x.item === ANNOTATIONS_ITEM)) {
      for (const d of p.deps.filter((x) => x.source === "textual")) this.event(this.ev("dep-removed", { patch: p.id, needs: d.needs, final: true }));
    }
  }

  // A ⚑ about a stack's job that failed, made moot by a later one of the same kind on the same stack that went
  // through (a rewrite in another order): once nothing asks for the failed one's key anymore, it goes away.
  private supersededFailures(): void {
    // A failure of an item that landed since: nothing of it is left to do.
    for (const n of this.s.needsUser) if (n.key.startsWith("failed:") && n.item !== undefined && this.s.items[n.item]?.state === "landed") this.clear(n.key);
    // A worktree restore that failed, made moot by a later restore of the same tree that went through (another key:
    // a newer version of it, a retry).
    const restoreOf = (j: JobRecord | undefined) => (j?.purpose.key.startsWith("wt-restore:") ? j.purpose.key.split(":")[1] : undefined);
    for (const n of this.s.needsUser) {
      const j = n.key.startsWith("failed:") ? this.jobById(n.job) : undefined;
      const name = restoreOf(j);
      if (name && j!.end && this.view.jobs.some((x) => restoreOf(x) === name && succeeded(x) && x.end!.at > j!.end!.at)) this.clear(n.key);
    }
    // An author that stopped, its item no longer blocked and an agent run of it gone through since (its author's runs
    // that followed, a review of their patch): what it stopped on was dealt with.
    for (const n of this.s.needsUser) {
      const j = n.key === `failed:${n.job}` && n.action === "The author is blocked" ? this.jobById(n.job) : undefined;
      if (!j || n.item === undefined || this.s.items[n.item]?.state === "blocked") continue;
      if (this.view.jobs.some((x) => x.item === n.item && x.kind === "agent" && x.startedAt > j.startedAt && succeeded(x))) this.clear(n.key);
    }
    for (const n of this.s.needsUser) {
      const j = n.key.startsWith("failed:") ? this.jobById(n.job) : undefined;
      if (!j?.purpose.stack || this.wantedKeys.has(j.purpose.key)) continue;
      const later = this.view.jobs.some((x) => x.purpose.what === j.purpose.what && x.purpose.stack === j.purpose.stack && x.startedAt > j.startedAt && succeeded(x));
      if (later) this.clear(n.key);
    }
  }

  // Each accepted patch's test plan for its revision: what showed the cause, the reproduction's rates, the try runs.
  // Written once the stack went through try (or the patch has a revision), again when its investigation changes or its
  // request has new try results.
  // A patch changed since you approved it: what changed since, on its row. Not when Phabricator has the version you
  // approved: its interdiff against Phabricator's is that one.
  private sinceApproved(): void {
    for (const p of Object.values(this.s.patches)) {
      // On Phabricator: its review box has its interdiff against the version there.
      if (p.revision !== undefined || !p.approved || reviewStatus(p, this.ctx.fingerprint) !== "changed" || droppedPatch(this.s, p)) continue;
      if (p.item && TERMINAL.includes(this.s.items[p.item].state)) continue;
      const phab = p.review?.diff?.commit;
      if (phab && (phab === p.approved.sha || this.ctx.fingerprint(phab) === p.approved.fingerprint)) continue;
      const approved = p.approved.sha;
      this.want(`interdiff-approved:${p.id}:${approved.slice(0, 12)}:${p.sha.slice(0, 12)}:v2`, () =>
        this.cli("approved-interdiff", "stack.ts", ["interdiff", "--cwd", p.worktree, approved, p.sha], { cwd: p.worktree, purpose: { patch: p.id, sha: p.sha, approved } }),
      );
    }
  }

  private testPlans(): void {
    const verified = at(this.s.step) >= at("meta bug");
    // Each push with results, and the commits it had (its dry run's).
    const pushes = Object.values(this.s.pushes)
      .filter((p) => p.result !== undefined)
      .map((p) => {
        const dry = this.view.byKey.get(`dry-run:${p.id}`)?.find(succeeded);
        return { push: p, commits: dry ? this.out<DryRunResult>(dry).commits : [], item: dry?.purpose.item };
      });
    // Where tests ran on each push, read by one test-runs job per push at a time, for the tests no job of the push read
    // yet: a stack's push turning green puts dozens of patches in the stack at once, and a job per patch and push was a
    // thousand processes. A first pass gathers the tests each push is wanted for, the second writes the plans.
    const wanted = new Map<PushId, Set<string>>();
    const runs = new Map<PushId, Map<string, TestRuns>>();
    for (const pass of ["gather", "write"] as const) {
      if (pass === "write") for (const [push, tests] of wanted) runs.set(push, this.testRunsOf(this.s.pushes[push], tests));
      for (const p of Object.values(this.s.patches)) {
        const item = p.item === undefined ? undefined : this.s.items[p.item];
        // A plan already written (shown on its row) is kept up to date whatever the step.
        if (!item || !TEST_PLAN_STATES.has(item.state) || (!verified && p.revision === undefined && p.testPlan === undefined)) continue;
        // A patch beyond its author's commits is one it dropped.
        if (outOfLatestFix(this.s, p)) continue;
        const author = item.jobs.map((j) => this.s.jobs[j]).findLast((j) => j?.name === "investigate-and-fix");
        const inv = item.investigation ?? null;
        // Only the pushes that had this patch: a plan may cite no other.
        const shas = this.s.patchShas[p.id] ?? [p.sha];
        const had = pushes.filter(({ commits }) => sharesCommit(commits, shas));
        // And those that carried its author's DEBUG commits, without it: its reproduction on try, citable as that.
        const debugShas = this.authorJobs(item.id)
          .filter(succeeded)
          .map((j) => this.rep<InvestigateReport>(j))
          .filter((r) => r.state === "needs a try repro")
          .flatMap((r) => r.commits ?? []);
        const repro = pushes.filter((x) => !had.includes(x) && sharesCommit(x.commits, debugShas));
        // And those its author asked for (an earlier version of its fix, the failure before it): what each was for says.
        const asked = pushes.filter((x) => !had.includes(x) && !repro.includes(x) && x.item === item.id);
        had.push(...repro, ...asked);
        // Groups this patch fixes too, their own fix dropped as covered by it.
        const alsoFixes = Object.values(this.s.items)
          .filter((i) => i.coveredBy === p.id)
          .map((i) => ({ tests: i.group.tests, failure: i.group.message, covered: i.detail, cause: i.investigation?.cause, reproduction: i.investigation?.reproduction, verification: i.investigation?.verification }));
        // Where its tests ran in each of those pushes, per job, read by the factory with fx-tests: all a plan may say about
        // try comes from them (a platform the test is skipped on, or that wasn't selected, isn't listed).
        const tests = [...new Set([...item.group.tests, ...alsoFixes.flatMap((a) => a.tests)])].filter((t) => t.includes("/")).sort();
        if (pass === "gather") {
          for (const { push } of had) for (const t of tests) wanted.set(push.id, (wanted.get(push.id) ?? new Set()).add(t));
          continue;
        }
        const allRuns = had.map(({ push }) => (tests.length ? tests.map((t) => runs.get(push.id)!.get(t)) : undefined));
        if (allRuns.some((r) => r?.includes(undefined))) continue;
        // A push that ran none of its tests (one for another patch, that carried the stack) says nothing of it: its plan
        // isn't written again for it.
        const ran = allRuns.map((r) => r === undefined || r.some((t) => t!.configs.length > 0));
        const allHad = [...had];
        had.splice(0, had.length, ...allHad.filter((_, i) => ran[i]));
        const runsOf = allRuns.filter((_, i) => ran[i]);
        // This version of it: its author's commit, and the factory's rebases and rewrites of it since (its bug in its
        // message, the stack reordered), which change its sha, not its code.
        const ownShas = this.versionShas(p.id);
        const resultsOf = (hs: typeof had, rs: typeof runsOf) =>
          hs.map(({ push, commits }, i) => ({
            purpose: push.purpose,
            rev: push.rev,
            url: push.url,
            result: push.result,
            summary: push.summary,
            ...(repro.some((x) => x.push.id === push.id) ? { reproduction: true } : asked.some((x) => x.push.id === push.id) ? { askedByItsAuthor: true } : { thisVersion: sharesCommit(commits, ownShas) }),
            ...(rs[i] ? { runs: rs[i] as TestRuns[] } : {}),
          }));
        const results = resultsOf(had, runsOf);
        // The Treeherder link of each job where its tests failed: a plan names the job a failure is in. Outside the key: a
        // plan isn't rewritten for them.
        const withFailedJobs = (x: (typeof results)[number], push: string) => {
          const failed = new Set((x.runs ?? []).flatMap((t) => t.configs.filter((c) => c.failed > 0).map((c) => c.jobName)));
          const jobs = this.view.tryFailures.filter((f) => f.push === push && failed.has(f.jobName));
          return jobs.length ? { ...x, failedJobs: jobs.map((f) => ({ jobName: f.jobName, url: `https://treeherder.mozilla.org/jobs?repo=try&revision=${x.rev}&selectedTaskRun=${f.taskId}.${f.retryId ?? 0}` })) } : x;
        };
        // A push of an earlier version: the commit it had, and this one, for its writer to see what changed since and judge
        // whether the push still shows this one works (a reworded message or a nit: it does). Outside the key too.
        const withEarlier = <T extends (typeof results)[number]>(x: T, commits: string[]) => {
          if (!("thisVersion" in x) || x.thisVersion !== false) return x;
          const had = commits.find((c) => shas.some((s) => sameCommit(c, s)));
          return had ? { ...x, commit: had, current: p.sha } : x;
        };
        // The version changes with the prompt: an earlier version's session isn't resumed.
        const version = `test-plan:${p.id}:${TEST_PLAN_VERSION}:`;
        // passes-v1: plans written before told to confirm a push's runs with fx-tests --test are rewritten in their session;
        // pushes-v2: and those given every push of the request, whether it had the patch or not; positive-v1: and those
        // saying what wasn't run, or leaving out the tests it fixes too; runs-v1: and those not given the tests' runs;
        // retries-v1: and those saying there were no retries ("none on retry").
        // Keyed by the sha it had when written (thisVersion: the push had that very commit); written under any sha of this
        // version, it's current.
        // Shas whose pushes are the same (had or not) have the same key: made once.
        const keys = new Map<string, string>();
        const keyAt = (sha: string, hs = had, rs = runsOf) => {
          const own = hs === had && rs === runsOf;
          const these = hs.map((h) => sharesCommit(h.commits, [sha]));
          const id = `${own} ${these.join()}`;
          let key = keys.get(id);
          if (key === undefined) {
            key = `${version}${shortHash([JSON.stringify([inv, (own ? results : resultsOf(hs, rs)).map((x, i) => ({ ...x, thisVersion: these[i] }))]), "passes-v1", "pushes-v2", "positive-v1", "runs-v1", ...(repro.length ? ["repro-v1"] : []), ...(asked.length ? ["asked-v1"] : []), ...(alsoFixes.length ? [JSON.stringify(alsoFixes)] : []), ...(NO_RETRIES.test(p.testPlan ?? "") ? ["retries-v1"] : [])]).slice(0, 8)}`;
            keys.set(id, key);
          }
          return key;
        };
        const written = this.jobsKeyed(version).length > 0;
        if (written && ownShas.some((sha) => sha !== p.sha && this.view.byKey.get(keyAt(sha))?.some(succeeded))) continue;
        // Written before such pushes were left out, with them: as current.
        if (written && ran.includes(false) && this.view.byKey.get(keyAt(p.sha, allHad, allRuns))?.some(succeeded)) continue;
        const key = keyAt(p.sha);
        const investigationFile = dataPath(this.config, this.s.id, `test-plan-${p.id}-investigation.json`);
        const pushesFile = dataPath(this.config, this.s.id, `test-plan-${p.id}-pushes.json`);
        const notes = Object.values(inv?.files ?? {});
        const dir = author?.cwd ?? p.worktree;
        const files = [
          { path: investigationFile, content: JSON.stringify({ tests: item.group.tests, failure: item.group.message, ...inv, ...(alsoFixes.length ? { alsoFixes } : {}) }, null, 2) + "\n" },
          { path: pushesFile, content: JSON.stringify(results.map((x, i) => withEarlier(withFailedJobs(x, had[i].push.id), had[i].commits)), null, 2) + "\n" },
        ];
        // New results go to the session that wrote it, which keeps what you asked of it.
        const last = this.jobsOf("test-plan").findLast((j) => j.purpose.patch === p.id && j.purpose.key.startsWith(version) && j.sessionId && succeeded(j));
        if (last) {
          this.want(key, () => ({
            purpose: { key: "", what: "test-plan", patch: p.id },
            kind: "agent",
            name: "write-test-plan",
            item: item.id,
            cwd: last.cwd,
            files,
            agent: { sessionId: last.sessionId!, resume: true, message: `Its investigation, its request's try results or your instructions changed: ${investigationFile} and ${pushesFile} are up to date. ${pushesFile} lists only the pushes that had this commit (\`thisVersion: false\`: an earlier version of it) those that reproduced the failure without it (\`reproduction: true\`: its author's DEBUG commits) and those its author asked for (\`askedByItsAuthor: true\`, what each was for in its \`purpose\`): cite no other push, and drop anything you wrote about one that isn't there. Its \`alsoFixes\`, when there, are tests it fixes too: link each on the first line with its own, with its reproduction and verification. Write nothing about what wasn't done (no platform, build type or push that wasn't run, nothing "untested" or "not confirmed"): what was run speaks for itself; only a push that still had failures in these tests is said plainly. Each push's \`runs\` are where its tests ran, per job, read with fx-tests: what you say about try (which platforms, build types, variants, how many runs, passed or failed) comes from them and nothing else, a job not listed there didn't run the test. A push with no runs of the test is left out, and nothing is said about what a tool could or couldn't show. Retries are mentioned only when some runs failed first (\`passedOnRetry\`), as failures: never \"none on retry\". ${
              p.testPlanSent
                ? "Your plan is on its revision, and a changed one is offered to the user to update there: when what changed doesn't change what a reviewer concludes (more runs passing where it already said they passed), return the plan you wrote word for word. Else write it again, keeping what you were asked before."
                : "Write the test plan again, keeping what you were asked before."
            } Then end with the JSON report.` },
          }));
          continue;
        }
        this.wantAgent(
          key,
          "test-plan",
          "write-test-plan",
          {
            sha: p.sha,
            title: p.title,
            firefoxRepo: this.config.firefoxRepo,
            investigationFile,
            // Written in the item's folder (full paths), or, before it had one, in the worktree's artifacts/, copied there.
            files: notes.length ? notes.map((f) => (isAbsolute(f) ? f : `${itemDir(this.config.stateDir, this.s.id, item.id)}/${f}`)).join(", ") : "(none written)",
            worktree: dir,
            keptDir: keptDir(this.config.stateDir, basename(dir)),
            pushesFile,
          },
          { item: item.id, files, purpose: { patch: p.id } },
        );
      }
    }
  }

  // The runs read so far of tests on a push, the latest of each; those not read yet are read by a job started for them,
  // once the push's job running ends.
  private testRunsOf(push: PushView, tests: Set<string>): Map<string, TestRuns> {
    const jobs = this.jobsOf("test-runs").filter((j) => j.purpose.push === push.id);
    const read = new Map(jobs.filter(succeeded).flatMap((j) => this.out<TestRuns[]>(j).map((r) => [r.test, r] as const)));
    const missing = [...tests].filter((t) => !read.has(t)).sort();
    if (missing.length && jobs.every((j) => j.end)) {
      this.want(`test-runs:${push.id}:${shortHash(missing).slice(0, 8)}`, () => this.cli("test-runs", "try.ts", ["test-runs", push.rev!, ...missing], { purpose: { push: push.id } }));
    }
    return read;
  }

  // An author's question or disagreement waiting for your answer.
  private asksYou(): boolean {
    return this.s.needsUser.some((n) => n.key.startsWith("question:") || n.key.startsWith("disagrees:"));
  }

  // -------------------------------------------------------------------------
  // Primitives

  event(event: EventInput): void {
    this.actions.push({ type: "event", event });
  }

  private ev<T extends EventInput["type"]>(type: T, fields: Omit<Extract<EventInput, { type: T }>, "type" | "request" | "v" | "t">): EventInput {
    return { type, request: this.s.id, ...fields } as unknown as EventInput;
  }

  setStep(step: RequestStep): void {
    if (this.stepSet || this.s.step === step) return;
    this.stepSet = true;
    this.event(this.ev("step", { step }));
  }

  setItem(item: ItemId, state: ItemState, detail?: string): void {
    const current = this.itemStates.get(item) ?? this.s.items[item]?.state;
    if (current === state) return;
    // Once on Phabricator, a group doesn't go back to before its submission.
    if (PRE_SUBMIT.includes(state) && this.submittedItem(item)) return;
    this.itemStates.set(item, state);
    this.event(this.ev("item-state", { item, state, ...(detail === undefined ? {} : { detail }) }));
  }

  submittedItem(item: ItemId): boolean {
    return Object.values(this.s.patches).some((p) => p.item === item && p.revision !== undefined);
  }

  raise(key: string, fields: Omit<NeedsUser, "key" | "since">): void {
    if (this.view.raised.has(key) || this.raisedKeys.has(key)) return;
    this.raisedKeys.add(key);
    this.event(this.ev("needs-user", { key, ...fields }));
  }

  // Once a pass: the state isn't folded again until it ends.
  private readonly cleared = new Set<string>();
  clear(key: string): void {
    if (this.cleared.has(key) || !this.s.needsUser.some((n) => n.key === key)) return;
    this.cleared.add(key);
    this.event(this.ev("user-done", { key, byFactory: true }));
  }

  note(text: string): void {
    this.event(this.ev("note", { text }));
  }

  // For a state the planner sees again on every run (a redone step stays in it): said the first time only.
  noteOnce(text: string): void {
    if (!this.s.notes.some((n) => n.text === text)) this.note(text);
  }

  // The latest successful job of the key; undefined while it's missing, running or failed.
  // Starts it when missing (make), retries a failure once, then raises failed:<job>.
  want(key: string, make?: () => JobPlan): JobRecord | undefined {
    this.wantedKeys.add(key);
    if (this.startedKeys.has(key)) return undefined;
    const jobs = this.view.byKey.get(key) ?? [];
    const last = jobs.at(-1);
    if (!last) {
      if (make) this.start(key, make());
      return undefined;
    }
    if (!last.end) return undefined;
    // Your retry of it, run under a key of its own once its worktree was restored: its outcome is this key's.
    // (Retries queued before retryOf: the author's retry of the ⚑ you answered.)
    const retry = [
      ...(this.jobs.byRetryOf.get(key) ?? []),
      ...(this.view.done.has(`failed:${last.job}`) ? (this.jobs.retried.get(last.item) ?? []).filter((j) => j.purpose.key.startsWith(`author:${last.item}`) && j.purpose.key.includes(":retry:c-")) : []),
    ]
      .filter((j) => j.startedAt > last.startedAt)
      .reduce<JobRecord | undefined>((a, j) => (a === undefined || this.jobs.pos.get(j)! > this.jobs.pos.get(a)! ? j : a), undefined);
    // Failed, it is retried or blocks under its own key.
    if (retry) return retry.end && succeeded(retry) ? retry : undefined;
    // A conflict it left in its worktree, aborted since as nothing went on to resolve it (abandonedConflicts): run
    // again, for one that is resolved.
    if (succeeded(last) && this.view.byKey.get(`abort:${last.job}:abandoned`)?.some(succeeded)) {
      const again = make ? make() : this.retryPlan(last);
      if (again) this.start(key, again);
      return undefined;
    }
    if (succeeded(last)) {
      // What its earlier failures asked of you is moot.
      for (const j of jobs) if (j !== last) this.clear(`failed:${j.job}`);
      return last;
    }
    // You cancelled it: nothing happens until you say what to do instead (a continue or retry reopens it).
    if (last.end.error?.startsWith(CANCELLED)) {
      if (!this.view.done.has(`reopen:${last.job}`)) return undefined;
      const again = make ? make() : this.retryPlan(last);
      if (again) this.start(key, again);
      return undefined;
    }
    // A script you retried after it failed: made again from what the planner has now (its saved plan, when it has no
    // other), however many times it failed.
    if (last.kind === "script" && this.view.done.has(`reopen:${last.job}`)) {
      const again = make?.() ?? this.ctx.plan?.(last.job);
      if (again) this.start(key, { ...again, purpose: { ...again.purpose } });
      return undefined;
    }
    // It failed on a cherry-pick a conflict left in its worktree, aborted since: made again, however many times it failed.
    if (last.end.error?.includes(CHERRY_PICK_IN_PROGRESS) && this.jobsOf("abort").some((j) => j.cwd === last.cwd && succeeded(j) && j.startedAt > last.startedAt)) {
      const again = make?.() ?? this.ctx.plan?.(last.job);
      if (again) {
        for (const j of jobs) this.clear(`failed:${j.job}`);
        this.start(key, { ...again, purpose: { ...again.purpose } });
        return undefined;
      }
    }
    // The branch is read first (submitted()); the job is made again from what it has, under another key.
    if (last.end.error?.includes(BRANCH_MOVED)) return undefined;
    // It couldn't start (its directory gone: a freed worktree): made again from what it has now, when that runs
    // elsewhere, whatever its earlier tries.
    if (make && (last.end.error?.startsWith(CANNOT_RUN) || last.end.error?.startsWith(CANNOT_START))) {
      const again = make();
      // Or where it was, that worktree brought back since: it never ran, so even one not retried (a push) runs again.
      const name = basename(last.cwd ?? "");
      const restored = this.jobsKeyed(`wt-restore:${name}:`).some((j) => succeeded(j) && j.startedAt > last.startedAt);
      if (again.cwd !== last.cwd || restored) {
        this.clear(`failed:${last.job}`);
        this.start(key, again);
        return undefined;
      }
    }
    const together = jobs.filter((j) => j.end?.error?.startsWith(LOST_TOGETHER)).length;
    const counted = jobs.length - Math.min(together, LOST_TOGETHER_MAX);
    if (counted < 2 && !NO_RETRY.has(last.purpose.what)) {
      const retry = this.retryPlan(last, make);
      if (retry) this.start(key, retry);
      return undefined;
    }
    // A script (or a build) that failed twice runs once more after a change to what it runs (a fix to its script, or a
    // file it imports): it may not fail now. A change elsewhere in the factory doesn't.
    if (last.kind !== "agent" && !NO_RETRY.has(last.purpose.what) && this.ctx.scriptChanged?.(last.job, last.startedAt)) {
      const again = make?.() ?? this.ctx.plan?.(last.job);
      if (again) {
        this.clear(`failed:${last.job}`);
        this.start(key, { ...again, purpose: { ...again.purpose } });
        return undefined;
      }
    }
    this.blocked(last);
    return undefined;
  }

  private start(key: string, plan: JobPlan): void {
    // A stack rewrite waits while another one's conflict, left for resolve-conflict, is still in its worktree: it would
    // fail on it.
    if (plan.cli?.tool === "stack.ts" && ["rewrite", "assemble"].includes(plan.cli.args[0]) && plan.cwd && this.conflictLeft(plan.cwd)) return;
    plan.purpose.key = key;
    this.startedKeys.add(key);
    this.actions.push({ type: "start", plan });
  }

  // A resolve-conflict (or the abort after one) runs in the worktree at cwd, or the latest job that changed its branch
  // left a conflict there in the last minutes, for a resolve-conflict about to start. Not longer: one nothing comes back
  // to fails what runs there after it, as a flag.
  // A conflict a stack rewrite left in its worktree for resolve-conflict, that no rule goes on to resolve this pass (the
  // stack changed, the rewrite waits for new commits): aborted, or every job run there fails on it, moz-phab included.
  // The rewrite, wanted again, runs again (want).
  private abandonedConflicts(): void {
    const cwds = new Set(this.view.jobs.filter((j) => j.cwd && ["assemble", "rewrite", "try-branch"].includes(j.purpose.what)).map((j) => j.cwd!));
    for (const cwd of cwds) {
      const writers = this.view.jobs.filter((j) => j.cwd === cwd && ["assemble", "rewrite", "try-branch", "resolve", "abort"].includes(j.purpose.what));
      if (writers.some((j) => !j.end)) continue;
      const last = this.lastWriter(writers);
      if (!last || last.purpose.what === "resolve" || last.purpose.what === "abort") continue;
      const out = this.out<{ conflictLeft?: boolean; conflict?: { sha: string } }>(last);
      if (!out.conflictLeft || !out.conflict) continue;
      const sha = out.conflict.sha;
      // Resolved, or aborted, by the rule that made it.
      if ([...this.wantedKeys].some((k) => (k.startsWith("resolve:") && k.includes(`:${sha}`)) || k === `abort:${last.job}`)) continue;
      this.want(`abort:${last.job}:abandoned`, () => this.cli("abort", "sh", ["-c", ABORT_CHERRY_PICK], { cwd, purpose: { ...(last.purpose.stack ? { stack: last.purpose.stack } : {}) } }));
    }
  }

  // What failed on a cherry-pick left in its worktree, aborted since, asks nothing: the one still wanted runs again
  // (want), the others were superseded meanwhile.
  private abortedConflictFailures(): void {
    for (const n of this.s.needsUser) {
      const j = n.key.startsWith("failed:") ? this.view.jobs.find((x) => x.job === n.key.slice("failed:".length)) : undefined;
      if (j?.end?.error?.includes(CHERRY_PICK_IN_PROGRESS) && this.jobsOf("abort").some((a) => a.cwd === j.cwd && succeeded(a) && a.startedAt > j.startedAt)) this.clear(n.key);
    }
  }

  // The last of a worktree's writers that changed it. One that failed (on that conflict, say) changed nothing, nor did a
  // resolve-conflict that resolved nothing ("already fixed", "semantic"): the conflict before it is still in progress.
  private lastWriter(writers: JobRecord[]): JobRecord | undefined {
    return writers.filter((j) => succeeded(j) && !(j.purpose.what === "resolve" && this.rep<ResolveConflictReport>(j).state !== "resolved")).at(-1);
  }

  private conflictLeft(cwd: string): boolean {
    const writers = this.view.jobs.filter((j) => j.cwd === cwd && ["assemble", "rewrite", "try-branch", "resolve", "abort"].includes(j.purpose.what));
    if (writers.some((j) => !j.end && (j.purpose.what === "resolve" || j.purpose.what === "abort"))) return true;
    const last = this.lastWriter(writers);
    if (!last?.end || last.purpose.what === "resolve" || last.purpose.what === "abort") return false;
    return this.out<{ conflictLeft?: boolean }>(last).conflictLeft === true && this.ctx.now - last.end.at < 10 * 60_000;
  }

  private retryPlan(last: JobRecord, make?: () => JobPlan): JobPlan | undefined {
    // Its agent never started: the same run again.
    const first = last.end?.error?.includes(NEVER_STARTED) ? firstPlan(this.view, last.purpose.key, (j) => this.ctx.plan?.(j)) : undefined;
    if (first) return { ...first, purpose: { ...last.purpose } };
    if (last.kind === "agent" && last.sessionId && !lostSession(this.view, last.sessionId)) {
      const error = last.end?.error ?? `exit code ${last.end?.exitCode}`;
      const message = error.startsWith("invalid report")
        ? `Your JSON report is invalid:\n${error}\n\nReturn the whole report again, fixed.`
        : `The run ended without a valid report (${error}). Continue where you stopped, then end with the JSON report.`;
      return { purpose: { ...last.purpose }, kind: "agent", name: last.name, item: last.item, cwd: last.cwd, agent: { sessionId: last.sessionId, resume: true, message } };
    }
    return make?.();
  }

  private blocked(last: JobRecord): void {
    const detail = (last.end?.error ?? `exit code ${last.end?.exitCode}`).slice(0, 500);
    if (last.purpose.what === "push" && detail.startsWith(COMMITS_CHANGED)) {
      this.raise(`failed:${last.job}`, { action: `Push ${last.purpose.push} not made: the stack's code changed since its dry run. Ask the factory to plan it again (redo-step)`, detail, job: last.job });
      return;
    }
    if (last.purpose.what === "push" && LANDO_UNAVAILABLE.test(last.end?.error ?? "")) {
      this.raise(`failed:${last.job}`, { action: `Push ${last.purpose.push} not made: Lando was unavailable (HTTP 503). Retry it once Lando is back`, detail, job: last.job });
      return;
    }
    if (last.purpose.what === "route") {
      // Nothing to retry by hand: the text is all there is. The next text from the main box supersedes it (commands.ts).
      this.raise(`failed:${last.job}`, { action: "The factory couldn't tell what this is: rephrase it in the main box", detail, job: last.job });
      return;
    }
    const action = NO_RETRY.has(last.purpose.what) ? `${last.name} failed (not retried: it may have happened)` : `${last.name} failed twice`;
    this.raise(`failed:${last.job}`, { action, detail, job: last.job, ...(last.item ? { item: last.item } : {}) });
    // A landed item stays landed: its patches are in, whatever a job of its did afterwards.
    if (last.item && this.s.items[last.item] && this.s.items[last.item].state !== "landed") this.setItem(last.item, "blocked", `${last.name} failed`);
  }

  out<T>(r: JobRecord): T {
    const text = this.ctx.output(r.job);
    const known = parsedOutputs.get(r);
    if (known?.text === text) return known.value as T;
    const value = deepFreeze(JSON.parse(text));
    parsedOutputs.set(r, { text, value });
    return value as T;
  }

  rep<T>(r: JobRecord): T {
    return this.ctx.report(r.job) as T;
  }

  // redo-step appends a step event; the step's keys get its count, so its jobs run again. A request
  // starts in "request" without a step event, the other steps with one.
  stepEpoch(step: RequestStep): string {
    const n = (this.view.stepCount.get(step) ?? 0) - (step === "request" ? 0 : 1);
    return n > 0 ? `@${n}` : "";
  }

  itemEpoch(item: ItemId): string {
    return itemEpochOf(this.view, item);
  }

  // -------------------------------------------------------------------------
  // Plan builders

  cli(what: string, tool: string, args: string[], opts: Partial<Omit<JobPlan, "purpose" | "cli">> & { purpose?: Partial<JobPurpose> } = {}): JobPlan {
    const { purpose, ...rest } = opts;
    const name = `${tool} ${args.find((a) => !a.startsWith("-")) ?? ""}`.trim();
    return { kind: "script", name, cwd: requestDir(this.config, this.s.id), ...rest, purpose: { key: "", what, ...purpose }, cli: { tool, args } };
  }

  agent(what: string, prompt: string, vars: Record<string, string | number>, opts: Partial<Omit<JobPlan, "purpose" | "agent">> & { purpose?: Partial<JobPurpose>; key: string }): JobPlan {
    const { purpose, key, ...rest } = opts;
    return {
      kind: "agent",
      name: prompt,
      cwd: requestDir(this.config, this.s.id),
      ...rest,
      purpose: { key: "", what, ...purpose },
      agent: { sessionId: sessionIdFor(this.s.id, key), resume: false, vars },
    };
  }

  // A fresh agent, keyed: the session id derives from the key.
  wantAgent(key: string, what: string, prompt: string, vars: Record<string, string | number>, opts: Partial<Omit<JobPlan, "purpose" | "agent">> & { purpose?: Partial<JobPurpose> } = {}): JobRecord | undefined {
    return this.want(key, () => this.agent(what, prompt, vars, { ...opts, key }));
  }

  // build none: a stack's worktree, where only git, mach try and file-info run.
  worktree(name: string, purpose: Partial<JobPurpose> = {}, build: WorktreeBuild = "artifact"): JobPlan {
    return this.cli("worktree", "worktree.ts", ["create", name, "--base", this.config.baseRef, "--build", build], {
      kind: "build",
      cwd: this.config.firefoxRepo,
      // Its build, which the pool counts by (opt and debug trees are few).
      purpose: { ...purpose, reason: build },
      ...(purpose.item ? { item: purpose.item } : {}),
    });
  }

  // -------------------------------------------------------------------------
  // 1. Request

  private request(): void {
    if (this.s.step !== "request") return;
    if (this.s.kind === "unrouted") {
      // Its handler routes the request: a kind (and the next pass goes on), or done, forwarded.
      const key = `route${this.stepEpoch("request")}`;
      this.want(key, () => {
        const requests = this.ctx.activeRequests().filter((r) => r.id !== this.s.id);
        const requestsFile = dataPath(this.config, this.s.id, "requests.txt");
        const plan = this.agent("route", "route-request", { text: this.s.text, requestsFile }, { key, purpose: { requests: requests.map((r) => r.id) } });
        plan.files = [{ path: requestsFile, content: requests.length ? requests.map((r) => `${r.id}  ${r.summary}\n`).join("") : "(no active requests)\n" }];
        return plan;
      });
      return;
    }
    if (this.s.kind === "burndown") {
      this.setStep("first signal");
      return;
    }
    if (this.s.kind === "plan") {
      // Its text (or the document it names) read by the agent that answers your messages: the work items it proposes
      // are a plan you accept (add-item), as for a message.
      const key = `recover:plan${this.stepEpoch("request")}`;
      const job = this.want(key, () => this.agent("recover", "recover", { text: this.s.text, id: this.s.id, stateDir: requestDir(this.config, this.s.id) }, { key, cwd: this.config.stateDir, purpose: { reason: this.s.text.slice(0, 1000) } }));
      if (job) this.setStep("investigate and fix");
      return;
    }
    if (this.s.rev && !this.s.pushes.initial) {
      this.event(this.ev("try-pushed", { push: "initial", rev: this.s.rev, url: `https://treeherder.mozilla.org/jobs?repo=try&revision=${this.s.rev}` }));
    }
    this.setStep("work list");
  }

  // -------------------------------------------------------------------------
  // 2. First signal (burndown)

  // A redone annotations group gets a fresh one: the first is as old as the request.
  private signalWorktree(): { path: string; branch: string } | undefined {
    const e = this.annotationsEpoch();
    const wt = this.want(`wt:signal${e}`, () => this.worktree(`${this.s.id}-signal${e.replaceAll("@", "-")}`));
    return wt && this.out<{ path: string; branch: string }>(wt);
  }

  // Read in the worktree the patches are written in: your checkout may be days behind.
  private skipIfs(wt: string): { a: Annotation; index: number }[] | undefined {
    const ann = this.want(`annotations${this.annotationsEpoch()}`, () => this.cli("annotations", "annotations.ts", ["list", this.s.folder ?? "", "--repo", wt], { cwd: wt }));
    if (!ann) return undefined;
    return this.out<Annotation[]>(ann)
      .map((a, index) => ({ a, index }))
      .filter((x) => x.a.kind === "skip-if");
  }

  // The flakiness skip-ifs of those tests the un-skip push's DEBUG commit removed, as "manifest [test]: skip-if = cond".
  private liftedSkips(tests: string[]): string[] {
    const ann = this.view.byKey.get(`annotations${this.annotationsEpoch()}`)?.find(succeeded);
    if (!ann) return [];
    // Classified as something else than flakiness: left in.
    const flaky = (index: number) => {
      const c = this.view.byKey.get(`classify:${index}${this.annotationsEpoch()}`)?.find(succeeded);
      return !c || this.rep<{ kind?: string }>(c).kind === "flakiness";
    };
    // Those of a test whose path ends with /<its test> (one in its manifest's folder included): found by the ends of
    // the tests' paths.
    const anns = this.out<Annotation[]>(ann);
    let byTest = annotationsByTest.get(anns);
    if (!byTest) {
      annotationsByTest.set(anns, (byTest = new Map()));
      anns.forEach((a, index) => byTest!.set(a.test, [...(byTest!.get(a.test) ?? []), index]));
    }
    const matched = new Set<number>();
    for (const t of tests) for (let i = t.indexOf("/"); i !== -1; i = t.indexOf("/", i + 1)) for (const index of byTest.get(t.slice(i + 1)) ?? []) matched.add(index);
    return [...matched]
      .sort((a, b) => a - b)
      .filter((index) => anns[index].kind === "skip-if" && flaky(index))
      .map((index) => `${anns[index].manifest} [${anns[index].test}]: skip-if = ${anns[index].condition}`);
  }

  // Redoing the annotations group later (Redo with today's skip-ifs) lists and classifies them again and plans its
  // un-skip push, without going back a step: the work list adds the push's failures when it finishes.
  private annotationsEpoch(): string {
    return `${this.stepEpoch("first signal")}${this.itemEpoch(ANNOTATIONS_ITEM)}`;
  }

  // A skip-if whose comment names an intermittent-failure bug, or added in one, is a failure skip. Otherwise an agent
  // reads the history and the bugs its comment names (a feature not implemented yet, a known failure of a config is
  // no flakiness): the commit found may be a rewrite (the .ini → .toml conversion, os_version renames) of the real one.
  private classification(a: Annotation, index: number, wt: string): ClassifyAnnotationReport | undefined {
    const summary = (b: Annotation["commentBugs"][number]) => ("summary" in b ? b.summary : undefined);
    const intermittent = a.commentBugs.filter((b) => /^intermittent\b/i.test(summary(b) ?? ""));
    if (intermittent.length) return { kind: "flakiness", reason: `its comment names intermittent bug ${intermittent.map((b) => b.id).join(", ")}`, feedback: [] };
    // Classified by the earlier rule (any bug its comment names), and handed to the annotations author already: as it was.
    const handed = this.view.byKey.has(`author:${ANNOTATIONS_ITEM}${this.itemEpoch(ANNOTATIONS_ITEM)}:initial`);
    if (a.commentBugs.length && handed) return { kind: "flakiness", reason: `its comment names bug ${a.commentBugs.map((b) => b.id).join(", ")}`, feedback: [] };
    const named = a.commentBugs.map((b) => `bug ${b.id}${summary(b) ? ` (“${summary(b)}”${"status" in b ? `, ${b.status}${b.resolution ? ` ${b.resolution}` : ""}` : ""})` : ""}`);
    const bug = a.bug && "summary" in a.bug ? a.bug : undefined;
    if (bug && /^intermittent\b/i.test(bug.summary)) return { kind: "flakiness", reason: `added in bug ${bug.id} (“${bug.summary}”)`, feedback: [] };
    const r = this.wantAgent(`classify:${index}${this.annotationsEpoch()}`, "classify", "classify-annotation", {
      annotation: `${a.kind} = ${a.condition}${a.comment ? ` # ${a.comment}` : ""}${named.length ? ` (its comment names ${named.join(", ")})` : ""}`,
      manifest: `${a.manifest} [${a.test}]`,
      worktree: wt,
      commit: a.commit ? `${a.commit.sha.slice(0, 12)} (${a.commit.date.slice(0, 10)}, “${a.commit.subject}”)` : "not found",
      bug: bug ? `bug ${bug.id} (${bug.status}${bug.resolution ? ` ${bug.resolution}` : ""}, “${bug.summary}”), whose first comment is: ${bug.firstComment.slice(0, 3000)}` : a.bug ? `bug ${a.bug.id}` : "no bug",
    }, { cwd: wt, purpose: { index } });
    return r && this.rep<ClassifyAnnotationReport>(r);
  }

  private firstSignal(): void {
    if (this.s.kind !== "burndown") return;
    const redone = this.s.step !== "first signal";
    if (redone && (at(this.s.step) < at("first signal") || this.s.step === "done" || !this.itemEpoch(ANNOTATIONS_ITEM))) return;
    const setStep = (step: RequestStep) => {
      if (!redone) this.setStep(step);
    };
    const wt = this.signalWorktree();
    if (!wt) return;
    const skips = this.skipIfs(wt.path);
    if (!skips) return;
    if (skips.length === 0) {
      if (!redone && !this.verifyPathPush(wt)) return;
      this.noteOnce(`No skip-if in ${this.s.folder}: the work list comes from its failures on central and a test-verify-path push.`);
      setStep("work list");
      if (redone && !TERMINAL.includes(this.s.items[ANNOTATIONS_ITEM].state)) this.event(this.ev("item-state", { item: ANNOTATIONS_ITEM, state: "left as-is" }));
      return;
    }
    const classified = skips.map(({ a, index }) => {
      const c = this.classification(a, index, wt.path);
      return c && { ...a, classification: c };
    });
    if (classified.some((c) => !c)) return;
    if (!classified.some((c) => c!.classification.kind !== "unclear")) {
      if (!redone && !this.verifyPathPush(wt)) return;
      this.noteOnce("Every skip-if is unclear: the work list comes from the folder's failures on central and a test-verify-path push.");
      setStep("work list");
      if (redone && !TERMINAL.includes(this.s.items[ANNOTATIONS_ITEM].state)) this.event(this.ev("item-state", { item: ANNOTATIONS_ITEM, state: "left as-is" }));
      return;
    }
    if (!this.s.items[ANNOTATIONS_ITEM] && !this.newItems.has(ANNOTATIONS_ITEM)) {
      const group: FailureGroup = { message: "skip-if annotations", tests: [...new Set(skips.map((x) => x.a.manifest))], configs: [] };
      this.addNewItem(ANNOTATIONS_ITEM, group);
      this.event(this.ev("item-created", { item: ANNOTATIONS_ITEM, folder: this.s.folder ?? "", group }));
    }
    const item = this.s.items[ANNOTATIONS_ITEM];
    if (!item) return;
    // The un-skip push only needs the DEBUG commit: it doesn't wait for the run-if commit's review, only for its
    // author to be done and not to disagree with you.
    const latest = this.latestAuthor(ANNOTATIONS_ITEM);
    const authorDone = latest !== undefined && succeeded(latest) && !this.s.needsUser.some((n) => n.job === latest.job && n.key.startsWith("disagrees:"));
    if (!authorDone && !SETTLED.includes(item.state)) return;
    const debug = this.debugCommit();
    if (!debug) {
      const author = this.authorJobs(ANNOTATIONS_ITEM).filter(succeeded).at(-1);
      const why = author ? this.rep<WriteAnnotationPatchesReport>(author).summary : `the item was ${item.state}`;
      if (!redone && !this.verifyPathPush(wt)) return;
      this.noteOnce(`No DEBUG commit removing flakiness skips (${why}): the work list comes from the folder's failures on central and a test-verify-path push.`);
      setStep("work list");
      return;
    }
    // Planned again for a DEBUG commit changed since (its author reworded the commits under it, say): the push carries
    // the commits it was planned with.
    const base = this.annotationsEpoch();
    const carried = Object.keys(this.s.pushes)
      // The pushes of its first plan only: unskip<epoch>, unskip<epoch>-<n>.
      .filter((id) => id === `unskip${base.replaceAll("@", "-")}` || new RegExp(`^unskip${base.replaceAll("@", "-")}-\\d{1,2}$`).test(id))
      .map((id) => this.view.byKey.get(`dry-run:${id}`)?.find(succeeded))
      .filter((d) => d !== undefined)
      .map((d) => this.out<DryRunResult>(d).commits);
    const same = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);
    const changed = carried.length > 0 && !carried.some((cs) => cs.some((c) => same(c, debug)));
    const e = `${base}${changed ? `@${debug.slice(0, 8)}` : ""}`;
    const told = item.redoneBecause ? ` The user redid this step saying: “${item.redoneBecause}”: the pushes follow that.` : "";
    const planned = this.planPushes(
      `plan:unskip${e}`,
      {
        // test-verify-path (bug 2086055): test-verify of every test under the path, in chunks sized to it; --rebuild applies
        // to a whole push, so it goes in one of its own.
        goal: `reproduce the failures hidden by the flakiness skip-ifs of ${this.s.folder} that the DEBUG commit removes, and find the folder's tests that fail test-verify: besides the push for the skip-ifs' failures, plan a separate push of \`-q "'test-verify-path"\` with ${this.s.folder} as its only path and no \`--rebuild\` (each test-verify-path task verifies every test under the path, the un-skipped ones too; it needs no \`--full\`).${told}`,
        failuresFile: dataPath(this.config, this.s.id, "annotations.json"),
        initialPushFile: dataPath(this.config, this.s.id, "no-initial-push.json"),
        // The DEBUG commit itself: its author may have made it on a branch of its own, not the worktree's.
        branch: debug,
        worktree: wt.path,
        base: this.config.baseRef,
        since: "",
      },
      { cwd: wt.path, files: [{ path: dataPath(this.config, this.s.id, "no-initial-push.json"), content: '{"note": "none: this is the un-skip push"}\n' }] },
      (i, count) => `unskip${e.replaceAll("@", "-")}${count === 1 ? "" : `-${i + 1}`}`,
      wt.path,
    );
    // The un-skip pushes of an earlier time (you redid it, or its DEBUG commit changed) not made yet: what this plan
    // makes replaces them, and a push of them that failed asks nothing anymore.
    const plan = this.view.byKey.get(`plan:unskip${e}`)?.[0];
    for (const id of Object.keys(this.s.pushes).filter((x) => x.startsWith("unskip"))) {
      const dry = this.view.byKey.get(`dry-run:${id}`)?.[0];
      if (!plan || !dry || dry.startedAt >= plan.startedAt || this.s.pushes[id].rev) continue;
      // Waiting for you, or approved and its push failed; not one being pushed.
      const pushing = this.view.byKey.get(`push:${id}`)?.some((j) => !j.end);
      if (this.s.pushes[id].declined === undefined && !pushing) this.event(this.ev("try-declined", { push: id, text: "replaced: the un-skip step was redone", by: "factory" }));
      for (const j of this.view.byKey.get(`push:${id}`) ?? []) this.clear(`failed:${j.job}`);
    }
    if (!planned) return;
    if (planned.made.every((id) => this.s.pushes[id]?.rev)) setStep("work list");
  }

  // item: the group whose author asked for it, which waits for your approval. ref: the branch it's planned for,
  // checked out for it whatever another job left checked out.
  private dryRun(push: PushId, args: string[], purpose: string, cwd: string, stack?: string, item?: ItemId, title?: string, ref?: string): DryRunResult | undefined {
    const r = this.want(`dry-run:${push}`, () => {
      // try.ts refuses a duplicate of a push still pending.
      const pending = Object.values(this.s.pushes)
        .filter((p) => p.id !== push && p.result === undefined && !p.declined)
        .flatMap((p) => {
          const d = this.view.byKey.get(`dry-run:${p.id}`)?.find(succeeded);
          return d ? [{ push: p.id, ...this.out<DryRunResult>(d) }] : [];
        })
        .map(({ push: id, tryTaskConfig, commits }) => ({ push: id, tryTaskConfig, commits }));
      const file = dataPath(this.config, this.s.id, `pending-${push}.json`);
      return this.cli("dry-run", "try.ts", ["dry-run", "--cwd", cwd, ...(ref ? ["--ref", ref] : []), "--pending", file, "--", ...args], {
        cwd,
        files: [{ path: file, content: JSON.stringify(pending) + "\n" }],
        purpose: { push, args, cwd, purpose, ...(title ? { title } : {}), ...(stack ? { stack } : {}), ...(item ? { item } : {}) },
        ...(item ? { item } : {}),
      });
    });
    return r && this.out<DryRunResult>(r);
  }

  // Plans pushes and dry-runs them. A push you declined stays out; the plan's others don't depend on it.
  // No un-skip push: one of test-verify-path tasks (bug 2086055) on the folder, so what fails test-verify there is known
  // before anything is fixed. Done once it's made, or declined.
  private verifyPathPush(wt: { path: string; branch: string }): boolean {
    this.givenPush();
    if (this.s.pushes[GIVEN_PUSH]?.rev) return true;
    const e = this.annotationsEpoch();
    const file = dataPath(this.config, this.s.id, "no-push-yet.json");
    const planned = this.planPushes(
      `plan:verifypath${e}`,
      {
        goal: `find the tests of ${this.s.folder} that fail test-verify, before anything is fixed: one push of \`-q "'test-verify-path"\` with ${this.s.folder} as its only path and no \`--rebuild\` (each test-verify-path task verifies every test under the path, in chunks sized to it; it needs no \`--full\`)`,
        failuresFile: file,
        initialPushFile: file,
        branch: wt.branch,
        worktree: wt.path,
        base: this.config.baseRef,
        since: "",
      },
      { cwd: wt.path, files: [{ path: file, content: '{"note": "none: this is the first push"}\n' }] },
      (i, count) => `verifypath${e.replaceAll("@", "-")}${count === 1 ? "" : `-${i + 1}`}`,
      wt.path,
    );
    return planned !== undefined && planned.made.every((id) => this.s.pushes[id]?.rev);
  }

  private planPushes(
    key: string,
    vars: Record<string, string>,
    opts: Parameters<Planner["wantAgent"]>[4],
    idOf: (i: number, count: number) => string,
    cwd: string,
    stack?: string,
    since?: PushId,
    onTop?: string, // what its branch is on top of, said in each push's purpose
  ): { ids: PushId[]; dry: DryRunResult[]; made: PushId[] } | undefined {
    const ids: PushId[] = [];
    const dry: DryRunResult[] = [];
    // A push you revise goes back to the agent that planned it, in its session, with what you wrote; what it returns
    // replaces that push and the plan's others still waiting for you (it returns those it keeps). Revisions of the same
    // round go together, each round once.
    const handled = new Set<PushId>();
    let revised: PushId[] | undefined;
    let replaced: PushId[] = [];
    const waiting = (id: PushId) => this.s.needsUser.some((n) => n.key === `approve-push:${id}`);
    // What the request says of its pushes (its constraints and platforms, as you gave or edited them) goes with the goal.
    const rules = [
      ...(Array.isArray(this.s.config.constraints) ? (this.s.config.constraints as unknown[]).filter((x): x is string => typeof x === "string") : []),
      ...(Array.isArray(this.s.config.platforms) && this.s.config.platforms.length ? [`Platforms: ${(this.s.config.platforms as unknown[]).join(", ")}.`] : []),
    ];
    if (rules.length) vars = { ...vars, goal: `${vars.goal} The request's rules, which every push follows: ${rules.join(" ")}` };
    let plan = this.wantAgent(key, "plan-pushes", "plan-try-pushes", vars, opts);
    for (let round = 0; ; round++) {
      if (!plan) return undefined;
      for (const id of replaced) if (waiting(id)) this.event(this.ev("try-declined", { push: id, text: "replaced by its planner's revision", by: "factory" }));
      const planned = this.rep<PlanTryPushesReport>(plan).pushes;
      const r = round;
      const these = planned.map((_, i) => (r === 0 ? idOf(i, planned.length) : `${idOf(0, 1)}-v${r}${planned.length === 1 ? "" : `-${i + 1}`}`));
      // Its rebuild count, when its arguments don't say it.
      const args = (push: PlanTryPushesReport["pushes"][number]) => (push.rebuild > 1 && !push.tryArgs.includes("--rebuild") ? [...push.tryArgs, "--rebuild", String(push.rebuild)] : push.tryArgs);
      const d = planned.map((push, i) => this.dryRun(these[i], args(push), onTop ? `${push.purpose} (on top of ${onTop})` : push.purpose, cwd, stack, opts?.item, push.title, vars.branch));
      if (d.some((x) => !x)) return undefined;
      // What you judge it by: the previous push's regressions, and what claims to fix each.
      const regressions = this.rep<PlanTryPushesReport>(plan).regressions;
      these.forEach((id, i) => {
        const p = this.s.pushes[id];
        if (!p || p.scope !== undefined || p.since !== undefined) return;
        const scope = planned[i].scope;
        if (scope || (since && regressions)) this.event({ type: "try-context", request: this.s.id, push: id, ...(since && regressions ? { since, regressions } : {}), ...(scope ? { scope } : {}) });
      });
      // What it replaces: its row says what you asked and what the planner answered.
      if (revised) for (const id of these) if (this.s.pushes[id] && !this.s.pushes[id].revises) this.event({ type: "try-context", request: this.s.id, push: id, revises: revised });
      ids.push(...these);
      dry.push(...(d as DryRunResult[]));
      // A query that selected nothing, or test-verify jobs no query named (try.ts unaskedVariants), goes back to its
      // planner before you see it, once: not after its own revision.
      these.forEach((id, i) => {
        const nothing = (d[i] as DryRunResult).warnings.filter((w) => w.includes(" selected nothing: ") || w.startsWith("Its queries selected nothing they name for test-verify's"));
        const again = (revised ?? []).some((x) => this.s.pushes[x]?.withdrawn);
        if (nothing.length && !again && waiting(id)) this.event(this.ev("try-declined", { push: id, text: `its dry run: ${nothing.join(" ")}`, replan: true, by: "factory" }));
      });
      const pending = ids.filter((p) => this.s.pushes[p]?.replan && !handled.has(p));
      if (pending.length === 0) break;
      // This round's revision, when it exists, keeps the pushes it was asked for; those revised since wait for the next.
      const asked = this.view.jobs.find((j) => j.purpose.key.startsWith(`${key}:revise:`) && j.purpose.pushes?.every((p) => pending.includes(p)))?.purpose.pushes;
      const revise = asked ?? pending;
      for (const p of revise) handled.add(p);
      revised = revise;
      replaced = ids.filter((id) => !revise.includes(id) && waiting(id));
      const prev = plan;
      const asks = revise.map((p) => `push ${p} (\`${this.s.pushes[p].command.join(" ")}\`): “${this.s.pushes[p].declined}”`).join("\n");
      const others = replaced.length ? ` The plan's other ${replaced.length === 1 ? "push" : "pushes"} still waiting for the user's approval: ${replaced.map((p) => `${p} (\`${this.s.pushes[p].command.join(" ")}\`)`).join(", ")}. What you return replaces ${replaced.length === 1 ? "it" : "them"} too: return again any that should stay as ${replaced.length === 1 ? "it is" : "they are"}.` : "";
      const message = `The user reviewed what you planned and wants it revised:\n${asks}\n\nDo exactly what they ask; a comment saying what's missing or wrong asks for it to be fixed.${vars.since}${others} Return the pushes that replace ${revise.length === 1 ? "that push" : "those pushes"}, or an empty list if they want none. Say in \`answer\` what you changed and why; if you can't do what they ask (a push only carries the commits of the branch it's made from), say so and why. End with the JSON report again.`;
      const k = `${key}:revise:${shortHash(revise).slice(0, 8)}`;
      plan = this.want(k, () => ({
        purpose: { key: k, what: "plan-pushes", pushes: revise },
        kind: "agent",
        name: "plan-try-pushes",
        cwd: prev.cwd,
        agent: { sessionId: prev.sessionId!, resume: true, message },
      }));
    }
    // The ones to make: not a duplicate of a pending push, not declined.
    const made = ids.filter((id, i) => dry[i].duplicateOf === undefined && this.s.pushes[id]?.declined === undefined);
    return { ids, dry, made };
  }

  // -------------------------------------------------------------------------
  // Try pushes, in any step: push once approved, watch, fetch the failed jobs' artifacts.

  private pushes(): void {
    // A dry run that failed before later pushes went ahead asks nothing anymore: it becomes a note.
    for (const n of this.s.needsUser) {
      const j = n.key.startsWith("failed:") ? this.jobById(n.job) : undefined;
      if (!j?.purpose.key.startsWith("dry-run:") || ![...this.view.pushedAt.values()].some((t) => t > j.startedAt)) continue;
      this.clear(n.key);
      this.note(`A try dry run failed, then later pushes went ahead: ${n.detail.slice(0, 300)}`);
    }
    for (const push of Object.values(this.s.pushes)) {
      const dry = this.view.byKey.get(`dry-run:${push.id}`)?.find(succeeded);
      if (!push.rev && !push.declined && dry && this.view.done.has(`approve-push:${push.id}`)) {
        const { args = [], cwd = this.config.firefoxRepo, stack } = dry.purpose;
        const commits = this.out<DryRunResult>(dry).commits;
        // A submitted group stays where its review is: the push is the stack's, not a step back for it.
        const items = stack ? (this.stackInfos.get(stack)?.patches.map((x) => x.item) ?? []).filter((i) => !this.submittedItem(i)) : [];
        // mach try commits on top of the branch and moves HEAD back after: not while moz-phab rewrites it.
        if (!this.view.byKey.has(`push:${push.id}`) && cwd === this.s.stacks[stack ?? ""]?.worktree && this.submitting(stack)) continue;
        // Its worktree removed meanwhile (one from before worktrees with a push waiting stayed): back from its kept branch
        // first, as it was, with no build.
        const removed = !this.view.byKey.get(`push:${push.id}`)?.some(succeeded) && removedWorktree(this.view, cwd);
        if (removed) {
          const removal = this.view.jobs.findLast((j) => isRemoval(j.purpose.key, removed) && succeeded(j))!;
          this.want(`wt-restore:${removed}:${removal.job}:v2`, () => ({ ...this.worktree(removed, {}, "none"), cli: { tool: "worktree.ts", args: ["create", removed, "--build", "none"] } }));
          continue;
        }
        const pushed = this.want(`push:${push.id}`, () =>
          this.cli("push", "try.ts", ["push", "--cwd", cwd, "--no-wait", "--expect-commits", commits.join(","), "--", ...args], {
            cwd,
            purpose: { push: push.id },
            startEvents: [...new Set(items)].map((item) => this.ev("item-state", { item, state: "in try" })),
          }),
        );
        if (!pushed) continue;
        const o = this.out<{ rev?: string; landoJobId?: number; dryRun?: boolean }>(pushed);
        if (o.landoJobId !== undefined && !o.rev) {
          // A push made again (you asked, its landing failed on Lando's side) is watched anew: its first one's watch is done.
          const first = this.view.byKey.get(`push:${push.id}`)!.find(succeeded)!;
          this.want(first.job === pushed.job ? `watch:${push.id}` : `watch:${push.id}:${pushed.job}`, () => this.watch(push.id, ["--lando", String(o.landoJobId)]));
        }
        continue;
      }
      if (push.rev && push.result === undefined) {
        this.want(`watch:${push.id}`, () => this.watch(push.id, [push.rev!]));
      }
    }
    for (const f of this.view.tryFailures) {
      if (f.retryId === undefined) continue;
      this.want(`artifacts:${f.taskId}:${f.retryId}`, () =>
        this.cli("artifacts", "artifacts.ts", ["fetch", f.taskId, "--run", String(f.retryId), "--into", `${artifactsDir(this.config)}/${f.taskId}`], { purpose: { push: f.push } }),
      );
    }
  }

  // With the test tasks its dry run asks for, so its progress counts those.
  private watch(push: PushId, target: string[]): JobPlan {
    const dry = this.view.byKey.get(`dry-run:${push}`)?.find(succeeded);
    const expect = dry && expectedTests(this.out<DryRunResult>(dry));
    const file = dataPath(this.config, this.s.id, `expect-${push}.json`);
    return this.cli("watch", "try.ts", ["watch", ...target, ...(expect ? ["--expect", file] : [])], {
      kind: "try-watch",
      purpose: { push },
      ...(expect ? { files: [{ path: file, content: JSON.stringify(expect) + "\n" }] } : {}),
    });
  }

  // Step 3 runs at whichever comes first, the push finishing or 2 h after it started, then again
  // when it finishes.
  // A push's runs carry the epoch of its final run once that started: the request coming back to "verify on try"
  // (with more fixes) doesn't triage its earlier pushes again; only your redo-step of that step does.
  private triageEpoch(push: PushId): string {
    const prefix = `try-table:${push}:final`;
    const redone = this.view.redoneAt.get("verify on try") ?? -Infinity;
    const byKey = new Map<string, JobRecord[]>();
    for (const j of this.jobsKeyed(prefix)) byKey.set(j.purpose.key, [...(byKey.get(j.purpose.key) ?? []), j]);
    const last = [...byKey.values()].flat().sort((a, b) => b.startedAt - a.startedAt)[0];
    return last && last.startedAt > redone ? last.purpose.key.slice(prefix.length) : this.stepEpoch("verify on try");
  }
  // Run names carry the step's epoch e, so a redone step runs again.
  private pushRuns(push: PushId, e: string): string[] {
    const p = this.s.pushes[push];
    if (!p?.rev) return [];
    const runs: string[] = [];
    const pushedAt = this.view.pushedAt.get(push);
    const earlyStarted = this.keyEnds(`:${push}:early${e}`);
    // Once half the test tasks asked for have finished (Treeherder's job count, before the watch knew them), or
    // after 2 h: a slow pool doesn't hold up what the others found.
    const done = p.progress?.tests ?? p.progress;
    const early = (done !== undefined && done.total > 0 && done.done * 2 >= done.total) || (pushedAt !== undefined && this.ctx.now - pushedAt >= EARLY_WORK_LIST_MS);
    if (earlyStarted || (p.result === undefined && early)) runs.push(`early${e}`);
    if (p.result) runs.push(`final${e}`);
    return runs;
  }

  // -------------------------------------------------------------------------
  // 3. Work list

  // The pushes you declined or asked to revise, with what you said, for a new planner: the planner of a revision
  // remembers them, a new one wouldn't.
  private answeredByUser(which: (p: PushView) => boolean): ({ push: PushId; purpose: string; command: string[] } & ({ declinedByTheUser: string } | { userAskedToRevise: string }))[] {
    return Object.values(this.s.pushes)
      .filter((p) => !p.rev && p.declined !== undefined && p.declined !== "discarded" && !p.withdrawn && which(p))
      .map((p) => ({ push: p.id, purpose: p.purpose, command: p.command, ...(p.replan ? { userAskedToRevise: p.declined! } : { declinedByTheUser: p.declined! }) }));
  }

  // The request as its authors get it: its text, and the constraints given since (a known cause, a bug to check
  // first), which its text doesn't have.
  private requestForAuthors(): string {
    const constraints = Array.isArray(this.s.config.constraints) ? (this.s.config.constraints as unknown[]).filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
    return constraints.length ? `${this.s.text.trim()}” Its constraints, which stand over what you find: ${constraints.map((c) => `“${c.trim()}`).join("”; ")}` : this.s.text.trim();
  }

  // The try push a burndown's text says to start from (its test-verify-path results, say: config signalPush): one of
  // its signal pushes, read as one it made, and no test-verify-path push of its own.
  private givenPush(): void {
    const rev = typeof this.s.config.signalPush === "string" ? this.s.config.signalPush.trim() : "";
    if (this.s.kind !== "burndown" || !rev || this.s.pushes[GIVEN_PUSH]) return;
    this.event(this.ev("try-planned", { push: GIVEN_PUSH, purpose: "The try push the request starts from: its failures of this folder's tests", title: "The try push you gave", command: [] }));
    this.event(this.ev("try-pushed", { push: GIVEN_PUSH, rev, url: `https://treeherder.mozilla.org/jobs?repo=try&revision=${rev}` }));
  }

  private signalPushes(): PushId[] {
    // A declined un-skip push gives no signal: the work list then comes from the folder's history.
    return Object.keys(this.s.pushes).filter((id) => (id === "initial" || id.startsWith("unskip") || id.startsWith("verifypath")) && this.s.pushes[id].declined === undefined);
  }

  private workList(): void {
    // The push's final run can still add items while the first ones are in their stacks. A burndown's starts with its
    // first signal: central's failures need no push, and each push is read once it's on try. Its pushes are for
    // what central has no data on, the skipped tests and test-verify.
    const first = this.s.kind === "burndown" && this.s.step === "first signal";
    if ((at(this.s.step) < at("work list") && !first) || at(this.s.step) > at("verify on try")) return;
    this.givenPush();
    const pushes = this.signalPushes().filter((id) => this.s.pushes[id].rev);
    const goal = this.s.text.trim() || "find the failures to fix";
    const e = this.stepEpoch("work list");
    let firstRunDone = false;
    this.workListPending = false;
    this.workListUnread = false;
    // A burndown's work list has the folder's failures on central too: its pushes only show what they ran.
    if (this.s.kind === "burndown") {
      const groups = this.groups("folder", `folder${e}`, this.s.folder ?? "");
      if (groups) {
        this.createItems(groups);
        firstRunDone = true;
      } else this.workListPending = this.workListUnread = true;
    }
    for (const push of pushes) {
      const rev = this.s.pushes[push].rev!;
      const runs = this.pushRuns(push, e);
      if (!runs.some((r) => r.startsWith("final"))) this.workListPending = true;
      if (!runs.length) this.workListUnread = true;
      for (const run of runs) {
        const groups = this.groups(push, run, rev);
        const table = this.want(`try-table:${push}:${run}`, () => this.cli("try-table", "failures.ts", ["try-table", rev], { purpose: { push } }));
        if (!groups || !table) {
          this.workListPending = this.workListUnread = true;
          continue;
        }
        this.createItems(groups);
        const t = this.out<TryTable>(table);
        if (t.unparsed.length > 0) {
          const triage = this.wantAgent(`triage:${push}:${run}`, "triage", "triage-try", { rev, goal, tableFile: outPath(this.config, table.job), logsDir: artifactsDir(this.config) }, { purpose: { push } });
          if (!triage) {
            this.workListPending = this.workListUnread = true;
            continue;
          }
          this.itemsFromTriage(this.rep<TriageTryReport>(triage), push, t.rows, push === GIVEN_PUSH);
        }
        firstRunDone = true;
      }
    }
    if (this.s.step === "work list" && firstRunDone) {
      // An early run that found nothing waits for the pushes to finish: their final runs may.
      if (Object.keys(this.s.items).length + this.newItems.size === 0) {
        if (this.workListPending) return;
        this.note("No failure to fix.");
        this.setStep("done");
      } else {
        this.setStep("investigate and fix");
      }
    }
  }

  // collect → cluster → merge-clusters (when there's anything to merge). Singles are never merged
  // (a generic message is no shared cause), so merge-clusters only sees the groups: an agent can't
  // drop a single.
  private groups(scope: string, run: string, target: string): FailureGroup[] | undefined {
    const collect = this.want(`collect:${scope}:${run}`, () => this.cli("collect", "failures.ts", ["collect", target]));
    if (!collect) return undefined;
    if (this.out<CollectedFailure[]>(collect).length === 0) return [];
    const cluster = this.want(`cluster:${scope}:${run}`, () => this.cli("cluster", "failures.ts", ["cluster", outPath(this.config, collect.job)]));
    if (!cluster) return undefined;
    // Failures the request says not to fix (its config's ignoreFailures) make no group: clusters share one message. Nor
    // do the tests it leaves out (excludePaths): a group keeps its other tests.
    const kept = (g: ClusterGroup) => !this.ignoredFailure(g.message);
    // A burndown's pushes may run other folders too (the one it was given, for several requests): only its folder's
    // tests are its own. Of the push it was given, only those with no item yet: what it showed may have come by message.
    const folder = this.s.kind === "burndown" && scope !== "folder" && this.s.folder ? this.s.folder.replace(/\/+$/, "") : undefined;
    const known = scope === GIVEN_PUSH ? this.knownTests() : undefined;
    const inScope = (g: ClusterGroup): ClusterGroup[] => {
      const tests = g.tests.filter((t) => !this.excludedTest(t) && (folder === undefined || t.startsWith(`${folder}/`)) && !known?.has(t));
      return tests.length ? [{ ...g, tests }] : [];
    };
    const out = this.out<{ groups: ClusterGroup[]; singles: ClusterGroup[] }>(cluster);
    const groups = out.groups.filter(kept).flatMap(inScope);
    const singles = out.singles.filter(kept).flatMap(inScope);
    const strip = ({ key: _, ...g }: ClusterGroup): FailureGroup => g;
    // A single's test that already has an item or is in a group is investigated there. Earlier
    // versions also sent singles to merge-clusters, which folded some into groups.
    const withSingles = (gs: FailureGroup[]) => {
      const covered = new Set([...this.knownTests(), ...gs.flatMap((g) => g.tests)]);
      return [...gs, ...singles.filter((g) => !g.tests.some((t) => covered.has(t))).map(strip)];
    };
    if (groups.length <= 1) return withSingles(groups.map(strip));
    const clustersFile = dataPath(this.config, this.s.id, `clusters-${scope}-${run}.json`);
    // Its clusters file written only when it starts: every pass would make it again.
    const mergeKey = `merge:${scope}:${run}`;
    const merge = this.want(mergeKey, () => this.agent("merge", "merge-clusters", { clustersFile, logsDir: artifactsDir(this.config), request: this.s.text.trim() }, { files: [{ path: clustersFile, content: JSON.stringify({ groups }, null, 2) + "\n" }], key: mergeKey }));
    if (!merge) return undefined;
    // By its key, or its message, which agents copy as often.
    const byKey = new Map(groups.flatMap((g) => [[g.message, g] as const, [g.key, g] as const]));
    const merged = this.rep<MergeClustersReport>(merge).groups.map((g) => {
      // Where it failed comes from the clusters it merges, never from the agent: one gave every group the folder's
      // configs, and cluster keys that matched none. Those then come from the clusters of its tests.
      const named = g.from.map((k) => byKey.get(k)).filter((x) => x !== undefined);
      const sharing = groups.filter((x) => x.tests.some((t) => g.tests.includes(t)));
      const alike = sharing.filter((x) => similarMessages(x.message, g.message));
      const sources = named.length ? named : alike.length ? alike : sharing;
      const rates = sources.map((x) => x.ratePerWeek).filter((x) => x !== undefined);
      const taskIds = [...new Set(sources.flatMap((x) => x.taskIds ?? []))];
      return {
        message: g.message,
        tests: g.tests,
        configs: [...new Set(sources.flatMap((x) => x.configs))].sort(),
        ...(rates.length ? { ratePerWeek: Math.round(rates.reduce((a, b) => a + b, 0) * 10) / 10 } : {}),
        ...(taskIds.length ? { taskIds } : {}),
      };
    });
    // The tests it left out stay in their clusters, each in its first one.
    const placed = new Set(merged.flatMap((g) => g.tests));
    const left = groups.flatMap((g) => {
      const tests = g.tests.filter((t) => !placed.has(t));
      for (const t of tests) placed.add(t);
      return tests.length ? [strip({ ...g, tests })] : [];
    });
    return withSingles([...merged, ...left]);
  }

  // Whether the request says not to fix a failure with that message.
  private ignoredFailure(message: string): boolean {
    const phrases = Array.isArray(this.s.config.ignoreFailures) ? (this.s.config.ignoreFailures as unknown[]).filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
    if (!phrases.length) return false;
    const norm = (x: string) => x.toLowerCase().replace(/\s+/g, " ").trim();
    return phrases.some((p) => norm(message).includes(norm(p)));
  }

  // Whether the request leaves that test out (its config's excludePaths: a test, or a folder's tests).
  private excludedPaths?: string[];
  private excludedTest(test: string): boolean {
    const paths = (this.excludedPaths ??= Array.isArray(this.s.config.excludePaths) ? (this.s.config.excludePaths as unknown[]).filter((x): x is string => typeof x === "string" && x.trim() !== "") : []);
    return paths.some((p) => {
      const path = p.trim().replace(/\/+$/, "");
      return test === path || test.startsWith(`${path}/`);
    });
  }

  // Items made before the request said not to fix their failure or left their tests out (an edit-config since), no
  // author run yet: closed.
  private ignoredItems(): Set<ItemId> {
    const closed = new Set<ItemId>();
    for (const i of Object.values(this.s.items)) {
      if (TERMINAL.includes(i.state) || this.authorJobs(i.id).length > 0) continue;
      const excluded = i.group.tests.length > 0 && i.group.tests.every((t) => this.excludedTest(t));
      if (!excluded && !this.ignoredFailure(i.group.message)) continue;
      this.setItem(i.id, "left as-is", excluded ? "The request leaves its tests out" : "The request says not to fix this failure");
      // What it asked you (someone else may be fixing it, say) goes with it.
      for (const n of this.s.needsUser) if (n.item === i.id) this.clear(n.key);
      closed.add(i.id);
    }
    return closed;
  }

  private knownTests(): Set<string> {
    return new Set([...Object.values(this.s.items).flatMap((i) => i.group.tests), ...[...this.newItems.values()].flatMap((g) => g.tests)]);
  }

  // A later run finds the groups of the earlier ones again, possibly with more tests: a group is
  // known when one of its tests already has an item with its message. Not the message alone:
  // singles of different tests share generic messages such as "Test timed out". A merged group's messages are
  // " | "-separated.
  // A test another request has a work item for is that request's: none here, a note says where it is.
  private elsewhere(test: string): boolean {
    const other = this.ctx.testElsewhere?.(test, this.s.id);
    if (other) this.noteOnce(`${test} failed here too, but ${other} has a work item for it: left to that request.`);
    return other !== undefined;
  }

  // notElsewhere: not those of a test another request has (what authors came across).
  private createItems(groups: FailureGroup[], notElsewhere = false): void {
    const known = this.knownGroups();
    for (const group of groups) {
      if (group.tests.length === 0 || group.tests.some((t) => known.get(t)?.some((g) => hasMessage(g.message, group.message)))) continue;
      if (notElsewhere && this.elsewhere(group.tests[0])) continue;
      this.createItem(group);
    }
  }

  // The groups of the items, those made this pass included, by test.
  private knownByTest?: Map<string, FailureGroup[]>;
  private knownGroups(): Map<string, FailureGroup[]> {
    if (!this.knownByTest) {
      this.knownByTest = new Map();
      for (const g of [...Object.values(this.s.items).map((i) => i.group), ...this.newItems.values()]) this.knowGroup(g);
    }
    return this.knownByTest;
  }
  private knowGroup(g: FailureGroup): void {
    for (const t of new Set(g.tests)) {
      const list = this.knownByTest!.get(t);
      if (list) list.push(g);
      else this.knownByTest!.set(t, [g]);
    }
  }
  private addNewItem(id: ItemId, group: FailureGroup): void {
    this.newItems.set(id, group);
    if (this.knownByTest) this.knowGroup(group);
  }

  // Named by its test, or by its title for one that isn't a test failure.
  private createItem(group: FailureGroup): void {
    const name = group.task === undefined && group.tests.length ? basename(group.tests[0]).replace(/\.[^.]*$/, "") : group.message;
    const base = `i-${slug(name) || "failure"}`;
    let id = base;
    for (let n = 2; this.s.items[id] || this.newItems.has(id); n++) id = `${base}-${n}`;
    this.addNewItem(id, group);
    this.event(this.ev("item-created", { item: id, folder: group.tests.length ? folderOf(group.tests[0]) : (this.s.folder ?? ""), group }));
  }

  // Work items you added from a plan (add-item), each made once.
  private unmadeItems(): NonNullable<RequestState["askedItems"]> {
    const made = [...Object.values(this.s.items).map((i) => i.group), ...this.newItems.values()];
    return (this.s.askedItems ?? []).filter((a) => !made.some((g) => g.task === a.task && g.message === a.title));
  }

  private askedItems(): void {
    let created = false;
    for (const a of this.unmadeItems()) {
      const group: FailureGroup = { message: a.title, tests: a.tests, configs: [], task: a.task };
      this.createItem(group);
      created = true;
    }
    // Once on Phabricator, the request stays where it is: their patches go on top of the stack (newPatches).
    const submitted = Object.values(this.s.patches).some((p) => p.revision !== undefined);
    if (created && !submitted && at(this.s.step) > at("investigate and fix")) this.setStep("investigate and fix");
  }

  // New and unexplained failures become work items; the rest is noted by the triage handler.
  // Failures already on central are only noted, unless you asked for them to be fixed too: a group each, from the
  // triage of any of its pushes, and the request goes back to fixing (the stack, its push and its submission
  // follow as before).
  private askedTests(): void {
    if (!this.s.askedTests?.length || this.s.step === "done") return;
    const same = (a: string, b: string) => a.endsWith(b) || b.endsWith(a);
    const askedAt = (t: string) => Object.entries(this.s.askedTestsWhen ?? {}).find(([k]) => same(k, t))?.[1];
    const fresh = [...this.newItems.values()].flatMap((g) => g.tests);
    // Answered by an item still open, or made or closed since you asked (closed by you while it was being reopened:
    // its worktree's restore failed), from asks before their times were kept by any.
    const reopenKey = (i: ItemView, t: string) => `author:${i.id}${this.itemEpoch(i.id)}:continue:asked-${shortHash([askedAt(t) ?? ""]).slice(0, 6)}`;
    // Reopened for it, but its author not resumed yet: its worktree's build was held at the build cap, which made it
    // "waiting for a build slot". Still to reopen.
    const reopening = (i: ItemView, t: string) => i.state === "waiting for a build slot" && !this.view.byKey.get(reopenKey(i, t))?.length && this.authorJobs(i.id).some(succeeded);
    const pending = this.s.askedTests.filter((t) => {
      if (fresh.some((k) => same(k, t))) return false;
      const at = askedAt(t);
      return !Object.values(this.s.items).some((i) => i.group.tests.some((k) => same(k, t)) && !reopening(i, t) && (at === undefined || !TERMINAL.includes(i.state) || (i.createdAt ?? "") >= at || (i.stateAt ?? "") >= at));
    });
    let changed = false;
    const created = new Set<string>();
    for (const t of pending) {
      const why = this.s.askedTestsWhy?.[t] ?? "You asked for it to be fixed";
      // A closed item of that test whose author worked on it (left as-is, covered by another fix, closed by you) is
      // reopened: its author goes on from what it knows, its worktree restored first.
      const closed = Object.values(this.s.items)
        .filter((i) => i.group.tests.some((k) => same(k, t)) && (i.state === "left as-is" || i.state === "handed back" || reopening(i, t)) && this.authorJobs(i.id).some(succeeded))
        .at(-1);
      if (closed) {
        const key = reopenKey(closed, t);
        // Reopened for this ask already, and closed again since (its author's answer, a later message, or by you while
        // its author still runs): it stays so.
        if (this.view.byKey.get(key)?.length) continue;
        changed = true;
        this.resumeAuthor(
          closed.id,
          key,
          "continue",
          `The user asks for ${t} to be fixed again, and reopens this item for it (it was closed: ${closed.detail ?? closed.state}). Why:\n${why}\n\nWork on it from where you stopped, then end with the JSON report again.`,
        );
        continue;
      }
      if (created.has(t)) continue;
      created.add(t);
      changed = true;
      // What a triage of the factory's pushes found for it, else (a push of yours showed it) why you asked.
      const cells = this.view.jobs.filter((x) => x.name === "triage-try" && succeeded(x)).flatMap((j) => this.rep<TriageTryReport>(j).cells.filter((c) => c.test && same(c.test, t)));
      const c = cells.at(-1);
      this.createItem(c ? { message: c.evidence.slice(0, 300), tests: [c.test!], configs: c.config ? [c.config] : [], ...(c.taskId ? { taskIds: [c.taskId] } : {}) } : { message: why.slice(0, 300), tests: [t], configs: [] });
    }
    // Once on Phabricator, the request stays where it is: their patches go on top of the stack (newPatches).
    const submitted = Object.values(this.s.patches).some((p) => p.revision !== undefined);
    if (changed && !submitted && at(this.s.step) > at("investigate and fix")) this.setStep("investigate and fix");
  }


  // A patch needing another (a hard dependency) whose item closed without it landing (left as-is: fixed elsewhere,
  // say), its commit dropped: what its fix took from that one is gone. Its author is told, once, and makes it stand
  // alone (its next report's landsAfter drops the dependency) or says why it doesn't need it.
  private depsDropped(): void {
    for (const p of Object.values(this.s.patches)) {
      const item = p.item === undefined ? undefined : this.s.items[p.item];
      if (!item || TERMINAL.includes(item.state) || droppedPatch(this.s, p)) continue;
      for (const d of p.deps.filter((x) => x.kind === "hard")) {
        const needed = this.s.patches[d.needs];
        const of = needed?.item === undefined ? undefined : this.s.items[needed.item];
        if (!needed || !of || of.id === item.id || !TERMINAL.includes(of.state) || of.state === "landed" || this.s.landedAt[needed.id]) continue;
        this.resumeAuthor(
          item.id,
          `author:${item.id}${this.itemEpoch(item.id)}:dep-dropped:${needed.id}`,
          "dep",
          `Your fix needs ${needed.title.replace(/,\s*r[=?].*$/, "")} (${needed.sha.slice(0, 12)}): ${d.reason}\nThat commit left the stack: its item is ${of.state}${of.detail ? ` (${of.detail})` : ""}. What your fix took from it is gone. Make your fix stand without it, bringing what it needs from it into your own commits (and dropping it from landsAfter), or say why it doesn't need it anymore. Then end with the JSON report again.`,
        );
      }
    }
  }

  // Tests you asked to fix once the request was done reopen it: on to landing when it has patches on Phabricator (the
  // new ones go on top of its stack), otherwise back to fixing.
  private reopenForAskedTests(): void {
    const { askedTestsAt, finishedAt } = this.s;
    if (this.s.step !== "done" || !askedTestsAt || !finishedAt || askedTestsAt <= finishedAt) return;
    // Those without an item yet, or with one not fixed yet.
    const items = Object.values(this.s.items);
    const pending = (t: string) => !items.some((i) => SETTLED.includes(i.state) && i.group.tests.some((k) => k.endsWith(t) || t.endsWith(k)));
    if (!this.s.askedTests!.some(pending)) return;
    this.setStep(Object.values(this.s.patches).some((p) => p.revision !== undefined) ? "landing" : "investigate and fix");
  }

  // Failures of other tests an author came across that the request covers: work items of their own, the request going
  // back to fixing, as for those you ask about.
  private reportedFailures(): void {
    if (this.s.step === "done" || at(this.s.step) < at("investigate and fix")) return;
    // Known by their test and message, as the work list's: a test of a cluster can fail otherwise too.
    const before = this.newItems.size;
    // Not those of an item moved to another request: its report went with it, and that request makes them its own.
    // Nor one of a test that failed only intermittently in the request's pushes (intermittent): it happened to fail.
    const rows = this.latestTryRows();
    for (const j of this.jobsOf("author").filter((x) => succeeded(x) && x.name === "investigate-and-fix" && !(x.item && this.s.movedTo?.[x.item]))) {
      const failures = (this.rep<InvestigateReport>(j).otherFailures ?? []).filter((f) => {
        if (!this.intermittent(f.test, rows)) return true;
        this.noteOnce(`${f.test}, reported by the author of ${j.item ?? "an item"}, failed only intermittently in this request's pushes (each failing job passed on rerun): not this request's to fix.`);
        return false;
      });
      this.createItems(failures.map((f) => ({ message: f.message.slice(0, 300), tests: [f.test], configs: f.configs })), true);
    }

    const created = this.newItems.size > before;
    const submitted = Object.values(this.s.patches).some((p) => p.revision !== undefined);
    if (created && !submitted && at(this.s.step) > at("investigate and fix")) this.setStep("investigate and fix");
  }

  // A test try found failing that no patch reaches gets a work item; one failing on central too as well, in a burndown
  // for its folder's tests (burning that flakiness down is what the request is for), and in a request whose text asks
  // for those (config fixCentralFailures): what fails under what its push's commits change (strace, a slower disk),
  // rarely on central, is what it's for. Not a test with an item already (one you handed back stays handed back).
  // Of a push given for several folders, only this one's tests.
  // A test failing only in some of its runs in a push of the request's own (its every failing job passed on rerun) is
  // intermittent: a work item only in a flakiness burndown, burning those down being what it's for. Elsewhere it's
  // noted: it happened to fail there, nothing the request's patches or commits made fail.
  private intermittent(test: string, rows: readonly TryRow[]): boolean {
    let byTest = failingRows.get(rows);
    if (!byTest) {
      failingRows.set(rows, (byTest = new Map()));
      for (const r of rows) if (r.result === "fail") byTest.set(r.test, [...(byTest.get(r.test) ?? []), r]);
    }
    const failed = byTest.get(test) ?? [];
    return this.s.kind !== "burndown" && failed.length > 0 && failed.every((r) => r.passedOnRerun);
  }

  // Every push's rows, as its latest read of try found them.
  private latestRows?: readonly TryRow[];
  private latestTryRows(): readonly TryRow[] {
    if (this.latestRows) return this.latestRows;
    const latest = new Map<string, JobRecord>();
    for (const j of this.jobsOf("try-table")) if (j.purpose.push !== undefined && succeeded(j)) latest.set(j.purpose.push, j);
    return (this.latestRows = Object.freeze([...latest.values()].flatMap((j) => this.out<TryTable>(j).rows)));
  }

  private itemsFromTriage(report: TriageTryReport, push: PushId, rows: TryRow[], onlyOurs = false): void {
    const tests = this.knownTests();
    const ours = (test: string) => this.s.kind === "burndown" && this.s.folder !== undefined && test.startsWith(`${this.s.folder}/`);
    const centralToo = (test: string) => ours(test) || (this.s.kind !== "burndown" && this.s.config.fixCentralFailures === true);
    // Tests failing in the same code (its cause) make one work item: one fix, rather than one per test, each its own.
    const groups = new Map<string, FailureGroup>();
    for (const c of report.cells) {
      if (!(c.verdict === "still failing" || (c.verdict === "pre-existing" && c.test && centralToo(c.test))) || c.patch || !c.test || tests.has(c.test)) continue;
      if (onlyOurs && !ours(c.test)) continue;
      tests.add(c.test);
      if (this.intermittent(c.test, rows)) {
        this.noteOnce(`${c.test} failed on push ${push}, then passed on rerun: an intermittent failure, not this request's to fix.`);
        continue;
      }
      if (this.elsewhere(c.test)) continue;
      const key = c.cause?.trim() ? `cause:${c.cause.trim()}` : `test:${c.test}`;
      const g = groups.get(key);
      if (!g) groups.set(key, { message: c.evidence.slice(0, 300), tests: [c.test], configs: c.config ? [c.config] : [], ...(c.taskId ? { taskIds: [c.taskId] } : {}), foundOn: push });
      else {
        g.tests.push(c.test);
        if (c.config && !g.configs.includes(c.config)) g.configs.push(c.config);
        if (c.taskId) g.taskIds = [...(g.taskIds ?? []), c.taskId];
      }
    }
    for (const g of groups.values()) this.createItem(g);
  }

  // -------------------------------------------------------------------------
  // 4. Investigate and fix, per item

  // Memoized for the pass: the view doesn't change during one.
  private readonly authorJobsMemo = new Map<ItemId, JobRecord[]>();
  authorJobs(item: ItemId): JobRecord[] {
    let jobs = this.authorJobsMemo.get(item);
    if (!jobs) this.authorJobsMemo.set(item, (jobs = this.jobsKeyed(`author:${item}${itemEpochOf(this.view, item)}:`).filter((j) => j.purpose.what === "author")));
    return jobs;
  }

  latestAuthor(item: ItemId): JobRecord | undefined {
    return this.authorJobs(item).at(-1);
  }

  // The author's latest successful report, with the commits it hands over.
  // A run's commits: its fix's, a fix you took without a reproduction included.
  private jobCommits(j: JobRecord): string[] {
    return commitsOf(j.name, this.rep(j));
  }

  // A "left as-is" that keeps its commits (try failures that aren't its patch's) hands over nothing new: its fix is
  // the run's before.
  private authorReport(item: ItemId): { job: JobRecord; commits: string[] } | undefined {
    const kept = (j: JobRecord) => j.name === "investigate-and-fix" && ((r) => r.state === "left as-is" && r.commits.length > 0)(this.rep<InvestigateReport>(j));
    const runs = this.authorJobs(item).filter(succeeded);
    const ok = WITH_PATCHES.includes(this.s.items[item]?.state) ? runs.findLast((j) => !kept(j)) : runs.at(-1);
    return ok && { job: ok, commits: this.jobCommits(ok) };
  }

  // Round limits count from the author's latest fresh start, address-review run or continue from you:
  // review comments and your message begin a new conversation with the critical reviewer.
  private roundsSinceStart(item: ItemId, reason: string): number {
    const jobs = this.authorJobs(item);
    // A new start, or a run you started (your message, your comments): its rounds start again.
    const start = jobs.findLastIndex((j) => ["initial", "start", "continue", "comment", "stack comments"].includes(j.purpose.reason ?? "") || j.name === "address-review");
    return jobs.slice(start + 1).filter((j) => j.purpose.reason === reason).length;
  }

  // Whether an interdiff against what Phabricator has holds anything worth a resubmit: code, or a first line that
  // changed other than by reviewers Phabricator already has (one added there by hand). A change to the rest of the
  // commit message alone isn't, it goes with the next resubmit: unless it's what was asked of its author (answered: an
  // answer to your comment or a review), which Phabricator's summary shows.
  private unsent(p: PatchView, diff: string, answered: boolean): boolean {
    if (!diff.trim()) return false;
    const files = diff.split(/^(?=diff --git )/m).filter((f) => f.trim());
    if (files.length !== 1 || !files[0].startsWith("diff --git a/COMMIT_MSG ")) return true;
    // The first line is the hunk's first line, unchanged or not: COMMIT_MSG hunks start at line 1 for it.
    const hunks = files[0].split(/^(?=@@ )/m).slice(1);
    const first = hunks.find((h) => /^@@ -1(,\d+)? \+1(,\d+)? @@/.test(h));
    const lines = first?.split("\n").slice(1) ?? [];
    const old = lines.find((l) => l.startsWith("-") || l.startsWith(" "));
    const neu = lines.find((l) => l.startsWith("+") || l.startsWith(" "));
    const title = new Set([old, neu].filter((l) => l !== undefined && !l.startsWith(" ")));
    if (answered && hunks.some((h) => h.split("\n").slice(1).some((l) => /^[-+]/.test(l) && !title.has(l)))) return true;
    if (!old || !neu || old.slice(1) === neu.slice(1)) return false;
    const reviewers = (l: string) => /,?\s*r=(\S+?)\.?$/.exec(l)?.[1].split(",").filter(Boolean);
    const strip = (l: string) => l.slice(1).replace(/,?\s*r=\S+$/, "");
    if (strip(old) !== strip(neu)) return true;
    const onPhab = new Set((p.review?.reviewers ?? []).map((r) => r.name));
    return !(reviewers(neu) ?? []).every((r) => onPhab.has(r));
  }

  // Whether its author's latest commit for it answers something asked since Phabricator got its version: your comment or
  // message, a review's comments.
  private answeredSinceSent(p: PatchView): boolean {
    const author = p.item ? this.authorReport(p.item) : undefined;
    if (!author) return false;
    const sent = this.s.patchSent[p.id]?.at(-1)?.t ?? p.submittedAt;
    const j = author.job;
    return sent !== undefined && j.startedAt > Date.parse(sent) && (j.name === "address-review" || (j.purpose.reason !== undefined && CHANGES_AFTER_SUBMIT.includes(j.purpose.reason)));
  }

  // Your messages to a running author that ended before its next tool call (inbox.ts): its session, resumed with
  // them. Those to the runs before the last such resume went with it.
  private undeliveredMessages(): void {
    const jobOf = (m: { job: JobId }) => this.jobById(m.job);
    for (const item of new Set(this.s.agentMessages.flatMap((m) => (m.item === undefined ? [] : [m.item])))) {
      const last = this.view.jobs.findLast((j) => j.item === item && j.purpose.key.includes(":message:"));
      const pending = this.s.agentMessages.filter((m) => m.item === item && !m.delivered && jobOf(m)?.end && (!last || jobOf(m)!.startedAt >= last.startedAt));
      if (!pending.length) continue;
      const one = pending.length === 1;
      this.resumeAuthor(
        item,
        `author:${item}${this.itemEpoch(item)}:message:${pending[0].msg}`,
        "continue",
        `${one ? "A message" : "Messages"} from ${pending.every((m) => m.from === "factory") ? "the factory (not the user)" : pending.some((m) => m.from === "factory") ? "the user and the factory" : "the user"}, sent while you were working, that reached you only as your run ended, or not at all:\n${pending.map((m) => (m.from === "factory" && pending.some((x) => !x.from) ? `From the factory: ${m.text}` : m.text)).join("\n\n")}\n\nDo what ${one ? "it says" : "they say"}, amending your commit if your fix changes, then end with the JSON report again. If you think ${one ? "it is" : "they are"} wrong, don't do it: leave your commits as they are and say why in \`disagreement\`.`,
      );
    }
  }

  // The build an item's worktree has: the one its author last asked for (needs a build), else an artifact build.
  private itemBuild(item: ItemId): WorktreeBuild {
    const asked = this.authorJobs(item).filter(succeeded).map((j) => this.rep<InvestigateReport>(j)).findLast((r) => r.state === "needs a build" && r.build);
    return asked?.build === "debug" ? "full" : asked?.build === "opt" ? "opt" : "artifact";
  }

  // Its author needs a build compiled locally: its worktree is freed, then comes back, at the same path, on a tree with
  // that build, and its author is resumed.
  private switchBuild(item: ItemView, author: JobRecord, build: "opt" | "debug"): void {
    const session = this.authorJobs(item.id).filter((j) => j.purpose.reason === "initial" || j.purpose.reason === "start").at(-1)!;
    const name = basename(session.cwd);
    const key = `remove:${name}:for:${author.job}`;
    if (!this.view.byKey.has(key) && !removedWorktree(this.view, session.cwd)) {
      this.want(key, () => this.cli("remove", "worktree.ts", ["remove", name], { cwd: this.config.firefoxRepo, item: item.id, purpose: { item: item.id } }));
      return;
    }
    if (!this.want(key)) return;
    const restore = this.jobsKeyed(`wt-restore:${name}:`).findLast((j) => succeeded(j));
    const failed = restore && this.out<{ buildFailed?: string }>(restore).buildFailed;
    const message = failed
      ? `Your worktree, at the same path, is now on a tree for a ${build} build compiled locally, but that build failed (${failed}): your commits may be what doesn't compile. Run \`./mach build\` to see the errors, fix them (amend the commit that has them), and build again. Then carry on from where you stopped, and end with the JSON report.`
      : `Your worktree, at the same path, now has a ${build} build compiled locally (\`./mach build\` rebuilds what you change). Carry on from where you stopped, then end with the JSON report.`;
    this.resumeAuthor(item.id, `author:${item.id}${this.itemEpoch(item.id)}:build:${author.job}`, "build", message);
  }

  // Whether the item's worktree was removed: then it's brought back (on its kept branch), a place in the pool permitting.
  private restoreWorktree(item: ItemId): boolean {
    const session = this.authorJobs(item).filter((j) => j.purpose.reason === "initial" || j.purpose.reason === "start").at(-1);
    const removed = session && removedWorktree(this.view, session.cwd);
    if (!removed) return false;
    // One restore of it at a time (a retry of an earlier one may still run).
    if (this.jobs.running.some((j) => j.purpose.key.startsWith(`wt-restore:${removed}:`))) return true;
    const removal = this.view.jobs.findLast((j) => isRemoval(j.purpose.key, removed) && succeeded(j))!;
    const build = this.itemBuild(item);
    if (!this.view.byKey.has(`wt-restore:${removed}:${removal.job}:v3`) && this.ctx.claimWorktree && !this.ctx.claimWorktree(`wt-restore:${removed}`, build)) return true;
    // On its kept branch, as it was: no --base; with the build its author asked for, if any.
    // A compiled build that fails still gives it its tree: its author's commits may be what doesn't compile (switchBuild).
    const keep = build === "opt" || build === "full" ? ["--keep-failed-build"] : [];
    // v3: a failed compiled build gives the tree (v2's failed restores are made again that way).
    this.want(`wt-restore:${removed}:${removal.job}:v3`, () => ({ ...this.worktree(removed, { item }, build), cli: { tool: "worktree.ts", args: ["create", removed, "--build", build, "--notes", itemDir(this.config.stateDir, this.s.id, item), ...keep] } }));
    return true;
  }

  // resolve-conflict found the conflicting commit's change already made, on the base or by an earlier patch of the
  // stack: the cherry-pick left in progress goes, and its author keeps only what isn't covered yet, or ends with
  // nothing left ("left as-is"). The stack is assembled again with what it returns.
  private covered(res: JobRecord, r: ResolveConflictReport, sha: string, item: ItemId, wt: string, stack: string): void {
    if (!this.want(`abort:${res.job}:v2`, () => this.cli("abort", "sh", ["-c", ABORT_CHERRY_PICK], { cwd: wt, purpose: { stack } }))) return;
    this.resumeAuthor(
      item,
      `author:${item}${this.itemEpoch(item)}:covered:${res.job}`,
      "covered",
      `Assembling the stack, your commit ${sha.slice(0, 12)} conflicted with a change that already does what it does: ${r.explanation}\n\nThat commit is in this repository (\`git show\` it). Rebase your commits on top of it and keep only what it doesn't already do (each part you keep has to be needed on its own). If nothing is left, drop your commits and report "left as-is", with that commit's sha in \`coveredBy\`. Then end with the JSON report again.`,
    );
  }

  resumeAuthor(item: ItemId, key: string, reason: string, message: string, state: ItemState = "investigating"): JobRecord | undefined {
    if (this.view.byKey.has(key)) return this.want(key);
    // One you stopped waits for your Retry or Continue, which take down that ⚑.
    if (this.s.needsUser.some((n) => n.key.startsWith("stopped:") && n.item === item)) return undefined;
    // A removed worktree comes back first.
    if (this.restoreWorktree(item)) return undefined;
    // Its own commit has no Differential Revision line (the stack's has): without the revision it can't read the reviews.
    const revs = Object.values(this.s.patches).filter((p) => p.item === item && p.revision !== undefined);
    if (revs.length) {
      const list = revs.map((p) => `D${p.revision} (https://phabricator.services.mozilla.com/D${p.revision})`).join(", ");
      message = `Your patch is on Phabricator as ${list}: read its reviews with the read-phabricator-comments skill. Your own commit doesn't carry its Differential Revision line; the factory keeps it in the stack.\n\n${message}`;
    }
    const plan = resumeAuthorPlan(this.s, this.view, item, reason, { message }, state);
    return plan === "busy" || plan === undefined ? undefined : this.want(key, () => plan);
  }

  // One group per test: its first failure usually causes the others. A group whose author hasn't started joins the
  // first open group of its test; if that one's author started, it's told about the new failures once its run ends.
  // A first group already in the stack keeps it waiting for that fix (item()).
  private mergeSameTest(): void {
    const started = (i: ItemView) => this.authorJobs(i.id).length > 0 || i.id === ANNOTATIONS_ITEM;
    // Some groups name their test by file name alone: the full path another group gives it.
    const paths = new Map(Object.values(this.s.items).flatMap((i) => i.group.tests.filter((t) => t.includes("/")).map((t) => [basename(t), t] as const)));
    const testOf = (i: ItemView) => (i.group.tests[0].includes("/") ? i.group.tests[0] : (paths.get(i.group.tests[0]) ?? i.group.tests[0]));
    const into = new Map<string, ItemView>();
    // A work item that isn't a test failure is one of its own, whatever tests it names.
    for (const i of Object.values(this.s.items)) {
      if (TERMINAL.includes(i.state) || i.group.task !== undefined) continue;
      const test = testOf(i);
      const first = into.get(test);
      if (!first) {
        into.set(test, i);
        continue;
      }
      if (started(i) || STACKED.includes(first.state)) continue;
      this.merge(i, first, started(first), `merged into ${basename(test)}'s first item`);
    }
    // A group only waiting for its DEBUG commits to go to try, when another group of its test has a fix: that fix may
    // well cover it, and its author checks.
    for (const i of Object.values(this.s.items)) {
      if (i.state !== "waiting for a try repro" || i.id === ANNOTATIONS_ITEM || i.group.task !== undefined) continue;
      const fixed = Object.values(this.s.items).find((x) => x.id !== i.id && x.group.task === undefined && testOf(x) === testOf(i) && FIXING.includes(x.state));
      if (fixed) this.merge(i, fixed, true, `another group of ${basename(i.group.tests[0])} has a fix: its author checks whether it covers this failure`);
    }
  }

  // Its failures join `into`'s; told: `into`'s author started, and hears about the new ones once its run ends.
  private merge(i: ItemView, into: ItemView, told: boolean, why: string): void {
    const g = into.group;
    const known = hasMessage(g.message, i.group.message);
    const group = {
      ...g,
      ...(told && !known ? { late: [...(g.late ?? []), i.group.message] } : {}),
      message: known ? g.message : `${g.message} | ${i.group.message}`,
      configs: [...new Set([...g.configs, ...i.group.configs])],
      taskIds: g.taskIds || i.group.taskIds ? [...new Set([...(g.taskIds ?? []), ...(i.group.taskIds ?? [])])] : undefined,
    };
    this.event(this.ev("item-group", { item: into.id, group }));
    into.group = group;
    this.event(this.ev("item-state", { item: i.id, state: "left as-is", detail: why }));
    i.state = "left as-is";
    this.clear(`take-it:${i.id}`);
  }

  private item(item: ItemView): void {
    if (TERMINAL.includes(item.state)) return;
    const e = this.itemEpoch(item.id);
    const prefix = `author:${item.id}${e}`;
    if (item.id === ANNOTATIONS_ITEM) {
      const wt = this.signalWorktree();
      if (!wt) return;
      const input = this.view.byKey.has(`${prefix}:initial`) ? [] : this.annotationsInput(wt.path);
      if (!input) return;
      this.want(`${prefix}:initial`, () =>
        this.agent(
          "author",
          "write-annotation-patches",
          {
            folder: this.s.folder ?? "",
            annotations: dataPath(this.config, this.s.id, "annotations.json"),
            // What you said redoing it: the push planner follows it too, so the DEBUG commit has to.
            redone: item.redoneBecause ? ` The user redid this step saying: “${item.redoneBecause}”. That comes before these instructions and the classifications.` : "",
          },
          {
          key: `${prefix}:initial`,
          item: item.id,
          cwd: wt.path,
          purpose: { item: item.id, reason: "initial" },
          files: [{ path: dataPath(this.config, this.s.id, "annotations.json"), content: JSON.stringify(input, null, 2) + "\n" }],
          startEvents: [this.ev("item-state", { item: item.id, state: "investigating" })],
        }),
      );
    } else {
      // An item that isn't a test failure (add-item) has no test's bugs to look for, nor other groups of its test.
      const task = item.group.task !== undefined;
      const test = item.group.tests[0];
      const prior = task ? undefined : this.want(`prior-art:${item.id}${e}`, () => this.cli("prior-art", "bugzilla.ts", ["prior-art", test], { item: item.id, purpose: { item: item.id } }));
      const verdict =
        prior &&
        this.wantAgent(`prior-art-verdict:${item.id}${e}`, "prior-art-verdict", "prior-art-verdict", { test, facts: `in ${outPath(this.config, prior.job)}` }, { item: item.id, purpose: { item: item.id } });
      if (!task && !verdict) return;
      const v = verdict ? this.rep<PriorArtVerdictReport>(verdict) : undefined;
      if (prior && v?.verdict === "active") {
        // Groups failing the same test ask once, as the first of them, whichever's verdict found someone.
        const first = Object.values(this.s.items).find((i) => i.group.tests[0] === test)!;
        const key = `take-it:${first.id}`;
        // Earlier versions asked once per group.
        if (first.id !== item.id) this.clear(`take-it:${item.id}`);
        const bug = this.out<{ bugs: PriorArtBug[] }>(prior).bugs.find((b) => b.id === v.bug);
        this.raise(key, { action: `Someone else may be fixing ${basename(test)}`, detail: bug ? describePriorArt(bug) : v.quote.slice(0, 500), item: first.id });
        if (!this.view.done.has(key)) return;
      }
      // Groups failing the same test go one at a time: the first one's fix often fixes the others' failures too.
      const all = Object.values(this.s.items);
      const earlier = task ? [] : all.slice(0, all.indexOf(item)).filter((i) => i.group.tests[0] === test);
      // Each worktree is ~6 GB: as many as the disk has room for, those being made counted (worktree.ts refuses under
      // MIN_FREE_GB), or maxWorktrees; the others wait for room.
      if (!this.view.byKey.has(`wt:${item.id}${e}`) && this.ctx.claimWorktree) {
        if (earlier.some((i) => !SETTLED.includes(i.state))) return;
        if (!this.ctx.claimWorktree(`wt:${item.id}${e}`)) return;
      } else if (!this.view.byKey.has(`wt:${item.id}${e}`)) {
        if (earlier.some((i) => !SETTLED.includes(i.state))) return;
        // Groups being investigated in a worktree: reviewed ones keep theirs, but no agent runs in it; the disk
        // check in worktree.ts covers those.
        const open = Object.values(this.s.items).filter((i) => i.id !== item.id && !SETTLED.includes(i.state) && this.view.byKey.get(`wt:${i.id}${this.itemEpoch(i.id)}`)?.some((j) => !j.end || succeeded(j)));
        const planned = [...this.startedKeys].filter((k) => k.startsWith("wt:i-")).length;
        if (open.length + planned >= (this.config.maxWorktrees ?? (this.ctx.freeDiskGB === undefined ? this.config.maxAgents : Infinity))) return;
        const making = this.jobsKeyed("wt:i-").filter((j) => !j.end).length + planned;
        if (this.ctx.freeDiskGB !== undefined && this.ctx.freeDiskGB - (making + 1) * WORKTREE_GB < MIN_FREE_GB) return;
      }
      const wt = this.want(`wt:${item.id}${e}`, () => this.worktree(`${this.s.id}-${item.id}${e.replace("@", "-")}`, { item: item.id }));
      if (!wt) return;
      const path = this.out<{ path: string }>(wt).path;
      const groupFile = dataPath(this.config, this.s.id, `items/${item.id}${e}.json`);
      const rate = item.group.ratePerWeek === undefined ? "" : `, ${item.group.ratePerWeek} failures/week`;
      const reuse = v?.verdict === "reuse" && v.bug ? ` Bug ${v.bug} is already open for it: use it in the commit message.` : "";
      const fixed = earlier.filter((i) => WITH_PATCHES.includes(i.state)).map((i) => this.authorReport(i.id)?.job);
      const before = fixed.length
        ? ` This test already has a fix for another failure (${fixed.map((j) => `"${this.s.items[j!.item!].group.message}": the commits beyond origin/main in ${j!.cwd}`).join("; ")}). First check whether it fixes this failure too; if it does, change nothing and report "left as-is", saying so.`
        : "";
      // The request's fixes of product or harness code, done or still worked on, can fix tests beyond their own (a shared
      // cause, like a harness slowdown): checked first, a failure one of them fixes gets no second fix.
      const shared = Object.values(this.s.patches).filter((p) => p.testOnly === false && p.item !== undefined && p.item !== item.id && !["left as-is", "handed back", "taken over"].includes(this.s.items[p.item].state));
      const sharedNote = shared.length
        ? ` Other fixes of this request change product or harness code, and may fix your failure too: ${shared.map((p) => `${p.sha.slice(0, 12)} "${p.title}" (for ${this.s.items[p.item!].group.tests.map((t) => t.split("/").pop()).join(", ")}: \`git show ${p.sha.slice(0, 12)}\`)`).join("; ")}. First check whether one has your failure's cause; if it does, change nothing and report "left as-is", with its sha in \`coveredBy\`.`
        : "";
      // The push's own commits (the jobs and harness changes it tests), which authors apply to run tests as it did.
      const pushCommits = this.tryWithBranch();
      if (pushCommits === null) return;
      const debug = this.requestDebugCommits();
      const withPush = (pushCommits?.branch
        ? ` The failures come from a try push whose own commits (the jobs and harness changes it tests) aren't in your tree: they're branch ${pushCommits.branch} (\`git log ${this.config.baseRef}..${pushCommits.branch}\`). To run the tests as that push did, apply them uncommitted, \`git diff ${this.config.baseRef} ${pushCommits.branch} | git apply\`, and take them out (\`git diff ${this.config.baseRef} ${pushCommits.branch} | git apply -R\`) before you commit: they are never part of your fix.`
        : "") + (debug.length ? ` Every try push of this request also carries its DEBUG commits ${debug.map((c) => c.slice(0, 12)).join(", ")} (\`git show\` them), never part of your fix either.` : "");
      // The skip-ifs of its tests the un-skip push ran without: what they hid is likely this failure, and removing them
      // the patch's to do (a burndown's skip-ifs removal leaves out those a fix removes).
      const lifted = this.s.kind === "burndown" ? this.liftedSkips(item.group.tests) : [];
      const unskipped = lifted.length
        ? ` The factory's un-skip push ran your tests without these skip-ifs: ${lifted.join("; ")}. Unless the try results show one still needed for a failure your fix doesn't address, your commit removes them, as the skip-ifs your fix makes pointless.`
        : "";
      // Someone else may be fixing it, and you said what to do about it.
      const first = task ? item : Object.values(this.s.items).find((i) => i.group.tests[0] === test)!;
      const told = this.s.answers[`take-it:${first.id}`];
      const priorBug = prior && v?.verdict === "active" ? this.out<{ bugs: PriorArtBug[] }>(prior).bugs.find((b) => b.id === v.bug) : undefined;
      const others = told && v ? ` Someone else may be fixing this test (${priorBug ? describePriorArt(priorBug) : v.quote.slice(0, 500)}). The user asked you to work on it anyway, saying: “${told}”.` : "";
      const extras = `${reuse}${before}${sharedNote}${withPush}${others}${unskipped}`;
      this.want(`${prefix}:initial`, () =>
        this.agent(
          "author",
          "investigate-and-fix",
          { ...authorAssignment(item.group, task ? extras.trim() : `"${item.group.message}" on ${item.group.configs.length} configs${rate}; the full group, with its configs and task ids, is in ${groupFile}.${extras}`), worktree: path, notes: join(itemDir(this.config.stateDir, this.s.id, item.id), "notes"), request: this.requestForAuthors() },
          {
            key: `${prefix}:initial`,
            item: item.id,
            cwd: path,
            purpose: { item: item.id, reason: "initial" },
            files: [{ path: groupFile, content: JSON.stringify(item.group, null, 2) + "\n" }],
            startEvents: [this.ev("item-state", { item: item.id, state: "investigating" })],
          },
        ),
      );
    }
    const latest = this.latestAuthor(item.id);
    if (!latest) return;
    if (!this.want(latest.purpose.key)) return;
    // Groups of its test merged in after it started.
    if (item.group.late?.length) {
      const key = `${prefix}:late:${shortHash(item.group.late).slice(0, 8)}`;
      if (!this.view.byKey.has(key)) {
        this.resumeAuthor(item.id, key, "same test", `The same test also failed with: ${item.group.late.map((m) => `"${m}"`).join(", ")} (the test's failures are now on ${item.group.configs.join(", ")}; task ids ${item.group.taskIds?.join(", ") ?? "unknown"}). Check whether your fix covers these too; if not, fix them as well, amending your commit or adding one. Then end with the JSON report again.`);
        return;
      }
    }
    const author = this.authorReport(item.id)!;
    const asked = author.job.name === "investigate-and-fix" ? this.rep<InvestigateReport>(author.job) : undefined;
    if (asked?.state === "needs a build" && asked.build) {
      this.switchBuild(item, author.job, asked.build);
      return;
    }
    if (this.askedPush(item, author.job)) return;
    // Skips whose tests still fail: leaving those failures unfixed is your call.
    if (item.id === ANNOTATIONS_ITEM) {
      const all = this.rep<WriteAnnotationPatchesReport>(author.job).keepSkips ?? [];
      for (const n of this.s.needsUser) if (n.key.startsWith("keep-skips:") && n.job !== author.job.job) this.clear(n.key);
      // Not flakiness (a feature not implemented, a config it can't run on): back without asking, as Keep them does.
      const back = all.filter((k) => k.notFlakiness);
      if (back.length) {
        // Once for those skips, whichever run reported them.
        const key = `author:${item.id}${this.itemEpoch(item.id)}:keep:${shortHash(back.map((k) => k.skip)).slice(0, 8)}`;
        if (!this.view.byKey.has(key)) {
          this.resumeAuthor(item.id, key, "continue", `These skip-ifs aren't for flakiness, as you said: ${back.map((k) => `${k.skip} (${k.notFlakiness})`).join("; ")}. Put exactly those back in your removal commit, change nothing else, and report it as \`removal\`, with keepSkips only for the others still to decide; if that leaves it nothing to remove, drop it and report without \`removal\`.`);
          return;
        }
      }
      const keep = all.filter((k) => !k.notFlakiness);
      if (keep.length) {
        this.raise(`keep-skips:${author.job.job}`, { action: `Keep ${keep.length === 1 ? "this skip-if" : `these ${keep.length} skip-ifs`}? Their tests still fail on try`, detail: keep.map((k) => `${k.skip}: ${k.failure}`).join("\n").slice(0, 1500), job: author.job.job, item: item.id });
        return;
      }
    }
    if (author.commits.length === 0) return;
    // A ⚑ on its author's last run (it disagrees with you, asks you, fixed without reproducing…): nothing goes on until
    // you answer.
    if (this.s.needsUser.some((n) => n.job === author.job.job && (n.key.startsWith("disagrees:") || n.key.startsWith("question:") || n.key.startsWith("failed:")))) return;
    this.checkAndReview(item, author.job, author.commits);
  }

  // Undefined until every skip-if is listed and classified: a redone group exists before they are.
  // The author run whose try push is still to make or to answer: its latest run that isn't a review round, when it
  // asked for one (tryRequest), until its author has the results. The review rounds after it (findings, nits, lint, its
  // bug) don't ask again: their commits go in it. An older ask is gone with the run that came after it.
  private pendingAsk(item: ItemView): JobRecord | undefined {
    const e = this.itemEpoch(item.id);
    const runs = this.authorJobs(item.id).filter((j) => succeeded(j) && !CHECK_RUNS.includes(j.purpose.reason ?? ""));
    const asks = (j: JobRecord) => this.rep<{ tryRequest?: string }>(j).tryRequest !== undefined;
    // Or an earlier run's whose push still waits for you, or for its planner's revision of what you said of it: a later
    // run that answered something else (your message) doesn't take it back.
    const own = `${item.id.replace(/^i-/, "").slice(0, 24)}-ask-`;
    const waiting = (j: JobRecord) =>
      Object.values(this.s.pushes).some((p) => p.id.startsWith(`${own}${shortHash([j.job]).slice(0, 4)}`) && !p.rev && !p.withdrawn && (p.declined === undefined || p.replan));
    const latest = runs.at(-1);
    const ask = latest && asks(latest) ? latest : runs.findLast((j) => asks(j) && waiting(j));
    return ask && this.makesAsk(item, ask) && !this.view.byKey.has(`author:${item.id}${e}:asked:${ask.job}`) ? ask : undefined;
  }

  // Only the skip-ifs group's, an address-review's (a reviewer asked) and one asked by an author you've been talking to
  // are made.
  private makesAsk(item: ItemView, ask: JobRecord): boolean {
    return item.id === ANNOTATIONS_ITEM || ask.name === "address-review" || this.authorJobs(item.id).some((j) => USER_ASKED.includes(j.purpose.reason ?? ""));
  }

  // A try push of a fix's commits tests what passed critical review: one made before would go stale with the
  // reviewer's first must-fix. DEBUG commits (a reproduction) go as they are.
  private reviewedForPush(item: ItemView, ask: JobRecord): boolean {
    if (item.id === ANNOTATIONS_ITEM) return true;
    const report = this.rep<{ tryCommits?: string[]; commits: string[] }>(ask);
    const fix = report.tryCommits?.length ? report.tryCommits.every((c) => report.commits.includes(c)) : report.commits.length > 0;
    return !fix || REVIEWED.includes(item.state);
  }

  // A try push its author asked for (it never pushes): planned from what it asked, once its fix passed critical review,
  // approved by you, then the author is resumed with the results.
  // No try push for one fix: the stack goes to try as a whole, with the DEBUG commits of authors that need CI
  // evidence. Only the skip-ifs group's, an address-review's (a reviewer asked) and one asked by an author you've
  // been talking to are made.
  private askedPush(item: ItemView, latest: JobRecord): boolean {
    const e = this.itemEpoch(item.id);
    const latestAsks = this.rep<{ tryRequest?: string }>(latest).tryRequest !== undefined;
    // Not one that's made: its run is told so (below), once.
    const author = latestAsks && !this.makesAsk(item, latest) ? latest : this.pendingAsk(item);
    if (!author) return false;
    const report = this.rep<{ tryRequest?: string; tryCommits?: string[]; commits: string[] }>(author);
    const asked = report.tryRequest!;
    const own = `${item.id.replace(/^i-/, "").slice(0, 24)}-ask-`;
    const declineOwn = (text: string) => {
      for (const p of Object.values(this.s.pushes)) {
        if (p.id.startsWith(own) && !p.rev && p.declined === undefined) this.event(this.ev("try-declined", { push: p.id, text, by: "factory" }));
      }
    };
    // Only one you asked for, in a message or a comment on its patch.
    if (!this.makesAsk(item, author)) {
      declineOwn("not needed anymore: the stack goes to try as a whole");
      // Told once already: what it reported stands.
      if (report.commits.length || author.purpose.reason === "no push of its own") return false;
      this.resumeAuthor(
        item.id,
        `author:${item.id}${e}:no-push:${author.job}`,
        "no push of its own",
        "The factory makes no try push for one fix: the stack goes to try as a whole. If you need evidence only CI can give, commit \"DEBUG -\" logging (and widening) and report \"needs a try repro\": it goes in the next try push. Otherwise end with what you have (a fix and its evidence, or \"not reproduced\" or \"blocked\" and why). End with the JSON report again, without a tryRequest.",
      );
      return true;
    }
    // Its review first: checkAndReview goes on, and the push is planned once the fix is reviewed.
    if (!this.reviewedForPush(item, author)) return false;
    // The rest waits for its results, but for a patch on Phabricator its author changed: imported and reviewed meanwhile.
    const wait = item.id === ANNOTATIONS_ITEM || !Object.values(this.s.patches).some((p) => p.item === item.id && p.revision !== undefined);
    let path: string;
    let branch: string;
    if (item.id === ANNOTATIONS_ITEM) {
      // The skip-ifs group's push is of its branch, in the signal worktree.
      const wt = this.view.byKey.get(`wt:signal${this.annotationsEpoch()}`)?.find(succeeded);
      if (!wt) return false;
      ({ path, branch } = this.out<{ path: string; branch: string }>(wt));
    } else {
      // What it asked for, whatever else is on its way to try, its state, or its patch on Phabricator: the commits it
      // names (its own otherwise) on today's central, with the request's tryWith commits, in a worktree of the request's
      // asked pushes, one prepared there at a time.
      // A fix's commits as review left them (its latest run's), DEBUG ones as asked.
      const reviewed = this.jobCommits(latest);
      const commits = report.tryCommits?.length && !report.tryCommits.every((c) => report.commits.includes(c)) ? report.tryCommits : reviewed.length ? reviewed : report.commits;
      const made = this.want("wt:asked", () => this.worktree(`${this.s.id}-asked`, {}, "none"));
      if (!made) return wait;
      path = this.out<{ path: string }>(made).path;
      const tag = `${item.id}${e}-${shortHash([author.job]).slice(0, 4)}`;
      const mine = (key: string) => key.includes(tag) || key.includes(`:${item.id}${e}:${author.job}`) || key.includes(`${own}${shortHash([author.job]).slice(0, 4)}`);
      if (this.jobs.running.some((j) => j.cwd === path && !mine(j.purpose.key))) return wait;
      const pushCommits = this.tryWithBranch();
      if (pushCommits === null) return wait;
      // Under them, the stack's patches under its own (other fixes it's built on, landed ones central doesn't have yet).
      const st = Object.values(this.s.stacks).find((x) => x.order.some((pid) => this.s.patches[pid]?.item === item.id));
      const first = st ? st.order.findIndex((pid) => this.s.patches[pid]?.item === item.id) : -1;
      const under = st && first > 0 ? st.order.slice(0, first).map((pid) => this.s.patches[pid].sha) : [];
      const all = [...under, ...commits.filter((c) => !under.some((u) => u.startsWith(c) || c.startsWith(u)))];
      const h = under.length ? `${tag}-${shortHash(under).slice(0, 4)}` : tag;
      // An earlier attempt's conflict (without them, or under others since): this one stands for it.
      for (const n of this.s.needsUser) if (n.item === item.id && this.jobsKeyed(`resolve:asked:try-${tag}`).some((j) => j.job === n.job && !j.purpose.key.startsWith(`resolve:asked:try-${h}:`))) this.clear(n.key);
      const onTop = this.onTop({ id: "asked", wt: path, where: under.length ? "the stack's patches under its own" : "central" }, h, `${this.s.id}-asked-${tag.replace(/^i-/, "")}`, this.config.baseRef, all.length ? [{ item, commits: all }] : [], pushCommits?.shas ?? []);
      if (!onTop) return wait;
      branch = onTop.branch;
    }
    const h = shortHash([author.job]).slice(0, 4);
    const groupFile = dataPath(this.config, this.s.id, `items/${item.id}${e}.json`);
    const none = dataPath(this.config, this.s.id, "no-initial-push.json");
    const planned = this.planPushes(
      `plan:asked:${item.id}${e}:${author.job}`,
      { goal: `what the author of ${item.group.tests[0]} asked for: ${asked}`, failuresFile: groupFile, initialPushFile: none, branch, worktree: path, base: this.config.baseRef, since: "" },
      { cwd: path, item: item.id, purpose: { item: item.id }, files: [{ path: none, content: '{"note": "none"}\n' }] },
      (i, count) => `${item.id.replace(/^i-/, "").slice(0, 24)}-ask-${h}${count === 1 ? "" : `-${i + 1}`}`,
      path,
    );
    if (!planned) return wait;
    // While it waits for you: what changed in its patches since the latest push made that had them (their interdiffs, on
    // its row), as a stack push shows.
    if (planned.ids.some((id) => this.s.needsUser.some((n) => n.key === `approve-push:${id}`))) this.askedSince(item);
    // An earlier run's ask still waiting for you: this one's replaces it (asked again, the same push or another).
    for (const p of Object.values(this.s.pushes)) {
      if (p.id.startsWith(own) && !p.id.startsWith(`${own}${h}`) && !p.rev && p.declined === undefined) this.event(this.ev("try-declined", { push: p.id, text: "not needed anymore: its author asked for another push since", by: "factory" }));
    }
    if (planned.made.some((id) => this.s.pushes[id]?.result === undefined)) return wait;
    const results = this.pushResults(planned.made);
    const declined = planned.ids.map((id) => this.s.pushes[id]?.declined).filter((t) => t !== undefined && t !== "discarded");
    const message = planned.made.length
      ? `The try push you asked for ran: ${results}. Read the results with fx-tests (\`fx-tests try <rev>\`, with \`--all-jobs\` for the tests that failed then passed on retry inside a green job); the failed jobs' logs are under ${artifactsDir(this.config)}/<task id>. Act on them, then end with the JSON report again, without a tryRequest unless you need another push.`
      : `The user didn't make the try push you asked for${declined.length ? `: “${declined[0]}”` : ""}. Go on without it, then end with the JSON report again, without a tryRequest.`;
    this.resumeAuthor(item.id, `author:${item.id}${e}:asked:${author.job}`, "asked push", message);
    return true;
  }

  // stack.ts since on an item's patches against the latest push made that had one of them (by any of its shas, or one
  // it asked for): its changes, as push-changes for the "asked:<item>" stack.
  // In the repository, whose objects every worktree shares: the asked pushes' worktree stays free.
  private askedSince(item: ItemView): void {
    const cwd = this.config.firefoxRepo;
    const patches = Object.values(this.s.patches)
      .filter((p) => p.item === item.id && !droppedPatch(this.s, p))
      .map((p) => ({ id: p.id, title: p.title, shas: [p.sha, ...[...(p.pastShas ?? [])].reverse()] }));
    if (!patches.length) return;
    const had = (commits: string[]) => patches.some((p) => p.shas.some((sha) => commits.some((c) => c.startsWith(sha.slice(0, 12)) || sha.startsWith(c.slice(0, 12)))));
    const last = Object.values(this.s.pushes)
      .filter((p) => p.rev)
      .map((p) => ({ p, dry: this.view.byKey.get(`dry-run:${p.id}`)?.find(succeeded) }))
      // Its own asks' pushes carry copies of its commits (on central): theirs by name.
      .filter(({ p, dry }) => dry && (p.id.startsWith(`${item.id.replace(/^i-/, "").slice(0, 24)}-ask-`) || had(this.out<DryRunResult>(dry).commits)))
      .sort((a, b) => (a.p.number ?? 0) - (b.p.number ?? 0))
      .at(-1);
    if (!last) return;
    const input = dataPath(this.config, this.s.id, `since-asked-${item.id}-${last.p.id}-input.json`);
    this.want(`since:asked:${item.id}:${last.p.id}:${shortHash(patches.map((x) => x.shas[0])).slice(0, 8)}`, () =>
      this.cli("since", "stack.ts", ["since", "--cwd", cwd, input], {
        cwd,
        files: [{ path: input, content: JSON.stringify({ old: this.out<DryRunResult>(last.dry!).commits, patches }, null, 2) + "\n" }],
        purpose: { stack: `asked:${item.id}`, push: last.p.id, item: item.id },
      }),
    );
  }

  private annotationsInput(wt: string): unknown[] | undefined {
    const skips = this.skipIfs(wt);
    const input = skips?.map(({ a, index }) => {
      const c = this.classification(a, index, wt);
      return c && { manifest: a.manifest, test: a.test, condition: a.condition, line: a.line, comment: a.comment, kind: c.kind, reason: c.reason };
    });
    // Nothing to write when every skip-if is unclear (firstSignal then closes the group).
    return input?.every((x) => x) && input.some((x) => x!.kind !== "unclear") ? input : undefined;
  }

  // import → lint (commit message, bug draft, replies) → critical review, with the round limits.
  private checkAndReview(item: ItemView, author: JobRecord, commits: string[]): void {
    const e = this.itemEpoch(item.id);
    const cwd = author.cwd;
    // Answers to review comments are checked first, like the comments themselves.
    const priority = author.name === "address-review" ? REVIEW_PRIORITY : DEFAULT_PRIORITY;
    const imp = this.want(`import:${author.job}`, () =>
      this.cli("import", "stack.ts", ["import", "--cwd", cwd, `${commits[0]}^..${commits.at(-1)}`], { cwd, item: item.id, priority, purpose: { item: item.id } }),
    );
    if (!imp) return;
    const patches = commits.map((sha, i) => ({ id: patchAt(this.s, item.id, author.job, i), sha }));
    // A DEBUG commit never lands: among a fix's commits, it would be linted, reviewed and submitted like one of them.
    const debug = item.id === ANNOTATIONS_ITEM ? [] : patches.filter((p) => /^(?:Bug \S+ - )?DEBUG\b/.test(this.s.patches[p.id]?.title ?? ""));
    if (debug.length && author.purpose.reason !== "debug-commit") {
      this.resumeAuthor(
        item.id,
        `author:${item.id}${e}:debug-commit:${author.job}`,
        "debug-commit",
        `${debug.map((p) => p.sha.slice(0, 12)).join(", ")} ${debug.length === 1 ? "is a DEBUG commit" : "are DEBUG commits"}: it never lands, so it isn't one of your fix's \`commits\`. Leave it out of them (it can stay on top of your fix in your branch). To have it run on try again, report "needs a try repro" with it. Change nothing else, then end with the JSON report again.`,
      );
      return;
    }
    // Only annotation patches go under the meta bug: any other needs a bug of its own, an open one or a draft.
    const bugless = patches.filter((p) => this.s.patches[p.id] && lacksBug(this.s.patches[p.id]));
    if (bugless.length && item.id !== ANNOTATIONS_ITEM && author.purpose.reason !== "bug") {
      this.resumeAuthor(
        item.id,
        `author:${item.id}${e}:bug:${author.job}`,
        "bug",
        `${bugless.length === 1 ? `Your commit ${bugless[0].sha.slice(0, 12)} has` : `Your commits ${bugless.map((p) => p.sha.slice(0, 12)).join(", ")} have`} no bug: only annotation patches go under the meta bug. If an open bug covers this failure, put its number in the commit message; otherwise add a draft for each one to \`bugDrafts\` in your report, for the user to file (keep \`Bug XXXXXXX\`): separate fixes get separate bugs. Change nothing else, then end with the JSON report again.`,
      );
      return;
    }
    // A bug an author names can't be FIXED (often the bug that added the skip-if being removed: not this failure's) nor a
    // DUPLICATE (the bug it duplicates is the one); an inactive one closed otherwise (INCOMPLETE…) can be reopened. The one
    // you gave stands; a submitted patch keeps its revision's.
    const named = patches.map((p) => this.s.patches[p.id]).filter((pv) => pv !== undefined && pv.bug !== null && !pv.bugFromYou && pv.revision === undefined);
    const checks = named.map((pv) => this.want(`bug-check:${pv.bug}`, () => this.cli("bug-check", "bugzilla.ts", ["bug", String(pv.bug)], { item: item.id, priority, purpose: { item: item.id } })));
    if (checks.some((c) => !c)) return;
    const resolved = named.map((pv, i) => ({ pv, bug: this.out<BugInfo>(checks[i]!) })).filter((x) => ["FIXED", "DUPLICATE"].includes(x.bug.resolution));
    if (resolved.length) {
      const list = resolved.map((x) => `bug ${x.bug.id} (“${x.bug.summary}”, ${x.bug.status} ${x.bug.resolution})`).join(", ");
      // Told once; named again, you decide.
      if (author.purpose.reason === "bug") {
        for (const x of resolved) this.raise(`bug-resolved:${x.pv.id}`, { action: `Its commit is under a bug already fixed`, detail: `${x.pv.title}: ${list}. Tell its author which open bug to use, or to draft a new one.`.slice(0, 500), patch: x.pv.id, item: item.id });
      } else {
        this.resumeAuthor(item.id, `author:${item.id}${e}:bug-resolved:${author.job}`, "bug", `Your commit names ${list}, which is already fixed (or a duplicate): it isn't this failure's bug, and a fix can't land under it. Put the number of a bug that covers this failure in the commit message (an open one, or one closed as INCOMPLETE or WORKSFORME, which can be reopened; for a duplicate, the bug it duplicates), or add a draft to \`bugDrafts\` in your report and keep \`Bug XXXXXXX\`. Change nothing else, then end with the JSON report again.`);
      }
      return;
    }
    // Closed otherwise: you reopen it before it lands.
    named.forEach((pv, i) => {
      const bug = this.out<BugInfo>(checks[i]!);
      if (!["RESOLVED", "VERIFIED", "CLOSED"].includes(bug.status)) return;
      this.raise(`reopen-bug:${bug.id}`, { action: `Reopen bug ${bug.id}`, detail: `“${bug.summary}” is ${bug.status} ${bug.resolution}, and ${pv.title.replace(/,\s*r=.*$/, "")} lands under it`.slice(0, 500), patch: pv.id, item: item.id });
    });
    const lints: { job: JobRecord; what: string; skip?: string[] }[] = [];
    let pending = false;
    for (const p of patches) {
      const msg = this.want(`msg:${p.id}:${p.sha}`, () => this.cli("msg", "git", ["log", "-1", "--format=%B", p.sha], { cwd: this.config.firefoxRepo, item: item.id, priority, purpose: { item: item.id, patch: p.id } }));
      const lint = msg && this.want(`lint:${p.id}:${p.sha}`, () => this.cli("lint", "lint-text.ts", ["--kind", "commit", outPath(this.config, msg.job)], { item: item.id, priority, purpose: { item: item.id, patch: p.id } }));
      // Once submitted, its reviewers are the stack's, which replaces the commit's. A reviewer's suggested edit, the
      // message's wording maybe, is followed as it is, however long that makes it.
      const skip = [...(this.s.patches[p.id]?.revision !== undefined ? ["unknownReviewer"] : []), ...(this.s.patches[p.id]?.review?.comments.some((c) => c.kind === "suggested edit") ? ["bodyLength"] : [])];
      if (lint) lints.push({ job: lint, what: `the commit message of ${p.sha.slice(0, 12)}`, ...(skip.length ? { skip } : {}) });
      else pending = true;
    }
    const report = this.rep<InvestigateReport & AddressReviewReport>(author);
    // Each patch's bug draft, as its author wrote it.
    const drafts = author.name === "investigate-and-fix" ? (report.bugDrafts ?? (report.bugDraft ? [{ commits: [], draft: report.bugDraft }] : [])) : [];
    drafts.forEach((d, i) => {
      const patch = Object.values(this.s.patches).find((p) => p.item === item.id && p.bug === null && p.bugDraft && (d.commits.length === 0 || d.commits.some((x) => p.sha.startsWith(x) || x.startsWith(p.sha.slice(0, 12)))));
      if (!patch) return;
      const file = dataPath(this.config, this.s.id, `drafts/${author.job}${i ? `-${i}` : ""}.json`);
      const lint = this.want(`lint-bug:${author.job}${i ? `:${i}` : ""}`, () =>
        this.cli("lint", "lint-text.ts", ["--kind", "bug", file], { item: item.id, files: [{ path: file, content: JSON.stringify(d.draft) + "\n" }], purpose: { item: item.id, patch: patch.id } }),
      );
      if (lint) lints.push({ job: lint, what: drafts.length > 1 ? `the bug draft “${d.draft.summary}”` : "the bug draft" });
      else pending = true;
    });
    {
      for (const reply of report.replies ?? []) {
        const file = dataPath(this.config, this.s.id, `replies/${author.job}-${reply.commentId}.txt`);
        const lint = this.want(`lint-reply:${author.job}:${reply.commentId}`, () =>
          this.cli("lint", "lint-text.ts", ["--kind", "reply", file], { item: item.id, priority, files: [{ path: file, content: reply.text }], purpose: { item: item.id } }),
        );
        if (lint) lints.push({ job: lint, what: `the reply to comment ${reply.commentId}` });
        else pending = true;
      }
    }
    if (pending) return;
    const found = lints.flatMap(({ job, what, skip }) => this.out<{ violations: { rule: string; line?: number; text: string }[] }>(job).violations.filter((v) => !skip?.includes(v.rule)).map((v) => ({ ...v, what, job })));
    const exhausted = this.roundsSinceStart(item.id, "lint") >= LINT_ROUNDS && !this.view.byKey.has(`author:${item.id}${e}:lint:${author.job}`);
    // After its rounds, a text a little long isn't worth asking you: it goes on as it is, for you to trim in review.
    const violations = exhausted ? found.filter((v) => !SOFT_LINT_RULES.includes(v.rule)) : found;
    if (violations.length > 0) {
      if (exhausted) {
        this.raise(`failed:${violations[0].job.job}`, { action: `${violations[0].what.replace(/^the/, "The")} still breaks the text rules after ${LINT_ROUNDS} rounds of its author`, detail: violations.map((v) => `${v.rule}: ${v.text}`).join("; ").slice(0, 500), job: violations[0].job.job, item: item.id });
        this.setItem(item.id, "blocked", "lint violations");
        return;
      }
      const list = violations.map((v) => `- ${v.what}, ${v.rule}${v.line ? ` (line ${v.line})` : ""}: ${v.text}`).join("\n");
      this.resumeAuthor(item.id, `author:${item.id}${e}:lint:${author.job}`, "lint", `lint-text.ts found these problems:\n${list}\n\nFix them, amending your commit (keep everything else), then end with the JSON report again.`);
      return;
    }
    // Clean, or only a little long once its rounds were spent: a ⚑ an earlier lint of it raised is answered, and so is
    // one an earlier run's lint raised (its author fixed it since).
    for (const l of lints) this.clear(`failed:${l.job.job}`);
    for (const n of this.s.needsUser) {
      if (n.item === item.id && n.key === `failed:${n.job}` && this.jobById(n.job)?.purpose.what === "lint") this.clear(n.key);
    }
    const reviewed = () => {
      if (!WITH_PATCHES.includes(item.state) || item.state === "addressing review comments") this.setItem(item.id, "reviewed");
    };
    // The skip-if removal is the commit try verified, reworded: the lint is all it needs.
    if (item.id === ANNOTATIONS_ITEM && this.rep<WriteAnnotationPatchesReport>(author).removal) {
      reviewed();
      return;
    }
    // The nits pass, and any lint fixes after it, only get the lint again: no new critical review.
    const jobs = this.authorJobs(item.id);
    if (jobs.slice(0, jobs.indexOf(author) + 1).findLast((j) => j.purpose.reason !== "lint")?.purpose.reason === "nits") {
      reviewed();
      return;
    }
    // Only reworded (a bug added, a message fixed): the code an earlier review accepted needs no new one.
    if (this.acceptedCode(item.id, author)) {
      reviewed();
      return;
    }
    // The same commits a critical review already found problems in: another review would say the same. You decide.
    // Since your last message to its author (or its start): what you told it may answer those findings.
    const since = this.authorJobs(item.id).findLast((j) => j.purpose.reason === "initial" || j.purpose.reason === "start" || j.purpose.reason === "continue")?.startedAt ?? 0;
    const prior = patches.map((p) => this.jobsOf("review").filter((j) => j.purpose.patch === p.id && j.purpose.sha === p.sha && j.purpose.key !== `review:${p.id}:${author.job}` && j.startedAt > since && succeeded(j)).at(-1));
    // Once submitted, nits don't count: only must-fix findings make it a question for you.
    const submitted = patches.some((p) => this.s.patches[p.id]?.revision !== undefined);
    const blocking = (j: JobRecord) => {
      const rep = this.rep<ReviewPatchReport>(j);
      return rep.verdict === "findings" && (!submitted || rep.findings.some((f) => f.severity === "must-fix"));
    };
    if (!this.view.byKey.has(`review:${patches[0].id}:${author.job}`) && prior.every((j) => j && blocking(j))) {
      const last = prior.at(-1)!.job;
      if (this.view.done.has(`failed:${last}`)) return;
      // Into the stack all the same: the question waits for you on its row without holding the stack back.
      this.raise(`failed:${last}`, { action: "Its author left the patch unchanged after the critical review", detail: report.summary.slice(0, 500), job: last, item: item.id });
      reviewed();
      return;
    }
    // An answer to review comments is reviewed against them: a change claimed but not made is caught here.
    const answered = author.name === "address-review" ? (author.purpose.comments ?? []) : [];
    // The code Phabricator has, by patch-id (an older import's says nothing once the base changed around it).
    const phabCode = new Map<PatchId, string>();
    for (const p of patches) {
      const pv = this.s.patches[p.id];
      const base = pv && this.phabBase(pv);
      if (!base) continue;
      // In the repository, whose objects every worktree shares: the author's worktree may have been freed since.
      const repo = this.config.firefoxRepo;
      const job = this.want(`patch-id:${base}`, () => this.cli("patch-id", "stack.ts", ["patch-id", "--cwd", repo, base], { cwd: repo, priority, item: item.id, purpose: { item: item.id, patch: p.id } }));
      if (!job) return;
      phabCode.set(p.id, this.out<{ patchId: string }>(job).patchId);
    }
    // A patch whose code an earlier critical review accepted (its author changed another one), or whose code is what
    // Phabricator has, isn't reviewed again.
    const investigation = this.authorJobs(item.id).filter((j) => j.name === "investigate-and-fix" && succeeded(j)).at(-1);
    const inv = investigation && this.rep<InvestigateReport>(investigation);
    const unreproduced = inv !== undefined && (inv.state === "not reproduced" || inv.reproduction?.reproduced === false);
    const reviews = patches.filter((p) => !this.acceptedPatch(item.id, author, p.id, phabCode.get(p.id))).map((p) => {
      // Every reviewer comment on its revision with its author's reply (drafted, or posted on its line after it), those
      // this run answers marked, and what you told its author: what the patch does because one asked for it (a
      // try/catch, a check) stands unless it breaks something, and a comment nobody dealt with is a finding.
      const pv = this.s.patches[p.id];
      const all = pv?.review?.comments ?? [];
      const replyTo = (c: InlineComment) => pv!.replyDrafts.find((d) => d.commentId === c.id)?.text ?? all.findLast((x) => x.author === pv!.review?.author && x.id > c.id && x.file === c.file && x.line === c.line)?.text;
      const comments = all.filter((c) => isReviewComment(pv!, c) && c.kind !== "none").map((c) => {
        const reply = replyTo(c);
        return { ...c, ...(reply !== undefined ? { reply } : {}), ...(answered.includes(c.id) ? { answeredByThisRun: true } : {}) };
      });
      const runs = new Set(this.authorJobs(item.id).map((j) => j.purpose.key));
      const user = [
        ...(pv?.yourComments ?? []).map((c) => ({ comment: c.text, ...(c.quote ? { on: c.quote } : {}), t: c.t })),
        ...(item.told ?? []).filter((t) => runs.has(t.key)).map((t) => ({ message: t.text, t: t.t })),
      ].sort((a, b) => a.t.localeCompare(b.t));
      const file = dataPath(this.config, this.s.id, `review-comments-${p.id}-${author.job}.json`);
      // You took its fix without a reproduction: the missing reproduction is your call, not a finding. Otherwise this
      // review decides whether a fix nobody reproduced is worth landing.
      const taken = this.view.done.has(`take-patch:${item.id}`)
        ? " The user took this fix without a reproduction of the failure: a missing reproduction isn't a finding; review the fix itself."
        : unreproduced
          ? " Nobody reproduced the failure, locally or on try: the missing reproduction isn't a finding on its own. Judge whether the evidence (logs, minidumps, profiles, the code) shows the mechanism this fix addresses, so that it's worth landing as it is: if it is, review it as usual (its test plan will say it wasn't reproduced); if it isn't (a guess, or a change that can't help with what was seen), verdict `drop` with why in `dropReason`."
          : "";
      const asked = comments.length + user.length > 0;
      const vars = { sha: p.sha, worktree: cwd, report: reportPath(this.config, this.s.id, author.job), comments: `${asked ? ` What was asked of this patch is in ${file}: \`reviewers\`, its revision's reviewers' comments on Phabricator, each with its author's \`reply\` if any (\`answeredByThisRun\`: those the run under review answers); \`user\`, the user's comments on it and messages to its author, oldest first. What the patch does because one of them asked for it and its author agreed stands: report it, or ask to undo it, only if it breaks something, naming the request and what breaks. A reviewer comment the patch neither deals with as its reviewer asked nor answers (\`done\`, its \`reply\`, or one in the author's report's \`replies\`: its summary isn't one, the reviewer never sees it) is a must-fix, a suggestion ("could also") included: one left out needs a reply saying why, and "it was optional" isn't a why. So is a change a reply or the report claims but the diff doesn't make.` : ""}${taken}` };
      return this.wantAgent(`review:${p.id}:${author.job}`, "review", "review-patch", vars, {
        cwd,
        priority,
        item: item.id,
        ...(asked ? { files: [{ path: file, content: JSON.stringify({ reviewers: comments, user }, null, 2) + "\n" }] } : {}),
        purpose: { item: item.id, patch: p.id, sha: p.sha },
        startEvents: [this.ev("item-state", { item: item.id, state: "in critical review" })],
      });
    });
    if (reviews.some((r) => !r)) return;
    // A fix nobody reproduced whose evidence doesn't hold it up: dropped, the item closed with why.
    const dropped = unreproduced && !this.view.done.has(`take-patch:${item.id}`) ? reviews.map((r) => this.rep<ReviewPatchReport>(r!)).find((rep) => rep.verdict === "drop") : undefined;
    if (dropped) {
      this.setItem(item.id, "left as-is", `dropped by its critical review: ${dropped.dropReason ?? ""}`.slice(0, 300));
      return;
    }
    const findings = reviews.flatMap((r) => {
      const rep = this.rep<ReviewPatchReport>(r!);
      // Only a fix nobody reproduced can be dropped: otherwise its reason is a must-fix.
      if (rep.verdict === "drop") return [{ severity: "must-fix" as const, text: rep.dropReason ?? "drop it", job: r! }];
      return rep.verdict === "findings" ? rep.findings.map((f) => ({ ...f, job: r! })) : [];
    });
    if (findings.length === 0) {
      reviewed();
      return;
    }
    // Each finding names its commit when there are several, so the author changes that one only.
    const titleOf = (j: JobRecord) => (patches.length > 1 ? ` (on “${this.s.patches[j.purpose.patch!]?.title ?? j.purpose.sha?.slice(0, 12)}”)` : "");
    const list = findings.map((f) => `- [${f.severity}]${titleOf(f.job)}${f.file ? ` ${f.file}${f.line ? `:${f.line}` : ""}` : ""} ${f.text}`).join("\n");
    // A new commit has no patch yet.
    const accepted = patches.flatMap((p) => (this.s.patches[p.id]?.review?.status === "accepted" ? [this.s.patches[p.id]] : []));
    const keep = accepted.length ? `\n\nA reviewer accepted ${accepted.map((p) => `“${p.title}”`).join(", ")} on Phabricator: leave that commit exactly as it is unless a must-fix above is about it.` : "";
    // Nits alone get one author pass that isn't a round: counting them used up REVIEW_ROUNDS.
    const mustFix = findings.filter((f) => f.severity === "must-fix");
    // Code its reviewers accepted on Phabricator isn't moved for nits.
    if (mustFix.length === 0 && accepted.length === patches.length) {
      reviewed();
      return;
    }
    // One pass, with no review after it: the author takes those worth it, so no ping-pong over small things.
    if (mustFix.length === 0) {
      this.resumeAuthor(item.id, `author:${item.id}${e}:nits:${author.job}`, "nits", `A critical reviewer left these nits on your patch:\n${list}\n\nThey're nits: address those that make the patch better by amending your commit, and leave the others, saying in one line each in the report's summary why.${keep}${REPLIES_TOO} Then end with the JSON report again.`, "review findings");
      return;
    }
    const key = `author:${item.id}${e}:review:${author.job}`;
    const rounds = this.roundsSinceStart(item.id, "review");
    if (rounds >= REVIEW_ROUNDS && !this.view.byKey.has(key)) {
      const last = mustFix[0].job.job;
      // You answered its ⚑ (accept-review, or a recovery plan's set-state): your call stands.
      if (this.view.done.has(`failed:${last}`)) {
        return;
      }
      // The patch goes on into the stack: its findings wait for you on its row, as a reviewer's comments would,
      // without holding the stack (and its try push, which may be what they ask for) back.
      this.raise(`failed:${last}`, { action: `No ok after ${REVIEW_ROUNDS} critical review rounds`, detail: mustFix.map((f) => f.text).join("; ").slice(0, 500), job: last, item: item.id });
      reviewed();
      return;
    }
    this.resumeAuthor(item.id, key, "review", `A critical reviewer found these problems in your patch:\n${list}\n\nAddress them by amending your commit, then end with the JSON report again. Must-fix findings have to be fixed; where you disagree with one, say why in the report's summary. For nits, address them or say in one line why not.${keep}${REPLIES_TOO}`, "review findings");
  }

  // -------------------------------------------------------------------------
  // 4b. Try repro: an author that needs CI evidence commits DEBUG logging and waits; its commits go to try on top of
  // the stack (tryBranch), and it gets the results (reproResults).

  // -------------------------------------------------------------------------
  // 5. Stack, per folder once every item in it is settled

  // A burndown's groups make one stack for its folder, subfolders included; other requests, one per folder.
  // One stack per request: one try push verifies it, one meta bug tracks it. A burndown's is its folder's; stacks
  // made per test folder before keep their patches only once submitted (liveStacks).
  private stackFolder(i: ItemView): string {
    const f = this.s.kind === "burndown" ? this.s.folder : undefined;
    if (f === undefined) return this.s.folder ?? "";
    return i.folder === f || i.folder.startsWith(`${f}/`) ? f : i.folder;
  }

  // Its stacks, but those of a burndown's subfolders made before it got one stack for its whole folder: their
  // patches are in that one.
  private liveStacks(): StackView[] {
    const current = new Set(Object.values(this.s.items).map((i) => this.stackFolder(i)));
    return Object.values(this.s.stacks).filter((st) => current.has(st.folder) || st.order.some((p) => this.s.patches[p]?.revision !== undefined));
  }

  private computeStacks(): void {
    const folders = [...new Set(Object.values(this.s.items).map((i) => this.stackFolder(i)))].sort();
    // A stack of the earlier rule (one per test folder) is dropped, unless it was submitted: its patches stay in it.
    const old = Object.values(this.s.stacks).filter((st) => !folders.includes(st.folder));
    const submitted = (st: StackView) => st.order.some((p) => this.s.patches[p]?.revision !== undefined);
    for (const st of old.filter((st) => !submitted(st))) {
      this.event(this.ev("stack-dropped", { stack: st.id }));
      delete this.s.stacks[st.id];
      // Its pushes waiting for your approval go with it: the stack its patches are in now plans its own.
      for (const push of Object.values(this.s.pushes)) {
        if (this.view.byKey.get(`dry-run:${push.id}`)?.[0].purpose.stack === st.id && this.s.needsUser.some((n) => n.key === `approve-push:${push.id}`)) {
          this.event(this.ev("try-declined", { push: push.id, text: "not needed anymore: its stack is now part of the request's one stack", by: "factory" }));
        }
      }
      // Its worktree goes too (the request's end would remove it), unless a job still runs in it.
      const wt = this.view.byKey.get(`wt:${st.id}`)?.find(succeeded);
      if (wt && !this.jobs.running.some((r) => r.cwd.startsWith(st.worktree))) {
        const { name } = this.out<{ name: string }>(wt);
        this.want(`remove:${name}`, () => this.cli("remove", "worktree.ts", ["remove", name], { cwd: this.config.firefoxRepo }));
      }
    }
    const submittedElsewhere = new Set(old.filter(submitted).flatMap((st) => st.order));
    const ids = new Map<string, string>();
    for (const folder of folders) {
      // A stack keeps the id it was made with; two folders whose ids are the same don't share one.
      let id = Object.values(this.s.stacks).find((st) => st.folder === folder)?.id ?? stackId(folder);
      if (ids.has(id)) id = `${id.slice(0, 33)}-${shortHash([folder]).slice(0, 6)}`;
      ids.set(id, folder);
      const items = Object.values(this.s.items).filter((i) => this.stackFolder(i) === folder);
      // Once submitted, a group being worked on that has no patch in the stack (a failure a push found, being
      // investigated) doesn't hold the stack's pushes up: its fix goes on top later.
      const existing = Object.values(this.s.stacks).find((st) => st.folder === folder);
      const outside = (i: ItemView) => existing !== undefined && existing.order.some((pid) => this.s.patches[pid]?.revision !== undefined) && !existing.order.some((pid) => this.s.patches[pid]?.item === i.id);
      // An item whose asked try push isn't answered yet is still being fixed.
      const unsettled = items.filter((i) => (!SETTLED.includes(i.state) || this.pendingAsk(i)) && !outside(i));
      // Only for a try push you ask for: a submitted stack whose unsettled items only wait for your answer (a question,
      // or your approval of a try push their author asked for), their patches as the stack has them (their new commits
      // wait for your answer).
      const asksYou = (i: ItemView) => this.s.needsUser.some((n) => n.item === i.id && (n.key.startsWith("question:") || n.key.startsWith("disagrees:") || n.key.startsWith("approve-push:")));
      const held = unsettled.length > 0;
      if (held && !(existing?.order.some((pid) => this.s.patches[pid]?.revision !== undefined) && unsettled.every(asksYou))) continue;
      const patches: StackInfo["patches"] = [];
      for (const item of items) {
        if (held && unsettled.includes(item)) {
          for (const pid of existing!.order) if (this.s.patches[pid]?.item === item.id) patches.push({ id: pid, source: this.s.patches[pid].sha, item: item.id });
          continue;
        }
        if (!WITH_PATCHES.includes(item.state)) continue;
        const author = this.authorReport(item.id);
        author?.commits.forEach((source, i) => {
          const id = patchAt(this.s, item.id, author.job.job, i);
          if (this.s.patches[id] && !submittedElsewhere.has(id)) patches.push({ id, source, item: item.id });
        });
      }
      if (!this.subtractRemoval(patches)) continue;
      if (patches.length === 0) continue;
      const wtJob = this.view.byKey.get(`wt:${id}`)?.find(succeeded);
      // Assembled again on a base of its own (commits put in its baseCommits since: what its patches are built on).
      const base = this.config.baseRef === this.ctx.config.baseRef ? [] : [`base=${this.config.baseRef}=${this.baseHead ?? ""}`];
      const hash = this.assembled(id, shortHash([...patches.map((p) => `${p.id}=${p.source}`), ...base]) + this.stepEpoch("stack"));
      const code = shortHash([...patches.map((p) => `${p.id}=${this.codeOf(p.id) ?? p.source}`), ...base]) + this.stepEpoch("stack");
      const info: StackInfo = { id, folder, hash, code, patches, branch: `${this.s.id}-${id}`, ready: false };
      if (wtJob) info.wt = this.out<{ path: string }>(wtJob).path;
      info.ready = this.view.byKey.get(`summary:${id}:${hash}`)?.some(succeeded) ?? false;
      (held ? this.heldStacks : this.stackInfos).set(id, info);
    }
  }

  // A patch not on Phabricator titled with zeros for its bug ("Bug 0000000"), from before the commit lint refused them
  // (its lint passed then, for that sha): Lando refuses a push naming bug 0. Its author retitles it, once per commit.
  private zeroBugTitles(): void {
    for (const p of Object.values(this.s.patches)) {
      if (p.revision !== undefined || !p.item || !/^Bug 0+\b/.test(p.title)) continue;
      const item = this.s.items[p.item];
      if (!item || TERMINAL.includes(item.state)) continue;
      const key = `author:${p.item}${this.itemEpoch(p.item)}:zero-bug:${p.sha.slice(0, 12)}`;
      if (this.view.byKey.has(key) || this.authorJobs(p.item).some((j) => !j.end)) continue;
      this.resumeAuthor(p.item, key, "lint", `Your commit ${p.sha.slice(0, 12)} is titled "${p.title}": Lando refuses a push naming bug 0. Title it Bug XXXXXXX instead (the factory puts its bug number in once it's filed), amending only its message, then end with the JSON report again.`);
    }
  }

  // A stack made on another base than the request's own (set since: its patches need a commit only autoland has
  // yet; or back to central's, once central has it), submitted already, is made again on it from its authors' commits: the stack's copies lost what only
  // applies there (a skip-if removal, the line not on central, is an empty change). Its later rebuilds start there.
  private rebaseStacks(): void {
    const base = this.config.baseRef;
    for (const st of this.liveStacks()) {
      if ((st.base ?? this.ctx.config.baseRef) === base || this.heldBack(st)) continue;
      // Each patch's commit as its author last reported it.
      const source = (pid: PatchId): string => {
        const p = this.s.patches[pid];
        const author = p.item === undefined ? undefined : this.authorReport(p.item);
        return author?.commits.find((_, i) => patchAt(this.s, p.item!, author.job.job, i) === pid) ?? p.sha;
      };
      const patches = st.order.map((pid) => ({ ...this.s.patches[pid], sha: source(pid) }));
      const e = this.rewriteEdits(`rebase-${st.id}`, patches);
      const rw = this.want(`rebase-stack:${st.id}:${base}`, () =>
        this.cli("rewrite", "stack.ts", ["rewrite", "--cwd", st.worktree, "--base", base, "--fetch", "--branch", st.branch, "--order", patches.map((p) => p.sha).join(","), ...this.landedArgs(patches), ...e.args], {
          cwd: st.worktree,
          files: e.files,
          purpose: { stack: st.id, patches: Object.fromEntries(patches.map((p) => [p.sha.slice(0, 12), p.id])), reason: `on ${base}` },
        }),
      );
      if (!rw) continue;
      // Its conflict asked you once (before rebaseFromStack): nothing anymore.
      this.clear(`failed:${rw.job}`);
      if (this.out<{ conflict?: unknown }>(rw).conflict && !this.rebaseFromStack(st, base)) continue;
      const { id, ...rest } = st;
      this.event(this.ev("stack", { stack: id, ...rest, base }));
    }
  }

  // A fix's patches in the stack (ps, in its order) are each built on the one before it: Lando lands one with those under
  // it, and the stack can't move one below the one before it. Each needs the one before it (hard), for the landing order.
  // Its authors' commits not applying on the new base together (each item's built on its own worktree, not on the
  // stack's resolutions of their conflicts): the stack's own commits, each conflict with the base going to
  // resolve-conflict, and the rewrite made again until one goes through. true once it has.
  private rebaseFromStack(st: StackView, base: string): boolean {
    const patches = st.order.map((pid) => this.s.patches[pid]);
    const key = `rebase-stack:${st.id}:${base}:own`;
    const e = this.rewriteEdits(`rebase-own-${st.id}`, patches);
    const rewrite = (k: string) =>
      this.want(k, () =>
        this.cli("rewrite", "stack.ts", ["rewrite", "--cwd", st.worktree, "--base", base, "--fetch", "--branch", st.branch, "--leave-conflict", "--order", st.order.map((pid) => this.s.patches[pid].sha).join(","), ...this.landedArgs(st.order.map((pid) => this.s.patches[pid])), ...e.args], {
          cwd: st.worktree,
          files: e.files,
          purpose: { stack: st.id, patches: Object.fromEntries(st.order.map((pid) => [this.s.patches[pid].sha.slice(0, 12), pid])), reason: `on ${base}` },
        }),
      );
    let rw = rewrite(key);
    for (let conflict = rw && this.out<{ conflict?: { sha: string; files: string[] } }>(rw).conflict; rw && conflict; conflict = rw && this.out<{ conflict?: { sha: string; files: string[] } }>(rw).conflict) {
      const at = conflict;
      const res = this.wantAgent(`resolve:${st.id}:rebase-${shortHash([base]).slice(0, 8)}:${at.sha}`, "resolve", "resolve-conflict", { sha: at.sha, base: st.branch, files: at.files.join(", ") }, {
        cwd: st.worktree,
        purpose: { stack: st.id, sha: at.sha, patches: Object.fromEntries(Object.entries(rw.purpose.patches ?? {}).filter(([sha]) => at.sha.startsWith(sha))) },
      });
      if (!res) return false;
      const r = this.rep<ResolveConflictReport>(res);
      if (r.state !== "resolved" || !r.commit) {
        // Not left in progress: the stack's other jobs run in its worktree.
        if (!this.want(`abort:${res.job}`, () => this.cli("abort", "sh", ["-c", ABORT_CHERRY_PICK], { cwd: st.worktree, purpose: { stack: st.id } }))) return false;
        const pid = rw.purpose.patches?.[at.sha.slice(0, 12)];
        const on = pid ? this.s.patches[pid] : undefined;
        this.raise(`failed:${res.job}`, { action: `Conflict while making the stack again on ${base}${on ? `, on ${on.revision !== undefined ? `D${on.revision}` : on.title}` : ""}`, detail: r.explanation.slice(0, 1500), job: res.job, stack: st.id });
        return false;
      }
      rw = rewrite(`${key}:resolved-${at.sha.slice(0, 12)}`);
    }
    return rw !== undefined;
  }

  // The skip-ifs removal made after try never holds a removal a fix of the stack makes (its own test's skip-if, maybe
  // added to it since): those go out of it (stack.ts subtract), so whatever order the stack gets, no fix loses its own.
  // false: still finding out. Nothing left of it: it leaves the stack.
  private subtractRemoval(patches: StackInfo["patches"]): boolean {
    const removal = this.removalCommit();
    const i = removal === undefined ? -1 : patches.findIndex((p) => p.item === ANNOTATIONS_ITEM && (p.source.startsWith(removal) || removal.startsWith(p.source)));
    if (i < 0) return true;
    const others = patches.filter((p) => p.item !== ANNOTATIONS_ITEM).map((p) => p.source);
    const repo = this.config.firefoxRepo;
    const job = this.want(`subtract:${removal!.slice(0, 12)}:${shortHash(others).slice(0, 8)}`, () => this.cli("subtract", "stack.ts", ["subtract", "--cwd", repo, patches[i].source, ...others], { cwd: repo, purpose: { patch: patches[i].id } }));
    if (!job) return false;
    const { sha } = this.out<SubtractResult>(job);
    this.subtracted.set(removal!, sha);
    if (sha === null) patches.splice(i, 1);
    else patches[i] = { ...patches[i], source: sha };
    return true;
  }

  // The commit of the skip-ifs removal made after try, as its author reported it.
  private removalCommit(): string | undefined {
    const author = this.authorJobs(ANNOTATIONS_ITEM).filter(succeeded).at(-1);
    return author && this.rep<WriteAnnotationPatchesReport>(author).removal;
  }

  // A stack coming back to patches it had before (a group taken over, a patch dropped) is assembled again: its
  // branch was rewritten since that assembly. Each return to them is a generation of their hash ("-2", "-3"…).
  private assembled(id: string, hash: string): string {
    const runs: string[] = [];
    for (const j of this.view.jobs) {
      const m = j.purpose.key.match(new RegExp(`^assemble:${id}:([^:]+)(?::deps-[0-9a-f]+)?$`));
      if (m && m[1] !== runs.at(-1)) runs.push(m[1]);
    }
    const base = (h: string) => h.replace(/-\d+$/, "");
    const last = runs.at(-1);
    if (last !== undefined && base(last) === hash) return last;
    const before = new Set(runs.filter((h) => base(h) === hash)).size;
    return before === 0 ? hash : `${hash}-${before + 1}`;
  }

  // A plan request whose items are still to come: its plan waits for you, or its agent is writing it.
  private planPending(): boolean {
    if (this.s.kind !== "plan") return false;
    return this.s.needsUser.some((n) => n.key.startsWith("recovery:")) || this.jobs.running.some((j) => j.name === "recover");
  }

  private stacks(): void {
    const step = at(this.s.step);
    // At the meta bug, a burndown's stack may still get its skip-if removal; until it's submitted, its order may change.
    const submitted = Object.values(this.s.patches).some((p) => p.revision !== undefined);
    if (step < at("investigate and fix") || step > at(submitted ? "meta bug" : "submit")) return;
    // A stack review's ⚑ about an item whose author has run since (your message, or a later finding's question) is
    // answered by that run: the stack's next review says what's left.
    for (const n of this.s.needsUser.filter((x) => x.key.startsWith("stack-review:") && x.item !== undefined)) {
      if (this.jobsOf("author").some((j) => j.item === n.item && j.startedAt > Date.parse(n.since))) this.clear(n.key);
    }
    for (const info of this.stackInfos.values()) this.buildStack(info);
    const items = Object.values(this.s.items);
    // Asked before DEBUG commits with no stack to carry them went to try in a push of their own (debugPushes).
    this.clear("repro-only");
    if (this.s.step === "investigate and fix" && this.newItems.size === 0 && items.every((i) => SETTLED.includes(i.state))) {
      // Those waiting for a try repro with no stack to carry their DEBUG commits get a push of their own (debugPushes).
      if (items.some((i) => WITH_PATCHES.includes(i.state))) this.setStep("stack");
      else if (!items.some((i) => i.state === "waiting for a try repro")) {
        // The items you accepted from its plan are made later in this pass (askedItems): none of them ended yet.
        if (this.workListPending || this.asksYou() || this.planPending() || this.unmadeItems().length) return;
        this.note("Every item ended without a patch.");
        this.setStep("done");
      }
    }
    if (this.s.step === "stack" && this.stackInfos.size > 0 && [...this.stackInfos.values()].every((i) => i.ready)) this.setStep("verify on try");
  }

  private buildStack(info: StackInfo): void {
    const { id, hash, code } = info;
    // The ⚑s of an earlier version of this stack (its patches changed since) ask nothing anymore.
    for (const n of this.s.needsUser) {
      const job = n.job === undefined ? undefined : this.jobById(n.job);
      // Only the jobs keyed by the stack's hash or code: effort, sync, reviewers… have keys of their own.
      const versioned = job?.purpose.stack === id && new RegExp(`^(assemble|deps|order|reorder|resolve|review-stack|summary|plan:verify):${id}:[0-9a-f]{10}`).test(job.purpose.key);
      if (versioned && !job.purpose.key.includes(`:${hash}`) && !job.purpose.key.includes(`:${code}`)) this.clear(n.key);
    }
    if (!this.want(`wt:${id}`, () => this.worktree(info.branch, {}, "none"))) return;
    const wt = info.wt!;
    const prev = this.s.stacks[id];
    const bySource = new Map(info.patches.map((p) => [p.source, p]));
    // Keep the previous order across reassemblies, new patches last; a patch after those it needs (a commit written on
    // top of another patch of the stack doesn't apply before it).
    // The skip-ifs removal first: it applies to the tree as it is (it removes only skips that fail no more without a
    // fix), and a fix removing its own test's skip-if goes on top of it, not the other way round.
    const previous = [...(prev?.order ?? []).filter((pid) => info.patches.some((p) => p.id === pid)), ...info.patches.filter((p) => !prev?.order.includes(p.id)).map((p) => p.id)];
    const before = [...previous.filter((pid) => this.s.patches[pid].item === ANNOTATIONS_ITEM), ...previous.filter((pid) => this.s.patches[pid].item !== ANNOTATIONS_ITEM)];
    const ordered = afterTheirDeps(before, (pid) => this.s.patches[pid].deps.filter((d) => d.kind === "hard" && !(d.source === "textual" && this.s.patches[pid].item === ANNOTATIONS_ITEM)).map((d) => d.needs));
    // Authors may report short shas; the stack scripts answer with full ones.
    const sourceOf = (sha: string) => bySource.get(sha) ?? info.patches.find((p) => sha.startsWith(p.source) || p.source.startsWith(sha))!;
    const patchesOf = (shas: string[]) => Object.fromEntries(shas.map((sha) => [sha.slice(0, 12), sourceOf(sha).id]));
    // Stopped on a commit that needs a later one: assembled again with each after what it needs. Otherwise the stack
    // is ordered once assembled.
    const plain = this.view.byKey.get(`assemble:${id}:${hash}`)?.find(succeeded);
    const stopped = plain !== undefined && this.out<{ conflict?: unknown }>(plain).conflict !== undefined;
    // Once one such assembly went through, it stands: the stack is ordered from there.
    const done = this.jobsKeyed(`assemble:${id}:${hash}:deps-`).findLast((j) => !j.purpose.key.includes(":after:") && succeeded(j) && this.out<{ conflict?: unknown }>(j).conflict === undefined);
    const key = done?.purpose.key ?? `assemble:${id}:${hash}${stopped && ordered.join() !== Object.values(plain.purpose.patches ?? {}).join() ? `:deps-${shortHash(ordered).slice(0, 6)}` : ""}`;
    const sources = (key.includes(":deps-") ? ordered : before).map((pid) => info.patches.find((p) => p.id === pid)!.source);
    const reassembly = this.jobsOf("assemble").some((j) => j.purpose.stack === id && j.purpose.key !== key && !j.purpose.key.startsWith(`${key}:after:`));
    // Rebuilt from its authors' commits, each keeps what the stack's commit had: its bug, its Differential Revision.
    // And the latest resolution of its conflict with the base, which a rebuild meeting it again picks instead.
    const resolutions = new Map<string, string>();
    for (const j of this.view.jobs) {
      if (j.purpose.what !== "resolve" || j.purpose.stack !== id || !j.purpose.sha || !succeeded(j)) continue;
      const r = this.rep<ResolveConflictReport>(j);
      if (r.state === "resolved" && r.commit) resolutions.set(j.purpose.sha, r.commit);
    }
    const resolutionOf = (source: string) => [...resolutions].findLast(([sha]) => sha.startsWith(source) || source.startsWith(sha))?.[1];
    const keptEdits = Object.fromEntries(
      info.patches.flatMap((p) => {
        const pv = this.s.patches[p.id];
        const resolved = resolutionOf(p.source);
        // The stack's commit of it, a rebase of this version of it (not of an earlier one its author changed since).
        const current = pv.sha !== p.source && this.versionShas(p.id).includes(pv.sha) ? pv.sha : undefined;
        const edit = {
          ...(pv.bug ? { bug: pv.bug } : {}),
          ...(pv.revision !== undefined ? { revision: `https://phabricator.services.mozilla.com/D${pv.revision}` } : {}),
          ...(current ? { current } : {}),
          ...(resolved ? { resolved } : {}),
        };
        return Object.keys(edit).length ? [[p.source, edit]] : [];
      }),
    );
    const keptFile = dataPath(this.config, this.s.id, `edits-assemble-${id}-${shortHash([key])}.json`);
    const keptArgs = Object.keys(keptEdits).length ? ["--edits", keptFile] : [];
    // The conflict an earlier assembly left in progress, the stack changed before its resolve-conflict ran: aborted
    // first, or every assembly after it finds it there. Once its resolve-conflict, if one runs, has ended.
    if (!this.view.byKey.get(key)?.some(succeeded)) {
      const last = this.jobsOf("assemble").findLast((j) => j.purpose.stack === id && succeeded(j));
      if (last && this.out<{ conflictLeft?: boolean }>(last).conflictLeft) {
        if (this.jobsOf("resolve").some((j) => j.purpose.stack === id && !j.end)) return;
        if (!this.want(`abort:${last.job}`, () => this.cli("abort", "sh", ["-c", ABORT_CHERRY_PICK], { cwd: wt, purpose: { stack: id } }))) return;
      }
    }
    const first = this.want(key, () =>
      reassembly
        ? this.cli("assemble", "stack.ts", ["rewrite", "--cwd", wt, "--base", this.config.baseRef, "--branch", info.branch, "--leave-conflict", "--order", sources.join(","), ...keptArgs], {
            cwd: wt,
            purpose: { stack: id, patches: patchesOf(sources) },
            files: keptArgs.length ? [{ path: keptFile, content: JSON.stringify(keptEdits) + "\n" }] : [],
          })
        : this.cli("assemble", "stack.ts", ["assemble", "--cwd", wt, "--branch", info.branch, "--base", this.config.baseRef, "--leave-conflict", ...sources], { cwd: wt, purpose: { stack: id, patches: patchesOf(sources) } }),
    );
    // A job under that key started before what it answers (the same conflict, met by an earlier assembly in another
    // order): this one gets a key of its own.
    const after = (k: string, since: JobRecord) => (this.view.byKey.get(k)?.some((j) => j.startedAt < (since.end?.at ?? Infinity)) ? `${k}:${since.job}` : k);
    // Follow the chain of conflicts: resolve-conflict, then assemble what's left.
    let cur = first;
    const mapped = new Set<string>();
    const empty = new Set<string>();
    while (cur) {
      const o = this.out<{ commits?: { sha: string; newSha: string }[]; mapping?: Record<string, string>; empty?: string[]; conflict?: { sha: string; files: string[] }; remaining?: string[] }>(cur);
      for (const c of o.commits ?? []) mapped.add(c.sha);
      for (const sha of Object.keys(o.mapping ?? {})) mapped.add(sha);
      for (const sha of o.empty ?? []) {
        mapped.add(sha);
        empty.add(sha);
      }
      if (!o.conflict) break;
      const conflict = o.conflict;
      const res = this.wantAgent(after(`resolve:${id}:${hash}:${conflict.sha}`, cur), "resolve", "resolve-conflict", { sha: conflict.sha, base: info.branch, files: conflict.files.join(", ") }, {
        cwd: wt,
        purpose: { stack: id, sha: conflict.sha, patches: patchesOf([conflict.sha]) },
      });
      if (!res) return;
      const r = this.rep<ResolveConflictReport>(res);
      if (r.state === "already fixed") {
        this.covered(res, r, conflict.sha, sourceOf(conflict.sha).item, wt, id);
        return;
      }
      if (r.state !== "resolved" || !r.commit) {
        // Not left in progress: the stack's other jobs run in its worktree.
        if (!this.want(`abort:${res.job}`, () => this.cli("abort", "sh", ["-c", ABORT_CHERRY_PICK], { cwd: wt, purpose: { stack: id } }))) return;
        this.raise(`failed:${res.job}`, { action: "Approach conflict while assembling the stack", detail: r.explanation.slice(0, 1500), job: res.job, stack: id });
        return;
      }
      mapped.add(conflict.sha);
      const remaining = o.remaining ?? [];
      if (remaining.length === 0) break;
      cur = this.want(after(`${key}:after:${conflict.sha.slice(0, 12)}`, res), () =>
        this.cli("assemble", "stack.ts", ["assemble", "--cwd", wt, "--branch", info.branch, "--leave-conflict", ...remaining], { cwd: wt, purpose: { stack: id, patches: patchesOf(remaining) } }),
      );
    }
    // Authors may report short shas; the stack scripts answer with full ones.
    const among = (set: Set<string>, sha: string) => [...set].some((x) => x.startsWith(sha) || sha.startsWith(x));
    if (!cur || sources.some((sha) => !among(mapped, sha))) return;
    // A change already in the base, or made by another patch of the stack, makes no commit: that patch is left out,
    // and its author keeps only what isn't covered, or drops it ("left as-is", naming what covers it). One that landed
    // is in the base already: nothing for its author to do.
    for (const p of info.patches.filter((x) => among(empty, x.source) && this.s.patches[x.id].review?.status !== "published")) {
      this.resumeAuthor(
        p.item,
        `author:${p.item}${this.itemEpoch(p.item)}:empty:${p.source.slice(0, 12)}`,
        "covered",
        `Assembling the stack, your commit ${p.source.slice(0, 12)} made no change: the stack's other patches (on branch ${info.branch}) or the base already do what it does. Find which commit does (\`git log -p ${this.config.baseRef}..${info.branch}\` in this repository), then keep only what it doesn't already do (each part you keep has to be needed on its own), or, if nothing is left, drop your commits and report "left as-is", with that commit's sha in \`coveredBy\`. Then end with the JSON report again.`,
      );
    }
    const kept = info.patches.filter((p) => !among(empty, p.source));
    const inStack = kept.filter((p) => this.s.patches[p.id].worktree === wt);
    if (inStack.length < kept.length) return; // the handlers' patch events haven't landed yet
    const shaToPatch = Object.fromEntries(inStack.map((p) => [this.s.patches[p.id].sha.slice(0, 12), p.id]));
    const deps = this.want(`deps:${id}:${hash}`, () => this.cli("deps", "stack.ts", ["deps", "--cwd", wt, "--base", this.config.baseRef], { cwd: wt, purpose: { stack: id, patches: shaToPatch } }));
    // Skip-if annotation changes take the least review: a few manifest lines that try showed safe.
    const unrated = inStack.map((p) => this.s.patches[p.id]).filter((pv) => pv.item === ANNOTATIONS_ITEM && pv.effort !== 0);
    for (const pv of unrated) this.event(this.ev("patch", { ...patchFields(pv), effort: 0 }));
    if (unrated.length) return;
    const efforts = inStack.filter((p) => this.s.patches[p.id].item !== ANNOTATIONS_ITEM).map((p) =>
      this.wantAgent(`effort:${p.id}:${this.codeOf(p.id) ?? p.source}`, "effort", "estimate-review-effort", { sha: this.s.patches[p.id].sha, worktree: wt }, { cwd: wt, purpose: { patch: p.id, stack: id } }),
    );
    if (!deps || efforts.some((x) => !x)) return;
    const value = (pid: PatchId) => this.s.items[this.s.patches[pid].item ?? ""]?.group.ratePerWeek;
    const orderInput = {
      patches: inStack.map((p) => {
        const pv = this.s.patches[p.id];
        // A landed patch stays in the stack until the base has it: at the bottom, under those that can land.
        const { landed, ...landing } = landingState(this.s, pv);
        return { id: p.id, effort: pv.effort, value: value(p.id), testOnly: pv.testOnly, ...(pv.item ? { fix: pv.item } : {}), ...(pv.revision !== undefined ? { submitted: true } : {}), ...(landed ? { accepted: true, commentsAddressed: true, published: true } : landing) };
      }),
      // The skip-ifs removal is made on the base: its textual deps only say where it was assembled.
      deps: inStack
        .flatMap((p) => this.s.patches[p.id].deps)
        .filter((d) => !(d.source === "textual" && this.s.patches[d.patch]?.item === ANNOTATIONS_ITEM))
        .map((d) => ({ ...d, needs: this.depTarget(d.needs, inStack.map((x) => x.id)) })),
    };
    // Ordered again when what it's ordered by changes (an effort, a dep, how the factory ranks them: rank-v5, test-only
    // fixes first, a fix by its hardest patch, its landed patches apart, a patch by its hard deps; v6: reordered from its
    // authors' commits, not the stack's).
    const oh = shortHash([JSON.stringify(orderInput), "rank-v6"]).slice(0, 6);
    const orderFile = dataPath(this.config, this.s.id, `order-${id}-${hash}-${oh}.json`);
    const ord = this.want(`order:${id}:${hash}:${oh}`, () =>
      this.cli("order", "stack.ts", ["order", orderFile], {
        purpose: { stack: id },
        files: [
          {
            path: orderFile,
            content:
              JSON.stringify({ ...orderInput, previous: prev?.order }) + "\n",
          },
        ],
      }),
    );
    if (!ord) return;
    const ranked = this.out<OrderOutput>(ord).order;
    const assembled = sources.map((sha) => bySource.get(sha)!.id).filter((pid) => ranked.includes(pid));
    if (ranked.join() !== assembled.join()) {
      // Its branch is being rewritten (stopped on a conflict, maybe aborted): not ready until its new order is all there,
      // though summarized for this hash (reordered after).
      const ready = info.ready;
      info.ready = false;
      // From its authors' commits, as an assembly is, each keeping what the stack's commit had (its bug, its Differential
      // Revision): the stack's commit of one, built where it was, may not apply in its new place where its author's does.
      const reKey = `reorder:${id}:${hash}:${oh}`;
      const reorder = (k: string) => {
        const file = dataPath(this.config, this.s.id, `edits-reorder-${id}-${shortHash([k])}.json`);
        const srcs = ranked.map((pid) => info.patches.find((p) => p.id === pid)!.source);
        // Only those of the order: a landed patch leaves it, and the rewrite refuses an edit for a commit it doesn't have.
        const edits = Object.fromEntries(Object.entries(keptEdits).filter(([sha]) => srcs.includes(sha)));
        const withEdits = Object.keys(edits).length > 0;
        return this.want(k, () =>
          this.cli("rewrite", "stack.ts", ["rewrite", "--cwd", wt, "--base", this.config.baseRef, "--branch", info.branch, "--leave-conflict", "--order", srcs.join(","), ...(withEdits ? ["--edits", file] : [])], {
            cwd: wt,
            purpose: { stack: id, patches: patchesOf(srcs) },
            files: withEdits ? [{ path: file, content: JSON.stringify(edits) + "\n" }] : [],
          }),
        );
      };
      let re = reorder(reKey);
      // A commit that doesn't apply in its new place (lines another patch now changes before it): resolve-conflict,
      // then the rewrite again, which picks that resolution for it.
      while (re) {
        const o = this.out<{ conflict?: { sha: string; files: string[] } }>(re);
        if (!o.conflict) break;
        const conflict = o.conflict;
        const short = conflict.sha.slice(0, 12);
        const res = this.wantAgent(after(`resolve:${id}:${hash}:${oh}:${conflict.sha}`, re), "resolve", "resolve-conflict", { sha: conflict.sha, base: info.branch, files: conflict.files.join(", ") }, {
          cwd: wt,
          purpose: { stack: id, sha: conflict.sha, patches: patchesOf([conflict.sha]) },
        });
        if (!res) return;
        const r = this.rep<ResolveConflictReport>(res);
        if (r.state === "already fixed") {
          this.covered(res, r, conflict.sha, sourceOf(conflict.sha).item!, wt, id);
          return;
        }
        if (r.state !== "resolved" || !r.commit) {
          // Not left in progress: the stack's other jobs run in its worktree.
          if (!this.want(`abort:${res.job}`, () => this.cli("abort", "sh", ["-c", ABORT_CHERRY_PICK], { cwd: wt, purpose: { stack: id } }))) return;
          this.raise(`failed:${res.job}`, { action: "Conflict while reordering the stack", detail: r.explanation.slice(0, 1500), job: res.job, stack: id });
          return;
        }
        re = reorder(`${reKey}:resolved-${short}`);
      }
      if (!re) return;
      info.ready = ready;
    }
    // A patch that landed since the stack was assembled made no commit when it was reordered, onto a base that has it
    // now: it leaves the order, the branch having no commit for it (its import matches commits to patches by position).
    const landedOut = new Set(
      this.jobsKeyed(`reorder:${id}:${hash}:`).filter((j) => succeeded(j)).flatMap((j) => this.out<{ empty?: string[] }>(j).empty ?? []),
    );
    const order = ranked.filter((pid) => !(landingState(this.s, this.s.patches[pid]).landed && [this.s.patches[pid].sha, info.patches.find((p) => p.id === pid)!.source].some((sha) => among(landedOut, sha))));
    if (!prev || prev.order.join() !== order.join() || prev.worktree !== wt || prev.branch !== info.branch) {
      this.event(this.ev("stack", { stack: id, folder: info.folder, branch: info.branch, worktree: wt, base: this.config.baseRef, order, ...(prev?.summary ? { summary: prev.summary } : {}) }));
      return;
    }
    const depsFile = dataPath(this.config, this.s.id, `deps-${id}-${hash}.json`);
    // Reviewed again when its order changes (a dep the last review added): it reviews the stack as ordered.
    const review = this.wantAgent(`review-stack:${id}:${code}:${shortHash(order).slice(0, 6)}`, "review-stack", "review-stack", { base: this.config.baseRef, branch: info.branch, worktree: wt, depsFile }, {
      cwd: wt,
      purpose: { stack: id },
      files: [
        {
          path: depsFile,
          content:
            JSON.stringify(
              order.flatMap((pid) => this.s.patches[pid].deps.map((d) => ({ ...d, patchSha: this.s.patches[pid].sha, needsSha: this.s.patches[d.needs]?.sha }))),
              null,
              2,
            ) + "\n",
        },
      ],
    });
    if (!review) return;
    if (this.stackFindings(review, `It reviewed the stack's copy of your patch (branch ${info.branch}), which differs from your commit where a conflict with a patch under it was resolved: compare them (\`git log -p ${this.config.baseRef}..${info.branch}\`). Address them by amending your commit; a finding only in the stack's copy, say so in your summary.`)) return;
    const summaryFile = dataPath(this.config, this.s.id, `summary-${id}-${hash}.json`);
    this.want(`summary:${id}:${hash}`, () =>
      this.cli("summary", "stack.ts", ["summary", summaryFile], {
        purpose: { stack: id },
        files: [
          {
            path: summaryFile,
            content:
              JSON.stringify({
                folder: info.folder,
                patches: order.map((pid) => {
                  const p = this.s.patches[pid];
                  return { id: pid, title: p.title, bug: p.bug, revision: p.revision, effort: p.effort, value: value(pid) };
                }),
              }) + "\n",
          },
        ],
      }),
    );
  }

  // A stack review's finding by the patches it names (the flagged one, and the one it belongs in), whatever their shas.
  private findingPair(f: ReviewStackReport["findings"][number]): string {
    const id = (sha: string | undefined) => (sha === undefined ? "" : (this.patchBySha(sha)?.id ?? sha.slice(0, 12)));
    return `${id(f.patch)}>${id(f.into)}`;
  }

  patchBySha(sha: string): PatchView | undefined {
    const short = sha.slice(0, 12);
    // Its shas since the push that names it too: the factory's rebases and reorders since keep it the same patch.
    return Object.values(this.s.patches).find((p) => [p.sha, ...(this.s.patchShas[p.id] ?? [])].some((x) => x.startsWith(short)));
  }

  // Bug numbers go in commit messages with stack.ts rewrite: your set-bug, and the meta bug for
  // the patches that don't need their own.
  private bugEdits(): void {
    if (at(this.s.step) < at("stack")) return;
    const meta = this.s.metaBug?.bug ?? null;
    for (const stack of this.liveStacks()) {
      const info = this.stackInfos.get(stack.id);
      if (at(this.s.step) <= at("verify on try") && !info?.ready) continue;
      // A dropped patch leaves the stack first (droppedPatches): rebuilt with it, the commit its author folded it into
      // would lose what it already has.
      if (stack.order.some((pid) => droppedPatch(this.s, this.s.patches[pid])) || this.heldBack(stack)) continue;
      const edits: Record<PatchId, number> = {};
      for (const pid of stack.order) {
        const p = this.s.patches[pid];
        // Bug XXXXXXX, or a bug its author put there that isn't the one you gave it.
        if (!p || !(/^Bug X+\b/i.test(p.title) || (p.bugFromYou && p.bug !== null && /^Bug (\d+)\b/i.exec(p.title)?.[1] !== String(p.bug)))) continue;
        const bug = p.bug ?? (meta !== null && p.item === ANNOTATIONS_ITEM ? meta : null);
        if (bug !== null) edits[pid] = bug;
      }
      // A submitted patch whose commit lost its Differential Revision trailer (rebuilt from its author's commit) gets
      // it back, its bug already in its title or not: as the branch's last import read it.
      const read = this.view.jobs.filter((j) => j.purpose.stack === stack.id && j.name === "stack.ts import" && succeeded(j)).at(-1);
      const commits = read ? this.out<ImportedCommit[]>(read) : [];
      const lacking = stack.order.filter((pid) => this.s.patches[pid]?.revision !== undefined && commits.some((c) => c.sha === this.s.patches[pid].sha && c.revision === undefined));
      if (Object.keys(edits).length === 0 && lacking.length === 0) continue;
      const key = `rewrite-bugs:${stack.id}:${shortHash(["kept-base", ...Object.entries(edits).map(([k, v]) => `${k}=${v}:${this.s.patches[k].sha}`), ...lacking.map((k) => `${k}:${this.s.patches[k].sha}`)])}`;
      const e = this.rewriteEdits(`${stack.id}-${shortHash([key])}`, stack.order.map((pid) => this.s.patches[pid]), Object.fromEntries(Object.entries(edits).map(([pid, bug]) => [this.s.patches[pid].sha, { bug }])));
      this.want(key, () =>
        this.cli("rewrite", "stack.ts", ["rewrite", "--cwd", stack.worktree, "--base", stack.base ?? this.config.baseRef, "--keep-base", "--branch", stack.branch, "--order", stack.order.map((pid) => this.s.patches[pid].sha).join(","), ...e.args], {
          cwd: stack.worktree,
          purpose: { stack: stack.id, edits, patches: Object.fromEntries(stack.order.map((pid) => [this.s.patches[pid].sha.slice(0, 12), pid])) },
          files: e.files,
        }),
      );
    }
  }

  // -------------------------------------------------------------------------
  // 6. Verify on try

  // The shas a patch has had since its author's latest commit for it, or the earliest of its author's runs before that
  // with the same code (git patch-id): a nits pass that only reworded its message keeps it the version try ran.
  private versionShas(pid: PatchId): string[] {
    const p = this.s.patches[pid];
    const author = p.item ? this.authorReport(p.item) : undefined;
    let first = author?.job;
    if (author) {
      const code = (j: JobRecord) => {
        const imp = this.view.byKey.get(`import:${j.job}`)?.find(succeeded);
        return imp ? this.out<ImportedCommit[]>(imp)[patchIndex(this.s, p.item!, j.job, pid)]?.patchId : undefined;
      };
      const mine = code(author.job);
      const jobs = this.authorJobs(p.item!).filter((j) => succeeded(j) && this.jobCommits(j).length > 0);
      for (const prev of jobs.slice(0, jobs.indexOf(author.job)).reverse()) {
        if (!mine || code(prev) !== mine) break;
        first = prev;
      }
    }
    const source = first && this.jobCommits(first)[patchIndex(this.s, p.item!, first.job, pid)];
    const hist = this.s.patchShas[pid] ?? [];
    const from = source === undefined ? -1 : hist.findIndex((x) => x.startsWith(source) || source.startsWith(x));
    // Its author's commit not imported yet: that commit alone, not the patch's sha, an earlier version's.
    return from >= 0 ? hist.slice(from) : source !== undefined ? [source] : [p.sha];
  }

  private codeOf(pid: PatchId): string | undefined {
    const p = this.s.patches[pid];
    const author = p.item ? this.authorReport(p.item) : undefined;
    const imp = author && this.view.byKey.get(`import:${author.job.job}`)?.find(succeeded);
    if (!imp) return undefined;
    const index = patchIndex(this.s, p.item!, author.job.job, p.id);
    return this.out<ImportedCommit[]>(imp)[index]?.patchId || undefined;
  }

  // A dep's "needs" as a patch of the stack when its text names one (agents name commits by any sha they've had, or by
  // title): an author's "lands after 8f68f1ae2fde (…) Bug XXXXXXX - Reposition popups…" is a hard dep on that patch.
  private depTarget(needs: string, ids: PatchId[]): string {
    if (ids.includes(needs)) return needs;
    const patches = ids.map((id) => this.s.patches[id]);
    const shas = needs.match(/\b[0-9a-f]{7,40}\b/g) ?? [];
    const bySha = patches.find((p) => [p.sha, ...(p.pastShas ?? [])].some((x) => shas.some((s) => x.startsWith(s))));
    const byTitle = patches.find((p) => needs.includes(p.title.replace(/^Bug (\d+|X+) - /i, "").replace(/,? r=.*$/, "")));
    return (bySha ?? byTitle)?.id ?? needs;
  }

  // Whether an earlier run of this item's authors had the same code (git patch-id) as this one, and its code was
  // accepted: its critical reviews passed, or only nits were left, which its nits pass addressed.
  // The same code as a version of that patch a critical review accepted, the author's runs between not changing it.
  private acceptedPatch(item: ItemId, author: JobRecord, pid: PatchId, phab?: string): boolean {
    const code = (j: JobRecord) => {
      const imp = this.view.byKey.get(`import:${j.job}`)?.find(succeeded);
      return imp ? this.out<ImportedCommit[]>(imp)[patchIndex(this.s, item, j.job, pid)]?.patchId : undefined;
    };
    const mine = code(author);
    if (!mine) return false;
    if (mine === phab) return true;
    const jobs = this.authorJobs(item).filter(succeeded);
    const earlier = jobs.slice(0, jobs.indexOf(author));
    // The code Phabricator has (the author run's current when you last submitted it) is its reviewers' to review.
    const sent = this.s.patchSent[pid]?.at(-1);
    const then = sent && earlier.filter((j) => j.startedAt < Date.parse(sent.t)).at(-1);
    if (then && code(then) === mine) return true;
    for (const prev of earlier.reverse()) {
      if (code(prev) !== mine) return false;
      // A nits pass follows a review that found nothing worse, and gets none itself.
      if (prev.purpose.reason === "nits") return true;
      const review = this.view.byKey.get(`review:${pid}:${prev.job}`)?.find(succeeded);
      if (!review) continue;
      const rep = this.rep<ReviewPatchReport>(review);
      // Once submitted, nits don't count against it.
      return rep.verdict === "ok" || (sent !== undefined && !rep.findings.some((f) => f.severity === "must-fix"));
    }
    return false;
  }

  private acceptedCode(item: ItemId, author: JobRecord): boolean {
    const codes = (j: JobRecord) => {
      const imp = this.view.byKey.get(`import:${j.job}`)?.find(succeeded);
      return imp && this.out<ImportedCommit[]>(imp).map((c) => c.patchId);
    };
    const mine = codes(author);
    if (!mine?.every(Boolean)) return false;
    const jobs = this.authorJobs(item).filter(succeeded);
    for (const prev of jobs.slice(0, jobs.indexOf(author)).reverse()) {
      const theirs = codes(prev);
      if (!theirs || theirs.join() !== mine.join()) return false;
      if (prev.purpose.reason === "nits") return true;
      const reviews = this.jobsOf("review").filter((j) => j.purpose.key.endsWith(`:${prev.job}`) && succeeded(j));
      if (reviews.length) return reviews.every((r) => this.rep<ReviewPatchReport>(r).verdict === "ok");
    }
    return false;
  }

  // A file an author named, relative to its worktree: readable from anywhere.
  private authorFile(author: JobRecord, file: string | undefined): string | undefined {
    return file === undefined ? undefined : resolve(author.cwd, file);
  }

  private readonly patchFilesMemo = new Map<string, string[]>();
  private patchFiles(p: PatchView): string[] {
    const key = `${p.id} ${p.sha}`;
    let files = this.patchFilesMemo.get(key);
    if (!files) this.patchFilesMemo.set(key, (files = this.readPatchFiles(p)));
    return files;
  }

  private readPatchFiles(p: PatchView): string[] {
    if (!p.item) return [];
    const author = this.authorReport(p.item);
    const imp = author && this.view.byKey.get(`import:${author.job.job}`)?.find(succeeded);
    if (!imp) return [];
    const index = patchIndex(this.s, p.item!, author.job.job, p.id);
    return this.out<ImportedCommit[]>(imp)[index]?.files ?? [];
  }

  // A failure in a test a patch touches, or in that patch's folder, goes to that patch's author.
  // A test the patch changes, or one its group fixes. Not the folder: a burndown's patches share one, and every
  // failure in it would go to its first patch's author.
  matchPatch(test: string, patches: PatchView[]): PatchView | undefined {
    return patches.find((p) => {
      let tests = this.patchTests.get(p);
      if (!tests) this.patchTests.set(p, (tests = new Set([...this.patchFiles(p), ...((p.item !== undefined && this.s.items[p.item]?.group.tests) || [])])));
      return tests.has(test);
    });
  }
  private readonly patchTests = new Map<PatchView, Set<string>>();

  // Verified by the current plan's pushes; with none to make (you declined them, or the planner found the earlier ones
  // enough), by the stack's pushes already made, which must exist and be green.
  private stackGreen(info: StackInfo, made: PushId[]): boolean {
    const pushes = made.length ? made : this.madePushes(info.id);
    if (!pushes.length) this.raise(`unverified:${info.id}`, { action: "Nothing verifies this stack on try", detail: "every planned push was declined, and none was made before: tell the factory what to do", stack: info.id });
    else this.clear(`unverified:${info.id}`);
    return pushes.length > 0 && pushes.every((push) => this.s.pushes[push]?.result === "green" || this.passing.has(push));
  }

  // Its pushes, and those of stacks dropped since that carried its patches (a burndown's per-folder stacks, merged into
  // its one): what they showed of those patches holds for it.
  private madePushes(stack: string): PushId[] {
    const own = new Set((this.s.stacks[stack]?.order ?? []).flatMap((pid) => this.s.patchShas[pid] ?? [this.s.patches[pid]?.sha]).filter(Boolean));
    return Object.values(this.s.pushes)
      .filter((p) => {
        if (!p.rev) return false;
        const dry = this.view.byKey.get(`dry-run:${p.id}`)?.[0];
        const of = dry?.purpose.stack;
        if (of === stack) return true;
        if (of === undefined || this.s.stacks[of] || !dry || !succeeded(dry)) return false;
        return this.out<DryRunResult>(dry).commits.some((c) => own.has(c));
      })
      .map((p) => p.id);
  }

  // The ids of the verification pushes of the stack's current code.
  private verifyPrefix(info: StackInfo, ask?: Ask): string {
    // The DEBUG commits on top are part of what's pushed (none: the same ids as before them), and a try push's commits.
    const tryWith = typeof this.s.config.tryWith === "string" ? [`with:${this.s.config.tryWith}`] : [];
    const debug = [...this.debugGroups().flatMap((g) => g.commits), ...tryWith, ...this.requestDebugCommits()];
    if (ask) return `${info.id}-ask${ask.n}-${shortHash([info.code, ...debug]).slice(0, 4)}`;
    return `${info.id}-${shortHash([info.code, this.stepEpoch("verify on try"), ...debug]).slice(0, 4)}`;
  }

  // The current plan's pushes (ids) and those to make (made).
  private verifyPushes(info: StackInfo, ask?: Ask): { ids: PushId[]; made: PushId[] } | undefined {
    const e = this.stepEpoch("verify on try");
    const stack = this.s.stacks[info.id];
    if (!stack || !info.wt) return undefined;
    // The stack has patches still to take on top: its branch lacks them.
    const pending = this.toAppend(stack);
    if (pending.fresh.length || pending.amended.length) return undefined;
    const top = this.tryBranch(info, stack.branch, e);
    if (!top) return undefined;
    const branch = top.branch;
    const failuresFile = dataPath(this.config, this.s.id, `failures-${info.id}.json`);
    const initialFile = dataPath(this.config, this.s.id, "initial-pushes.json");
    const debug = this.debugGroups().flatMap((g) => g.commits);
    // Their authors wait for a try run of their DEBUG commits: one is owed them even when no fix changed.
    const repro = this.debugGroups().some((g) => g.item.id !== ANNOTATIONS_ITEM)
      ? " The failures marked `toReproduce` aren't fixed yet: their authors wait for a try run of their `debugCommits`, on top of the stack, to reproduce them with more logging. Run each on the configs it failed on, with enough `--rebuild` to reproduce it at its rate, unless an earlier push of this stack already had those commits; this holds even when nothing else changed."
      : "";
    const tryWith = typeof this.s.config.tryWith === "string" ? `:with-${this.s.config.tryWith.slice(0, 8)}` : "";
    const planKey = `plan:verify:${info.id}:${info.code}${e}${ask ? `:ask${ask.n}` : ""}${debug.length ? `:${shortHash(debug).slice(0, 6)}` : ""}${tryWith}`;
    // After an earlier push of the stack: what changed since, and what it claims to fix, before planning the next.
    // Only a new plan waits for it; the current plan's own pushes aren't earlier ones.
    const since = this.sinceLastPush(info, ask);
    if (since === null && !this.view.byKey.has(planKey)) return undefined;
    const asks = ask ? [] : this.openAsks(info);
    // A plan whose every push the factory withdrew while the stack waited for an item's fix is planned again once the
    // stack is back, under new ids: its fix may have changed nothing (the same code, the same plan), and a withdrawn
    // push isn't asked again.
    let planned: ReturnType<Planner["planPushes"]>;
    for (let again = 0; ; again++) {
      planned = this.planPushes(again ? `${planKey}:again${again}` : planKey, {
        goal: `verify the fixes of the ${info.folder ? `${info.folder} ` : ""}stack: every failure below should be gone, with no new one; run too what a patch's author says its verification needs (\`itsAuthorSays\`: jobs beyond its test's configs, a build).${repro}${ask ? ` The user asked for this push: “${ask.text}”` : asks.length ? ` The user asked for a push of the stack before it was verified, and this one answers it: “${asks.join("\n")}”` : ""}`,
        failuresFile,
        initialPushFile: initialFile,
        branch,
        worktree: info.wt,
        base: stack.base ?? this.config.baseRef,
        since: since && since !== null
          ? ` The stack was pushed before (${since.rev}: ${since.summary}). What changed since, each changed patch with its interdiff and what its author said it fixes, and that push's failures, are in ${since.file}. Return \`regressions\`: each failure of that push the stack caused (not pre-existing, not infra), in one line, with the patch that broke it (\`causedBy\`), its \`status\`, and how: for "fixed", the patch whose change since then fixes it (\`fixedBy\`, its id), judged from its interdiff, not only its author's word; "patch removed" when the patch that caused it left the stack; "pre-existing" only when central shows the same failure. A regression nothing fixes isn't worth a push: plan none for it, and say so in its \`how\`.`
          : "",
      }, {
        cwd: info.wt,
        purpose: { stack: info.id },
        files: [
          {
            path: failuresFile,
            content:
              JSON.stringify(
                [
                  ...info.patches.map((p) => {
                    const said = this.s.items[p.item].investigation?.verification;
                    return { patch: p.id, title: this.s.patches[p.id].title, ...(said ? { itsAuthorSays: said } : {}), ...this.s.items[p.item].group };
                  }),
                  // Not fixed yet: DEBUG commits on top of the stack log (and widen) these failures, to reproduce them.
                  ...this.debugGroups()
                    .filter((g) => g.item.id !== ANNOTATIONS_ITEM)
                    .map((g) => ({ debugCommits: g.commits, toReproduce: true, ...g.item.group })),
                ],
                null,
                2,
              ) + "\n",
          },
          {
            path: initialFile,
            content:
              JSON.stringify(
                [
                  ...this.signalPushes().map((id) => {
                    const push = this.s.pushes[id];
                    const table = this.view.byKey.get(`try-table:${id}:final`)?.find(succeeded);
                    return { push: id, purpose: push.purpose, command: push.command, rev: push.rev, result: push.result, summary: push.summary, resultsTable: table ? outPath(this.config, table.job) : undefined };
                  }),
                  // This stack's pushes already made (those of stacks merged into it too): their local commits tell whether
                  // they tested the same changes.
                  ...this.madePushes(info.id)
                    .map((id) => this.s.pushes[id])
                    .map((p) => {
                      const dry = this.view.byKey.get(`dry-run:${p.id}`)!.find(succeeded)!;
                      return { push: p.id, earlierVerificationOfThisStack: true, commits: this.out<DryRunResult>(dry).commits, purpose: p.purpose, command: p.command, rev: p.rev, result: p.result ?? "running", summary: p.summary };
                    }),
                  ...this.answeredByUser((p) => this.view.byKey.get(`dry-run:${p.id}`)?.[0].purpose.stack === info.id),
                ],
                null,
                2,
              ) + "\n",
          },
          ...(since ? [{ path: since.file, content: JSON.stringify(since.content, null, 2) + "\n" }] : []),
        ],
      }, (i) => `${this.verifyPrefix(info, ask)}${again ? `-a${again}` : ""}-${i + 1}`, info.wt, info.id, since?.push);
      if (!planned?.ids.length || !planned.ids.every((id) => this.s.pushes[id]?.declined === HELD_STACK)) break;
    }
    return planned && { ids: planned.ids, made: planned.made };
  }

  // The stack's latest push, what changed since (stack.ts since: interdiffs), and what its authors were told and said.
  // One still running too: what it pushed is what you approved last, and changes from before it aren't new. undefined:
  // no earlier push; null: still finding out.
  private sinceLastPush(info: StackInfo, ask?: Ask): { push: PushId; rev: string; summary: string; file: string; content: unknown } | null | undefined {
    const last = this.madePushes(info.id).filter((id) => !id.startsWith(this.verifyPrefix(info, ask))).at(-1);
    if (!last || !info.wt) return undefined;
    const p = this.s.pushes[last];
    const dry = this.view.byKey.get(`dry-run:${last}`)!.find(succeeded)!;
    // What the next push holds: the stack's patches, not every commit its authors made (one not yet on the stack
    // isn't pushed, and isn't a change since). Each as the stack has it: its author's commit may sit on another base
    // (central, without the patch under it in the stack), which would make the same change look changed.
    const order = this.s.stacks[info.id]?.order ?? [];
    const patches = info.patches.filter((x) => order.includes(x.id)).map((x) => ({ id: x.id, title: this.s.patches[x.id].title, shas: [...new Set([this.s.patches[x.id].sha, x.source, ...[...(this.s.patches[x.id].pastShas ?? [])].reverse()])] }));
    // The commits that go on top of it again aren't gone.
    const withShas = this.tryWithBranch();
    const kept = [...this.debugGroups().flatMap((g) => g.commits), ...(withShas?.shas ?? [])];
    const input = dataPath(this.config, this.s.id, `since-${info.id}-${last}-input.json`);
    const key = `since:${info.id}:${last}:v2:${shortHash(patches.map((x) => x.shas[0])).slice(0, 8)}${kept.length ? `:kept-${shortHash(kept).slice(0, 6)}` : ""}`;
    const job = this.want(key, () =>
      this.cli("since", "stack.ts", ["since", "--cwd", info.wt!, input], {
        cwd: info.wt!,
        files: [{ path: input, content: JSON.stringify({ old: this.out<DryRunResult>(dry).commits, patches, ...(kept.length ? { kept } : {}) }, null, 2) + "\n" }],
        purpose: { stack: info.id, push: last },
      }),
    );
    if (!job) return null;
    const changes = this.s.pushChanges[info.id]?.since === last ? this.s.pushChanges[info.id] : undefined;
    if (!changes) return null;
    const pushedAt = this.jobsOf("push").find((j) => j.purpose.push === last)?.startedAt ?? 0;
    // Running: its results so far.
    const table = this.view.byKey.get(`try-table:${last}:final`)?.find(succeeded) ?? this.jobsKeyed(`try-table:${last}:`).filter((j) => succeeded(j)).at(-1);
    const running = p.progress ? `still running: ${p.progress.done} of ${p.progress.total} jobs done, ${p.progress.failures} failed so far` : "still running";
    const content = {
      previousPush: { id: last, rev: p.rev, url: p.url, result: p.result, summary: p.summary ?? running, resultsTable: table ? outPath(this.config, table.job) : undefined, triage: p.analysis },
      changes: changes.changes.map((c) => {
        const item = this.s.patches[c.patch].item;
        // Its author's runs since that push: why each ran, and what it said.
        const runs = item === undefined ? [] : this.jobsOf("author").filter((j) => j.item === item && j.startedAt > pushedAt && succeeded(j));
        return {
          ...c,
          title: this.s.patches[c.patch].title,
          interdiffFile: c.interdiffFile && resolve(this.config.stateDir, c.interdiffFile),
          authorRuns: runs.map((j) => ({ why: j.purpose.reason, said: this.rep<{ summary?: string; disagreement?: string }>(j).summary, disagreement: this.rep<{ disagreement?: string }>(j).disagreement })),
        };
      }),
      removedSinceThen: changes.removed,
    };
    return { push: last, rev: p.rev!, summary: p.summary ?? p.result ?? running, file: dataPath(this.config, this.s.id, `since-${info.id}-${last}.json`), content };
  }

  // Once the stack is verified with the DEBUG commit on top, the skips it removed whose tests passed are removed for
  // real, in a patch that lands under the meta bug; the others stay, their failures being the work list's.
  private skipRemoval(): void {
    if (this.s.kind !== "burndown" || at(this.s.step) <= at("verify on try") || this.s.step === "done" || !this.s.items[ANNOTATIONS_ITEM]) return;
    const e = this.itemEpoch(ANNOTATIONS_ITEM);
    const key = `author:${ANNOTATIONS_ITEM}${e}:removal${this.stepEpoch("verify on try")}`;
    // Once asked, its report has no DEBUG commit anymore.
    if (!this.view.byKey.has(key)) {
      const debug = this.debugCommit();
      if (!debug) return;
      const pushes = Object.values(this.s.pushes).filter((p) => p.rev && p.result && this.view.byKey.get(`dry-run:${p.id}`)?.[0].purpose.stack !== undefined);
      if (!pushes.length) return;
      // Whether a push ran artifact builds is what tells whether an `artifact` skip's config ran.
      const artifact = (p: PushView) => {
        const dry = this.view.byKey.get(`dry-run:${p.id}`)?.find(succeeded);
        return dry && this.out<DryRunResult>(dry).tryTaskConfig["use-artifact-builds"] === true ? ", artifact builds" : "";
      };
      const list = pushes.map((p) => `${p.rev} (${p.result === "green" ? "green" : (p.summary ?? "failures")}${artifact(p)})`).join(", ");
      // On top of the stack, the DEBUG commit lost the skips the fix patches remove: what's left is what try verified.
      // That commit is the patch, under a landable message; a skip whose test still failed comes back only once you
      // agree to leave that failure unfixed.
      // Its commit is first on top of the stack: in the first assembly of the latest try branch, or, if it conflicted
      // there, resolve-conflict's commit.
      let top: { head: string; branch: string } | undefined;
      let branch = "";
      for (const j of this.view.jobs.filter(succeeded)) {
        if (j.purpose.what === "try-branch" && !j.purpose.key.startsWith("try-branch:debug:")) {
          const o = this.out<{ branch: string; commits?: { sha: string; newSha: string }[] }>(j);
          branch = o.branch;
          const c = o.commits?.find((c) => c.sha === debug);
          if (c) top = { head: c.newSha, branch };
        } else if (j.purpose.what === "resolve" && j.purpose.sha === debug && j.purpose.key.includes(":try-")) {
          const r = this.rep<ResolveConflictReport>(j);
          if (r.state === "resolved" && r.commit) top = { head: r.commit, branch };
        }
      }
      if (!top) return;
      const failures = pushes.some((p) => p.result !== "green")
        ? ` Some pushes had failures: read them with fx-tests (fx-tests try <rev>). For each skip your commit removes whose test failed on them in the configs the skip covered, and that no fix patch of the stack fixes, don't put it back yet: list it in \`keepSkips\` with the failure that shows it, and report without \`removal\`. The user decides whether to leave that failure unfixed; you'll be resumed with the answer.`
        : "";
      this.resumeAuthor(
        ANNOTATIONS_ITEM,
        key,
        "removal",
        `The stack was verified on try with your DEBUG commit on top: ${list}. On top of the stack it became ${top.head.slice(0, 12)} (branch ${top.branch}): it only removes the skips the fix patches don't. In your branch, replace your DEBUG commit with it (\`git rebase --onto ${debug}^ ${debug} && git cherry-pick ${top.head}\`), then reword its message to one line, no body: \`Bug XXXXXXX - Remove skip-if annotations that no longer fail in ${this.s.folder}, r=<reviewer>.\`, its reviewer from the find-reviewer skill (the bug number is the meta bug's, given later). A skip is its fix's to remove: take out of this commit each skip a commit of the stack removes too, its fix amended since that push maybe (\`git log -p ${this.config.baseRef}..<branch> -- '*.toml'\` on ${Object.values(this.s.stacks).map((st) => st.branch).join(", ")}). Change no code but this: put back each skip whose configs none of these pushes ran (see their jobs with fx-tests try <rev>), since nothing shows its test passes there, and say which in your summary. If that leaves nothing to remove, drop the commit and report without \`removal\` or \`debug\`.${failures} Otherwise report it as \`removal\` (and \`runIf\` again), without \`debug\`.`,
      );
    }
    // The meta bug waits for the removal to be in the stack: it's the patch that needs one.
    this.removing = true;
    const job = this.want(key);
    if (!job) return;
    const item = this.s.items[ANNOTATIONS_ITEM];
    // From its latest report: a review round may have amended it.
    const latest = this.rep<WriteAnnotationPatchesReport>(this.authorJobs(ANNOTATIONS_ITEM).filter(succeeded).at(-1)!);
    // As the stack has it: without what its fixes remove themselves (nothing left: none).
    const removal = latest.removal !== undefined && this.subtracted.has(latest.removal) ? (this.subtracted.get(latest.removal) ?? undefined) : latest.removal;
    const info = [...this.stackInfos.values()].find((i) => i.patches.some((p) => p.source === removal));
    const pid = info?.patches.find((p) => p.source === removal)?.id;
    const inStack = info?.ready && pid !== undefined && this.s.stacks[info.id]?.order.includes(pid);
    // Ended without a patch (left as-is, handed back): the stack goes on without it.
    const asking = (latest.keepSkips?.length ?? 0) > 0 && item.state !== "handed back";
    this.removing = asking || (removal !== undefined && !inStack && !(SETTLED.includes(item.state) && !WITH_PATCHES.includes(item.state)));
  }

  // The DEBUG commits that go to try on top of the stack: the skip-ifs group's (a burndown's), then those of the
  // groups that need CI evidence, but those that go in a push of their own since their author asked (debugPushes).
  private debugGroups(): { item: ItemView; commits: string[] }[] {
    const debug = this.s.kind === "burndown" ? this.debugCommit() : undefined;
    const repro = this.reproGroups().filter((g) => !this.ownPlan(g));
    return [...(debug ? [{ item: this.s.items[ANNOTATIONS_ITEM], commits: [debug] }] : []), ...repro];
  }

  // The groups waiting for a try repro, with their DEBUG commits and when their author asked for it.
  private reproGroups(): ReproGroup[] {
    return Object.values(this.s.items)
      .filter((i) => i.state === "waiting for a try repro" && i.id !== ANNOTATIONS_ITEM)
      .map((item) => {
        const last = this.authorJobs(item.id).filter(succeeded).at(-1)!;
        const report = this.rep<InvestigateReport>(last);
        const carried = report.tryRequest !== undefined && (!report.tryCommits?.length || report.commits.every((c) => report.tryCommits!.includes(c)));
        // Its DEBUG commits on what they need of its own (its fix, not reviewed yet), but for what the stack has already.
        const stacked = this.liveStacks().flatMap((st) => st.order.flatMap((pid) => this.s.patchShas[pid] ?? []));
        const commits = report.tryRequest === undefined && report.tryCommits?.length ? report.tryCommits.filter((c) => !stacked.some((x) => x.startsWith(c))) : report.commits;
        return { item, commits, since: last.end!.at, verification: report.verification, carried };
      })
      // A push you asked for, through its author, that carries them all: no other.
      .filter((g) => !g.carried)
      .map(({ carried: _, ...g }) => g);
  }

  // The plan of a push of their own for a group's DEBUG commits since its author asked, still standing: planning, or
  // with a push neither discarded nor withdrawn. Otherwise (none planned, or all gone) the stack's pushes carry them.
  private ownPlan(g: ReproGroup): JobRecord | undefined {
    return this.view.jobs.findLast((j) => DEBUG_PLAN.test(j.purpose.key) && j.purpose.items?.includes(g.item.id) && (j.startedAt >= g.since || this.planCarries(j.purpose.key, g.commits)) && this.standing(j));
  }

  // A plan of DEBUG commits of their own whose branch has these commits: planned before its author last reported (you
  // wrote to it meanwhile), it still carries them.
  private planCarries(planKey: string, commits: string[]): boolean {
    const tb = this.view.byKey.get(`try-branch:debug:${planKey.slice("plan:debug:".length)}`)?.find(succeeded);
    if (!tb || !commits.length) return false;
    const shas = (this.out<{ commits?: { sha: string }[] }>(tb).commits ?? []).map((c) => c.sha);
    return commits.every((c) => shas.some((s) => s.startsWith(c) || c.startsWith(s)));
  }

  private standing(plan: JobRecord): boolean {
    if (!plan.end || this.jobs.running.some((j) => j.purpose.key.startsWith(`${plan.purpose.key}:`))) return true;
    return debugPlanPushes(this.s, plan.purpose.key).some((p) => !p.withdrawn && p.declined !== "discarded");
  }

  // The plan of a DEBUG push of their own, by its push.
  private debugPlanOf(push: PushId): JobRecord | undefined {
    const h = DEBUG_PUSH.exec(push)?.[1];
    return h === undefined ? undefined : this.view.byKey.get(`plan:debug:${h}`)?.[0];
  }

  // Pushes since its author asked that carried a group's DEBUG commits: its own, and the stack's until its own was
  // planned (the stack's try branch has every waiting group's but those).
  private reproPushes(g: ReproGroup): { p: PushView; dup: boolean; own: boolean; onto: string }[] {
    const own = this.ownPlan(g);
    return Object.values(this.s.pushes).flatMap((p) => {
      const d = this.view.byKey.get(`dry-run:${p.id}`)?.find(succeeded);
      if (!d) return [];
      const plan = this.debugPlanOf(p.id);
      const mine = plan?.purpose.items?.includes(g.item.id) ?? false;
      if (d.startedAt < g.since && !(mine && this.planCarries(plan!.purpose.key, g.commits))) return [];
      const stack = d.purpose.stack !== undefined && (!own || d.startedAt < own.startedAt);
      return mine || stack ? [{ p, dup: this.out<DryRunResult>(d).duplicateOf !== undefined, own: mine, onto: mine ? (plan!.purpose.onto ?? "central") : "the stack" }] : [];
    });
  }

  // Where a group's failure was seen, by the pushes its tasks failed on: only the stack's ("stack"), the try push the
  // request was made from ("request": also a task no push of its knows, which can only come from there, as a split
  // copies that push without its jobs), a burndown's un-skip push ("unskip"), else central's code (central's history,
  // test-verify on central). A work item without a failure of its own (one you added, looking for more like the
  // stack's) goes on the stack: its DEBUG commits look for what the stack doesn't fix yet.
  private failureOrigin(item: ItemView): "stack" | "request" | "unskip" | "central" {
    const tasks = item.group.taskIds ?? [];
    if (!tasks.length) return this.liveStacks().length ? "stack" : "central";
    const kinds = tasks.map((t) => {
      const pushes = this.view.tryFailures.filter((f) => f.taskId === t).map((f) => f.push);
      if (!pushes.length) return "unknown";
      if (pushes.some((p) => this.view.byKey.get(`dry-run:${p}`)?.[0].purpose.stack !== undefined)) return "stack";
      if (pushes.includes("initial") && this.s.kind === "try-push") return "request";
      return pushes.some((p) => p.startsWith("unskip")) ? "unskip" : "central";
    });
    if (kinds.every((k) => k === "stack")) return "stack";
    if (kinds.includes("request") || (kinds.includes("unknown") && this.s.kind === "try-push" && this.s.rev)) return "request";
    return kinds.includes("unskip") ? "unskip" : "central";
  }

  // A try push's own commits as a branch on central: the request's import of it if it has one (its tryWith), else one
  // of its own. null while it's imported.
  private importedPush(rev: string): { branch: string; shas: string[] } | null {
    const done = this.view.jobs.findLast((j) => (j.purpose.key === `try-with:${rev}` || j.purpose.key.startsWith(`try-with:${rev}:`)) && succeeded(j));
    if (done) return this.out<{ branch: string; shas: string[] }>(done);
    const branch = rev === this.s.config.tryWith ? `${this.s.id}-try-with` : `${this.s.id}-try-${rev.slice(0, 12)}`;
    const imported = this.want(`try-with:${rev}`, () => this.cli("try-with", "try.ts", ["import-push", rev, "--cwd", this.config.firefoxRepo, "--base", this.config.baseRef, "--branch", branch], { cwd: this.config.firefoxRepo }));
    return imported ? this.out<{ branch: string; shas: string[] }>(imported) : null;
  }

  // DEBUG commits go to try in a push of their own, every waiting group's in one, when no push of the stack is coming
  // to carry them (the stack was verified), or when you ask (push-debug). On top of what their failures were seen on
  // (failureOrigin): the stack, the request's try push's commits, the skip-if removals, or central. Planned like the
  // stack's pushes, approved by you; one at a time.
  // Every item settled, none with a patch, some waiting for a try repro, and no more items to come: no stack will
  // carry their DEBUG commits to try.
  private noStackComing(): boolean {
    const items = Object.values(this.s.items);
    if (this.s.step !== "investigate and fix" || this.newItems.size || this.workListPending || this.planPending() || this.unmadeItems().length) return false;
    return items.every((i) => SETTLED.includes(i.state) && !WITH_PATCHES.includes(i.state)) && items.some((i) => i.state === "waiting for a try repro");
  }

  private debugPushes(): void {
    if (this.s.step === "done") return;
    // Those planned go on: their dry runs, your revisions.
    for (const j of this.view.jobs.filter((j) => DEBUG_PLAN.test(j.purpose.key))) {
      const h = j.purpose.key.slice("plan:debug:".length);
      this.planPushes(j.purpose.key, { branch: `${this.s.id}-debug-${h}`, since: "" }, {}, (i) => `debug-${h}-${i + 1}`, j.cwd, undefined, undefined, j.purpose.onto);
    }
    // The item you asked a push for, even with one of its own already: another push of the same commits can run
    // other jobs.
    const asked = this.s.debugPushAsked;
    const groups = this.reproGroups().filter((g) => !this.ownPlan(g) || g.item.id === asked?.item);
    const ask = asked && groups.some((g) => g.item.id === asked.item && g.since <= Date.parse(asked.t)) && !this.view.jobs.some((j) => DEBUG_PLAN.test(j.purpose.key) && j.startedAt >= Date.parse(asked.t));
    const these = ask ? groups : at(this.s.step) > at("verify on try") || this.noStackComing() ? groups.filter((g) => !this.reproPushes(g).some(({ p }) => !p.withdrawn && p.declined !== "discarded")) : [];
    if (!these.length || pendingDebugPush(this.s, this.view)) return;
    const st = this.liveStacks()[0];
    // A push of the stack you asked for, not made yet, carries them (its try branch has them): not one of their own as
    // well, which would take them off it. Made, or declined by you, it no longer does.
    const info = st && this.stackInfos.get(st.id);
    const n = this.s.verifyAsked?.length ?? 0;
    const askedStack = info !== undefined && n > 0 && !this.pushedSinceAsk(info, n) && !Object.values(this.s.pushes).some((p) => p.id.startsWith(`${info.id}-ask${n}-`) && (p.rev || (p.declined !== undefined && !p.withdrawn && !p.replan)));
    if (!ask && askedStack) return;
    const origins = new Set(these.map((g) => this.failureOrigin(g.item)));
    const rev = this.s.rev;
    // One base for them all: the one that has the most under it.
    const origin = st && origins.has("stack") ? "stack" : rev && origins.has("request") ? "request" : origins.has("unskip") ? "unskip" : "central";
    // The commits of the try push the request was asked with go on top too (the jobs they add), unless they're the base.
    const tryWith = typeof this.s.config.tryWith === "string" ? this.s.config.tryWith : undefined;
    const pushCommits = origin === "request" && tryWith === rev ? { shas: this.requestDebugCommits() } : this.tryWithBranch(st && this.stackInfos.get(st.id)?.hash);
    if (pushCommits === null) return;
    const withShas = pushCommits?.shas ?? [];
    let base = st?.base ?? this.config.baseRef;
    let onto = "central";
    let extra: { item: ItemView; commits: string[] }[] = [];
    if (origin === "stack") [base, onto] = [st!.branch, "the stack"];
    else if (origin === "request") {
      const imported = this.importedPush(rev!);
      if (!imported) return;
      [base, onto] = [imported.branch, `try push ${rev!.slice(0, 12)}'s commits`];
    } else if (origin === "unskip") {
      // The un-skip push carried the skip-if removals: the annotations group's DEBUG commit, on top of the stack (which
      // has its annotation patches) when there's one.
      const removals = this.debugCommit();
      if (removals) extra = [{ item: this.s.items[ANNOTATIONS_ITEM], commits: [removals] }];
      if (st) base = st.branch;
      onto = `${st ? "the stack" : "central"}${removals ? " with the skip-if removals" : ""}`;
    }
    // Each push you ask for gets a plan of its own, even for commits pushed or planned before (one it replaced).
    const again = these.filter((g) => this.ownPlan(g));
    const h = shortHash([onto, ...these.map((g) => `${g.item.id}=${g.commits.join(",")}`), ...(ask ? [asked!.t] : [])]).slice(0, 6);
    let wt = st?.worktree;
    if (!wt) {
      const made = this.want("wt:debug", () => this.worktree(`${this.s.id}-debug`, {}, "none"));
      if (!made) return;
      wt = this.out<{ path: string }>(made).path;
    }
    const branch = this.onTop({ id: "debug", wt, where: onto, ...(st && wt === st.worktree ? { stack: st.id } : {}) }, h, `${this.s.id}-debug-${h}`, base, [...extra, ...these], withShas);
    if (!branch) return;
    const failuresFile = dataPath(this.config, this.s.id, `failures-debug-${h}.json`);
    const pushesFile = dataPath(this.config, this.s.id, `pushes-debug-${h}.json`);
    const made = [
      ...Object.values(this.s.pushes).filter((p) => p.rev).map((p) => ({ push: p.id, purpose: p.purpose, command: p.command, rev: p.rev, result: p.result ?? "running", summary: p.summary })),
      ...this.answeredByUser((p) => DEBUG_PUSH.test(p.id)),
    ];
    const planned = this.planPushes(
      `plan:debug:${h}`,
      {
        goal: `reproduce the failures below with their DEBUG commits, which log (and widen) them, on top of ${onto === "central" ? "central (the branch has only them)" : onto}: their authors need the logs. Run what each one's author says its push must run (\`itsAuthorSays\`: its jobs, its build), whatever its configs; for one without, the jobs where its test failed (its configs), repeated enough to see the failure; nothing else. Its scope is "debug"${again.length ? `. The user asked for another push of these DEBUG commits, already pushed (in the pushes already made): plan it even though those carried the same commits, with what they lacked (see the user's reasons there)` : ""}`,
        failuresFile,
        initialPushFile: pushesFile,
        branch: branch.branch,
        worktree: wt,
        base,
        since: "",
      },
      {
        cwd: wt,
        purpose: { items: these.map((g) => g.item.id), onto },
        files: [
          { path: failuresFile, content: JSON.stringify(these.map((g) => ({ item: g.item.id, debugCommits: g.commits, toReproduce: true, ...(g.verification ? { itsAuthorSays: g.verification } : {}), ...g.item.group })), null, 2) + "\n" },
          { path: pushesFile, content: JSON.stringify(made, null, 2) + "\n" },
        ],
      },
      (i) => `debug-${h}-${i + 1}`,
      wt,
      undefined,
      undefined,
      onto,
    );
    // Nothing to push, its planner says: the stack's next push carries them, or you tell their authors.
    if (planned && !planned.ids.length) {
      this.raise(`debug-none:${h}`, { action: "No try push planned for the DEBUG commits", detail: `${these.map((g) => groupShortName(g.item.group)).join(", ")}: its planner found nothing to push. Tell their authors what to do, or close these items.` });
    }
  }


  // Like the stack's assembly: a conflict goes to resolve-conflict, then the rest is assembled. One it can't resolve
  // (the approach doesn't fit) asks you on the group's row, and the push waits.
  // The commits of the try push the request was asked with (config tryWith), imported as a branch: undefined without
  // one, null while it's imported. Imported again for each new stack (`fresh`, its hash): those that landed on central
  // since are left out. Then the request's own DEBUG commits (config debugCommits: harness changes its pushes all need,
  // longer timeouts under strace), made on top of them in firefoxRepo and never part of a fix.
  private tryWithBranch(fresh?: string): { branch?: string; shas: string[] } | undefined | null {
    const tryWith = typeof this.s.config.tryWith === "string" ? this.s.config.tryWith : undefined;
    const debug = this.requestDebugCommits();
    if (!tryWith) return debug.length ? { shas: debug } : undefined;
    const imported = this.want(`try-with:${tryWith}${fresh ? `:${fresh}` : ""}`, () => this.cli("try-with", "try.ts", ["import-push", tryWith, "--cwd", this.config.firefoxRepo, "--base", this.config.baseRef, "--branch", `${this.s.id}-try-with`], { cwd: this.config.firefoxRepo }));
    if (!imported) return null;
    const o = this.out<{ branch: string; shas: string[] }>(imported);
    return { branch: o.branch, shas: [...o.shas, ...debug] };
  }

  // The DEBUG commits every push of the request carries: its own (config debugCommits), and those of a push whose
  // failures made work items (foundDebugCommits).
  private requestDebugCommits(): string[] {
    const d = this.s.config.debugCommits;
    const own = Array.isArray(d) ? d.filter((x): x is string => typeof x === "string") : [];
    return [...own, ...this.foundDebugCommits().filter((c) => !own.includes(c))];
  }

  // The DEBUG commits (a work item's author asked try to run them) of a push whose failures made work items still open:
  // what made those tests fail, which their fixes are verified under. Until a push that carries them ends with none of
  // those tests failing.
  private foundDebugMemo?: string[];
  private foundDebugCommits(): string[] {
    return (this.foundDebugMemo ??= this.findFoundDebugCommits());
  }

  private findFoundDebugCommits(): string[] {
    const carried = (p: PushView) => {
      const d = this.view.byKey.get(`dry-run:${p.id}`)?.find(succeeded);
      return d ? this.out<DryRunResult>(d).commits : [];
    };
    const asked = new Set(
      this.view.jobs
        .filter((j) => j.purpose.what === "author" && succeeded(j))
        .flatMap((j) => {
          const r = this.rep<Partial<InvestigateReport>>(j);
          return r.state === "needs a try repro" ? [...(r.tryCommits ?? []), ...(r.commits ?? [])] : [];
        }),
    );
    const out: string[] = [];
    const pushes = Object.values(this.s.pushes).filter((p) => p.rev);
    for (const p of pushes) {
      const tests = Object.values(this.s.items)
        .filter((i) => i.group.foundOn === p.id && !["left as-is", "handed back", "taken over"].includes(i.state))
        .flatMap((i) => i.group.tests);
      if (!tests.length) continue;
      const debug = carried(p).filter((c) => [...asked].some((a) => c.startsWith(a) || a.startsWith(c)));
      if (!debug.length) continue;
      const has = (q: PushView) => debug.every((c) => carried(q).some((x) => x.startsWith(c) || c.startsWith(x)));
      if (pushes.some((q) => q !== p && q.result !== undefined && has(q) && !(q.failing ?? []).some((f) => tests.includes(f.test)))) continue;
      for (const c of debug) if (!out.includes(c)) out.push(c);
    }
    return out;
  }

  private tryBranch(info: StackInfo, base: string, e: string): { branch: string } | undefined {
    const groups = this.debugGroups();
    // A try push whose own commits the fixes need (the jobs they add): on top of the stack, in every push of it.
    const pushCommits = this.tryWithBranch(info.hash);
    if (pushCommits === null) return undefined;
    const withShas = pushCommits?.shas ?? [];
    if (!groups.length && !withShas.length) return { branch: base };
    // By the stack branch's commits, not its authors': a rewrite of the stack, or a patch it took on top since, is a
    // branch of its own.
    const stacked = (this.s.stacks[info.id]?.order ?? []).map((pid) => this.s.patches[pid].sha);
    const h = shortHash([info.hash, e, ...stacked, ...groups.flatMap((g) => g.commits), ...withShas]).slice(0, 6);
    return this.onTop({ id: info.id, wt: info.wt!, where: "the stack", stack: info.id }, h, `${base}-try-${h}`, base, groups, withShas);
  }

  // The groups' DEBUG commits and the try push's (tryWith) assembled on base as branch, in a worktree (its id names
  // the jobs; stack: the stack whose worktree it is).
  private onTop(t: { id: string; wt: string; where: string; stack?: string }, h: string, branch: string, base: string, groups: { item: ItemView; commits: string[] }[], withShas: string[]): { branch: string } | undefined {
    const tryWith = this.s.config.tryWith as string | undefined;
    const shas = [...groups.flatMap((g) => g.commits), ...withShas];
    const purpose = t.stack ? { stack: t.stack } : {};
    let cur = this.want(`try-branch:${t.id}:${h}`, () =>
      this.cli("try-branch", "stack.ts", ["assemble", "--cwd", t.wt, "--branch", branch, "--base", base, "--leave-conflict", ...shas], { cwd: t.wt, purpose }),
    );
    while (cur) {
      const o = this.out<{ conflict?: { sha: string; files: string[] }; remaining?: string[] }>(cur);
      if (!o.conflict) return { branch };
      const { sha, files } = o.conflict;
      // Authors may report short shas; the stack scripts answer with full ones.
      const owner = groups.find((g) => g.commits.some((c) => sha.startsWith(c) || c.startsWith(sha)));
      // One of the try push's commits, central having changed its lines since (import-push gave it as made on the push's
      // base): resolved like a DEBUG commit.
      const pushCommit = !owner && withShas.includes(sha);
      if (!owner && !pushCommit) {
        // Not left in progress: the stack's other jobs run in its worktree.
        if (!this.want(`abort:${cur.job}`, () => this.cli("abort", "sh", ["-c", ABORT_CHERRY_PICK], { cwd: t.wt, purpose }))) return undefined;
        this.raise(`failed:${cur.job}`, { action: tryWith ? `The commits of try push ${tryWith.slice(0, 12)} don't apply on top of ${t.where}` : `${sha.slice(0, 12)} doesn't apply on top of ${t.where}`, detail: `${sha.slice(0, 12)} conflicts in ${files.join(", ")}`, job: cur.job });
        return undefined;
      }
      const res = this.wantAgent(`resolve:${t.id}:try-${h}:${sha}`, "resolve", "resolve-conflict", { sha, base: branch, files: files.join(", ") }, { cwd: t.wt, purpose: { ...purpose, sha } });
      if (!res) return undefined;
      const r = this.rep<ResolveConflictReport>(res);
      if (r.state === "already fixed") {
        if (!this.want(`abort:${res.job}`, () => this.cli("abort", "sh", ["-c", ABORT_CHERRY_PICK], { cwd: t.wt, purpose }))) return undefined;
        // Its item is done with, unless it has a revision still in review (a commit of its that landed already, the
        // base has): that commit is left out, the others go on.
        const reviewed = owner && Object.values(this.s.patches).some((p) => p.item === owner.item.id && p.revision !== undefined && p.review?.status !== "published" && p.review?.status !== "abandoned");
        if (owner && !reviewed) {
          this.setItem(owner.item.id, "left as-is", `already fixed: ${r.explanation}`.slice(0, 300));
          return undefined;
        }
      } else if (r.state !== "resolved" || !r.commit) {
        // Not left in progress: the stack's other jobs run in its worktree.
        if (!this.want(`abort:${res.job}`, () => this.cli("abort", "sh", ["-c", ABORT_CHERRY_PICK], { cwd: t.wt, purpose }))) return undefined;
        this.raise(`failed:${res.job}`, owner ? { action: `Its DEBUG commits don't apply on top of ${t.where}`, detail: r.explanation.slice(0, 500), job: res.job, item: owner.item.id } : { action: this.requestDebugCommits().includes(sha) ? `Its DEBUG commit ${sha.slice(0, 12)} doesn't apply on top of ${t.where}` : `A commit of try push ${tryWith!.slice(0, 12)} doesn't apply on top of ${t.where}`, detail: r.explanation.slice(0, 500), job: res.job });
        return undefined;
      }
      const remaining = o.remaining ?? [];
      if (!remaining.length) return { branch };
      cur = this.want(`try-branch:${t.id}:${h}:after:${sha.slice(0, 12)}`, () =>
        this.cli("try-branch", "stack.ts", ["assemble", "--cwd", t.wt, "--branch", branch, "--leave-conflict", ...remaining], { cwd: t.wt, purpose }),
      );
    }
    return undefined;
  }

  private debugCommit(): string | undefined {
    const author = this.authorJobs(ANNOTATIONS_ITEM).filter(succeeded).at(-1);
    return author && this.rep<WriteAnnotationPatchesReport>(author).debug;
  }

  private verify(): void {
    // Once verified, the stacks' pushes still waiting for you ask nothing anymore.
    if (at(this.s.step) > at("verify on try") && this.s.step !== "done") {
      for (const push of Object.values(this.s.pushes)) {
        const stack = this.view.byKey.get(`dry-run:${push.id}`)?.[0].purpose.stack;
        if (this.s.needsUser.some((n) => n.key === `approve-push:${push.id}`) && stack && !push.id.startsWith(`${stack}-ask`)) {
          this.event(this.ev("try-declined", { push: push.id, text: "not needed anymore: the stack was verified", by: "factory" }));
        }
      }
    }
    // Every verification push's failures are routed, also those of a stack being redone (its other authors still
    // need to hear about theirs), and those of a push that finished after the request moved on (you submitted
    // while it ran).
    if (this.s.step !== "done") this.reproResults();
    // At whatever step: a push of the stack (yours, say) made while fixes went on is read all the same.
    if (this.s.step === "done") return;
    for (const push of Object.values(this.s.pushes)) {
      const stack = this.view.byKey.get(`dry-run:${push.id}`)?.[0].purpose.stack;
      // Pushes made before this request (a split copies them) are evidence, routed already where they were made.
      if ((this.view.pushedAt.get(push.id) ?? Infinity) < Date.parse(this.s.createdAt)) continue;
      if (stack && this.s.stacks[stack] && push.rev) this.routeTryFailures(push.id, this.carried(push.id, stack));
    }
    // Those asked of you before the factory settled them itself: settled now, from what the flag and its author said.
    for (const n of this.s.needsUser.filter((x) => x.key.startsWith("disowned:") && x.action === "Its author says these try failures aren't its patch's" && x.item && x.job)) {
      const push = n.key.split(":")[1];
      const job = this.jobById(n.job);
      if (!this.s.pushes[push]?.rev || !job) continue;
      const { failures, answer } = disownedFlag(n.detail ?? "");
      const rep = this.rep<{ disagreement?: string; summary?: string }>(job);
      const lines = failures.map((f) => `- ${f.line}`);
      const mine = Object.values(this.s.patches).filter((p) => p.item === n.item);
      this.settleDisowned(push, n.item!, mine, failures.map((f) => ({ test: f.test, verdict: "broken by patch" as const, evidence: f.line })), lines, rep.disagreement ?? rep.summary ?? answer, job);
    }
    // No push on try or about to be (none approved and not made, none made and not finished): its items aren't "on
    // try", also between the stack's pushes while it's verified. Not a push of DEBUG commits of their own: it verifies
    // nothing.
    const pending = Object.values(this.s.pushes).some((p) => !DEBUG_PUSH.test(p.id) && (p.rev !== undefined ? p.result === undefined : this.view.done.has(`approve-push:${p.id}`) && p.declined === undefined));
    if (!pending) for (const item of Object.values(this.s.items)) if (item.state === "in try") this.setItem(item.id, this.submittedItem(item.id) ? "waiting for review" : "in stack");
    if (this.s.step !== "verify on try") {
      this.askedVerify(new Set([...this.changedSinceTry(), ...this.fixesToVerify()]));
      return;
    }
    // A push you ask for while the stack is verified gets planned now, not with its next verification.
    this.askedVerify(new Set());
    // An un-skip push may still add groups to the stack: verifying it waits for the work list to read its results, once
    // half its tests ran or after 2 h, as the work list does: a slow pool doesn't hold it up. What its final run adds
    // gets a verification of its own.
    if (this.workListUnread) return;
    // A stack waiting for an item to settle takes new fixes first: its pushes waiting for your approval lack them.
    for (const st of this.liveStacks().filter((x) => !this.stackInfos.has(x.id))) {
      for (const push of Object.values(this.s.pushes)) {
        if (this.view.byKey.get(`dry-run:${push.id}`)?.[0].purpose.stack === st.id && this.s.needsUser.some((n) => n.key === `approve-push:${push.id}`)) {
          this.event(this.ev("try-declined", { push: push.id, text: HELD_STACK, by: "factory" }));
        }
      }
    }
    let green = this.stackInfos.size > 0;
    for (const info of this.stackInfos.values()) {
      const plan = info.ready ? this.verifyPushes(info) : undefined;
      // Pushes still waiting for your approval that aren't in the current plan (planned for code the stack no longer
      // has, or by an earlier version of the factory) ask nothing anymore. An approved one may be being pushed.
      for (const push of Object.values(this.s.pushes)) {
        const stack = this.view.byKey.get(`dry-run:${push.id}`)?.[0].purpose.stack;
        const current = plan ? plan.ids.includes(push.id) : push.id.startsWith(`${this.verifyPrefix(info)}-`);
        if (stack === info.id && this.s.needsUser.some((n) => n.key === `approve-push:${push.id}`) && !current) {
          this.event(this.ev("try-declined", { push: push.id, text: "not needed anymore: the stack changed since it was planned", by: "factory" }));
        }
      }
      if (!plan || !this.stackGreen(info, plan.made)) green = false;
      // Its planner planned nothing, and the stack's pushes so far, finished and triaged, don't pass: nothing moves on
      // until you say what to do.
      const key = `no-push:${this.verifyPrefix(info)}`;
      const failing = plan?.ids.length === 0 ? this.madePushes(info.id).map((id) => this.s.pushes[id]).filter((p) => p.result !== "green" && !this.passing.has(p.id)) : [];
      if (failing.length && failing.every((p) => p.result !== undefined && this.blamed.has(p.id))) {
        this.raise(key, { action: "No try push planned, and the stack's pushes so far aren't green", detail: `${failing.map((p) => `${p.rev!.slice(0, 12)} (${p.summary?.split(":")[0] ?? p.result})`).join(", ")}. Its planner judged that they already cover what changed since. Tell the factory what to do.`, stack: info.id });
      } else this.clear(key);
    }
    if (green) {
      // Verified: no longer "on try".
      for (const info of this.stackInfos.values()) for (const p of info.patches) if (this.s.items[p.item]?.state === "in try") this.setItem(p.item, "in stack");
      this.setStep("meta bug");
    }
  }

  // Past verification, an author's fix for failures a push of the stack found must be green on try before it lands
  // (resubmitting it is your call, before or after). Its patches, the new ones too, wait for that push from its report
  // on; the push is asked for once it's reviewed and back for review. Rebases and edits answering review comments
  // don't. Returns the asks that stand (earlier versions of the factory raised some for older pushes).
  private fixesToVerify(): Set<string> {
    const asks = new Set<string>();
    for (const j of this.view.jobs) {
      if (j.purpose.reason !== "try" || !j.item || !succeeded(j)) continue;
      const push = /:try:([^:]+)/.exec(j.purpose.key)?.[1];
      const r = this.rep<{ state?: string; commits?: string[] }>(j);
      if (!push || !this.s.pushes[push] || r.state !== "fix verified locally" || !r.commits?.length) continue;
      const own = r.commits.map((_, n) => this.s.patches[patchAt(this.s, j.item!, j.job, n)]).filter((p) => p !== undefined);
      // No run of its author since the push changed its commits ("no change: not mine"): nothing new to verify. A change
      // made since (by an earlier run, for your message) is, even when this answer only points at it.
      const pushed = this.view.pushedAt.get(push) ?? 0;
      if (!this.authorJobs(j.item).some((x) => succeeded(x) && x.startedAt > pushed && x.startedAt <= j.startedAt && this.jobCommits(x).length > 0 && !this.unchangedBy(j.item!, x))) continue;
      const submitted = Math.min(...own.map((p) => (p.submittedAt ? Date.parse(p.submittedAt) : Infinity)));
      if (!((this.view.pushedAt.get(push) ?? 0) > submitted)) continue;
      const rev = this.s.pushes[push].rev ?? push;
      const named = own.filter((p) => p.revision !== undefined).map((p) => `D${p.revision}`);
      const text = `Verify the fix of ${named.join(", ") || j.item} for what try push ${rev} found broken by it (${shortHash([j.job]).slice(0, 4)}): those jobs must be green.`;
      asks.add(text);
      for (const p of own) {
        const t = this.s.tryNeeded[p.id];
        if (!t || (t.job !== j.job && Date.parse(t.at) < j.end!.at)) this.event(this.ev("try-needed", { patch: p.id, why: `its fix for what try push ${rev.slice(0, 12)} found`, ask: text, job: j.job, after: new Date(j.end!.at).toISOString() }));
      }
      if (this.s.items[j.item].state === "waiting for review" && !(this.s.verifyAsked ?? []).includes(text)) this.event(this.ev("verify-asked", { text }));
    }
    // Answered by the push of its ask, or of a later ask carrying it: green (or failing only where it's not to blame).
    for (const [pid, t] of Object.entries(this.s.tryNeeded)) {
      if (t.verified) continue;
      const n = (this.s.verifyAsked ?? []).indexOf(t.ask) + 1;
      if (!n) continue;
      // Pushes since its author answered (asks raised before "after" was recorded: its job's end).
      const answered = t.after ? Date.parse(t.after) : (this.jobById(t.job)?.end?.at ?? Date.parse(t.at));
      const answering = Object.values(this.s.pushes).filter((p) => {
        const k = Number(/-ask(\d+)-/.exec(p.id)?.[1] ?? 0);
        return k >= n && p.rev && (this.view.pushedAt.get(p.id) ?? 0) > answered;
      });
      // Only pushes carrying the fix: one planned before it was in the stack doesn't.
      const carries = (id: PushId) => this.carries(id, pid);
      const k = Math.max(0, ...answering.filter((p) => carries(p.id)).map((p) => Number(/-ask(\d+)-/.exec(p.id)![1])));
      const latest = answering.filter((p) => p.id.includes(`-ask${k}-`));
      if (k && latest.some((p) => carries(p.id)) && latest.every((p) => this.clearOf(p.id, pid))) this.event(this.ev("try-verified", { patch: pid }));
      // You declined its ask's push, none of them made: it lands without one, as when no push would verify it.
      const its = Object.values(this.s.pushes).filter((p) => p.id.includes(`-ask${n}-`));
      if (its.some((p) => p.declined !== undefined && !p.withdrawn && !p.replan) && !its.some((p) => p.rev || p.declined === undefined || p.replan)) {
        this.event(this.ev("try-verified", { patch: pid }));
        continue;
      }
      // Its ask was answered by pushes made before the fix was in the stack: asked again, now that it is.
      const again = `${t.ask} The push made for it before didn't carry the fix: this one must.`;
      const p = this.s.patches[pid];
      if (!k && answering.length && p?.item && this.s.items[p.item]?.state === "waiting for review") {
        if (!asks.has(again) && !(this.s.verifyAsked ?? []).includes(again)) this.event(this.ev("verify-asked", { text: again }));
        asks.add(again);
      }
      if ((this.s.verifyAsked ?? []).includes(again)) asks.add(again);
    }
    return asks;
  }

  // A push clears a patch when none of its failures point at the patch's group: green, or its failures read and
  // pointing elsewhere (another group's, pre-existing, infra).
  private clearOf(push: PushId, pid: PatchId): boolean {
    if (this.s.pushes[push]?.result === "green" || this.passing.has(push)) return true;
    const blamed = this.blamed.get(push);
    const item = this.s.patches[pid]?.item;
    return blamed !== undefined && item !== undefined && (!blamed.has(item) || (this.s.followUps ?? []).includes(`${push} ${item}`));
  }

  // Whether a push had a patch's fix for what try found: one of the commits it has been since, or the one it is (asked
  // after the fact, it has no others).
  // Whether the push had this patch, under any sha it has had (rebases since change it). Without the dry run's commits
  // (pushes from before dry runs listed them), it's taken as having it.
  private pushed(push: PushId, pid: PatchId): boolean {
    const d = this.view.byKey.get(`dry-run:${push}`)?.find(succeeded);
    const commits = d && this.out<DryRunResult>(d).commits;
    if (!commits?.length) return true;
    const shas = [...(this.s.patchShas[pid] ?? []), this.s.patches[pid].sha];
    return commits.some((c) => shas.some((sha) => sha.startsWith(c) || c.startsWith(sha)));
  }

  // The patches a push carried, in its order: one made since can't be what broke it, and one that left the stack since
  // still did what it did there (its failures stay its own rather than fall on another patch, or become new).
  // Without its commits, the stack's.
  private carried(push: PushId, stack: string): PatchView[] {
    const d = this.view.byKey.get(`dry-run:${push}`)?.find(succeeded);
    const commits = d ? this.out<DryRunResult>(d).commits : [];
    if (!commits.length) return this.s.stacks[stack].order.map((pid) => this.s.patches[pid]);
    // The first commit that starts with one of its shas, or that one of them starts with.
    const at = (p: PatchView) => {
      const n = Math.min(patchPlace(commits, p.id, this.s.patchShas[p.id] ?? []), commitPlace(commits)(p.sha));
      return n === Infinity ? -1 : n;
    };
    return Object.values(this.s.patches)
      .map((p) => ({ p, n: at(p) }))
      .filter((x) => x.n >= 0)
      .sort((a, b) => a.n - b.n)
      .map((x) => x.p);
  }

  private carries(push: PushId, pid: PatchId): boolean {
    const d = this.view.byKey.get(`dry-run:${push}`)?.find(succeeded);
    // Every commit it has been from the one its author reported on (rebases and rewrites since keep the fix).
    const t = this.s.tryNeeded[pid];
    const job = t && this.jobById(t.job);
    const p = this.s.patches[pid];
    const reported = job && p.item ? this.rep<{ commits?: string[] }>(job).commits?.[patchIndex(this.s, p.item, job.job, pid)] : undefined;
    const hist = this.s.patchShas[pid] ?? [];
    const from = reported ? hist.findIndex((sha) => sha.startsWith(reported)) : -1;
    const shas = [...(from >= 0 ? hist.slice(from) : []), ...(t?.shas ?? []), p.sha];
    return d !== undefined && this.out<DryRunResult>(d).commits.some((c) => shas.some((sha) => sha.startsWith(c) || c.startsWith(sha)));
  }

  // A patch try verified whose author changed its code since (for your review comment, its nits after), no push
  // having had that code: the stack goes to try again, its planner picking the jobs where its test failed. A reworded
  // commit has the same code (git patch-id).
  private changedSinceTry(): Set<string> {
    const standing = new Set<string>();
    // Made, or on its way (approved and being pushed, landing at Lando): what it has needs no other push.
    const made = Object.values(this.s.pushes).filter((x) => !DEBUG_PUSH.test(x.id) && (x.rev !== undefined || this.view.byKey.get(`push:${x.id}`)?.some((j) => !j.end || succeeded(j))));
    // A pushed commit is also the one it was cherry-picked from onto its try branch (a push of an item's commits on
    // today's central, say), or the conflicting commit its resolution stands for.
    const from = new Map<string, string>();
    for (const j of this.view.jobs.filter(succeeded)) {
      if (j.purpose.what === "try-branch") for (const c of this.out<{ commits?: { sha: string; newSha: string }[] }>(j).commits ?? []) from.set(c.newSha, c.sha);
      else if (j.purpose.what === "resolve" && j.purpose.sha && j.purpose.key.includes(":try-")) {
        const r = this.rep<ResolveConflictReport>(j);
        if (r.state === "resolved" && r.commit) from.set(r.commit, j.purpose.sha);
      }
    }
    const same = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);
    const pushed = (shas: string[]) =>
      made.some((x) => {
        const d = this.view.byKey.get(`dry-run:${x.id}`)?.find(succeeded);
        const commits = d === undefined ? [] : this.out<DryRunResult>(d).commits.flatMap((c) => [c, ...[...from].filter(([n]) => same(n, c)).map(([, o]) => o)]);
        return commits.some((c) => shas.some((sha) => same(sha, c)));
      });
    for (const st of this.liveStacks()) {
      for (const p of st.order.map((pid) => this.s.patches[pid])) {
        if (!p.item || this.s.landedAt[p.id] || (this.s.tryNeeded[p.id] && !this.s.tryNeeded[p.id].verified)) continue;
        const index = (j: JobRecord) => patchIndex(this.s, p.item!, j.job, p.id);
        const runs = this.authorJobs(p.item).filter((j) => succeeded(j) && this.jobCommits(j)[index(j)] !== undefined);
        const code = (j: JobRecord) => {
          const imp = this.view.byKey.get(`import:${j.job}`)?.find(succeeded);
          return imp ? this.out<ImportedCommit[]>(imp)[index(j)]?.patchId : undefined;
        };
        const last = runs.at(-1);
        // A fix for what try found, once on Phabricator: fixesToVerify asks for its push.
        if (!last || (last.purpose.reason === "try" && p.submittedAt !== undefined) || !code(last)) continue;
        // Its first run with this code: its commit and every one since (rebases, rewrites) are this code.
        let first = runs.length - 1;
        while (first > 0 && code(runs[first - 1]) === code(last)) first--;
        const hist = this.s.patchShas[p.id] ?? [p.sha];
        const since = this.jobCommits(runs[first])[index(runs[first])];
        const from = hist.findIndex((x) => x.startsWith(since) || since.startsWith(x));

        if (first === 0 || from < 0 || pushed(hist.slice(from)) || !pushed(hist.slice(0, from))) continue;
        // What a reviewer asked for (on Phabricator, a critical reviewer's findings and nits, your comments or messages,
        // a lint or bug round) is a change of its own: its author asks for a push (tryRequest) when it's significant, a
        // new test say. So is the skip-if removal made from what try ran. Unless the patch was backed out before: try
        // didn't check it enough then.
        if ((runs[first].name === "address-review" || REVIEW_CHANGES.includes(runs[first].purpose.reason ?? "")) && !this.s.backouts[p.id]) continue;
        // Asked once per change of its code (its run): one asked before under another name of the patch (its title,
        // then its revision once submitted) is the same ask, and its push still stands.
        const run = `, whose author changed its code since its last try push (${shortHash([runs[first].job]).slice(0, 4)}):`;
        const asked = (this.s.verifyAsked ?? []).find((t) => t.includes(run));
        const text = asked ?? `Verify ${p.revision !== undefined ? `D${p.revision}` : p.title}${run} the jobs where its test failed must be green.`;
        standing.add(text);
        if (!asked) this.event(this.ev("verify-asked", { text }));
      }
    }
    return standing;
  }

  // A push of the stack other than ask k's own, planned after ask k and made: it had the stack as it was then.
  private pushedSinceAsk(info: StackInfo, k: number): boolean {
    const at = this.view.askedAt[k - 1];
    return this.madePushes(info.id).some((id) => !id.startsWith(`${info.id}-ask${k}-`) && (this.view.byKey.get(`dry-run:${id}`)?.[0].startedAt ?? 0) > at);
  }

  // The asks for a push of the stack (yours, verify-stack) no push of it answered yet: its verification pushes carry them,
  // but those planned on their own (askedVerify).
  private openAsks(info: StackInfo): string[] {
    const planner = (t: string) => /^Verify the fix of .* found broken by it \(/.test(t) || /, whose author changed its code since its last try push \(/.test(t);
    const ownPlan = (k: number) => this.jobsKeyed(`plan:verify:${info.id}:`).some((j) => j.purpose.key.includes(`:ask${k}`));
    return (this.s.verifyAsked ?? []).filter((t, i) => !planner(t) && !ownPlan(i + 1) && !this.pushedSinceAsk(info, i + 1) && !Object.values(this.s.pushes).some((p) => p.id.startsWith(`${info.id}-ask${i + 1}-`) && p.rev));
  }

  // Ask k came after the stack's latest verification plan (not one of an ask's) was planned: that plan doesn't carry it.
  // Before its first one, its first one carries it.
  private askedSinceVerifyPlan(info: StackInfo, k: number): boolean {
    const plan = this.jobsKeyed(`plan:verify:${info.id}:`).findLast((j) => !/:ask\d+/.test(j.purpose.key));
    return plan !== undefined && this.view.askedAt[k - 1] > plan.startedAt;
  }

  // You asked for a try push of the stack as it stands (verify-stack): planned at whatever step it's at, once per ask,
  // when its authors are done. Its failures are routed like any verification push's; the step stays.
  private askedVerify(plannerAsks: Set<string>): void {
    const n = this.s.verifyAsked?.length ?? 0;
    if (!n || at(this.s.step) < at("verify on try")) return;
    for (const info of [...this.stackInfos.values(), ...this.heldStacks.values()]) {
      // Verified now: an ask its current plan carries (asked before it was planned) is answered by that plan's pushes.
      if (this.s.step === "verify on try" && !this.askedSinceVerifyPlan(info, n)) continue;
      const answeredBy = (k: number) => Object.values(this.s.pushes).some((p) => p.id.startsWith(`${info.id}-ask${k}-`) && (p.rev || (p.declined !== undefined && !p.withdrawn && !p.replan)));
      // An ask is answered by its push or a later ask's, or by any push of the stack planned after it (one asked before
      // the stack was verified: its verification pushes are planned with it).
      const answered = (k: number) => this.pushedSinceAsk(info, k) || Array.from({ length: n - k + 1 }, (_, i) => k + i).some(answeredBy);
      // The latest ask's push carries the earlier ones no push answered (several fixes asking at once).
      // Those the planner asked for stand while their reason does: a later change of the same patch, or a push made
      // with its code, answers one.
      const stands = (t: string) => !(/^Verify the fix of .* found broken by it \(/.test(t) || /, whose author changed its code since its last try push \(/.test(t)) || plannerAsks.has(t);
      const texts = this.s.verifyAsked!.filter((t, i) => stands(t) && (i === n - 1 ? !this.pushedSinceAsk(info, n) : !answered(i + 1)));
      if (!texts.length) {
        // What it was planned for no longer stands (a push since had that code): still waiting for you, it goes.
        for (const push of Object.values(this.s.pushes)) {
          if (push.id.startsWith(`${info.id}-ask${n}-`) && this.s.needsUser.some((x) => x.key === `approve-push:${push.id}`)) {
            this.event(this.ev("try-declined", { push: push.id, text: "not needed anymore: a push since has what it was asked for", by: "factory" }));
          }
        }
        continue;
      }
      const ask = { n, text: texts.join("\n") };
      const all = `${info.id}-ask${n}-`;
      // Made, or declined by you: that ask is answered, and a later change to the stack waits for your next one. One you
      // asked to revise isn't declined: its planner revises it.
      if (Object.values(this.s.pushes).some((p) => p.id.startsWith(all) && (p.rev || (p.declined !== undefined && !p.withdrawn && !p.replan)))) continue;
      // Its authors still at work (on more of what the last push found, or for you), or a failure no author owns waiting
      // for you: one push carries all their fixes.
      if (info.patches.some((x) => this.authorJobs(x.item).some((j) => !j.end) || this.jobsOf("settle").some((j) => j.purpose.item === x.item && !j.end) || this.s.needsUser.some((n) => n.key.startsWith("disowned:") && n.item === x.item))) continue;
      const plan = this.verifyPushes(info, ask);
      // Its planner found nothing in the stack fixes what the last push found: no push will verify those fixes. You
      // decide whether they land without it (or tell their authors).
      const none = plan?.ids.length === 0 ? this.jobsKeyed(`plan:verify:${info.id}:`).findLast((j) => j.purpose.key.includes(`:ask${n}`) && succeeded(j)) : undefined;
      if (none && this.rep<PlanTryPushesReport>(none).pushes.length === 0) {
        const how = (this.rep<PlanTryPushesReport>(none).regressions ?? []).map((x) => x.how).join(" ");
        for (const x of info.patches) {
          const t = this.s.tryNeeded[x.id];
          if (!t || t.verified || !texts.includes(t.ask)) continue;
          const key = `try-waive:${x.id}:${t.job}`;
          if (this.view.dismissed.has(key)) this.event(this.ev("try-verified", { patch: x.id }));
          else this.raise(key, { action: `No try push will verify D${this.s.patches[x.id].revision}: nothing in the stack fixes what ${t.why.replace(/^its fix for what /, "")}`, detail: `Dismiss to let it land without one, or tell its author. ${how}`.slice(0, 600), patch: x.id, item: x.item });
        }
      }
      for (const push of Object.values(this.s.pushes)) {
        if (push.id.startsWith(all) && plan && !plan.ids.includes(push.id) && this.s.needsUser.some((x) => x.key === `approve-push:${push.id}`)) {
          this.event(this.ev("try-declined", { push: push.id, text: "not needed anymore: the stack changed since it was planned", by: "factory" }));
        }
        // An earlier ask's push still waiting: this ask's plan carries what it asked.
        const k = Number(new RegExp(`^${info.id}-ask(\\d+)-`).exec(push.id)?.[1] ?? n);
        if (plan?.ids.length && k < n && this.s.needsUser.some((x) => x.key === `approve-push:${push.id}`)) {
          this.event(this.ev("try-declined", { push: push.id, text: `not needed anymore: the push for ask ${n} carries what it asked`, by: "factory" }));
        }
      }
    }
  }

  // Each push by its full hash and summary. Green only means every job passed: a test that failed then passed on retry
  // inside its job doesn't show (fx-tests try --all-jobs finds it).
  private pushResults(ids: PushId[]): string {
    return ids.map((id) => `${this.s.pushes[id].rev} (${this.s.pushes[id].summary ?? this.s.pushes[id].result})`).join(", ");
  }

  // The authors whose DEBUG commits went to try get the results, once every push that carried them (reproPushes: the
  // stack's, or one of their own) has finished, whatever the step (the stack may be verified before an earlier push of
  // it ends). A push of their own being planned is waited for too.
  private reproResults(): void {
    for (const g of this.reproGroups()) {
      if (this.authorJobs(g.item.id).some((j) => j.purpose.reason === "repro" && j.startedAt >= g.since)) continue;
      const own = this.ownPlan(g);
      if (own && pendingDebugPush(this.s, this.view, own.purpose.key)) continue;
      const dries = this.reproPushes(g);
      const ids = dries.map((x) => x.p.id);
      const made = dries.filter((x) => !x.dup && x.p.declined === undefined);
      if (!ids.length || made.some((x) => x.p.result === undefined)) continue;
      // Pushes discarded (or withdrawn by the factory) say nothing: the DEBUG commits wait for the stack's next push.
      // Only your reason for declining one goes to them.
      // Nor one you asked to revise: its revision carries them.
      const declined = dries.filter((x) => x.p.declined !== undefined && x.p.declined !== "discarded" && !x.p.withdrawn && !x.p.replan);
      if (!made.length && !declined.length) continue;
      const onto = [...new Set(made.map((x) => x.onto))];
      const where = onto.length !== 1 ? "" : onto[0] === "central" ? " on top of central, without the stack" : ` on top of ${onto[0]}`;
      const message = made.length
        ? `The factory pushed your DEBUG commits to try${where}: ${this.pushResults(made.map((x) => x.p.id))}. Read the results with fx-tests (\`fx-tests try <rev>\`, with \`--all-jobs\` for the tests that failed then passed on retry inside a green job); the failed jobs' logs are under ${artifactsDir(this.config)}/<task id>. Say in your reproduction file whether it reproduced, and how often. Then drop your DEBUG commits and fix it as usual, with the reproduction "on try"; or, if it didn't reproduce, report "not reproduced". End with the JSON report again.`
        : `The user declined ${declined[0].own ? "the try push of your DEBUG commits" : "the stack's try push your DEBUG commits were to go on"}: “${declined[0].p.declined}”. Go on from what you know: fix it if you can show the cause, or report "not reproduced". End with the JSON report again.`;
      this.resumeAuthor(g.item.id, `author:${g.item.id}${this.itemEpoch(g.item.id)}:repro:${shortHash([...g.commits, ...ids]).slice(0, 8)}`, "repro", message);
    }
  }

  // The tests that failed in each push, as the latest read of its results (its final one once there) found them, for
  // its row to say where each went, whatever the step. One whose results nothing read (a push an author asked for, or
  // of DEBUG commits: its author reads them) is read once it finished with failures.
  private recordFailing(): void {
    for (const p of Object.values(this.s.pushes)) {
      const reads = this.jobsKeyed(`try-table:${p.id}:`);
      const others = [...reads.map((j) => j.purpose.key), ...[...this.startedKeys].filter((k) => k.startsWith(`try-table:${p.id}:`))].filter((k) => k !== `try-table:${p.id}:final`);
      if (!others.length && p.rev && p.result === "failures") this.want(`try-table:${p.id}:final`, () => this.cli("try-table", "failures.ts", ["try-table", p.rev!], { purpose: { push: p.id } }));
      // While it runs, read again every 10 min as its jobs finish, for its row: triage still reads its early and final
      // runs only.
      const last = reads.at(-1);
      if (p.rev && p.result === undefined && p.progress && last?.end !== undefined && this.ctx.now - last.startedAt >= SHOWN_READ_MS) {
        this.want(`try-table:${p.id}:seen-${p.progress.done}`, () => this.cli("try-table", "failures.ts", ["try-table", p.rev!], { purpose: { push: p.id } }));
      }
      const done = reads.filter(succeeded);
      const read = done.findLast((j) => j.purpose.key.split(":")[2].startsWith("final")) ?? done.at(-1);
      if (read) this.recordTable(p.id, read.purpose.key.split(":")[2], this.out<TryTable>(read));
    }
  }

  private recordTable(push: PushId, run: string, t: TryTable): void {
    const p = this.s.pushes[push];
    const { failing, json } = failingOf(t);
    if (p.failing && JSON.stringify(p.failing) === json) return;
    this.event(this.ev("try-tests", { push, run, failing }));
  }


  private routeTryFailures(push: PushId, patches: PatchView[]): void {
    const p = this.s.pushes[push];
    for (const run of this.pushRuns(push, this.triageEpoch(push))) {
      const table = this.want(`try-table:${push}:${run}`, () => this.cli("try-table", "failures.ts", ["try-table", p.rev!], { purpose: { push } }));
      if (!table) continue;
      const t = this.out<TryTable>(table);
      const byItem = new Map<ItemId, TryRow[]>();
      const unmatched: TryRow[] = [];
      // A DEBUG group's test failing is its results (reproResults), not a failure of the stack.
      // Its author may already have been resumed with the results (at the push's end, before this table was read).
      const pushedAt = this.view.pushedAt.get(push) ?? Infinity;
      const resumed = (i: ItemView) => this.authorJobs(i.id).some((j) => j.purpose.reason === "repro" && j.purpose.key.includes(":repro:") && j.startedAt >= pushedAt);
      const repro = new Set(Object.values(this.s.items).filter((i) => i.state === "waiting for a try repro" || resumed(i)).flatMap((i) => i.group.tests));
      for (const row of t.rows.filter((r) => r.result === "fail" && !repro.has(r.test))) {
        const item = this.matchPatch(row.test, patches)?.item;
        if (item) byItem.set(item, [...(byItem.get(item) ?? []), row]);
        else unmatched.push(row);
      }
      // The final run tells an author only what the early one didn't.
      const line = (r: TryRow) => `- ${r.test} on ${r.config}: ${r.failures.join(" | ").slice(0, 300)} (tasks ${r.taskIds.join(", ")})`;
      const early = run.startsWith("final") ? this.view.byKey.get(`try-table:${push}:${run.replace(/^final/, "early")}`)?.find(succeeded) : undefined;
      const told = new Set(early ? this.out<TryTable>(early).rows.filter((r) => r.result === "fail").map((r) => `${r.test} ${r.config}`) : []);
      let authorsOwn = false;
      // What authors answered about failures pinned on their patches: the final run's triage reads it.
      const said: { test: string; item: ItemId; said: string; at: number }[] = [];
      for (const [item, rows] of byItem) {
        const fresh = rows.filter((r) => !told.has(`${r.test} ${r.config}`));
        // A closed item's author isn't resumed: its patch left the stack.
        if (fresh.length && !TERMINAL.includes(this.s.items[item]?.state)) this.routeToAuthor(item, push, fresh.map(line), early ? ":final" : "");
        // An author that says they aren't its patch's: triaged like the others.
        let disowned = false;
        for (const suffix of ["", ":final"]) {
          const r = this.view.byKey.get(`author:${item}${this.itemEpoch(item)}:try:${push}${suffix}`)?.find(succeeded);
          const disagreement = r && this.rep<{ disagreement?: string }>(r).disagreement;
          if (disagreement) {
            unmatched.push(...rows.filter((x) => !unmatched.includes(x)));
            for (const x of rows) said.push({ test: x.test, item, said: disagreement, at: r.end!.at });
            disowned = true;
          }
        }
        if (!disowned) authorsOwn = true;
      }
      // The final run passes when its only failures are pre-existing or infra: no author's to fix.
      const final = run.startsWith("final");
      const own = new Set([...byItem.keys()].filter((i) => !unmatched.some((r) => byItem.get(i)!.includes(r))));
      if (unmatched.length === 0 && t.unparsed.length === 0) {
        if (final && !authorsOwn) this.passing.add(push);
        if (final) this.blamed.set(push, own);
        continue;
      }
      const file = dataPath(this.config, this.s.id, `triage-${push}-${run}.json`);
      if (final) {
        const early = this.view.byKey.get(`triage:${push}:${run.replace(/^final/, "early")}:v2`)?.find(succeeded);
        for (const c of early ? this.rep<TriageTryReport>(early).cells : []) {
          const item = c.verdict === "broken by patch" && c.patch ? (this.s.patches[c.patch] ?? this.patchBySha(c.patch))?.item : undefined;
          const a = item && this.view.byKey.get(`author:${item}${this.itemEpoch(item)}:try:${push}`)?.find(succeeded);
          const disagreement = a && this.rep<{ disagreement?: string }>(a).disagreement;
          if (item && c.test && disagreement && !said.some((x) => x.test === c.test && x.item === item)) said.push({ test: c.test, item, said: disagreement, at: a.end!.at });
        }
      }
      // Once per run of the push, then again for an author's answer since (rows it handed back, an answer about a
      // failure the early run's triage pinned on its patch): not for the stack changing, which only changes which
      // patch a row matches.
      // v2: with the stack's patches, and pre-existing only when shown on central.
      const base = `triage:${push}:${run}:v2`;
      const last = [...this.view.byKey].filter(([k]) => k === base || k.startsWith(`${base}:`)).flatMap(([, jobs]) => jobs.filter(succeeded)).sort((a, b) => a.startedAt - b.startedAt).at(-1);
      const answered = said.filter((x) => !last || x.at > last.startedAt);
      const key = `${base}${said.length ? `:said-${shortHash(said.map((x) => `${x.test} ${x.item} ${x.said}`)).slice(0, 6)}` : ""}`;
      const authorsSaid = said.map((x) => ({ test: x.test, patches: patches.filter((q) => q.item === x.item).map((q) => q.id), said: x.said }));
      const triage = last && !answered.length ? last : this.wantAgent(key, "triage", "triage-try", { rev: p.rev!, goal: p.purpose || "verify the stack", tableFile: file, logsDir: artifactsDir(this.config) }, {
        purpose: { push },
        files: [{ path: file, content: JSON.stringify({ rev: p.rev, patches: patches.map((x) => ({ id: x.id, sha: x.sha, title: x.title, files: this.patchFiles(x) })), rows: unmatched, unparsed: t.unparsed, ...(authorsSaid.length ? { authorsSaid } : {}) }, null, 2) + "\n" }],
      });
      if (!triage) continue;
      const report = this.rep<TriageTryReport>(triage);
      // A test none of its patches is for, that another request has a work item for, is left to that request
      // (itemsFromTriage): no fix of this stack's to wait for.
      // So is an intermittent one, outside a burndown.
      const leftElsewhere = (c: TriageTryReport["cells"][number]) =>
        c.verdict === "still failing" && !c.patch && c.test !== undefined && !this.matchPatch(c.test, patches) && (this.ctx.testElsewhere?.(c.test, this.s.id) !== undefined || this.intermittent(c.test, t.rows));
      if (final && !authorsOwn && report.cells.every((c) => BENIGN.has(c.verdict) || leftElsewhere(c))) this.passing.add(push);
      if (final) this.blamed.set(push, new Set([...own, ...report.cells.flatMap((c) => (c.verdict === "broken by patch" && c.patch ? [(this.s.patches[c.patch] ?? this.patchBySha(c.patch))?.item] : [])).filter((x) => x !== undefined)]));
      // Each author gets the cells pinned on its patch (by id; earlier reports gave a sha), and those "still failing" in
      // a test its patch fixes: its fix doesn't work there. The final run's, under a key of their own, minus what the
      // early run's triage already told.
      const earlyTriage = final ? this.view.byKey.get(`triage:${push}:${run.replace(/^final/, "early")}:v2`)?.find(succeeded) : undefined;
      const toldCells = new Set(earlyTriage ? this.rep<TriageTryReport>(earlyTriage).cells.map((c) => `${c.test} ${c.config}`) : []);
      const cellsOf = new Map<ItemId, TriageTryReport["cells"]>();
      for (const c of report.cells) {
        const item =
          c.verdict === "broken by patch" && c.patch ? (this.s.patches[c.patch] ?? this.patchBySha(c.patch))?.item : c.verdict === "still failing" && c.test ? this.matchPatch(c.test, patches)?.item : undefined;
        if (item) cellsOf.set(item, [...(cellsOf.get(item) ?? []), c]);
      }
      for (const [item, all] of cellsOf) {
        // A push of an older version of its patches: their author changed them since (not the factory's rebases and
        // reorders, which keep what was pushed), which may have fixed what it found. Not a build it broke: nothing ran
        // on it, and its change since may not touch that code; told from the latest push of its patches, once.
        const changed = this.changedSince(item, push);
        const builds = all.filter((c) => c.verdict === "broken by patch" && (c.config ?? "").startsWith("build-"));
        if (changed && (!builds.length || this.latestPushOf(item) !== push)) continue;
        const cells = changed ? builds : all;
        const lines = (list: typeof cells) => list.map((c) => `- ${c.test ?? c.taskId ?? "a job"}${c.config ? ` on ${c.config}` : ""}${c.verdict === "still failing" ? " (still failing with your fix)" : ""}: ${c.evidence}`);
        const fresh = cells.filter((c) => !toldCells.has(`${c.test} ${c.config}`));
        if (fresh.length) this.routeToAuthor(item, push, lines(fresh), `${earlyTriage ? ":final" : ""}${changed ? ":build" : ""}`, changed);
        // Pinned on it again after its author answered them leaving its commits as they were: yours to settle. Each
        // answer covers what it was told: the early run's cells, or (with no early run, or in the final one) all.
        const answer = (x: string) => this.view.byKey.get(`author:${item}${this.itemEpoch(item)}:try:${push}${x}`)?.find(succeeded);
        const disowns = (a: JobRecord | undefined) => a !== undefined && (this.unchangedBy(item, a) || this.rep<{ disagreement?: string }>(a).disagreement !== undefined);
        const early = answer(""), late = answer(":final");
        const [disowned, theirs] = disowns(late) ? [late, cells] : disowns(early) ? [early, earlyTriage ? cells.filter((c) => toldCells.has(`${c.test} ${c.config}`)) : cells] : [undefined, []];
        if (final && disowned && theirs.length && !this.view.done.has(`disowned:${push}:${item}`)) {
          const rep = this.rep<{ summary?: string; disagreement?: string }>(disowned);
          this.settleDisowned(push, item, patches.filter((q) => q.item === item), theirs, lines(theirs), rep.disagreement ?? rep.summary ?? "", disowned);
        }
      }
      this.itemsFromTriage(report, push, t.rows);
    }
  }

  // Two agents disagree: an Opus agent reads the profiles and settles it. Not its patch: those failures are fixed
  // apart, as your "Not its patch" does. Its patch: back to its author with what decided it; an author who still
  // disagrees after that, or a verdict that can't tell, is yours to settle.
  private settleDisowned(push: PushId, item: ItemId, mine: PatchView[], cells: TriageTryReport["cells"], lines: string[], answer: string, disowned: JobRecord): void {
    const key = `disowned:${push}:${item}`;
    const raise = (why: string) => this.raise(key, { action: "Its author says these try failures aren't its patch's, and the factory couldn't settle it", detail: `${lines.join("\n")}\n\nIts author: ${answer}\n\n${why}`, job: disowned.job, item });
    const file = dataPath(this.config, this.s.id, `dispute-${push}-${item}.json`);
    const patch = mine.at(-1);
    if (!patch) return raise("");
    const settle = this.wantAgent(
      `settle:${push}:${item}:${disowned.job}`,
      "settle",
      "settle-disowned",
      { rev: this.s.pushes[push].rev!, patch: patch.title, files: mine.flatMap((x) => this.patchFiles(x)).join(", "), sha: patch.sha, worktree: patch.worktree, disputeFile: file, logsDir: artifactsDir(this.config) },
      { item, purpose: { push, item }, files: [{ path: file, content: JSON.stringify({ failures: cells, authorAnswer: answer }, null, 2) + "\n" }] },
    );
    if (!settle) return;
    const v = this.rep<SettleDisownedReport>(settle);
    if (v.verdict === "unclear") return raise(`Settling it: ${v.reason}`);
    if (v.verdict === "its patch") {
      const again = this.resumeAuthor(item, `author:${item}${this.itemEpoch(item)}:try:${push}:settled`, "try", `Your answer about these try failures was weighed against the triage's, and they are your patch's:\n${lines.join("\n")}\n\nWhat decided it: ${v.reason}\n\nFix them by amending your commit, then end with the JSON report again. If you still think they aren't, leave your commits as they are and say why in \`disagreement\`.`);
      if (again && succeeded(again) && (this.unchangedBy(item, again) || this.rep<{ disagreement?: string }>(again).disagreement !== undefined)) {
        raise(`Settling it: ${v.reason}\n\nIts author, told so: ${this.rep<{ disagreement?: string; summary?: string }>(again).disagreement ?? this.rep<{ summary?: string }>(again).summary ?? ""}`);
      }
      return;
    }
    // Not its patch: a test with an open item of its own has its author told; the others are only noted.
    const blamed = this.s.items[item]?.group.tests[0];
    const same = (a: string, b: string) => a.endsWith(b) || b.endsWith(a);
    const others: string[] = [];
    let waiting = false;
    for (const test of new Set(cells.flatMap((c) => (c.test ? [c.test] : [])))) {
      const owner = Object.values(this.s.items).find((i) => i.id !== item && !TERMINAL.includes(i.state) && i.group.tests.some((t) => same(t, test)));
      if (!owner) {
        others.push(test);
        continue;
      }
      const these = lines.filter((l) => l.startsWith(`- ${test} `));
      const told = `author:${owner.id}${this.itemEpoch(owner.id)}:try:${push}:from-${item}`;
      // Not yet when its author is busy: settled once every one is told.
      if (!this.view.byKey.has(told) && !this.startedKeys.has(told)) waiting = true;
      this.resumeAuthor(owner.id, told, "try", `A try push failed in your test:\n${these.join("\n")}\n\nIts triage pinned this on the fix of ${blamed ?? "another item"}, whose author showed it wasn't its patch's:\n${answer}\n\n${v.reason}\n\nCheck whether your fix covers this failure, and amend it if it doesn't.`);
    }
    // The others are noted: you didn't ask for them, and a push's failures nothing of the stack caused aren't its items.
    if (others.length) this.noteOnce(`Push ${push} failed in ${others.join(", ")}; its triage pinned ${others.length === 1 ? "it" : "them"} on the fix of ${blamed ?? "another item"}, whose author showed ${others.length === 1 ? "it" : "they"} weren't its patch's.`);
    if (!waiting) this.event(this.ev("user-done", { key, byFactory: true }));
  }

  // Whether an author run left its commits as its previous run had them.
  // An author run that changed its commits ended after the push was made.
  private changedSince(item: ItemId, push: PushId): boolean {
    const at = this.view.pushedAt.get(push);
    return at !== undefined && this.authorJobs(item).filter(succeeded).some((j) => j.end!.at > at && this.jobCommits(j).length > 0 && !this.unchangedBy(item, j));
  }

  private unchangedBy(item: ItemId, j: JobRecord): boolean {
    const jobs = this.authorJobs(item).filter(succeeded);
    const before = jobs.slice(0, jobs.findIndex((x) => x.job === j.job)).findLast((x) => this.jobCommits(x).length > 0);
    return before !== undefined && this.jobCommits(before).join() === this.jobCommits(j).join();
  }

  // The latest push that had a version of the item's patches.
  private latestPushOf(item: ItemId): PushId | undefined {
    const shas = Object.values(this.s.patches).filter((p) => p.item === item).flatMap((p) => this.s.patchShas[p.id] ?? [p.sha]);
    const same = (a: string, b: string) => a.startsWith(b.slice(0, 12)) || b.startsWith(a.slice(0, 12));
    const had = Object.values(this.s.pushes).filter((p) => {
      const dry = this.view.byKey.get(`dry-run:${p.id}`)?.find(succeeded);
      return p.rev !== undefined && dry !== undefined && this.out<DryRunResult>(dry).commits.some((c) => shas.some((x) => same(c, x)));
    });
    return had.sort((a, b) => (this.view.pushedAt.get(a.id) ?? 0) - (this.view.pushedAt.get(b.id) ?? 0)).at(-1)?.id;
  }

  // olderVersion: its commits changed since the push (failures it may have fixed).
  private routeToAuthor(item: ItemId, push: PushId, lines: string[], suffix = "", olderVersion = false): void {
    if (this.s.followUps?.includes(`${push} ${item}`)) return;
    // A push that didn't carry the fix its author already made for failures try found: its failures say nothing about
    // that fix, which goes to try in a push of its own.
    if (Object.values(this.s.patches).some((p) => p.item === item && this.s.tryNeeded[p.id] && !this.s.tryNeeded[p.id].verified && !this.carries(push, p.id))) return;
    const which = olderVersion ? " (an earlier version of your commits: check whether your change since fixed them, and fix them if it didn't)" : "";
    this.resumeAuthor(item, `author:${item}${this.itemEpoch(item)}:try:${push}${suffix}`, "try", `Try push ${this.s.pushes[push].rev}${which} found these failures, which point at your patch:\n${lines.join("\n")}\n\nThe logs are under ${artifactsDir(this.config)}/<task id>. Fix them by amending your commit, then end with the JSON report again.`);
  }

  // -------------------------------------------------------------------------
  // 7. Meta bug

  // A patch's bug draft is only a link on its row until step 7: filing is asked once try is green.
  // This takes down any other file-bug ⚑: those earlier versions raised right after the lint, and
  // those of a step 7 that was redone.
  private staleFileBugs(): void {
    const epoch = this.stepEpoch("meta bug");
    // And the ⚑ of a patch whose group dropped it (covered by another patch, left as-is): no bug to file for it.
    const dropped = (pid: PatchId) => TERMINAL.includes(this.s.items[this.s.patches[pid]?.item ?? ""]?.state as ItemState) && this.s.items[this.s.patches[pid].item!].state !== "landed";
    for (const n of this.s.needsUser) {
      if (!n.key.startsWith("file-bug:")) continue;
      if (this.s.step !== "meta bug" || n.key !== fileBugKey(n.patch!, epoch) || dropped(n.patch!)) this.clear(n.key);
    }
  }

  // The meta bug's text, written by an agent from the stack for its reviewers; written again when the stack or its
  // bugs change, until it's filed. One per request: a burndown has one stack.
  private metaDraft(): void {
    // A burndown's, and any other request's you asked for: its meta bug is optional.
    if ((this.s.kind !== "burndown" && !this.s.metaDraftAsked) || at(this.s.step) < at("stack") || this.s.step === "done" || this.s.metaBug?.bug) return;
    const st = this.liveStacks()[0];
    const info = st && this.stackInfos.get(st.id);
    if (!info?.ready) return;
    // Every patch it tracks, those that landed (out of the stack once its base has them) too: test fixes before product
    // fixes (a fix with a product patch is one), as the stack has them otherwise, the landed ones first, as they landed.
    const landed = Object.keys(this.s.landedAt).filter((pid) => !st.order.includes(pid)).sort((a, b) => this.s.landedAt[a].localeCompare(this.s.landedAt[b]));
    const all = [...landed, ...st.order].map((pid) => this.s.patches[pid]);
    // A fix's patches next to each other, where its first one is (they may have landed apart).
    const fixOf = (p: PatchView) => p.item ?? p.id;
    const product = new Set(all.filter((p) => !p.testOnly).map(fixOf));
    const firstAt = new Map<string, number>();
    all.forEach((p, i) => firstAt.has(fixOf(p)) || firstAt.set(fixOf(p), i));
    const ps = [...all].sort((a, b) => Number(product.has(fixOf(a))) - Number(product.has(fixOf(b))) || firstAt.get(fixOf(a))! - firstAt.get(fixOf(b))!);
    // The prompt's version too: a better prompt writes it again, in a session of its own.
    const version = "v8";
    const h = shortHash([version, info.code, ...ps.map((p) => `${p.id}:${p.bug}`)]).slice(0, 10);
    const file = dataPath(this.config, this.s.id, `meta-${st.id}-${h}.json`);
    // Its patches' component when their bug drafts all have the same, else their test harness's: one patch's would be
    // nonsense for the others.
    const drafted = [...new Set(ps.flatMap((p) => (p.bugDraft ? [`${p.bugDraft.product}\n${p.bugDraft.component}`] : [])))];
    const tests = ps.flatMap((p) => (p.item ? (this.s.items[p.item]?.group.tests ?? []) : []));
    const harness = tests.length && tests.every((t) => /(^|\/)(unit|xpcshell)[^/]*\//.test(t)) ? "XPCShell Harness" : tests.length && tests.every((t) => /(^|\/)(browser|mochitest|chrome|a11y)[^/]*\/|(^|\/)browser_[^/]*$/.test(t)) ? "Mochitest" : "General";
    const [metaProduct, metaComponent] = drafted.length === 1 ? drafted[0].split("\n") : ["Testing", harness];
    // Fields you had its agent change stay: its component only if your comment on the draft changed it.
    const current = this.s.metaBug?.draft;
    const yours = this.jobsOf("meta-draft").some((j) => j.purpose.key.includes(":revise:") && succeeded(j) && this.rep<{ component?: string }>(j).component);
    if (current && !yours && (current.product !== metaProduct || current.component !== metaComponent)) {
      this.event(this.ev("meta-bug", { bug: this.s.metaBug!.bug, draft: { ...current, product: metaProduct, component: metaComponent } }));
    }
    const blocks = current?.blocks ?? this.config.metaBugBlocks;
    const draft: BugDraft = {
      product: (yours && current?.product) || metaProduct,
      component: (yours && current?.component) || metaComponent,
      summary: current?.summary ?? (this.s.kind === "burndown" ? `[meta] Fix the flakiness in ${this.s.folder ?? st.folder}` : ""),
      description: "",
      bugType: "task",
      keywords: ["meta"],
      ...(blocks?.length ? { blocks } : {}),
    };
    const patches = ps.map((p) => {
      const item = p.item === undefined ? undefined : this.s.items[p.item];
      const inv = item?.investigation;
      return {
        sha: p.sha,
        ...(p.item ? { fix: p.item } : {}),
        bug: p.bug ?? (p.bugDraft ? "its own, to file" : "the meta bug"),
        title: p.title.replace(/^Bug (\d+|X+)\s*-\s*/i, "").replace(/,?\s*r[=?]\S+$/, ""),
        testOnly: p.testOnly,
        reviewEffort1to5: p.effort,
        tests: item?.group.tests,
        failure: item?.group.message,
        cause: inv?.cause,
        summary: inv?.summary ?? (item?.lastReport?.report as { summary?: string } | undefined)?.summary,
      };
    });
    const files = [{ path: file, content: JSON.stringify(patches, null, 2) + "\n" }];
    // The session that wrote it, which keeps what you asked of it.
    const latest = this.jobsOf("meta-draft").findLast((j) => j.purpose.stack === st.id && j.sessionId && succeeded(j));
    // Its session, your comments in it, only if this version of the prompt started it.
    const last = latest && this.view.jobs.find((j) => j.sessionId === latest.sessionId)?.purpose.reason === version ? latest : undefined;
    if (last) {
      this.want(`meta-draft:${st.id}:${h}`, () => ({
        purpose: { key: "", what: "meta-draft", stack: st.id, draft, reason: version },
        kind: "agent",
        name: "write-meta-bug",
        cwd: last.cwd,
        files,
        agent: { sessionId: last.sessionId!, resume: true, message: `The stack changed: ${file} has its patches now. Write the description again, keeping what the user asked of you before, its patches ${META_SECTIONS} Then end with the JSON report again.` },
      }));
      return;
    }
    this.wantAgent(`meta-draft:${st.id}:${h}`, "meta-draft", "write-meta-bug", { ...this.metaSubject(st), stackFile: file, sections: META_SECTIONS }, { cwd: st.worktree, files, purpose: { stack: st.id, draft, reason: version } });
  }

  // A burndown's meta bug is about its folder, with its dashboard; any other request's about what it asked, and its
  // agent writes the summary too.
  private metaSubject(st: StackView): Record<string, string> {
    const vars = { stackFile: "", worktree: st.worktree };
    const folder = this.s.kind === "burndown" ? (this.s.folder ?? st.folder) : undefined;
    return folder !== undefined
      ? { ...vars, subject: `the flakiness burndown of ${folder}`, overall: `what was wrong in the folder overall, the folder's path in it linking to its dashboard (\`[${folder}](https://tests.firefox.dev/tests.html?path=${folder})\`)`, summary: "" }
      : { ...vars, subject: `this request: “${this.s.text}”`, overall: "what was wrong overall", summary: " Also write its `summary`: \"[meta] \" and a few words saying what the patches fix overall (\"[meta] Fix the tests that fail when run alone\")." };
  }

  private metaBug(): void {
    if (this.s.step !== "meta bug" || this.removing) return;
    const stacks = this.liveStacks();
    const needsMeta = needsMetaBug(stacks.flatMap((st) => st.order).map((pid) => this.s.patches[pid]));
    // Filed last: it depends on every other bug of the stack, so those are filed first. A burndown's waits for its
    // agent's draft; other requests have none to wait for.
    const unfiled = stacks.flatMap((st) => st.order).some((pid) => this.s.patches[pid]?.bugDraft && this.s.patches[pid].bug === null);
    if (needsMeta && (this.s.kind !== "burndown" || this.s.metaBug?.draft) && !unfiled) for (const st of stacks) this.raise(`meta-bug:${st.id}`, { action: "File the meta bug, then review and submit", detail: "it tells reviewers what the stack fixes, patch by patch, in review order", stack: st.id });
    for (const p of stacks.flatMap((st) => st.order).map((pid) => this.s.patches[pid])) {
      if (!p.bugDraft) continue;
      const key = fileBugKey(p.id, this.stepEpoch("meta bug"));
      // Patches sharing a draft: one bug to file, asked on the first.
      if (p.bug !== null || sameBugDraft(this.s, p.id)[0].id !== p.id) this.clear(key);
      else this.raise(key, { action: `File the bug for ${p.title.replace(/^Bug X+\s*-\s*/i, "")}`, detail: `${p.bugDraft.product}::${p.bugDraft.component}, checked by lint-text.ts`, patch: p.id, ...(p.item ? { item: p.item } : {}) });
    }
    if (needsMeta && !this.s.metaBug?.bug) return;
    for (const st of stacks) this.clear(`meta-bug:${st.id}`);
    const waiting = stacks.flatMap((st) => st.order).filter((pid) => /^Bug X+\b/i.test(this.s.patches[pid]?.title ?? ""));
    if (waiting.length === 0) this.setStep("submit");
  }

  // -------------------------------------------------------------------------
  // 8. Submit

  // You may submit any time once there is a stack: its reviewers are fixed from then on, so the moz-phab command
  // works whenever you copy it. After you copy it, stack.ts import looks for the Differential Revision trailers
  // moz-phab adds, every few minutes for a while, until each patch has its revision.
  private submitted(): void {
    if (at(this.s.step) < at("stack") || this.s.step === "done") return;
    // Its reviewers are fixed once it's built; the revisions you submit are looked for whatever it's doing (verified on
    // try or not: you may submit before), after submission too (patches added on top).
    const after = at(this.s.step) > at("submit");
    for (const st of this.liveStacks()) {
      // A rewrite refused: the branch has commits it hasn't read, which you submitted without copying the command.
      const moved = this.view.jobs.filter((j) => j.purpose.stack === st.id && j.name === "stack.ts rewrite" && j.end?.error?.includes(BRANCH_MOVED)).at(-1);
      if (moved && !this.view.jobs.some((j) => j.purpose.stack === st.id && j.name === "stack.ts import" && j.startedAt > moved.startedAt)) {
        this.want(`import-submit:${st.id}:moved-${moved.job}`, () =>
          this.cli("import-submit", "stack.ts", ["import", "--cwd", st.worktree, `${st.base ?? this.config.baseRef}..${st.branch}`], { cwd: st.worktree, purpose: { stack: st.id } }),
        );
      }
      if (st.order.every((pid) => this.s.patches[pid].revision !== undefined)) continue;
      if (this.s.step !== "submit" && !after && this.stackInfos.get(st.id)?.ready) this.reviewers(st, this.stepEpoch("stack"));
      if (!st.submitCopied || this.ctx.now - Date.parse(st.submitCopied) > SUBMIT_WATCH_MS) continue;
      if (this.submitDone(st)) continue;
      const imports = this.jobsOf("import-submit").filter((j) => j.purpose.stack === st.id);
      const last = imports.at(-1);
      // The page's moz-phab run ended well: its revisions are on the branch now, read once.
      const ran = this.ranSubmit(st);
      if (ran) {
        this.want(`import-submit:${st.id}:ran-${ran.job}`, () =>
          this.cli("import-submit", "stack.ts", ["import", "--cwd", st.worktree, `${st.base ?? this.config.baseRef}..${st.branch}`], { cwd: st.worktree, purpose: { stack: st.id } }),
        );
        continue;
      }
      const every = this.ctx.now - Date.parse(st.submitCopied) < 10 * 60_000 ? SUBMIT_IMPORT_SOON_MS : SUBMIT_IMPORT_MS;
      if (!last || (last.end && this.ctx.now - last.startedAt >= every)) {
        this.want(`import-submit:${st.id}:${imports.length}`, () =>
          this.cli("import-submit", "stack.ts", ["import", "--cwd", st.worktree, `${st.base ?? this.config.baseRef}..${st.branch}`], { cwd: st.worktree, purpose: { stack: st.id } }),
        );
      }
    }
  }

  // The page's moz-phab submit of the stack that ended well since you last copied or ran its command.
  private ranSubmit(st: StackView): JobRecord | undefined {
    const copied = Date.parse(st.submitCopied!);
    return this.jobsOf("mozphab").findLast((j) => j.purpose.stack === st.id && j.name.startsWith("moz-phab submit") && j.end && j.end.at >= copied && j.end.exitCode === 0);
  }

  // Done once what you submitted is there (revisions it didn't have when you copied the command) and moz-phab is done
  // with the branch (two reads in a row the same, or one after the page's moz-phab run ended): the patches you didn't
  // submit wouldn't get theirs.
  private submitDone(st: StackView): boolean {
    const copied = Date.parse(st.submitCopied!);
    const imports = this.jobsOf("import-submit").filter((j) => j.purpose.stack === st.id);
    const reads = imports.filter((j) => j.startedAt >= copied && succeeded(j)).map((j) => JSON.stringify(this.out<ImportedCommit[]>(j).map((c) => [c.sha, c.revision])));
    const gained = st.order.some((pid) => this.s.patches[pid].submittedAt !== undefined && Date.parse(this.s.patches[pid].submittedAt!) >= copied);
    const ran = this.ranSubmit(st);
    return gained && ((reads.length >= 2 && reads.at(-1) === reads.at(-2)) || (ran !== undefined && imports.some((j) => j.startedAt >= ran.end!.at && succeeded(j))));
  }

  // moz-phab may be rewriting the stack's branch, in its worktree: you copied its command, and what it submits isn't all
  // there yet. A command copied but not run holds nothing up for long.
  private submitting(stack: string | undefined): boolean {
    const st = stack === undefined ? undefined : this.s.stacks[stack];
    if (!st?.submitCopied || this.ctx.now - Date.parse(st.submitCopied) > SUBMIT_HOLD_MS) return false;
    // The page ran it, and it ended: moz-phab is done with the branch.
    const copied = Date.parse(st.submitCopied);
    if (this.jobsOf("mozphab").some((j) => j.purpose.stack === st.id && j.end && j.end.at >= copied)) return false;
    // Each with its revision: moz-phab rewrote them all already.
    return !this.submitDone(st) && !st.order.every((pid) => this.s.patches[pid].revision !== undefined);
  }

  // Every patch gets a reviewer Phabricator knows: a missing r=, or one naming someone unknown (moz-phab refuses
  // those), becomes mach's suggestion for the stack's files. The suggestion, once its r= are right.
  private reviewers(st: StackView, e: string): { reviewer?: string } | undefined {
    const patches = st.order.map((pid) => this.s.patches[pid]);
    const contentKey = shortHash(patches.map((p) => p.sha));
    // The branch first, as git has it: an author told to reword its commit may have moved it. Read again after any of
    // its authors' runs.
    const authors = shortHash([contentKey, ...patches.map((p) => (p.item ? (this.latestAuthor(p.item)?.job ?? "") : ""))]);
    if (!this.want(`sync:${st.id}:${authors}`, () => this.cli("refresh", "stack.ts", ["import", "--cwd", st.worktree, `${st.base ?? this.config.baseRef}..${st.branch}`], { cwd: st.worktree, purpose: { stack: st.id } }))) return undefined;
    const names = (p: PatchView) => /, r=([^\s,=]+(?:,\s*[^\s,=]+)*)\.$/.exec(p.title)?.[1].split(/,\s*/) ?? [];
    const all = [...new Set(patches.flatMap(names))];
    const known = all.length ? this.want(`check-reviewers:${st.id}:${shortHash(all)}`, () => this.cli("check-reviewers", "phab.ts", ["check-reviewers", ...all], { cwd: st.worktree, purpose: { stack: st.id } })) : undefined;
    if (all.length && !known) return undefined;
    const unknown = known ? this.out<{ unknown: string[] }>(known).unknown : [];
    const files = [...new Set(patches.flatMap((p) => this.patchFiles(p)))];
    const rv = this.want(`reviewers:${st.id}${e}`, () => this.cli("reviewers", "phab.ts", ["reviewers", ...files, "--repo", st.worktree], { cwd: st.worktree, purpose: { stack: st.id } }));
    if (!rv) return undefined;
    const reviewer = this.out<{ suggestions: ReviewerSuggestion[] }>(rv).suggestions[0]?.name;
    const missing = patches.filter((p) => !/\br=\S/.test(p.title) || names(p).some((n) => unknown.includes(n)) || (p.reviewerFromYou !== undefined && !names(p).includes(p.reviewerFromYou)));
    if (missing.length > 0 && reviewer) {
      // Each patch gets the suggestion for its own files (the find-reviewer skill): a stack's patches can be in
      // unrelated modules.
      const own = missing.map((p) => this.want(`reviewers:${p.id}:${p.sha}`, () => this.cli("reviewers", "phab.ts", ["reviewers", ...this.patchFiles(p), "--repo", st.worktree], { cwd: st.worktree, purpose: { stack: st.id, patch: p.id } })));
      if (own.some((j) => !j)) return undefined;
      // The first of mach's suggestions Phabricator knows, a group's rotation included (mach may still name a group
      // renamed to "#x-rotation"); the reviewer you gave first.
      const candidates = new Map(
        missing.map((p, i) => {
          const names = this.out<{ suggestions: ReviewerSuggestion[] }>(own[i]!).suggestions.map((x) => x.name);
          const all = (names.length ? names : [reviewer]).flatMap((n) => (n.startsWith("#") && !n.endsWith("-rotation") ? [n, `${n}-rotation`] : [n]));
          return [p.id, p.reviewerFromYou ? [p.reviewerFromYou] : all];
        }),
      );
      const asked = [...new Set([...candidates.values()].flat())].sort();
      const checked = this.want(`check-reviewers:${st.id}:${shortHash(asked)}`, () => this.cli("check-reviewers", "phab.ts", ["check-reviewers", ...asked], { cwd: st.worktree, purpose: { stack: st.id } }));
      if (!checked) return undefined;
      const unknownToo = new Set(this.out<{ unknown: string[] }>(checked).unknown);
      const suggested = new Map(missing.map((p) => [p.id, candidates.get(p.id)!.find((n) => !unknownToo.has(n))]));
      // None known (former reviewers, aliases): only you can pick.
      const stuck = missing.filter((p) => suggested.get(p.id) === undefined);
      for (const p of missing) {
        const key = `reviewers:${st.id}:${p.id}`;
        if (stuck.includes(p)) this.raise(key, { action: "Give a reviewer Phabricator knows", detail: `${p.title.replace(/,\s*r=.*$/, "")}: Phabricator knows none of ${candidates.get(p.id)!.join(", ")}`.slice(0, 500), stack: st.id, patch: p.id, ...(p.item ? { item: p.item } : {}) });
        else this.clear(key);
      }
      this.clear(`reviewers:${st.id}`);
      if (stuck.length) return undefined;
      const messages = missing.map((p) => ({ p, msg: this.sourceMessage(p) }));
      if (messages.some((m) => m.msg === undefined)) return undefined;
      const titles = Object.fromEntries(missing.map((p) => [p.id, `${p.title.replace(/,\s*r=.*$/, "").replace(/\.\s*$/, "")}, r=${suggested.get(p.id)}.`]));
      const edits = Object.fromEntries(
        messages.map(({ p, msg }) => {
          const lines = msg!.split("\n");
          lines[0] = titles[p.id];
          return [p.sha, { message: lines.join("\n"), ...(p.bug !== null ? { bug: p.bug } : {}) }];
        }),
      );
      const e = this.rewriteEdits(`reviewers-${st.id}-${contentKey}`, patches, edits);
      this.want(`rewrite-reviewers:${st.id}:${contentKey}`, () =>
        this.cli("rewrite", "stack.ts", ["rewrite", "--cwd", st.worktree, "--base", st.base ?? this.config.baseRef, "--keep-base", "--branch", st.branch, "--order", patches.map((p) => p.sha).join(","), ...e.args], {
          cwd: st.worktree,
          purpose: { stack: st.id, reason: `r=${[...new Set(suggested.values())].join(", ")}`, titles, patches: Object.fromEntries(patches.map((p) => [p.sha.slice(0, 12), p.id])) },
          files: e.files,
        }),
      );
      return undefined;
    }
    return { reviewer };
  }

  private submit(): void {
    // You may submit before the factory asks you to (submitted() finds the revisions): once every patch has its
    // revision, the request goes on from the submit step, which moves it to review. Not when it has been there
    // already: a step redone after review (another try push of review fixes) runs as usual.
    const patches = this.liveStacks().flatMap((st) => st.order.map((pid) => this.s.patches[pid]));
    const early = !this.view.stepCount.get("submit") && at(this.s.step) >= at("stack") && at(this.s.step) < at("submit");
    if (early && patches.length && patches.every((p) => p.revision !== undefined)) this.setStep("submit");
    if (this.s.step !== "submit") return;
    const e = this.stepEpoch("submit");
    let submitted = true;
    for (const st of this.liveStacks()) {
      const patches = st.order.map((pid) => this.s.patches[pid]);
      const contentKey = shortHash(patches.map((p) => p.sha));
      if (patches.every((p) => p.revision !== undefined)) {
        this.clear(`submit:${st.id}`);
        for (const item of new Set(patches.map((p) => p.item).filter((x) => x !== undefined))) {
          if (this.s.items[item]?.state !== "waiting for review") this.setItem(item, "waiting for review");
        }
        continue;
      }
      submitted = false;
      // Verified before this step (requests from before 2026-10-19 kept "in try").
      for (const p of patches) if (p.item && this.s.items[p.item]?.state === "in try") this.setItem(p.item, "in stack");
      // A try branch (the stack plus the DEBUG commit) was checked out in its worktree.
      if (this.jobsOf("try-branch").some((j) => j.purpose.stack === st.id)) {
        if (!this.want(`checkout:${st.id}${e}`, () => this.cli("checkout", "git", ["checkout", st.branch], { cwd: st.worktree, purpose: { stack: st.id } }))) continue;
      }
      const rv = this.reviewers(st, e);
      if (!rv) continue;
      const pushes = Object.values(this.s.pushes).filter((p) => this.view.byKey.get(`dry-run:${p.id}`)?.some((j) => j.purpose.stack === st.id));
      const latestPlan = this.jobsOf("plan-pushes").filter((j) => j.purpose.stack === st.id).at(-1);
      const planned = pushes.filter((p) => p.declined === undefined && latestPlan && (this.view.byKey.get(`dry-run:${p.id}`)?.[0].startedAt ?? 0) >= latestPlan.startedAt);
      // A latest plan with nothing left to push (declined, or none needed) left it to the pushes already made.
      const current = planned.length ? planned : pushes.filter((p) => p.rev);
      const tryFile = dataPath(this.config, this.s.id, `try-${st.id}-${contentKey}.json`);
      const tryKey = current.length ? `:${shortHash(current.map((p) => `${p.id}=${p.result ?? ""}`)).slice(0, 6)}` : "";
      const check = this.want(`check:${st.id}:${contentKey}${tryKey}${e}`, () =>
        this.cli("check", "stack.ts", ["check", "--cwd", st.worktree, "--base", st.base ?? this.config.baseRef, "--try", tryFile], {
          cwd: st.worktree,
          purpose: { stack: st.id },
          files: [{ path: tryFile, content: JSON.stringify(current.map((p) => ({ push: p.id, complete: p.result !== undefined, result: p.result }))) + "\n" }],
        }),
      );
      if (!check) continue;
      const c = this.out<{ ok: boolean; failures: { rule: string; message: string }[] }>(check);
      if (!c.ok) {
        this.raise(`failed:${check.job}`, { action: "Pre-submit checks fail", detail: c.failures.map((f) => f.message).join("; ").slice(0, 500), job: check.job, stack: st.id });
        continue;
      }
      // Earlier checks' failures are answered by this one.
      for (const n of this.s.needsUser) if (n.key.startsWith("failed:") && n.stack === st.id && this.jobById(n.job)?.purpose.what === "check") this.clear(n.key);
      // Submitted only once you approved each patch it sends, in stack-viewer: until then, that's what it asks.
      const waiting = unapproved(patches, this.ctx.fingerprint);
      const approveKey = `approve:${st.id}:${shortHash(waiting.map((p) => `${p.id}=${p.sha}`)).slice(0, 8)}`;
      for (const n of this.s.needsUser) if (n.key.startsWith(`approve:${st.id}:`) && (n.key !== approveKey || !waiting.length)) this.clear(n.key);
      if (waiting.length) {
        const approved = patches.length - waiting.length;
        this.raise(approveKey, {
          action: "Review each patch",
          detail: `${approved} of ${patches.length} approved: the moz-phab command comes once every patch is. Not yet: ${waiting.map((p) => p.title.replace(/,\s*r=.*$/, "")).join("; ")}`.slice(0, 500),
          stack: st.id,
        });
        continue;
      }
      this.raise(`submit:${st.id}`, { action: "Review in stack-viewer, then submit", detail: "", stack: st.id });
    }
    if (submitted && Object.keys(this.s.stacks).length > 0) this.setStep("review comments");
  }

  // The full commit message of a patch's author commit, read by the lint step.
  private sourceMessage(p: PatchView): string | undefined {
    const author = p.item ? this.authorReport(p.item) : undefined;
    const index = author ? patchIndex(this.s, p.item!, author.job.job, p.id) : -1;
    const msg = author && index >= 0 ? this.view.byKey.get(`msg:${p.id}:${author.commits[index]}`)?.find(succeeded) : undefined;
    return msg && this.ctx.output(msg.job);
  }

  // -------------------------------------------------------------------------
  // 9. Review comments (highest priority)

  pollDue(): boolean {
    const polls = [...this.jobsOf("poll")];
    const last = polls.at(-1);
    if (last && !last.end) return false;
    // You asked: whether you're present or not.
    if (this.s.pollRequested && (!last || Date.parse(this.s.pollRequested) > last.startedAt)) return true;
    if (!last) return true;
    // Refused (Phabricator's rate limit): each failed poll in a row doubles the wait, up to an hour.
    const failed = polls.length - 1 - polls.findLastIndex((j) => succeeded(j));
    // Unreachable (no network yet, after the computer woke up): a minute later, doubling up to the usual wait.
    if (failed > 0 && unreachable(last.end!.error)) return this.ctx.now - last.startedAt >= Math.min((this.config.phabPollMinutes ?? 10) * 60_000, 60_000 * 2 ** (failed - 1));
    if (failed > 0) return this.ctx.now - last.startedAt >= Math.min(HOUR, (this.config.phabPollMinutes ?? 10) * 60_000 * 2 ** failed);
    // Every few minutes while you're at the page, every few hours while you're away; every 2 minutes for 10 after you
    // copied a moz-phab command (you're resubmitting).
    const age = this.ctx.now - last.startedAt;
    if (Object.values(this.s.stacks).some((st) => st.submitCopied && this.ctx.now - Date.parse(st.submitCopied) < 10 * 60_000)) return age >= SUBMIT_IMPORT_MS;
    if (this.ctx.presence.present) return age >= (this.config.phabPollMinutes ?? 10) * 60_000;
    return age >= (this.config.phabPollHours ?? 3) * HOUR;
  }

  // Revisions are checked whatever the step (a stack back on try for review fixes is still on Phabricator), and for three
  // days after the request is done (a backout reopens them). One that landed over a day ago is done: a backout comes
  // within hours.
  private pollPhab(): void {
    const revisions = Object.values(this.s.patches).filter((p) => p.revision !== undefined && !(this.s.landedAt[p.id] && this.ctx.now - Date.parse(this.s.landedAt[p.id]) > 24 * HOUR));
    if (this.s.step === "done" && (!this.s.finishedAt || this.ctx.now - Date.parse(this.s.finishedAt) > 3 * 24 * HOUR)) return;
    if (revisions.length === 0 || !this.pollDue()) return;
    const n = [...this.jobsOf("poll")].length;
    const ds = revisions.map((p) => p.revision!).sort((a, b) => a - b);
    // What the last poll read: revisions Phabricator hasn't modified since aren't read again.
    const last = this.jobsOf("poll").filter((j) => succeeded(j)).at(-1);
    this.want(`poll:${n}`, () => this.cli("poll", "phab.ts", ["poll", ...ds.map((d) => `D${d}`), ...(last ? ["--previous", outPath(this.config, last.job)] : [])], { priority: REVIEW_PRIORITY }));
  }

  // The commit Phabricator's latest diff came from, when this repository has it: one you submitted from elsewhere (your
  // own checkout, after a reorg) isn't, and what the factory last sent stands for it.
  private phabBase(p: PatchView): string | undefined {
    const commit = p.review?.diff?.commit;
    if (commit === undefined) return undefined;
    return this.knownCommit(p, commit) ? commit : p.sentSha;
  }

  // One of its own commits, now or before: this repository has it.
  private knownCommit(p: PatchView, sha: string): boolean {
    return sha === p.sha || sha === p.sentSha || (p.pastShas ?? []).includes(sha);
  }

  private reviewComments(): void {
    const revisions = Object.values(this.s.patches).filter((p) => p.revision !== undefined);
    this.pollPhab();
    // Patches submitted before the rest (some bugs still to file) are in review too: their reviews are answered.
    if (this.s.step !== "review comments" && this.s.step !== "landing" && !revisions.some((p) => p.review !== undefined)) return;
    const lastPoll = this.jobsOf("poll").filter((j) => succeeded(j)).at(-1);
    for (const n of this.s.needsUser.filter((x) => x.key.startsWith("resubmit:"))) {
      // Its author dropped it (its revision to abandon): nothing to resubmit.
      if (n.patch !== undefined && this.s.patches[n.patch] && droppedPatch(this.s, this.s.patches[n.patch])) {
        this.clear(n.key);
        continue;
      }
      // Done once Phabricator has a diff newer than the request (polls from before diffs were read: the next poll).
      const diff = n.patch === undefined ? undefined : this.s.patches[n.patch]?.review?.diff;
      const raised = this.view.raised.get(n.key) ?? Infinity;
      if (diff ? Date.parse(diff.created) > raised : lastPoll && lastPoll.startedAt > raised) this.clear(n.key);
    }
    // Abandoned on Phabricator: done. Back in its author's fix (a report that had left it out, corrected): it stays.
    for (const n of this.s.needsUser) {
      const p = n.key.startsWith("abandon:") && n.patch !== undefined ? this.s.patches[n.patch] : undefined;
      if (p && (p.review?.status === "abandoned" || !droppedPatch(this.s, p))) this.clear(n.key);
    }
    // Landed: nothing left to resubmit or reply to.
    for (const n of this.s.needsUser) {
      if (n.patch !== undefined && /^(resubmit|reply):/.test(n.key) && this.s.patches[n.patch]?.review?.status === "published") this.clear(n.key);
    }
    // A patch whose code differs from what Phabricator has needs resubmitting, whatever happened to its flags: a
    // waiting patch gets one once that interdiff shows a change. One whose author asks you something first has its
    // interdiff on its row too: its answer to its review waits there for yours, which you may want to read first.
    for (const p of revisions) {
      const st = Object.values(this.s.stacks).find((x) => x.order.includes(p.id));
      const base = this.phabBase(p);
      const item = p.item ? this.s.items[p.item] : undefined;
      if (!st || !base || base === p.sha || p.review?.status === "published") continue;
      const waiting = item?.state === "waiting for review";
      if (!waiting && !this.s.needsUser.some((n) => n.item === p.item && (n.key.startsWith("question:") || n.key.startsWith("disagrees:")))) continue;
      if (waiting && this.s.needsUser.some((n) => n.patch === p.id && (n.key.startsWith("resubmit:") || n.key.startsWith("reply:")))) continue;
      // By its diff's commit: a rewrite that changed only its message or its sha doesn't make it again. Unless it found a
      // change: Phabricator's version is compared rebased on the patch's parent, which that rewrite may have changed (a
      // patch under it landed, say), so the patch as it is now is compared again before you're asked.
      const interdiff = (head: string) =>
        this.want(`interdiff:${p.id}:phab-${base.slice(0, 12)}:${head.slice(0, 12)}:as-sent-v2`, () =>
          this.cli("interdiff", "stack.ts", ["interdiff", "--cwd", st.worktree, "--as-sent", base, p.sha], { cwd: st.worktree, priority: REVIEW_PRIORITY, purpose: { patch: p.id, stack: st.id } }),
        );
      const kept = interdiff(p.diffSha ?? p.sha);
      const inter = kept && p.diffSha !== undefined && p.diffSha !== p.sha && this.unsent(p, this.out<{ diff: string }>(kept).diff, this.answeredSinceSent(p)) ? interdiff(p.sha) : kept;
      if (!waiting) continue;
      // You dismissed asking to resubmit that same change: not asked again until it changes (a rebase doesn't).
      const dismissed = Math.max(0, ...[...this.view.dismissed].filter(([k]) => k.startsWith("resubmit:") && this.view.flagPatch.get(k) === p.id).map(([, t]) => t));
      const seen = this.jobsOf("interdiff").filter((j) => j.purpose.patch === p.id && succeeded(j) && j.end!.at <= dismissed).at(-1);
      if (inter && seen && this.out<{ diff: string }>(seen).diff === this.out<{ diff: string }>(inter).diff) continue;
      if (inter && this.unsent(p, this.out<{ diff: string }>(inter).diff, this.answeredSinceSent(p))) {
        const stale = this.out<{ method?: string }>(inter).method === "context-changed";
        this.raise(`resubmit:${st.id}:phab-${p.review!.diff!.id}:${p.sha.slice(0, 12)}`, {
          action: `Resubmit D${p.revision}`,
          detail: stale ? "its diff on Phabricator no longer applies to central, which changed lines next to it: Lando would fail to land it · interdiff below" : "it differs from what Phabricator has · interdiff below",
          stack: st.id,
          patch: p.id,
        });
      }
    }
    // What a resubmit would send: the patch as it is against what Phabricator has, its commit message too (msg).
    for (const n of this.s.needsUser.filter((x) => x.key.startsWith("resubmit:") && x.patch !== undefined)) {
      const p = this.s.patches[n.patch!];
      const st = Object.values(this.s.stacks).find((x) => x.order.includes(p.id));
      const base = this.phabBase(p);
      if (!st || !base) continue;
      // Its very commit (an answer that left it as you sent it) needs no interdiff.
      const inter = base === p.sha ? undefined : this.want(`interdiff:${p.id}:phab-${base.slice(0, 12)}:${p.sha.slice(0, 12)}:as-sent:msg-v3`, () =>
        this.cli("interdiff", "stack.ts", ["interdiff", "--cwd", st.worktree, "--as-sent", base, p.sha], { cwd: st.worktree, priority: REVIEW_PRIORITY, purpose: { patch: p.id, stack: st.id } }),
      );
      // Asked to resubmit before its interdiff could say why (lines next to its change changed on central): asked again,
      // saying so.
      const stale = "its diff on Phabricator no longer applies to central, which changed lines next to it: Lando would fail to land it · interdiff below";
      if (inter && this.out<{ method?: string }>(inter).method === "context-changed" && n.detail !== stale && this.unsent(p, this.out<{ diff: string }>(inter).diff, this.answeredSinceSent(p))) {
        this.clear(n.key);
        this.raise(`${n.key}:context`, { action: n.action, detail: stale, ...(n.stack ? { stack: n.stack } : {}), patch: p.id });
        continue;
      }
      // Phabricator has that code already: nothing to resubmit, only its replies to post (an answer that changed no code).
      if (base === p.sha || (inter && !this.unsent(p, this.out<{ diff: string }>(inter).diff, this.answeredSinceSent(p)))) {
        const replies = unpostedReplies(p);
        if (replies) this.raise(`reply:${n.key}`, { action: `Post ${replies} ${replies === 1 ? "reply" : "replies"} on D${p.revision}`, detail: "an answer that changes no code: the draft replies are on its row", stack: n.stack, patch: p.id });
        this.clear(n.key);
      }
    }
    // Replies its author rewrote after you'd posted one and you haven't posted again, its patch waiting for review with no
    // ⚑ saying so (a resubmit made moot by Phabricator having its code): asked, once per version of them. Posted, or
    // rewritten as you posted it, the ⚑ goes.
    for (const p of revisions) {
      const st = Object.values(this.s.stacks).find((x) => x.order.includes(p.id));
      const n = unpostedRedrafts(p);
      if (!n) for (const x of this.s.needsUser) if (x.patch === p.id && x.key.startsWith(`reply:${p.id}:`)) this.clear(x.key);
      // An answer's replies, once Phabricator has them all.
      if (!unpostedReplies(p)) for (const x of this.s.needsUser) if (x.patch === p.id && x.key.startsWith("reply:resubmit:")) this.clear(x.key);
      if (!st || !n || p.review?.status === "published" || (p.item && this.s.items[p.item]?.state !== "waiting for review")) continue;
      if (this.s.needsUser.some((x) => x.patch === p.id && (x.key.startsWith("resubmit:") || x.key.startsWith("reply:")))) continue;
      const key = `reply:${p.id}:${shortHash(p.replyDrafts.map((d) => `${d.commentId}:${d.text}`)).slice(0, 10)}`;
      this.raise(key, { action: `Post ${n} ${n === 1 ? "reply" : "replies"} on D${p.revision}`, detail: "an answer that changes no code: the draft replies are on its row", stack: st.id, patch: p.id });
    }
    for (const p of revisions) {
      // One its author dropped: nothing more of it to answer, its revision to abandon.
      if (!p.review || !p.item || droppedPatch(this.s, p)) continue;
      const item = p.item;
      const handled = new Set(this.view.jobs.filter((j) => j.purpose.patch === p.id && j.purpose.comments).flatMap((j) => j.purpose.comments!));
      const fresh = p.review.comments.filter((c) => !c.done && isReviewComment(p, c) && !handled.has(c.id));
      if (fresh.length > 0) {
        const h = shortHash(fresh.map((c) => String(c.id))) + this.stepEpoch("review comments");
        const file = dataPath(this.config, this.s.id, `comments-${p.id}-${h}.json`);
        const toClassify = dataPath(this.config, this.s.id, `comments-${p.id}-${h}-new.json`);
        const cls = this.wantAgent(`classify-comments:${p.id}:${h}`, "classify-comments", "classify-review-comments", { revision: `D${p.revision}`, commentsFile: toClassify }, {
          priority: REVIEW_PRIORITY,
          item,
          purpose: { patch: p.id },
          // A reply with the comment it answers: "looks correct to me" means nothing without it.
          files: [{ path: toClassify, content: JSON.stringify(fresh.map((c) => inReplyTo(p, c)), null, 2) + "\n" }],
        });
        if (!cls) continue;
        const kinds = new Map(this.rep<ClassifyReviewCommentsReport>(cls).comments.map((c) => [c.id, c]));
        // Thanks, apologies, plain approval: nothing for its author to do.
        const act = fresh.filter((c) => (kinds.get(c.id)?.kind ?? c.kind) !== "none");
        if (!act.length) {
          this.afterAddress(p);
          continue;
        }
        const key = `author:${item}${this.itemEpoch(item)}:address:${p.id}:${h}`;
        if (this.view.byKey.has(key)) {
          this.want(key);
          continue;
        }
        // Its worktree freed while it waited for review comes back first.
        if (this.restoreWorktree(item)) continue;
        const plan = resumeAuthorPlan(this.s, this.view, item, "review comments", { prompt: "address-review", vars: { revision: `D${p.revision}`, commentsFile: file } }, "addressing review comments");
        if (plan === undefined || plan === "busy") continue;
        plan.purpose.patch = p.id;
        plan.purpose.comments = act.map((c) => c.id);
        plan.priority = REVIEW_PRIORITY;
        plan.files = [{ path: file, content: JSON.stringify(act.map((c) => ({ ...c, kind: kinds.get(c.id)?.kind ?? c.kind, impliesChange: kinds.get(c.id)?.impliesChange })), null, 2) + "\n" }];
        this.want(key, () => plan);
        continue;
      }
      this.afterAddress(p);
    }
  }

  // Once the author's answer is linted and reviewed: put it in the stack, interdiff, resubmit.
  private afterAddress(p: PatchView): void {
    const item = this.s.items[p.item!];
    const author = this.authorReport(item.id);
    // Review rounds and the nits pass after the answer resume its session under the first prompt's name. Since it was
    // submitted, any change its author made goes to Phabricator: an answer to review comments, or what you told it,
    // or what it made of a try push it asked for.
    const answer = this.authorJobs(item.id).findLast((j) => j.purpose.reason !== undefined && CHANGES_AFTER_SUBMIT.includes(j.purpose.reason) || j.purpose.reason === "initial" || j.purpose.reason === "start" || j.name === "address-review");
    // A session started anew after submission (a recovery's start-agent) changes a submitted patch like an answer.
    const fresh = (j: JobRecord) => (j.purpose.reason === "initial" || j.purpose.reason === "start") && !(p.submittedAt && j.startedAt > Date.parse(p.submittedAt));
    if (!author || !answer || fresh(answer)) return;
    // An answer that changed several of the item's patches asks a resubmit for each: the first asked put the item
    // waiting for review, the others still to ask.
    const asked = (pid: PatchId) => [...this.view.raised.keys()].some((k) => k.startsWith("resubmit:") && k.endsWith(`:${author.job.job}:${pid}`));
    const sibling = item.state === "waiting for review" && !asked(p.id) && this.ownPatches(item).some((x) => x.id !== p.id && asked(x.id));
    if (item.state !== "reviewed" && !sibling) return;
    if (answer.name !== "address-review" && !(p.submittedAt && answer.startedAt > Date.parse(p.submittedAt))) return;
    if (droppedPatch(this.s, p)) return;
    const st = Object.values(this.s.stacks).find((x) => x.order.includes(p.id));
    if (!st) return;
    if (st.order.some((pid) => droppedPatch(this.s, this.s.patches[pid]))) return;
    // Its conflict came from rebuilding without them: it asks nothing, and runs again once they're in the stack.
    if (this.heldBack(st)) {
      for (const n of this.s.needsUser) if (this.jobsKeyed(`resolve:${st.id}:review-${author.job.job}:`).some((j) => j.job === n.job)) this.clear(n.key);
      return;
    }
    // A commit the answer added (one split in two) goes in first (newPatches), where the stack's patches it comes before
    // build on it: rebuilt without it, they wouldn't apply.
    if (this.ownPatches(item).some((x) => !st.order.includes(x.id))) return;
    const previous = this.authorJobs(item.id).filter((j) => succeeded(j) && j.startedAt < answer.startedAt && this.jobCommits(j).length > 0).at(-1);
    const index = patchIndex(this.s, item.id, author.job.job, p.id);
    // Against what Phabricator had when it was answered (what the reviewer saw), not the author's previous commit (which
    // may never have been sent), nor a moz-phab command copied since.
    const sentBefore = (this.s.patchSent[p.id] ?? []).filter((x) => Date.parse(x.t) < answer.startedAt && this.knownCommit(p, x.sha)).at(-1)?.sha;
    const oldSha = sentBefore ?? p.sentSha ?? (previous ? this.jobCommits(previous)[index] : undefined);
    // Rebuilt on today's central (patches that landed drop out), with each submitted patch's Differential Revision
    // line. v2: a conflict is left for resolve-conflict, as in the stack's assembly.
    const first = `rewrite-review:${st.id}:${author.job.job}:v2`;
    // Run again on a stack that changed since (what it lacked added since): the same rewrite would stop where it did.
    const ran = this.view.byKey.get(first)?.at(-1);
    const changed = ran !== undefined && Object.values(ran.purpose.patches ?? {}).join() !== st.order.join();
    const key = changed ? `${first}:order-${shortHash(st.order).slice(0, 10)}` : first;
    const rewrite = (k: string) => {
      const e = this.rewriteEdits(k.replace(/[:]/g, "-"), st.order.map((pid) => this.s.patches[pid]));
      return this.want(k, () =>
        this.cli("rewrite", "stack.ts", ["rewrite", "--cwd", st.worktree, "--base", st.base ?? this.config.baseRef, "--branch", st.branch, "--order", st.order.map((pid) => this.s.patches[pid].sha).join(","), "--leave-conflict", ...e.args], {
          cwd: st.worktree,
          files: e.files,
          priority: REVIEW_PRIORITY,
          purpose: { stack: st.id, patches: Object.fromEntries(st.order.map((pid) => [this.s.patches[pid].sha.slice(0, 12), pid])) },
        }),
      );
    };
    let rw = rewrite(key);
    if (!rw) return;
    let conflict = this.out<{ conflict?: { sha: string; files: string[] } }>(rw).conflict;
    // The patch it conflicted on left the stack since (it landed): rebuilt without it, what that conflict raised moot.
    const conflicted = conflict && rw.purpose.patches?.[conflict.sha.slice(0, 12)];
    if (conflict && conflicted && !st.order.includes(conflicted)) {
      for (const j of this.view.byKey.get(`resolve:${st.id}:review-${author.job.job}:${conflict.sha}`) ?? []) this.clear(`failed:${j.job}`);
      rw = rewrite(`${key}:without-${conflict.sha.slice(0, 12)}`);
      if (!rw) return;
      conflict = this.out<{ conflict?: { sha: string; files: string[] } }>(rw).conflict;
    }
    // Each conflict resolved, the rewrite runs again (for the Differential Revision line the resolution's commit lacks),
    // until one goes through: a later commit may conflict too, left in progress for its own resolution.
    for (let round = 0; conflict; round++) {
      const at = conflict;
      const res = this.wantAgent(`resolve:${st.id}:review-${author.job.job}:${at.sha}`, "resolve", "resolve-conflict", { sha: at.sha, base: st.branch, files: at.files.join(", ") }, {
        cwd: st.worktree,
        priority: REVIEW_PRIORITY,
        purpose: { stack: st.id, sha: at.sha, patches: Object.fromEntries(st.order.filter((pid) => this.s.patches[pid].sha.startsWith(at.sha.slice(0, 12))).map((pid) => [at.sha.slice(0, 12), pid])) },
      });
      if (!res) return;
      const r = this.rep<ResolveConflictReport>(res);
      if (r.state !== "resolved" || !r.commit) {
        const pid = rw.purpose.patches?.[at.sha.slice(0, 12)];
        const on = pid ? this.s.patches[pid] : undefined;
        // Not left in progress: the stack's other jobs run in its worktree.
        if (!this.want(`abort:${res.job}`, () => this.cli("abort", "sh", ["-c", ABORT_CHERRY_PICK], { cwd: st.worktree, purpose: { stack: st.id } }))) return;
        this.raise(`failed:${res.job}`, { action: `Rebuilding the stack on today's central, ${on && on.id !== p.id ? `${on.revision !== undefined ? `D${on.revision}` : on.title} ` : "its commit "}doesn't apply`, detail: r.explanation.slice(0, 1500), job: res.job, item: item.id });
        return;
      }
      const next = rewrite(round === 0 ? `${key}:resolved` : `${key}:resolved-${at.sha.slice(0, 12)}`);
      if (!next) return;
      rw = next;
      conflict = this.out<{ conflict?: { sha: string; files: string[] } }>(rw).conflict;
    }
    if (p.worktree !== st.worktree) return;
    if (oldSha) {
      const inter = this.want(`interdiff:${p.id}:${author.job.job}:${oldSha.slice(0, 12)}:msg`, () =>
        this.cli("interdiff", "stack.ts", ["interdiff", "--cwd", st.worktree, oldSha, p.sha], { cwd: st.worktree, priority: REVIEW_PRIORITY, purpose: { patch: p.id, stack: st.id } }),
      );
      if (!inter) return;
    }
    const replies = unpostedReplies(this.s.patches[p.id]);
    // The latest answer's flag stands for the patch: earlier ones are moot.
    // An earlier reply-only answer's too: this one may have changed its code, and its replies are this one's.
    // One per patch: an answer to comments on several of the item's patches asks for each.
    const ask = `resubmit:${st.id}:${author.job.job}:${p.id}`;
    for (const n of this.s.needsUser) if (n.patch === p.id && (n.key.startsWith("resubmit:") || n.key.startsWith("reply:")) && n.key !== ask) this.clear(n.key);
    this.raise(ask, {
      action: `${replies ? `Post ${replies} ${replies === 1 ? "reply" : "replies"}, then resubmit` : "Resubmit"} D${p.revision}`,
      // Why it changed, in its author's words: what you told it, a try push you asked for.
      detail: answer.name === "address-review" ? "comments addressed and re-reviewed (Opus) · interdiff below" : `changed by its author since you submitted it${changedWhy(this.rep<{ summary?: string }>(answer).summary)}, and re-reviewed (Opus) · interdiff below`,
      stack: st.id,
      patch: p.id,
    });
    this.setItem(item.id, "waiting for review");
  }

  // Once submitted, a stack isn't assembled again: patches of items that left the request (split off, moved, handed
  // back or closed) and never reached Phabricator leave it by a rewrite, and the ⚑ asking to submit new ones is counted
  // again. Also a stack you submitted part of before the request got to submit (moz-phab up to a patch, --single).
  private leftPatches(): void {
    const reviewing = this.s.step === "review comments" || this.s.step === "landing";
    const gone = (pid: PatchId) => {
      const p = this.s.patches[pid];
      const item = p.item ? this.s.items[p.item] : undefined;
      return p.revision === undefined && item !== undefined && ["taken over", "handed back", "left as-is"].includes(item.state);
    };
    for (const st of this.liveStacks()) {
      if (!reviewing && !st.order.some((pid) => this.s.patches[pid]?.revision !== undefined)) continue;
      const left = st.order.filter(gone);
      if (!left.length || this.heldBack(st)) continue;
      const order = st.order.filter((pid) => !gone(pid));
      const h = shortHash(left).slice(0, 10);
      const e = this.rewriteEdits(`left-${st.id}-${h}`, order.map((pid) => this.s.patches[pid]));
      const rw = this.want(`left:${st.id}:${h}`, () =>
        this.cli("rewrite", "stack.ts", ["rewrite", "--cwd", st.worktree, "--base", st.base ?? this.config.baseRef, "--branch", st.branch, "--order", order.map((pid) => this.s.patches[pid].sha).join(","), ...e.args], {
          cwd: st.worktree,
          files: e.files,
          purpose: { stack: st.id, reason: "patches that left the request", patches: Object.fromEntries(order.map((pid) => [this.s.patches[pid].sha.slice(0, 12), pid])) },
        }),
      );
      if (!rw) continue;
      if (this.out<{ conflict?: unknown }>(rw).conflict) {
        this.raise(`failed:${rw.job}`, { action: "Conflict while taking patches that left the request out of the stack", detail: `${left.map((pid) => this.s.patches[pid].title).join("; ")}: a patch that stays needs them`.slice(0, 1000), job: rw.job, stack: st.id });
        continue;
      }
      const { id, ...rest } = st;
      this.event(this.ev("stack", { stack: id, ...rest, order }));
      const unsent = order.map((pid) => this.s.patches[pid]).filter((p) => p.revision === undefined);
      for (const n of this.s.needsUser) if (n.key.startsWith(`submit-new:${st.id}:`)) this.clear(n.key);
      if (unsent.length) {
        const unfiled = unsent.some((p) => p.bug === null && p.bugDraft);
        this.raise(`submit-new:${st.id}:${shortHash(unsent.map((p) => p.id)).slice(0, 10)}`, {
          action: `Submit ${unsent.length} new ${unsent.length === 1 ? "patch" : "patches"}`,
          detail: `${unsent.map((p) => p.title.replace(/,\s*r=.*$/, "")).join("; ")}: on top of the stack, reviewed. ${unfiled ? "File their bugs (the drafts on their rows), then copy" : "Copy"} the moz-phab submit command.`.slice(0, 1000),
          stack: st.id,
        });
      }
    }
  }

  // An item's DEBUG commits that didn't apply on top of the stack ask nothing once its author reported again (other
  // commits, or what the push carries): the push branch is made again with those, and a conflict of theirs asks again.
  private staleDebugConflicts(): void {
    for (const n of this.s.needsUser) {
      const job = n.job === undefined || n.item === undefined || !n.key.startsWith("failed:") ? undefined : this.jobById(n.job);
      if (job?.purpose.what !== "resolve" || !job.purpose.key.includes(":try-")) continue;
      if (this.authorJobs(n.item!).some((a) => succeeded(a) && a.startedAt > job.startedAt)) this.clear(n.key);
    }
  }

  // Patches their authors dropped (a new version of their fix without them, reviewed) leave their stacks, which are
  // then rebuilt without them; on Phabricator, you abandon them.
  private droppedPatches(): void {
    // What needed a dropped patch doesn't wait for it: it will never land (its author folded what it needed elsewhere).
    for (const p of Object.values(this.s.patches)) {
      for (const d of p.deps) {
        const needed = this.s.patches[d.needs];
        if (needed?.item !== undefined && droppedPatch(this.s, needed) && !this.liveStacks().some((st) => st.order.includes(needed.id))) this.event(this.ev("dep-removed", { patch: p.id, needs: d.needs, final: true }));
      }
    }
    for (const st of this.liveStacks()) {
      const dropped = st.order.filter((pid) => {
        const p = this.s.patches[pid];
        return p.item !== undefined && droppedPatch(this.s, p) && this.s.items[p.item].state === "reviewed";
      });
      if (!dropped.length) continue;
      const { id, ...rest } = st;
      this.event(this.ev("stack", { stack: id, ...rest, order: st.order.filter((pid) => !dropped.includes(pid)) }));
      for (const pid of dropped) {
        const d = this.s.patches[pid];
        if (d.revision !== undefined) this.raise(`abandon:${pid}`, { action: `Abandon D${d.revision} on Phabricator`, detail: `Its author dropped it: ${d.title.replace(/,\s*r=.*$/, "")}`.slice(0, 500), stack: id, patch: pid, ...(d.item ? { item: d.item } : {}) });
      }
    }
  }

  // After submission, fixes made since (tests you asked to fix, failures a push found) go on top of the stack once
  // reviewed, for you to submit; the step stays. Once on Phabricator, they wait for review like the others.
  // Those the stack is to have: one that landed left it for good, though its author's worktree may still have it.
  private ownPatches(i: ItemView): PatchView[] {
    const author = this.authorReport(i.id);
    return (author?.commits ?? []).map((_, n) => this.s.patches[patchAt(this.s, i.id, author!.job.job, n)]).filter((p) => p !== undefined && !this.s.landedAt[p.id]);
  }

  // An item of the stack with new commits not in it yet (in review, or waiting to be added) under ones that are: those
  // are now built on them, so a rebuild with them but without these fails to apply them. Every rebuild waits, but the
  // one adding them (adding).
  private heldBack(st: StackView, adding: PatchView[] = []): boolean {
    return Object.values(this.s.items).some((i) => {
      const ps = this.ownPatches(i);
      return ps.some((p, k) => !st.order.includes(p.id) && !adding.some((a) => a.id === p.id) && ps.slice(k + 1).some((q) => st.order.includes(q.id)));
    });
  }

  // Once submitted, the patches a stack is still to take on top (newPatches): new ones, and those its authors changed
  // since. Until it has, a try push of it would lack them.
  private toAppend(st: StackView): { fresh: PatchView[]; amended: PatchView[] } {
    if (this.s.step !== "review comments" && this.s.step !== "landing") return { fresh: [], amended: [] };
    const stacked = new Set(Object.values(this.s.stacks).flatMap((x) => x.order));
    const items = Object.values(this.s.items).filter((i) => this.stackFolder(i) === st.folder);
    // A group's own new commit counts too: an answer after submission that adds a commit to its submitted one (its other
    // patches rewritten, it waits for review again).
    const ready = items.filter((i) => i.state === "reviewed" || i.state === "waiting for review").flatMap((i) => this.ownPatches(i));
    return {
      // And a submitted one back in its author's fix after leaving the stack (a report that had left it out, corrected).
      fresh: ready.filter((p) => !stacked.has(p.id) && (p.revision === undefined || p.review?.status !== "abandoned")),
      // One of the stack's not submitted yet that its author changed since (your comments on it answered): its commit is
      // its author's again, until the rewrite puts it in the stack.
      amended: ready.filter((p) => st.order.includes(p.id) && p.revision === undefined && p.worktree !== st.worktree),
    };
  }

  // A review of the stack's must-fix findings, each to the author that can address it (true: one is, or waits for
  // you). what: which copy of the patch it reviewed, and how to address them.
  private stackFindings(review: JobRecord, what: string): boolean {
    const mustFix = this.rep<ReviewStackReport>(review).findings.filter((f) => f.severity === "must-fix");
    // An earlier version counted every review of the stack, whatever they were about.
    this.clear(`failed:${review.job}`);
    if (mustFix.length === 0) return false;
    const byItem = new Map<ItemId, string[]>();
    // What each item is asked about, by the patches a finding names: its rounds are those of earlier reviews that
    // named the same ones, whichever way they went.
    const pairs = new Map<ItemId, Set<string>>();
    const ask = (item: ItemId, line: string, f: ReviewStackReport["findings"][number]) => {
      byItem.set(item, [...(byItem.get(item) ?? []), line]);
      pairs.set(item, (pairs.get(item) ?? new Set()).add(this.findingPair(f)));
    };
    for (const f of mustFix) {
      const p = this.patchBySha(f.patch);
      // A change that belongs in another item's commit goes to that commit's author, the only one who can amend it:
      // once it has it, the assembly finds the flagged patch covered, and its author drops what it no longer adds.
      const into = f.into ? this.patchBySha(f.into) : undefined;
      if (into?.item && into.item !== p?.item && !TERMINAL.includes(this.s.items[into.item]?.state)) {
        // Its author answered this review and the stack still has both: its commit already had the change (the same
        // diff twice applies twice, never "covered"), and the flagged patch's author is the one to drop it.
        const intoKey = `author:${into.item}${this.itemEpoch(into.item)}:stack-review:${review.job}`;
        if (p?.item && this.view.byKey.get(intoKey)?.some((j) => j.end)) {
          this.clear(`stack-review:${into.item}:${review.job}`);
          const said = (this.view.byKey.get(intoKey)!.findLast(succeeded) && this.rep<{ summary?: string }>(this.view.byKey.get(intoKey)!.findLast(succeeded)!).summary?.trim()) || "";
          const line = `- ${p.title}: “${into.title}” (\`git show ${into.sha.slice(0, 12)}\`, another item's patch) already makes this change, and stays: drop yours, or keep only what it adds beyond that patch. The stack review: ${f.text}${said ? ` That patch's author: ${said.slice(0, 600)}` : ""}`;
          ask(p.item, line, f);
          continue;
        }
        const line = `- ${into.title}: take in the change of “${p?.title ?? f.patch}” (\`git show ${f.patch.slice(0, 12)}\`, another item's patch, which its author then drops): ${f.text}`;
        ask(into.item, line, f);
        continue;
      }
      // A commit it can't place among the stack's patches is nobody's to fix: it asks you, rather than the author of
      // whichever patch comes first.
      if (!p?.item) {
        this.raise(`stack-review:unplaced:${review.job}`, { action: "The stack review flags a commit that isn't one of the stack's patches", detail: `${f.patch.slice(0, 12)}: ${f.text}`.slice(0, 1000), job: review.job });
        continue;
      }
      ask(p.item, `- ${p.title}: ${f.text}`, f);
    }
    let waiting = false;
    for (const [item, lines] of byItem) {
      const flag = `stack-review:${item}:${review.job}`;
      // You dismissed its ⚑: its patch goes on as it is.
      if (this.view.done.has(flag)) continue;
      waiting = true;
      const key = `author:${item}${this.itemEpoch(item)}:stack-review:${review.job}`;
      // An author that already answered stack reviews of its patch this many times, or this one without changing it,
      // and is still flagged, comes to you on its item's row, where you can tell it what to do, close it or dismiss it.
      const prefix = `author:${item}${this.itemEpoch(item)}:stack-review:`;
      const same = (j: JobRecord) => {
        const earlier = this.view.jobs.find((x) => x.job === j.purpose.key.slice(prefix.length));
        return !!earlier && succeeded(earlier) && this.rep<ReviewStackReport>(earlier).findings.some((f) => f.severity === "must-fix" && pairs.get(item)!.has(this.findingPair(f)));
      };
      const rounds = this.view.jobs.filter((j) => j.item === item && j.purpose.key.startsWith(prefix) && j.end && same(j));
      const asked = rounds.length;
      if (asked >= STACK_REVIEW_ROUNDS || this.view.byKey.get(key)?.some((j) => j.end)) {
        // What its author said to it, with the finding: you decide between them.
        const answered = this.view.byKey.get(key)?.findLast(succeeded) ?? rounds.findLast(succeeded);
        const said = answered && (this.rep<{ summary?: string }>(answered).summary ?? "").trim();
        this.raise(flag, {
          action: asked >= STACK_REVIEW_ROUNDS ? `The stack review still flags its patch after ${asked} rounds with its author` : "The stack review still flags its patch after its author's answer",
          detail: `${lines.join("\n").slice(0, 700)}${said ? `\nIts author answered: ${said.slice(0, 600)}` : ""}`,
          job: review.job,
          item,
        });
        continue;
      }
      this.resumeAuthor(
        item,
        key,
        "stack review",
        `The review of the whole stack found problems with your patch:\n${lines.join("\n")}\n\n${what} If another patch of the stack already does what yours does, drop your commits and report "left as-is", with that commit's sha in \`coveredBy\`. Then end with the JSON report again.`,
      );
    }
    return waiting;
  }

  // The flag asking you to submit a stack's patches that aren't on Phabricator yet.
  private submitNew(st: StackView, unsent: PatchId[]): Omit<NeedsUser, "key" | "since"> {
    const ps = unsent.map((pid) => this.s.patches[pid]);
    const unfiled = ps.some((p) => p.bug === null && p.bugDraft);
    return {
      action: `Submit ${ps.length} new ${ps.length === 1 ? "patch" : "patches"}`,
      detail: `${ps.map((p) => p.title.replace(/,\s*r=.*$/, "")).join("; ")}: on top of the stack, reviewed. ${unfiled ? "File their bugs (the drafts on their rows), then copy" : "Copy"} the moz-phab submit command.`.slice(0, 1000),
      stack: st.id,
    };
  }

  private newPatches(): void {
    if (this.s.step !== "review comments" && this.s.step !== "landing") return;
    const own = (i: ItemView) => this.ownPatches(i);
    for (const st of this.liveStacks()) {
      const items = Object.values(this.s.items).filter((i) => this.stackFolder(i) === st.folder);
      for (const i of items) if (i.state === "in stack" && own(i).length && own(i).every((p) => p.revision !== undefined && st.order.includes(p.id))) this.setItem(i.id, "waiting for review");
      if (st.order.every((pid) => this.s.patches[pid].revision !== undefined)) for (const n of this.s.needsUser) if (n.key.startsWith(`submit-new:${st.id}:`)) this.clear(n.key);
      // Its text as its patches are now: a bug filed since gives a title its number.
      for (const n of this.s.needsUser.filter((x) => x.key.startsWith(`submit-new:${st.id}:`))) {
        const now = this.submitNew(st, st.order.filter((pid) => this.s.patches[pid].revision === undefined));
        if (now.detail !== n.detail || now.action !== n.action) this.event(this.ev("needs-user", { key: n.key, ...now }));
      }
      const { fresh, amended } = this.toAppend(st);
      // Nothing left to add (a later attempt went through): an earlier one's conflict asks nothing anymore.
      if (!fresh.length && !amended.length) {
        for (const n of this.s.needsUser) if (n.stack === st.id && n.key.startsWith("failed:") && n.action === "Conflict while adding new patches on top of the stack") this.clear(n.key);
        continue;
      }
      // A dropped patch leaves the stack first (droppedPatches).
      if (st.order.some((pid) => droppedPatch(this.s, this.s.patches[pid]))) continue;
      if (this.heldBack(st, fresh)) {
        for (const n of this.s.needsUser) if (n.stack === st.id && n.key.startsWith("failed:") && n.action === "Conflict while adding new patches on top of the stack") this.clear(n.key);
        continue;
      }
      // Next to its fix's other patches, as its author's commits have them (a commit split in two or three: the other
      // patches of the stack were built on the whole): right after the one before it, else right before the one after
      // it; on top for a fix with none in the stack.
      const all = st.order.map((pid) => this.s.patches[pid]);
      for (const f of fresh) {
        const index = (x: PatchView) => (f.item && x.item === f.item ? patchIndex(this.s, f.item, undefined, x.id) : -1);
        const before = all.findLastIndex((x) => index(x) >= 0 && index(x) < index(f));
        const after = all.findIndex((x) => index(x) > index(f));
        all.splice(before >= 0 ? before + 1 : after >= 0 ? after : all.length, 0, f);
      }
      // By their authors' runs, not their shas, which the rewrite changes.
      const h = shortHash([...fresh, ...amended].map((p) => `${p.id}:${p.item ? this.latestAuthor(p.item)?.job : ""}`)).slice(0, 10);
      // An earlier attempt's conflict: this one, with the new patches since, stands for it.
      const conflicted = (n: NeedsUser) => n.stack === st.id && n.key.startsWith("failed:") && n.action === "Conflict while adding new patches on top of the stack";
      // v3: with its landed patches (--landed), left out where central has them. v5: a new patch next to its fix's others.
      const key = `append:${st.id}:${h}:v5`;
      for (const n of this.s.needsUser) if (conflicted(n) && !this.jobById(n.job)?.purpose.key.includes(h)) this.clear(n.key);
      // As in a review answer's rebuild: a conflict goes to resolve-conflict, then the rebuild is made again.
      const rewrite = (k: string) => {
        const e = this.rewriteEdits(`append-${st.id}-${h}`, all.map((p) => this.s.patches[p.id]));
        return this.want(k, () =>
          this.cli("rewrite", "stack.ts", ["rewrite", "--cwd", st.worktree, "--base", st.base ?? this.config.baseRef, "--branch", st.branch, "--order", all.map((p) => this.s.patches[p.id].sha).join(","), "--leave-conflict", ...this.landedArgs(all.map((p) => this.s.patches[p.id])), ...e.args], {
            cwd: st.worktree,
            files: e.files,
            purpose: { stack: st.id, reason: "new patches on top", patches: Object.fromEntries(all.map((p) => [this.s.patches[p.id].sha.slice(0, 12), p.id])) },
          }),
        );
      };
      // The new patches, reviewed with the stack first: one doing what a patch of the stack, or another new one, does
      // already goes back to its author, rather than conflicting on top of the stack, one rewrite at a time.
      // Not those back in it: they were reviewed and submitted.
      const unreviewed = fresh.filter((p) => p.revision === undefined);
      if (unreviewed.length) {
        const review = this.wantAgent(`review-new:${st.id}:${h}`, "review-stack", "review-new-patches", { base: st.base ?? this.config.baseRef, branch: st.branch, worktree: st.worktree, shas: unreviewed.map((p) => p.sha).join(" ") }, {
          cwd: st.worktree,
          purpose: { stack: st.id },
        });
        if (!review || this.stackFindings(review, "It reviewed your commit, before it goes on top of the stack. Address them by amending your commit.")) continue;
      }
      let rw = rewrite(key);
      if (!rw) continue;
      // Each conflict resolved, the rewrite runs again (for the Differential Revision lines and the patches after it),
      // until one goes through.
      let stopped = false;
      for (let round = 0, conflict = this.out<{ conflict?: { sha: string; files: string[] } }>(rw).conflict; conflict; round++) {
        const at = conflict;
        const res = this.wantAgent(`resolve:${st.id}:append-${h}:${at.sha}`, "resolve", "resolve-conflict", { sha: at.sha, base: st.branch, files: at.files.join(", ") }, {
          cwd: st.worktree,
          purpose: { stack: st.id, sha: at.sha, patches: Object.fromEntries(Object.entries(rw.purpose.patches ?? {}).filter(([sha]) => at.sha.startsWith(sha))) },
        });
        if (!res) {
          stopped = true;
          break;
        }
        const r = this.rep<ResolveConflictReport>(res);
        if (r.state !== "resolved" || !r.commit) {
          stopped = true;
          if (!this.want(`abort:${res.job}`, () => this.cli("abort", "sh", ["-c", ABORT_CHERRY_PICK], { cwd: st.worktree, purpose: { stack: st.id } }))) break;
          // What it fixes the stack does already: its author keeps only what isn't covered, or drops it, as in an assembly.
          const item = [...fresh, ...amended].find((p) => at.sha.startsWith(p.sha.slice(0, 12)) || p.sha.startsWith(at.sha.slice(0, 12)))?.item;
          if (r.state === "already fixed" && item) {
            this.clear(`failed:${res.job}`);
            this.resumeAuthor(
              item,
              `author:${item}${this.itemEpoch(item)}:covered:${res.job}`,
              "covered",
              `Adding your commit ${at.sha.slice(0, 12)} on top of the stack, it conflicted with a change that already does what it does: ${r.explanation}\n\nThat commit is in this repository (\`git show\` it). Rebase your commits on top of it and keep only what it doesn't already do (each part you keep has to be needed on its own). If nothing is left, drop your commits and report "left as-is", with that commit's sha in \`coveredBy\`. Then end with the JSON report again.`,
            );
            break;
          }
          this.raise(`failed:${res.job}`, { action: "Conflict while adding new patches on top of the stack", detail: r.explanation.slice(0, 1500), job: res.job, stack: st.id });
          break;
        }
        const next = rewrite(round === 0 ? `${key}:resolved` : `${key}:resolved-${at.sha.slice(0, 12)}`);
        if (!next) {
          stopped = true;
          break;
        }
        rw = next;
        conflict = this.out<{ conflict?: { sha: string; files: string[] } }>(rw).conflict;
      }
      if (stopped) continue;
      const { id, ...rest } = st;
      this.event(this.ev("stack", { stack: id, ...rest, order: all.map((p) => p.id) }));
      for (const i of new Set([...fresh, ...amended].map((p) => p.item!))) this.setItem(i, "in stack");
      // One flag for every patch of the stack not on Phabricator yet: those an earlier one asked for too.
      const unsent = all.filter((p) => this.s.patches[p.id].revision === undefined);
      for (const n of this.s.needsUser) if (n.key.startsWith(`submit-new:${st.id}:`) && n.key !== `submit-new:${st.id}:${h}`) this.clear(n.key);
      this.raise(`submit-new:${st.id}:${h}`, this.submitNew(st, unsent.map((p) => p.id)));
    }
  }

  // A backout reopens its revisions on Phabricator: then, once the sheriff said why on one of their bugs, the patches it took that
  // the failure names (by their files or tests; all of them when it names none of theirs) are its cause. Each cause's
  // author is told; it lands again only once a try push shows the failing jobs green with its fix. The others may land
  // again right away.
  private backouts(): void {
    for (const [pid, at] of Object.entries(this.s.reopened)) {
      const p = this.s.patches[pid];
      if (!p || p.bug === null || this.s.backouts[pid]?.at === at) continue;
      // Landed again since (the sheriff's reason never found): that backout is over. Else the request would go back to
      // landing, and landing to done, on every pass.
      if (landingState(this.s, p).landed && (this.s.landedAt[p.id] ?? "") > at) continue;
      if (this.s.step === "done") this.setStep("landing");
      // What the same backout took: the revisions reopened with it.
      const taken = Object.entries(this.s.reopened)
        .filter(([, t]) => Math.abs(Date.parse(t) - Date.parse(at)) < HOUR)
        .map(([id]) => this.s.patches[id])
        .filter((x) => x !== undefined);
      // The sheriff's comment may come a few minutes after the backout, and on one of its bugs only: theirs are asked
      // again every few minutes until it's on one of them.
      const asked = [...this.jobsKeyed(`backout-reason:${pid}:${at}:`)];
      const last = asked.at(-1);
      const said = taken
        .map((x) => this.jobsKeyed(`backout-reason:${x.id}:${this.s.reopened[x.id]}:`).at(-1))
        .map((j) => (j && succeeded(j) ? this.out<BugLandings[]>(j)[0]?.backout : undefined))
        .find((b) => b && Date.parse(b.t) >= Date.parse(at) - HOUR);
      if (!said) {
        if (!last || (last.end && this.ctx.now - last.startedAt >= 5 * 60_000)) {
          this.want(`backout-reason:${pid}:${at}:${asked.length}`, () => this.cli("backout-reason", "bugzilla.ts", ["landings", String(p.bug)], { priority: REVIEW_PRIORITY }));
        }
        continue;
      }
      // Its files, after an "@" or in a failure line ("TEST-UNEXPECTED-FAIL | dom/…/test_x.html | …").
      const names = [...said.text.matchAll(/(?:@\s*|TEST-UNEXPECTED-\w+ \| )([\w./-]+\.(?:html|xhtml|xht|js|toml|ini))/g)].map((m) => m[1].split("/").pop()!);
      const named = (x: PatchView) => [...this.patchFiles(x), ...(x.item ? (this.s.items[x.item]?.group.tests ?? []) : [])].some((f) => names.some((n) => f === n || f.endsWith(`/${n}`)));
      const causes = taken.filter(named);
      this.event(this.ev("backout", { patch: pid, at, reason: said.text, culprit: causes.length ? causes.includes(p) : true }));
    }
    // Its patches go back to the bottom of their stack, in Phabricator's order, to land again from there.
    const stacked = new Set(Object.values(this.s.stacks).flatMap((st) => st.order));
    for (const st of this.liveStacks()) {
      const depth = (p: PatchView): number => {
        const parent = Object.values(this.s.patches).find((x) => x.revision !== undefined && x.revision === p.review?.parent);
        return parent ? 1 + depth(parent) : 0;
      };
      const back = Object.keys(this.s.backouts)
        .map((id) => this.s.patches[id])
        .filter((p) => p?.item !== undefined && !stacked.has(p.id) && !landingState(this.s, p).landed && this.stackFolder(this.s.items[p.item]) === st.folder)
        .sort((a, b) => depth(a) - depth(b));
      if (!back.length || this.heldBack(st, back)) continue;
      const all = [...back, ...st.order.map((pid) => this.s.patches[pid])];
      const h = shortHash(all.map((p) => p.id)).slice(0, 10);
      const e = this.rewriteEdits(`backout-${st.id}-${h}`, all);
      const rw = this.want(`backout-stack:${st.id}:${h}`, () =>
        this.cli("rewrite", "stack.ts", ["rewrite", "--cwd", st.worktree, "--base", st.base ?? this.config.baseRef, "--fetch", "--branch", st.branch, "--order", all.map((p) => p.sha).join(","), ...e.args], {
          cwd: st.worktree,
          files: e.files,
          purpose: { stack: st.id, reason: "backed out", patches: Object.fromEntries(all.map((p) => [p.sha.slice(0, 12), p.id])) },
        }),
      );
      if (!rw) continue;
      if (this.out<{ conflict?: unknown }>(rw).conflict) {
        this.raise(`failed:${rw.job}`, { action: "Conflict while putting backed out patches back in the stack", detail: "stack.ts rewrite stopped on a conflict", job: rw.job, stack: st.id });
        continue;
      }
      const { id, ...rest } = st;
      this.event(this.ev("stack", { stack: id, ...rest, order: all.map((p) => p.id) }));
    }
    // One question per fix, about all its patches the backout took: asked once per patch, an author that fixed the first
    // answers the second with its commits unchanged.
    const byItem = new Map<ItemId, { at: string; reason: string; patches: PatchView[] }>();
    for (const [pid, b] of Object.entries(this.s.backouts)) {
      const p = this.s.patches[pid];
      if (!b.culprit || b.verified || !p?.item) continue;
      const g = byItem.get(p.item) ?? { at: b.at, reason: b.reason, patches: [] };
      g.patches.push(p);
      byItem.set(p.item, g);
    }
    for (const [item, { at, reason, patches }] of byItem) {
      const names = patches.map((p) => `D${p.revision} (${p.title})`).join(", ");
      // Its answer under a key of its own (one per patch, from before), or the fix's.
      const earlier = this.jobsKeyed(`author:${item}${this.itemEpoch(item)}:backout:`).findLast((j) => j.purpose.key.endsWith(`:${at}`) && succeeded(j));
      const key = earlier?.purpose.key ?? `author:${item}${this.itemEpoch(item)}:backout:${at}`;
      const run = this.resumeAuthor(
        item,
        key,
        "backout",
        `${names} landed, then ${patches.length > 1 ? "were" : "was"} backed out:\n${reason}\n\nRead the failure (the log linked above, and the test's runs with fx-tests) and find whether your patches cause it. If they don't, leave your commits as they are and say what causes it in \`disagreement\`. If they do, fix it by amending your commits. Then end with the JSON report again. They land again only once a try push shows those jobs green with your fix.`,
      );
      if (!run) continue;
      // Not its patches': they may land again as they are.
      if (this.rep<InvestigateReport>(run).disagreement) {
        for (const p of patches) this.event(this.ev("backout", { patch: p.id, at, reason, culprit: false }));
        continue;
      }
      // Its answer reviewed and back on its way to Phabricator: then the push.
      if (this.s.items[item].state !== "waiting for review") continue;
      const st = Object.values(this.s.stacks).find((x) => patches.some((p) => x.order.includes(p.id)));
      if (!st) continue;
      const text = `Verify ${names} after ${patches.length > 1 ? "their" : "its"} backout, with the fix: the jobs that failed must be green. The backout: ${reason.slice(0, 1500)}`;
      const n = (this.s.verifyAsked ?? []).indexOf(text) + 1;
      if (!n) {
        this.event(this.ev("verify-asked", { text }));
        continue;
      }
      const pushes = Object.values(this.s.pushes).filter((x) => x.id.startsWith(`${st.id}-ask${n}-`) && x.rev);
      for (const p of patches) if (pushes.length && pushes.every((x) => this.clearOf(x.id, p.id))) this.event(this.ev("backout-verified", { patch: p.id }));
    }
  }

  // -------------------------------------------------------------------------
  // 10. Landing

  private landing(): void {
    const patches = Object.values(this.s.patches).filter((p) => p.revision !== undefined);
    const landed = (p: PatchView) => landingState(this.s, p).landed;
    const accepted = (p: PatchView) => landingState(this.s, p).accepted;
    // At any step: a stack partly submitted (bugs still to file) has groups that landed.
    for (const item of Object.values(this.s.items)) {
      // Not one its fix dropped (abandoned on Phabricator): that one never lands.
      // One not submitted yet hasn't landed: the item waits for it.
      const own = Object.values(this.s.patches).filter((p) => p.item === item.id && (p.revision !== undefined ? !droppedPatch(this.s, p) : !outOfLatestFix(this.s, p)));
      if (own.length > 0 && own.every(landed) && item.state !== "landed") this.setItem(item.id, "landed");
      // Backed out: it waits again.
      else if (item.state === "landed" && !own.every(landed)) this.setItem(item.id, "waiting for review");
    }
    // Before review comments (bugs still to file for other patches, say), patches a reviewer accepted already land too:
    // their stack follows central and its landing order, as at the landing step, without moving the request on.
    const early = this.s.step !== "review comments" && this.s.step !== "landing";
    if (early && !patches.some((p) => accepted(p) && !landed(p) && !droppedPatch(this.s, p))) {
      this.partlySubmitted();
      return;
    }
    if (!early && !this.landingStep(patches, landed, accepted)) return;
    this.landingOrder(early);
  }

  // Done once every patch landed, the landing step once one is accepted; false: not at the landing step.
  private landingStep(patches: PatchView[], landed: (p: PatchView) => boolean, accepted: (p: PatchView) => boolean): boolean {
    // Not while an item is still being fixed (a test you asked to fix once the others landed): its patches come on top.
    const fixing = this.newItems.size > 0 || this.asksYou() || Object.values(this.s.items).some((i) => !SETTLED.includes(i.state) && i.state !== "blocked" || ["reviewed", "in stack", "in try"].includes(i.state));
    // Not those of an item closed without landing (handed back to you, left as-is): nothing of the request's to wait for.
    const closed = (p: PatchView) => p.item !== undefined && TERMINAL.includes(this.s.items[p.item]?.state) && this.s.items[p.item].state !== "landed";
    const live = patches.filter((p) => !closed(p) && !droppedPatch(this.s, p));
    if (live.length > 0 && live.every(landed) && !fixing) {
      this.setStep("done");
      return false;
    }
    if (patches.some(accepted)) this.setStep("landing");
    if (this.s.step !== "landing") {
      this.partlySubmitted();
      return false;
    }
    return true;
  }

  // Each stack in its landing order on the latest central: those that can land at the bottom, a patch whose diff no
  // longer applies there resolved and asked to be resubmitted.
  private landingOrder(early: boolean): void {
    const landed = (p: PatchView) => landingState(this.s, p).landed;
    for (const st of this.liveStacks()) {
      // Before the landing step, only those on Phabricator: another may be on its way to try.
      if (early && !st.order.some((pid) => this.s.patches[pid]?.revision !== undefined)) continue;
      // A hard dep on a patch outside the stack that landed (Lando put it on autoland) is met, for good.
      const metHere = (d: Dep) => d.kind === "hard" && !st.order.includes(d.needs) && this.s.patches[d.needs] !== undefined && landed(this.s.patches[d.needs]);
      const ps = st.order.map((pid) => {
        const p = this.s.patches[pid];
        for (const d of p.deps.filter(metHere)) this.event(this.ev("dep-removed", { patch: pid, needs: d.needs, final: true }));
        return { ...p, deps: p.deps.filter((d) => !metHere(d)) };
      });
      // What makes patches landable, not their order or shas: the reorder below changes those. And the ordering's rules:
      // a stack ordered by earlier ones is ordered again (fixes-v1: one fix's patches together; met-v1: deps outside it that
      // landed).
      // Its hard deps too: one removed (met) lets its patch land.
      // submitted-v1: those not on Phabricator yet above those that are.
      // Its textual deps found again on the stack as it is now: patches added or rewritten since its assembly (an item's
      // new commit under its patches already in the stack) have none yet, and those found on an earlier order are stale.
      const deps = this.want(`deps:${st.id}:landing:${shortHash(ps.map((p) => p.sha))}`, () =>
        this.cli("deps", "stack.ts", ["deps", "--cwd", st.worktree, "--base", st.base ?? this.config.baseRef], { cwd: st.worktree, purpose: { stack: st.id, patches: Object.fromEntries(ps.map((p) => [p.sha.slice(0, 12), p.id])) } }),
      );
      const h = shortHash([...ps.map((p) => `${p.id}:${JSON.stringify(landingState(this.s, p))}:${p.revision !== undefined}:${p.deps.filter((d) => d.kind === "hard").map((d) => d.needs).join(",")}`).sort(), "fixes-v1", "met-v1", "submitted-v1"]) + this.stepEpoch("landing");
      const file = dataPath(this.config, this.s.id, `landable-${st.id}-${h}.json`);
      // Ordered once they're found; an order made already goes on meanwhile (a rewrite since gave the stack new shas):
      // deps found otherwise change h.
      if (!deps && !this.view.byKey.has(`order-landable:${st.id}:${h}`)) continue;
      const ord = this.want(`order-landable:${st.id}:${h}`, () =>
        this.cli("order", "stack.ts", ["order", file, "--cwd", st.worktree, "--base", st.base ?? this.config.baseRef], {
          purpose: { stack: st.id },
          files: [
            {
              path: file,
              content:
                JSON.stringify({
                  patches: ps.map((p) => ({ id: p.id, effort: p.effort, value: this.s.items[p.item ?? ""]?.group.ratePerWeek, testOnly: p.testOnly, ...(p.item ? { fix: p.item } : {}), ...(p.revision !== undefined ? { submitted: true } : {}), ...landingState(this.s, p) })),
                  deps: ps.flatMap((p) => p.deps),
                  previous: st.order,
                }) + "\n",
            },
          ],
        }),
      );
      if (!ord) continue;
      const o = this.out<OrderOutput>(ord);
      // What it needed from outside the stack landed: that dep is gone for good.
      for (const d of o.metDeps ?? []) if (this.s.patches[d.patch]?.deps.some((x) => x.needs === d.needs)) this.event(this.ev("dep-removed", { patch: d.patch, needs: d.needs, final: true }));
      // One reorg to ask for at a time, for the stack's order: an earlier one's is moot.
      // Keyed by Phabricator's order too: the same order asked for again after a reorg elsewhere is a new question. And by
      // how many are still to land: one landing since (it leaves the stack) changes what the flag says.
      const toLand = o.landable.filter((pid) => st.order.includes(pid) && this.s.patches[pid] && !landingState(this.s, this.s.patches[pid]).landed).length;
      const asked = `land:${st.id}:${shortHash([...st.order, "|", ...(this.phabOrder(st) ?? []), "|", String(toLand)]).slice(0, 10)}`;
      const landKey = this.reorgAsk(st, asked);
      for (const n of this.s.needsUser) if (n.key.startsWith(`land:${st.id}:`) && n.key !== landKey) this.clear(n.key);
      // Nothing to land: its landed patches still leave it, unless all did (a request reopened after they landed, for an
      // author's question): nothing to rewrite then.
      if (!o.landable.length) {
        this.clear(landKey);
        if (o.order.join() === st.order.join() || !o.order.length) continue;
      }
      // Every patch on Phabricator still open landable: the stack lands as Phabricator has it, in any order. It keeps that
      // order (those not sent yet above), so there's nothing to reorg.
      const phabNow = this.phabOrder(st) ?? st.submittedOrder?.filter((pid) => this.s.patches[pid]?.revision !== undefined);
      const allLandable = phabNow !== undefined && o.order.filter((pid) => this.s.patches[pid]?.revision !== undefined).every((pid) => o.landable.includes(pid));
      // Otherwise those that can land go down, each where it is among them, and the others stay in the stack's order: what
      // a patch is built on (another fix's patches under it) is that order, not a dep.
      const kept = (ids: PatchId[]) => keptOrder(st.order, ids, (pid) => this.s.patches[pid]?.item);
      const target = allLandable ? [...phabNow.filter((pid) => o.order.includes(pid)), ...o.order.filter((pid) => !phabNow.includes(pid))] : [...kept(o.order.filter((pid) => o.landable.includes(pid))), ...kept(o.order.filter((pid) => !o.landable.includes(pid)))];
      // Landed patches leave the order once central has them: one landed on autoland only stays at the bottom, as the
      // patches above it build on it; the rewrite on central finds those it has empty.
      const landedHere = st.order.filter((pid) => !target.includes(pid) && landed(this.s.patches[pid]));
      const rebuilt = [...landedHere, ...target];
      // v2: earlier versions gave landed patches an edit, which the rewrite refused. v3: with the landed patches central
      // doesn't have yet. v4: those central has under their revision left out, rather than picked again (a commit Lando
      // reformatted conflicts). v5: also when the branch was left on central.
      // A base made since the stack was last rewritten (an autoland commit put in it): rewritten on it, by its head.
      // One that stopped on a conflict left the stack where it was.
      const ended = (what: string[]) => Math.max(0, ...this.view.jobs.filter((j) => succeeded(j) && what.includes(j.purpose.what) && (what.includes("base") || (j.purpose.stack === st.id && !this.out<{ conflict?: unknown }>(j).conflict))).map((j) => j.end!.at));
      const rebased = this.baseHead !== undefined && ended(["base"]) > ended(["assemble", "rewrite"]);
      // v6: a conflict left for the resolve-conflict agent.
      const onBase = rebased || this.view.byKey.has(`rewrite-land:${st.id}:${h}:v6:${this.baseHead}`);
      const rwKey = `rewrite-land:${st.id}:${h}:v6${onBase ? `:${this.baseHead}` : ""}`;
      const stBase = onBase ? this.config.baseRef : (st.base ?? this.config.baseRef);
      // In its landing order already: an earlier reorder that failed asks nothing anymore.
      if (target.join() === st.order.join() && !this.view.byKey.has(rwKey)) {
        for (const n of this.s.needsUser) if (n.key.startsWith("failed:") && this.view.jobs.some((j) => j.job === n.job && j.purpose.stack === st.id && j.purpose.reason === "landing order")) this.clear(n.key);
      }
      // A patch that switched between waiting for review and landable (h is of what makes them landable): the stack
      // goes on the latest central, where Lando lands them, even in the same order; one whose diff no longer applies
      // there is resolved, then asked to be resubmitted (reviewComments).
      const switched = this.jobsKeyed(`rewrite-land:${st.id}:${h}:v6`).length === 0;
      if ((target.join() !== st.order.join() || rebased || switched || this.view.byKey.has(rwKey)) && !this.heldBack(st)) {
        // Landed patches get no edit.
        const e = this.rewriteEdits(`land-${st.id}-${h}`, target.map((pid) => this.s.patches[pid]));
        const rewrite = (key: string) =>
          this.want(key, () =>
            // On the latest central: what lands goes on top of it.
            this.cli("rewrite", "stack.ts", ["rewrite", "--cwd", st.worktree, "--base", stBase, "--fetch", "--branch", st.branch, "--leave-conflict", "--order", rebuilt.map((pid) => this.s.patches[pid].sha).join(","), ...this.landedArgs(rebuilt.map((pid) => this.s.patches[pid])), ...e.args], {
              cwd: st.worktree,
              files: e.files,
              purpose: { stack: st.id, patches: Object.fromEntries(rebuilt.map((pid) => [this.s.patches[pid].sha.slice(0, 12), pid])), reason: "landing order" },
            }),
          );
        // A conflict (lines its base changed, an autoland commit put in it say) goes to the resolve-conflict agent; the
        // rewrite runs again with its commit in place of the one that conflicted, until one goes through.
        let rw = rewrite(rwKey);
        let stopped = false;
        for (let key = rwKey; rw && this.out<{ conflict?: { sha: string; files: string[] } }>(rw).conflict; ) {
          const { sha, files } = this.out<{ conflict: { sha: string; files: string[] } }>(rw).conflict;
          const res = this.wantAgent(`resolve:${st.id}:land-${h}:${sha}`, "resolve", "resolve-conflict", { sha, base: st.branch, files: files.join(", ") }, { cwd: st.worktree, purpose: { stack: st.id, sha, patches: { [sha.slice(0, 12)]: rebuilt.find((pid) => this.s.patches[pid].sha === sha) ?? "" } } });
          if (!res) {
            stopped = true;
            break;
          }
          const r = this.rep<ResolveConflictReport>(res);
          if (r.state !== "resolved" || !r.commit) {
            // Not left in progress: the stack's other jobs run in its worktree.
            if (this.want(`abort:${res.job}`, () => this.cli("abort", "sh", ["-c", ABORT_CHERRY_PICK], { cwd: st.worktree, purpose: { stack: st.id } }))) {
              this.raise(`failed:${res.job}`, { action: "Conflict while moving landable patches down", detail: r.explanation.slice(0, 1500), job: res.job, stack: st.id });
            }
            stopped = true;
            break;
          }
          key = `${key}:resolved-${sha.slice(0, 12)}`;
          rw = rewrite(key);
        }
        if (!rw || stopped) continue;
        // An earlier reorder's conflict, since resolved: this one went through.
        for (const n of this.s.needsUser) if (n.key.startsWith("failed:") && n.stack === st.id && n.action === "Conflict while moving landable patches down") this.clear(n.key);
        const empty = this.out<{ empty?: string[] }>(rw).empty ?? [];
        const order = rebuilt.filter((pid) => !landedHere.includes(pid) || !empty.some((sha) => this.s.patches[pid].sha.startsWith(sha) || sha.startsWith(this.s.patches[pid].sha)));
        if (order.join() !== st.order.join() || (onBase && stBase !== st.base)) {
          const { id, ...rest } = st;
          this.event(this.ev("stack", { stack: id, ...rest, order, base: stBase }));
          continue;
        }
        const adapts = o.flippedSoftDeps.map((d, i) =>
          this.wantAgent(`adapt:${st.id}:${h}:${i}`, "adapt", "adapt-soft-dep", { patchA: this.s.patches[d.patch]?.sha ?? d.patch, patchB: this.s.patches[d.needs]?.sha ?? d.needs, reason: d.reason }, { cwd: st.worktree, purpose: { stack: st.id, patch: d.patch } }),
        );
        if (adapts.some((a) => !a)) continue;
        if (adapts.length > 0 && !this.want(`refresh:${st.id}:${h}`, () => this.cli("refresh", "stack.ts", ["import", "--cwd", st.worktree, `${st.base ?? this.config.baseRef}..${st.branch}`], { cwd: st.worktree, purpose: { stack: st.id } }))) continue;
      }
      // Whenever the stack's order differs from Phabricator's, whichever reorder made it: landable patches already at the
      // bottom there need nothing. A reorg that failed left Phabricator's order as it was, whatever the copy recorded.
      // Those not submitted yet aren't on Phabricator: above the others, they're for moz-phab submit, not reorg.
      const sent = st.order.filter((pid) => this.s.patches[pid]?.revision !== undefined);
      const phab = this.phabOrder(st) ?? st.submittedOrder?.filter((pid) => sent.includes(pid));
      // None to land: no reorg moves them down (raising one cleared above made a new key each pass, without end).
      if ((!landKey.includes(":failed-") && (!phab || phab.join() === sent.join())) || toLand === 0) {
        this.clear(landKey);
        continue;
      }
      const n = toLand;
      const k = o.flippedSoftDeps.length;
      const adapted = k ? ` (${k} soft ${k === 1 ? "dependency" : "dependencies"} adapted)` : "";
      this.raise(landKey, { action: `Stack reordered: ${n} landable ${n === 1 ? "patch" : "patches"} moved to the bottom`, detail: `Run moz-phab reorg so Phabricator has the new order${adapted}.`, stack: st.id });
    }
  }

  // Before landing (some bugs still to file, or nothing accepted yet): when the stack orders its submitted patches
  // otherwise than Phabricator has them, you reorg them. The stack's own order is its assembly's: nothing is moved here.
  private partlySubmitted(): void {
    for (const st of this.liveStacks()) {
      const sent = st.order.filter((pid) => this.s.patches[pid]?.revision !== undefined);
      const key = (phab: PatchId[]) => `land:${st.id}:${shortHash([...st.order, "|", ...phab])}`;
      const stale = (keep?: string) => {
        for (const n of this.s.needsUser) if (n.key.startsWith(`land:${st.id}:`) && n.key !== keep) this.clear(n.key);
      };
      if (sent.length === 0) {
        stale();
        continue;
      }
      // Phabricator's order of them, bottom first: each one's parent among them.
      const byRev = new Map(sent.map((pid) => [this.s.patches[pid].revision, pid]));
      const phab: PatchId[] = [];
      let next = sent.filter((pid) => !byRev.has(this.s.patches[pid].review?.parent));
      while (next.length === 1 && phab.length < sent.length) {
        phab.push(next[0]);
        const rev = this.s.patches[next[0]].revision;
        next = sent.filter((pid) => this.s.patches[pid].review?.parent === rev);
      }
      // Where landed ones are among them doesn't matter: they're in central.
      const open = (l: PatchId[]) => l.filter((pid) => !this.s.landedAt[pid]);
      if (phab.length !== sent.length || open(phab).join() === open(sent).join()) {
        stale();
        continue;
      }
      // Copied, the reorg is taken as run; Phabricator still having the old order at a check made since, it wasn't
      // (you answered No, or it failed): asked again, once per copy.
      const copied = Math.max(...[...this.view.dismissed].filter(([k]) => k === key(phab) || k.startsWith(`${key(phab)}:after-`)).map(([, t]) => t));
      const checked = Number.isFinite(copied) && this.jobsOf("poll").some((j) => succeeded(j) && j.startedAt > copied);
      const ask = this.reorgAsk(st, checked ? `${key(phab)}:after-${copied}` : key(phab));
      stale(ask);
      this.raise(ask, { action: "Stack reordered: Phabricator has its submitted patches in another order", detail: checked ? "Phabricator still has the old order: run moz-phab reorg on them so it has the stack's order." : "Run moz-phab reorg on them so Phabricator has the stack's order.", stack: st.id });
    }
  }

  // Running a land ⚑'s reorg from the page answers it as it starts; that run failing (no network, say), it's asked again:
  // a new key for each failed run since the first answer, until one succeeds.
  private reorgAsk(st: StackView, asked: string): string {
    // The same order again after the factory cleared its ⚑ (a patch back in review for a while, then accepted again): a
    // new question, under a key never raised. Not after you answered it.
    let key = asked;
    for (let t = this.view.factoryCleared.get(key); t !== undefined && !this.view.dismissed.has(key); t = this.view.factoryCleared.get(key)) key = `${key}:again-${t}`;
    const answers = [...this.view.dismissed].filter(([k]) => k === key || k.startsWith(`${key}:failed-`)).map(([, t]) => t);
    if (!answers.length) return key;
    const runs = this.view.jobs.filter((j) => j.name === "moz-phab reorg" && j.purpose.stack === st.id && j.end !== undefined && j.startedAt >= Math.min(...answers));
    const failed = runs.findLast((j) => j.end!.exitCode !== 0);
    return failed && !runs.some((j) => j.end!.exitCode === 0 && j.startedAt > failed.startedAt) ? `${key}:failed-${failed.job}` : key;
  }

  // The stack's order on Phabricator, bottom first, from the parents its last check read: a reorg however you ran it.
  // Undefined unless they chain all its patches.
  private phabOrder(st: StackView): PatchId[] | undefined {
    const ps = st.order.map((pid) => this.s.patches[pid]).filter((p) => p.revision !== undefined);
    const byRev = new Map(ps.map((p) => [p.revision, p.id]));
    const order: PatchId[] = [];
    let next = ps.filter((p) => !byRev.has(p.review?.parent));
    while (next.length === 1 && order.length < ps.length) {
      order.push(next[0].id);
      next = ps.filter((p) => p.review?.parent !== undefined && p.review.parent === next[0].revision);
    }
    return order.length === ps.length ? order : undefined;
  }

  // A submitted patch's commit in its author's worktree has no Differential Revision line: every rewrite of a stack
  // gives it back, or the next moz-phab submit would make a new revision. Edits keyed by sha, merged with others.
  // The landed ones among a rewrite's patches: left out where central has them (stack.ts rewrite --landed).
  private landedArgs(patches: PatchView[]): string[] {
    const landed = patches.filter((p) => this.s.landedAt[p.id]);
    return landed.length ? ["--landed", landed.map((p) => p.sha).join(",")] : [];
  }

  private rewriteEdits(name: string, patches: PatchView[], edits: Record<string, MessageEdit> = {}): { args: string[]; files: { path: string; content: string }[] } {
    const all: Record<string, MessageEdit> = { ...edits };
    for (const p of patches) if (p.revision !== undefined) all[p.sha] = { ...all[p.sha], revision: `https://phabricator.services.mozilla.com/D${p.revision}` };
    // A commit once another patch's (an import that took it for that one): with no revision of its own, it loses the
    // trailer (and title bug) it got from that patch.
    for (const p of patches) {
      if (p.revision !== undefined) continue;
      const was = Object.values(this.s.patches).filter((x) => x.id !== p.id && x.revision !== undefined && (this.s.patchShas[x.id] ?? []).includes(p.sha));
      if (was.length) all[p.sha] = { ...all[p.sha], others: { revisions: was.map((x) => x.revision!), bugs: p.bug ? [] : was.flatMap((x) => (x.bug ? [x.bug] : [])) } };
    }
    if (Object.keys(all).length === 0) return { args: [], files: [] };
    const file = dataPath(this.config, this.s.id, `edits-${name}.json`);
    return { args: ["--edits", file], files: [{ path: file, content: JSON.stringify(all) + "\n" }] };
  }

  // Each worktree is ~6 GB: those of groups closed without a fix, and the signal worktrees a redo replaced, go
  // right away, once nothing runs in them; those of items that landed 4 hours after, when a backout gets unlikely (one
  // restores it from its kept branch).
  // A push planned in it, still waiting for you or to be made, uses it too.
  private worktreeUsed(path: string): boolean {
    return (
      pushWaitsIn(this.s, this.view, path) ||
      this.jobs.running.some((r) => r.cwd === path || r.cwd?.startsWith(`${path}/`)) ||
      this.actions.some((a) => a.type === "start" && (a.plan.cwd === path || a.plan.cwd?.startsWith(`${path}/`)))
    );
  }

  // Picked by the loop to make room in the pool for an item that needs one, and still idle; a moved item's included.
  // A finished request's too: the loop picks those unused the longest, and theirs would stay picked, never removed.
  private evictPicked(): void {
    if (!this.ctx.evicting?.size) return;
    for (const w of itemWorktrees(this.s, this.view, this.config.worktreesDir).filter((w) => w.idle && this.ctx.evicting?.has(w.name) && !this.worktreeUsed(join(this.config.worktreesDir, w.name)))) {
      const restore = this.jobsKeyed(`wt-restore:${w.name}:`).findLast((r) => succeeded(r));
      this.want(restore ? `remove:${w.name}:after:${restore.job}` : `remove:${w.name}`, () => this.cli("remove", "worktree.ts", ["remove", w.name], { cwd: this.config.firefoxRepo, item: w.item, purpose: { item: w.item } }));
    }
  }

  private pruneWorktrees(): void {
    const used = (path: string) => this.worktreeUsed(path);
    this.evictPicked();
    for (const j of this.jobsOf("worktree").filter(succeeded)) {
      const { name, path } = this.out<{ name: string; path: string }>(j);
      const item = j.purpose.item === undefined ? undefined : this.s.items[j.purpose.item];
      const landed = (i: ItemView) => {
        const at = Object.values(this.s.patches).filter((p) => p.item === i.id && p.revision !== undefined && !droppedPatch(this.s, p)).map((p) => this.s.landedAt[p.id]);
        return i.state === "landed" && at.length > 0 && at.every((t) => t !== undefined && this.ctx.now - Date.parse(t) > 4 * HOUR);
      };
      const closed = item !== undefined && (item.state === "left as-is" || item.state === "handed back" || landed(item));
      const replaced = j.purpose.key.startsWith("wt:signal") && j.purpose.key !== `wt:signal${this.annotationsEpoch()}`;
      if (!closed && !replaced) continue;
      if (used(path)) continue;
      // Brought back for an author you sent to it (a closed item you resume or restart): kept for it.
      if (item && waitedFor(this.s, this.view, item.id)) continue;
      // Restored since: the latest restore decides, and its removal has a key of its own.
      if (this.jobsKeyed(`wt-restore:${name}:`).some((r) => succeeded(r) && r.startedAt > j.startedAt)) continue;
      const key = j.purpose.key.startsWith("wt-restore:") ? `remove:${name}:after:${j.job}` : `remove:${name}`;
      this.want(key, () => this.cli("remove", "worktree.ts", ["remove", name], { cwd: this.config.firefoxRepo, ...(item ? { item: item.id, purpose: { item: item.id } } : {}) }));
    }
  }

  // Once a request is done, its worktrees go, except those of groups you took over: yours now. The cwd is the main
  // checkout: worktree.ts remove kills every process under the worktree, which would include a job running inside it.
  private cleanup(): void {
    // Each name's latest: one restored after a removal has a removal of its own (as in pruneWorktrees).
    const latest = new Map<string, JobRecord>();
    for (const j of this.view.jobs) {
      // A split request's groups went to the new requests, with their worktrees.
      if (j.purpose.what === "worktree" && succeeded(j) && !(j.purpose.item !== undefined && (this.s.splitInto || this.s.items[j.purpose.item]?.state === "taken over"))) latest.set(this.out<{ name: string }>(j).name, j);
    }
    // The stack's stays while its landings are watched (a backout comes back to it).
    const watched = this.s.finishedAt !== undefined && this.ctx.now - Date.parse(this.s.finishedAt) <= 3 * 24 * HOUR;
    const stacks = new Set(Object.values(this.s.stacks).map((st) => basename(st.worktree)));
    for (const [name, j] of latest) {
      if (watched && stacks.has(name)) continue;
      const key = j.purpose.key.startsWith("wt-restore:") ? `remove:${name}:after:${j.job}` : `remove:${name}`;
      this.want(key, () => this.cli("remove", "worktree.ts", ["remove", name], { cwd: this.config.firefoxRepo }));
    }
  }
}

// Each id after the ids it needs that come later in the list (in their order); the others keep their places.
export function afterTheirDeps(ids: string[], needs: (id: string) => string[]): string[] {
  const out = [...ids];
  for (const id of ids) {
    const deps = needs(id).filter((d) => d !== id && out.includes(d));
    if (deps.length === 0 || Math.max(...deps.map((d) => out.indexOf(d))) < out.indexOf(id)) continue;
    out.splice(out.indexOf(id), 1);
    out.splice(Math.max(...deps.map((d) => out.indexOf(d))) + 1, 0, id);
  }
  return out;
}

// A comment as the classifier reads it: a reply with the comment it answers (who, what).
function inReplyTo(p: PatchView, c: InlineComment): InlineComment & { inReplyTo?: { author: string; text: string } } {
  const answered = c.replyTo === undefined ? undefined : p.review?.comments.find((x) => x.id === c.replyTo);
  return answered ? { ...c, inReplyTo: { author: answered.author, text: answered.text } } : c;
}
