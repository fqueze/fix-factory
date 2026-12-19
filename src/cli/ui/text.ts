// The models as compact text: summary first, one line per thing, each with the ids to drill down with. Ids and paths
// are never cut; prose is, and says so.
import type { ErrorEntry } from "../../view/model/errors.ts";
import type { FileEntry } from "./files.ts";
import type { HistoryEntry } from "../../view/model/history.ts";
import type { FlagEntry, ItemDetail, ItemEntry, JobEntry, PatchEntry, PushEntry, RequestDetail } from "../../view/model/items.ts";
import { BUCKETS, type Bucket, type ItemStatus, type Progress } from "../../view/model/progress.ts";
import type { Segment } from "../../view/model/rows.ts";
import type { SearchHit } from "../../view/model/search.ts";
import type { RequestSummary } from "../../view/model/summary.ts";
import type { TestPlans } from "../../view/model/test-plans.ts";

export function cut(s: string, max: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return max > 0 && one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

// "3m", "5h", "2d": how long ago, by the state's clock.
export function ago(iso: string, now: number): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (s < 90) return `${Math.round(s)}s`;
  if (s < 90 * 60) return `${Math.round(s / 60)}m`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

export function progressText(p: Progress): string {
  return BUCKETS.filter((b) => p[b] > 0)
    .map((b) => `${b} ${p[b]}`)
    .join(", ");
}

export function summaryLine(s: RequestSummary): string {
  const extra = [s.needsYou && `needs you: ${s.needsYou.replace(/, below$/, "")}`, s.submitted && `submitted: ${s.submitted}`, s.summary].filter(Boolean).join(" · ");
  const progress = progressText(s.progress);
  return `${s.id}${s.needs ? " ⚑" : ""} · ${progress || "no items"}${extra ? ` · ${extra}` : ""} · ${cut(s.name, 90)}`;
}

export function statusText(st: ItemStatus, now: number): string {
  return `${st.text}${st.movedTo ? ` ${st.movedTo}` : ""}${st.since ? ` (${ago(st.since, now)})` : ""}${st.detail ? ` · ${cut(st.detail, 160)}` : ""}`;
}

export function segmentsText(segs: Segment[], now: number): string {
  return segs
    .map((s): string => {
      switch (s.t) {
        case "status":
          return statusText(s.status, now);
        case "text":
          return s.text;
        case "fixes":
          return s.items.length > 1 ? `fixes ${s.items.length} items` : "";
        case "for":
          return "DEBUG commits";
        case "landable":
          return "landable";
        case "up to date":
          return ""; // the usual case: said only when it isn't (resubmit)
        case "review":
          return `${s.what}${s.reviewers.length ? ` (${s.reviewers.map((r) => `${r.name} ${r.status}`).join(", ")})` : ""}`;
      }
    })
    .filter(Boolean)
    .join(" · ");
}

function patchShort(p: PatchEntry, now: number): string {
  const state = segmentsText(p.state, now);
  return `${p.revision ? `D${p.revision}` : p.id}${state ? ` ${state}` : ""}`;
}

export function itemLine(i: ItemEntry, now: number): string {
  const patches = i.patches.length ? ` · ${i.patches.map((p) => patchShort(p, now)).join("; ")}` : "";
  return `${i.id} [${i.bucket}] ${statusText(i.status, now)}${patches}`;
}

export function flagLine(f: FlagEntry, now: number): string {
  const on = [f.item, f.patch, f.push && `push ${f.push}`, f.job].filter(Boolean).join(" ");
  return `⚑ ${f.key} (${ago(f.since, now)}${on ? `, ${on}` : ""}): ${cut(f.text, 200)}${f.detail && f.detail !== f.text ? ` · ${cut(f.detail, 200)}` : ""}`;
}

export function pushLine(p: PushEntry, now: number): string {
  const failing = p.failing.length ? ` · ${p.failing.length} tests failed` : "";
  return `${p.id} ${p.name}${p.title ? ` “${cut(p.title, 80)}”` : ""}: ${cut(p.status, 120)}${p.rev ? ` · rev ${p.rev.slice(0, 12)}` : ""}${failing}${p.plannedAt ? ` · planned ${ago(p.plannedAt, now)} ago` : ""}`;
}

export function jobLine(j: JobEntry, now: number): string {
  const when = j.endedAt ? `${ago(j.endedAt, now)} ago` : `running ${ago(j.startedAt, now)}`;
  const what = j.error ? ` · ${cut(j.error, 200)}` : j.outcome ? ` · ${cut(j.outcome, 200)}` : "";
  return `${j.job} ${j.label} [${j.status}] ${when}${what}`;
}

export function overviewText(
  lists: { active: RequestSummary[]; queued: RequestSummary[]; finished: RequestSummary[]; unrouted: number },
  shownFinished: number,
): string {
  const needs = lists.active.filter((s) => s.needs).length;
  const out = [
    `${lists.active.length} active (${needs} need you), ${lists.queued.length} queued, ${lists.finished.length} finished${lists.unrouted ? `, ${lists.unrouted} unrouted texts` : ""}`,
  ];
  const section = (name: string, list: RequestSummary[]) => {
    if (!list.length) return;
    out.push(`${name}:`, ...list.map((s) => `  ${summaryLine(s)}`));
  };
  section("active", lists.active);
  section("queued", lists.queued);
  section("finished", lists.finished.slice(0, shownFinished));
  if (lists.finished.length > shownFinished) out.push(`  … ${lists.finished.length - shownFinished} more finished (--all)`);
  return out.join("\n");
}

const DONE: Bucket[] = ["landed", "handed over", "closed"];

export function requestText(d: RequestDetail, now: number, limit: number, all = false): string {
  const s = d.summary;
  const out = [`${s.id}: ${s.name}`, `step ${d.step} · ${progressText(s.progress) || "no items"}${s.submitted ? ` · submitted: ${s.submitted}` : ""}${s.summary ? ` · ${s.summary}` : ""}`];
  if (s.metaBug) out.push(`meta bug ${s.metaBug.bug}`);
  for (const f of d.flags) out.push(flagLine(f, now));
  for (const x of d.refused) out.push(`refused ${x.key}: ${x.command}${x.detail ? ` · ${cut(x.detail, 200)}` : ""}`);
  if (d.items.length) {
    // Those done (landed, closed, handed over): their ids, unless asked for in full.
    const live = all ? d.items : d.items.filter((i) => !DONE.includes(i.bucket));
    out.push(`items (${d.items.length}):`);
    const shown = limit > 0 ? live.slice(0, limit) : live;
    out.push(...shown.map((i) => `  ${itemLine(i, now)}`));
    if (shown.length < live.length) out.push(`  … ${live.length - shown.length} more (--limit 0)`);
    for (const b of all ? [] : DONE) {
      const ids = d.items.filter((i) => i.bucket === b).map((i) => i.id);
      if (ids.length) out.push(`  ${b} (${ids.length}, --all for their lines): ${ids.join(" ")}`);
    }
  }
  const pushes = d.pushes.filter((p) => p.declined === undefined);
  if (pushes.length) {
    out.push(`pushes (${pushes.length}${pushes.length < d.pushes.length ? `, ${d.pushes.length - pushes.length} declined not shown` : ""}):`);
    out.push(...pushes.slice(-5).map((p) => `  ${pushLine(p, now)}`));
    if (pushes.length > 5) out.push(`  … ${pushes.length - 5} earlier (--json)`);
  }
  return out.join("\n");
}

export function itemText(d: ItemDetail, now: number, limit: number): string {
  const out = [`${d.request} ${d.id}: ${d.label}`, `[${d.bucket}] ${statusText(d.status, now)} (state: ${d.state})`];
  if (d.task) out.push(`task: ${cut(d.task, 400)}`);
  else out.push(`message: ${cut(d.message, 300)}`, ...(d.tests.length > 1 ? [`tests: ${d.tests.join(" ")}`] : []), ...(d.configs.length ? [`configs: ${cut(d.configs.join(", "), 200)}`] : []));
  if (d.report) out.push(`last report: ${d.report.prompt} ${d.report.job}: ${[d.report.state, d.report.summary && cut(d.report.summary, 300)].filter(Boolean).join(": ")}`, ...(d.report.question ? [`  question: ${cut(d.report.question, 300)}`] : []), ...(d.report.disagreement ? [`  disagreement: ${cut(d.report.disagreement, 300)}`] : []));
  if (d.said) out.push(`its author said: ${cut(d.said, 300)}`);
  for (const f of d.flagList) out.push(flagLine(f, now));
  if (d.patches.length) {
    out.push("patches:");
    for (const p of d.patches) out.push(`  ${p.id}${p.revision ? ` D${p.revision}` : ""}${p.bug ? ` bug ${p.bug}` : ""} ${p.sha.slice(0, 12)} [${p.cls}] ${cut(p.title, 100)}${p.state.length ? ` · ${segmentsText(p.state, now)}` : ""}`);
  }
  if (d.pushes.length) out.push("pushes:", ...d.pushes.map((p) => `  ${pushLine(p, now)}`));
  const jobs = limit > 0 ? d.jobs.slice(-limit) : d.jobs;
  out.push(`jobs (${d.jobs.length}${jobs.length < d.jobs.length ? `, last ${jobs.length}; --limit 0 for all` : ""}):`, ...jobs.map((j) => `  ${jobLine(j, now)}`));
  return out.join("\n");
}

export function testPlansText(plans: TestPlans[], now: number): string {
  if (!plans.length) return "no test plans";
  const out: string[] = [];
  for (const tp of plans) {
    out.push(`stack ${tp.stack}:`);
    for (const e of tp.entries) {
      out.push(`${e.patch}${e.revision ? ` D${e.revision}` : ""} ${cut(e.title, 100)} · ${e.waits ?? "to send"}${e.sent ? ` · sent ${ago(e.sent.t, now)} ago` : ""}${e.writing ? ` · ${e.writing} writing it` : ""}`);
      if (e.text) out.push(...e.text.trimEnd().split("\n").map((l) => `  ${l}`));
    }
  }
  return out.join("\n");
}

export function errorsText(list: ErrorEntry[], now: number, limit: number, hidden: number): string {
  const times = list.reduce((n, e) => n + e.times, 0);
  const out = [`${list.length} errors (${times} failed jobs)${hidden ? `; ${hidden} more failed jobs ran again since (--all)` : ""}`];
  const shown = limit > 0 ? list.slice(0, limit) : list;
  let request = "";
  for (const e of shown) {
    if (e.request !== request) out.push(`${(request = e.request)}:`);
    out.push(`  ${e.job} ${e.label}${e.item ? ` ${e.item}` : ""} [${e.status}${e.times > 1 ? ` ×${e.times} since ${ago(e.firstAt, now)} ago` : ""}${e.redone ? ", ran again" : ""}] ${ago(e.endedAt ?? e.startedAt, now)} ago: ${cut(e.error ?? `exit ${e.exitCode}`, 240)}`);
  }
  if (shown.length < list.length) out.push(`… ${list.length - shown.length} more (--limit 0)`);
  return out.join("\n");
}

export function historyText(list: HistoryEntry[], limit: number): string {
  const shown = limit > 0 ? list.slice(-limit) : list;
  const out = shown.length < list.length ? [`… ${list.length - shown.length} earlier (--limit 0)`] : [];
  return [...out, ...shown.map((h) => `${h.t.slice(0, 16).replace("T", " ")} ${h.text}`)].join("\n");
}

export function searchText(term: string, hits: SearchHit[], all = false): string {
  if (!hits.length) return `no request or item matches “${term}”`;
  const open = hits.filter((h) => h.open);
  const done = hits.filter((h) => !h.open);
  const shown = all ? done : done.slice(0, 5);
  const out = [`${hits.length} matches in ${new Set(hits.map((h) => h.request)).size} requests (${open.length} in open ones)`];
  for (const h of [...open, ...shown]) out.push(`${h.request}${h.open ? "" : " (done)"}${h.item ? ` ${h.item} [${h.bucket}]` : ""}${h.patch ? ` ${h.patch}` : ""}: ${cut(h.matched, 160)}`);
  if (shown.length < done.length) out.push(`… ${done.length - shown.length} more in finished requests (--all)`);
  return out.join("\n");
}

export function filesText(request: string, item: string, files: FileEntry[]): string {
  if (!files.length) return `no files of ${item}`;
  const size = (b: number) => (b < 10_000 ? `${b} B` : b < 10_000_000 ? `${Math.round(b / 1000)} KB` : `${Math.round(b / 1e6)} MB`);
  // Paths under the item's folder; its reports, under the request's.
  const under = `requests/${request}/items/${item}/`;
  const rel = (p: string) => (p.startsWith(under) ? p.slice(under.length) : p.replace(`requests/${request}/`, ""));
  const reports = files.filter((f) => f.job);
  const out = files.filter((f) => !f.job).map((f) => (f.files ? `${rel(f.path)}/ ${f.files} files, ${size(f.bytes)} (ui.ts files ${request} ${item} ${rel(f.path)})` : `${rel(f.path)} ${size(f.bytes)}`));
  if (reports.length) out.push(`reports of its jobs (${reports.length}), reports/<job>.json: ${reports.map((f) => f.job).join(" ")}`);
  return [`ui.ts show ${request} ${item} <path>:`, ...out].join("\n");
}
