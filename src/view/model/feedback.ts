// What agents said about the factory and its tools (the feedback in their reports), newest first, per target:
// GET /api/feedback?target=<target>.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Feedback, RequestState } from "../../types.ts";
import { requestName } from "./common.ts";
import { similarMessages } from "../../orchestrator/next.ts";

export const TARGETS: Feedback["target"][] = ["factory", "inputs", "fx-tests", "profiler-cli", "searchfox-cli"];

export interface FeedbackEntry {
  at: string;
  job: string;
  text: string;
}

export interface FeedbackModel {
  target: Feedback["target"];
  counts: Record<Feedback["target"], number>; // each target's points
  entries: { at: string; job: string; text: string; times: number; request?: { id: string; name: string }; jobName?: string; item?: string }[];
  markdown: string; // the target's list, to copy
}

// appendFeedback's format: "## <ISO date> — job <id>", a blank line, the text.
export function parseFeedback(text: string): FeedbackEntry[] {
  return text
    .split(/^## /m)
    .slice(1)
    .map((chunk) => {
      const nl = chunk.indexOf("\n");
      const m = chunk.slice(0, nl).match(/^(\S+) — job (\S+)/);
      return { at: m?.[1] ?? "", job: m?.[2] ?? "", text: chunk.slice(nl + 1).trim() };
    });
}

// An agent's session says it again in each report it ends with (a retry, a later round): its newest wording of a point
// stands for all, with how many reports said it.
export function readFeedback(stateDir: string): Record<Feedback["target"], FeedbackEntry[]> {
  const out = {} as Record<Feedback["target"], FeedbackEntry[]>;
  for (const t of TARGETS) {
    const file = join(stateDir, "feedback", `${t}.md`);
    out[t] = existsSync(file) ? parseFeedback(readFileSync(file, "utf8")).reverse() : [];
  }
  return out;
}

function collapsed(entries: FeedbackEntry[], sessionOf: (job: string) => string): { e: FeedbackEntry; times: number }[] {
  const out: { e: FeedbackEntry; times: number; session: string }[] = [];
  for (const e of entries) {
    const session = sessionOf(e.job);
    const newer = out.find((x) => x.session === session && (x.e.text === e.text || similarMessages(x.e.text, e.text)));
    if (newer) newer.times++;
    else out.push({ e, times: 1, session });
  }
  return out;
}

export function buildFeedback(byTarget: Record<Feedback["target"], FeedbackEntry[]>, requests: RequestState[], target: Feedback["target"] = "factory"): FeedbackModel {
  const requestOf = new Map(requests.flatMap((r) => Object.keys(r.jobs).map((j) => [j, r] as const)));
  const sessionOf = (job: string) => requestOf.get(job)?.jobs[job].sessionId ?? job;
  const lists = Object.fromEntries(TARGETS.map((t) => [t, collapsed(byTarget[t], sessionOf)])) as Record<Feedback["target"], { e: FeedbackEntry; times: number }[]>;
  // Under its day, one point per item, what it comes from after it: how many reports said it, the request, the test.
  const markdown =
    [
      `# Agents' feedback: ${target} (${lists[target].length})`,
      ...Object.entries(Object.groupBy(lists[target], ({ e }) => (e.at ? new Date(e.at).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) : "Undated"))).map(([day, points]) => {
        const lines = points!.map(({ e, times }) => {
          const r = requestOf.get(e.job);
          const item = r?.items[r.jobs[e.job]?.item ?? ""];
          const test = item?.group.tests[0]?.split("/").pop();
          const where = [...(times > 1 ? [`${times} reports`] : []), r ? requestName(r) : "unknown request", ...(test ? [test] : [])];
          return `- ${e.text.replace(/\n+/g, " ")} *(${where.join(" · ")})*`;
        });
        return `## ${day}\n\n${lines.join("\n")}`;
      }),
    ].join("\n\n") + "\n";
  return {
    target,
    counts: Object.fromEntries(TARGETS.map((t) => [t, lists[t].length])) as Record<Feedback["target"], number>,
    entries: lists[target].map(({ e, times }) => {
      const r = requestOf.get(e.job);
      const job = r?.jobs[e.job];
      return { at: e.at, job: e.job, text: e.text, times, ...(r ? { request: { id: r.id, name: requestName(r) } } : {}), ...(job ? { jobName: job.name, ...(job.item ? { item: job.item } : {}) } : {}) };
    }),
    markdown,
  };
}
