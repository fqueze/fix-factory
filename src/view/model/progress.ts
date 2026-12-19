// What each work item is doing, in plain words, and what a request (or the whole factory) is doing: working, waiting
// for you, or done. No internal state names, no markup: the page and the CLI say it their way.
import { basename } from "node:path";
import { MIN_FREE_GB, WORKTREE_GB } from "../../lib/disk.ts";
import { canRetry } from "../../state/flags.ts";
import { reviewStatus } from "../../state/approval.ts";
import type { ItemState, ItemView, JobView, PatchView, RequestState } from "../../types.ts";
import { flagItemOf, flagText } from "../../server/pages/actions.ts";
import { actionKind, isDropped, isLandable, jobLabel, jobNoun, modelLabel, refusedOf, scoped, selfReview, type StateClass } from "../../server/pages/common.ts";
import type { ModelEnv } from "./env.ts";

// What a running job does to its item. Author runs say why they were resumed (purpose.reason).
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

// An item where nothing runs and nothing waits for you. active: something should be running, so it has stalled.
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

export const DONE: ItemState[] = ["fixed", "landed", "left as-is", "handed back", "taken over"];

// Where an item stands, in a sentence. text: its words, but for movedTo (“moved to <request>”) and since (“<text> ·
// <time running>”).
export interface ItemStatus {
  cls: StateClass;
  text: string;
  movedTo?: string; // split off: it goes on in that request
  since?: string; // what runs for it started then
  detail?: string; // what adds to the sentence
  flag?: string; // the key of the ⚑ it asks you
  stalled?: boolean; // the factory should be working on it, and nothing runs
}

export function runningJobOf(r: RequestState, i: ItemView): JobView | undefined {
  return i.jobs.map((j) => r.jobs[j]).findLast((j) => j.endedAt === undefined);
}

export function itemStatus(r: RequestState, i: ItemView, env: ModelEnv): ItemStatus {
  return scoped(r, `status ${i.id}`, () => statusOf(r, i, env));
}

function statusOf(r: RequestState, i: ItemView, env: ModelEnv): ItemStatus {
  const moved = r.movedTo?.[i.id];
  if (moved) {
    return { cls: "closed", text: "moved to", movedTo: moved };
  }
  const job = runningJobOf(r, i);
  if (job) {
    return { cls: "run", text: runningSentence(job), since: job.startedAt, detail: i.detail };
  }
  // Filing its bug is the ⚑ Bug to file on its row, and its box: not said again.
  const flag = r.needsUser.find((n) => flagItemOf(r, n) === i.id && actionKind(n, r) !== "file-bug");
  if (flag) {
    return { cls: "find", text: `needs you: ${flagText(r, flag)}`, flag: flag.key };
  }
  const idle = IDLE[i.state];
  if (idle.active) {
    // At the agent cap, next() is only waiting for a slot.
    const held = env.planning?.held.find((h) => h.request === r.id && h.item === i.id);
    if (held?.why === "agent cap" || (env.maxAgents !== undefined && env.runningAgents !== undefined && env.runningAgents >= env.maxAgents)) {
      return { cls: "wait", text: `waiting for an agent (${env.runningAgents}/${env.maxAgents} running)`, detail: i.detail };
    }
    // Its next job is planned and about to start, or planning hasn't seen its latest event yet: not stalled.
    if (held || (env.planning && r.updatedAt > env.planning.seenAt)) {
      return { cls: "wait", text: "starting its next job", detail: i.detail };
    }
    return { cls: "find", text: stalledText(r, i), detail: i.detail, stalled: true };
  }
  if (i.state === "in try") {
    // What the stack's try push waits for: try, or your approval of it.
    const onTry = Object.values(r.pushes).filter((p) => p.rev && !p.result);
    const running = onTry.length > 0;
    // The stack goes on as a whole: each of its items waits for the push that's on try, whatever it is for.
    if (onTry.length === 1 && onTry[0].title) {
      return { cls: "wait", text: `waiting for the stack's try push “${onTry[0].title}”`, detail: i.detail };
    }
    const asked = Object.values(r.pushes).filter((p) => !p.rev && p.declined === undefined && r.needsUser.some((n) => n.key === `approve-push:${p.id}`));
    if (!running && asked.length) {
      return { cls: "wait", text: `waiting for your approval of the stack's try push${asked.length === 1 && asked[0].title ? ` “${asked[0].title}”` : asked.length > 1 ? ` (${asked.length} planned)` : ""}`, detail: i.detail };
    }
    if (!running && Object.values(r.jobs).some((j) => j.name === "plan-try-pushes" && j.endedAt === undefined)) {
      return { cls: "wait", text: "the stack's try push is being planned", detail: i.detail };
    }
  }
  if (i.state === "not started") {
    // next(): a test's later item waits for its first one's fix; the others for one of the items investigating.
    const all = Object.values(r.items);
    const first = i.group.task !== undefined ? undefined : all.slice(0, all.indexOf(i)).find((x) => x.group.task === undefined && x.group.tests[0] === i.group.tests[0] && UNSETTLED.includes(x.state));
    // Each fix in progress has a worktree of its own: as many as the disk has room for (next()), or maxWorktrees.
    const text = first
      ? `not started yet: ${basename(i.group.tests[0])} has another item, started first: this one waits for its fix, which may also fix these test failures`
      : env.freeDiskGB !== undefined && env.freeDiskGB - WORKTREE_GB < MIN_FREE_GB
        ? `not started yet: waits for disk space. Each fix in progress has a Firefox checkout of its own (about ${WORKTREE_GB} GB), and the factory keeps ${MIN_FREE_GB} GB free (${Math.floor(env.freeDiskGB)} GB now)`
        : env.maxWorktrees !== undefined
          ? `not started yet: starts when one of the ${env.maxWorktrees} fixes in progress here is done or reviewed (maxWorktrees in the config)`
          : `not started yet`;
    return { cls: "wait", text, detail: i.detail };
  }
  const builds = env.runningBuilds ?? Object.values(r.jobs).filter((j) => j.kind === "build" && j.endedAt === undefined).length;
  // On try, its push is what runs.
  const cls = DONE.includes(i.state) ? (i.state === "fixed" || i.state === "landed" ? "ok" : "closed") : "wait";
  return { cls, text: idle.text(i, builds), detail: i.detail };
}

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
export function retryable(r: RequestState, i: ItemView): boolean {
  const last = i.jobs.map((j) => r.jobs[j]).at(-1);
  return last !== undefined && last.exitCode !== 0 && canRetry(r, last);
}

// Where each item stands, counted per request (and for the whole factory) and drawn as a bar.
// "landable" and "submitted" (ready, all its patches on Phabricator) are only counted in a request's progress: their
// rows are ready ones.
// "to review" and "ready": a patch not on Phabricator yet, before and after you marked it self-reviewed.
export type Bucket = "working" | "needs you" | "waiting for try" | "landable" | "submitted" | "to review" | "ready" | "pending" | "landed" | "handed over" | "closed";
export const BUCKETS: Bucket[] = ["needs you", "working", "waiting for try", "landable", "submitted", "to review", "ready", "pending", "landed", "handed over", "closed"];

const READY: ItemState[] = ["reviewed", "in stack", "waiting for review", "fixed", "landed"];

export function itemBucket(r: RequestState, i: ItemView, env: ModelEnv): Bucket {
  const { cls } = itemStatus(r, i, env);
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

// Its items, one per patch once an item has some (what Phabricator shows), else one per item; and the request's own
// ⚑s (recovery plans, refused commands…) need you too. Its own jobs aren't items: the summary next to it says what
// they do.
// What it counts, when `counted` is given: the item, or each of its patches counted apart.
export type Counted = { item: ItemView; patch?: PatchView };
export function requestProgress(r: RequestState, env: ModelEnv, counted?: Partial<Record<Bucket, Counted[]>>): Progress {
  const p: Progress = { "needs you": 0, working: 0, "waiting for try": 0, landable: 0, submitted: 0, "to review": 0, ready: 0, pending: 0, landed: 0, "handed over": 0, closed: 0 };
  const count = (b: Bucket, n: number, c: Counted) => {
    p[b] += n;
    if (counted) (counted[b] ??= []).push(c);
  };
  for (const i of Object.values(r.items)) {
    const b = itemBucket(r, i, env);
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
    for (const x of patches) count(x.review?.status === "published" ? "landed" : isLandable(r, x) ? "landable" : x.revision !== undefined ? "submitted" : reviewStatus(x, env.fingerprint) === "approved" ? "ready" : "to review", 1, { item: i, patch: x });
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
export function submittedDetail(r: RequestState, env: ModelEnv): string {
  // Draft: Phabricator still sending its review requests; to you, submitted.
  const label = (status: string) => ({ "needs-review": "waiting for review", draft: "submitted", accepted: "accepted", "needs-revision": "changes requested" })[status] ?? status;
  const counts = new Map<string, number>();
  for (const i of Object.values(r.items)) {
    if (itemBucket(r, i, env) !== "ready") continue;
    for (const x of Object.values(r.patches)) {
      if (x.item !== i.id || isDropped(r, x) || x.revision === undefined || x.review?.status === "published" || isLandable(r, x)) continue;
      const l = label(x.review?.status ?? "needs-review");
      counts.set(l, (counts.get(l) ?? 0) + 1);
    }
  }
  return [...counts].map(([l, n]) => (counts.size === 1 ? l : `${n} ${l}`)).join(", ");
}

export function sumProgress(list: Progress[]): Progress {
  const sum: Progress = { "needs you": 0, working: 0, "waiting for try": 0, landable: 0, submitted: 0, "to review": 0, ready: 0, pending: 0, landed: 0, "handed over": 0, closed: 0 };
  for (const p of list) {
    for (const b of BUCKETS) {
      sum[b] += p[b];
    }
  }
  return sum;
}
