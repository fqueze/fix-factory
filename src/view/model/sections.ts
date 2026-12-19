// What a request's page shows of it besides its line: its sections (what's in progress, by stack; what landed; what
// closed; the issues found outside its scope; its try pushes; its notes), and each row's line (its name, buttons, ⚑s,
// what it asks you). What rows show once opened is model/bodies.ts's, their icons and states model/rows.ts's.
import { ANNOTATIONS_ITEM, needsMetaBug as stackNeedsMetaBug, sameBugDraft } from "../../state/meta-bug.ts";
import { findingsOf, isOpen, type FindingEntry } from "../../state/issue-findings.ts";
import { outOfLatestFix } from "../../state/patch-ids.ts";
import { SETTLED } from "../../orchestrator/next.ts";
import type { ItemView, NeedsUser, PatchView, RequestState, StackView } from "../../types.ts";
import { actionKind, costOf, descriptionLeftOut, enterBugUrl, groupLabel, hasBug, isDraft, isDropped, isLandable, isLanded, itemOf, itemShortName, jobLabel, jobsOf, patchTitle, selfReview, stateClass, submitChecks, type StateClass } from "../../server/pages/common.ts";
import { configEntries, inWords } from "./summary.ts";
import type { ModelEnv } from "./env.ts";
import { itemBucket, type Bucket } from "./progress.ts";
import { itemRef, patchBucket, rowClass, rowPatches, type ItemRef } from "./rows.ts";
import { livePatches, liveStacks } from "./test-plans.ts";
import { requestJobs, jobLine, type JobLine } from "./bodies.ts";
import { approveOf, isWaiting, type Approve } from "./pushes.ts";
import {
  askBlock,
  bugDraftLink,
  flagItemOf,
  flagOf,
  flagPlaceOf,
  hasAuthorSession,
  itemSentence,
  stackMenu,
  planFindingsButton,
  planOf,
  pollPhabButton,
  pushDebugButton,
  recoveryAnswers,
  recoveryPlanFor,
  singleSubmitEntry,
  submitControls,
  submitUpToEntry,
  terminalControl,
  type AskBlock,
  type Control,
  type Flag,
  type PhabCheck,
  type Plan,
  type SubmitControls,
} from "./flags.ts";

export interface Cost {
  usd: number;
  running: boolean;
}

// The bug a patch's commit message starts with, or the one to file.
export type BugLabel =
  | { t: "bug"; bug: number }
  | { t: "pending" } // to file once its critical review passes
  | { t: "to-file"; patch: string; href: string; draft: string }
  | { t: "meta" } // annotations: under the meta bug
  | { t: "missing" };

// What your comments on a bug draft did.
export interface Revision {
  state: "running" | "done" | "failed";
  reason?: string;
  t: string;
  said?: string;
}

// A bug draft, its box for the number of the bug you file from it.
export interface BugDraftBox {
  product: string;
  component: string;
  summary: string;
  description: string;
  leftOut: boolean; // too long for the form's URL: to paste
  revisions: Revision[];
}

// How we know: the kinds of evidence and whether the failure was reproduced, each with its author's file.
export interface Trust {
  item: string;
  evidence?: { sources: string[]; file?: string };
  reproduction?: { reproduced: boolean; where?: string; widened?: boolean; before: string; after?: string; file?: string; widening?: string };
  askEvidence: boolean; // its author can still be asked for them
}

// A ⚑ of a patch said on its line (resubmit, reply), with its buttons.
export interface LineFlag {
  key: string;
  action: string;
  detail?: string;
  copy?: string;
  controls: Control[] | null;
}

// What a patch shows of itself, alone on its row or as a line of its fix's row.
export interface PatchParts {
  patch: string;
  revision?: number;
  bug: BugLabel; // its own, or the bug it shares with an earlier patch
  same?: { patch: string; title: string }; // filed from that patch's row
  title: string; // without its bug
  fullTitle: string;
  hover: { effort?: number; why?: string; stat?: { added: number; removed: number }; menu: Control[] };
  flags: LineFlag[];
  rest: Flag[]; // its other ⚑s, asked under its row
  under?: BugDraftBox;
}

export interface ItemRow {
  t: "item";
  item: string;
  bucket: Bucket;
  cls: StateClass;
  name: { debug: string[] } | ItemRef; // named by the DEBUG commits it waits with, or by its tests
  title: string;
  redo?: true; // the annotations item: Redo in place of its other buttons
  close: boolean;
  menu: Control[];
  debug?: number; // its DEBUG commits waiting for the stack's next push: their review link
  cost: Cost;
  trust?: Trust;
  ask?: AskBlock;
}

export interface PatchRow {
  t: "patch";
  patch: string;
  item?: string;
  you: boolean;
  bucket?: Bucket;
  parts: PatchParts;
  cost?: Cost; // its item's
  trust?: Trust;
  ask?: { block?: AskBlock; withFirst: boolean; rest: Flag[] };
}

export interface FixRow {
  t: "fix";
  item: string;
  you: boolean;
  bucket: Bucket;
  patches: PatchParts[];
  cost: Cost;
  trust?: Trust;
  ask?: { block?: AskBlock; withFirst: boolean; rest: Flag[] };
}

export interface FindingRow {
  t: "finding";
  key: string;
  open: boolean;
  dropped: boolean;
  filed?: number;
  sentTo?: string;
  title: string;
  item: string;
  itemName: string;
  known: boolean; // its item is still the request's
  text: string;
  tests: string[];
  file?: { href: string; watched: string; product: string; component: string }; // File a bug ↗
}

export type Row = ItemRow | PatchRow | FixRow;

export interface StackSection {
  id: string;
  header?: { bug?: number; title: string; branch: string; menu?: PhabCheck; submit: { submitted: boolean; controls: SubmitControls } };
  flags: Flag[];
  rows: Row[];
  land: Flag[];
  dropped: Row[];
}

export type MetaBug =
  | { t: "filed"; bug: number; summary?: string }
  | { t: "draft"; required: boolean; unfiled: number; draft?: { summary: string; description: string; href: string; data: string; leftOut: boolean }; revisions: Revision[] };

export interface OptionalMeta {
  lead: string;
  state: { t: "drafting" } | { t: "waits"; names?: string; many: boolean } | { t: "button" };
}

export interface Note {
  t: string;
  note?: { title: string; body?: string };
  plan?: Plan;
}

export interface Sections {
  top: { text?: string; config?: { key: string; value: string | string[] }[]; split?: { into?: string[]; from?: string }; meta?: MetaBug; optionalMeta?: OptionalMeta };
  wip?: {
    count: { patches: number; items: number; patchless: number };
    cost: Cost;
    one?: { stack: string; submit: SubmitControls };
    stacks: StackSection[];
    several: boolean;
    loose: Row[];
    repro: Row[];
    open?: { head?: string; rows: Row[] };
  };
  landed?: { count: { patches: number; items: number }; cost: Cost; rows: Row[] };
  taken?: { handOffs: { job: string; text: string; t: string }[]; rows: Row[] };
  closed?: { count: number; cost: Cost; rows: Row[] };
  findings?: { count: number; working: number; unsent: number; plan?: Control; rows: FindingRow[] };
  rule: boolean; // a line between the rows and the request's own parts
  tasks?: { count: number; cost: Cost; running: [string, number][] };
  pushes?: { count: number; check?: string; approve?: Approve; pushable: boolean; asked?: { text: string; state: string }; next?: string; quiet: boolean };
  notes: Note[];
  answers: Flag[];
  recovering: JobLine[];
}

// Lookups each patch row makes, built once per request.
class Ix {
  effort = new Map<string, string | undefined>();
  constructor(r: RequestState) {
    for (const j of jobsOf(r).all) if (j.purpose?.what === "effort" && j.purpose.patch !== undefined) this.effort.set(j.purpose.patch, j.outcome);
  }
}

export function buildSections(r: RequestState, env: ModelEnv): Sections {
  const ix = new Ix(r);
  const stacks = liveStacks(r);
  const stacked = new Set(Object.values(r.stacks).flatMap((s) => s.order));
  // Not by a patch the stack doesn't show (its item closed, its author dropped it): that item is listed elsewhere.
  const stackedItems = new Set(stacks.flatMap((s) => livePatches(r, s).filter((p) => !isDropped(r, p)).map((p) => p.item)));
  // Patches without a group (annotation patches) get a row of their own.
  const loose = Object.values(r.patches).filter((p) => !stacked.has(p.id) && itemOf(r, p) === undefined);
  const unstacked = Object.values(r.items).filter((i) => !stackedItems.has(i.id));
  const own = (i: ItemView) => Object.values(r.patches).filter((p) => p.item === i.id && !isDropped(r, p));
  // The last landed first; patches that landed together as Phabricator lists them: by their place in its stack (how many
  // revisions are under them there), its top first. Not by that place alone: a patch whose parent there is still in
  // review starts a chain of its own.
  const byRevision = new Map(Object.values(r.patches).filter((p) => p.revision !== undefined).map((p) => [p.revision!, p]));
  const depth = (p: PatchView, seen = new Set<number>()): number => {
    const parent = p.review?.parent;
    if (parent === undefined || seen.has(parent) || !byRevision.has(parent)) return 0;
    return 1 + depth(byRevision.get(parent)!, seen.add(parent));
  };
  const rank = (i: ItemView) => Math.max(-1, ...own(i).map((p) => depth(p)));
  const when = (ps: PatchView[]) => ps.map((p) => r.landedAt[p.id] ?? "").sort().at(-1) ?? "";
  const newest = (a: { when: string; at: number }, b: { when: string; at: number }) => b.when.localeCompare(a.when) || b.at - a.at;
  const landed = unstacked
    .filter((i) => i.state === "landed" || (own(i).length > 0 && own(i).every((p) => isLanded(r, p))))
    .map((i) => ({ i, when: when(own(i)), at: rank(i) }))
    .sort(newest)
    .map((x) => x.i);
  const items = unstacked.filter((i) => !landed.includes(i));
  // A group's landed patch while another of its patches is still in review: listed with what landed, in its place.
  const partly = Object.values(r.patches).filter((p) => p.item !== undefined && !landed.some((i) => i.id === p.item) && !isDropped(r, p) && isLanded(r, p));
  const landedRows = [...landed.map((i) => ({ when: when(own(i)), at: rank(i), rows: itemRows(r, i, env, ix) })), ...partly.map((p) => ({ when: when([p]), at: depth(p), rows: [patchRow(r, p, env, ix)] }))].sort(newest);
  const pushes = Object.values(r.pushes).reverse();
  const planned = pushes.filter((p) => isWaiting(r, p));
  const rest = pushes.filter((p) => !planned.includes(p) && !(!p.rev && p.declined !== undefined));
  const active = [...planned, ...rest.filter((p) => !p.result)];
  const shownPlans = new Set(r.needsUser.map((n) => recoveryPlanFor(r, n)));
  const plans = r.recoveryPlans.filter((p) => !shownPlans.has(p));
  const recovering = jobsOf(r).all.filter((j) => j.item === undefined && j.endedAt === undefined && j.name === "recover");
  const one = stacks.length === 1 ? stacks[0] : undefined;
  const pushable = one !== undefined && livePatches(r, one).some((p) => p.revision !== undefined) && r.step !== "done";
  const asked = askedPush(r);
  const trySection = pushes.length > 0 || asked !== undefined || pushable;
  const tryCheck = one && trySection ? submitChecks(r, one, env).find((c) => c.try && !c.ok) : undefined;

  const repro = items.filter((i) => i.state === "waiting for a try repro");
  const toStack = items.filter((i) => i.state !== "waiting for a try repro");
  const open = toStack.filter((i) => itemBucket(r, i, env) !== "closed");
  const wipPatches = [...stacks.flatMap((s) => livePatches(r, s).filter((p) => !isDropped(r, p))), ...loose, ...[...repro, ...open].flatMap((i) => own(i).filter((p) => !isLanded(r, p)))];
  const patchless = [...repro, ...open].filter((i) => !own(i).some((p) => !isLanded(r, p))).length;
  const wip = [...stacks.flatMap((s) => livePatches(r, s).filter((p) => !isDropped(r, p))), ...loose].map((p) => p.item).concat([...repro, ...open].map((i) => i.id));
  const closedItems = items.filter((i) => (itemBucket(r, i, env) === "closed" && i.state !== "taken over") || r.movedTo?.[i.id] !== undefined);
  const taken = Object.values(r.items).filter((i) => i.state === "taken over" && r.movedTo?.[i.id] === undefined);
  const jobs = requestJobs(r);
  const running = new Map<string, number>();
  for (const j of jobs.filter((j) => j.endedAt === undefined)) running.set(jobLabel(j.name), (running.get(jobLabel(j.name)) ?? 0) + 1);
  const findings = findingsSection(r, env);
  const text = r.text.trim();
  const config = configEntries(r).filter(([k, v]) => !(k === "folders" && v === r.folder));
  const meta = r.metaBug && !(hasBug(r.metaBug) && (stacks.length || landed.length)) ? metaBugOf(r, env) : undefined;
  const optionalMeta = !meta && stacks.length ? optionalMetaBug(r, stacks) : undefined;
  const next = active.length ? undefined : nextPushLine(r);
  return {
    top: {
      ...(r.title && text.includes("\n") ? { text } : {}),
      ...(config.length ? { config: config.map(([k]) => ({ key: k, value: configValue(r.config[k]) })) } : {}),
      ...(r.splitInto ? { split: { into: r.splitInto } } : r.splitFrom ? { split: { from: r.splitFrom } } : {}),
      ...(meta ? { meta } : {}),
      ...(optionalMeta ? { optionalMeta } : {}),
    },
    ...(wip.length
      ? {
          wip: {
            count: { patches: wipPatches.length, items: new Set(wipPatches.map((p) => p.item ?? p.id)).size + patchless, patchless },
            cost: costOf(r, [...new Set(wip.flatMap((x) => (x === undefined ? [] : (r.items[x]?.jobs ?? []))))].map((j) => r.jobs[j]), env),
            ...(one ? { one: { stack: one.id, submit: submitControls(r, one, env, !trySection) } } : {}),
            stacks: stacks.map((s) => stackSection(r, s, env, ix, stacks.length > 1)),
            several: stacks.length > 1,
            loose: loose.map((p) => patchRow(r, p, env, ix)),
            repro: groupRows(r, repro, env, ix),
            ...(open.length ? { open: { ...(stacks.length || loose.length ? { head: notStackedHead(r, open) } : {}), rows: groupRows(r, toStack, env, ix) } } : {}),
          },
        }
      : {}),
    ...(landedRows.length
      ? {
          landed: {
            count: { patches: [...landed.flatMap((i) => own(i).filter((p) => isLanded(r, p))), ...partly].length, items: landed.length + new Set(partly.map((p) => p.item)).size },
            cost: costOf(r, [...new Set([...landed.map((i) => i.id), ...partly.map((p) => p.item!)])].flatMap((i) => r.items[i].jobs.map((j) => r.jobs[j])), env),
            rows: landedRows.flatMap((x) => x.rows),
          },
        }
      : {}),
    ...(taken.length ? { taken: { handOffs: r.handOffs.map((h) => ({ job: h.job, text: h.text, t: h.t })), rows: taken.flatMap((i) => itemRows(r, i, env, ix)) } } : {}),
    ...(closedItems.length ? { closed: { count: closedItems.length, cost: costOf(r, closedItems.flatMap((i) => i.jobs.map((j) => r.jobs[j])), env), rows: closedItems.flatMap((i) => itemRows(r, i, env, ix)) } } : {}),
    ...(findings ? { findings } : {}),
    rule: stacks.length > 0 || loose.length > 0 || items.length > 0 || landed.length > 0,
    ...(jobs.length ? { tasks: { count: jobs.length, cost: costOf(r, jobs, env), running: [...running] } } : {}),
    ...(trySection
      ? {
          pushes: {
            count: pushes.length,
            ...(tryCheck ? { check: tryCheck.text } : {}),
            ...(planned.length > 1 ? { approve: approveOf(r, planned) } : {}),
            pushable,
            ...(asked ? { asked } : {}),
            ...(next ? { next } : {}),
            quiet: active.length === 0,
          },
        }
      : {}),
    notes: [...r.notes.slice(-10).map((n) => ({ t: n.t, note: noteOf(n.text) })), ...plans.map((p) => ({ t: p.t, plan: planOf(r, p) }))].sort((a, b) => a.t.localeCompare(b.t)),
    answers: recoveryAnswers(r, env),
    recovering: recovering.map((j) => jobLine(r, j, env)),
  };
}

function configValue(v: unknown): string | string[] {
  const list = Array.isArray(v) ? v.map(inWords).filter(Boolean) : [];
  return list.length > 1 && list.some((x) => x.includes(" ")) ? list : inWords(v);
}

// A note's subject on one line, the rest when opened.
function noteOf(text: string): { title: string; body?: string } {
  const colon = text.indexOf(": ");
  return colon > 0 && colon < 80 ? { title: text.slice(0, colon), ...(text.slice(colon + 2) ? { body: text.slice(colon + 2) } : {}) } : { title: text };
}

// The try push of the stack you asked for (Push to try…), until a push is planned since: what it waits for. The planner
// plans it once every work item with a patch in the stack has settled or only waits for your answer.
function askedPush(r: RequestState): { text: string; state: string } | undefined {
  const asks = r.verifyAsked ?? [];
  const at = r.verifyAskedAt?.at(-1);
  const text = asks.at(-1);
  // The planner's own asks (a fix to verify) are its business.
  if (text === undefined || at === undefined || /^Verify the fix of .* found broken by it \(|, whose author changed its code since its last try push \(/.test(text)) return undefined;
  if (Object.values(r.pushes).some((p) => p.plannedAt !== undefined && p.plannedAt > at)) return undefined;
  const stacked = new Set(Object.values(r.stacks).flatMap((s) => s.order.map((pid) => r.patches[pid]?.item)));
  const asksYou = (i: ItemView) => r.needsUser.some((n) => n.item === i.id && (n.key.startsWith("question:") || n.key.startsWith("disagrees:") || n.key.startsWith("approve-push:")));
  const waiting = Object.values(r.items).filter((i) => stacked.has(i.id) && !SETTLED.includes(i.state) && !asksYou(i));
  const why = (i: ItemView) => r.needsUser.find((n) => n.item === i.id)?.action.toLowerCase() ?? i.state;
  const running = jobsOf(r).all.filter((j) => j.endedAt === undefined);
  // Its items' own pushes, still being planned (their jobs name the item, not the stack).
  const theirsPlanned = [...new Set(running.filter((j) => j.item !== undefined && stacked.has(j.item) && (j.purpose?.push !== undefined || /^(plan|try-branch):(asked|debug)/.test(j.purpose?.key ?? ""))).map((j) => j.item!))];
  const planning = running.some((j) => j.item === undefined && (j.purpose?.stack !== undefined || j.purpose?.push !== undefined));
  const state = waiting.length
    ? `planned once ${waiting.map((i) => `${groupLabel(r, i)} (${why(i)})`).join(", ")} ${waiting.length === 1 ? "is" : "are"} settled`
    : theirsPlanned.length
      ? `planned after ${theirsPlanned.map((i) => `the try push ${groupLabel(r, r.items[i])}'s author asked for`).join(", ")}, being planned now`
      : planning
        ? "being planned"
        : "not being planned, though nothing it waits for is left: tell the factory below";
  return { text, state };
}

function revisions(r: RequestState, patch: string): Revision[] {
  return jobsOf(r)
    .all.filter((j) => (j.purpose?.what === "revise-draft" && j.purpose.patch === patch) || (patch === "meta" && j.purpose?.what === "meta-draft" && j.purpose.key.includes(":revise:")))
    .map((j) => ({ state: j.endedAt === undefined ? "running" : j.exitCode === 0 ? "done" : "failed", ...(j.purpose!.reason === undefined ? {} : { reason: j.purpose!.reason }), t: j.startedAt, ...((j.said ?? j.outcome) ? { said: (j.said ?? j.outcome)! } : {}) }));
}

function metaBugOf(r: RequestState, env: ModelEnv): MetaBug {
  const m = r.metaBug!;
  if (hasBug(m)) return { t: "filed", bug: m.bug, ...(r.metaBug?.draft?.summary ? { summary: r.metaBug.draft.summary } : {}) };
  // Filed last: it depends on the stack's other bugs.
  const unfiled = Object.values(r.stacks)
    .flatMap((s) => s.order.map((id) => r.patches[id]).filter((p) => p !== undefined))
    .filter((p) => !isDropped(r, p) && p.bugDraft && !hasBug(p)).length;
  const required = Object.values(r.stacks).some((s) => stackNeedsMetaBug(s.order.map((id) => r.patches[id]).filter((p) => p !== undefined)));
  const link = m.draft ? bugDraftLink(r, "meta", m.draft, env) : undefined;
  return {
    t: "draft",
    required,
    unfiled,
    ...(m.draft ? { draft: { summary: m.draft.summary, description: m.draft.description, href: link!.href, data: link!.draft, leftOut: !unfiled && descriptionLeftOut(link!.href) } } : {}),
    revisions: revisions(r, "meta"),
  };
}

// Outside burndowns, there's no drafted meta bug: when nothing needs one, filing one to track the stack's bugs is up to
// you, and doesn't hold back submitting.
function optionalMetaBug(r: RequestState, stacks: StackView[]): OptionalMeta | undefined {
  if (r.metaBug || r.kind === "burndown") return undefined;
  const lead = stacks.some((s) => stackNeedsMetaBug(s.order.map((id) => r.patches[id]).filter((p) => p !== undefined))) ? "This stack needs a meta bug, for its annotation patches" : "A meta bug is optional here";
  const drafting = jobsOf(r).all.some((j) => j.name === "write-meta-bug" && j.endedAt === undefined);
  const unsettled = Object.values(r.items).filter((i) => !SETTLED.includes(i.state));
  return {
    lead,
    state: drafting ? { t: "drafting" } : r.metaDraftAsked ? { t: "waits", ...(unsettled.length ? { names: unsettled.map(itemShortName).join(", ") } : {}), many: unsettled.length > 1 } : { t: "button" },
  };
}

// Its header only when the request has several: one stack's title and buttons are the request's.
function stackSection(r: RequestState, s: StackView, env: ModelEnv, ix: Ix, header: boolean): StackSection {
  const patches = livePatches(r, s);
  // Commits their authors dropped from a fix still worked on; a closed item's are under Closed, with it.
  const dropped = patches.filter((p) => outOfLatestFix(r, p) && !(itemOf(r, p) && stateClass(itemOf(r, p)!.state) === "closed"));
  const meta = r.metaBug && hasBug(r.metaBug) ? r.metaBug : undefined;
  const submitted = patches.some((p) => p.revision !== undefined) && r.step !== "done";
  const stackFlags = r.needsUser.filter((n) => flagItemOf(r, n) === undefined && n.patch === undefined && n.stack === s.id && flagPlaceOf(r, n) !== undefined);
  const menu = header ? stackMenu(r, s) : undefined;
  return {
    id: s.id,
    ...(header
      ? {
          header: {
            ...(meta ? { bug: meta.bug!, title: r.metaBug?.draft?.summary ?? s.folder } : { title: s.folder }),
            branch: s.branch,
            ...(menu ? { menu } : {}),
            submit: { submitted, controls: submitControls(r, s, env) },
          },
        }
      : {}),
    flags: stackFlags.filter((n) => actionKind(n, r) !== "land").map((n) => flagOf(r, n, env)),
    // As Phabricator lists a stack: its top (last commit) first.
    rows: patchRows(r, patches.filter((p) => !isDropped(r, p)).reverse(), env, ix),
    land: stackFlags.filter((n) => actionKind(n, r) === "land").map((n) => flagOf(r, n, env)),
    dropped: dropped.map((p) => patchRow(r, p, env, ix)),
  };
}

// What needs you first, then what runs, what's ready and what waits.
const ORDER: Bucket[] = ["needs you", "working", "ready", "pending", "landed"];

function groupRows(r: RequestState, items: ItemView[], env: ModelEnv, ix: Ix): Row[] {
  const bucket = new Map(items.map((i) => [i.id, itemBucket(r, i, env)]));
  return ORDER.flatMap((b) => items.filter((i) => bucket.get(i.id) === b)).flatMap((i) => itemRows(r, i, env, ix));
}

// Once a group has a reviewed patch, the patch's row replaces the group's.
function itemRows(r: RequestState, i: ItemView, env: ModelEnv, ix: Ix): Row[] {
  const ps = rowPatches(r, i);
  return ps.length ? patchRows(r, ps, env, ix) : [itemRow(r, i, env)];
}

// Rows of patches in order, a fix's patches next to each other in one.
function patchRows(r: RequestState, ps: PatchView[], env: ModelEnv, ix: Ix): Row[] {
  const out: Row[] = [];
  for (let n = 0; n < ps.length; n++) {
    const run = [ps[n]];
    while (ps[n].item !== undefined && ps[n + 1]?.item === ps[n].item) run.push(ps[++n]);
    out.push(run.length > 1 ? fixRow(r, run, env, ix) : patchRow(r, run[0], env, ix));
  }
  return out;
}

// What its items not in the stack wait for: the stack takes new fixes once every item of its request is settled, all
// at once (one rewrite, one push).
export function notStackedHead(r: RequestState, open: ItemView[]): string {
  const ready = open.filter((i) => SETTLED.includes(i.state)).length;
  const unsettled = Object.values(r.items).filter((i) => !SETTLED.includes(i.state));
  if (!ready || !unsettled.length) return "Not in a stack yet";
  const names = unsettled.map(itemShortName);
  const what = names.length > 3 ? `${names.length} other items are` : `${names.join(", ")} ${names.length === 1 ? "is" : "are"}`;
  return `Not in the stack yet: ${ready === 1 ? "its fix joins" : `their ${ready} fixes join`} it once ${what} done too`;
}

// Verifying, with no push planned or on try: what the next one waits for (the stack changing: an item's fix, its
// reviews, the stack's), so it doesn't look stuck.
export function nextPushLine(r: RequestState): string | undefined {
  if (r.step !== "verify on try") return undefined;
  const name = (item: string | undefined) => (item === undefined ? "" : ` of ${r.items[item] ? itemShortName(r.items[item]) : item}`);
  const jobs = jobsOf(r).all.filter((j) => j.endedAt === undefined && j.kind !== "try-watch");
  const running = jobs.map((j) => `${jobLabel(j.name)}${name(j.item)}`);
  // An item's state, when none of its jobs runs (they say it already).
  const unsettled = Object.values(r.items).filter((i) => !SETTLED.includes(i.state) && !jobs.some((j) => j.item === i.id)).map((i) => `${itemShortName(i)} (${i.state})`);
  const waits = [...new Set([...running, ...unsettled])];
  if (!waits.length) return undefined;
  return `The next try push is planned once the stack is ready: waiting for ${waits.slice(0, 5).join(", ")}${waits.length > 5 ? ` and ${waits.length - 5} more` : ""}.`;
}

// ---------------------------------------------------------------------------------------------------------------
// Rows

function itemCost(r: RequestState, i: ItemView, env: ModelEnv): Cost {
  return costOf(r, i.jobs.map((j) => r.jobs[j]), env);
}

// Whether the factory may still be told to stop working on a group: the row's Close.
function closable(r: RequestState, i: ItemView, env: ModelEnv): boolean {
  const s = itemSentence(r, i, env);
  return !s.ask && s.cls !== "run" && !["fixed", "landed", "left as-is", "handed back", "taken over"].includes(i.state);
}

function debugCommits(i: ItemView): string[] {
  return i.state === "waiting for a try repro" ? ((i.lastReport?.report as { commits?: string[] } | undefined)?.commits ?? []) : [];
}

// In its ⋯ menu: a try push of its DEBUG commits, now; one of theirs waiting for your approval is replaced.
function debugPushEntry(r: RequestState, i: ItemView): Control | null {
  const commits = debugCommits(i);
  if (!commits.length) return null;
  const since = i.lastReport ? r.jobs[i.lastReport.job]?.endedAt : undefined;
  const own = jobsOf(r).all.findLast((j) => j.purpose && /^plan:debug:[0-9a-f]+$/.test(j.purpose.key) && j.purpose.items?.includes(i.id) && (since === undefined || j.startedAt >= since));
  const ownPushes = own ? Object.keys(r.pushes).filter((id) => id.startsWith(`debug-${own.purpose!.key.slice("plan:debug:".length)}-`)) : [];
  const waiting = ownPushes.find((id) => !r.pushes[id].rev && r.pushes[id].declined === undefined && r.needsUser.some((n) => n.key === `approve-push:${id}`));
  return pushDebugButton(i.id, commits.map((c) => c.slice(0, 12)), waiting);
}

// What's rarely needed on a row, in a ⋯ menu: submitting it alone or with those under it, checking Phabricator now,
// a try push of its DEBUG commits, its author's session in a terminal, dropping its group.
function rowMenu(r: RequestState, p: PatchView | undefined, item: ItemView | undefined, env: ModelEnv): Control[] {
  return [
    p ? singleSubmitEntry(r, p, env) : null,
    p ? submitUpToEntry(r, p, env) : null,
    p?.revision !== undefined && r.step !== "done" ? pollPhabButton() : null,
    item ? debugPushEntry(r, item) : null,
    item ? terminalControl(r, item.id, env) : null,
    p && item && closable(r, item, env) ? ({ t: "hand-back", item: item.id } as const) : null,
  ].filter((x) => x !== null);
}

function trustOf(r: RequestState, i: ItemView, env: ModelEnv): Trust | undefined {
  const inv = i.investigation;
  if (!inv) return undefined;
  const files = inv.files;
  const rp = inv.reproduction;
  return {
    item: i.id,
    ...(inv.evidence ? { evidence: { sources: [...new Set(inv.evidence.map((e) => e.source))], ...(files?.evidence ? { file: files.evidence } : {}) } } : {}),
    ...(rp
      ? {
          reproduction: {
            reproduced: !!rp.reproduced,
            ...(rp.where ? { where: rp.where } : {}),
            ...(rp.widened ? { widened: true } : {}),
            before: rp.before,
            ...(rp.after ? { after: rp.after } : {}),
            ...(files?.reproduction ? { file: files.reproduction } : {}),
            ...(files?.widening ? { widening: files.widening } : {}),
          },
        }
      : {}),
    // Reports from before evidence and reproduction were asked for: its author can still say.
    askEvidence: (!inv.files || !inv.reproduction) && itemBucket(r, i, env) !== "working" && hasAuthorSession(r, i.id),
  };
}

function itemRow(r: RequestState, i: ItemView, env: ModelEnv): ItemRow {
  const debug = debugCommits(i);
  const titles = debug.map((sha) => env.commitTitle?.(sha)).filter((t) => t !== undefined);
  const trust = trustOf(r, i, env);
  const ask = askBlock(r, i, env);
  return {
    t: "item",
    item: i.id,
    bucket: itemBucket(r, i, env),
    cls: rowClass(r, i, env),
    name: titles.length === debug.length && titles.length ? { debug: titles } : itemRef(r, i),
    title: i.group.task !== undefined ? i.group.message : [...i.group.tests, i.group.configs.join(", ")].join("\n"),
    ...(i.id === ANNOTATIONS_ITEM && !jobsOf(r).item(i.id).some((j) => j.endedAt === undefined) ? { redo: true as const } : {}),
    close: closable(r, i, env),
    menu: rowMenu(r, undefined, i, env),
    ...(debug.length ? { debug: debug.length } : {}),
    cost: itemCost(r, i, env),
    ...(trust ? { trust } : {}),
    ...(ask ? { ask } : {}),
  };
}

function bugLabel(r: RequestState, p: PatchView, env: ModelEnv): BugLabel {
  if (hasBug(p)) return { t: "bug", bug: p.bug };
  // Filed once its critical review passed: it may still be dropped.
  if (p.bugDraft && isDraft(r, p)) return { t: "pending" };
  if (p.bugDraft) return { t: "to-file", patch: p.id, ...bugDraftLink(r, p, p.bugDraft, env) };
  return p.item === ANNOTATIONS_ITEM ? { t: "meta" } : { t: "missing" };
}

function patchParts(r: RequestState, p: PatchView, env: ModelEnv, ix: Ix): PatchParts & { bugBoxShown: boolean; yours: NeedsUser[] } {
  const item = itemOf(r, p);
  // Patches sharing a bug draft have it filed once, from the first one's row.
  const first = sameBugDraft(r, p.id)[0];
  const bugBoxShown = !hasBug(p) && p.bugDraft !== undefined && first.id === p.id && !isDraft(r, p);
  const yours = r.needsUser.filter((n) => n.patch === p.id);
  // Resubmitting or posting replies: a line of the row; anything else it asks, in the box under it.
  const onLine = (n: NeedsUser) => ["resubmit", "reply"].includes(actionKind(n, r));
  const own = yours.filter((n) => flagItemOf(r, n) === undefined && flagPlaceOf(r, n) !== undefined);
  const why = ix.effort.get(p.id);
  const stat = env.diffStat?.(p);
  const d = p.bugDraft;
  return {
    patch: p.id,
    ...(p.revision ? { revision: p.revision } : {}),
    bug: bugLabel(r, first, env),
    ...(first.id === p.id ? {} : { same: { patch: first.id, title: first.title } }),
    title: patchTitle(p),
    fullTitle: p.title,
    hover: { ...(p.effort === undefined ? {} : { effort: p.effort }), ...(why ? { why } : {}), ...(stat ? { stat } : {}), menu: rowMenu(r, p, item, env) },
    flags: own.filter(onLine).map((n) => {
      const f = flagOf(r, n, env);
      return { key: n.key, action: n.action, ...(n.detail ? { detail: n.detail } : {}), ...(f.copy === undefined ? {} : { copy: f.copy }), controls: f.controls };
    }),
    rest: own.filter((n) => !onLine(n)).map((n) => flagOf(r, n, env)),
    ...(bugBoxShown && d ? { under: { product: d.product, component: d.component, summary: d.summary, description: d.description, leftOut: descriptionLeftOut(enterBugUrl(d, env)), revisions: revisions(r, p.id) } } : {}),
    bugBoxShown,
    yours,
  };
}

function parts(x: ReturnType<typeof patchParts>): PatchParts {
  const { bugBoxShown: _b, yours: _y, ...rest } = x;
  return rest;
}

// A ⚑ of the item other than filing its bug: what its sentence asks, with its own controls.
function otherFlag(r: RequestState, i: ItemView | undefined): boolean {
  return i !== undefined && r.needsUser.some((n) => flagItemOf(r, n) === i.id && actionKind(n, r) !== "file-bug");
}

function patchRow(r: RequestState, p: PatchView, env: ModelEnv, ix: Ix): PatchRow {
  const x = patchParts(r, p, env, ix);
  const item = itemOf(r, p);
  const landable = isLandable(r, p);
  const sentence = item ? itemSentence(r, item, env) : undefined;
  // The bug box stands for the item's controls while its bug is to be filed, unless another ⚑ of it is what its sentence asks.
  const controls = x.bugBoxShown && r.needsUser.some((n) => n.patch === p.id && actionKind(n, r) === "file-bug") && !otherFlag(r, item) ? null : sentence?.controls;
  // A group's question is asked once, on the row of its first patch; a blocked group's patch still in its stack counts.
  const stacked = new Set(Object.values(r.stacks).flatMap((st) => st.order));
  const mine = item === undefined ? [] : Object.values(r.patches).filter((y) => y.item === item.id && !isDropped(r, y));
  const asks = item !== undefined && (mine.find((y) => !isDraft(r, y) || stacked.has(y.id)) ?? mine[0]) === p;
  const block = item && asks ? askBlock(r, item, env) : undefined;
  const withFirst = controls !== null && controls !== undefined;
  const shown = block && (withFirst || block.more.length) ? block : undefined;
  const trust = item ? trustOf(r, item, env) : undefined;
  return {
    t: "patch",
    patch: p.id,
    ...(item ? { item: item.id } : {}),
    you: x.yours.some((n) => !selfReview(n, r)) || (asks && item !== undefined && r.needsUser.some((n) => flagItemOf(r, n) === item.id && !selfReview(n, r))),
    ...(item ? { bucket: patchBucket(r, item, [p], landable, env) } : landable ? { bucket: "landable" as const } : {}),
    parts: parts(x),
    ...(item ? { cost: itemCost(r, item, env) } : {}),
    ...(trust ? { trust } : {}),
    ...(shown || x.rest.length ? { ask: { ...(shown ? { block: shown } : {}), withFirst, rest: x.rest } } : {}),
  };
}

// A fix of several patches: one row, a line per patch in sight, what's the fix's (its state, evidence, question) once.
function fixRow(r: RequestState, ps: PatchView[], env: ModelEnv, ix: Ix): FixRow {
  const item = itemOf(r, ps[0])!;
  const xs = ps.map((p) => patchParts(r, p, env, ix));
  const sentence = itemSentence(r, item, env);
  const landable = ps.every((p) => isLandable(r, p));
  const controls = xs.some((x) => x.bugBoxShown) && r.needsUser.some((n) => ps.some((p) => n.patch === p.id) && actionKind(n, r) === "file-bug") && !otherFlag(r, item) ? null : sentence.controls;
  const block = askBlock(r, item, env);
  const withFirst = controls !== null;
  const shown = block && (withFirst || block.more.length) ? block : undefined;
  const rest = xs.flatMap((x) => x.rest);
  const trust = trustOf(r, item, env);
  return {
    t: "fix",
    item: item.id,
    you: xs.some((x) => x.yours.some((n) => !selfReview(n, r))) || r.needsUser.some((n) => flagItemOf(r, n) === item.id && !selfReview(n, r)),
    bucket: patchBucket(r, item, ps, landable, env),
    patches: xs.map(parts),
    cost: itemCost(r, item, env),
    ...(trust ? { trust } : {}),
    ...(shown || rest.length ? { ask: { ...(shown ? { block: shown } : {}), withFirst, rest } } : {}),
  };
}

// What its authors found outside its scope and didn't fix, each from its item's latest report: those not sent yet
// become a request of their own on your click. Sent ones say where they went.
function findingsSection(r: RequestState, env: ModelEnv): Sections["findings"] {
  // One fixed here is a work item of this request now: listed with the others, not here.
  // Those up to you first, then the others; the most recent first in each (a job id sorts by its start).
  const listed = findingsOf(r)
    .filter((f) => f.sentTo !== r.id)
    .sort((a, b) => Number(isOpen(b)) - Number(isOpen(a)) || b.job.localeCompare(a.job) || a.key.localeCompare(b.key));
  if (!listed.length) return undefined;
  const unsent = listed.filter(isOpen);
  // Items still investigating may find more: said, not waited for.
  const working = Object.values(r.items).filter((i) => !SETTLED.includes(i.state)).length;
  return {
    count: listed.filter((f) => !f.dropped).length,
    working,
    unsent: unsent.length,
    ...(unsent.length ? { plan: planFindingsButton(unsent.length) } : {}),
    rows: listed.map((f) => findingRow(r, f, env)),
  };
}

function findingRow(r: RequestState, f: FindingEntry, env: ModelEnv): FindingRow {
  const i = r.items[f.item];
  const open = isOpen(f);
  return {
    t: "finding",
    key: f.key,
    open,
    dropped: f.dropped === true,
    ...(f.filed !== undefined ? { filed: f.filed } : {}),
    ...(f.sentTo ? { sentTo: f.sentTo } : {}),
    title: f.title,
    item: f.item,
    itemName: i ? itemShortName(i) : f.item,
    known: i !== undefined,
    text: f.text,
    tests: i?.group.tests ?? [],
    // A finding that goes on a bug of its own, for someone else: Bugzilla's form prefilled, not assigned to you; back
    // here, bug-watch.js finds the bug you filed and the finding is on it. Only where its author said which component.
    ...(open && f.product && f.component
      ? {
          file: {
            href: enterBugUrl({ product: f.product, component: f.component, summary: f.title, description: f.text, ...(f.bugType ? { bugType: f.bugType } : {}) }, { ...env, bugzillaEmail: undefined }),
            watched: JSON.stringify({ request: r.id, patch: `finding:${f.key}`, summary: f.title, title: f.title }),
            product: f.product,
            component: f.component,
          },
        }
      : {}),
  };
}
