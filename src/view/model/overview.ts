// What the overview shows besides each request's line: the strip at the top (what runs, what's landable, cost, disk,
// worktrees, the factory's progress), what's on try now across requests.
import type { JobView, RequestState } from "../../types.ts";
import { itemShortName, patchTitle, pushResultClass, pushStatus, pushUrl, requestCost, requestName, sectionOf } from "./common.ts";
import type { ModelEnv } from "./env.ts";
import { requestProgress, runningSentence, sumProgress, type Bucket, type Counted, type Progress } from "./progress.ts";

// A running job of the strip's list: what it does, of what, linked to its row.
export interface RunningLine {
  target: string; // the row's id
  sentence: string;
  subject: string;
  request?: string; // its request's name, when the subject is an item
  in: string; // its request's id
  since: string;
}

// A landable patch or a working item of the strip's counts, linked to its row.
export interface CountedLine {
  target: string;
  patch?: { title: string; revision?: number };
  job?: { sentence: string; since: string }; // what runs for a working item
  item: string; // its name
  request: string;
  in: string; // its request's id
}

export interface Strip {
  agents: RunningLine[];
  builds: RunningLine[];
  maxAgents?: number;
  maxBuilds?: number;
  spent: number;
  spentActive: number; // by requests not finished
  freeDiskGB?: number;
  worktrees?: { count: number; lines: string[] };
  progress: Progress;
  counted: { landable: CountedLine[]; working: CountedLine[] };
}

// A push on try now, or one Lando took and hasn't landed on try yet.
export interface OnTry {
  request: string;
  name: string; // its request's, without the burndown prefix
  push: string;
  purpose: string;
  rev?: string;
  url?: string;
  status?: string;
  cls?: "ok" | "bad" | "run";
  lando?: string;
}

export function buildStrip(requests: RequestState[], env: ModelEnv): Strip {
  const jobs = requests.flatMap((r) => Object.values(r.jobs).filter((j) => j.endedAt === undefined).map((j) => ({ r, j })));
  const counted = new Map<RequestState, Partial<Record<Bucket, Counted[]>>>();
  const progress = sumProgress(requests.filter((r) => sectionOf(r) !== "finished").map((r) => requestProgress(r, env, counted.set(r, {}).get(r))));
  // What landed counts whole: finished requests' too (the rest of theirs isn't work left).
  progress.landed += requests.filter((r) => sectionOf(r) === "finished").reduce((n, r) => n + requestProgress(r, env).landed, 0);
  const all = requests.reduce((n, r) => n + requestCost(r, env), 0);
  const active = requests.filter((r) => sectionOf(r) !== "finished").reduce((n, r) => n + requestCost(r, env), 0);
  return {
    agents: running(jobs.filter(({ j }) => j.kind === "agent")),
    builds: running(jobs.filter(({ j }) => j.kind === "build")),
    ...(env.maxAgents ? { maxAgents: env.maxAgents } : {}),
    ...(env.maxBuilds ? { maxBuilds: env.maxBuilds } : {}),
    spent: all,
    spentActive: active,
    ...(env.freeDiskGB === undefined ? {} : { freeDiskGB: env.freeDiskGB }),
    ...(env.worktrees ? { worktrees: worktreeCount(requests, env.worktrees) } : {}),
    progress,
    counted: { landable: countedLines("landable", counted), working: countedLines("working", counted) },
  };
}

// What runs: each job with its group and request, linked to its row.
function running(jobs: { r: RequestState; j: JobView }[]): RunningLine[] {
  return jobs
    .sort((a, b) => a.j.startedAt.localeCompare(b.j.startedAt))
    .map(({ r, j }) => {
      const item = j.item ? r.items[j.item] : undefined;
      const patch = j.purpose?.patch ?? Object.values(r.patches).find((p) => p.item === j.item)?.id;
      return {
        target: patch ? `patch-${patch}` : item ? `item-${item.id}` : `req-${r.id}`,
        sentence: runningSentence(j),
        subject: item ? (item.group.tests[0]?.split("/").pop() ?? item.id) : requestName(r),
        ...(item ? { request: requestName(r) } : {}),
        in: r.id,
        since: j.startedAt,
      };
    });
}

// A count's patches or items, each linked to its row: a landable patch by its title, a working item by what runs for it.
function countedLines(b: Bucket, counted: Map<RequestState, Partial<Record<Bucket, Counted[]>>>): CountedLine[] {
  return [...counted].flatMap(([r, by]) =>
    (by[b] ?? []).map(({ item, patch }) => {
      const p = patch ?? Object.values(r.patches).find((x) => x.item === item.id);
      const job = Object.values(r.jobs).find((j) => j.item === item.id && j.endedAt === undefined);
      return {
        target: p ? `patch-${p.id}` : `item-${item.id}`,
        ...(patch ? { patch: { title: patchTitle(patch), ...(patch.revision ? { revision: patch.revision } : {}) } } : {}),
        ...(job ? { job: { sentence: runningSentence(job), since: job.startedAt } } : {}),
        item: itemShortName(item),
        request: requestName(r),
        in: r.id,
      };
    }),
  );
}

// The worktrees on the disk, by request (the longest request id a name starts with), and those that are no request's.
function worktreeCount(requests: RequestState[], worktrees: string[]): { count: number; lines: string[] } {
  const ids = requests.map((r) => r.id).sort((a, b) => b.length - a.length);
  const by = new Map<string, number>();
  let yours = 0;
  for (const name of worktrees) {
    const id = ids.find((x) => name === x || name.startsWith(`${x}-`));
    if (id === undefined) yours++;
    else by.set(id, (by.get(id) ?? 0) + 1);
  }
  const named = new Map(requests.map((r) => [r.id, requestName(r)]));
  const lines = [...by].sort((a, b) => b[1] - a[1]).map(([id, n]) => `${n} · ${named.get(id)}${requests.find((r) => r.id === id)?.step === "done" ? " (finished)" : ""}`);
  if (yours) lines.push(`${yours} · not the factory's`);
  return { count: worktrees.length, lines };
}

// The pushes still running, one line each: what's on try right now, and which request it's for. Those Lando took and
// hasn't landed on try yet too, linked to Treeherder by Lando's id. Not a try-push request's own push (yours, read,
// never watched), nor those of a finished request: no result comes.
export function onTry(requests: RequestState[], landoUrl?: ModelEnv["landoUrl"]): OnTry[] {
  return requests
    .filter((r) => r.step !== "done")
    .flatMap((r) =>
      Object.values(r.pushes)
        .filter((p) => p.result === undefined && p.id !== "initial" && p.declined === undefined)
        .map((p) => {
          const job = Object.values(r.jobs).findLast((j) => j.purpose?.push === p.id && j.purpose.what === "push");
          return { r, p, lando: !p.rev && job && (job.endedAt === undefined || job.exitCode === 0) ? landoUrl?.(job) : undefined };
        })
        .filter(({ p, lando }) => p.rev || lando)
        .reverse()
        .map(({ r, p, lando }) => ({
          request: r.id,
          name: requestName(r).replace(/^Flakiness burndown: /, ""),
          push: p.id,
          purpose: p.purpose,
          ...(p.rev ? { rev: p.rev, url: pushUrl(p), status: pushStatus(p), cls: pushResultClass(p) } : { lando: lando! }),
        })),
    );
}
