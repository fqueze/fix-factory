// What a ⚑ asks of you and the controls that answer it, as data: what each button sends and says, what a box is for.
// The page renders them (html/flags.ts); every ⚑ has a way out.
import type { BugDraft, ItemView, JobView, NeedsUser, PatchView, PlannedCommand, PushView, RequestState, ReviewPatchReport, StackView } from "../../types.ts";
import { reviewStatus, unapproved } from "../../state/approval.ts";
import { canDismiss, canRetry, disowned, reviewLimitFlag, unreachable } from "../../state/flags.ts";
import { actionKind, bugDraftData, COMMAND_LABELS, enterBugUrl, groupLabel, isDropped, isLanded, jobLabel, jobNoun, jobsOf, metaBugUrl, scoped, plural, pushName, refusedOf, stackOfPatch, submitChecks, type ActionKind } from "./common.ts";
import { approveOf, type Approve } from "./pushes.ts";
import type { ModelEnv } from "./env.ts";
import { DONE, itemStatus, retryable } from "./progress.ts";
import { liveStacks } from "./test-plans.ts";

// ---------------------------------------------------------------------------------------------------------------
// Controls

// A moz-phab button (run here, or ⧉ copied): its command, what the page posts to run it, why it can't run yet.
export interface MozPhab {
  id: string; // its hidden textarea's, for ⧉
  label: string;
  command: string;
  run: Record<string, unknown>; // POST /api/mozphab's body
  disabled?: string;
}

// The checks a stack fails, then its moz-phab submit.
export interface SubmitControls {
  failing: string[];
  mozphab: MozPhab;
}

export type Control =
  | { t: "cmd"; cmd: Record<string, unknown>; label: string; primary?: true; tip?: string } // a button sending cmd (with the request)
  | { t: "continue"; item: string } // the box to tell its author what to do
  | { t: "hand-back"; item: string } // Close
  | { t: "approve"; approve: Approve }
  | { t: "take-it"; item: string } // Fix it anyway, Leave it to them, or a message
  | { t: "reviewer"; patch: string }
  | { t: "link"; href: string; label: string; draft?: string } // a button opening a page (draft: a bug to file, for bug-watch.js)
  | { t: "bug-box"; patch: string }
  | { t: "follow-up"; item: string; key: string }
  | { t: "stack-review"; request: string; stack: string; primary?: true }
  | { t: "mozphab"; m: MozPhab }
  | { t: "mozphab-entry"; m: MozPhab; why?: string } // in a ⋯ menu, with why it can't run
  | { t: "submit"; s: SubmitControls }
  | { t: "terminal"; id: string; command: string }
  | { t: "sub"; text: string };

// ---------------------------------------------------------------------------------------------------------------
// Flags

// A failed script's or build's job: its log and its build's profile, a click away.
export interface JobRef {
  job: string;
  name: string;
  kind: JobView["kind"];
  profiles?: number;
}

export interface Flag {
  key: string;
  kind: ActionKind;
  title: string; // what it's about, with its item's name
  text: string; // what it's about, plain job names
  action: string; // as raised
  detail?: string;
  copy?: string; // ⧉: what it says and its ids, to paste to whoever looks into it (none for what it asks you to do)
  copyText?: string; // the same, said with text
  log?: JobRef;
  controls: Control[] | null;
  talks: boolean; // its controls have the box to talk to its author
  why?: { text: string; tests: string[]; item?: string }; // its detail, under its title
  plan?: Plan; // a recovery ⚑: what you said, and what was planned of it
}

// A command the orchestrator refused, until you dismiss it or the same kind of command succeeds.
export interface Refused {
  key: string;
  title: string;
  copy: string;
  detail?: string;
}

// The last check of Phabricator, when it failed.
export interface PhabRefused {
  unreachable: boolean;
  at: string;
  error: string;
  rateLimited: boolean;
}

// What a request's line says under its name: the ⚑s about no item, push or patch, refused commands.
export interface RequestActions {
  phab?: PhabRefused;
  flags: Flag[];
  refused: Refused[];
}

// When Phabricator was last read: a request's ⋯ menu.
export interface PhabCheck {
  checking: boolean;
  last?: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Recovery plans

export type PlannedLabel = { t: "text"; text: string } | { t: "config"; config: string } | { t: "shell"; cwd: string; command: string };

export interface PlannedStep {
  command: PlannedCommand;
  label: PlannedLabel;
  short: PlannedLabel; // without the text it hands an agent
  parts?: { title: string; groups: { name: string; why: string }[] }[]; // a split's
  instructions?: string;
}

export interface Plan {
  job: string;
  text: string;
  t: string;
  answer?: string;
  steps: PlannedStep[];
  questions: string[];
  cannotDo: string[];
}

// ---------------------------------------------------------------------------------------------------------------
// An item's question

export type FlagAsk =
  | { t: "review-limit"; findings: string[] }
  | { t: "stopped"; noun?: string }
  | { t: "failed-script"; log?: JobRef }
  | { t: "untaken" }
  | { t: "author-stopped"; names: string[]; many: boolean }
  | { t: "author-nofix" }
  | { t: "failed"; noun: string }
  | { t: "question" }
  | { t: "disagrees" }
  | { t: "disowned"; failures: { line: string; own?: string }[]; answer: string }
  | { t: "take-it" }
  | { t: "detail" };

// What an item's sentence asks you: a ⚑'s question with its detail, or a stalled item's way out.
export type Ask = { t: "flag"; ask: FlagAsk; detail: string } | { t: "stalled"; text: string };

export interface Sentence {
  cls: string;
  controls: Control[] | null;
  ask?: Ask;
  talks?: boolean;
}

// What an item needing you asks, in sight on its row: its first ⚑ (or its stall) with its controls, then its others.
export interface AskBlock {
  item: string;
  tests: string[];
  first: { ask: Ask; view?: { commits: number; take: boolean }; copy?: string; controls: Control[] | null };
  more: { key: string; text: string; ask: Ask; copy?: string; controls: Control[] | null }[];
}

// ---------------------------------------------------------------------------------------------------------------
// The state helpers they're made of

// ⚑s asking you to do something the factory expected of you, not saying something went wrong.
const ASKS: ActionKind[] = ["approve-push", "take-it", "file-bug", "follow-up-bug", "meta-bug", "approve", "submit", "resubmit", "reply", "reopen-bug", "land", "reviewers"];

// The group a ⚑ is about: its item, or its job's.
export function flagItemOf(r: RequestState, n: NeedsUser): string | undefined {
  const item = n.item ?? (n.job === undefined ? undefined : r.jobs[n.job]?.item);
  return item !== undefined && item in r.items ? item : undefined;
}

// Where a ⚑ about no group is asked instead of at the top: on its patch's row (resubmit, reply), or on its stack (reorg).
export function flagPlaceOf(r: RequestState, n: NeedsUser): { patch: string } | { stack: string } | undefined {
  // Shown: a stack with a patch not landed yet, and such a patch's row.
  const live = (pid: string) => r.patches[pid] !== undefined && !isLanded(r, r.patches[pid]);
  if (n.patch !== undefined && live(n.patch) && Object.values(r.stacks).some((st) => st.order.includes(n.patch!))) return { patch: n.patch };
  // A request with one stack shows its stack's ⚑s at the top with the others: it has no stack header. But a reorg is
  // run before landing: under the stack's bottom patch, the first to land, right above what landed.
  const stacks = Object.values(r.stacks).filter((st) => st.order.some(live));
  if (n.patch === undefined && n.stack !== undefined && (stacks.length > 1 || actionKind(n, r) === "land") && r.stacks[n.stack]?.order.some(live)) return { stack: n.stack };
  return undefined;
}

// What a ⚑ is about, with plain job names ("fetch test artifacts failed twice", not the tool's name).
export function flagText(r: RequestState, n: NeedsUser): string {
  const job = n.job === undefined ? undefined : r.jobs[n.job];
  if (n.item !== undefined && reviewLimitFlag(r, n.item) === n) {
    return "critical reviews didn't pass";
  }
  if (!job) {
    return n.push === undefined ? n.action : n.action.replace(`try push ${n.push}`, pushName(r, n.push)).replace(n.push, pushName(r, n.push));
  }
  if (actionKind(n, r) === "stopped") {
    return `${jobNoun(job.name)} stopped by you`;
  }
  return n.action.includes(job.name) ? n.action.replace(job.name, jobNoun(job.name)) : n.action;
}

// A stopped job by its label rather than its tool or prompt name.
function flagTitle(r: RequestState, n: NeedsUser): string {
  const text = flagText(r, n);
  const item = n.item ?? (n.job === undefined ? undefined : r.jobs[n.job]?.item);
  return item !== undefined && item in r.items ? `${groupLabel(r, r.items[item])}: ${text}` : text.charAt(0).toUpperCase() + text.slice(1);
}

// ⧉'s text: what a ⚑ saying something went wrong says, and what it's about by id. Without a key: what an item's row
// asks of you on its own (it stalled), not a ⚑.
export function flagCopy(r: RequestState, n: Partial<Pick<NeedsUser, "item" | "patch" | "stack" | "job" | "detail" | "push" | "key">> & { action: string }): string | undefined {
  if (n.key !== undefined && !n.key.startsWith("refused:") && ASKS.includes(actionKind(n as NeedsUser, r))) return undefined;
  const item = n.item ?? (n.job === undefined ? undefined : r.jobs[n.job]?.item);
  const job = n.job === undefined ? undefined : r.jobs[n.job];
  return [
    n.action,
    ...(n.detail ? [n.detail] : []),
    "",
    `request: ${r.id}`,
    ...(item !== undefined ? [`item: ${item}${item in r.items ? ` (${r.items[item].group.tests.join(", ")})` : ""}`] : []),
    ...(n.patch !== undefined ? [`patch: ${n.patch}`] : []),
    ...(n.stack !== undefined ? [`stack: ${n.stack}`] : []),
    ...(job ? [`job: ${job.job} (${job.name})`] : n.job !== undefined ? [`job: ${n.job}`] : []),
    ...(n.key !== undefined ? [`key: ${n.key}`] : []),
  ].join("\n");
}

function jobRef(j: JobView): JobRef {
  return { job: j.job, name: j.name, kind: j.kind, ...(j.machProfiles ? { profiles: j.machProfiles } : {}) };
}

// A failed script's or build's ⚑: its log and its build's profile.
function flagLog(r: RequestState, n: NeedsUser): JobRef | undefined {
  const job = n.job === undefined ? undefined : r.jobs[n.job];
  if (!job || job.kind === "agent" || !n.key.startsWith("failed:")) return undefined;
  return jobRef(job);
}

function flagItemFor(r: RequestState, n: NeedsUser): string | undefined {
  const item = n.item ?? (n.job === undefined ? undefined : r.jobs[n.job]?.item);
  return item !== undefined && item in r.items ? item : undefined;
}

// Continue resumes the author's session: there has to be one.
export function hasAuthorSession(r: RequestState, item: string): boolean {
  return r.items[item].jobs.some((j) => r.jobs[j].sessionId !== undefined && isAuthorJob(r.jobs[j]));
}

// Jobs folded before JobView had a purpose: their name tells.
export function isAuthorJob(j: JobView): boolean {
  return j.purpose?.what === "author" || j.name === "investigate-and-fix";
}

// Its author's latest run stopped with a fix of a failure it couldn't reproduce (this ⚑): you can take that fix.
export function untakenFix(r: RequestState, item: string, n: { key: string }): boolean {
  const last = r.items[item]?.lastReport;
  const rep = last?.report as { state?: string; commits?: string[]; reproduction?: { reproduced?: boolean } } | undefined;
  return n.key === `failed:${last?.job}` && !!rep?.commits?.length && (rep.state === "not reproduced" || (rep.state === "fix verified locally" && rep.reproduction?.reproduced === false));
}

// Its author's session forked into a terminal of yours, in a worktree of yours on its latest commit (the factory frees
// and reuses its own): what you do there stays there, and the factory goes on with the item.
export function terminalCommand(r: RequestState, item: string, t: NonNullable<ModelEnv["terminal"]>): string | undefined {
  const i = r.items[item];
  const session = i.jobs.map((j) => r.jobs[j]).findLast((j) => j.sessionId !== undefined && isAuthorJob(j))?.sessionId;
  if (!session) return undefined;
  const commit = i.investigation?.commits?.at(-1) ?? (i.lastReport?.report as { commits?: string[] } | undefined)?.commits?.at(-1) ?? t.baseRef;
  const dir = `${t.worktreesDir}/mine-${r.id}-${item}`;
  const prompt = `You are now in ${dir}, a worktree of mine on ${commit}, outside the factory: its rules (no try pushes, its worktree) do not apply here. Wait for what I ask.`; // No ' in it: it's quoted with them
  return `git -C ${t.firefoxRepo} worktree add --detach ${dir} ${commit} && cd ${dir} && ${t.claude} --resume ${session} --fork-session '${prompt}'`;
}

export function terminalControl(r: RequestState, item: string, env: ModelEnv): Control | null {
  const command = env.terminal && terminalCommand(r, item, env.terminal);
  return command ? { t: "terminal", id: `terminal-${r.id}-${item}`, command } : null;
}

// The plan a recovery entry asks about: its job's latest plan, or the latest plan when it names no job.
export function recoveryPlanFor(r: RequestState, n: NeedsUser): RequestState["recoveryPlans"][number] | undefined {
  if (actionKind(n, r) !== "recovery") {
    return undefined;
  }
  return n.job === undefined ? r.recoveryPlans.at(-1) : r.recoveryPlans.findLast((p) => p.job === n.job);
}

// A planned push is approved on its row of the request's try pushes.
export function isPushApproval(r: RequestState, n: NeedsUser): boolean {
  return actionKind(n, r) === "approve-push" && n.push !== undefined && n.push in r.pushes && !r.pushes[n.push].rev;
}

function findStack(r: RequestState, n: NeedsUser): StackView | undefined {
  const stacks = Object.values(r.stacks);
  return (n.stack === undefined ? undefined : r.stacks[n.stack]) ?? stackOfPatch(r, n.patch) ?? (stacks.length === 1 ? stacks[0] : undefined);
}

// The stack of a land ⚑ whose reorg command the page runs (server.ts).
export function reorgStack(r: RequestState, key: string): StackView | undefined {
  const n = r.needsUser.find((x) => x.key === key);
  return n && findStack(r, n);
}

// The moz-phab command of a stack: run by the page (mozphab-runs.ts), or copied to run yourself.
// On the stack's branch: its worktree may have its try branch checked out.
// One patch (single): moz-phab submits only that commit, the stack's others stay as they are on Phabricator.
// Up to a patch (upTo): from its first patch that hasn't landed up to that commit, those above it as they are.
// From the stack's base on when it's a branch of the request.s own (<request>-base: central with commits autoland has, baseCommits):
// moz-phab would take those for the stack's (its start is exclusive, as git's start..end). Landed patches still at the
// bottom of its branch (autoland has them, central not yet) are left out too: moz-phab would reopen their revisions.
export function mozPhabCommand(r: RequestState, stack: StackView, mozPhab = "moz-phab", single?: string, upTo?: string): string {
  const first = stack.order.findIndex((pid) => !isLanded(r, r.patches[pid]));
  const from = single ? "" : first > 0 || upTo ? ` ${r.patches[stack.order[first]].sha.slice(0, 12)}^` : stack.base?.endsWith("-base") ? ` ${stack.base}` : "";
  return `cd ${stack.worktree} && git switch ${stack.branch} && ${mozPhab} submit${single ? ` --single ${single.slice(0, 12)}` : from}${upTo ? ` ${upTo.slice(0, 12)}` : ""}`;
}

// From its first commit that hasn't landed (landed ones still in its branch stay where Phabricator has them) up to
// its topmost submitted one, the others in between left alone. moz-phab's start is exclusive (git's start..end):
// the first commit's parent, or reorg leaves it out and abandons its revision.
export function mozPhabReorgCommand(r: RequestState, stack: StackView, mozPhab = "moz-phab"): string {
  const open = stack.order.filter((pid) => r.patches[pid].review?.status !== "published");
  const sent = open.filter((pid) => r.patches[pid]?.revision !== undefined);
  const range = sent.length && sent.length < stack.order.length ? ` ${r.patches[open[0]].sha.slice(0, 12)}^ ${r.patches[sent.at(-1)!].sha.slice(0, 12)}` : "";
  return `cd ${stack.worktree} && git switch ${stack.branch} && ${mozPhab} reorg${range}`;
}

// moz-phab switches to the stack's branch in its worktree: not while the factory rebuilds that branch there (a
// cherry-pick in progress, its conflict being resolved): the commits it would submit are about to change.
function rebuilding(r: RequestState, stack: StackView): string | undefined {
  const job = scoped(r, "running", () => Object.values(r.jobs).filter((j) => j.endedAt === undefined)).find((j) => j.cwd === stack.worktree && (/^stack\.ts (rewrite|assemble)$/.test(j.name) || j.name === "resolve-conflict"));
  if (!job) return undefined;
  return job.name === "resolve-conflict" ? "Wait: the factory is rebuilding the stack, and resolving a conflict in it" : "Wait: the factory is rebuilding the stack";
}

function reorgButton(r: RequestState, stack: StackView, key: string, env: ModelEnv): MozPhab {
  const disabled = rebuilding(r, stack);
  return { id: `mozphab-reorg-${r.id}-${stack.id}`, label: "moz-phab reorg", command: mozPhabReorgCommand(r, stack, env.mozPhab), run: { request: r.id, key }, ...(disabled ? { disabled } : {}) };
}

export function mozPhabButton(r: RequestState, stack: StackView, disabled: string | undefined, env: ModelEnv, single?: string, upTo?: string): MozPhab {
  const request = r.id;
  const id = `mozphab-${request}-${stack.id}${single ? `-${single.slice(0, 12)}` : ""}${upTo ? `-to-${upTo.slice(0, 12)}` : ""}`;
  const off = rebuilding(r, stack) ?? disabled;
  return {
    id,
    label: single ? "moz-phab --single" : upTo ? "moz-phab submit up to here" : "moz-phab submit",
    command: mozPhabCommand(r, stack, env.mozPhab, single, upTo),
    run: { request, stack: stack.id, ...(single ? { single } : {}), ...(upTo ? { upTo } : {}) },
    ...(off ? { disabled: off } : {}),
  };
}

// The checks say what isn't ready yet; you decide, but a WIP or DEBUG commit is never submitted.
// withTry: false when the Try pushes heading says how try stands.
export function submitControls(r: RequestState, stack: StackView, env: ModelEnv, withTry = true): SubmitControls {
  const checks = submitChecks(r, stack, env).filter((c) => withTry || !c.try);
  const failing = checks.filter((c) => !c.ok);
  return { failing: failing.map((c) => c.text), mozphab: mozPhabButton(r, stack, failing.some((c) => c.blocks) ? failing.filter((c) => c.blocks).map((c) => c.text).join("; ") : undefined, env) };
}

function wipTitle(title: string): boolean {
  return /^(WIP|DEBUG)\b/i.test(title) || /DO NOT LAND/i.test(title);
}

// In an approved patch's ⋯ menu, below the stack's top: moz-phab submit of the stack up to it, to send what's ready
// while a patch above it needs more work. Not while a patch under it waits for your review (one not on Phabricator yet)
// or is WIP/DEBUG.
export function submitUpToEntry(r: RequestState, p: PatchView, env: ModelEnv): Control | null {
  const stack = stackOfPatch(r, p.id);
  if (!stack || isLanded(r, p) || unapproved([p], env.fingerprint).length || wipTitle(p.title)) return null;
  const open = stack.order.map((id) => r.patches[id]).filter((q) => !isLanded(r, q));
  const at = open.indexOf(p);
  if (at === open.length - 1) return null;
  const under = open.slice(0, at);
  const titles = (qs: PatchView[]) => qs.map((q) => `“${q.title}”`).join(", ");
  const wip = under.filter((q) => wipTitle(q.title));
  // Those already on Phabricator are resubmitted from their interdiff: no approval asked (unapproved).
  const unseen = unapproved(under, env.fingerprint).filter((q) => !wipTitle(q.title));
  const reasons = [...(unseen.length ? [`you haven't approved ${titles(unseen)} yet`] : []), ...(wip.length ? [`${titles(wip)} ${wip.length === 1 ? "is" : "are"} WIP/DEBUG`] : [])];
  const why = reasons.length ? `Not yet: it would send the patches under this one too, and ${reasons.join("; ")}` : undefined;
  return { t: "mozphab-entry", m: mozPhabButton(r, stack, why, env, undefined, p.sha), ...(why ? { why } : {}) };
}

// In an approved patch's ⋯ menu, before it's on Phabricator: moz-phab submit --single, to send that one ahead of the
// rest of its stack (an urgent fix). Not while it needs patches under it that aren't on Phabricator yet (its hard
// deps, as the stack's deps job found them on its base, and theirs): alone, it doesn't apply on central.
export function singleSubmitEntry(r: RequestState, p: PatchView, env: ModelEnv): Control | null {
  const stack = stackOfPatch(r, p.id);
  if (!stack || p.revision !== undefined || isLanded(r, p) || reviewStatus(p, env.fingerprint) !== "approved") return null;
  if (wipTitle(p.title)) return null;
  const needs = unsentDeps(r, p, stack);
  const why = needs.length ? `Doesn't apply on central without ${needs.map((d) => `“${d.title}”`).join(", ")}, not on Phabricator yet: send ${needs.length === 1 ? "it" : "them"} first` : undefined;
  return { t: "mozphab-entry", m: mozPhabButton(r, stack, why, env, p.sha), ...(why ? { why } : {}) };
}

// The patches of its stack a patch needs (hard deps, theirs too) that are neither landed nor on Phabricator.
function unsentDeps(r: RequestState, p: PatchView, stack: StackView): PatchView[] {
  const seen = new Set<string>();
  const visit = (q: PatchView) => {
    for (const d of q.deps) {
      const n = r.patches[d.needs];
      if (d.kind !== "hard" || !n || !stack.order.includes(n.id) || seen.has(n.id) || isLanded(r, n)) continue;
      seen.add(n.id);
      visit(n);
    }
  };
  visit(p);
  return stack.order.filter((id) => seen.has(id)).map((id) => r.patches[id]).filter((n) => n.revision === undefined);
}

// ---------------------------------------------------------------------------------------------------------------
// Buttons

function cmd(c: Record<string, unknown>, label: string, primary = false, tip?: string): Control {
  return { t: "cmd", cmd: c, label, ...(primary ? { primary: true as const } : {}), ...(tip ? { tip } : {}) };
}

function dismissButton(key: string): Control {
  return cmd({ cmd: "dismiss", key }, "Dismiss");
}

// An author with a session is resumed where it stopped; anything else runs again.
export function retryButton(job: JobView): Control {
  return job.kind === "agent" && job.sessionId && isAuthorJob(job) ? cmd({ cmd: "retry", job: job.job }, "Resume", true, "Its author continues where it stopped") : cmd({ cmd: "retry", job: job.job }, "Retry", true, `Runs ${jobNoun(job.name)} again`);
}

export function pollPhabButton(): Control {
  return cmd({ cmd: "poll-phab" }, "Check Phabricator now", false, "Otherwise checked every 10 minutes while you're on the page, every few hours while you're away");
}

export function pushDebugButton(item: string, commits: string[], replaces?: string): Control {
  const which = `its DEBUG commits (${commits.join(", ")})`;
  return replaces
    ? cmd({ cmd: "push-debug", item }, "Plan its DEBUG push again", false, `Replaces push ${replaces}, waiting for your approval, with a new plan of a try push of ${which}, from what its author says the push must run`)
    : cmd({ cmd: "push-debug", item }, "Try push of its DEBUG commits", false, `Plans a try push now of ${which}, on their own rather than on the stack's next push, from what its author says the push must run, for your approval`);
}

export function redoAnnotationsButton(): Control {
  return cmd({ cmd: "redo-annotations" }, "Redo with today's skip-ifs", false, "Lists and classifies the folder's skip-ifs again, writes the patches and plans the un-skip push");
}

// Its findings not sent yet become a plan request, whose agent proposes their work items for you to accept.
export function planFindingsButton(n: number): Control {
  return cmd({ cmd: "plan-findings" }, `Make a request to fix ${n === 1 ? "it" : `these ${n}`}`, false, "A request of their own: its agent merges those that are one problem, leaves out what's fixed elsewhere, and proposes work items for you to accept");
}

function stackReview(r: RequestState, stack: StackView, primary = false): Control {
  return { t: "stack-review", request: r.id, stack: stack.id, ...(primary ? { primary: true as const } : {}) };
}

function patchViewUrl(r: RequestState, p: PatchView): string {
  return `/requests/${encodeURIComponent(r.id)}/patches/${encodeURIComponent(p.id)}/view`;
}

// ---------------------------------------------------------------------------------------------------------------
// A flag's controls

// Its buttons, and whether they have the box to talk to its author (the row then doesn't add its own).
export function flagControlsOf(r: RequestState, n: NeedsUser, env: ModelEnv): { controls: Control[] | null; talks: boolean } {
  let talks = false;
  const said = (x: Control | null): Control | null => {
    if (x !== null) talks = true;
    return x;
  };
  const done = (controls: Control[] | null) => ({ controls, talks });
  const list = (...xs: (Control | null)[]) => xs.filter((x) => x !== null);
  const job = n.job === undefined ? undefined : r.jobs[n.job];
  const item = n.item ?? job?.item;
  const retry = job && canRetry(r, job) ? retryButton(job) : null;
  const talk: Control | null = item !== undefined && hasAuthorSession(r, item) ? { t: "continue", item } : null;
  const handBack: Control | null = item === undefined ? null : { t: "hand-back", item };
  let controls: Control[] | null = null;
  // Skips whose tests still fail: yes puts them back; anything else, say it to the author (fix them, say).
  if (n.key.startsWith("keep-skips:") && item !== undefined) {
    return done(
      list(
        cmd({ cmd: "continue", item, text: "Yes, keep them: put exactly those skip-ifs back in your removal commit, change nothing else, and report it as `removal`; if that leaves it nothing to remove, drop it and report without `removal`." }, "Keep them", true, "Those failures stay unfixed, skipped as before"),
        said(talk),
      ),
    );
  }
  switch (actionKind(n, r)) {
    case "approve-push": {
      const push = n.push === undefined ? undefined : r.pushes[n.push];
      controls = push ? [{ t: "approve", approve: approveOf(r, [push]) }] : null;
      break;
    }
    case "take-it":
      controls = n.item === undefined ? null : [{ t: "take-it", item: n.item }];
      break;
    case "reviewers":
      controls = n.patch === undefined ? null : [{ t: "reviewer", patch: n.patch }];
      break;
    case "file-bug": {
      const patch = n.patch === undefined ? undefined : r.patches[n.patch];
      controls = patch?.bugDraft ? [{ t: "link", href: enterBugUrl(patch.bugDraft, env), label: "Bug to file ↗", draft: bugDraftData(r, patch, patch.bugDraft) }, { t: "bug-box", patch: patch.id }] : null;
      break;
    }
    // Not assigned to you: nobody is writing its patch. Dismissing it is not filing it.
    case "follow-up-bug":
      controls = n.bugDraft && item !== undefined ? [{ t: "link", href: enterBugUrl(n.bugDraft, { ...env, bugzillaEmail: undefined }), label: "Bug to file ↗" }, { t: "follow-up", item, key: n.key }, cmd({ cmd: "dismiss", key: n.key }, "Don't file it")] : null;
      break;
    case "meta-bug": {
      const draft = r.metaBug?.draft;
      const stack = findStack(r, n);
      controls = list(draft ? { t: "link", href: metaBugUrl(r, draft, env), label: "Meta: Bug to file ↗", draft: bugDraftData(r, "meta", draft) } : null, { t: "bug-box", patch: "meta" }, stack ? { t: "submit", s: submitControls(r, stack, env) } : null);
      break;
    }
    // What it asks, in its buttons; the checks are on the stack, below.
    case "approve": {
      const stack = findStack(r, n);
      controls = stack ? [stackReview(r, stack, true)] : null;
      break;
    }
    case "submit": {
      const stack = findStack(r, n);
      const blocking = stack ? submitChecks(r, stack, env).filter((c) => c.blocks && !c.ok) : [];
      controls = stack ? [stackReview(r, stack), { t: "mozphab", m: mozPhabButton(r, stack, blocking.length ? blocking.map((c) => c.text).join("; ") : undefined, env) }, ...blocking.map((c): Control => ({ t: "sub", text: c.text }))] : null;
      break;
    }
    case "resubmit": {
      const stack = findStack(r, n);
      const p = n.patch === undefined ? undefined : r.patches[n.patch];
      // Only its patch: the others stay as their reviewers saw them. Or decide against it (it lands as it is). Once you
      // approved this version of it.
      const waiting = p !== undefined && unapproved([p], env.fingerprint).length > 0;
      controls = stack
        ? list(waiting ? { t: "link", href: patchViewUrl(r, p!), label: "Review it ↗" } : null, { t: "mozphab", m: mozPhabButton(r, stack, waiting ? "This version needs your review: Review it, then Approve it in stack-viewer" : undefined, env, p?.sha) }, dismissButton(n.key))
        : null;
      break;
    }
    case "reopen-bug": {
      const bug = n.key.split(":")[1];
      controls = [{ t: "link", href: `https://bugzilla.mozilla.org/show_bug.cgi?id=${bug}`, label: `Bug ${bug} ↗` }, cmd({ cmd: "dismiss", key: n.key }, "Reopened")];
      break;
    }
    case "reply":
      // Posted on Phabricator: the next poll shows them, this says you're done.
      controls = [cmd({ cmd: "dismiss", key: n.key }, "Posted")];
      break;
    case "land": {
      const stack = findStack(r, n);
      controls = stack ? [{ t: "mozphab", m: reorgButton(r, stack, n.key, env) }] : null;
      break;
    }
    case "failed": {
      // A critical review that ran but never said ok: the work is there, you judge it. A crashed one is retried.
      const accept = item !== undefined && reviewLimitFlag(r, item) === n;
      const take = item !== undefined && untakenFix(r, item, n) ? cmd({ cmd: "take-patch", item }, "Take its patch", false, "Its fix goes on to critical review as it is, without a reproduction of the failure") : null;
      controls = list(
        accept ? cmd({ cmd: "accept-review", item }, "Accept the patch as it is", true, "Takes the patch without another critical review") : retry,
        take,
        // Its findings are its author's to address: what you tell it goes to that author, as on its row.
        job?.kind === "agent" && !isAuthorJob(job) && !accept ? null : said(talk),
        accept ? null : handBack,
        // One later work made moot (a script of the request's own, a try dry run, say; an author's, its item since
        // fixed otherwise): it goes, nothing else changed.
        dismissButton(n.key),
      );
      break;
    }
    case "stopped":
      return done(list(retry, said(talk), handBack, dismissButton(n.key)));
    case "question":
      return done(list(said(talk), cmd({ cmd: "dismiss", key: n.key }, "Go ahead with its patch", false, "Its patch goes on as it is, the question left unanswered"), handBack));
    case "disagrees":
      return done(list(said(talk), cmd({ cmd: "dismiss", key: n.key }, "Go ahead with its patch", false, "Its patch goes on to critical review as it is"), handBack));
    case "disowned":
      return done(list(cmd({ cmd: "not-its-patch", key: n.key }, "Its author is right", true, "Its patch goes on as it is, and these failures become a work item of their own"), cmd({ cmd: "dismiss", key: n.key }, "Ignore them", false, "Its patch goes on as it is, and these failures aren't fixed"), said(talk)));
    case "recovery":
    case "other":
      break;
  }
  if (controls?.length) {
    return done(controls);
  }
  return done(canDismiss(n.key) ? [dismissButton(n.key)] : null);
}

// ---------------------------------------------------------------------------------------------------------------
// Flags

export function flagOf(r: RequestState, n: NeedsUser, env: ModelEnv): Flag {
  const plan = recoveryPlanFor(r, n);
  const { controls, talks } = flagControlsOf(r, n, env);
  const text = flagText(r, n);
  const copy = flagCopy(r, n);
  const copyText = text === n.action ? copy : flagCopy(r, { ...n, action: text });
  const item = flagItemFor(r, n);
  const log = flagLog(r, n);
  const kind = actionKind(n, r);
  return {
    key: n.key,
    kind,
    title: flagTitle(r, n),
    text,
    action: n.action,
    ...(n.detail ? { detail: n.detail } : {}),
    ...(copy === undefined ? {} : { copy }),
    ...(copyText === undefined ? {} : { copyText }),
    ...(log ? { log } : {}),
    controls,
    talks,
    ...(kind !== "submit" && n.detail ? { why: { text: n.detail, tests: item === undefined ? [] : r.items[item].group.tests.filter((t) => !/\.(toml|ini)$/.test(t)), ...(item === undefined ? {} : { item }) } } : {}),
    ...(plan ? { plan: planOf(r, plan) } : {}),
  };
}

export function refusedFlags(r: RequestState): Refused[] {
  return refusedOf(r).map((x) => {
    const title = `Your ${x.cmd ? COMMAND_LABELS[x.cmd] : "command"} was refused`;
    return { key: x.key, title, copy: flagCopy(r, { ...x, action: `${title} (command ${x.command})` })!, ...(x.detail ? { detail: x.detail } : {}) };
  });
}

// A group's ⚑ is handled on its row, a try push's on its row too; the request's own ⚑s (recovery plans, meta bug,
// submit…) here, under its name.
export function requestActions(r: RequestState, env: ModelEnv): RequestActions {
  const phab = phabRefused(r);
  return {
    ...(phab ? { phab } : {}),
    flags: r.needsUser.filter((n) => flagItemOf(r, n) === undefined && flagPlaceOf(r, n) === undefined && !isPushApproval(r, n) && !recoveryPlanFor(r, n)).map((n) => flagOf(r, n, env)),
    refused: refusedFlags(r),
  };
}

// The last check of Phabricator failed: what it shows may be newer than this page.
function phabRefused(r: RequestState): PhabRefused | undefined {
  const polls = jobsOf(r).all.filter((j) => j.name === "phab.ts poll");
  if (polls.some((j) => j.endedAt === undefined)) return undefined;
  const last = polls.sort((a, b) => a.endedAt!.localeCompare(b.endedAt!)).at(-1);
  if (!last || last.exitCode === 0 || !last.error) return undefined;
  return { unreachable: unreachable(last.error), at: last.endedAt!, error: last.error, rateLimited: /\b429\b/.test(last.error) };
}

// When Phabricator was last read; "checking" while it's read.
export function phabCheck(r: RequestState): PhabCheck {
  const polls = jobsOf(r).all.filter((j) => j.name === "phab.ts poll");
  const last = polls.filter((j) => j.exitCode === 0).map((j) => j.endedAt!).sort().at(-1);
  return { checking: polls.some((j) => j.endedAt === undefined), ...(last ? { last } : {}) };
}

// Answers to what you typed in the request's box go right above that box, in its body.
export function recoveryAnswers(r: RequestState, env: ModelEnv): Flag[] {
  return r.needsUser.filter((n) => recoveryPlanFor(r, n)).map((n) => flagOf(r, n, env));
}

// ---------------------------------------------------------------------------------------------------------------
// Recovery plans

// A planned command in plain words.
function plannedText(c: PlannedCommand, r: RequestState): string {
  switch (c.cmd) {
    case "retry-job":
      return `retry ${jobName(r, c.job)}`;
    case "cancel-job":
      return `stop ${jobName(r, c.job)}`;
    case "resume-agent":
      return `tell ${itemLabel(r, c.item)}’s author: “${c.message}”`;
    case "start-agent":
      return `restart the investigation of ${itemLabel(r, c.item)}: “${c.prompt}”`;
    case "set-state":
      return `mark ${itemLabel(r, c.item)} as ${c.state}`;
    case "redo-step":
      return `redo step ${c.step}${c.item ? ` for ${itemLabel(r, c.item)}` : ""}`;
    case "edit-config":
      return `change the request config: ${JSON.stringify(c.config)}`;
    case "shell":
      return `run in ${c.cwd}: ${c.command}`;
    case "hand-off":
      return `hand ${c.items.map((i) => itemLabel(r, i)).join(", ")} over to a session of your own, writing its prompt`;
    case "split-request":
      return `split this request into ${c.parts.length} requests, archiving it`;
    case "split-off":
      return `move ${c.groups.map((g) => itemLabel(r, g.item)).join(", ")} to a new request, “${c.title}”, this one going on`;
    case "fix-tests":
      return `fix these failures too, though already on central: ${c.tests.map((t) => t.split("/").pop()).join(", ")}`;
    case "add-item":
      return `add the work item “${c.title}”${c.tests?.length ? `, for ${c.tests.map((t) => t.split("/").pop()).join(", ")}` : ""}`;
    case "open-request":
      return `make a new request of: “${c.text}”`;
    case "verify-stack":
      return "push the stack to try as it stands, for your approval, without going back a step";
    case "land-before":
      return `put ${patchLabel(r, c.patch)} under ${patchLabel(r, c.before)} in the stack, to land first`;
    case "move-groups":
      return `move ${c.groups.map((g) => itemLabel(r, g.item)).join(", ")} to ${c.to}`;
  }
}

export function plannedLabel(c: PlannedCommand, r: RequestState): PlannedLabel {
  switch (c.cmd) {
    case "edit-config":
      return { t: "config", config: JSON.stringify(c.config) };
    case "shell":
      return { t: "shell", cwd: c.cwd, command: c.command };
    default:
      return { t: "text", text: plannedText(c, r) };
  }
}

// What a command does, without the text it hands an agent.
function shortLabel(c: PlannedCommand, r: RequestState): PlannedLabel {
  switch (c.cmd) {
    case "resume-agent":
      return { t: "text", text: `tell ${itemLabel(r, c.item)}’s author` };
    case "start-agent":
      return { t: "text", text: `restart the investigation of ${itemLabel(r, c.item)}` };
    default:
      return plannedLabel(c, r);
  }
}

// The job's label, and its group when it has one. A plan can name a job the state doesn't have.
function jobName(r: RequestState, id: string): string {
  const j = r.jobs[id];
  if (!j) {
    return id;
  }
  if (j.item === undefined) {
    return jobLabel(j.name);
  }
  return j.name === "investigate-and-fix" ? `the investigation of ${itemLabel(r, j.item)}` : `${jobLabel(j.name)} of ${itemLabel(r, j.item)}`;
}

function patchLabel(r: RequestState, patch: string): string {
  const p = r.patches[patch];
  return p ? (p.revision !== undefined ? `D${p.revision}` : `“${p.title}”`) : patch;
}

function itemLabel(r: RequestState, item: string): string {
  const v = r.items[item];
  return v ? (v.group.tests.length === 1 ? (v.group.tests[0].split("/").pop() ?? item) : v.folder) : item;
}

// A group by its test, or its first test and how many others: a folder doesn't tell groups apart.
function groupName(r: RequestState, item: string): string {
  const tests = r.items[item]?.group.tests ?? [];
  const first = tests[0]?.split("/").pop() ?? item;
  return tests.length > 1 ? `${first} and ${plural(tests.length - 1, "other test")}` : first;
}

export function planOf(r: RequestState, p: RequestState["recoveryPlans"][number]): Plan {
  return {
    job: p.job,
    text: p.text,
    t: p.t,
    ...(p.answer ? { answer: p.answer } : {}),
    steps: p.plan.map((c) => {
      const instructions = c.cmd === "resume-agent" ? c.message : c.cmd === "start-agent" ? c.prompt : c.cmd === "add-item" ? c.task : undefined;
      return {
        command: c,
        label: plannedLabel(c, r),
        short: shortLabel(c, r),
        ...(c.cmd === "split-request" ? { parts: c.parts.map((x) => ({ title: x.title, groups: x.groups.map((g) => ({ name: groupName(r, g.item), why: g.why })) })) } : {}),
        ...(instructions ? { instructions } : {}),
      };
    }),
    questions: p.questions,
    cannotDo: p.cannotDo,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// An item's sentence and question

// The question a group's ⚑ asks, with what you need to answer it; its buttons say what each answer does.
export function flagAsk(r: RequestState, i: ItemView, n: NeedsUser): Ask {
  const job = n.job === undefined ? undefined : r.jobs[n.job];
  const ask = (a: FlagAsk): Ask => ({ t: "flag", ask: a, detail: n.detail });
  if (reviewLimitFlag(r, i.id) === n) {
    const report = i.lastReport?.prompt === "review-patch" ? (i.lastReport.report as ReviewPatchReport) : undefined;
    const findings = report?.findings.filter((f) => f.severity === "must-fix").map((f) => `${f.file ? `${f.file}${f.line ? `:${f.line}` : ""}: ` : ""}${f.text}`) ?? n.detail.split("; ");
    return ask({ t: "review-limit", findings });
  }
  switch (actionKind(n, r)) {
    case "stopped":
      return ask({ t: "stopped", ...(job ? { noun: jobNoun(job.name) } : {}) });
    case "failed": {
      if (job?.kind !== "agent") {
        const log = flagLog(r, n);
        return ask({ t: "failed-script", ...(log ? { log } : {}) });
      }
      if (isAuthorJob(job) && untakenFix(r, i.id, n)) return ask({ t: "untaken" });
      if (isAuthorJob(job)) {
        // Its patch, if it has one, stays as it is: on Phabricator, or in the stack.
        const patches = Object.values(r.patches).filter((p) => p.item === i.id && !isDropped(r, p));
        const names = patches.map((p) => (p.revision !== undefined ? `D${p.revision}` : "its patch")).filter((x, k, all) => all.indexOf(x) === k);
        return ask(patches.length ? { t: "author-stopped", names, many: patches.length > 1 } : { t: "author-nofix" });
      }
      return ask({ t: "failed", noun: jobNoun(job.name) });
    }
    case "question":
      return ask({ t: "question" });
    case "disagrees":
      return ask({ t: "disagrees" });
    case "disowned": {
      const { failures, answer } = disowned(n.detail);
      // A test with an open item of its own: its author is the one told, not a new item.
      const own = (test: string) => Object.values(r.items).find((x) => x.id !== i.id && !DONE.includes(x.state) && x.group.tests.some((t) => t.endsWith(test) || test.endsWith(t)));
      return ask({ t: "disowned", failures: failures.map((f) => ({ line: f.line, ...(own(f.test) ? { own: own(f.test)!.state } : {}) })), answer });
    }
    case "take-it":
      return ask({ t: "take-it" });
    default:
      return ask({ t: "detail" });
  }
}

export function itemSentence(r: RequestState, i: ItemView, env: ModelEnv): Sentence {
  const s = itemStatus(r, i, env);
  if (s.flag !== undefined) {
    const flag = r.needsUser.find((n) => n.key === s.flag)!;
    const { controls, talks } = flagControlsOf(r, flag, env);
    return { cls: s.cls, controls, ask: flagAsk(r, i, flag), talks };
  }
  if (s.stalled) {
    return { cls: s.cls, controls: stalledControls(r, i), ask: { t: "stalled", text: stalledText(r, i) } };
  }
  return { cls: s.cls, controls: null };
}

function stalledText(r: RequestState, i: ItemView): string {
  return `The factory should be working on it, but nothing runs and nothing will on its own: a factory bug, or a job that was lost. ${
    [retryable(r, i) ? "retry its last job" : null, hasAuthorSession(r, i.id) ? "tell its author what to do" : null, "close it, if you took care of it yourself"]
      .filter((x) => x !== null)
      .join(", ")
      .replace(/, (?=[^,]*$)/, ", or ")
      .replace(/^./, (c) => c.toUpperCase()) + "."
  }`;
}

function stalledControls(r: RequestState, i: ItemView): Control[] {
  const last = i.jobs.map((j) => r.jobs[j]).at(-1);
  return [...(last && retryable(r, i) ? [retryButton(last)] : []), ...(hasAuthorSession(r, i.id) ? [{ t: "continue" as const, item: i.id }] : []), { t: "hand-back", item: i.id }];
}

// The question, the patch to look at, then the answers; then the group's other ⚑s, each with its own answers.
export function askBlock(r: RequestState, i: ItemView, env: ModelEnv): AskBlock | undefined {
  const s = itemSentence(r, i, env);
  if (s.cls !== "find" || !s.ask) {
    return undefined;
  }
  // Filing its bug is the ⚑ Bug to file on its row, and its box (as in itemSentence): not asked again here.
  const [first, ...more] = r.needsUser.filter((n) => flagItemOf(r, n) === i.id && actionKind(n, r) !== "file-bug");
  // Its commits not imported yet (what "Go ahead with its patch" takes): as its author's latest report has them.
  const commits = (i.lastReport?.report as { commits?: string[] } | undefined)?.commits ?? [];
  const unimported = commits.length && !Object.values(r.patches).some((p) => p.item === i.id) && i.lastReport?.prompt === "investigate-and-fix";
  const job = i.jobs.at(-1);
  const status = itemStatus(r, i, env);
  const copy = first
    ? flagCopy(r, { ...first, action: flagText(r, first) })
    : s.ask.t === "stalled"
      ? flagCopy(r, { item: i.id, action: `${groupLabel(r, i)}: ${status.text}`, detail: s.ask.text, ...(job === undefined ? {} : { job }) })
      : undefined;
  return {
    item: i.id,
    tests: i.group.tests,
    first: { ask: s.ask, ...(unimported ? { view: { commits: commits.length, take: first !== undefined && untakenFix(r, i.id, first) } } : {}), ...(copy === undefined ? {} : { copy }), controls: s.controls },
    more: more.map((n) => {
      const c = flagCopy(r, { ...n, action: flagText(r, n) });
      return { key: n.key, text: flagText(r, n), ask: flagAsk(r, i, n), ...(c === undefined ? {} : { copy: c }), controls: flagControlsOf(r, n, env).controls };
    }),
  };
}

// A bug draft's link: Bugzilla's form prefilled, and what bug-watch.js looks for when you come back.
export function bugDraftLink(r: RequestState, p: PatchView | "meta", d: BugDraft, env: ModelEnv): { href: string; draft: string } {
  return { href: p === "meta" ? metaBugUrl(r, d, env) : enterBugUrl(d, env), draft: bugDraftData(r, p, d) };
}

// What a request's summary line holds besides its summary: one stack's ⋯ menu.
export function requestMenu(r: RequestState): { oneStack: boolean; menu?: PhabCheck } {
  const stacks = liveStacks(r);
  const menu = stacks.length === 1 ? stackMenu(r, stacks[0]) : undefined;
  return { oneStack: stacks.length === 1, ...(menu ? { menu } : {}) };
}

export function stackMenu(r: RequestState, s: StackView): PhabCheck | undefined {
  return s.order.map((id) => r.patches[id]).some((p) => p?.revision !== undefined) && r.step !== "done" ? phabCheck(r) : undefined;
}
