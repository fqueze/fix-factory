import { basename } from "node:path";
// What each group is doing, in plain words, and what a request (or the whole factory) is doing: working,
// waiting for you, or done. No internal state names.
import { MIN_FREE_GB, WORKTREE_GB } from "../../lib/disk.ts";
import { md } from "./md.ts";
import { canRetry, disowned, reviewLimitFlag } from "../../state/flags.ts";
import { reviewStatus } from "../../state/approval.ts";
import type { ItemState, ItemView, JobView, NeedsUser, PatchView, RequestState, ReviewPatchReport } from "../../types.ts";
import { html, join, type Html } from "../html.ts";
import { continueBox, flagControlsOf, flagJobLinks, flagItemOf, flagText, handBackButton, hasAuthorSession, isAuthorJob, retryButton, untakenFix } from "./actions.ts";
import { actionKind, elapsed, itemFileLink, selfReview, isDropped, isLandable, linkify, jobLabel, jobNoun, modelLabel, refusedOf, requestUrl, type RenderContext, type StateClass } from "./common.ts";

// What a running job does to its group. Author runs say why they were resumed (purpose.reason).
const AUTHOR_REASONS: Record<string, string> = {
  initial: "investigating",
  start: "investigating again",
  review: "author fixing critical review findings",
  nits: "author addressing review nits",
  lint: "author fixing lint problems",
  comment: "author answering your comment",
  "stack comments": "author answering your stack-viewer comments",
  continue: "author working on your message",
  recovery: "author following the recovery plan",
  try: "author fixing try failures",
};
const RUNNING: Record<string, string> = {
  "review-patch": "being reviewed",
  "address-review": "author addressing Phabricator review comments",
  "resolve-conflict": "resolving a conflict",
  "adapt-soft-dep": "adapting to a patch it depends on",
  "worktree.ts create": "building its worktree",
  "stack.ts import": "importing its commit",
  "git log": "reading its commit message",
  "lint-text.ts commit": "checking its commit message",
  "lint-text.ts bug": "checking its bug draft",
  "lint-text.ts reply": "checking its review replies",
};

export function runningSentence(job: JobView): string {
  if (job.name === "investigate-and-fix") {
    if (job.purpose?.retried) {
      return "author continuing where it stopped";
    }
    return AUTHOR_REASONS[job.purpose?.reason ?? "initial"] ?? "author working";
  }
  const what = RUNNING[job.name] ?? RUNNING[job.name.split(" ").slice(0, 2).join(" ")] ?? jobLabel(job.name);
  return job.name === "review-patch" && job.model ? `${what} by ${modelLabel(job.model)}` : what;
}

const UNSETTLED: ItemState[] = ["not started", "waiting for a build slot", "investigating", "fix verified locally", "in critical review", "review findings", "blocked", "waiting for a try repro"];

// A group where nothing runs and nothing waits for you. active: something should be running, so it has stalled.
export const IDLE: Record<ItemState, { text: (i: ItemView, builds: number) => string; active: boolean }> = {
  "not started": { text: () => "not started yet: waiting for an agent", active: false },
  "waiting for a build slot": { text: (_i, builds) => `waiting for a build slot (${builds} ${builds === 1 ? "build" : "builds"} running)`, active: false },
  investigating: { text: () => "investigating", active: true },
  "fix verified locally": { text: () => "fix verified locally, critical review next", active: true },
  "in critical review": { text: () => "being reviewed", active: true },
  "review findings": { text: () => "review findings go back to the author", active: true },
  reviewed: { text: () => "reviewed: waiting for the rest of the stack", active: false },
  "in stack": { text: () => "in the stack", active: false },
  "in try": { text: () => "waiting for the stack's try results", active: false },
  "waiting for review": { text: () => "waiting for review", active: false },
  "addressing review comments": { text: () => "addressing Phabricator review comments", active: true },
  blocked: { text: () => "blocked", active: true },
  "waiting for a try repro": { text: () => "waiting for the try push of its DEBUG commit", active: false },
  fixed: { text: () => "fixed", active: false },
  landed: { text: () => "landed", active: false },
  "left as-is": { text: () => "closed", active: false },
  "handed back": { text: () => "dropped by you", active: false },
  "taken over": { text: () => "taken over by you", active: false },
};

const DONE: ItemState[] = ["fixed", "landed", "left as-is", "handed back", "taken over"];

export interface ItemSentence {
  text: Html;
  cls: StateClass;
  controls: Html | null; // the ⚑'s buttons, or Continue/Retry for a stalled group
  detail?: string; // what adds to the sentence
  ask?: Html; // what you're asked to decide, and what you need to decide it
  talks?: boolean; // its controls have the box to talk to its author (a ⚑ approving a try push hasn't)
}

export function runningJobOf(r: RequestState, i: ItemView): JobView | undefined {
  return i.jobs.map((j) => r.jobs[j]).findLast((j) => j.endedAt === undefined);
}

export function itemSentence(r: RequestState, i: ItemView, ctx: RenderContext): ItemSentence {
  // Split off: it goes on in the request it went to.
  const moved = r.movedTo?.[i.id];
  if (moved) {
    return { text: html`moved to <a href="${requestUrl(moved)}">${moved}</a>`, cls: "closed", controls: null };
  }
  const job = runningJobOf(r, i);
  if (job) {
    return { text: html`<span class="working">${runningSentence(job)} · ${elapsed(job.startedAt, ctx)}</span>`, cls: "run", controls: null, detail: i.detail };
  }
  // Filing its bug is the ⚑ Bug to file on its row, and its box: not said again.
  const flag = r.needsUser.find((n) => flagItemOf(r, n) === i.id && actionKind(n, r) !== "file-bug");
  if (flag) {
    const { controls, talks } = flagControlsOf(r, flag, ctx);
    return { text: html`needs you: ${flagText(r, flag)}`, cls: "find", controls, ask: flagAsk(r, i, flag, ctx), talks };
  }
  const idle = IDLE[i.state];
  if (idle.active) {
    // At the agent cap, next() is only waiting for a slot.
    const held = ctx.planning?.held.find((h) => h.request === r.id && h.item === i.id);
    if (held?.why === "agent cap" || (ctx.maxAgents !== undefined && ctx.runningAgents !== undefined && ctx.runningAgents >= ctx.maxAgents)) {
      return { text: html`waiting for an agent (${ctx.runningAgents}/${ctx.maxAgents} running)`, cls: "wait", controls: null, detail: i.detail };
    }
    // Its next job is planned and about to start, or planning hasn't seen its latest event yet: not stalled.
    if (held || (ctx.planning && r.updatedAt > ctx.planning.seenAt)) {
      return { text: html`starting its next job`, cls: "wait", controls: null, detail: i.detail };
    }
    const controls = stalledControls(r, i);
    return {
      text: html`${stalledText(r, i)}`,
      cls: "find",
      controls,
      detail: i.detail,
      ask: html`<p>The factory should be working on it, but nothing runs and nothing will on its own: a factory bug, or a job that was lost. ${
        [retryable(r, i) ? "retry its last job" : null, hasAuthorSession(r, i.id) ? "tell its author what to do" : null, "close it, if you took care of it yourself"]
          .filter((x) => x !== null)
          .join(", ")
          .replace(/, (?=[^,]*$)/, ", or ")
          .replace(/^./, (c) => c.toUpperCase()) + "."
      }</p>`,
    };
  }
  if (i.state === "in try") {
    // What the stack's try push waits for: try, or your approval of it.
    const onTry = Object.values(r.pushes).filter((p) => p.rev && !p.result);
    const running = onTry.length > 0;
    // The stack goes on as a whole: each of its items waits for the push that's on try, whatever it is for.
    if (onTry.length === 1 && onTry[0].title) {
      return { text: html`waiting for the stack's try push “${onTry[0].title}”`, cls: "wait", controls: null, detail: i.detail };
    }
    const asked = Object.values(r.pushes).filter((p) => !p.rev && p.declined === undefined && r.needsUser.some((n) => n.key === `approve-push:${p.id}`));
    if (!running && asked.length) {
      return { text: html`waiting for your approval of the stack's try push${asked.length === 1 && asked[0].title ? html` “${asked[0].title}”` : asked.length > 1 ? ` (${asked.length} planned)` : null}`, cls: "wait", controls: null, detail: i.detail };
    }
    if (!running && Object.values(r.jobs).some((j) => j.name === "plan-try-pushes" && j.endedAt === undefined)) {
      return { text: html`the stack's try push is being planned`, cls: "wait", controls: null, detail: i.detail };
    }
  }
  if (i.state === "not started") {
    // next(): a test's later group waits for its first one's fix; the others for one of the groups investigating.
    const all = Object.values(r.items);
    const first = i.group.task !== undefined ? undefined : all.slice(0, all.indexOf(i)).find((x) => x.group.task === undefined && x.group.tests[0] === i.group.tests[0] && UNSETTLED.includes(x.state));
    // Each fix in progress has a worktree of its own: as many as the disk has room for (next()), or maxWorktrees.
    const text = first
      ? `not started yet: ${basename(i.group.tests[0])} has another item, started first: this one waits for its fix, which may also fix these test failures`
      : ctx.freeDiskGB !== undefined && ctx.freeDiskGB - WORKTREE_GB < MIN_FREE_GB
        ? `not started yet: waits for disk space. Each fix in progress has a Firefox checkout of its own (about ${WORKTREE_GB} GB), and the factory keeps ${MIN_FREE_GB} GB free (${Math.floor(ctx.freeDiskGB)} GB now)`
        : ctx.maxWorktrees !== undefined
          ? `not started yet: starts when one of the ${ctx.maxWorktrees} fixes in progress here is done or reviewed (maxWorktrees in the config)`
          : `not started yet`;
    return { text: html`${text}`, cls: "wait", controls: null, detail: i.detail };
  }
  const builds = ctx.runningBuilds ?? Object.values(r.jobs).filter((j) => j.kind === "build" && j.endedAt === undefined).length;
  // On try, its push is what runs.
  const cls = DONE.includes(i.state) ? (i.state === "fixed" || i.state === "landed" ? "ok" : "closed") : "wait";
  return { text: html`${idle.text(i, builds)}`, cls, controls: null, detail: i.detail };
}

// The question a group's ⚑ asks, with what you need to answer it; its buttons say what each answer does.
export function flagAsk(r: RequestState, i: ItemView, n: NeedsUser, ctx: RenderContext): Html {
  const job = n.job === undefined ? undefined : r.jobs[n.job];
  const detail = md(n.detail, i.group.tests, itemFileLink(r.id, i.id));
  if (reviewLimitFlag(r, i.id) === n) {
    const report = i.lastReport?.prompt === "review-patch" ? (i.lastReport.report as ReviewPatchReport) : undefined;
    const findings = report?.findings.filter((f) => f.severity === "must-fix").map((f) => `${f.file ? `${f.file}${f.line ? `:${f.line}` : ""}: ` : ""}${f.text}`) ?? n.detail.split("; ");
    return html`<p>Its critical reviews still find problems they say must be fixed. Read them and the patch, then accept the patch as it is, or tell its author what to change below. Answer this before resubmitting: a change makes a new version to resubmit.</p><ul class="findings">${findings.map((f) => html`<li>${linkify(f, i.group.tests)}</li>`)}</ul>`;
  }
  switch (actionKind(n, r)) {
    case "stopped":
      return html`<p>You stopped ${job ? jobNoun(job.name) : "its job"}. Resume it, tell its author what to do instead, or dismiss this.</p>`;
    case "failed":
      if (job?.kind !== "agent") {
        return html`${detail}<p>${flagJobLinks(r, n, ctx)}</p><p>Retry it, tell its author what to do, or close it (if you took care of it yourself).</p>`;
      }
      if (isAuthorJob(job) && untakenFix(r, i.id, n)) {
        return html`<p>Its author couldn't reproduce the failure, but committed a fix:</p>${detail}<p>Take its patch as it is (critical review is told you took it without a reproduction), resume it where it stopped, tell it what to do, or close it (if you took care of it yourself).</p>`;
      }
      if (isAuthorJob(job)) {
        // Its patch, if it has one, stays as it is: on Phabricator, or in the stack.
        const patches = Object.values(r.patches).filter((p) => p.item === i.id && !isDropped(r, p));
        const names = patches.map((p) => (p.revision !== undefined ? `D${p.revision}` : "its patch")).filter((x, k, all) => all.indexOf(x) === k);
        return patches.length
          ? html`<p>Its author stopped, ${names.join(", ")} as ${patches.length > 1 ? "they were" : "it was"}:</p>${detail}<p>Resume it where it stopped, tell it what to do, or dismiss this to keep ${patches.length > 1 ? "them" : "it"} as ${patches.length > 1 ? "they are" : "it is"}.</p>`
          : html`<p>Its author stopped without a fix:</p>${detail}<p>Resume it where it stopped, tell it what to do, or close it (if you took care of it yourself).</p>`;
      }
      return html`<p>${jobNoun(job.name).replace(/^./, (c) => c.toUpperCase())} failed:</p>${detail}<p>Retry it, dismiss this, or close it (if you took care of it yourself).</p>`;
    case "question":
      return html`<p>Its author leaves this to you:</p>${detail}<p>Answer it (its author gets your answer), go ahead with its patch as it is, or close it (if you took care of it yourself).</p>`;
    case "disagrees":
      return html`<p>Its author didn't do what you asked:</p>${detail}<p>Tell it again, go ahead with its patch as it is, or close it (if you took care of it yourself).</p>`;
    case "disowned": {
      const { failures, answer } = disowned(n.detail);
      // A test with an open item of its own: its author is the one told, not a new item.
      const own = (test: string) => Object.values(r.items).find((x) => x.id !== i.id && !DONE.includes(x.state) && x.group.tests.some((t) => t.endsWith(test) || test.endsWith(t)));
      const where = (test: string) => {
        const x = own(test);
        return x ? html` <span class="sub">(its own item, ${x.state}, gets it)</span>` : null;
      };
      return html`<p>The triage of its try push pins these failures on its patch:</p><ul class="findings">${failures.map((f) => html`<li>${linkify(f.line, i.group.tests)}${where(f.test)}</li>`)}</ul><p>Its author left its commits as they were, and says:</p>${md(answer, i.group.tests, itemFileLink(r.id, i.id))}<p>If its author is right, its patch goes on as it is, and these failures go to their test's own item (made, or reopened, if it has none open); you can also ignore them. Else tell its author what to fix.</p>`;
    }
    case "take-it":
      return html`${detail}<p>Fix it anyway, or leave it to them: the factory then stops working on this test.</p>`;
    default:
      return detail;
  }
}

// Nothing runs and nothing asks you: talk to its author, or run its last job again.
// Why it stalled, when its last job tells.
function stalledText(r: RequestState, i: ItemView): string {
  const last = i.jobs.map((j) => r.jobs[j]).at(-1);
  if (last?.error?.startsWith("cancelled by you")) {
    return `stalled after you stopped ${last.name === "investigate-and-fix" ? "its investigation" : `its ${jobLabel(last.name)}`}`;
  }
  if (last?.exitCode !== undefined && last.exitCode !== 0) {
    return `stalled after ${jobNoun(last.name)} failed`;
  }
  return "stalled: nothing running";
}

// Only a failed job is worth running again.
function retryable(r: RequestState, i: ItemView): boolean {
  const last = i.jobs.map((j) => r.jobs[j]).at(-1);
  return last !== undefined && last.exitCode !== 0 && canRetry(r, last);
}

function stalledControls(r: RequestState, i: ItemView): Html {
  const back = requestUrl(r.id);
  const last = i.jobs.map((j) => r.jobs[j]).at(-1);
  const retry = last && retryable(r, i) ? retryButton(r.id, last, back) : null;
  const talk = hasAuthorSession(r, i.id) ? continueBox(r.id, i.id, back) : null;
  return html`${retry}${talk}${handBackButton(r.id, i.id, back)}`;
}

// Where each group stands, counted per request (and for the whole factory) and drawn as a bar.
// "landable" and "submitted" (ready, all its patches on Phabricator) are only counted in a request's progress: their
// rows are ready ones.
// "to review" and "ready": a patch not on Phabricator yet, before and after you marked it self-reviewed.
export type Bucket = "working" | "needs you" | "waiting for try" | "landable" | "submitted" | "to review" | "ready" | "pending" | "landed" | "handed over" | "closed";
export const BUCKETS: Bucket[] = ["needs you", "working", "waiting for try", "landable", "submitted", "to review", "ready", "pending", "landed", "handed over", "closed"];

const READY: ItemState[] = ["reviewed", "in stack", "waiting for review", "fixed", "landed"];

export function itemBucket(r: RequestState, i: ItemView, ctx: RenderContext): Bucket {
  const { cls } = itemSentence(r, i, ctx);
  if (cls === "run") {
    return "working";
  }
  // A bug to file isn't counted as needing you: it's filed while self-reviewing the patch.
  if (cls === "find") {
    return "needs you";
  }
  // Its push runs on try: nothing of the factory's does.
  if (i.state === "in try") {
    return "waiting for try";
  }
  if (i.state === "landed") {
    return "landed";
  }
  if (cls === "closed") {
    return "closed";
  }
  return READY.includes(i.state) ? "ready" : "pending";
}

export type Progress = Record<Bucket, number>;

// Its groups, one per patch once a group has some (what Phabricator shows), else one per group; and the request's own
// ⚑s (recovery plans, refused commands…) need you too. Its own jobs aren't groups: the summary next to it says what
// they do.
// What it counts, when `counted` is given: the item, or each of its patches counted apart.
export type Counted = { item: ItemView; patch?: PatchView };
export function requestProgress(r: RequestState, ctx: RenderContext, counted?: Partial<Record<Bucket, Counted[]>>): Progress {
  const p: Progress = { "needs you": 0, working: 0, "waiting for try": 0, landable: 0, submitted: 0, "to review": 0, ready: 0, pending: 0, landed: 0, "handed over": 0, closed: 0 };
  const count = (b: Bucket, n: number, c: Counted) => {
    p[b] += n;
    if (counted) (counted[b] ??= []).push(c);
  };
  for (const i of Object.values(r.items)) {
    const b = itemBucket(r, i, ctx);
    const patches = Object.values(r.patches).filter((x) => x.item === i.id && !isDropped(r, x));
    // Closed by moving it to another request or your taking it over: handed over, which a request's line says.
    if (b === "closed" && (i.state === "taken over" || r.movedTo?.[i.id])) {
      p["handed over"]++;
      continue;
    }
    // Working counts items, as what runs is listed by item; the other buckets count its patches.
    if (!patches.length || b !== "ready") {
      // Those of its patches that landed stay counted, whatever it's doing about the others (a review comment on one).
      const landed = b === "landed" ? [] : patches.filter((x) => x.review?.status === "published");
      for (const x of landed) count("landed", 1, { item: i, patch: x });
      count(b, b === "working" ? 1 : Math.max(1, patches.length - landed.length), { item: i });
      continue;
    }
    for (const x of patches) count(x.review?.status === "published" ? "landed" : isLandable(r, x) ? "landable" : x.revision !== undefined ? "submitted" : reviewStatus(x, ctx.fingerprint) === "approved" ? "ready" : "to review", 1, { item: i, patch: x });
  }
  // The stack's ⚑ asking for your self-review is what "to review" counts.
  p["needs you"] += r.needsUser.filter((n) => flagItemOf(r, n) === undefined && !selfReview(n, r)).length + refusedOf(r).length;
  return p;
}

// What needs you when it's the request's own ⚑s (a recovery plan, a refused command), which no row shows: their boxes
// are at the bottom of its body.
export function needsYouDetail(r: RequestState, p: Progress): string {
  const own = r.needsUser.filter((n) => flagItemOf(r, n) === undefined).map((n) => n.action.charAt(0).toLowerCase() + n.action.slice(1));
  const all = [...own, ...refusedOf(r).map(() => "a command it refused")];
  return all.length && all.length === p["needs you"] ? `${[...new Set(all)].join(", ")}, below` : "";
}

// Where the submitted (not landable) patches stand on Phabricator: "4 waiting for review, 1 accepted".
export function submittedDetail(r: RequestState, ctx: RenderContext): string {
  // Draft: Phabricator still sending its review requests; to you, submitted.
  const label = (status: string) => ({ "needs-review": "waiting for review", draft: "submitted", accepted: "accepted", "needs-revision": "changes requested" })[status] ?? status;
  const counts = new Map<string, number>();
  for (const i of Object.values(r.items)) {
    if (itemBucket(r, i, ctx) !== "ready") continue;
    for (const x of Object.values(r.patches)) {
      if (x.item !== i.id || isDropped(r, x) || x.revision === undefined || x.review?.status === "published" || isLandable(r, x)) continue;
      const l = label(x.review?.status ?? "needs-review");
      counts.set(l, (counts.get(l) ?? 0) + 1);
    }
  }
  return [...counts].map(([l, n]) => (counts.size === 1 ? l : `${n} ${l}`)).join(", ");
}

// A recover run started by what you typed says so; its purpose keeps the text.
export function workLabel(j: JobView): Html {
  const said = j.name === "recover" ? j.purpose?.reason : undefined;
  return said ? html`working on <span class="said" title="${said}">“${said.split("\n")[0]}”</span>` : html`${jobLabel(j.name)}`;
}

// The bar fills from the left with what's done, then what's ready, what waits on try, needs you, runs and waits, and
// last, grey, what was handed over; closed groups aren't progress.
const BAR: Bucket[] = ["landed", "landable", "submitted", "ready", "to review", "waiting for try", "needs you", "working", "pending", "handed over"];

// A bar with one segment per bucket, then "2 need you · 1 working · 3 ready · 4 pending · 5 closed".
// Closed groups aren't progress: never counted. Handed over ones only on a request's line (withHandedOver).
// needsYouApart: its "needs you" said by needsYouLine, elsewhere (a folded request's second line), not with the others.
// lists: what a count shows on hover (the header's: its links to the rows).
export function progressLine(p: Progress, submitted = "", withHandedOver = true, needsYou = "", needsYouApart = false, lists: Partial<Record<Bucket, Html[]>> = {}): Html {
  const shown = BUCKETS.filter((b) => p[b] > 0 && b !== "closed" && (withHandedOver || b !== "handed over"));
  if (!shown.length) {
    return html`<span class="sub">nothing to work on yet</span>`;
  }
  // The bar says what its parts are when pointed at, in their order: as a request's top edge, it has no words next to it.
  const bar = BAR.filter((b) => p[b] > 0 && (withHandedOver || b !== "handed over"));
  return html`<span class="pbar" title="${bar.map((b) => bucketWords(p, b, submitted)).join(" · ")}">${bar.map((b) => html`<span class="${bucketClass(b)}" style="flex-grow:${p[b]}"></span>`)}</span>${join(
    shown
      .filter((b) => !(needsYouApart && b === "needs you"))
      .map((b) =>
        lists[b]?.length
          ? html`<span class="${bucketClass(b)} running" tabindex="0">${bucketWords(p, b, submitted, needsYou)}<span class="running-list">${lists[b]}</span></span>`
          : html`<span class="${bucketClass(b)}">${bucketWords(p, b, submitted, needsYou)}</span>`,
      ),
    " · ",
  )}`;
}

export function needsYouLine(p: Progress, needsYou = ""): Html | null {
  return p["needs you"] > 0 ? html`<span class="needs-you">${bucketWords(p, "needs you", "", needsYou)}</span>` : null;
}

const bucketClass = (b: Bucket) => b.replaceAll(" ", "-");

// Submitted patches all in one state on Phabricator are named by it: "2 waiting for review".
function bucketWords(p: Progress, b: Bucket, submitted: string, needsYou = ""): string {
  return `${p[b]} ${b === "needs you" && p[b] === 1 ? "needs you" : b === "needs you" ? "need you" : b === "submitted" && submitted && !submitted.includes(",") ? submitted : b}${b === "submitted" && submitted && submitted.includes(",") ? `: ${submitted}` : b === "needs you" && needsYou ? `: ${needsYou}` : ""}`;
}

export function sumProgress(list: Progress[]): Progress {
  const sum: Progress = { "needs you": 0, working: 0, "waiting for try": 0, landable: 0, "submitted": 0, "to review": 0, ready: 0, pending: 0, landed: 0, "handed over": 0, closed: 0 };
  for (const p of list) {
    for (const b of BUCKETS) {
      sum[b] += p[b];
    }
  }
  return sum;
}
