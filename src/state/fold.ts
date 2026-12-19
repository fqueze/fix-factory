// Folds a request's events into its current state. Pure: no I/O, the input isn't mutated.
//
// Semantics worth knowing:
// - A patch event is the full current record of that patch: the latest one replaces
//   every patch field (deps, review and reply drafts are kept, they come from other events).
// - config-set replaces the whole config.
// - deps, review status and reply drafts may arrive before their patch event; they are
//   attached once the patch exists.
// - Events for an unknown push create it (a try-push request starts from an existing push).
//   Events for unknown items are ignored, as are unknown event types.
// - pushes keep creation order as long as push ids aren't integer-like strings
//   (JavaScript orders those keys first).
import { createHash } from "node:crypto";
import type { Dep, Event, InvestigateReport, ItemView, JobId, JobView, PatchId, PatchView, PushView, RefusedCommand, RequestState, TriageTryReport } from "../types.ts";

const MAX_REFUSED = 5;

type Review = NonNullable<PatchView["review"]>;

// What a question asks, to know it again: its first sentence ending in "?", else its first line, spaces collapsed.
export function firstLine(question: string): string {
  const line = question.trim().split("\n")[0];
  const asked = /^.*?\?(?=\s|$)/.exec(line)?.[0] ?? line;
  return asked.replace(/\s+/g, " ").trim();
}

// What a submit sent: the stack as it is, or its one patch (--single), which leaves the order and the stack's other
// patches as Phabricator has them, or its patches up to one (upTo), those above it left as Phabricator has them.
function submitSent(s: RequestState, stack: string, patch: PatchId | undefined, upTo: PatchId | undefined): void {
  const st = s.stacks[stack];
  const sent = patch !== undefined ? [patch] : upTo !== undefined ? st.order.slice(0, st.order.indexOf(upTo) + 1) : st.order;
  if (patch === undefined) st.submittedOrder = [...sent, ...(upTo !== undefined ? (st.submittedOrder ?? []).filter((id) => !sent.includes(id)) : [])];
  for (const id of sent) if (s.patches[id]?.revision !== undefined) s.patches[id].sentSha = s.patches[id].sha;
}

export function foldEvents(events: readonly Event[]): RequestState {
  if (events.length === 0) {
    throw new Error("foldEvents: no events");
  }
  const f = folder(events[0]);
  f.apply(events);
  return f.state();
}

// A fold that goes on: apply() the events appended since, state() whenever (a copy, sharing nothing with the fold).
// Its jobs (most of a big request's state) are copied once each, again only after an event of theirs: states share
// them, as they're never changed.
export function folder(first: Event): { apply(events: readonly Event[]): void; state(): RequestState } {
  const s: RequestState = {
    id: first.request,
    kind: "burndown",
    text: "",
    createdAt: first.t,
    updatedAt: first.t,
    step: "request",
    config: {},
    items: {},
    patches: {},
    stacks: {},
    pushes: {},
    patchSent: {},
    reopened: {},
    landedAt: {},
    backouts: {},
    tryNeeded: {},
    followUps: [],
    agentMessages: [],
    answers: {},
    wentAhead: {},
    patchShas: {},
    pushChanges: {},
    jobs: {},
    needsUser: [],
    recoveryPlans: [],
    handOffs: [],
    notes: [],
  };
  const deps = new Map<string, Dep[]>();
  const dropped = new Set<string>(); // "<patch> <needs>" of deps removed for good
  // A dep naming its target by any sha that patch's commit has had, or by its title, is on that patch: one per target.
  const targetOf = (needs: string): string => {
    if (s.patches[needs]) return needs;
    const all = Object.values(s.patches);
    const shas = needs.match(/\b[0-9a-f]{7,40}\b/g) ?? [];
    const bySha = shas.length ? all.find((x) => (s.patchShas[x.id] ?? [x.sha]).some((sha) => shas.some((h) => sha.startsWith(h)))) : undefined;
    // Its revision, the first one it names (one it's "required by" comes after).
    const revision = /\bD(\d{5,})\b/.exec(needs)?.[1];
    const byRevision = revision ? all.find((x) => x.revision === Number(revision)) : undefined;
    // A title long enough to say which patch it is.
    const byTitle = all.find((x) => {
      const t = x.title.replace(/^Bug (\d+|X+) - /i, "").replace(/,? r=.*$/, "");
      return t.length >= 20 && needs.includes(t);
    });
    return (bySha ?? byRevision ?? byTitle)?.id ?? needs;
  };
  const reviews = new Map<string, Review>();
  const replies = new Map<string, Map<number, { text: string; after?: number; t: string }>>();
  let refused: RefusedCommand[] = [];

  const push = (id: string): PushView => (s.pushes[id] ??= { id, purpose: "", command: [] });

  const jobCopies = new Map<JobId, JobView>();
  const apply = (events: readonly Event[]): void => {
    for (const e of events) {
      // The only events that change a job (job-started, job-finished, agent-report) name it.
      if ("job" in e && typeof e.job === "string") jobCopies.delete(e.job);
      switch (e.type) {
        case "request-created":
          s.id = e.request;
          s.kind = e.kind;
          s.text = e.text;
          if (e.title) s.title = e.title;
          // Without its trailing slash, as the items' folders are: its subfolders' items are in it.
          s.folder = e.folder?.replace(/\/+$/, "");
          s.rev = e.rev;
          s.fromCommand = e.command;
          s.createdAt = e.t;
          break;
        case "request-forwarded":
          s.forwardedTo = e.to;
          if (e.asNew) s.becameNew = true;
          break;
        case "request-titled":
          s.title = e.title;
          break;
        case "request-superseded":
          s.supersededBy = e.by;
          break;
        case "request-split":
          s.splitInto = e.into;
          if (e.moved) s.movedTo = e.moved;
          break;
        case "split-from":
          s.splitFrom = e.from;
          break;
        case "comment-sent": {
          // One per answering run (a later event for it corrects the earlier one), except those with ids: one per id.
          // Those from before ids get one from their run and text; their commit is the patch's then.
          const p = s.patches[e.patch];
          if (!p) break;
          const id = e.id ?? commentId(e.key, e.text);
          const same = (c: NonNullable<PatchView["yourComments"]>[number]) => (e.id === undefined ? c.key === e.key : c.id === e.id);
          p.yourComments = [
            ...(p.yourComments ?? []).filter((c) => !same(c)),
            { text: e.text, ...(e.quote ? { quote: e.quote } : {}), key: e.key, t: e.t, id, sha: e.sha ?? p.sha, ...(e.anchor ? { anchor: e.anchor } : {}), ...(e.lines ? { lines: e.lines } : {}) },
          ];
          break;
        }
        case "comment-response":
          if (s.patches[e.patch]) s.patches[e.patch].responses = { ...s.patches[e.patch].responses, [e.comment]: { response: e.response, ...(e.text !== undefined ? { text: e.text } : {}), ...(e.key ? { key: e.key } : {}), t: e.t } };
          break;
        case "patch-approved":
          if (s.patches[e.patch]) {
            s.patches[e.patch].approved = { sha: e.sha, fingerprint: e.fingerprint, t: e.t };
            s.patches[e.patch].approvals = [...(s.patches[e.patch].approvals ?? []), { sha: e.sha, t: e.t }];
          }
          break;
        case "author-queued":
          s.queuedAuthors = [...(s.queuedAuthors ?? []), { item: e.item, key: e.key, reason: e.reason, message: e.message, ...(e.plan ? { plan: e.plan } : {}) }];
          break;
        case "backout":
          s.backouts[e.patch] = { at: e.at, reason: e.reason, culprit: e.culprit };
          break;
        case "try-needed":
          s.tryNeeded[e.patch] = { why: e.why, ask: e.ask, job: e.job, at: e.t, ...(e.after ? { after: e.after } : {}), shas: [] };
          break;
        case "follow-up":
          s.followUps = [...(s.followUps ?? []), `${e.push} ${e.item}`];
          break;
        case "try-verified":
          if (s.tryNeeded[e.patch]) s.tryNeeded[e.patch].verified = true;
          break;
        case "backout-verified":
          if (s.backouts[e.patch]) s.backouts[e.patch].verified = true;
          break;
        case "verify-asked":
          s.verifyAsked = [...(s.verifyAsked ?? []), e.text];
          s.verifyAskedAt = [...(s.verifyAskedAt ?? []), e.t];
          break;
        case "debug-push-asked":
          s.debugPushAsked = { item: e.item, t: e.t };
          break;
        case "item-asked":
          s.askedItems = [...(s.askedItems ?? []), { title: e.title, task: e.task, tests: e.tests, reason: e.reason, t: e.t }];
          break;
        case "findings": {
          // One its author reports again (same title, in a later report) is still where you sent, dropped or filed it.
          const before = s.findings?.[e.item];
          e.findings.forEach((f, n) => {
            const m = before?.list.findIndex((g) => g.title === f.title) ?? -1;
            if (m < 0) return;
            const [from, to] = [`${before!.job}:${m}`, `${e.job}:${n}`];
            if (s.findingsSent?.[from]) s.findingsSent = { ...s.findingsSent, [to]: s.findingsSent[from] };
            if (s.findingsDropped?.includes(from)) s.findingsDropped = [...s.findingsDropped, to];
            if (s.findingsFiled?.[from] !== undefined) s.findingsFiled = { ...s.findingsFiled, [to]: s.findingsFiled[from] };
          });
          s.findings = { ...s.findings, [e.item]: { job: e.job, list: e.findings } };
          break;
        }
        case "finding-dropped":
          s.findingsDropped = [...(s.findingsDropped ?? []), e.key];
          break;
        case "finding-filed":
          s.findingsFiled = { ...s.findingsFiled, [e.key]: e.bug };
          break;
        case "findings-sent":
          s.findingsSent = { ...s.findingsSent, ...Object.fromEntries(e.keys.map((k) => [k, e.to])) };
          break;
        case "tests-asked":
          s.askedTests = [...new Set([...(s.askedTests ?? []), ...e.tests])];
          if (e.reason) s.askedTestsWhy = { ...s.askedTestsWhy, ...Object.fromEntries(e.tests.map((t) => [t, e.reason!])) };
          s.askedTestsAt = e.t;
          s.askedTestsWhen = { ...s.askedTestsWhen, ...Object.fromEntries(e.tests.map((t) => [t, e.t])) };
          break;
        case "meta-draft-asked":
          s.metaDraftAsked = true;
          break;
        case "groups-moved":
          s.movedTo = { ...s.movedTo, ...Object.fromEntries(e.items.map((i) => [i, e.to])) };
          break;
        case "request-routed":
          s.kind = e.kind;
          s.folder = e.folder?.replace(/\/+$/, "");
          s.rev = e.rev;
          break;
        case "config-set":
          s.config = e.config;
          break;
        case "step":
          s.step = e.step;
          if (e.step === "done") s.finishedAt = e.t;
          break;
        case "item-patches": {
          const item = s.items[e.item];
          if (item) {
            item.patchIds = { ...item.patchIds, [e.job]: e.patches };
            item.latestPatchIds = e.patches;
          }
          break;
        }
        case "item-created": {
          const existing = s.items[e.item];
          if (existing) {
            existing.folder = e.folder;
            existing.group = e.group;
          } else {
            s.items[e.item] = { id: e.item, folder: e.folder, group: e.group, state: "not started", jobs: [], createdAt: e.t };
          }
          break;
        }
        case "item-group":
          if (s.items[e.item]) s.items[e.item].group = e.group;
          break;
        case "agent-message":
          s.agentMessages.push({ msg: e.msg, ...(e.item !== undefined ? { item: e.item } : {}), job: e.job, session: e.session, text: e.text, ...(e.from ? { from: e.from } : {}), t: e.t });
          break;
        case "author-told": {
          const item = s.items[e.item];
          if (item) item.told = [...(item.told ?? []), { text: e.text, key: e.key, t: e.t }];
          break;
        }
        case "agent-message-delivered": {
          const m = s.agentMessages.find((x) => x.msg === e.msg);
          if (m) m.delivered = e.at;
          break;
        }
        case "item-removed":
          delete s.items[e.item];
          break;
        case "item-state": {
          const item = s.items[e.item];
          if (!item) continue;
          item.state = e.state;
          item.stateAt = e.t;
          // Back to the start with a reason: you redoing it, what its next runs follow.
          if (e.state === "not started" && e.detail) item.redoneBecause = e.detail;
          if (e.coveredBy === undefined) delete item.coveredBy;
          else item.coveredBy = e.coveredBy;
          if (e.detail === undefined) {
            delete item.detail;
          } else {
            item.detail = e.detail;
          }
          break;
        }
        case "job-started": {
          s.jobs[e.job] = {
            job: e.job,
            item: e.item,
            kind: e.kind,
            name: e.name,
            cmd: e.cmd,
            cwd: e.cwd,
            pid: e.pid,
            pidStartTime: e.pidStartTime,
            startedAt: e.t,
            model: e.model,
            sessionId: e.sessionId,
            purpose: e.purpose,
          };
          const item = e.item === undefined ? undefined : s.items[e.item];
          if (item && !item.jobs.includes(e.job)) {
            item.jobs.push(e.job);
          }
          break;
        }
        case "job-finished": {
          const job = s.jobs[e.job];
          if (!job) continue;
          job.endedAt = e.t;
          job.exitCode = e.exitCode;
          job.durationMs = e.durationMs;
          job.costUsd = e.costUsd;
          job.error = e.error;
          if (e.machProfiles) job.machProfiles = e.machProfiles;
          break;
        }
        case "agent-report": {
          const job = s.jobs[e.job];
          const outcome = outcomeOf(e.report);
          if (job && outcome) job.outcome = outcome;
          const r = e.report as { summary?: unknown; disagreement?: unknown; answer?: unknown } | null;
          const said =
            typeof r?.disagreement === "string" ? `Disagrees with ${disagreesWith(job?.purpose?.reason)}: ${r.disagreement}` : typeof r?.answer === "string" ? r.answer : typeof r?.summary === "string" ? r.summary : undefined;
          if (job && said) job.said = said;
          // A push's failures as triage saw them; a later run of the same cell replaces the earlier verdict.
          if (e.prompt === "triage-try" && job?.purpose?.push !== undefined && s.pushes[job.purpose.push]) {
            const p = s.pushes[job.purpose.push];
            const cells = (e.report as TriageTryReport).cells;
            const at = (c: TriageTryReport["cells"][number]) => `${c.test ?? c.taskId}\n${c.config}`;
            p.analysis = [...(p.analysis ?? []).filter((c) => !cells.some((n) => at(n) === at(c))), ...cells];
          }
          const itemId = e.item ?? job?.item;
          const item: ItemView | undefined = itemId === undefined ? undefined : s.items[itemId];
          if (!item) {
            if (!job) continue;
            break;
          }
          item.lastReport = { prompt: e.prompt, report: e.report, job: e.job };
          // How its fix was found and shown: an answer about another failure (one a push or a backout sent it) doesn't
          // replace that.
          const inv = e.report as InvestigateReport;
          const answer = job?.purpose?.reason === "try" || job?.purpose?.reason === "backout";
          if (e.prompt === "investigate-and-fix" && (!item.investigation || (!answer && (inv.state === "fix verified locally" || item.investigation.state !== "fix verified locally"))))
            item.investigation = inv;
          // Its fix's commits: a patch beyond them is one its author dropped (or squashed away).
          const fix = e.report as { state?: string; commits?: string[] };
          if ((e.prompt === "investigate-and-fix" && fix.state === "fix verified locally") || e.prompt === "address-review") item.commitCount = fix.commits?.length;
          break;
        }
        case "patch": {
          // When its revision first showed up: what its author changes after that has to be resubmitted.
          const before = s.patches[e.patch];
          if (!(s.patchShas[e.patch] ?? []).includes(e.sha)) s.patchShas[e.patch] = [...(s.patchShas[e.patch] ?? []), e.sha];
          // A push carrying one of these has the fix.
          if (s.tryNeeded[e.patch] && !s.tryNeeded[e.patch].verified && !s.tryNeeded[e.patch].shas.includes(e.sha)) s.tryNeeded[e.patch].shas.push(e.sha);
          const submittedAt = e.revision === undefined ? undefined : before?.revision !== undefined ? before.submittedAt : e.t;
          // The commit Phabricator has: the one its revision showed up on, then what you copied the moz-phab command for.
          const sentSha = e.revision === undefined ? undefined : before?.revision !== undefined ? before.sentSha : e.sha;
          if (sentSha !== undefined && before?.sentSha !== sentSha) s.patchSent[e.patch] = [...(s.patchSent[e.patch] ?? []), { sha: sentSha, t: e.t }];
          s.patches[e.patch] = {
            id: e.patch,
            item: e.item,
            sha: e.sha,
            worktree: e.worktree,
            title: e.title,
            bug: e.bug,
            ...(e.bugFromYou ? { bugFromYou: true } : {}),
            ...(e.bugFromYou && e.bugsReplaced?.length ? { bugsReplaced: e.bugsReplaced } : {}),
            bugDraft: e.bugDraft,
            revision: e.revision,
            effort: e.effort,
            testOnly: e.testOnly,
            interdiffFile: e.interdiffFile,
            // Kept while its sha is; a new sha has it only when its event says so.
            ...((e.sha === before?.sha ? before.diffSha : e.diffSha) ? { diffSha: e.sha === before?.sha ? before!.diffSha : e.diffSha } : {}),
            ...(submittedAt ? { submittedAt } : {}),
            ...(sentSha ? { sentSha } : {}),
            // Its commit's earlier shas (before rebases and rewrites): what agents may still call it by.
            pastShas: before && before.sha !== e.sha ? [...(before.pastShas ?? []), before.sha] : before?.pastShas,
            shaAt: before?.sha === e.sha && before.shaAt !== undefined ? before.shaAt : e.t,
            deps: [],
            replyDrafts: [],
            // Your comments, with the runs answering them, outlive its commits.
            ...(before?.yourComments ? { yourComments: before.yourComments } : {}),
            ...(before?.responses ? { responses: before.responses } : {}),
            ...(before?.approved ? { approved: before.approved } : {}),
            ...(before?.approvals ? { approvals: before.approvals } : {}),
            ...(before?.testPlan ? { testPlan: before.testPlan } : {}),
            ...(before?.testPlanSent ? { testPlanSent: before.testPlanSent } : {}),
          };
          break;
        }
        case "push-changes":
          s.pushChanges[e.stack] = { since: e.since, changes: e.changes, removed: e.removed };
          break;
        case "try-context": {
          const p = push(e.push);
          if (e.since !== undefined) p.since = e.since;
          if (e.regressions !== undefined) p.regressions = e.regressions;
          if (e.scope !== undefined) p.scope = e.scope;
          if (e.revises !== undefined) p.revises = e.revises;
          break;
        }
        case "test-plan":
          // Phabricator doesn't render code in link text: [`foo.js`](url) becomes [foo.js](url), earlier plans included.
          if (s.patches[e.patch]) s.patches[e.patch].testPlan = e.text.replace(/\[`([^`\]]+)`\]\(/g, "[$1](");
          break;
        case "reviewer-set":
          if (s.patches[e.patch]) s.patches[e.patch].reviewerFromYou = e.reviewer;
          break;
        case "hand-off":
          s.handOffs.push({ job: e.job, items: e.items, text: e.text, t: e.t });
          break;
        case "test-plan-sent":
          if (s.patches[e.patch]) s.patches[e.patch].testPlanSent = { revision: e.revision, text: e.text, t: e.t };
          break;
        case "dep": {
          if (e.dep.source === "agent" && dropped.has(`${e.dep.patch} ${targetOf(e.dep.needs)}`)) break;
          const list = (deps.get(e.dep.patch) ?? []).filter((d) => d.needs !== e.dep.needs);
          list.push(e.dep);
          deps.set(e.dep.patch, list);
          // An order you asked for replaces the one you asked for before.
          if (e.dep.source === "user" && deps.has(e.dep.needs)) deps.set(e.dep.needs, deps.get(e.dep.needs)!.filter((d) => !(d.source === "user" && targetOf(d.needs) === e.dep.patch)));
          break;
        }
        case "dep-removed": {
          // By the patch each names: a dep its author reported by a sha and title is on the patch the removal names.
          const removed = targetOf(e.needs);
          if (e.final) dropped.add(`${e.patch} ${removed}`);
          const list = deps.get(e.patch);
          if (!list) continue;
          deps.set(
            e.patch,
            list.filter((d) => targetOf(d.needs) !== removed),
          );
          break;
        }
        case "stack-dropped":
          delete s.stacks[e.stack];
          break;
        case "stack":
          s.stacks[e.stack] = {
            id: e.stack,
            folder: e.folder.replace(/\/+$/, ""),
            branch: e.branch,
            worktree: e.worktree,
            base: e.base,
            order: e.order,
            summary: e.summary,
            submitCopied: s.stacks[e.stack]?.submitCopied,
            submittedOrder: s.stacks[e.stack]?.submittedOrder,
          };
          break;
        case "poll-requested":
          s.pollRequested = e.t;
          break;
        case "submit-copied":
          if (s.stacks[e.stack]) {
            s.stacks[e.stack].submitCopied = e.t;
            if (!e.running) submitSent(s, e.stack, e.patch, e.upTo);
          }
          break;
        case "submit-sent":
          if (s.stacks[e.stack]) submitSent(s, e.stack, e.patch, e.upTo);
          break;
        case "try-planned": {
          const p = push(e.push);
          p.plannedAt ??= e.t;
          p.purpose = e.purpose;
          if (e.title) p.title = e.title;
          p.command = e.command;
          p.taskCount = e.taskCount;
          break;
        }
        case "try-declined":
          // Declining one push used to decline the rest of its plan "along with" it, even those you had approved: those
          // still count as approved.
          if (e.text.startsWith("along with ") && !s.needsUser.some((n) => n.key === `approve-push:${e.push}`)) break;
          push(e.push).declined = e.text;
          if (e.replan) push(e.push).replan = true;
          // Those taken down "along with" another were the factory's doing too, and its withdrawals from before "by".
          if (e.by === "factory" || /^(along with |not needed anymore)/.test(e.text)) push(e.push).withdrawn = true;
          s.needsUser = s.needsUser.filter((n) => n.key !== `approve-push:${e.push}`);
          break;
        case "try-pushed": {
          const p = push(e.push);
          // Numbered in the order they went out, whatever they're for (not the request's initial push).
          if (e.push !== "initial") p.number ??= Object.values(s.pushes).filter((q) => q.number !== undefined).length + 1;
          p.rev = e.rev;
          p.url = e.url;
          break;
        }
        case "try-progress":
          push(e.push).progress = { done: e.done, total: e.total, failures: e.failures, ...(e.tests ? { tests: e.tests } : {}) };
          break;
        case "try-tests": {
          const p = push(e.push);
          p.failing = e.failing;
          p.failingRun = e.run;
          break;
        }
        case "try-finished": {
          const p = push(e.push);
          p.result = e.result;
          p.summary = e.summary;
          break;
        }
        case "review-status":
          if (reviews.get(e.patch)?.status === "published" && e.status !== "published") s.reopened[e.patch] = e.t;
          if (e.status === "published") s.landedAt[e.patch] ??= e.t;
          else delete s.landedAt[e.patch];
          // A reopen no poll saw coming (it landed and was backed out between two polls): Phabricator's own time for it.
          // One already recorded at the poll that saw it is later than Phabricator's.
          if (e.reopenedAt && e.status !== "published" && !(s.reopened[e.patch] && s.reopened[e.patch] >= e.reopenedAt)) s.reopened[e.patch] = e.reopenedAt;
          reviews.set(e.patch, {
            revision: e.revision,
            status: e.status,
            reviewers: e.reviewers,
            comments: e.comments,
            ...(e.diff ? { diff: e.diff } : {}),
            ...(e.author ? { author: e.author } : {}),
            ...(e.parent ? { parent: e.parent } : {}),
          });
          if (e.diff?.commit && s.patchSent[e.patch]?.at(-1)?.sha !== e.diff.commit) s.patchSent[e.patch] = [...(s.patchSent[e.patch] ?? []), { sha: e.diff.commit, t: e.diff.created }];
          break;
        case "reply-draft": {
          const m = replies.get(e.patch) ?? new Map<number, { text: string; after?: number; t: string }>();
          // Drafted once you'd replied on its line (its author asked to change its reply, say): only a later reply posts it.
          const review = reviews.get(e.patch);
          const c = review?.comments.find((x) => x.id === e.commentId);
          const after = c ? Math.max(0, ...review!.comments.filter((x) => x.author === review!.author && x.id > c.id && x.file === c.file && x.line === c.line).map((x) => x.id)) : 0;
          m.set(e.commentId, { text: e.text, ...(after ? { after } : {}), t: e.t });
          replies.set(e.patch, m);
          break;
        }
        case "needs-user": {
          const open = s.needsUser.find((n) => n.key === e.key);
          const n = { key: e.key, action: e.action, detail: e.detail, item: e.item, patch: e.patch, push: e.push, stack: e.stack, job: e.job, ...(e.bugDraft ? { bugDraft: e.bugDraft } : {}) };
          if (open) {
            // Re-raising keeps the original since: it measures how long you've been needed.
            Object.assign(open, n);
          } else {
            s.needsUser.push({ ...n, since: e.t });
          }
          break;
        }
        case "meta-bug":
          s.metaBug = { bug: e.bug, draft: e.draft };
          break;
        case "user-done": {
          // Copying the reorg command: Phabricator gets the stack's order. A reorg flag the factory clears doesn't.
          // Only a copy of the reorg command: other answers to a land ⚑ (the factory's, earlier ones) say nothing of the order.
          const reorg = e.reorg ? /^land:([^:]+):/.exec(e.key)?.[1] : undefined;
          if (reorg && s.stacks[reorg]) s.stacks[reorg].submittedOrder = [...s.stacks[reorg].order];
          // A question you dismissed: its patch goes ahead, and the same question from a later run of its author isn't asked again.
          const asked = e.dismissed && e.key.startsWith("question:") ? s.needsUser.find((n) => n.key === e.key) : undefined;
          if (asked?.item) s.wentAhead[asked.item] = [...(s.wentAhead[asked.item] ?? []), asked.detail];
          s.needsUser = s.needsUser.filter((n) => n.key !== e.key);
          refused = refused.filter((x) => x.key !== e.key);
          if (e.text !== undefined) s.answers[e.key] = e.text;
          break;
        }
        case "command-executed":
          if (e.ok) {
            refused = refused.filter((x) => e.cmd === undefined || x.cmd !== e.cmd || x.item !== e.item || x.job !== e.job);
          } else {
            refused = [...refused, { key: `refused:${e.command}`, command: e.command, cmd: e.cmd, item: e.item, job: e.job, detail: e.detail, t: e.t }].slice(-MAX_REFUSED);
          }
          break;
        case "recovery-plan":
          // Splits planned on 2026-10-28 listed each part's groups, and said why in their reason, a line per group.
          const legacy = (c: { parts: object[]; reason: string }) => {
            const why = new Map(
              c.reason
                .split("\n")
                .map((l) => /^(i-[^:\s]+): (.*)$/.exec(l))
                .filter((m) => m !== null)
                .map((m) => [m[1], m[2]]),
            );
            const parts = (c.parts as { title: string; items: string[] }[]).map((p) => ({ title: p.title, groups: p.items.map((item) => ({ item, why: why.get(item) ?? "" })) }));
            return { cmd: "split-request" as const, parts, reason: "" };
          };
          const plan = e.plan.map((c) => (c.cmd === "split-request" && c.parts.some((p) => "items" in p) ? legacy(c) : c));
          s.recoveryPlans.push({ job: e.job, text: e.text, ...(e.answer ? { answer: e.answer } : {}), plan, cannotDo: e.cannotDo, questions: e.questions, t: e.t });
          break;
        case "note":
          // Review nits and answers to you used to be notes; they are in their job's report.
          if (/^(Review nits|Stack review nits|Its author answered you)\b/.test(e.text)) continue;
          s.notes.push({ t: e.t, text: e.text });
          break;
        default:
          continue;
      }
      s.updatedAt = e.t;
    }
  };

  // What the events say all together, computed again each time from what apply() gathered.
  const state = (): RequestState => {
    // The order you asked for (land-before) stands over any dep saying the reverse: a textual one only says where the
    // stack's commits were built, on the order it had.
    const yours = new Set([...deps.values()].flat().filter((d) => d.source === "user" && d.kind === "hard").map((d) => `${d.patch} ${targetOf(d.needs)}`));
    for (const p of Object.values(s.patches)) {
      const resolved = new Map<string, Dep>();
      for (const d of deps.get(p.id) ?? []) {
        const needs = targetOf(d.needs);
        if (needs !== p.id && (d.source === "user" || !yours.has(`${needs} ${p.id}`))) resolved.set(needs, { ...d, needs, reported: d.needs });
      }
      p.deps = [...resolved.values()];
      const review = reviews.get(p.id);
      if (review) {
        p.review = review;
      }
      // A redraft counts as one only from its author's latest answer: earlier ones you didn't post again are moot.
      const drafts = [...(replies.get(p.id) ?? [])];
      const latest = drafts.reduce((t, [, d]) => (d.t > t ? d.t : t), "");
      p.replyDrafts = drafts.map(([commentId, { text, after, t }]) => ({ commentId, text, ...(after && t === latest ? { after } : {}) }));
    }
    s.refused = refused;
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(s)) {
      if (v === undefined) continue;
      if (k !== "jobs") {
        copy[k] = stripUndefined(v);
        continue;
      }
      const jobs: Record<JobId, JobView> = {};
      for (const [id, job] of Object.entries(s.jobs)) {
        let c = jobCopies.get(id);
        if (!c) jobCopies.set(id, (c = stripUndefined(job)));
        jobs[id] = c;
      }
      copy.jobs = jobs;
    }
    return copy as unknown as RequestState;
  };
  return { apply, state };
}

// Deep-copies the state, so it shares no objects with the input events (the fold
// above assigns event objects and arrays directly), and drops undefined optional
// fields, which would otherwise make deepEqual comparisons and JSON round trips disagree.
function stripUndefined<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i++) out[i] = stripUndefined(value[i]);
    return out as T;
  }
  const out: Record<string, unknown> = {};
  for (const k in value) {
    const v = (value as Record<string, unknown>)[k];
    if (v !== undefined) out[k] = typeof v === "object" ? stripUndefined(v) : v;
  }
  return out as T;
}

// The id of a comment from before comment ids: the same for every fold of the same event.
export function commentId(key: string, text: string): string {
  return `c-${createHash("sha256").update(`${key}\n${text}`).digest("hex").slice(0, 12)}`;
}

// What an agent concluded, on one line: its state or verdict, and its summary.
function outcomeOf(report: unknown): string | undefined {
  if (report === null || typeof report !== "object") return undefined;
  const r = report as Record<string, unknown>;
  const head = [r.state, r.status, r.verdict].find((x) => typeof x === "string") as string | undefined;
  const count = (severity: string) => (Array.isArray(r.findings) ? r.findings.filter((f) => (f as { severity?: string }).severity === severity).length : 0);
  const findings = [count("must-fix") && `${count("must-fix")} must-fix`, count("nit") && `${count("nit")} ${count("nit") === 1 ? "nit" : "nits"}`].filter(Boolean).join(", ");
  const text =
    typeof r.disagreement === "string"
      ? `disagrees with you: ${r.disagreement}`
      : typeof r.summary === "string"
        ? r.summary
        : typeof r.answer === "string"
          ? r.answer
          : typeof r.reason === "string"
            ? r.reason
            : findings || undefined;
  const out = [head, text].filter(Boolean).join(": ");
  return out ? out.slice(0, 300) : undefined;
}

// Whom an author's disagreement answers, from what its run was resumed with.
function disagreesWith(reason: string | undefined): string {
  switch (reason) {
    case "try":
      return "the try push's triage";
    case "review":
    case "nits":
      return "the critical reviewer";
    case "lint":
      return "the lint";
    case "same test":
      return "the other item's author";
    default:
      return "you";
  }
}
