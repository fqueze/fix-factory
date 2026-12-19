// A work item's timeline, from its request's events: its states, its jobs and what they reported, its patches, the
// ⚑s it raised and your answers, your messages to its author. One entry per event, but a ⚑ raised again unchanged.
import { jobLabel } from "../../server/pages/common.ts";
import type { Event, ItemId, RequestState } from "../../types.ts";

export interface HistoryEntry {
  t: string;
  type: Event["type"];
  text: string; // the event in a line
  job?: string;
  patch?: string;
}

const line = (s: string, max = 300) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

export function buildItemHistory(r: RequestState, item: ItemId, events: readonly Event[]): HistoryEntry[] {
  const i = r.items[item];
  const jobs = new Set(i.jobs);
  const patches = new Set(Object.values(r.patches).filter((p) => p.item === item).map((p) => p.id));
  const flags = new Map<string, string>(); // its ⚑s' keys, and what each said last
  const names = new Map<string, string>();
  const started = new Map<string, HistoryEntry>(); // each job's line
  const shas = new Map<string, string>(); // each patch's commit
  const titles = new Map<string, string>(); // and its first line
  const commits = new WeakMap<HistoryEntry, number>(); // a run of new commits' length
  const out: HistoryEntry[] = [];
  const add = (e: Event, text: string, more: Partial<HistoryEntry> = {}) => out.push({ t: e.t, type: e.type, text: line(text), ...more });
  for (const e of events) {
    switch (e.type) {
      case "item-created":
        if (e.item === item) add(e, `created: ${e.group.message}`);
        break;
      case "item-state":
        if (e.item === item) add(e, `state: ${e.state}${e.detail ? `: ${e.detail}` : ""}`);
        break;
      case "job-started":
        if (jobs.has(e.job)) {
          names.set(e.job, e.name);
          add(e, `${jobLabel(e.name)} ${e.job} started${e.purpose?.reason ? ` (${e.purpose.reason})` : ""}`, { job: e.job });
          started.set(e.job, out.at(-1)!);
        }
        break;
      case "job-finished": {
        if (!jobs.has(e.job)) break;
        // Said on its start's line: "ran", "failed".
        const at = started.get(e.job);
        const how = e.exitCode === 0 ? "ran" : `failed (exit ${e.exitCode})${e.error ? `: ${e.error}` : ""}`;
        if (at) at.text = line(at.text.replace(/ started( \(|$)/, ` ${how}$1`));
        else add(e, `${jobLabel(names.get(e.job) ?? r.jobs[e.job]?.name ?? "job")} ${e.job} ${how}`, { job: e.job });
        break;
      }
      case "agent-report": {
        if (!jobs.has(e.job) && e.item !== item) break;
        const rep = e.report as { state?: string; verdict?: string; summary?: string } | undefined;
        const said = [rep?.state ?? rep?.verdict, rep?.summary].filter(Boolean).join(": ");
        if (said) add(e, `report of ${e.job}: ${said}`, { job: e.job });
        break;
      }
      case "patch": {
        // A new commit (an amend, a rebase): one entry for a run of them with nothing in between.
        if (!patches.has(e.patch) || shas.get(e.patch) === e.sha) break;
        const first = !shas.has(e.patch);
        shas.set(e.patch, e.sha);
        const prev = out.at(-1);
        const run = prev?.type === "patch" && prev.patch === e.patch ? (commits.get(prev) ?? 1) + 1 : 1;
        if (run > 1) out.pop();
        const retitled = titles.get(e.patch) !== e.title;
        titles.set(e.patch, e.title);
        add(e, `${e.patch} ${first ? "created" : run > 1 ? `got ${run} new commits, the last` : "got a new commit"} ${e.sha.slice(0, 12)}${retitled || run > 1 ? `: ${e.title}` : ""}`, { patch: e.patch });
        commits.set(out.at(-1)!, run);
        break;
      }
      case "needs-user":
        if (e.item === item || (e.patch !== undefined && patches.has(e.patch)) || (e.job !== undefined && jobs.has(e.job))) {
          const text = `⚑ ${e.action}${e.detail ? `: ${e.detail}` : ""}`;
          if (flags.get(e.key) !== text) add(e, text, { ...(e.job ? { job: e.job } : {}), ...(e.patch ? { patch: e.patch } : {}) });
          flags.set(e.key, text);
        }
        break;
      case "user-done":
        if (flags.has(e.key)) {
          add(e, `${e.byFactory ? "⚑ cleared by the factory" : e.dismissed ? "⚑ dismissed by you" : "⚑ answered by you"}: ${flags.get(e.key)!.slice(2)}${e.text ? ` · you said: ${e.text}` : ""}`);
          flags.delete(e.key);
        }
        break;
      case "command-executed":
        if (e.item === item) add(e, `your ${e.cmd ?? "command"} ${e.ok ? "ran" : "was refused"}${e.detail ? `: ${e.detail}` : ""}`);
        break;
      case "author-queued":
        if (e.item === item) add(e, `${e.plan ? "retried" : "your message to its author"}: ${e.message || e.reason}`);
        break;
      case "agent-message":
        if (e.item === item || jobs.has(e.job)) add(e, `${e.from === "factory" ? "the factory's" : "your"} message to its running agent: ${e.text}`, { job: e.job });
        break;
      case "comment-sent":
        if (patches.has(e.patch)) add(e, `your comment on ${e.patch}: ${e.text}`, { patch: e.patch });
        break;
    }
  }
  return out;
}
