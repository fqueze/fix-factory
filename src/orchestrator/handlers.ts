// What a finished job's output means, as events. Pure: the runner reads the output, validates
// agent reports, and appends what these functions return. Only successful jobs get here; failures
// are next()'s business (retry, then failed:<job>).
import type { SubtractResult } from "../cli/stack/subtract.ts";
import { relative } from "node:path";
import type { ClusterGroup } from "../cli/failures.ts";
import type { PollResult } from "../cli/phab.ts";
import type { ImportedCommit } from "../cli/stack/import.ts";
import type { SinceResult } from "../cli/stack/since.ts";
import { checkTryArgs, missingPaths, type DryRunResult, type WatchLine } from "../cli/try.ts";
import type { CommandInput } from "../state/commands.ts";
import type { EventInput } from "../state/events.ts";
import { sameBugDraft } from "../state/meta-bug.ts";
import { firstLine } from "../state/fold.ts";
import type {
  AddressReviewReport,
  Dep,
  FactoryConfig,
  InlineComment,
  InvestigateReport,
  PlanTryPushesReport,
  ItemId,
  JobId,
  PatchId,
  PatchView,
  PushId,
  RecoverReport,
  RequestState,
  ReviewPatchReport,
  WriteHandOffReport,
  WriteTestPlanReport,
} from "../types.ts";
import { droppedPatch, patchAt, patchId } from "./next.ts";
import { dataPath } from "./plan.ts";
import type {
  BugDraft,
  ClassifyReviewCommentsReport,
  EstimateReviewEffortReport,
  MergeClustersReport,
  RouteRequestReport,
  ResolveConflictReport,
  ReviewStackReport,
  ReviseBugDraftReport,
  WriteMetaBugReport,
  TriageTryReport,
  WriteAnnotationPatchesReport,
} from "../types.ts";
import { succeeded, type JobRecord, type View } from "./view.ts";

export interface HandlerInput {
  state: RequestState;
  view: View;
  config: FactoryConfig;
  job: JobRecord;
  output: string; // out.log
  report?: unknown; // validated, for agents
  reportOf: (job: JobId) => unknown; // reports of earlier agent jobs
  outputOf: (job: JobId) => string; // out.log of earlier jobs
  commitExists?: (cwd: string, sha: string) => boolean; // an author's reported commits are checked against its worktree
  pathExists?: (cwd: string, path: string) => boolean; // the paths a push planner gives mach try, against its tree
}

// A report that matches its schema but not what the agent was asked: the runner records it as an
// invalid report, so the agent gets one retry with the error.
export class InvalidReport extends Error {}

const DOUBT = /\b(untested|not (?:been )?(?:run|tried|tested|confirmed|verified|covered|included)|(?:was|were|is|has|have)n't (?:been )?(?:run|tried|tested|confirmed|verified|covered|included)|(?:was|were|is)(?: not|n't) (?:in|part of) (?:that|the|this) push|no try push|isn't confirmed)\b[^.\n]*/i;

export interface HandlerResult {
  events: EventInput[];
  files?: { path: string; content: string }[];
  commands?: CommandInput[]; // appended to commands.jsonl, after the events
}

type Fields<T extends EventInput["type"]> = Omit<Extract<EventInput, { type: T }>, "type" | "request" | "v" | "t">;

export function handleFinished(input: HandlerInput): HandlerResult {
  const { state: s, job, config } = input;
  const purpose = job.purpose;
  const events: EventInput[] = [];
  const files: { path: string; content: string }[] = [];
  const commands: CommandInput[] = [];
  const ev = <T extends EventInput["type"]>(type: T, fields: Fields<T>) => events.push({ type, request: s.id, ...fields } as unknown as EventInput);
  const json = <T>() => JSON.parse(input.output) as T;
  const patchEvent = (p: PatchView, changes: Partial<PatchView>) => {
    // diffSha only when given: a new sha's diff is another, unless what made it says otherwise.
    const { deps: _d, review: _r, replyDrafts: _rd, id, diffSha: _ds, shaAt: _sa, ...rest } = { ...p, ...changes };
    ev("patch", { patch: id, ...rest, ...(changes.diffSha ? { diffSha: changes.diffSha } : {}) });
  };
  // Keyed by the sha an author reported, which may be shorter than 12 characters; the scripts answer with full ones.
  // The patch a commit the job was given was (the stack's, or its author's an assembly rebuilds from), unless it got
  // another commit while the job ran (its author's answer, imported): that one stays, which the job's would replace with
  // the old one's copy.
  const byShaPrefix = (sha: string): PatchView | undefined => {
    const key = Object.keys(purpose.patches ?? {}).find((k) => sha.startsWith(k) || k.startsWith(sha.slice(0, 12)));
    const p = key === undefined ? undefined : s.patches[purpose.patches![key]];
    if (!p || p.sha.startsWith(key!)) return p;
    return p.shaAt !== undefined && Date.parse(p.shaAt) > job.startedAt ? undefined : p;
  };

  switch (purpose.what) {
    case "plan-pushes": {
      // Arguments try.ts or mach try refuse fail its dry run every time: its planner gives others instead.
      const pushes = (input.report as PlanTryPushesReport).pushes;
      for (const p of pushes) {
        try {
          checkTryArgs(p.tryArgs);
        } catch (e) {
          throw new InvalidReport(`tryArgs ${JSON.stringify(p.tryArgs)}: ${(e as Error).message}. Fix them, then end with the JSON report again.`);
        }
      }
      const exists = input.pathExists;
      if (!exists) break;
      const missing = pushes.flatMap((p) => missingPaths(p.tryArgs, (path) => exists(job.cwd, path)));
      if (missing.length) throw new InvalidReport(`${[...new Set(missing)].join(", ")} ${missing.length === 1 ? "isn't a path" : "aren't paths"} in ${job.cwd}, so mach try refuses the push ("is not a valid path"). Name the folders that exist (\`ls\` there; a folder may have been renamed), then end with the JSON report again.`);
      break;
    }
    case "route": {
      // A wrong answer throws: the agent is resumed with the error once, then it comes to you.
      const r = input.report as RouteRequestReport;
      if (r.existing !== undefined) {
        if (!purpose.requests?.includes(r.existing)) throw new Error(`${r.existing} is not one of the active requests`);
        commands.push({ id: `forward-${job.job}`, cmd: "tell-factory", request: r.existing, text: s.text });
        ev("request-forwarded", { to: r.existing });
        ev("step", { step: "done" });
        break;
      }
      if (r.kind === undefined) throw new Error("the report has neither existing nor kind");
      // The folder ends up in CLI arguments and worktree paths, the revision in a Treeherder URL.
      if (r.kind === "burndown" && !(r.folder && !r.folder.startsWith("/") && !r.folder.split("/").includes(".."))) throw new Error(`a burndown needs a folder relative to the repository, not ${JSON.stringify(r.folder)}`);
      if (r.kind === "try-push" && !/^[0-9a-f]{12,40}$/i.test(r.rev ?? "")) throw new Error(`a try-push request needs a revision of 12 to 40 hex digits, not ${JSON.stringify(r.rev)}`);
      if (!r.title?.trim()) throw new Error("a new request needs a title");
      // A request of its own, its id made from its title: this one, named by your first words, only forwards to it.
      const questions = r.questions ?? [];
      commands.push({
        id: `new-${job.job}`,
        cmd: "tell-factory",
        text: s.text,
        routed: {
          from: s.id,
          title: r.title.trim().slice(0, 80),
          kind: r.kind,
          ...(r.kind === "burndown" ? { folder: r.folder } : r.kind === "try-push" ? { rev: r.rev } : {}),
          // The push's own commits go with every try push of its fixes.
          config: { ...r.config, ...(r.config?.withPushCommits && r.kind === "try-push" ? { tryWith: r.rev } : {}), ...(questions.length ? { questions } : {}) },
        },
      });
      break;
    }
    case "merge": {
      // Merging and splitting moves tests between groups, never adds one. A test it leaves out stays in its input
      // cluster (next.ts groups()): with thousands of clusters, an agent can't list them all.
      const cluster = input.view.byKey.get(purpose.key.replace(/^merge:/, "cluster:"))!.findLast(succeeded)!;
      const clusters = (JSON.parse(input.outputOf(cluster.job)) as { groups: ClusterGroup[] }).groups;
      const given = new Set(clusters.flatMap((g) => g.tests));
      // A cluster is named by its key, or by its message, which agents copy as often.
      const keys = new Set(clusters.flatMap((g) => [g.key, g.message]));
      const report = input.report as MergeClustersReport;
      const got = new Set(report.groups.flatMap((g) => g.tests));
      const extra = [...got].filter((t) => !given.has(t));
      // Where each group failed comes from the clusters it names: an unknown key would lose it.
      const unknown = [...new Set(report.groups.flatMap((g) => g.from).filter((k) => !keys.has(k)))];
      if (extra.length || unknown.length) {
        const problems = [
          extra.length ? `tests that weren't in the input groups: ${extra.join(", ")}` : "",
          unknown.length ? `\`from\` names clusters that don't exist: ${unknown.join(", ")} (use the input groups' \`key\` values)` : "",
        ];
        throw new InvalidReport(`${problems.filter(Boolean).join("; ")}. Your groups have only the input groups' tests.`);
      }
      break;
    }
    case "author":
      authorReport(input, ev);
      break;
    case "import": {
      // The author's commits, oldest first, become the item's patches: those it reported, not another item's it built
      // on, which the range from its first to its last has when it put its commits on both sides of it.
      const author = input.view.jobs.find((j) => `import:${j.job}` === purpose.key);
      const report = author ? (input.reportOf(author.job) as Partial<InvestigateReport>) : {};
      const commits = json<ImportedCommit[]>().filter((c) => !report.commits?.length || report.commits.some((x) => c.sha.startsWith(x) || x.startsWith(c.sha.slice(0, 12))));
      // Each bug draft goes to the commits it's for; an older report's single draft to its first commit without a bug.
      const draftIndex = commits.findIndex((c) => c.bug === null);
      const draftOf = (c: ImportedCommit, i: number) =>
        report.bugDrafts?.find((d) => d.commits.some((x) => c.sha.startsWith(x) || x.startsWith(c.sha.slice(0, 12))))?.draft ?? (!report.bugDrafts && i === draftIndex ? report.bugDraft : undefined);
      const ids = patchIdsFor(s, purpose.item!, commits);
      if (author) ev("item-patches", { item: purpose.item!, job: author.job, patches: ids });
      // What a fix's commits land after, each on its commit's patch (its last one's when it doesn't say), as this import
      // matched them: by position before it, a commit its author moved would give it to another patch. Each report says
      // what its commits need now: what an earlier one said and this one doesn't is gone.
      if (report.landsAfter && (report.state === "fix verified locally" || report.state === "not reproduced")) {
        const landsAfter = report.landsAfter;
        const patchOf = (l: InvestigateReport["landsAfter"][number]) => {
          const i = l.commit ? commits.findIndex((c) => c.sha.startsWith(l.commit!.slice(0, 12)) || l.commit!.startsWith(c.sha.slice(0, 12))) : -1;
          return ids[i < 0 ? ids.length - 1 : i];
        };
        for (const p of Object.values(s.patches).filter((x) => x.item === purpose.item)) {
          for (const d of p.deps.filter((d) => d.source === "agent" && !landsAfter.some((l) => patchOf(l) === p.id && l.what === d.reported))) ev("dep-removed", { patch: p.id, needs: d.reported! });
        }
        for (const l of landsAfter) ev("dep", { dep: { patch: patchOf(l), needs: l.what, kind: "hard", reason: l.reason, source: "agent" } });
      }
      commits.forEach((c, i) => {
        const id = ids[i];
        const existing = s.patches[id];
        // A commit it had before, rebased since (into the stack): a run that left it as it was doesn't move it back.
        const moved = existing && existing.sha !== c.sha && (s.patchShas[id] ?? []).includes(c.sha);
        // The bug you gave stands against its author's commit still saying Bug XXXXXXX or the bug it had before yours
        // (amended from its own older commit); another number is its author's answer (you asked it to move the patch).
        const yours = existing?.bugFromYou && existing.bug !== null && (c.bug === null || c.bug === existing.bug || (existing.bugsReplaced ?? []).includes(c.bug)) ? existing : undefined;
        ev("patch", {
          patch: id,
          item: purpose.item,
          sha: moved ? existing.sha : c.sha,
          worktree: moved ? existing.worktree : job.cwd,
          // Its title too: the bug you gave it, not its author's number (put back by the next bug rewrite, the commit
          // message changing back and forth with each of its author's runs).
          title: yours ? c.title.replace(/^Bug (X+|\d+)\b/i, `Bug ${yours.bug}`) : c.title,
          // Only the bug you gave outlives a commit that says Bug XXXXXXX: an earlier commit's own number (the same
          // patch id reused for another commit) doesn't.
          bug: yours ? yours.bug : c.bug,
          ...(yours ? { bugFromYou: true, ...(yours.bugsReplaced?.length ? { bugsReplaced: yours.bugsReplaced } : {}) } : {}),
          ...(c.bug === null && draftOf(c, i) ? { bugDraft: draftOf(c, i) } : existing?.bugDraft ? { bugDraft: existing.bugDraft } : {}),
          ...(c.revision ?? existing?.revision ? { revision: c.revision ?? existing?.revision } : {}),
          ...(existing?.effort ? { effort: existing.effort } : {}),
          // Unmoved, it's the same version: its interdiff since you submitted it still stands.
          ...(moved && existing.interdiffFile ? { interdiffFile: existing.interdiffFile } : {}),
          testOnly: c.testOnly,
        });
      });
      break;
    }
    case "dry-run": {
      const d = json<DryRunResult>();
      if (d.duplicateOf !== undefined) {
        ev("note", { text: `Push ${purpose.push} is the same as pending push ${d.duplicateOf}: not planned again.` });
        break;
      }
      ev("try-planned", { push: purpose.push!, purpose: purpose.purpose ?? "", ...(purpose.title ? { title: purpose.title } : {}), command: d.command, taskCount: d.taskCount });
      ev("needs-user", {
        key: `approve-push:${purpose.push}`,
        action: `Approve try push ${purpose.push}${purpose.title ? `: ${purpose.title}` : ""}`,
        detail: [`${d.taskCount} tasks`, purpose.purpose, ...d.warnings].filter(Boolean).join(" · ").slice(0, 1000),
        push: purpose.push,
        // A push its author asked for: its group waits for it.
        ...(purpose.item ? { item: purpose.item } : {}),
      });
      break;
    }
    case "push": {
      const o = json<{ rev?: string; treeherderUrl?: string; dryRun?: boolean; command?: string[] }>();
      if (o.dryRun) ev("note", { text: `Dry run: try push ${purpose.push} not made.` });
      else if (o.rev) ev("try-pushed", { push: purpose.push!, rev: o.rev, url: o.treeherderUrl ?? `https://treeherder.mozilla.org/jobs?repo=try&revision=${o.rev}` });
      break;
    }
    case "triage": {
      const r = input.report as TriageTryReport;
      const noted = r.cells.filter((c) => c.verdict === "pre-existing" || c.verdict === "infra");
      for (const verdict of ["pre-existing", "infra"] as const) {
        const cells = noted.filter((c) => c.verdict === verdict);
        if (cells.length === 0) continue;
        const what = verdict === "infra" ? "Infra failures (a retrigger is a push: ask for it)" : "Also failing on central";
        ev("note", { text: `${what} on push ${purpose.push}: ${cells.map((c) => `${c.test ?? c.taskId ?? "?"}${c.config ? ` (${c.config})` : ""}`).join(", ")}`.slice(0, 2000) });
      }
      break;
    }
    case "assemble":
    case "rewrite": {
      const o = json<{ commits?: { sha: string; newSha: string; title: string }[]; mapping?: Record<string, string>; titles?: Record<string, string>; diffChanged?: string[] }>();
      const pairs = [...(o.commits ?? []).map((c) => [c.sha, c.newSha, c.title] as const), ...Object.entries(o.mapping ?? {}).map(([old, sha]) => [old, sha, o.titles?.[sha]] as const)];
      for (const [old, sha, title] of pairs) {
        const p = byShaPrefix(old);
        if (!p) continue;
        // The commit's own title: one rebuilt from its author's commit says Bug XXXXXXX again, and the bug number
        // kept in p.bug goes back in with the next bug rewrite.
        // (Outputs without titles, as in tests, keep the patch's.)
        const bug = purpose.edits?.[p.id];
        // A rewrite says whose diff it changed: the others still have their earlier commit's.
        const kept = o.diffChanged !== undefined && old !== sha && !o.diffChanged.includes(old) && p.sha === old;
        patchEvent(p, { ...(kept ? { diffSha: p.diffSha ?? old } : {}), sha, worktree: job.cwd, title: title ?? purpose.titles?.[p.id] ?? (bug !== undefined ? p.title.replace(/^Bug X+\b/i, `Bug ${bug}`) : p.title), ...(bug !== undefined ? { bug } : {}) });
      }
      break;
    }
    case "resolve": {
      const r = input.report as ResolveConflictReport;
      const p = byShaPrefix(purpose.sha!);
      // The commit that conflicted, not a new one: its cherry-pick is still in progress, and the rewrite run again
      // would stop on it where it did.
      const same = (a: string, b: string) => a.startsWith(b.slice(0, 12)) || b.startsWith(a.slice(0, 12));
      if (r.state === "resolved" && r.commit && same(r.commit, purpose.sha!))
        throw new InvalidReport(`${r.commit.slice(0, 12)} is the commit that conflicted, not your resolution: resolve the conflicted files, \`git add\` them and \`git cherry-pick --continue\`, then report the commit that makes (\`git rev-parse HEAD\`).`);
      if (r.state === "resolved" && r.commit && p) patchEvent(p, { sha: r.commit, worktree: job.cwd });
      break;
    }
    case "deps": {
      const found = new Set<string>();
      for (const d of json<Dep[]>()) {
        const patch = purpose.patches?.[d.patch.slice(0, 12)];
        if (!patch) continue;
        const needs = purpose.patches?.[d.needs.slice(0, 12)] ?? d.needs;
        found.add(`${patch} ${needs}`);
        ev("dep", { dep: { ...d, patch, needs } });
      }
      // What it found replaces the textual deps between these patches: one found on an earlier order no longer holds.
      const among = new Set(Object.values(purpose.patches ?? {}));
      for (const pid of among) {
        for (const d of s.patches[pid]?.deps ?? []) if (d.source === "textual" && among.has(d.needs) && !found.has(`${pid} ${d.needs}`)) ev("dep-removed", { patch: pid, needs: d.needs });
      }
      break;
    }
    case "effort": {
      const p = s.patches[purpose.patch!];
      if (p) patchEvent(p, { effort: (input.report as EstimateReviewEffortReport).effort });
      break;
    }
    case "review-stack": {
      const r = input.report as ReviewStackReport;
      const bySha = (sha: string) => Object.values(s.patches).find((p) => [p.sha, ...(s.patchShas[p.id] ?? [])].some((x) => x.startsWith(sha.slice(0, 12))));
      for (const d of r.addDeps) {
        const patch = bySha(d.patch);
        if (patch) ev("dep", { dep: { patch: patch.id, needs: bySha(d.needs)?.id ?? d.needs, kind: d.kind, reason: d.reason, source: "reviewer" } });
      }
      for (const d of r.removeDeps) {
        const patch = bySha(d.patch);
        if (patch) ev("dep-removed", { patch: patch.id, needs: bySha(d.needs)?.id ?? d.needs, final: true });
      }
      break;
    }
    case "summary": {
      const o = json<{ markdown: string; metaComment: string }>();
      const st = s.stacks[purpose.stack!];
      if (!st) break;
      const { id, ...rest } = st;
      ev("stack", { stack: id, ...rest, summary: o.metaComment });
      files.push({ path: dataPath(config, s.id, `summary-${id}.md`), content: o.markdown });
      for (const pid of st.order) {
        const item = s.patches[pid]?.item;
        // Not a submitted group's reviewed answer, which goes to Phabricator.
        if (item && s.items[item]?.state === "reviewed" && !Object.values(s.patches).some((p) => p.item === item && p.revision !== undefined)) ev("item-state", { item, state: "in stack" });
      }
      break;
    }
    case "import-submit":
    case "refresh": {
      // The stack's commits in branch order, which is the stack's order.
      const st = s.stacks[purpose.stack!];
      const commits = json<ImportedCommit[]>();
      // Matched by position: a branch that isn't the stack's patches would put one patch's commit on another.
      if (commits.length !== st.order.length) throw new Error(`the branch has ${commits.length} commits, the stack ${st.order.length} patches`);
      // A commit with another patch's title (an agent that reordered them): each would take the other's revision.
      commits.forEach((c, i) => {
        const other = st.order.find((pid, j) => j !== i && s.patches[pid]?.title === c.title && s.patches[st.order[i]]?.title !== c.title);
        if (other) throw new Error(`the branch's commit ${i + 1}, ${c.sha.slice(0, 12)} “${c.title}”, is ${other}'s, not ${st.order[i]}'s: its commits aren't in the stack's order`);
      });
      commits.forEach((c, i) => {
        const p = s.patches[st.order[i]];
        if (!p) return;
        if (p.sha === c.sha && p.title === c.title && p.revision === c.revision) return;
        // Its author's newer commit, not in the stack yet: the branch's is the one it replaces, which mustn't come back.
        if (p.worktree !== st.worktree) {
          if (c.revision !== undefined && p.revision === undefined) patchEvent(p, { revision: c.revision });
          return;
        }
        patchEvent(p, { sha: c.sha, title: c.title, bug: c.bug ?? p.bug, ...(c.revision !== undefined ? { revision: c.revision } : {}) });
      });
      break;
    }
    case "poll": {
      const kinds = commentKinds(input);
      for (const r of json<PollResult[]>()) {
        const p = Object.values(s.patches).find((x) => x.revision === r.revision);
        if (!p) continue;
        ev("review-status", {
          patch: p.id,
          revision: r.revision,
          status: r.status,
          reviewers: r.reviewers,
          comments: r.comments.map((c) => toInline(c, kinds.get(c.id) ?? p.review?.comments.find((x) => x.id === c.id)?.kind)),
          ...(r.diff ? { diff: r.diff } : {}),
          ...(r.author ? { author: r.author } : {}),
          ...(r.reopenedAt ? { reopenedAt: r.reopenedAt } : {}),
          ...(r.parent ? { parent: r.parent } : {}),
        });
      }
      break;
    }
    case "classify-comments": {
      const p = s.patches[purpose.patch!];
      if (!p?.review) break;
      const kinds = new Map((input.report as ClassifyReviewCommentsReport).comments.map((c) => [c.id, c.kind]));
      ev("review-status", { patch: p.id, ...p.review, comments: p.review.comments.map((c) => ({ ...c, ...(kinds.has(c.id) ? { kind: kinds.get(c.id) } : {}) })) });
      break;
    }
    case "interdiff": {
      const o = json<{ diff: string }>();
      const p = s.patches[purpose.patch!];
      const path = dataPath(config, s.id, `interdiff-${purpose.patch}-${job.job}.diff`);
      // No change in the code (a rebase, its message): no interdiff to look at.
      if (!o.diff.trim()) {
        if (p?.interdiffFile !== undefined) patchEvent(p, { interdiffFile: undefined });
        break;
      }
      files.push({ path, content: o.diff });
      if (p) patchEvent(p, { interdiffFile: relative(config.stateDir, path) });
      break;
    }
    case "meta-draft": {
      // The meta bug's text, rewritten as the stack changes, until it's filed.
      const d = input.report as WriteMetaBugReport;
      const fields = { ...(d.product ? { product: d.product } : {}), ...(d.component ? { component: d.component } : {}), ...(d.blocks ? { blocks: [...new Set([...((purpose.draft as BugDraft).blocks ?? []), ...d.blocks])] } : {}) };
      if (!s.metaBug?.bug) ev("meta-bug", { bug: null, draft: { ...(purpose.draft as BugDraft), ...fields, description: d.description, ...(d.summary ? { summary: d.summary } : {}) } });
      break;
    }
    case "subtract": {
      // The skip-ifs removal without its fixes' own skips: the commit the stack is assembled from.
      const { sha } = json<SubtractResult>();
      const p = s.patches[purpose.patch!];
      if (sha !== null && p.sha !== sha) patchEvent(p, { sha });
      break;
    }
    case "since": {
      // The interdiffs go to files: the page shows them, the try planner reads them.
      const o = json<SinceResult>();
      const changes = o.changes.map(({ interdiff, ...c }) => {
        if (!interdiff) return c;
        const path = dataPath(config, s.id, `interdiff-${c.patch}-since-${purpose.push}-${job.job}.diff`);
        files.push({ path, content: interdiff.diff });
        return { ...c, interdiffFile: relative(config.stateDir, path) };
      });
      // A push its author asked for is compared on its own patches: the earlier push's others aren't gone from it.
      ev("push-changes", { stack: purpose.stack!, since: purpose.push!, changes, removed: purpose.stack!.startsWith("asked:") ? [] : o.removed });
      break;
    }
    case "test-plan": {
      const text = literalNewlines((input.report as WriteTestPlanReport).testPlan).trim();
      // What wasn't done reads as doubt to a reviewer: those lines go.
      const doubt = DOUBT.exec(text);
      if (doubt) throw new InvalidReport(`“${doubt[0]}”: a test plan says what was run and what it showed, never what wasn't run, tested or confirmed. Drop that line, and any other like it.`);
      if (s.patches[purpose.patch!]) ev("test-plan", { patch: purpose.patch!, text });
      break;
    }
    case "hand-off":
      ev("hand-off", { job: job.job, items: purpose.reason!.split(" "), text: (input.report as WriteHandOffReport).prompt.trim() });
      break;
    case "set-test-plan":
      ev("test-plan-sent", { patch: purpose.patch!, revision: Number(purpose.reason!.split("\n")[0]), text: purpose.reason!.split("\n").slice(1).join("\n") });
      break;
    case "revise-draft": {
      const draft = (input.report as ReviseBugDraftReport).draft;
      if (purpose.patch === "meta") ev("meta-bug", { bug: s.metaBug?.bug ?? null, draft });
      else if (s.patches[purpose.patch!]) for (const p of sameBugDraft(s, purpose.patch!)) patchEvent(p, { bugDraft: draft });
      break;
    }
    case "recover": {
      const r = input.report as RecoverReport;
      const text = (purpose.reason ?? "").slice(0, 500);
      ev("recovery-plan", { job: job.job, text, answer: r.answer, plan: r.plan, cannotDo: r.cannotDo, questions: r.questions });
      ev("needs-user", { key: `recovery:${job.job}`, action: "Its answer to you", detail: `You said: “${text}”`, job: job.job });
      if (purpose.replyTo && s.needsUser.some((n) => n.key === `recovery:${purpose.replyTo}`)) ev("user-done", { key: `recovery:${purpose.replyTo}` });
      break;
    }
    case "shell":
      ev("note", { text: `Shell in ${job.cwd} done: ${input.output.trim().split("\n").slice(-3).join(" / ").slice(0, 500)}` });
      break;
  }
  return { events, files, commands };
}

// The author runs that answer a message of yours.
const YOUR_MESSAGES = ["continue", "comment", "stack comments"];

function authorReport(input: HandlerInput, ev: <T extends EventInput["type"]>(type: T, fields: Fields<T>) => void): void {
  const { job } = input;
  const item = job.item!;
  // Draft replies it wrote or changed, whatever its state (blocked, a reply asking the reviewer which way to go): on the
  // patch whose revision has that comment.
  const replyDrafts = (replies: { commentId: number; text: string }[] | undefined, patch?: PatchId) => {
    for (const reply of replies ?? []) {
      const p = patch ?? Object.values(input.state.patches).find((x) => x.item === item && x.review?.comments.some((c) => c.id === reply.commentId))?.id;
      if (p) ev("reply-draft", { patch: p, commentId: reply.commentId, text: reply.text.slice(0, 2500) });
    }
  };
  const blocked = (summary: string, action = "The author is blocked") => {
    ev("item-state", { item, state: "blocked", detail: summary.slice(0, 300) });
    ev("needs-user", { key: `failed:${job.job}`, action, detail: summary.slice(0, 500), job: job.job, item });
  };
  // An agent may write a sha from memory, its start right and the rest made up: whatever author it is.
  const commits = (input.report as { commits?: string[] }).commits ?? [];
  const missing = input.commitExists ? commits.filter((c) => !input.commitExists!(job.cwd, c)) : [];
  if (missing.length) throw new InvalidReport(`${missing.join(", ")} ${missing.length === 1 ? "isn't a commit" : "aren't commits"} in ${job.cwd}: report each commit's sha exactly as \`git log --format=%H\` prints it.`);
  // Asked about a backout of several patches that couldn't be told apart, its author found the failure isn't its patch's:
  // it can land again with no try run of its own.
  if (job.purpose.reason === "backout" && (input.report as { state?: string }).state === "left as-is") {
    for (const p of Object.values(input.state.patches)) {
      const b = input.state.backouts[p.id];
      if (p.item === item && b?.culprit) ev("backout", { patch: p.id, at: b.at, reason: b.reason, culprit: false });
    }
  }
  switch (job.name) {
    case "investigate-and-fix": {
      const r = input.report as InvestigateReport;
      // A follow-up bug is for an issue found on the way, never a way to put off fixing the failure: only with its fix.
      if (r.followUpBugs?.length && r.state !== "fix verified locally") {
        throw new InvalidReport(`followUpBugs only come with your fix of this failure ("fix verified locally"), for issues unrelated to it: fix the failure, or drop them and say in \`summary\` what stops you.`);
      }
      // DEBUG commits go on top of the stack: without its fix there, its author says what the push carries (DEBUG commits
      // built on its fix, that alone, didn't apply, and the push waited on you).
      if (r.state === "needs a try repro" && r.tryRequest === undefined && !r.tryCommits?.length) {
        const unstacked = Object.values(input.state.patches).filter((p) => p.item === item && !droppedPatch(input.state, p) && !input.state.landedAt[p.id] && !Object.values(input.state.stacks).some((st) => st.order.includes(p.id)));
        if (unstacked.length) {
          throw new InvalidReport(
            `Your fix isn't in the stack (${unstacked.map((p) => p.sha.slice(0, 12)).join(", ")}), and your DEBUG commits go on top of the stack: list in \`tryCommits\` what the push carries, oldest first. Your DEBUG commits alone if they apply without your fix; if they build on it, your fix's commits they build on, then them.`,
          );
        }
      }
      // Its commits built on a patch of its own that it left out of them: that patch would leave the stack, and them
      // with nothing under them.
      const ownUnder = Object.values(input.state.patches).filter(
        (p) => p.item === item && !droppedPatch(input.state, p) && !r.commits.some((c) => p.sha.startsWith(c) || c.startsWith(p.sha.slice(0, 12))) && r.landsAfter?.some((l) => l.what.split(/\s/)[0].length >= 7 && p.sha.startsWith(l.what.split(/\s/)[0])),
      );
      if (r.state === "fix verified locally" && ownUnder.length) {
        const shas = ownUnder.map((p) => p.sha.slice(0, 12)).join(", ");
        throw new InvalidReport(
          `${shas} ${ownUnder.length === 1 ? "is a patch" : "are patches"} of your own fix, not another one's: leaving ${ownUnder.length === 1 ? "it" : "them"} out of \`commits\` drops ${ownUnder.length === 1 ? "it" : "them"} from the stack. List in \`commits\` every commit of your fix, oldest first, ${shas} included if you keep ${ownUnder.length === 1 ? "it" : "them"}, and take ${ownUnder.length === 1 ? "it" : "them"} out of \`landsAfter\`. Then end with the JSON report again.`,
        );
      }
      // Its latest report's follow-up bugs are the ones it suggests: an earlier run's (say, before its fix changed) go.
      for (const n of input.state.needsUser) {
        const from = n.key.startsWith("follow-up-bug:") && n.item === item ? input.state.jobs[n.key.split(":")[1]] : undefined;
        if (from?.name === "investigate-and-fix" && from.job !== job.job) ev("user-done", { key: n.key });
      }
      // Suggested again after your message (about it, say): what its author answered you goes with it.
      const answer = job.purpose.reason === "continue" && r.summary ? ` Its author answered you: ${r.summary}` : "";
      r.followUpBugs?.forEach(({ unrelatedBecause, ...draft }, i) =>
        ev("needs-user", { key: `follow-up-bug:${job.job}:${i}`, action: "File the follow-up bug its author suggests", detail: `${`${draft.summary} (${draft.product} :: ${draft.component}). Unrelated to this failure: ${unrelatedBecause}`.slice(0, 600)}${answer.slice(0, 800)}`, item, bugDraft: draft }),
      );
      // Its findings outside the request's scope: its latest report's replace an earlier one's.
      if (r.findings?.length || input.state.findings?.[item]?.list.length) ev("findings", { item, job: job.job, findings: r.findings ?? [] });
      // One failure's fix is on one bug: a commit added after its first one had a bug doesn't get a bug of its own, unless
      // its draft says why it's a fix of its own (separateBecause: you asked for it in a new bug, say). A first commit
      // that is to file replaces the one that had it (a fix redone elsewhere, on a bug of its own).
      const first = input.state.patches[patchAt(input.state, item, undefined, 0)];
      const names = (x: string, c: string | undefined) => c !== undefined && (c.startsWith(x) || x.startsWith(c.slice(0, 12)));
      // A draft naming none of its commits is an earlier report's, carried over: ignored like at import.
      if (first?.bug && !r.bugDrafts?.some((d) => d.commits.some((x) => names(x, r.commits[0]))) && r.bugDrafts?.some((d) => !d.separateBecause?.trim() && (d.commits.length === 0 || d.commits.some((x) => r.commits.some((c) => names(x, c)))))) {
        throw new InvalidReport(`Your first commit is on Bug ${first.bug}: the commits of this fix share it. Put \`Bug ${first.bug}\` in the message of every commit of yours that says Bug XXXXXXX and drop their bugDrafts; or, for commits that are a fix of their own (you were asked for them in a new bug, or they fix another issue), say why in their draft's \`separateBecause\`. Then end with the JSON report again.`);
      }
      // Its worktree moves onto a tree with that build compiled (next.ts, switchBuild), then it's resumed.
      replyDrafts(r.replies);
      if (r.state === "needs a build") {
        if (!r.build) throw new InvalidReport(`State "needs a build" says which build in \`build\`: "opt" or "debug".`);
        ev("item-state", { item, state: "investigating", detail: `moving to a worktree with a local ${r.build} build` });
        return;
      }
      if (r.state === "blocked") {
        blocked(r.summary);
        return;
      }
      // Its DEBUG commits wait for the folder's try repro push: only once the failing jobs' profiles were read.
      if (r.state === "needs a try repro" && !r.profiles?.length) {
        throw new InvalidReport(
          "A DEBUG push is only for what the failing jobs' profiles can't show. Read the profiles of the failing tasks first (their profile_<test>.json.gz artifacts, with profiler-cli), list each with what it shows in `profiles`, and change or drop your DEBUG commits accordingly. If they have no profile, one entry saying so and how you checked.",
        );
      }
      if (r.state === "needs a try repro" && !r.profileGap?.trim()) {
        throw new InvalidReport(
          "Say in `profileGap` what the failing jobs' profiles show, what exactly is missing from them, how you searched for it (profiler-cli, over every thread's markers, IPC payloads included), and why your commits get it: a DEBUG log, or a profiler marker added to the code when the data would help with other failures too.",
        );
      }
      if (r.state === "needs a try repro") {
        ev("item-state", { item, state: "waiting for a try repro", detail: r.summary.slice(0, 300) });
        return;
      }
      // Seen failing on try, with a fix that can't run here (another platform): a fix for the stack's try push to check.
      if (r.state === "not reproduced" && r.reproduction?.reproduced && r.reproduction.where === "on try" && r.commits.length) {
        throw new InvalidReport(`The failure reproduced on try and you committed a fix you can't run here: report it as "fix verified locally", your \`verification\` saying it wasn't run and what the stack's try push must check. "not reproduced" is for a failure nobody saw happen.`);
      }
      // A fix for a failure nobody reproduced goes on like any other: its critical review judges whether its evidence
      // makes it worth landing (or drops it), and its test plan says it wasn't reproduced. With nothing to change (a
      // victim of another failure, say), the item is closed with what its author found.
      const reported = r.state === "not reproduced" && r.commits.length > 0 ? "fix verified locally" : r.state === "not reproduced" ? "left as-is" : r.state;
      // Covered by a patch of the stack: that patch's row and test plan name this group's tests too.
      let coveredBy: PatchId | undefined;
      if (r.state === "left as-is" && r.coveredBy) {
        const sha = r.coveredBy;
        // By any sha it has had: its author's, before the stack rebased it, is the one other authors see.
        coveredBy = Object.values(input.state.patches).find((p) => p.item !== item && [p.sha, ...(input.state.patchShas[p.id] ?? [])].some((x) => x.startsWith(sha) || sha.startsWith(x.slice(0, 12))))?.id;
        if (!coveredBy) throw new InvalidReport(`coveredBy: ${sha} isn't a patch of the stack; name the stack's commit that fixes it (\`git log\` on its branch).`);
      }
      // Its patch on Phabricator and its commits kept: nothing to change (a try failure that isn't its own), so it waits for
      // review; "left as-is" closes a group whose fix is dropped.
      const submitted = Object.values(input.state.patches).some((p) => p.item === item && p.revision !== undefined);
      // "left as-is" after submission is an answer that changes nothing: commits it changed or dropped since are a new
      // version of its fix, which has to be checked and resubmitted.
      if (r.state === "left as-is" && submitted && r.commits.length > 0) {
        const stacked = new Set(Object.values(input.state.stacks).flatMap((st) => st.order));
        const own = Object.values(input.state.patches).filter((p) => p.item === item && stacked.has(p.id) && !droppedPatch(input.state, p));
        const known = (c: string) => own.some((p) => [p.sha, ...(input.state.patchShas[p.id] ?? [])].some((x) => x.startsWith(c.slice(0, 12)) || c.startsWith(x.slice(0, 12))));
        if (r.commits.some((c) => !known(c)) || r.commits.length < own.length) {
          throw new InvalidReport(`You changed or dropped commits of your fix since it was submitted: report "fix verified locally" with your commits now, so the new version is checked and goes to Phabricator ("left as-is" is an answer that changes nothing). A dropped commit is left out of \`commits\`; its revision gets abandoned. Then end with the JSON report again.`);
        }
      }
      // Not submitted yet, its commits all still the stack's (an answer to try failures that aren't its patch's): its fix
      // stays in the stack, as reviewed.
      const stacked = new Set(Object.values(input.state.stacks).flatMap((st) => st.order));
      const own = Object.values(input.state.patches).filter((p) => p.item === item && stacked.has(p.id) && !droppedPatch(input.state, p));
      const kept = own.length > 0 && r.commits.length === own.length && r.commits.every((c) => own.some((p) => [p.sha, ...(input.state.patchShas[p.id] ?? [])].some((x) => x.startsWith(c.slice(0, 12)) || c.startsWith(x.slice(0, 12)))));
      const state = reported === "left as-is" && submitted && r.commits.length > 0 ? "waiting for review" : reported === "left as-is" && !submitted && kept ? "reviewed" : reported;
      ev("item-state", { item, state, detail: r.summary.slice(0, 300), ...(coveredBy ? { coveredBy } : {}) });
      // Its latest report's question and refusal are the ones that stand: an earlier run's go.
      for (const n of input.state.needsUser) if (n.item === item && n.job !== job.job && (n.key.startsWith("question:") || n.key.startsWith("disagrees:"))) ev("user-done", { key: n.key, byFactory: true });
      // A refusal of what you told it, or its answer to what you asked it while it ran, waits for you.
      const gotYours = input.state.agentMessages.some((m) => m.job === job.job && m.delivered !== undefined && m.from === undefined);
      if (r.disagreement && (YOUR_MESSAGES.includes(job.purpose?.reason ?? "") || gotYours)) {
        ev("needs-user", { key: `disagrees:${job.job}`, action: YOUR_MESSAGES.includes(job.purpose?.reason ?? "") ? "Its author disagrees with you" : "Its author answers your message", detail: r.disagreement.slice(0, 1000), job: job.job, item });
      }
      // A decision it leaves to you: answered on its group's row, which resumes it.
      // Not one you already let its patch go ahead without answering.
      if (r.question && !(input.state.wentAhead?.[item] ?? []).some((q) => firstLine(q) === firstLine(r.question!))) ev("needs-user", { key: `question:${job.job}`, action: "Its author asks you", detail: r.question.slice(0, 1500), job: job.job, item });
      // What its commits land after goes on their patches once its import says which patch each commit is.
      return;
    }
    case "write-annotation-patches": {
      const r = input.report as WriteAnnotationPatchesReport;
      ev("item-state", { item, state: r.runIf || r.removal ? "fix verified locally" : r.keepSkips?.length ? "blocked" : "left as-is", detail: r.summary.slice(0, 300) });
      return;
    }
    case "address-review": {
      const r = input.report as AddressReviewReport;
      replyDrafts(r.replies, job.purpose.patch!);
      if (r.state === "blocked") {
        blocked(r.summary);
        return;
      }
      const patch = job.purpose.patch!;
      // A follow-up bug only for a reviewer who asked for one: never a way to put off what they asked to fix.
      const asked = new Set(job.purpose.comments ?? []);
      const unasked = (r.followUpBugs ?? []).filter((b) => !asked.has(b.commentId));
      if (unasked.length) throw new InvalidReport(`followUpBugs is only for a bug a reviewer's comment asks you to file, by that comment's id (${[...asked].join(", ")}); ${unasked.map((b) => b.commentId).join(", ")} isn't one. Fix what you were asked to fix, then end with the JSON report again.`);
      (r.followUpBugs ?? []).forEach(({ commentId, ...draft }, i) =>
        ev("needs-user", { key: `follow-up-bug:${job.job}:${i}`, action: "File the follow-up bug the reviewer asked for", detail: `${draft.summary} (${draft.product} :: ${draft.component}), for comment ${commentId}`.slice(0, 500), item, patch, bugDraft: draft }),
      );
    }
  }
}

function commentKinds(input: HandlerInput): Map<number, InlineComment["kind"]> {
  const kinds = new Map<number, InlineComment["kind"]>();
  for (const j of input.view.jobs) {
    if (j.purpose.what !== "classify-comments" || !succeeded(j)) continue;
    for (const c of (input.reportOf(j.job) as ClassifyReviewCommentsReport).comments) kinds.set(c.id, c.kind);
  }
  return kinds;
}

function toInline(c: PollResult["comments"][number], kind: InlineComment["kind"]): InlineComment {
  return {
    id: c.id,
    author: c.author,
    ...(c.app ? { app: c.app } : {}),
    ...(c.file ? { file: c.file } : {}),
    ...(c.line ? { line: c.line } : {}),
    ...(c.length ? { length: c.length } : {}),
    // Whole: a reviewer's comment often carries the code it suggests.
    text: c.text.slice(0, 20000),
    ...(c.suggestion ? { suggestion: c.suggestion.slice(0, 20000) } : {}),
    done: c.done,
    ...(kind ? { kind } : {}),
    ...(c.group ? { group: c.group, at: c.at } : {}),
    ...(c.submit ? { submit: c.submit } : {}),
    ...(c.replyTo !== undefined ? { replyTo: c.replyTo } : {}),
  };
}

// try.ts watch lines, read as they arrive. Idempotent: lines already reflected in the state
// produce nothing, so a restart can read the log from the start again.
export function handleWatchLines(s: RequestState, view: View, push: PushId, lines: unknown[]): EventInput[] {
  const events: EventInput[] = [];
  const ev = <T extends EventInput["type"]>(type: T, fields: Fields<T>) => events.push({ type, request: s.id, ...fields } as unknown as EventInput);
  const seen = new Set(view.tryFailures.filter((f) => f.push === push).map((f) => `${f.taskId}:${f.retryId}`));
  let pushed = s.pushes[push]?.rev !== undefined;
  let progress = s.pushes[push]?.progress;
  let finished = s.pushes[push]?.result !== undefined;
  for (const line of lines as WatchLine[]) {
    switch (line.type) {
      case "pushed":
        if (!pushed) ev("try-pushed", { push, rev: line.rev, url: line.url });
        pushed = true;
        break;
      case "job-failed": {
        const key = `${line.taskId}:${line.retryId}`;
        if (seen.has(key)) break;
        seen.add(key);
        ev("try-job-failed", { push, taskId: line.taskId, retryId: line.retryId, jobName: line.jobName, platform: line.platform, tier: line.tier, result: line.result });
        break;
      }
      case "progress":
        if (progress?.done === line.done && progress.total === line.total && progress.failures === line.failures && progress.tests?.done === line.tests?.done) break;
        progress = { done: line.done, total: line.total, failures: line.failures, ...(line.tests ? { tests: line.tests } : {}) };
        ev("try-progress", { push, ...progress });
        break;
      case "finished":
        if (!finished) ev("try-finished", { push, result: line.result, summary: line.summary.slice(0, 1000) });
        finished = true;
        break;
    }
  }
  return events;
}

// An agent's markdown with its line breaks escaped once too often (a literal \n): real ones, outside code spans.
export function literalNewlines(md: string): string {
  return md.replace(/(`+)[\s\S]*?\1|\\n/g, (m) => (m === "\\n" ? "\n" : m));
}

// Which of the item's patches each of its author's commits is: the one with its revision, else the one with its title
// (bug number and reviewers aside), else the one at its position that no other commit is; else a new one. So a commit
// dropped before others doesn't give theirs its patch, and its revision. A new one never takes an id another item's
// patch has (i-x's third patch and i-x-3's first are both p-x-3), nor a landed one's.
export function patchIdsFor(s: RequestState, item: ItemId, commits: Pick<ImportedCommit, "title" | "revision">[]): PatchId[] {
  const mine = Object.values(s.patches).filter((p) => p.item === item);
  const norm = (t: string) => t.replace(/^Bug\s+\S+\s*-\s*/i, "").replace(/,\s*r[=?].*$/, "").trim().toLowerCase();
  const taken = new Set<PatchId>(Object.values(s.patches).filter((p) => p.item !== item).map((p) => p.id));
  const ids: (PatchId | undefined)[] = commits.map((c) => {
    const byRevision = c.revision !== undefined ? mine.find((p) => p.revision === c.revision && !taken.has(p.id)) : undefined;
    const byTitle = mine.filter((p) => !taken.has(p.id) && norm(p.title) === norm(c.title));
    const m = byRevision ?? (byTitle.length === 1 ? byTitle[0] : undefined);
    if (m) taken.add(m.id);
    return m?.id;
  });
  // Nor, by position, a landed patch's: its commit can't change any more, so a commit in its place is a new fix.
  for (const p of mine) if (s.landedAt?.[p.id]) taken.add(p.id);
  for (let i = 0; i < ids.length; i++) {
    if (ids[i] !== undefined) continue;
    let n = i;
    while (taken.has(patchId(item, n))) n++;
    ids[i] = patchId(item, n);
    taken.add(ids[i]!);
  }
  return ids as PatchId[];
}
