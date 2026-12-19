// A request's work items, its pushes, jobs and ⚑s, as data: what `ui.ts <request>` and `ui.ts <request> <item>` show.
import { flagItemOf, flagText } from "../../server/pages/actions.ts";
import { groupLabel, isDropped, itemShortName, jobLabel, jobsOf, pushName, pushStatus, refusedOf, type StateClass } from "../../server/pages/common.ts";
import type { InvestigateReport, ItemState, ItemView, JobView, NeedsUser, PatchView, PushView, RequestState } from "../../types.ts";
import type { ModelEnv } from "./env.ts";
import { BUCKETS, itemBucket, itemStatus, type Bucket, type ItemStatus } from "./progress.ts";
import { patchClass, patchStatus, rowPatches, type Segment } from "./rows.ts";
import { buildSummary, type RequestSummary } from "./summary.ts";

export interface FlagEntry {
  key: string;
  text: string; // what it asks of you
  detail: string;
  since: string;
  item?: string;
  patch?: string;
  push?: string;
  job?: string;
}

export interface PatchEntry {
  id: string;
  title: string;
  bug: number | null;
  revision?: number;
  sha: string;
  cls: StateClass; // its icon: review, accepted, landed, selfreview…
  state: Segment[]; // its review, landable, what you need to do about it
}

export interface ItemEntry {
  id: string;
  name: string; // its test's file name, or its title
  label: string; // its tests, or its title
  state: ItemState; // the factory's own word
  bucket: Bucket;
  status: ItemStatus; // where it stands, in a sentence
  patches: PatchEntry[];
  flags: number; // its ⚑s
}

export type JobStatus = "running" | "ok" | "failed" | "cancelled" | "lost";

export interface JobEntry {
  job: string;
  name: string;
  label: string;
  item?: string;
  patch?: string;
  push?: string;
  status: JobStatus;
  startedAt: string;
  endedAt?: string;
  exitCode?: number;
  error?: string;
  outcome?: string; // an agent's report on one line
  model?: string;
  costUsd?: number;
}

export interface PushEntry {
  id: string;
  name: string; // push 3, the initial push, planned push
  title?: string;
  purpose: string;
  status: string; // green, 120/400 test tasks, 2 failures, planned
  result?: "green" | "failures";
  rev?: string;
  url?: string;
  declined?: string;
  failing: string[]; // the tests that failed in it
  plannedAt?: string;
}

export interface RequestDetail {
  summary: RequestSummary;
  step: string;
  kind: string;
  text: string;
  folder?: string;
  flags: FlagEntry[]; // its ⚑s, about an item or not
  refused: { key: string; command: string; detail?: string; t: string }[];
  items: ItemEntry[]; // needs you first, then by bucket
  pushes: PushEntry[];
  stacks: { id: string; patches: string[] }[];
}

export interface ItemDetail extends ItemEntry {
  request: string;
  message: string;
  tests: string[];
  configs: string[];
  task?: string; // not a test failure: what to do
  detail?: string;
  report?: { job: string; prompt: string; state?: string; summary?: string; question?: string; disagreement?: string }; // its last agent's
  said?: string; // its author's answer to your comments
  flagList: FlagEntry[];
  pushes: PushEntry[]; // those it was found on, those carrying its DEBUG commits, those its tests failed in
  jobs: JobEntry[]; // oldest first
  movedTo?: string;
}

export function flagEntry(r: RequestState, n: NeedsUser): FlagEntry {
  const item = flagItemOf(r, n) ?? (n.patch === undefined ? undefined : r.patches[n.patch]?.item);
  return {
    key: n.key,
    text: flagText(r, n),
    detail: n.detail,
    since: n.since,
    ...(item === undefined ? {} : { item }),
    ...(n.patch === undefined ? {} : { patch: n.patch }),
    ...(n.push === undefined ? {} : { push: n.push }),
    ...(n.job === undefined ? {} : { job: n.job }),
  };
}

export function jobStatus(j: JobView): JobStatus {
  if (j.endedAt === undefined) return "running";
  if (j.exitCode === 0) return "ok";
  if (j.error?.startsWith("cancelled by you")) return "cancelled";
  return j.error?.startsWith("lost:") ? "lost" : "failed";
}

export function jobEntry(j: JobView): JobEntry {
  return {
    job: j.job,
    name: j.name,
    label: jobLabel(j.name),
    ...(j.item === undefined ? {} : { item: j.item }),
    ...(j.purpose?.patch === undefined ? {} : { patch: j.purpose.patch }),
    ...(j.purpose?.push === undefined ? {} : { push: j.purpose.push }),
    status: jobStatus(j),
    startedAt: j.startedAt,
    ...(j.endedAt === undefined ? {} : { endedAt: j.endedAt }),
    ...(j.exitCode === undefined ? {} : { exitCode: j.exitCode }),
    ...(j.error === undefined ? {} : { error: j.error }),
    ...(j.outcome === undefined ? {} : { outcome: j.outcome }),
    ...(j.model === undefined ? {} : { model: j.model }),
    ...(j.costUsd === undefined ? {} : { costUsd: j.costUsd }),
  };
}

export function pushEntry(r: RequestState, p: PushView): PushEntry {
  return {
    id: p.id,
    name: pushName(r, p.id),
    ...(p.title === undefined ? {} : { title: p.title }),
    purpose: p.purpose,
    status: p.declined !== undefined ? `declined: ${p.declined}` : pushStatus(p),
    ...(p.result === undefined ? {} : { result: p.result }),
    ...(p.rev === undefined ? {} : { rev: p.rev }),
    ...(p.url === undefined ? {} : { url: p.url }),
    ...(p.declined === undefined ? {} : { declined: p.declined }),
    failing: (p.failing ?? []).map((f) => f.test),
    ...(p.plannedAt === undefined ? {} : { plannedAt: p.plannedAt }),
  };
}

function patchEntry(r: RequestState, p: PatchView, env: ModelEnv): PatchEntry {
  return { id: p.id, title: p.title, bug: p.bug, ...(p.revision === undefined ? {} : { revision: p.revision }), sha: p.sha, cls: patchClass(r, p, env), state: patchStatus(r, p, env) };
}

// Its ⚑s: those about it, its patches or its jobs.
function itemFlags(r: RequestState, i: ItemView): NeedsUser[] {
  return r.needsUser.filter((n) => flagItemOf(r, n) === i.id || (n.patch !== undefined && r.patches[n.patch]?.item === i.id));
}

export function itemEntry(r: RequestState, i: ItemView, env: ModelEnv): ItemEntry {
  return {
    id: i.id,
    name: itemShortName(i),
    label: groupLabel(r, i),
    state: i.state,
    bucket: itemBucket(r, i, env),
    status: itemStatus(r, i, env),
    patches: rowPatches(r, i).map((p) => patchEntry(r, p, env)),
    flags: itemFlags(r, i).length,
  };
}

export function buildRequestDetail(r: RequestState, env: ModelEnv): RequestDetail {
  const items = Object.values(r.items).map((i) => itemEntry(r, i, env));
  items.sort((a, b) => BUCKETS.indexOf(a.bucket) - BUCKETS.indexOf(b.bucket));
  return {
    summary: buildSummary(r, env),
    step: r.step,
    kind: r.kind,
    text: r.text,
    ...(r.folder === undefined ? {} : { folder: r.folder }),
    flags: r.needsUser.map((n) => flagEntry(r, n)),
    refused: refusedOf(r).map((x) => ({ key: x.key, command: x.cmd ?? x.command, ...(x.detail === undefined ? {} : { detail: x.detail }), t: x.t })),
    items,
    pushes: Object.values(r.pushes).map((p) => pushEntry(r, p)),
    stacks: Object.values(r.stacks).map((s) => ({ id: s.id, patches: s.order.filter((id) => r.patches[id] && !isDropped(r, r.patches[id])) })),
  };
}

// The pushes about it: the one whose failures made it, those carrying its DEBUG commits, those its tests failed in.
function itemPushes(r: RequestState, i: ItemView): PushView[] {
  const tests = new Set(i.group.tests);
  const debug = new Set(jobsOf(r).all.filter((j) => j.purpose?.items?.includes(i.id) && j.purpose.push !== undefined).map((j) => j.purpose!.push!));
  return Object.values(r.pushes).filter((p) => p.id === i.group.foundOn || debug.has(p.id) || p.failing?.some((f) => tests.has(f.test)));
}

export function buildItemDetail(r: RequestState, i: ItemView, env: ModelEnv): ItemDetail {
  const author = i.jobs.map((j) => r.jobs[j]).findLast((j) => j.name === "investigate-and-fix" && j.endedAt !== undefined);
  // Its last agent's report: an author's state, a critical review's verdict…
  const last = i.lastReport?.report as (Partial<InvestigateReport> & { verdict?: string }) | undefined;
  const report = i.lastReport && { job: i.lastReport.job, prompt: i.lastReport.prompt, state: last?.state ?? last?.verdict, summary: last?.summary, question: last?.question, disagreement: last?.disagreement };
  return {
    ...itemEntry(r, i, env),
    request: r.id,
    message: i.group.message,
    tests: i.group.tests,
    configs: i.group.configs,
    ...(i.group.task === undefined ? {} : { task: i.group.task }),
    ...(i.detail === undefined ? {} : { detail: i.detail }),
    ...(report
      ? {
          report: {
            job: report.job,
            prompt: report.prompt,
            ...(report.state === undefined ? {} : { state: report.state }),
            ...(report.summary === undefined ? {} : { summary: report.summary }),
            ...(report.question ? { question: report.question } : {}),
            ...(report.disagreement ? { disagreement: report.disagreement } : {}),
          },
        }
      : {}),
    ...(author?.said === undefined ? {} : { said: author.said }),
    flagList: itemFlags(r, i).map((n) => flagEntry(r, n)),
    pushes: itemPushes(r, i).map((p) => pushEntry(r, p)),
    jobs: i.jobs.map((j) => r.jobs[j]).filter((j) => j !== undefined).map(jobEntry),
    ...(r.movedTo?.[i.id] === undefined ? {} : { movedTo: r.movedTo[i.id] }),
  };
}

