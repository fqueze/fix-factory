// What a work item's or patch's row says of where it stands: its icon (and what it means), and its state line, as
// segments the page joins with " · ". Keyed by the row's fold: item-<id>, patch-<id>, fix-<item> (a fix of several
// patches: its line), with each patch of such a fix's own line (its review, landable…) by patch id.
import { REQUEST_STEPS } from "../../server/commands.ts";
import { flagItemOf, flagPlaceOf } from "../../server/pages/actions.ts";
import { actionKind, isDraft, isDropped, isLandable, isLanded, itemOf, landoReady, stackOfPatch, stateClass, type StateClass } from "../../server/pages/common.ts";
import { outOfLatestFix } from "../../state/patch-ids.ts";
import { reviewStatus, unapproved } from "../../state/approval.ts";
import type { ItemView, NeedsUser, PatchView, RequestState, ReviewerStatus } from "../../types.ts";
import type { ModelEnv } from "./env.ts";
import { itemBucket, itemStatus, type Bucket, type ItemStatus } from "./progress.ts";

// The tests of an item, linked: by their path under the request's folder, or the item's message when it isn't a
// test failure.
export interface ItemRef {
  tests: string[];
  folder?: string; // the request's
  itemFolder: string;
  task?: true; // not a test failure: its message names it
  message: string;
}

export type Segment =
  | { t: "status"; status: ItemStatus } // an item's sentence, with what it adds
  | { t: "text"; text: string; tag?: "span" | "b"; cls?: string; title?: string }
  | { t: "fixes"; items: ItemRef[] } // fixes <b>its item</b> and <b>those it covers</b>
  | { t: "for"; item: ItemRef } // the tests a DEBUG commit is for
  | { t: "landable"; lando?: number } // its word linked to Lando, when Lando can land it
  | { t: "up to date"; since: string } // Phabricator's latest diff has its code
  | { t: "review"; what: string; reviewers: { name: string; status: ReviewerStatus["status"] }[] };

export interface RowState {
  cls: StateClass;
  tip: string; // what its icon means
  state: Segment[];
}

export interface Rows {
  rows: Record<string, RowState>; // by fold
  lines: Record<string, Segment[]>; // a fix's patch lines, by patch
}

export function itemRef(r: RequestState, i: ItemView): ItemRef {
  return { tests: i.group.tests, ...(r.folder === undefined ? {} : { folder: r.folder }), itemFolder: i.folder, ...(i.group.task !== undefined ? { task: true as const } : {}), message: i.group.message };
}

// What a work item's or patch's icon means.
export const ICON_TIPS: Record<StateClass, string> = {
  run: "The factory is working on it",
  wait: "Waiting",
  choose: "Up to you: nothing happens to it until you choose",
  find: "Needs you",
  ok: "Ready: nothing left for the factory to do",
  closed: "Closed: dropped, left as-is or handed back",
  accepted: "Accepted on Phabricator",
  review: "Needs review on Phabricator",
  landed: "Landed (closed on Phabricator)",
  abandoned: "Abandoned on Phabricator",
  handedover: "Handed over to someone else",
  draft: "You approved it",
  selfreview: "Needs your review",
  resubmit: "To resubmit: it changed since Phabricator got it",
  dropped: "Dropped by you: the factory stopped working on it",
};

// A closed item's icon, in words: what closed it.
export function closedTip(r: RequestState, i: ItemView): string | undefined {
  if (r.movedTo?.[i.id]) return `Moved to ${r.movedTo[i.id]}`;
  if (i.state === "taken over") return "Taken over by you";
  if (i.state === "handed back") return "Dropped by you: the factory stopped working on it";
  if (i.state === "left as-is") return `Left as-is${i.detail ? `: ${i.detail}` : ""}`;
  return undefined;
}

// A waiting row's icon says what it waits for: its own sentence.
export function waitTip(r: RequestState, i: ItemView, env: ModelEnv): string | undefined {
  const s = itemStatus(r, i, env);
  if (s.cls !== "wait") return undefined;
  return s.text.replace(/^./, (c) => c.toUpperCase());
}

// A ready patch on Phabricator gets its icon there: accepted (✓), waiting for review (</>), landed (☑); an abandoned
// one, ✈, whatever its item.
export function phabClass(p: PatchView, cls: StateClass, env: ModelEnv): StateClass {
  if (p.review?.status === "abandoned") return "abandoned";
  if (cls !== "ok") return cls;
  // Not submitted yet: Phabricator's draft once you self-reviewed it.
  if (p.revision === undefined) return reviewStatus(p, env.fingerprint) === "approved" ? "draft" : "selfreview";
  // Submitted, its review not read yet, or a draft Phabricator hasn't sent its reviewers yet: waiting for review.
  return ({ published: "landed", accepted: "accepted", "needs-review": "review", draft: "review" } as const)[p.review?.status as "published" | "accepted" | "needs-review" | "draft"] ?? (p.review === undefined ? "review" : cls);
}

// A fix's row: its least advanced patch's (one accepted while another waits for review waits for review).
export function fixClass(ps: PatchView[], cls: StateClass, env: ModelEnv): StateClass {
  const rank: StateClass[] = ["selfreview", "draft", "review", "accepted", "landed"];
  const classes = ps.map((p) => phabClass(p, cls, env));
  return classes.reduce((a, b) => (rank.includes(a) && rank.includes(b) && rank.indexOf(b) < rank.indexOf(a) ? b : a));
}

// A ready item's row, by its patches: landable, to review while one not submitted yet waits for your self-review.
export function patchBucket(r: RequestState, i: ItemView, ps: PatchView[], landable: boolean, env: ModelEnv): Bucket {
  const b = itemBucket(r, i, env);
  if (b !== "ready") return b;
  if (landable) return "landable";
  return ps.some((p) => p.revision === undefined && reviewStatus(p, env.fingerprint) !== "approved") ? "to review" : b;
}

export function rowClass(r: RequestState, i: ItemView, env: ModelEnv): StateClass {
  // Closed: ✈ handed over to someone else (moved, taken over by you), ✕ dropped by you or closed.
  if (i.state === "taken over" || r.movedTo?.[i.id]) return "handedover";
  if (i.state === "handed back") return "dropped";
  if (itemStatus(r, i, env).cls === "closed") return "abandoned";
  return itemBucket(r, i, env) === "ready" ? "ok" : itemStatus(r, i, env).cls;
}

// The patches an item's rows show, in order: once it has a patch in a stack, those; else its others; else its drafts
// (their critical review hasn't passed). None: the item's own row.
export function rowPatches(r: RequestState, i: ItemView): PatchView[] {
  // A commit its author squashed away stays a patch of the item, outside every stack, while a sibling is in one.
  const stacked = new Set(Object.values(r.stacks).flatMap((s) => s.order));
  // Closed with its fix in the stack: its row is its patches', with why it was closed, under Closed.
  const closed = stateClass(i.state) === "closed" && i.state !== "taken over";
  const own = Object.values(r.patches).filter((p) => p.item === i.id && !isDraft(r, p) && (closed ? stacked.has(p.id) && !outOfLatestFix(r, p) : !isDropped(r, p)));
  const live = own.some((p) => stacked.has(p.id)) ? own.filter((p) => stacked.has(p.id)) : own;
  return live.length ? live : Object.values(r.patches).filter((p) => p.item === i.id && isDraft(r, p) && !isDropped(r, p));
}

// Its own ⚑s: what it waits for you to do (resubmit after review fixes, file its bug…), and those of them about no item.
function patchFlags(r: RequestState, p: PatchView): { yours: NeedsUser[]; own: NeedsUser[]; onLine: (n: NeedsUser) => boolean } {
  const yours = r.needsUser.filter((n) => n.patch === p.id);
  // Resubmitting or posting replies: a line of the row; anything else it asks, in the box under it.
  const onLine = (n: NeedsUser) => ["resubmit", "reply"].includes(actionKind(n, r));
  return { yours, own: yours.filter((n) => flagItemOf(r, n) === undefined && flagPlaceOf(r, n) !== undefined), onLine };
}

export function patchClass(r: RequestState, p: PatchView, env: ModelEnv): StateClass {
  const item = itemOf(r, p);
  return patchFlags(r, p).own.some((n) => actionKind(n, r) === "resubmit") ? "resubmit" : phabClass(p, item ? rowClass(r, item, env) : isLandable(r, p) ? "ok" : "wait", env);
}

// Where its review stands, whether it can land, what you need to do about it.
export function patchStatus(r: RequestState, p: PatchView, env: ModelEnv): Segment[] {
  const { yours, own, onLine } = patchFlags(r, p);
  const out: (Segment | null)[] = [
    // Landable first; its reviewers whenever it's on Phabricator, submitted with the rest or before them.
    isLandable(r, p) ? { t: "landable", ...(landoReady(r, p) ? { lando: p.revision! } : {}) } : null,
    p.review ? { t: "review", what: reviewWord(p), reviewers: p.review.reviewers.map((x) => ({ name: x.name, status: x.status })) } : null,
    // Nothing to resubmit (the planner asks once its code differs from Phabricator's): said, with when it got there.
    p.review?.diff && p.review.status !== "published" && !r.needsUser.some((n) => n.patch === p.id && n.key.startsWith("resubmit:"))
      ? { t: "up to date", since: p.review.diff.created }
      : null,
    backout(r, p),
    approval(r, p, env),
    r.tryNeeded?.[p.id] && !r.tryNeeded[p.id].verified ? { t: "text", text: "needs a green try push", cls: "bad", title: `Not landable yet: it was changed for ${r.tryNeeded[p.id].why}, and no green try push has carried that change since` } : null,
    ...yours.filter((n) => (!own.includes(n) || !onLine(n)) && actionKind(n, r) !== "file-bug").map((n): Segment => ({ t: "text", text: n.action, tag: "b", cls: "you" })),
  ];
  return out.filter((x) => x !== null);
}

function reviewWord(p: PatchView): string {
  const rv = p.review!;
  return rv.status === "accepted"
    ? "accepted"
    : rv.reviewers.some((x) => x.status === "blocking")
      ? "changes requested"
      : (({ "needs-review": "waiting for review", draft: "submitted", published: "landed", abandoned: "abandoned" }) as Record<string, string>)[rv.status] ?? rv.status;
}

function approval(r: RequestState, p: PatchView, env: ModelEnv): Segment | null {
  // On Phabricator: resubmitted from its interdiff, with no approval.
  if (isLanded(r, p) || isDropped(r, p) || !stackOfPatch(r, p.id) || p.revision !== undefined) return null;
  const status = reviewStatus(p, env.fingerprint);
  if (status === "approved") return { t: "text", text: "ready", cls: "approved", title: "You approved it: ready to submit" };
  if (!unapproved([p], env.fingerprint).length) return null;
  if (status === "changed") return { t: "text", text: "changed since you approved it", cls: "sub", title: "You approved an earlier version; it's submitted once you approve this one" };
  return REQUEST_STEPS.indexOf(r.step) >= REQUEST_STEPS.indexOf("submit") ? { t: "text", text: "needs your review", cls: "sub", title: "Review it and approve it: the stack is submitted once every patch is approved" } : null;
}

function backout(r: RequestState, p: PatchView): Segment | null {
  const b = r.backouts[p.id];
  if (!b || p.review?.status === "published") return null;
  const state = !b.culprit ? "backed out with another patch: it can land again" : b.verified ? "backed out, its fix green on try: it can land again" : "backed out: its fix needs a green try run first";
  return { t: "text", text: state, cls: "bad", title: b.reason.split("\n")[0] };
}

function itemRow(r: RequestState, i: ItemView, env: ModelEnv): RowState {
  const cls = rowClass(r, i, env);
  // Named by the DEBUG commits it waits with, the tests in its state.
  const debug = i.state === "waiting for a try repro" ? ((i.lastReport?.report as { commits?: string[] } | undefined)?.commits ?? []) : [];
  const named = debug.length > 0 && debug.every((sha) => env.commitTitle?.(sha) !== undefined);
  const status: Segment = { t: "status", status: itemStatus(r, i, env) };
  return {
    cls,
    tip: closedTip(r, i) ?? (cls === "abandoned" ? "Closed without a fix" : (waitTip(r, i, env) ?? ICON_TIPS[cls])),
    state: named ? [status, { t: "for", item: itemRef(r, i) }] : [status],
  };
}

function patchRow(r: RequestState, p: PatchView, env: ModelEnv): RowState {
  const item = itemOf(r, p);
  const cls = patchClass(r, p, env);
  // Your approval, when its icon shows something else (its item waiting for the stack's try push).
  const approvedByYou = p.revision === undefined && cls !== "draft" && reviewStatus(p, env.fingerprint) === "approved";
  const tip = item && p.review?.status !== "abandoned" ? (closedTip(r, item) ?? (cls === "wait" ? `${approvedByYou ? "You approved it; " : ""}${waitTip(r, item, env)}` : undefined)) : undefined;
  // "in the stack" says nothing a patch row in its stack's section doesn't. Landed, its item's state (another patch's)
  // is left out.
  const own: Segment | null =
    !item || isLanded(r, p) || item.state === "in stack" || item.state === "landed" || (item.state === "waiting for review" && p.review)
      ? null
      : item.state === "waiting for review" && p.revision === undefined
        ? { t: "text", text: "reviewed, not submitted yet" }
        : { t: "status", status: itemStatus(r, item, env) };
  const state: (Segment | null)[] = [own, approvedByYou ? { t: "text", text: "approved by you" } : null, ...patchStatus(r, p, env), item ? fixes(r, item, [p]) : null];
  return { cls, tip: tip ?? ICON_TIPS[cls], state: state.filter((x) => x !== null) };
}

// What a fix fixes: its item, and those whose own fix was dropped because this one fixes them too.
function fixes(r: RequestState, i: ItemView, ps: PatchView[]): Segment {
  const covered = Object.values(r.items).filter((x) => ps.some((p) => x.coveredBy === p.id));
  return { t: "fixes", items: [i, ...covered].map((x) => itemRef(r, x)) };
}

export function fixRowState(r: RequestState, i: ItemView, ps: PatchView[], env: ModelEnv): RowState {
  const cls = fixClass(ps, rowClass(r, i, env), env);
  const own: Segment | null = i.state === "in stack" || i.state === "landed" || i.state === "waiting for review" ? null : { t: "status", status: itemStatus(r, i, env) };
  return { cls, tip: closedTip(r, i) ?? (cls === "wait" ? (waitTip(r, i, env) ?? ICON_TIPS[cls]) : ICON_TIPS[cls]), state: [own, fixes(r, i, ps)].filter((x) => x !== null) };
}

export function buildRows(r: RequestState, env: ModelEnv): Rows {
  const rows: Record<string, RowState> = {};
  const lines: Record<string, Segment[]> = {};
  for (const i of Object.values(r.items)) {
    rows[`item-${i.id}`] = itemRow(r, i, env);
    const ps = rowPatches(r, i);
    if (ps.length > 1) {
      rows[`fix-${i.id}`] = fixRowState(r, i, ps, env);
      for (const p of ps) lines[p.id] = patchStatus(r, p, env);
    }
  }
  for (const p of Object.values(r.patches)) rows[`patch-${p.id}`] = patchRow(r, p, env);
  return { rows, lines };
}
