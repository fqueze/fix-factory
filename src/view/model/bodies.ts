// What a work item's or patch's row shows once opened: the item's failure, cause, DEBUG commits and jobs; a patch's
// test plan, your comments and their answers, its deps, its review comments. Its diffs and its critical review's
// report are read when it opens (patchExtras: GET /api/requests/<id>/patches/<patch>/extras).
import { flagControlsOf, hasAuthorSession } from "../../server/pages/actions.ts";
import { isDropped, isLanded, itemOf, jobCost, jobLabel, jobsOf, landedOutside, modelLabel, patchTitle, plural, stateClass, type RenderContext } from "../../server/pages/common.ts";
import { answerTo } from "../../server/review-annotations.ts";
import { isPushJob } from "../../state/flags.ts";
import { isAnswered as isAnsweredComment } from "../../state/landing.ts";
import type { InlineComment, ItemId, ItemView, JobKind, JobView, PatchId, PatchView, RequestState, ReviewPatchReport } from "../../types.ts";
import type { ModelEnv } from "./env.ts";
import { itemStatus, runningSentence } from "./progress.ts";
import { settingTestPlan } from "./test-plans.ts";

// The failure (or task) a work item is about.
export interface Failure {
  message: string;
  tests: string[];
  configs: string[];
  ratePerWeek?: number;
  task?: string; // not a test failure: what to do
  folder?: string; // the request's: its tests are shown under it
}

// A job's line: what it did, how long, what it cost; an agent's opens on its conversation (fetched: its activity).
export interface JobLine {
  job: string;
  name: string;
  kind: JobKind;
  what: string;
  said?: string; // a run of recover's: what you typed it
  startedAt: string;
  ms?: number; // ended: how long it ran
  exit?: number;
  model?: string;
  cost?: number;
  sofar?: number; // a running agent's cost so far, estimated
  stop?: true;
  profiles?: number; // its mach profiles
  outcome?: string;
  error?: string;
  talk?: { item: ItemId; running: boolean } | { job: string }; // its author's box, or one to give a running agent a hint
  sent?: { t: string; text: string; status: string }[]; // what you sent its session
}

// An item's jobs, newest first: those to see (running, failed), the others folded under one line when they're several.
export interface ItemJobs {
  lines: JobLine[];
  ended?: { lines: JobLine[]; summary: string; cost?: number; byModel?: [string, number][] };
}

export interface ItemBody {
  id: ItemId;
  failure: Failure;
  cause?: string;
  debug?: { commits: string[]; own?: string[]; profileGap?: string }; // own: its push of their own, planned
  talk: boolean; // the box to tell its author what to do
  dropped: { patch: PatchId; title: string }[];
  reopen: boolean;
  jobs?: ItemJobs;
}

export type Answer = { s: "none" } | { s: "running" } | { s: "failed" } | { s: "done"; said: string; onPhab: boolean; waiting: boolean };

export interface ReviewComment extends Pick<InlineComment, "id" | "author" | "file" | "line" | "length" | "text" | "kind" | "suggestion" | "group" | "submit"> {
  replyTo?: string; // the author of the comment it answers
  draft?: string; // the reply drafted for it
  answer?: Answer;
}

export interface PatchBody {
  id: PatchId;
  item?: ItemId;
  testPlan?: { text: string; sent?: { revision: number; text: string; t: string }; revision?: number; setting: boolean; revisable: boolean; tests?: string[] };
  comments: { text: string; answer: ReturnType<typeof answerTo> }[];
  deps: { hard: boolean; label: string; met: boolean; reason: string }[];
  review?: { revision?: number; interdiff?: string; comments: ReviewComment[] }; // interdiff: its file, when Phabricator doesn't have it yet
  approved?: { job: string; sha: string; t: string }; // the interdiff since you approved it, by that job
  findings?: { job: string; send: boolean }; // its critical review's findings no author took up, in that job's report
}

export interface Bodies {
  items: Record<ItemId, ItemBody>;
  patches: Record<PatchId, PatchBody>;
  jobs: JobLine[]; // the request's own (its Tasks), newest first
}

// What's read when a patch's row opens.
export interface PatchExtras {
  interdiff?: string | null; // null: its file can't be read
  approved?: string;
  findings?: ReviewPatchReport["findings"];
}

export function buildBodies(r: RequestState, env: ModelEnv): Bodies {
  const items = Object.fromEntries(Object.values(r.items).map((i) => [i.id, itemBody(r, i, env)]));
  return { items, patches: Object.fromEntries(Object.values(r.patches).map((p) => [p.id, patchBody(r, p, env, items)])), jobs: requestJobs(r).map((j) => jobLine(r, j, env)) };
}

// The request's own jobs (route-request, plan-try-pushes, phab polls…), newest first. A try push's jobs (push, watch)
// are on its row, an answer to you above the box you typed in.
export function requestJobs(r: RequestState): JobView[] {
  return jobsOf(r)
    .all.filter((j) => j.item === undefined && (j.endedAt !== undefined || !(j.name === "recover" || (j.purpose?.push !== undefined && j.purpose.push in r.pushes))))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

// interdiff: reads its interdiff file (readData's, but for tests).
export function patchExtras(r: RequestState, m: PatchBody, readData: (rel: string) => string | undefined, interdiff = () => readData(m.review!.interdiff!)): PatchExtras {
  const out: PatchExtras = {};
  if (m.review?.interdiff !== undefined) out.interdiff = interdiff() ?? null;
  const approved = m.approved && readData(`jobs/${m.approved.job}/out.log`);
  if (approved) out.approved = (JSON.parse(approved) as { diff: string }).diff;
  const text = m.findings && readData(`requests/${r.id}/reports/${m.findings.job}.json`);
  const report = text ? (JSON.parse(text) as ReviewPatchReport) : undefined;
  if (report?.verdict === "findings") out.findings = report.findings;
  return out;
}

// What the factory's sentences need of a render's context: none of its markup.
const NO_MARKUP = { profilerOrigin: "", baseUrl: "", now: 0 };

function itemBody(r: RequestState, i: ItemView, env: ModelEnv): ItemBody {
  const g = i.group;
  const report = i.state === "waiting for a try repro" ? (i.lastReport?.report as { commits?: string[]; profileGap?: string } | undefined) : undefined;
  return {
    id: i.id,
    failure: { message: g.message, tests: g.tests, configs: g.configs, ...(g.ratePerWeek === undefined ? {} : { ratePerWeek: g.ratePerWeek }), ...(g.task === undefined ? {} : { task: g.task }), ...(r.folder ? { folder: r.folder } : {}) },
    ...(i.investigation?.cause ? { cause: i.investigation.cause } : {}),
    ...(report?.commits?.length ? { debug: debugOf(r, i, report.commits, report.profileGap) } : {}),
    talk: talks(r, i, env),
    dropped: Object.values(r.patches).filter((p) => p.item === i.id && isDropped(r, p)).map((p) => ({ patch: p.id, title: patchTitle(p) })),
    reopen: stateClass(i.state) === "closed" && hasAuthorSession(r, i.id) && !r.needsUser.some((n) => n.item === i.id),
    ...withJobs(itemJobs(r, i, env)),
  };
}

function withJobs(jobs: ItemJobs | undefined): { jobs?: ItemJobs } {
  return jobs ? { jobs } : {};
}

// What goes to try for an item that needs CI evidence: on top of the stack's next push, or in a push of its own planned
// since its author asked (plan:debug:…, its pushes debug-…).
function debugOf(r: RequestState, i: ItemView, commits: string[], profileGap: string | undefined): NonNullable<ItemBody["debug"]> {
  const since = i.lastReport ? r.jobs[i.lastReport.job]?.endedAt : undefined;
  const own = jobsOf(r).all.findLast((j) => j.purpose && /^plan:debug:[0-9a-f]+$/.test(j.purpose.key) && j.purpose.items?.includes(i.id) && (since === undefined || j.startedAt >= since));
  const ownPushes = own ? Object.keys(r.pushes).filter((id) => id.startsWith(`debug-${own.purpose!.key.slice("plan:debug:".length)}-`)) : undefined;
  return { commits: commits.map((c) => c.slice(0, 12)), ...(ownPushes ? { own: ownPushes } : {}), ...(profileGap ? { profileGap } : {}) };
}

// Whatever its state, you can tell its author what to change; not while it asks you with that box in its question,
// runs, or is done.
function talks(r: RequestState, i: ItemView, env: ModelEnv): boolean {
  const s = itemStatus(r, i, env);
  const flag = s.flag === undefined ? undefined : r.needsUser.find((n) => n.key === s.flag);
  const asks = flag !== undefined || s.stalled === true;
  const itsBox = flag ? flagControlsOf(r, flag, { ...env, ...NO_MARKUP } as RenderContext).talks : undefined;
  if ((asks && itsBox !== false) || s.cls === "run" || ["fixed", "landed", "left as-is", "handed back", "taken over"].includes(i.state)) return false;
  return hasAuthorSession(r, i.id);
}

// The agents of an item, newest first, with what runs or failed, its builds (their mach profiles) and its patch's
// moz-phab runs (their profiles); the other scripts that went fine aren't worth a line.
function itemJobs(r: RequestState, i: ItemView, env: ModelEnv): ItemJobs | undefined {
  const jobs = i.jobs
    .map((j) => r.jobs[j])
    .filter((j) => j.kind === "agent" || j.endedAt === undefined || j.exitCode !== 0 || j.machProfiles || j.purpose?.what === "mozphab")
    .reverse();
  if (!jobs.length) return undefined;
  const line = (j: JobView) => jobLine(r, j, env);
  // The running ones, and failures nothing ran again after while the item is open; the rest on one line (agent runs,
  // sessions, their cost by model) that opens on their list.
  const later = (j: JobView) => i.jobs.slice(i.jobs.indexOf(j.job) + 1).some((x) => r.jobs[x].name === j.name);
  const shown = jobs.filter((j) => j.endedAt === undefined || (j.exitCode !== 0 && stateClass(i.state) !== "closed" && !later(j)));
  const ended = jobs.filter((j) => !shown.includes(j));
  // One line folded under one line saves nothing.
  if (ended.length < 2) return { lines: jobs.map(line) };
  const agents = ended.filter((j) => j.kind === "agent");
  const sessions = new Set(agents.map((j) => j.sessionId ?? j.job)).size;
  const byModel = new Map<string, number>();
  for (const j of ended) {
    if (j.costUsd !== undefined) {
      const m = j.model ? modelLabel(j.model) : "Other";
      byModel.set(m, (byModel.get(m) ?? 0) + j.costUsd);
    }
  }
  const summary = [
    agents.length ? `${plural(agents.length, "agent run")}${sessions < agents.length ? ` in ${plural(sessions, "session")}` : ""}` : null,
    ended.length > agents.length ? plural(ended.length - agents.length, agents.length ? "other job" : "job") : null,
  ].filter((x) => x !== null);
  return {
    lines: shown.map(line),
    ended: {
      lines: ended.map(line),
      summary: summary.join(", "),
      ...(byModel.size ? { cost: [...byModel.values()].reduce((a, b) => a + b, 0), byModel: [...byModel].sort((x, y) => y[1] - x[1]) } : {}),
    },
  };
}

export function jobLine(r: RequestState, j: JobView, env: ModelEnv): JobLine {
  const running = j.endedAt === undefined;
  const said = j.name === "recover" ? j.purpose?.reason : undefined;
  const sofar = jobCost(r, j, env);
  const sent = j.kind === "agent" ? sentMessages(r, j) : [];
  const talk = j.kind !== "agent" ? undefined : talkable(r, j) ? { item: j.item!, running } : running && j.sessionId !== undefined ? { job: j.job } : undefined;
  return {
    job: j.job,
    name: j.name,
    kind: j.kind,
    what: j.name === "investigate-and-fix" ? runningSentence(j) : jobLabel(j.name),
    ...(said ? { said } : {}),
    startedAt: j.startedAt,
    ...(running ? {} : { ms: j.durationMs ?? Date.parse(j.endedAt!) - Date.parse(j.startedAt) }),
    ...(j.exitCode === undefined ? {} : { exit: j.exitCode }),
    ...(j.model ? { model: modelLabel(j.model) } : {}),
    ...(j.costUsd === undefined ? {} : { cost: j.costUsd }),
    ...(sofar.running ? { sofar: sofar.usd } : {}),
    ...(running && !isPushJob(j) ? { stop: true as const } : {}),
    ...(j.machProfiles ? { profiles: j.machProfiles } : {}),
    ...(j.outcome ? { outcome: j.outcome } : {}),
    ...(j.error ? { error: j.error } : {}),
    ...(talk ? { talk } : {}),
    ...(sent.length ? { sent } : {}),
  };
}

// What you sent its session while it ran, and whether it got it. A message reaches an agent only through continue: to
// its item's latest author session, once it stopped.
function sentMessages(r: RequestState, j: JobView): NonNullable<JobLine["sent"]> {
  return r.agentMessages
    .filter((m) => m.session === j.sessionId)
    .map((m) => ({ t: m.t, text: m.text, status: m.delivered ? "it got it" : r.jobs[m.job]?.endedAt ? (m.item !== undefined ? "it ended first: sent by resuming it" : "it ended before reading it") : "it gets it after its current command" }));
}

// The latest run of its item's author session, running or not: running, it gets your message after its current tool call.
function talkable(r: RequestState, j: JobView): boolean {
  if (j.item === undefined || !isAuthor(j)) return false;
  const authors = r.items[j.item].jobs.map((x) => r.jobs[x]).filter(isAuthor);
  const session = authors.filter((a) => a.purpose?.reason === undefined || a.purpose.reason === "initial" || a.purpose.reason === "start").at(-1);
  return j.sessionId !== undefined && j.sessionId === session?.sessionId && authors.filter((a) => a.sessionId === j.sessionId).at(-1)!.job === j.job;
}

// Jobs folded before JobView had a purpose: their name tells.
function isAuthor(j: JobView): boolean {
  return j.purpose ? j.purpose.what === "author" : j.name === "investigate-and-fix";
}

function patchBody(r: RequestState, p: PatchView, env: ModelEnv, items: Record<ItemId, ItemBody>): PatchBody {
  const item = itemOf(r, p);
  const text = p.testPlan ?? p.testPlanSent?.text;
  const review = reviewOf(r, p);
  // Its interdiff since the version you approved (the planner's approved-interdiff), until it's submitted.
  const approved = p.revision === undefined && p.approved ? jobsOf(r).patch(p.id).findLast((j) => j.purpose?.what === "approved-interdiff" && j.purpose.sha === p.sha && j.purpose.approved === p.approved!.sha && j.exitCode === 0) : undefined;
  // The latest critical review's findings when no run of its author took them up: landed or abandoned, too late.
  const reviewJob = p.review?.status === "published" || p.review?.status === "abandoned" ? undefined : jobsOf(r).patch(p.id).findLast((j) => j.name === "review-patch" && j.exitCode === 0);
  const findings = reviewJob && !jobsOf(r).item(p.item).some((j) => j.purpose?.key.startsWith("author:") && j.startedAt > reviewJob.startedAt) ? reviewJob : undefined;
  return {
    id: p.id,
    ...(item ? { item: item.id } : {}),
    ...(text === undefined
      ? {}
      : {
          testPlan: {
            text,
            ...(p.testPlanSent ? { sent: p.testPlanSent } : {}),
            ...(p.revision === undefined ? {} : { revision: p.revision }),
            setting: settingTestPlan(r, p),
            revisable: p.testPlan !== undefined,
            ...(item ? { tests: item.group.tests } : {}),
          },
        }),
    comments: (p.yourComments ?? []).map((c) => ({ text: c.text, answer: answerTo(r, c.key) })),
    deps: p.deps.map((d) => {
      const needed = r.patches[d.needs];
      return {
        hard: d.kind === "hard",
        label: needed ? `“${patchTitle(needed)}”${needed.revision ? ` (D${needed.revision})` : ""}` : d.needs,
        met: needed === undefined ? landedOutside(r, d.needs) : isLanded(r, needed),
        reason: d.reason,
      };
    }),
    ...(review ? { review } : {}),
    ...(approved ? { approved: { job: approved.job, sha: p.approved!.sha, t: p.approved!.t } } : {}),
    ...(findings ? { findings: { job: findings.job, send: item !== undefined && items[item.id].talk } } : {}),
  };
}

// The comments still to answer, the drafted replies to post, and its interdiff when Phabricator doesn't have it yet.
function reviewOf(r: RequestState, p: PatchView): PatchBody["review"] {
  const all = p.review?.comments ?? [];
  const drafts = new Map(p.replyDrafts.map((d) => [d.commentId, d.text]));
  // Thanks, apologies too, said so: the classifier may have got one wrong.
  const shown = all.filter((c) => c.author !== p.review?.author && (!c.done || drafts.has(c.id)) && !isAnsweredComment(p, c));
  const interdiff = p.interdiffFile !== undefined && p.review?.diff?.commit !== p.sha ? p.interdiffFile : undefined;
  if (interdiff === undefined && !shown.length) return undefined;
  const revision = p.review?.revision ?? p.revision;
  const waiting = itemOf(r, p)?.state === "waiting for review";
  // Where each comment's answer stands: its draft reply is the answer; without one, the code is.
  const answer = (c: InlineComment): Answer | undefined => {
    const job = jobsOf(r).patch(p.id).findLast((j) => j.purpose?.comments?.includes(c.id));
    if (!job) return c.kind === "none" ? undefined : { s: "none" };
    if (job.endedAt === undefined) return { s: "running" };
    if (drafts.has(c.id)) return undefined;
    if (job.exitCode !== 0) return { s: "failed" };
    const diff = p.review?.diff;
    return { s: "done", said: job.said ?? job.outcome ?? "", onPhab: diff !== undefined && Date.parse(diff.created) > Date.parse(job.endedAt), waiting };
  };
  return {
    ...(revision === undefined ? {} : { revision }),
    ...(interdiff === undefined ? {} : { interdiff }),
    comments: shown.map((c) => {
      const a = answer(c);
      const replyTo = c.replyTo === undefined ? undefined : all.find((x) => x.id === c.replyTo)?.author;
      return {
        id: c.id,
        author: c.author,
        text: c.text,
        ...pick(c, ["file", "line", "length", "kind", "suggestion", "group", "submit"]),
        ...(replyTo === undefined ? {} : { replyTo }),
        ...(drafts.has(c.id) ? { draft: drafts.get(c.id)! } : {}),
        ...(a ? { answer: a } : {}),
      };
    }),
  };
}

function pick<T extends object, K extends keyof T>(o: T, keys: K[]): Partial<Pick<T, K>> {
  return Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]])) as Partial<Pick<T, K>>;
}
