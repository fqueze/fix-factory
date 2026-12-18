import { basename } from "node:path";
import type { PlanningPass } from "../../state/planning-pass.ts";
import type { BugDraft, Command, ItemId, ItemState, ItemView, JobView, NeedsUser, PatchView, PushView, RefusedCommand, Regression, RequestId, RequestState, StackView } from "../../types.ts";
import { REQUEST_STEPS } from "../commands.ts";
import { html, join, type Html } from "../html.ts";
import { needsMetaBug as stackNeedsMetaBug } from "../../state/meta-bug.ts";
import { landingState } from "../../state/landing.ts";
import { unapproved, type Fingerprint } from "../../state/approval.ts";
import { outOfLatestFix } from "../../state/patch-ids.ts";

// What the pages need besides the state.
export interface RenderContext {
  profilerOrigin: string;
  baseUrl: string; // how the browser reaches this server, e.g. "http://host:4300"
  now: number; // ms, for running durations
  maxAgents?: number;
  maxWorktrees?: number; // a request's groups in a worktree at once (maxAgents when absent)
  maxBuilds?: number;
  runningBuilds?: number; // across requests, for "waiting for a build slot (N builds running)"
  runningAgents?: number; // across requests, for "waiting for an agent (N/M running)"
  planning?: PlanningPass; // the orchestrator's last planning pass: an item it hasn't planned from yet isn't stalled
  open?: string[]; // ids of the requests to show expanded
  bugzillaEmail?: string; // bugs to file are assigned to you
  mozPhab?: string; // the moz-phab the commands you copy run (config mozPhabCommand)
  // For the commands that fork an author's session into a terminal of yours, in a worktree of yours.
  terminal?: { firefoxRepo: string; worktreesDir: string; baseRef: string; claude: string };
  // The text of a patch's interdiffFile, read by the server inside stateDir.
  interdiff?: (p: PatchView) => string | undefined;
  pushCommits?: (r: RequestState, p: PushView) => string[] | undefined; // the commits a push carried, from its dry run
  testElsewhere?: (test: string, request: RequestId) => RequestState | undefined; // another open request with a work item for that test
  commitTitle?: (sha: string) => string | undefined; // a commit's subject, read by the server from the repository
  // A commit's diff, read with git (a new patch's, in what changed since a push).
  commitDiff?: (sha: string) => string | undefined;
  // The lines its commit adds and removes, read with git.
  diffStat?: (p: PatchView) => { added: number; removed: number } | undefined;
  landoUrl?: (job: JobView) => string | undefined; // Treeherder by landoCommitID, once Lando took a push
  openFolds?: Map<string, Set<string>>; // per request, the folds you had open (from the page's cookie), rendered open
  // Absent (tests, the whole page for a script): every fold's contents are rendered. With openFolds, only the open
  // ones' and onlyFold's (marked), the others a placeholder client.js fills when opened.
  onlyFold?: string;
  insideFold?: boolean; // while onlyFold's contents render
  onlyFoldWithin?: Set<string>; // the folds on the way to onlyFold, when known: the others' contents aren't rendered
  // A file the factory wrote, by its path relative to stateDir (an interdiff since a push).
  readData?: (rel: string) => string | undefined;
  // An agent's conversation, as its job's activity URL gives it: rendered in the page when its job is open.
  activity?: (request: RequestId, job: JobView) => Html;
  // What a running agent's session cost so far (claude-profiler's sessionCost of its transcript).
  sessionCost?: (job: JobView) => number | undefined;
  freeDiskGB?: number; // where the worktrees go
  worktrees?: string[]; // the directories there: the factory's are named after their request
  fingerprint?: Fingerprint; // of a commit, read with git: a patch you approved and that was rebased since is still approved
}

export const PHABRICATOR = "https://phabricator.services.mozilla.com";
export const BUGZILLA = "https://bugzilla.mozilla.org";
export const TREEHERDER = "https://treeherder.mozilla.org/jobs?repo=try&revision=";

export type Section = "active" | "queued" | "finished";

export function sectionOf(r: RequestState): Section {
  if (r.step === "done") {
    return "finished";
  }
  if (r.step === "request" && Object.keys(r.jobs).length === 0) {
    return "queued";
  }
  return "active";
}

export function requestName(r: RequestState): string {
  if (r.title) return r.title;
  if (r.kind === "burndown" && r.folder) {
    return `Flakiness burndown: ${r.folder}`;
  }
  const firstLine = r.text.split("\n")[0].trim();
  if (firstLine) {
    return firstLine;
  }
  return r.rev ? `Fix the failures of try push ${r.rev}` : r.id;
}

// What became of text from the main box that didn't become a request of its own: forwarded to the
// request it was about, or superseded by its rephrasing after route-request failed.
export function routeOutcome(r: RequestState): string {
  return r.forwardedTo ? `Forwarded to ${r.forwardedTo}` : `Superseded by ${r.supersededBy}`;
}

// "r-20261015-xpcshell-cwd" → "xpcshell-cwd", for tight columns.
export function shortName(r: RequestState): string {
  return r.id.replace(/^r-\d{8}-/, "");
}

export function stepLabel(r: RequestState): string {
  return r.step === "done" ? "done" : `${REQUEST_STEPS.indexOf(r.step) + 1} · ${r.step}`;
}

export function requestUrl(id: string): string {
  return `/requests/${encodeURIComponent(id)}`;
}

// The request's profile, or only one group's track.
export function profileUrl(ctx: RenderContext, id: string, item?: string): string {
  const url = `${ctx.baseUrl}/api/requests/${encodeURIComponent(id)}/profile${item === undefined ? "" : `?item=${encodeURIComponent(item)}`}`;
  return `${ctx.profilerOrigin}/from-url/${encodeURIComponent(url)}?thread=0`;
}

export function phabUrl(revision: number, inline?: number): string {
  return `${PHABRICATOR}/D${revision}${inline === undefined ? "" : `#inline-${inline}`}`;
}

export function bugUrl(bug: number): string {
  return `${BUGZILLA}/show_bug.cgi?id=${bug}`;
}

// The meta bug's form: it depends on every bug of the stacks' patches.
export function metaBugUrl(r: RequestState, draft: BugDraft, ctx: RenderContext): string {
  const bugs = [...new Set(Object.values(r.stacks).flatMap((s) => stackPatches(r, s)).flatMap((p) => (p.bug !== null && p.bug !== 0 ? [p.bug] : [])))];
  return enterBugUrl({ ...draft, dependsOn: bugs }, ctx);
}

// Assigned to you when you have a Bugzilla email: its patches are yours.
export function enterBugUrl(d: BugDraft, ctx: RenderContext): string {
  const p = new URLSearchParams({ product: d.product, component: d.component, short_desc: d.summary, comment: d.description });
  if (ctx.bugzillaEmail) {
    p.set("assigned_to", ctx.bugzillaEmail);
    p.set("bug_status", "ASSIGNED");
  }
  if (d.blocks?.length) {
    p.set("blocked", d.blocks.join(","));
  }
  if (d.dependsOn?.length) {
    p.set("dependson", d.dependsOn.join(","));
  }
  if (d.bugType) {
    p.set("bug_type", d.bugType);
  }
  if (d.keywords?.length) {
    p.set("keywords", d.keywords.join(","));
  }
  // Bugzilla refuses a request line over 8192 bytes (414 URI Too Long): a description too long for it is left out,
  // for you to paste (its Description line has a Copy button).
  if (tooLong(p)) p.delete("comment");
  return `${BUGZILLA}/enter_bug.cgi?${p}`;
}

const MAX_PATH_AND_QUERY = 8000;
function tooLong(p: URLSearchParams): boolean {
  return `/enter_bug.cgi?${p}`.length > MAX_PATH_AND_QUERY;
}

// Whether its form opens without its description, too long for a URL.
export function descriptionLeftOut(url: string): boolean {
  return !new URL(url).searchParams.has("comment");
}

// The commit title without its "Bug N - " prefix, which the bug column shows.
export function patchTitle(p: PatchView): string {
  return p.title.replace(/^Bug (\d+|X+)\s*-\s*/i, "");
}

// A patch as a notice names it: its title without its bug and reviewers.
export function shortTitle(p: PatchView): string {
  return patchTitle(p).replace(/,?\s*r[=?]\S.*$/, "");
}

// What a "Bug to file" link files, for bug-watch.js: following it, the page looks for that bug when you come back.
export function bugDraftData(r: RequestState, patch: PatchView | "meta", draft: BugDraft): string {
  return JSON.stringify({ request: r.id, patch: patch === "meta" ? "meta" : patch.id, summary: draft.summary, title: patch === "meta" ? "the meta bug" : shortTitle(patch) });
}

export function itemOf(r: RequestState, p: PatchView): ItemView | undefined {
  return p.item ? r.items[p.item] : undefined;
}

// Bug 0 is what a commit message with a placeholder bug number parses to.
export function hasBug(p: { bug: number | null }): p is { bug: number } {
  return p.bug !== null && p.bug !== 0;
}

// The patch of a group that was left as-is or handed back, or that its author dropped from its fix: not part of the
// work anymore.
export function isDropped(r: RequestState, p: PatchView): boolean {
  const item = itemOf(r, p);
  if (item === undefined) return false;
  // Patches you took over are yours to go on with, not dropped.
  return (stateClass(item.state) === "closed" && item.state !== "taken over") || outOfLatestFix(r, p);
}

const REVIEWED_OR_LATER: ItemState[] = ["reviewed", "in stack", "in try", "waiting for review", "addressing review comments", "fixed", "landed"];

// An author commit whose critical review hasn't passed (its item still in progress, or blocked):
// it shows on its group row only, without a bug to file.
export function isDraft(r: RequestState, p: PatchView): boolean {
  const item = itemOf(r, p);
  return item !== undefined && stateClass(item.state) !== "closed" && !REVIEWED_OR_LATER.includes(item.state);
}

// Closed on Phabricator, or its item landed: one patch of an item lands before the others.
// Lando lands a revision with those under it on Phabricator: a landable patch whose revisions below are all landable or
// landed (reorged to the bottom) can land from its Lando page. A parent outside the request: not known to be landable.
export function landoReady(r: RequestState, p: PatchView): boolean {
  if (p.revision === undefined || !isLandable(r, p)) return false;
  const byRev = new Map(Object.values(r.patches).filter((x) => x.revision !== undefined).map((x) => [x.revision, x]));
  const seen = new Set<string>([p.id]);
  for (let parent = p.review?.parent; parent !== undefined; ) {
    const below = byRev.get(parent);
    // Abandoned: closed, to Lando, which lands what's above it.
    if (!below || seen.has(below.id) || !(isLanded(r, below) || isLandable(r, below) || below.review?.status === "abandoned")) return false;
    seen.add(below.id);
    parent = below.review?.parent;
  }
  return true;
}

export function landoUrl(revision: number): string {
  return `https://lando.moz.tools/D${revision}/`;
}

export function isLanded(r: RequestState, p: PatchView): boolean {
  return p.review?.status === "published" || itemOf(r, p)?.state === "landed";
}

export function isAccepted(p: PatchView): boolean {
  const active = p.review?.reviewers.filter((x) => x.status !== "resigned") ?? [];
  return active.length > 0 && active.every((x) => x.status === "accepted");
}

// Accepted with its comments addressed, and every hard dep is landed or landable itself.
export function isLandable(r: RequestState, p: PatchView, seen = new Set<string>()): boolean {
  const own = landingState(r, p);
  if (!own.accepted || !own.commentsAddressed || isLanded(r, p) || seen.has(p.id)) {
    return false;
  }
  // seen: the patches on the way to it (a cycle), not those another of its deps needs too.
  const path = new Set([...seen, p.id]);
  return p.deps
    .filter((d) => d.kind === "hard")
    .every((d) => {
      const needed = r.patches[d.needs];
      return needed === undefined ? landedOutside(r, d.needs) : isLanded(r, needed) || isLandable(r, needed, path);
    });
}

// A dep on a commit outside the request that has landed: one the request's base has (its baseCommits, found on
// autoland, the planner's autolandBase).
export function landedOutside(r: RequestState, needs: string): boolean {
  const base = Array.isArray(r.config.baseCommits) ? r.config.baseCommits.filter((c): c is string => typeof c === "string") : [];
  // A sha has a letter: a bug number (7 digits) isn't one.
  return (needs.match(/\b(?=[0-9]*[a-f])[0-9a-f]{7,40}\b/g) ?? []).some((sha) => base.some((c) => c.startsWith(sha)));
}

export function stackPatches(r: RequestState, s: StackView): PatchView[] {
  return s.order.map((id) => r.patches[id]).filter((p) => p !== undefined);
}

export function patchesOutsideStacks(r: RequestState): PatchView[] {
  const stacked = new Set(Object.values(r.stacks).flatMap((s) => s.order));
  return Object.values(r.patches).filter((p) => !stacked.has(p.id));
}

export interface Check {
  ok: boolean;
  text: string;
  blocks?: true; // failing, the moz-phab command isn't offered
  try?: true; // about try: said on the Try pushes heading when there is one
}

// The pre-submit checks the page can tell from the state (stack.ts check is the
// real gate; this shows you why the submit button is disabled).
export function submitChecks(r: RequestState, s: StackView, ctx: Pick<RenderContext, "fingerprint">): Check[] {
  const patches = stackPatches(r, s).filter((p) => !isLanded(r, p));
  const wip = patches.filter((p) => /^(WIP|DEBUG)\b/i.test(p.title) || /DO NOT LAND/i.test(p.title)).length;
  const noReviewer = patches.filter((p) => !/\br=\S/.test(p.title)).length;
  const noBug = patches.filter((p) => !hasBug(p)).length;
  // The stack's verification pushes that were made: not the initial, un-skip or repro pushes, nor another stack's,
  // nor those declined.
  const otherStack = (p: PushView) => jobsOf(r).push(p.id).some((j) => j.purpose?.stack !== undefined && j.purpose.stack !== s.id);
  const pushes = Object.values(r.pushes).filter((p) => p.rev && !/^(initial|unskip|repro-|debug-)/.test(p.id) && !otherStack(p));
  const tryDone = pushes.length > 0 && pushes.every((p) => p.result === "green");
  const waiting = unapproved(patches, ctx.fingerprint).length;
  return [
    { ok: wip === 0, text: wip === 0 ? "no WIP/DEBUG" : `${wip} WIP/DEBUG patches`, blocks: true },
    { ok: waiting === 0, text: waiting === 0 ? "every patch approved" : `waits for your review of ${waiting === 1 ? "1 patch" : `${waiting} patches`}`, blocks: true },
    { ok: tryDone, text: tryDone ? "try complete and green" : pushes.length === 0 ? "no try push" : "try not complete and green", try: true },
    { ok: noReviewer === 0, text: noReviewer === 0 ? "r= on every patch" : `${noReviewer} patches without r=` },
    { ok: noBug === 0, text: noBug === 0 ? "every patch has a bug" : `${noBug} ${noBug === 1 ? "patch still says" : "patches still say"} Bug XXXXXXX` },
  ];
}

// The meta-bug comment is offered when the stack gets a meta bug, or one was filed already.
export function needsMetaBug(r: RequestState, s: StackView): boolean {
  return r.metaBug !== undefined || stackNeedsMetaBug(stackPatches(r, s));
}

export function stackOfPatch(r: RequestState, patch: string | undefined): StackView | undefined {
  return patch === undefined ? undefined : Object.values(r.stacks).find((s) => s.order.includes(patch));
}

// Folded states saved before refused existed don't have it.
export function refusedOf(r: RequestState): RefusedCommand[] {
  return r.refused ?? [];
}

export function needsYou(r: RequestState): boolean {
  return r.needsUser.some((n) => !selfReview(n, r)) || refusedOf(r).length > 0;
}

// A ⚑ that's part of your self-review of the patches (marking them in stack-viewer, filing their bugs): counted with
// the patches to review, it doesn't make a request or a row stand out.
export function selfReview(n: NeedsUser, r: RequestState): boolean {
  return n.key.startsWith("approve:") || actionKind(n, r) === "file-bug";
}

// Refused commands name theirs in plain words.
export const COMMAND_LABELS: Record<Command["cmd"], string> = {
  "approve-push": "try push approval",
  "decline-push": "declining a try push",
  "copied-submit": "copying the moz-phab command",
  "copied-reorg": "copying the moz-phab reorg command",
  "mozphab-ran": "recording a moz-phab run",
  presence: "presence",
  "set-bug": "bug number",
  "comment-bug-draft": "comment on the bug draft",
  "stack-comments": "stack-viewer comments",
  "redo-annotations": "redo the skip-if annotations item",
  approve: "approving a patch",
  "review-send": "stack-viewer comments and answers",
  "poll-phab": "check Phabricator now",
  "push-debug": "try push of the DEBUG commits",
  "revise-push": "revise the push",
  "take-it": "take it",
  "take-patch": "take its patch",
  "hand-back": "close",
  "comment-fix": "comment on the fix",
  "set-test-plan": "setting the test plan on Phabricator",
  "revise-test-plan": "revising the test plan",
  "set-reviewer": "reviewer",
  "follow-up-bug": "follow-up bug number",
  "follow-up-bug-comment": "message about a follow-up bug",
  "draft-meta-bug": "meta bug draft",
  "tell-factory": "message to the factory",
  "reply-recovery": "reply to the recovery plan",
  "start-now": "start now",
  "retry-job": "retry",
  "cancel-job": "stop",
  "resume-agent": "message to the author",
  "start-agent": "restart of the investigation",
  "set-state": "state change",
  "redo-step": "redo step",
  "edit-config": "config change",
  shell: "shell command",
  "hand-off": "hand-off to your session",
  "split-request": "split of the request",
  "split-off": "work items split off to a new request",
  "move-groups": "move of work items to another request",
  "fix-tests": "tests to fix too",
  "add-item": "new work item",
  "open-request": "new request",
  "plan-findings": "request made of its findings",
  "fix-finding": "work item made of a finding",
  "drop-finding": "finding dropped",
  "file-finding": "a finding's bug number",
  "send-findings": "findings sent to another request",
  "verify-stack": "try push of the stack",
  "land-before": "stack order",
  "follow-up": "leave as a follow-up",
  "accept-review": "accept as reviewed",
  "allow-push": "one try push allowed",
  continue: "continue",
  retry: "retry",
  stop: "stop",
  "tell-agent": "tell an agent",
  dismiss: "dismiss",
  "not-its-patch": "“Its author is right”",
};

export type ActionKind = "approve-push" | "take-it" | "file-bug" | "follow-up-bug" | "meta-bug" | "approve" | "submit" | "resubmit" | "reply" | "reopen-bug" | "land" | "recovery" | "failed" | "stopped" | "disagrees" | "question" | "disowned" | "reviewers" | "other";
const ACTION_KINDS: ActionKind[] = ["approve-push", "take-it", "file-bug", "follow-up-bug", "meta-bug", "approve", "submit", "resubmit", "reply", "reopen-bug", "land", "recovery", "failed", "stopped", "disagrees", "question", "disowned", "reviewers"];

// The key's "<kind>:" prefix names the buttons of a needs-user entry, and the ids
// it carries (push, item, patch, stack, job) say what they act on. Entries with
// another key get their buttons from those ids alone.
export function actionKind(n: NeedsUser, r: RequestState): ActionKind {
  const prefix = n.key.split(":")[0];
  if ((ACTION_KINDS as string[]).includes(prefix)) {
    return prefix as ActionKind;
  }
  if (n.push) {
    return "approve-push";
  }
  if (n.job) {
    return "recovery";
  }
  const patch = n.patch ? r.patches[n.patch] : undefined;
  if (patch && !hasBug(patch) && patch.bugDraft) {
    return "file-bug";
  }
  return "other";
}

// A push as the page names it: "push 3" once made, numbered in the order the request's pushes went out; "the initial
// push" the request started from; otherwise not made yet. Its id stays what the factory keys it by.
export function pushName(r: RequestState, id: string): string {
  const p = r.pushes[id];
  if (id === "initial") return "the initial push";
  if (p?.number !== undefined) return `push ${p.number}`;
  return p?.declined !== undefined ? "declined push" : "planned push";
}

export function pushStatus(p: PushView): string {
  if (p.result) {
    return p.result === "green" ? "green" : p.summary || "failures";
  }
  if (p.progress) {
    const t = p.progress.tests;
    return `${t ? `${t.done}/${t.total} test tasks` : `${p.progress.done}/${p.progress.total}`}, ${plural(p.progress.failures, "failure")}`;
  }
  return p.rev ? "pushed" : "planned";
}

export function pushResultClass(p: PushView): "ok" | "bad" | "run" {
  return p.result ? (p.result === "green" ? "ok" : "bad") : "run";
}

// Only https links from the state: anything else (javascript:, data:) falls back
// on Treeherder.
// Treeherder's job view also showing the jobs not scheduled yet, waiting for their builds.
const RESULT_STATUS = "unscheduled,testfailed,busted,exception,success,retry,usercancel,running,pending,runnable";

export function pushUrl(p: PushView): string {
  const url = new URL(p.url && /^https:\/\//i.test(p.url) && URL.canParse(p.url) ? p.url : TREEHERDER + encodeURIComponent(p.rev ?? ""));
  if (url.host === "treeherder.mozilla.org" && url.pathname === "/jobs") {
    url.searchParams.set("resultStatus", RESULT_STATUS);
  }
  return url.href;
}

// accepted, review, landed, abandoned, draft: a patch as Phabricator shows it; resubmit: one to submit again;
// dropped: a group dropped by you; handedover: one moved or taken over.
export type StateClass = "run" | "wait" | "choose" | "find" | "ok" | "closed" | "accepted" | "review" | "landed" | "abandoned" | "draft" | "selfreview" | "resubmit" | "dropped" | "handedover";

export function stateClass(s: ItemState): StateClass {
  switch (s) {
    case "investigating":
    case "in critical review":
    case "addressing review comments":
      return "run";
    case "in stack":
    case "in try":
    case "not started":
    case "waiting for a build slot":
    case "waiting for review":
    case "waiting for a try repro":
      return "wait";
    case "review findings":
    case "blocked":
      return "find";
    case "fix verified locally":
    case "reviewed":
    case "fixed":
    case "landed":
      return "ok";
    case "left as-is":
    case "handed back":
    case "taken over":
      return "closed";
  }
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) {
    return `${s} s`;
  }
  const min = Math.round(s / 60);
  if (min < 60) {
    return `${min} min`;
  }
  const h = ms / 3_600_000;
  return h < 10 ? `${h.toFixed(1).replace(/\.0$/, "")} h` : `${Math.round(h)} h`;
}

// A running duration; client.js keeps it ticking between page updates.
export function elapsed(startedAt: string, ctx: RenderContext): Html {
  return html`<span data-since="${startedAt}">${formatDuration(ctx.now - Date.parse(startedAt))}</span>`;
}

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

export function formatCost(usd: number): string {
  return `$${usd < 10 ? usd.toFixed(2) : Math.round(usd)}`;
}

// A job's cost; a running agent's so far, an estimate (claude-profiler prices its session's transcript, less its
// session's earlier runs): its exact cost comes with its end.
export function jobCost(r: RequestState, j: JobView, ctx?: RenderContext): { usd: number; running: boolean } {
  if (j.costUsd !== undefined || j.endedAt !== undefined || j.kind !== "agent") return { usd: j.costUsd ?? 0, running: false };
  const session = ctx?.sessionCost?.(j);
  if (session === undefined) return { usd: 0, running: false };
  const earlier = jobsOf(r).all.filter((x) => x.sessionId === j.sessionId && x.job !== j.job).reduce((sum, x) => sum + (x.costUsd ?? 0), 0);
  return { usd: Math.max(0, session - earlier), running: true };
}

// The sum of these jobs' costs, ≈ when one is still running.
export function costOf(r: RequestState, jobs: JobView[], ctx?: RenderContext): { usd: number; running: boolean } {
  const costs = jobs.map((j) => jobCost(r, j, ctx));
  return { usd: costs.reduce((sum, c) => sum + c.usd, 0), running: costs.some((c) => c.running) };
}

export function shownCost(c: { usd: number; running: boolean }): string {
  return `${c.running ? "≈" : ""}${formatCost(c.usd)}`;
}

export function requestCost(r: RequestState, ctx?: RenderContext): number {
  return costOf(r, jobsOf(r).all, ctx).usd;
}

// Test paths are long and share the request's folder: show what follows it.
function relativePath(path: string, folder: string | undefined): string {
  return folder && path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path;
}

// "browser_foo.js", "sub/browser_foo.js, browser_bar.js", or the subfolder and test count of a larger group.
export function groupLabel(r: RequestState, i: ItemView): string {
  const tests = i.group.tests;
  if (i.group.task !== undefined) return i.group.message;
  if (tests.length <= 3) {
    return tests.map((t) => relativePath(t, r.folder)).join(", ");
  }
  const folder = i.folder === r.folder ? "" : relativePath(i.folder, r.folder);
  return `${folder ? `${folder}, ` : ""}${tests.length} tests`;
}

// An item in a few words: its test's file name, or the title of one that isn't a test failure.
export function itemShortName(i: ItemView): string {
  return i.group.task !== undefined || !i.group.tests.length ? i.group.message : (i.group.tests[0].split("/").pop() ?? i.id);
}

// Bug numbers, revisions and the given tests (by full path or file name) of a text, as links.
// A file an agent wrote, named by its path in its item's notes or its worktree's artifacts (notes/x.md).
export const AGENT_PATH = /^(?:notes|artifacts)\/[\w.\/-]+\.(?:md|txt|diff|patch|json|log)$/;
export type FileLink = (rel: string) => string;

// Such a file of an item's, rendered by the factory (md-viewer, diff-viewer).
export function itemFileLink(request: RequestId, item: ItemId): FileLink {
  return (rel) => `/requests/${encodeURIComponent(request)}/items/${encodeURIComponent(item)}/file?path=${encodeURIComponent(rel)}`;
}

export function linkify(text: string, tests: string[] = [], file?: FileLink): Html {
  const byName = new Map(tests.flatMap((t) => [[t, t], [basename(t), t]]));
  const names = [...byName.keys()].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const paths = file ? `|\\b(?<path>(?:notes|artifacts)\\/[\\w.\\/-]+\\.(?:md|txt|diff|patch|json|log))\\b` : "";
  const re = new RegExp(`\\b([Bb]ug (\\d{5,8}))\\b|\\b(D(\\d{5,7}))\\b${names.length ? `|(?<test>${names.join("|")})` : ""}${paths}`, "g");
  const parts: Html[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    parts.push(html`${text.slice(last, m.index)}`);
    const href = m[1] ? `${BUGZILLA}/show_bug.cgi?id=${m[2]}` : m[3] ? `${PHABRICATOR}/${m[3]}` : m.groups?.path ? file!(m.groups.path) : `https://tests.firefox.dev/test.html?test=${encodeURIComponent(byName.get(m.groups!.test)!)}`;
    parts.push(html`<a href="${href}" target="_blank" rel="noopener">${m[0]}</a>`);
    last = m.index + m[0].length;
  }
  parts.push(html`${text.slice(last)}`);
  return join(parts, "");
}

// A request's text as you wrote it: its URLs, bugs and revisions linked, and its paths in the tree, a folder to its
// tests' dashboard on tests.firefox.dev, a test to its own (other files, manifests and absolute paths stay text).
export function linkRequestText(text: string): Html {
  // A revision linked is one a try push is named by: after "push" or "revision", or alone (a config's signalPush).
  const re = /\bhttps?:\/\/[^\s<>"]+[^\s<>".,;:!?)']|\b[Bb]ug (\d{5,8})\b|\bD(\d{5,7})\b|(?<![\w/.:-])((?:[a-z][\w-]*\/)+[\w-]+(?:\/|\.[a-z]+)?)(?![\w/])|(?:(?<=\b(?:push|revision) )|^)([0-9a-f]{12,40})\b/g;
  const parts: Html[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const path = m[3];
    const href = m[1] ? `${BUGZILLA}/show_bug.cgi?id=${m[1]}` : m[2] ? `${PHABRICATOR}/D${m[2]}` : m[4] ? `${TREEHERDER}${m[4]}` : path === undefined ? m[0] : /\.[a-z]+$/.test(path) ? (/\.(js|mjs|html|xhtml|htm|xul|svg)$/.test(path) ? `https://tests.firefox.dev/test.html?test=${encodeURIComponent(path)}` : undefined) : `https://tests.firefox.dev/tests.html?path=${encodeURIComponent(path.replace(/\/$/, ""))}`;
    if (href === undefined) continue;
    parts.push(html`${text.slice(last, m.index)}`, html`<a href="${href}" target="_blank" rel="noopener">${m[0]}</a>`);
    last = m.index + m[0].length;
  }
  parts.push(html`${text.slice(last)}`);
  return join(parts, "");
}

// The same, each test linked to its dashboard on tests.firefox.dev (manifests aren't tests).
export function groupLinks(r: RequestState, i: ItemView): Html {
  const tests = i.group.tests;
  // An item that isn't a test failure: its title, with the bugs and the tests it names linked.
  if (i.group.task !== undefined) return linkify(i.group.message, tests.filter((t) => !/\.(toml|ini)$/.test(t)));
  if (tests.length > 3) {
    return html`${groupLabel(r, i)}`;
  }
  return join(
    tests.map((t) =>
      /\.(toml|ini)$/.test(t)
        ? html`${relativePath(t, r.folder)}`
        : html`<a href="https://tests.firefox.dev/test.html?test=${encodeURIComponent(t)}" target="_blank" rel="noopener" title="Its failures on tests.firefox.dev">${relativePath(t, r.folder)}</a>`,
    ),
    ", ",
  );
}

// Job names are a tool and its first argument, or a prompt name.
const JOB_LABELS: Record<string, string> = {
  "annotations.ts list": "list skip annotations",
  "artifacts.ts fetch": "fetch test artifacts",
  "bugzilla.ts prior-art": "search prior art",
  "failures.ts try-table": "read try results",
  "failures.ts collect": "collect failures",
  "failures.ts cluster": "group test failures by message",
  "git checkout": "check out the stack",
  "git log": "read commit message",
  "lint-text.ts commit": "lint message",
  "lint-text.ts bug": "lint bug draft",
  "lint-text.ts reply": "lint reply",
  "phab.ts poll": "poll Phabricator",
  "phab.ts reviewers": "pick reviewers",
  "stack.ts assemble": "assemble stack",
  "stack.ts check": "check stack",
  "stack.ts deps": "find dependencies",
  "stack.ts import": "import commits",
  "stack.ts interdiff": "interdiff",
  "stack.ts order": "order stack",
  "stack.ts patch-id": "compare its code with Phabricator's",
  "stack.ts rewrite": "rewrite stack",
  "stack.ts summary": "meta-bug comment",
  "try.ts dry-run": "try dry run",
  "try.ts push": "push to try",
  "try.ts watch": "watch try push",
  "worktree.ts create": "build worktree",
  "worktree.ts remove": "remove worktree",
  shell: "shell command",
  "adapt-soft-dep": "adapt to a soft dep",
  "address-review": "address review comments",
  "classify-annotation": "classify annotation",
  "classify-review-comments": "classify review comments",
  "estimate-review-effort": "estimate review effort",
  "investigate-and-fix": "investigate",
  "merge-clusters": "make work items from test failures",
  "plan-try-pushes": "plan try pushes",
  "prior-art-verdict": "judge prior art",
  "settle-disowned": "settle whose try failures",
  recover: "answering you",
  "resolve-conflict": "resolve conflict",
  "review-patch": "critical review",
  "review-stack": "review stack",
  "review-new-patches": "review new patches",
  "revise-bug-draft": "revise bug draft",
  "route-request": "route request",
  "triage-try": "triage try results",
  "write-annotation-patches": "write annotation patches",
};

export function jobLabel(name: string): string {
  // Older jobs have the tool's flags in their names too.
  return JOB_LABELS[name] ?? JOB_LABELS[name.split(" ").slice(0, 2).join(" ")] ?? name;
}

// A job as the subject of a sentence ("the investigation stopped by you").
export function jobNoun(name: string): string {
  return name === "investigate-and-fix" ? "the investigation" : jobLabel(name);
}

export function modelLabel(model: string): string {
  return model.charAt(0).toUpperCase() + model.slice(1);
}

// A list's first n items, the others under "+k more" as its next item: opened, the list goes on in its place.
export function firstOf(n: number, items: Html[], fold?: string): Html {
  return items.length <= n
    ? html`${items}`
    : html`${items.slice(0, n)}<li class="more"><details class="fold rest"${fold ? html` data-fold="${fold}"` : null}><summary>+${items.length - n} more</summary><ul>${items.slice(n)}</ul></details></li>`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

// Hidden fields of a command form: the command's JSON, and where to come back to
// when the page is used without its script.
// What a render works out once for a state and asks again for each row (thousands of jobs, a hundred rows): kept while
// renderScope's function runs, as states don't change during it; outside one, worked out each time (a state may change
// between renders).
let scope: WeakMap<RequestState, Map<string, unknown>> | undefined;
export function renderScope<T>(fn: () => T): T {
  if (scope) return fn();
  scope = new WeakMap();
  try {
    return fn();
  } finally {
    scope = undefined;
  }
}
export function scoped<T>(r: RequestState, key: string, make: () => T): T {
  if (!scope) return make();
  let m = scope.get(r);
  if (!m) scope.set(r, (m = new Map()));
  if (!m.has(key)) m.set(key, make());
  return m.get(key) as T;
}

// The request's jobs, in their order, and those of each patch, push and item (purpose.patch, purpose.push, item).
interface JobIndex {
  all: JobView[];
  patch(id: string): JobView[];
  push(id: string): JobView[];
  item(id: string | undefined): JobView[];
}
export function jobsOf(r: RequestState): JobIndex {
  return scoped(r, "jobs", () => {
    const all = Object.values(r.jobs);
    const by = (key: (j: JobView) => string | undefined) => {
      const m = new Map<string, JobView[]>();
      for (const j of all) {
        const k = key(j);
        if (k === undefined) continue;
        const l = m.get(k);
        if (l) l.push(j);
        else m.set(k, [j]);
      }
      return (id: string | undefined) => (id === undefined ? [] : (m.get(id) ?? []));
    };
    return { all, patch: by((j) => j.purpose?.patch), push: by((j) => j.purpose?.push), item: by((j) => j.item) };
  });
}

// A fold's contents: rendered when it's open, or asked for alone (marked, for the server to cut out); otherwise a
// placeholder client.js fills when it opens. A closed fold's contents are most of a request's page.
export function foldContent(r: RequestState, ctx: RenderContext, fold: string, content: () => Html): Html {
  // Asked for alone: the folds on the way to it are rendered, the ones inside it follow the rules below.
  if (ctx.onlyFold !== undefined && !ctx.insideFold) {
    if (fold !== ctx.onlyFold) return !ctx.onlyFoldWithin || ctx.onlyFoldWithin.has(fold) ? content() : html``;
    ctx.insideFold = true;
    try {
      return html`<!--fold-->${content()}<!--/fold-->`;
    } finally {
      ctx.insideFold = false;
    }
  }
  if (!ctx.openFolds || ctx.openFolds.get(r.id)?.has(fold)) return content();
  return html`<div class="lazy" data-src="/fragments/requests/${encodeURIComponent(r.id)}/folds/${encodeURIComponent(fold)}"></div>`;
}

export function commandFields(commands: object[], back: string): Html {
  return html`${commands.map((c) => html`<input type="hidden" name="command" value="${JSON.stringify(c)}">`)}<input type="hidden" name="back" value="${back}">`;
}

export const PHAB_ICON = html`<svg><use href="#phab"/></svg>`;

// A regression's status; plans from before it was reported: fixed when a patch claims it, gone when the patch that
// caused it left the stack.
export function regressionStatus(r: RequestState, g: Regression): NonNullable<Regression["status"]> {
  return g.status ?? (g.fixedBy ? "fixed" : g.causedBy && !Object.values(r.stacks).some((st) => st.order.includes(g.causedBy!)) ? "patch removed" : "not fixed");
}
