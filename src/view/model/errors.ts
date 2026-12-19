// The jobs that failed, with their error: those nothing ran again since (what still matters), or all of them. The same
// error of the same job name in a request is one entry, with how many times and its latest job.
import type { JobView, RequestState } from "../../types.ts";
import { DONE } from "./progress.ts";
import { jobEntry, type JobEntry } from "./items.ts";

export interface ErrorEntry extends JobEntry {
  request: string;
  times: number; // jobs of that name in that request that failed with that error
  firstAt: string;
  redone: boolean; // a later job of its key (a retry), or the same job for the same thing, ran without failing or runs
}

// The same job for the same thing: what a later run of replaces an earlier failure.
const sameJob = (j: JobView) => `${j.name.split(" ").slice(0, 2).join(" ")} ${j.item ?? ""} ${j.purpose?.patch ?? ""} ${j.purpose?.push ?? ""}`;

export function buildErrors(r: RequestState, opts: { item?: string; all?: boolean } = {}): ErrorEntry[] {
  const jobs = Object.values(r.jobs);
  // When each key, and each same job, last ran or started running again without failing (a retry under a key of its
  // own names the key it retries).
  const later = new Map<string, string>();
  const note = (k: string, t: string) => {
    if ((later.get(k) ?? "") < t) later.set(k, t);
  };
  for (const j of jobs) {
    for (const key of [j.purpose?.key, j.purpose?.retryOf]) if (key !== undefined) note(`key ${key}`, j.startedAt);
    if (j.endedAt === undefined || j.exitCode === 0) note(`same ${sameJob(j)}`, j.startedAt);
  }
  const groups = new Map<string, ErrorEntry>();
  for (const j of jobs) {
    if (j.endedAt === undefined || j.exitCode === 0 || j.error?.startsWith("cancelled by you")) continue;
    if (opts.item !== undefined && j.item !== opts.item) continue;
    const redone = (j.purpose?.key !== undefined && (later.get(`key ${j.purpose.key}`) ?? "") > j.startedAt) || (later.get(`same ${sameJob(j)}`) ?? "") > j.startedAt;
    // An item that's done: what failed on the way no longer matters.
    const settled = j.item !== undefined && r.items[j.item] !== undefined && DONE.includes(r.items[j.item].state);
    if ((redone || settled) && !opts.all) continue;
    const id = `${j.item ?? ""} ${j.name} ${(j.error ?? "").split("\n")[0]}`;
    const known = groups.get(id);
    if (known) {
      known.times++;
      if (known.startedAt < j.startedAt) Object.assign(known, jobEntry(j), { redone });
      if (known.firstAt > j.startedAt) known.firstAt = j.startedAt;
    } else {
      groups.set(id, { ...jobEntry(j), request: r.id, times: 1, firstAt: j.startedAt, redone });
    }
  }
  return [...groups.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}
