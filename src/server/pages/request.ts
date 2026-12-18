import { basename } from "node:path";
import { ANNOTATIONS_ITEM, needsMetaBug as stackNeedsMetaBug, sameBugDraft } from "../../state/meta-bug.ts";
import { md, remarkup } from "./md.ts";
import { capitalized, frontmatter, type Frontmatter } from "./remarkup.ts";
import { findingsOf, isOpen, type FindingEntry } from "../../state/issue-findings.ts";
import { REQUEST_STEPS } from "../commands.ts";
import type { BugDraft, InlineComment, ItemId, ItemView, PatchId, JobView, NeedsUser, PatchView, PushView, Regression, RequestState, ReviewPatchReport, ReviewerStatus, StackView } from "../../types.ts";
import { reviewStatus, unapproved } from "../../state/approval.ts";
import { isAnswered } from "../../state/landing.ts";
import { escapeHtml, html, join, raw, type Html } from "../html.ts";
import { actionsSummary, flagCopy, flagPlaceOf, renderAction, recoveryAnswers, pollPhabButton, pushDebugButton, terminalButton, verifyStackButton, verifyStackBox, redoAnnotationsButton, approvePushControls, bugBox, continueBox, copyButton, handBackButton, flagControls, flagItemOf, planFindingsButton, fixFindingButton, dropFindingButton, fileFindingButton, flagText, plannedLabel, recoveryPlanFor, hasAuthorSession, stackViewerLink, submitControls, singleSubmitEntry, submitUpToEntry, summaryId, untakenFix } from "./actions.ts";
import { answerTo } from "../review-annotations.ts";
import { SETTLED, SUBMIT_HOLD_MS, TERMINAL } from "../../orchestrator/next.ts";
import { outOfLatestFix } from "../../state/patch-ids.ts";
import { shortHash } from "../../orchestrator/plan.ts";
import { groupJobs, jobLine } from "./activity.ts";
import { flagAsk, itemBucket, itemSentence, needsYouDetail, needsYouLine, progressLine, requestProgress, submittedDetail, type Bucket } from "./progress.ts";
import {
  actionKind,
  bugUrl,
  commandFields,
  elapsed,
  stackOfPatch,
  descriptionLeftOut,
  enterBugUrl,
  bugDraftData,
  metaBugUrl,
  foldContent,
  formatCost,
  formatDate,
  groupLabel,
  itemShortName,
  linkRequestText,
  groupLinks,
  hasBug,
  isDraft,
  isDropped,
  isLandable,
  landedOutside,
  landoReady,
  landoUrl,
  jobLabel,
  itemOf,
  needsMetaBug,
  needsYou,
  plural,
  patchTitle,
  phabUrl,
  PHAB_ICON,
  profileUrl,
  pushName,
  pushStatus,
  costOf,
  requestCost,
  shownCost,
  requestName,
  requestUrl,
  routeOutcome,
  sectionOf,
  stackPatches,
  stateClass,
  pushResultClass,
  pushUrl,
  type RenderContext,
  type StateClass,
  regressionStatus,
  selfReview,
  isLanded,
  itemFileLink,
  firstOf,
  submitChecks,
  jobsOf,
  renderScope,
  scoped,
} from "./common.ts";

// One line per request; the body only when expanded, so the overview stays small.
export function renderRequest(r: RequestState, ctx: RenderContext, open = ctx.open?.includes(r.id) ?? false): Html {
  return renderScope(() => renderRequestIn(r, ctx, open));
}

function renderRequestIn(r: RequestState, ctx: RenderContext, open: boolean): Html {
  const needs = needsYou(r);
  const cost = requestCost(r, ctx);
  const summary = requestSummary(r);
  const progress = requestProgress(r, ctx);
  // One stack: its buttons are the request's, at the top right, and its meta bug, once filed, names the request.
  const stacks = liveStacks(r);
  const one = stacks.length === 1 ? stacks[0] : undefined;
  const meta = r.metaBug && hasBug(r.metaBug) ? r.metaBug : undefined;
  return html`<details class="req${needs ? " needs" : ""}" id="req-${r.id}" data-request="${r.id}" data-section="${sectionOf(r)}"${open ? html` open` : null}>
    <summary>
      <span class="rname">${meta ? html`<a class="bug" href="${bugUrl(meta.bug!)}" target="_blank" rel="noopener">Bug ${meta.bug}</a> ${r.metaBug!.draft?.summary ?? requestName(r)}` : requestName(r)}</span>
      <span class="rsum"><span class="rprog">${progressLine(progress, submittedDetail(r, ctx), true, "", true)}</span>${summary ? ` · ${summary}` : null}</span>
      <span class="rline">${needsYouLine(progress, needsYouDetail(r, progress))}${r.title && r.text.trim() ? html`<span class="rprompt" title="${r.text}">${linkRequestText(r.text.trim().split("\n")[0])}</span>` : null}</span>
      <span class="rright">${cost > 0 ? html`<a class="cost hide-sm" href="${profileUrl(ctx, r.id)}" target="_blank" rel="noopener" title="What the agents of this request cost so far: its profile">${formatCost(cost)}</a>` : null}</span>
      ${one ? html`<span class="rmenu">${stackMenu(r, one, ctx)}</span>` : null}
      ${actionsSummary(r, ctx)}
    </summary>
    ${
      // Active ones come with their rows (what they hold is fetched as it opens); queued and finished ones when opened.
      open || sectionOf(r) === "active" ? reopen(renderRequestBody(r, ctx), ctx.openFolds?.get(r.id)) : html`<div class="rbody" data-lazy><a href="${requestUrl(r.id)}">Open this request</a></div>`
    }
  </details>`;
}

// What the progress bar of its groups doesn't say: what became of unrouted text, the config being written, what the
// request's own jobs do, try.
export function requestSummary(r: RequestState): string {
  const parts: string[] = [];
  if (r.kind === "unrouted") {
    parts.push(r.step === "done" ? routeOutcome(r) : "not routed yet: a new request, or more for an active one?");
  } else if (r.step === "request") {
    const keys = configEntries(r).map(([k]) => k);
    parts.push(keys.length ? `config: ${keys.join(", ")}` : "turning the request into a config");
  }
  // Polling Phabricator is said in its ⋯ menu.
  const own = jobsOf(r).all.filter((j) => j.item === undefined && j.endedAt === undefined && j.purpose?.push === undefined && j.name !== "phab.ts poll");
  parts.push(...new Set(own.map((j) => jobLabel(j.name))));
  // Once submitted, its progress says where its revisions stand, not try.
  const submitted = Object.values(r.patches).some((p) => p.revision !== undefined && !isDropped(r, p));
  if (r.step === "done" || (submitted && REQUEST_STEPS.indexOf(r.step) >= REQUEST_STEPS.indexOf("review comments"))) return parts.join(" · ");
  // Declined pushes say nothing about try; the last one made does, or one waiting for you.
  const pushes = Object.values(r.pushes).filter((p) => p.declined === undefined);
  const running = pushes.filter((p) => p.rev && p.result === undefined);
  const last = pushes.filter((p) => p.rev).at(-1) ?? pushes.at(-1);
  if (running.length > 1) {
    const sum = (k: "done" | "total" | "failures") => running.reduce((n, p) => n + (p.progress?.[k] ?? 0), 0);
    parts.push(`try: ${running.length} pushes, ${sum("done")}/${sum("total")}, ${plural(sum("failures"), "failure")}`);
  } else if (last) {
    // Its counts: the failed jobs are listed with the push.
    parts.push(`try: ${pushStatus(last).split(": ")[0]}`);
  }
  return parts.join(" · ");
}

// What landed, newest first: the first five, the others a click away (with the page: they're few). Its heading folds
// it all (client.js), the fold remembered as an open one is.
function landedSection(r: RequestState, ctx: RenderContext, rows: Html[], cost: { usd: number; running: boolean }, count: { patches: number; items: number }): Html {
  const rest = rows.slice(LANDED_SHOWN);
  return foldSection(r, ctx, "landed", "landed-section", sectionHead("Landed", count.patches, cost, null, null, patchesOf(count)), () => html`<div class="landed-rows compact-rows"><div class="rows">${rows.slice(0, LANDED_SHOWN)}</div>${
    rest.length ? html`<details class="fold rest" data-fold="landed-rest"><summary>+${rest.length} more</summary><div class="rows">${rest}</div></details>` : null
  }</div>`);
}

// A section's count, its patches, said with the work items they're from.
function patchesOf(c: { patches: number; items: number; patchless?: number }): string {
  return `${plural(c.patches, "patch", "patches")} from ${plural(c.items - (c.patchless ?? 0), "work item")}${c.patchless ? `, and ${plural(c.patchless, "work item")} without a patch yet` : ""}`;
}

// The try push of the stack you asked for (Push to try…), until a push is planned since: what it waits for. The planner
// plans it once every work item with a patch in the stack has settled or only waits for your answer.
function askedPush(r: RequestState): Html | null {
  const asks = r.verifyAsked ?? [];
  const at = r.verifyAskedAt?.at(-1);
  const text = asks.at(-1);
  // The planner's own asks (a fix to verify) are its business.
  if (text === undefined || at === undefined || /^Verify the fix of .* found broken by it \(|, whose author changed its code since its last try push \(/.test(text)) return null;
  if (Object.values(r.pushes).some((p) => p.plannedAt !== undefined && p.plannedAt > at)) return null;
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
  return html`<div class="asked-push">You asked for a try push of the stack: “${text}” <span class="sub">· ${state}</span></div>`;
}

// A section open unless you folded it, clicking its heading (client.js): that fold remembered as an open one is.
// Lookups each push row makes for each of its tests, or each patch row, built once per render of a request (a request
// has thousands of jobs): its author runs by push and item, the items sent each push's failures, its items by test, the
// effort estimate of each patch.
// Those of the request being rendered: built anew for another.
interface RenderIndexes {
  r?: RequestState;
  tryRuns?: Map<string, JobView>;
  routed?: Map<string, Set<ItemId>>;
  items?: Map<string, ItemView[]>;
  effort?: Map<PatchId, JobView>;
}
let renderIndexes: RenderIndexes = {};
function indexes(r: RequestState): RenderIndexes {
  if (renderIndexes.r !== r) renderIndexes = { r };
  return renderIndexes;
}

function foldSection(r: RequestState, ctx: RenderContext, name: string, cls: string, head: Html, body: () => Html): Html {
  const folded = ctx.openFolds?.get(r.id)?.has(`${name}-folded`) ?? false;
  // A fold asked for alone, from another section: this one's rows aren't on the way to it.
  const elsewhere = ctx.onlyFold !== undefined && !ctx.insideFold && ctx.onlyFoldWithin !== undefined && !ctx.onlyFoldWithin.has(`${name}-folded`);
  return html`<div class="sec ${cls}${folded ? " folded" : null}" data-fold="${name}-folded"><h3 class="sec-head">${head}</h3><div class="sec-body">${elsewhere ? null : body()}</div></div>`;
}

// A section's heading, Landed's or Closed's: what's in it, how many, and their cost where its rows have theirs.
// beforeCost: at its right end, before its cost.
// tip: what its count counts, when it isn't plain (patches from how many work items).
function sectionHead(name: string, n: number, cost?: { usd: number; running: boolean }, extra?: Html | null, beforeCost?: Html | null, tip?: string): Html {
  return html`<span class="sec-name"${tip ? html` title="${tip}"` : null}>${name} (${n})</span>${extra ?? null}${beforeCost ?? null}${cost && cost.usd > 0 ? html`<span class="sec-cost">${shownCost(cost)}</span>` : null}`;
}
const LANDED_SHOWN = 5;

// A landed patch leaves its stack, for the Landed section; a stack with nothing left isn't shown.
function liveStacks(r: RequestState): StackView[] {
  return Object.values(r.stacks).filter((s) => livePatches(r, s).length > 0);
}

// The folds you had open come open, as client.js would reopen them: a reload doesn't flash them collapsed.
function reopen(body: Html, folds: Set<string> | undefined): Html {
  if (!folds?.size) return body;
  const escaped = new Set([...folds].map(escapeHtml));
  return raw(
    body.value
      .replace(/<details\b[^>]*\bdata-fold="([^"]*)"[^>]*>/g, (tag, fold: string) => (escaped.has(fold) && !/\sopen[\s>]/.test(tag) ? `${tag.slice(0, -1)} open>` : tag))
      // A long diff you showed whole (diff).
      .replace(/<div class="clip" data-fold="([^"]*)">/g, (tag, fold: string) => (escaped.has(fold) ? `<div class="clip shown" data-fold="${fold}">` : tag)),
  );
}

export function renderRequestBody(r: RequestState, ctx: RenderContext): Html {
  renderIndexes = { r };
  const back = requestUrl(r.id);
  const stacks = liveStacks(r);
  const stacked = new Set(Object.values(r.stacks).flatMap((s) => s.order));
  // Not by a patch the stack doesn't show (its item closed, its author dropped it): that item is listed elsewhere.
  const stackedItems = new Set(stacks.flatMap((s) => livePatches(r, s).filter((p) => !isDropped(r, p)).map((p) => p.item)));
  // Patches without a group (annotation patches) get a row of their own.
  const loose = Object.values(r.patches).filter((p) => !stacked.has(p.id) && itemOf(r, p) === undefined);
  const unstacked = Object.values(r.items).filter((i) => !stackedItems.has(i.id));
  // The abandoned groups come last, after what landed.
  const own = (i: ItemView) => Object.values(r.patches).filter((p) => p.item === i.id && !isDropped(r, p));
  // Groups whose patches landed have left their stack.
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
  const landedRows = [...landed.map((i) => ({ when: when(own(i)), at: rank(i), row: itemRows(r, i, ctx) })), ...partly.map((p) => ({ when: when([p]), at: depth(p), row: patchRow(r, p, ctx) }))].sort(newest);
  // Newest first, as on Treeherder; those waiting for you are the newest anyway.
  const pushes = Object.values(r.pushes).reverse();
  const planned = pushes.filter((p) => isWaiting(r, p));
  const declined = pushes.filter((p) => !p.rev && p.declined !== undefined);
  const rest = pushes.filter((p) => !planned.includes(p) && !declined.includes(p));
  // In sight: the pushes waiting for you or running; the finished ones are a click away.
  const active = [...planned, ...rest.filter((p) => !p.result)];
  const finished = rest.filter((p) => p.result);
  const shownPlans = new Set(r.needsUser.map((n) => recoveryPlanFor(r, n)));
  const plans = r.recoveryPlans.filter((p) => !shownPlans.has(p));
  // What you told the factory in the box below is worked on right above it; the request's other running jobs are
  // said on its Tasks line.
  const recovering = jobsOf(r).all.filter((j) => j.item === undefined && j.endedAt === undefined && j.name === "recover");
  // Under the prompt, before the body: what your request said, the request it was split from or into, its meta bug.
  const top = [textLine(r), configLine(r), splitLine(r), r.metaBug && !(hasBug(r.metaBug) && (stacks.length || landed.length)) ? metaBugLine(r, back, ctx) : stacks.length ? optionalMetaBug(r, stacks, ctx) : null].filter((x) => x !== null);
  // One stack: Push to try… and how try stands on the Try pushes heading, its moz-phab button on Work in progress's.
  const one = stacks.length === 1 ? stacks[0] : undefined;
  const pushable = one !== undefined && livePatches(r, one).some((p) => p.revision !== undefined) && r.step !== "done";
  const trySection = pushes.length > 0 || askedPush(r) !== null || pushable;
  const tryCheck = one && trySection ? submitChecks(r, one, ctx).find((c) => c.try && !c.ok) : undefined;

  const repro = items.filter((i) => i.state === "waiting for a try repro");
  const toStack = items.filter((i) => i.state !== "waiting for a try repro");
  const open = toStack.filter((i) => itemBucket(r, i, ctx) !== "closed");
  // What's worked on: a row each (a patch of a stack, or a work item not in one), by its work item for its cost.
  // Counted by patch, a work item without one yet counting as one.
  const wipPatches = [...stacks.flatMap((s) => livePatches(r, s).filter((p) => !isDropped(r, p))), ...loose, ...[...repro, ...open].flatMap((i) => own(i).filter((p) => !isLanded(r, p)))];
  const patchless = [...repro, ...open].filter((i) => !own(i).some((p) => !isLanded(r, p))).length;
  const wipCount = { patches: wipPatches.length, items: new Set(wipPatches.map((p) => p.item ?? p.id)).size + patchless, patchless };
  const landedCount = { patches: [...landed.flatMap((i) => own(i).filter((p) => isLanded(r, p))), ...partly].length, items: landed.length + new Set(partly.map((p) => p.item)).size };
  const wip = [...stacks.flatMap((s) => livePatches(r, s).filter((p) => !isDropped(r, p))), ...loose].map((p) => p.item).concat([...repro, ...open].map((i) => i.id));
  return html`<div class="rbody">
    ${top.length ? html`<div class="rtop">${top}</div>` : null}
    ${wip.length
      ? foldSection(
          r,
          ctx,
          "wip",
          "wip-section",
          // One stack: its patches' viewer is for what's in progress (landed ones aren't in it).
          sectionHead("Work in progress", wipCount.patches + patchless, costOf(r, [...new Set(wip.flatMap((x) => (x === undefined ? [] : r.items[x]?.jobs ?? [])))].map((j) => r.jobs[j]), ctx), null, one ? html`<span class="sec-link">${submitControls(r, one, back, ctx, !trySection)}${testPlansPanel(r, one, ctx)}${stackViewerLink(r, one)}</span>` : null, patchesOf(wipCount)),
          () => html`${stacks.map((s) => stackSection(r, s, ctx, stacks.length > 1))}
    ${loose.length ? html`<h3>Patches</h3><div class="rows">${loose.map((p) => patchRow(r, p, ctx))}</div>` : null}
    ${
      // Groups with only DEBUG commits aren't on their way into the stack: those commits ride on top of its next push.
      repro.length ? html`<h3>DEBUG commits for the stack's next try push</h3>${groupRows(r, repro, ctx, false)}` : null
    }
    ${open.length ? html`${stacks.length || loose.length ? html`<h3>${notStackedHead(r, open)}</h3>` : null}${groupRows(r, toStack, ctx, false)}` : null}`,
        )
      : null}
    ${landedRows.length ? landedSection(r, ctx, landedRows.map((x) => x.row), costOf(r, [...new Set([...landed.map((i) => i.id), ...partly.map((p) => p.item!)])].flatMap((i) => r.items[i].jobs.map((j) => r.jobs[j])), ctx), landedCount) : null}
    ${closedSection(handOffs(r, ctx), closedFold(r, items.filter((i) => (itemBucket(r, i, ctx) === "closed" && i.state !== "taken over") || r.movedTo?.[i.id] !== undefined), ctx))}
    ${findingsSection(r, ctx)}
    ${stacks.length || loose.length || items.length || landed.length ? html`<hr class="part">` : null}
    ${requestJobs(r, ctx)}
    ${trySection
      ? foldSection(
          r,
          ctx,
          "pushes",
          "pushes-section",
          sectionHead(
            "Try pushes",
            pushes.length,
            undefined,
            html`${tryCheck ? html`<span class="checks sec-check"><span class="bad">${tryCheck.text}</span></span>` : null}${planned.length > 1 ? html`<span class="sec-controls">${approvePushControls(r, planned, back)}</span>` : null}`,
            pushable ? html`<span class="sec-link">${verifyStackButton()}</span>` : null,
          ),
          () => html`${pushable ? verifyStackBox(r.id, back) : null}${askedPush(r)}${pushRows(r, ctx, active, finished, declined)}${active.length ? null : nextPushLine(r)}`,
        )
      : null}
    ${notesFold(r, plans)}
    ${recoveryAnswers(r, ctx)}
    ${recovering.length ? html`<div class="jobs">${recovering.map((j) => jobLine(r, j, ctx))}</div>` : null}
    <form class="ask cmd reqask" method="post" action="/api/commands">${commandFields([{ cmd: "tell-factory", request: r.id }], back)}<textarea class="oneline" name="text" required rows="1" placeholder="Tell the factory about this request…"></textarea><button class="btn">Send</button></form>
  </div>`;
}

// The pushes waiting for you, then those running, then the latest finished ones, the others a click away; after them
// all, those declined or withdrawn, folded, a line each until hovered.
const FINISHED_SHOWN = 5;
function pushRows(r: RequestState, ctx: RenderContext, active: PushView[], finished: PushView[], declined: PushView[]): Html | null {
  const shown = [...active, ...finished.slice(0, FINISHED_SHOWN)];
  const rest = finished.slice(FINISHED_SHOWN);
  const gone = declined.length
    ? html`<details class="fold declined" data-fold="declined-pushes"><summary>${declined.length} declined or withdrawn</summary>${foldContent(r, ctx, "declined-pushes", () => html`<div class="rows compact-rows">${declined.map((p) => pushRowOf(r, p, ctx))}</div>`)}</details>`
    : null;
  if (!shown.length && !gone) return null;
  return html`${shown.length ? html`<div class="rows">${shown.map((p) => pushRowOf(r, p, ctx))}</div>` : null}${
    rest.length ? html`<details class="fold rest" data-fold="finished-rest"><summary>+${rest.length} more</summary>${foldContent(r, ctx, "finished-rest", () => html`<div class="rows">${rest.map((p) => pushRowOf(r, p, ctx))}</div>`)}${gone}</details>` : gone
  }`;
}

// route-request fills every field, most of them often empty.
function configEntries(r: RequestState): [string, string][] {
  return Object.entries(r.config)
    .map(([k, v]): [string, string] => [k, inWords(v)])
    .filter(([, v]) => v !== "");
}

function inWords(v: unknown): string {
  if (Array.isArray(v)) {
    return v.map(inWords).filter(Boolean).join(", ");
  }
  if (v !== null && typeof v === "object") {
    return Object.entries(v)
      .map(([k, x]) => [k, inWords(x)])
      .filter(([, w]) => w)
      .map(([k, w]) => `${k} ${w}`)
      .join(", ");
  }
  if (typeof v === "boolean") {
    return v ? "yes" : "no";
  }
  return v === null || v === undefined ? "" : String(v);
}

// The folder is already in the request's title.
// The requests a split made, and the one it came from.
function splitLine(r: RequestState): Html | null {
  const link = (id: string) => html`<a href="${requestUrl(id)}">${id}</a>`;
  if (r.splitInto) {
    return html`<div class="sub">Split into ${join(r.splitInto.map(link), ", ")}: its work items, patches and pushes went there.</div>`;
  }
  return r.splitFrom ? html`<div class="sub">Split from ${link(r.splitFrom)}, whose try pushes it keeps.</div>` : null;
}

// A text of several lines (a list of things to do, a plan request's findings): its first line on the request's line,
// all of it here, as the markdown it is.
function textLine(r: RequestState): Html | null {
  const text = r.text.trim();
  if (!r.title || !text.includes("\n")) return null;
  return html`<details class="fold config" data-fold="text"><summary>Its text in full</summary><div class="testplan">${md(text)}</div></details>`;
}

function configLine(r: RequestState): Html | null {
  const entries = configEntries(r).filter(([k, v]) => !(k === "folders" && v === r.folder));
  if (!entries.length) {
    return null;
  }
  // Mostly your request said back, or what the title says: folded, an entry a line.
  // A list of sentences (constraints, questions) a line each; their URLs, bugs, revisions and paths linked.
  const value = (k: string) => {
    const v = r.config[k];
    const list = Array.isArray(v) ? v.map(inWords).filter(Boolean) : [];
    return list.length > 1 && list.some((x) => x.includes(" ")) ? html`<ul>${list.map((x) => html`<li>${linkRequestText(x)}</li>`)}</ul>` : linkRequestText(inWords(v));
  };
  return html`<details class="fold config" data-fold="config"><summary>Details: ${entries.map(([k]) => k).join(", ")}</summary><div class="config-entries">${entries.map(([k]) => html`<div><b>${k}</b>: ${value(k)}</div>`)}</div></details>`;
}

function metaBugLine(r: RequestState, back: string, ctx: RenderContext): Html {
  const m = r.metaBug!;
  if (hasBug(m)) {
    return html`<h3 class="stackhead"><span><a class="bug" href="${bugUrl(m.bug)}" target="_blank" rel="noopener">Bug ${m.bug}</a> ${r.metaBug?.draft?.summary ?? "meta bug"}</span></h3>`;
  }
  // Filed last: it depends on the stack's other bugs.
  const unfiled = Object.values(r.stacks).flatMap((s) => stackPatches(r, s)).filter((p) => !isDropped(r, p) && p.bugDraft && !hasBug(p)).length;
  const required = Object.values(r.stacks).some((s) => stackNeedsMetaBug(stackPatches(r, s)));
  const link = !m.draft
    ? null
    : unfiled
      ? html`· <span class="sub">to file once the stack's ${plural(unfiled, "other bug")} ${unfiled === 1 ? "is" : "are"} filed</span>`
      : html`· <a class="bug tofile" data-patch="meta" href="${metaBugUrl(r, m.draft, ctx)}" data-bug-draft="${bugDraftData(r, "meta", m.draft)}" target="_blank" rel="noopener">Bug to file</a>`;
  const head = html`Meta bug${required ? null : html` <span class="sub">(optional)</span>`} ${link} ${m.draft ? html`· “${m.draft.summary}”` : null}`;
  if (!m.draft) return html`<div class="metabug"><div class="metabug-head">${head}</div>${bugBox(r.id, "meta", back, "joined")}</div>`;
  // Its description, its markdown to copy (to paste in the form when it's too long for the form's URL) and its box, a
  // click on its line away. Their ids have the request's: a page shows several requests' meta bugs.
  const id = `${r.id}-meta`;
  const leftOut = !unfiled && descriptionLeftOut(metaBugUrl(r, m.draft, ctx));
  const copy = html`<textarea hidden id="desc-text-${id}">${m.draft.description}</textarea><button type="button" class="btn small icon" data-copy="desc-text-${id}" title="Copy the description" aria-label="Copy the description">⧉</button>`;
  return html`<details class="metabug" data-fold="desc-${id}"><summary class="metabug-head">${head}${leftOut ? html` <span class="sub">· description not in the form: too long for its URL, paste it there</span>` : null}</summary><div class="desc">${md(m.draft.description)}</div>${revisions(r, "meta")}${bugBox(r.id, "meta", back, "joined", copy)}</details>`;
}


// The stack's title and stack-viewer link, the meta bug, its patches in review order (easy and valuable first, each
// after its hard deps), then the command to submit them.
function livePatches(r: RequestState, s: StackView): PatchView[] {
  return stackPatches(r, s).filter((p) => !isLanded(r, p));
}

// Its header only when the request has several: one stack's title and buttons are the request's.
function stackSection(r: RequestState, s: StackView, ctx: RenderContext, header: boolean): Html {
  const patches = livePatches(r, s);
  // Commits their authors dropped from a fix still worked on; a closed item's are under Closed, with it.
  const dropped = patches.filter((p) => outOfLatestFix(r, p) && !(itemOf(r, p) && stateClass(itemOf(r, p)!.state) === "closed"));
  // Once the meta bug is filed, it names the stack.
  const meta = r.metaBug && hasBug(r.metaBug) ? r.metaBug : undefined;
  const title = meta ? html`<a class="bug" href="${bugUrl(meta.bug!)}" target="_blank" rel="noopener">Bug ${meta.bug}</a> ${r.metaBug?.draft?.summary ?? s.folder}` : html`${s.folder}`;
  const submitted = patches.some((p) => p.revision !== undefined) && r.step !== "done";
  const stackFlags = r.needsUser.filter((n) => flagItemOf(r, n) === undefined && n.patch === undefined && n.stack === s.id && flagPlaceOf(r, n) !== undefined);
  return html`${header ? html`<h3 class="stackhead"><span title="Branch ${s.branch}; as on Phabricator, its top first: in review order from the bottom up, easy and valuable first, each after its hard deps">${title}</span>${stackViewerLink(r, s)}${stackMenu(r, s, ctx)}</h3>` : null}
    ${stackFlags.filter((n) => actionKind(n, r) !== "land").map((n) => renderAction(r, n, ctx))}
    <div class="rows">${patchRows(
      r,
      // As Phabricator lists a stack: its top (last commit) first.
      patches.filter((p) => !isDropped(r, p)).reverse(),
      ctx,
    )}${stackFlags.filter((n) => actionKind(n, r) === "land").map((n) => renderAction(r, n, ctx))}${
      dropped.length ? html`<details class="fold" data-fold="dropped-${s.id}"><summary>${plural(dropped.length, "commit")} dropped by ${dropped.length === 1 ? "its author" : "their authors"}</summary><div class="rows">${dropped.map((p) => patchRow(r, p, ctx))}</div></details>` : null
    }</div>
    ${header ? stackSubmit(r, s, ctx, submitted) : null}`;
}

// Verifying and submitting a stack, under it when there are several (one stack's are on the section headings).
function stackSubmit(r: RequestState, s: StackView, ctx: RenderContext, submitted = livePatches(r, s).some((p) => p.revision !== undefined) && r.step !== "done"): Html {
  return html`<div class="stack-submit">${submitted ? verifyStackButton() : null}${submitControls(r, s, requestUrl(r.id), ctx)}${testPlansPanel(r, s, ctx)}</div>${submitted ? verifyStackBox(r.id, requestUrl(r.id)) : null}`;
}

function stackMenu(r: RequestState, s: StackView, ctx: RenderContext): Html | null {
  return stackPatches(r, s).some((p) => p.revision !== undefined) && r.step !== "done" ? phabCheck(r, ctx) : null;
}

// When Phabricator was last read, and the button to read it now; "checking" while it's read.
function phabCheck(r: RequestState, ctx: RenderContext): Html {
  const polls = jobsOf(r).all.filter((j) => j.name === "phab.ts poll");
  const checking = polls.some((j) => j.endedAt === undefined);
  // Rarely needed: in a ⋯ menu, which stays where it is while Phabricator is read.
  const last = polls.filter((j) => j.exitCode === 0).map((j) => j.endedAt!).sort().at(-1);
  return html`<details class="menu"><summary class="btn small" title="${checking ? "Checking Phabricator…" : "More"}">⋯</summary><div class="menu-items">${
    checking ? html`<span class="sub working">checking Phabricator…</span>` : pollPhabButton(r.id, requestUrl(r.id))
  }${last ? html`<span class="sub">last checked ${elapsed(last, ctx)} ago</span>` : null}</div></details>`;
}

// The bugs of the stacks' patches, which a meta bug tracks.
function stackBugs(r: RequestState): number[] {
  return [...new Set(Object.values(r.stacks).flatMap((s) => stackPatches(r, s)).flatMap((p) => (hasBug(p) ? [p.bug] : [])))];
}

// Outside burndowns, there's no drafted meta bug: when nothing needs one, filing one to track the stack's bugs is up to
// you, and doesn't hold back submitting.
// Drafted, it has its bug box for the number of the bug you file from it.
function optionalMetaBug(r: RequestState, stacks: StackView[], ctx: RenderContext): Html | null {
  // A burndown's meta bug is drafted by an agent, as is another request's when you ask: shown with the meta bug's
  // box once written.
  if (r.metaBug || r.kind === "burndown") return null;
  const lead = stacks.some((s) => stackNeedsMetaBug(stackPatches(r, s))) ? "This stack needs a meta bug, for its annotation patches" : "A meta bug is optional here";
  const drafting = jobsOf(r).all.some((j) => j.name === "write-meta-bug" && j.endedAt === undefined);
  // Asked, it's drafted from the stack once its items are done: until then, what it waits for.
  const unsettled = Object.values(r.items).filter((i) => !SETTLED.includes(i.state));
  const names = unsettled.map(itemShortName).join(", ");
  return html`<div class="metabug sub">${lead}: ${
    drafting
      ? "its draft is being written"
      : r.metaDraftAsked
        ? unsettled.length
          ? `its draft is written once ${names} ${unsettled.length > 1 ? "are" : "is"} done`
          : "its draft is written once the stack is assembled"
        : html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "draft-meta-bug", request: r.id }], requestUrl(r.id))}<button class="btn small">Draft it</button></form>`
  }</div>`;
}

// One line per group or patch: its name and cost, then where it stands. Opening it shows the rest
// under it, its jobs open on what their agent did.
interface Row {
  anchor: Html; // its id and data- attributes
  fold: string;
  cls: StateClass;
  tip?: string; // what its icon means, when not what it means for a group or patch
  noIcon?: boolean; // a fix's line after its first: the fix's icon is on its first
  name: Html;
  title: string;
  end: Html | null;
  state: Html;
  trust?: Html | null; // the evidence and reproduction behind it, once opened
  flag?: Html | null; // what it waits for you to do on Phabricator, with its buttons, on a line of its own
  warn?: Html | null; // what you should know before answering, under its state
  ask?: Html; // what a group needing you asks, with its buttons: in sight without opening the row
  under?: Html | null; // opened, right under its name: a patch's bug to file
  body: Html | (() => Html); // a function: rendered once opened (see foldContent)
  lazy?: { r: RequestState; ctx: RenderContext };
  you?: boolean; // waiting for you: the whole row stands out
  bucket?: Bucket; // its color on its left edge, as in the progress bar
}

// Opened, the box under its name comes first in the body (clicking in it mustn't fold the row), styled as hanging
// from its label; its state and trust lines then move under the box.
function row(x: Row): Html {
  const lines = html`<span class="state">${x.state}</span>${x.flag ? html`<span class="rowflag">${x.flag}</span>` : null}${x.trust ? html`<span class="trust">${x.trust}</span>` : null}`;
  const d = html`<details class="row${x.you ? " you" : null}${x.bucket ? ` b-${x.bucket.replaceAll(" ", "-")}` : null}" ${x.anchor} data-fold="${x.fold}"><summary>${x.noIcon ? html`<span></span>` : html`<span class="st ${x.cls}" title="${x.tip ?? ICON_TIPS[x.cls]}"></span>`}<span class="name" title="${x.title}">${x.name}</span><span class="end">${x.end}</span>${lines}${
    x.warn ? html`<span class="warn">${x.warn}</span>` : null
  }</summary>${x.under ? html`<div class="under">${x.under}<div class="lines">${raw(lines.value.replace(/ id="patch-[^"]*"/g, ""))}</div></div>` : null}<div class="rowbody">${
    typeof x.body === "function" ? (x.lazy ? foldContent(x.lazy.r, x.lazy.ctx, x.fold, x.body) : x.body()) : x.body
  }</div></details>`;
  return x.ask ? html`<div class="asks">${d}<div class="ask-you">${x.ask}</div></div>` : d;
}

// The question, the patch to look at, then the answers; then the group's other ⚑s, each with its own answers.
// withFirst: false when the first ⚑'s answers are elsewhere on the row (the bug box).
// What a piece of the page says, as text to copy.
function plainText(h: Html | string): string {
  const text = typeof h === "string" ? h : h.value;
  return text.replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}

function lastJob(r: RequestState, i: ItemView): { job?: string } {
  const job = i.jobs.at(-1);
  return job === undefined ? {} : { job };
}

// A ⚑ of the item other than filing its bug: what its sentence asks, with its own controls.
function otherFlag(r: RequestState, i: ItemView | undefined): boolean {
  return i !== undefined && r.needsUser.some((n) => flagItemOf(r, n) === i.id && actionKind(n, r) !== "file-bug");
}

function askBlock(r: RequestState, i: ItemView, ctx: RenderContext, patches: PatchView[], withFirst = true): Html | undefined {
  const s = itemSentence(r, i, ctx);
  if (s.cls !== "find" || !s.ask) {
    return undefined;
  }
  // Filing its bug is the ⚑ Bug to file on its row, and its box (as in itemSentence): not asked again here.
  const [first, ...more] = r.needsUser.filter((n) => flagItemOf(r, n) === i.id && actionKind(n, r) !== "file-bug");
  if (!withFirst && !more.length) {
    return undefined;
  }
  const controls = (c: Html | null) => (c ? html`<div class="jobctl">${c}</div>` : null);
  // Its commits not imported yet (what "Go ahead with its patch" takes): as its author's latest report has them.
  const commits = (i.lastReport?.report as { commits?: string[] } | undefined)?.commits ?? [];
  const unimported = !patches.length && commits.length && !Object.values(r.patches).some((p) => p.item === i.id) && i.lastReport?.prompt === "investigate-and-fix";
  const view = unimported ? html`<p><a href="/requests/${encodeURIComponent(r.id)}/items/${encodeURIComponent(i.id)}/debug" target="_blank" rel="noopener">View its ${commits.length === 1 ? "commit" : `${commits.length} commits`}</a> (what “${first && untakenFix(r, i.id, first) ? "Take its patch" : "Go ahead with its patch"}” takes)</p>` : null;
  return html`${withFirst ? html`${s.ask}${patches.length ? html`<p>${patches.map((p) => html`“${patchTitle(p)}” `)}</p>` : view}${controls(html`${first ? flagCopy(r, { ...first, action: flagText(r, first) }) : flagCopy(r, { item: i.id, action: `${groupLabel(r, i)}: ${plainText(s.text)}`, detail: plainText(s.ask), ...lastJob(r, i) })}${s.controls}`)}` : null}${more.map(
    (n) => html`<div class="ask-more" data-key="${n.key}"><p><b>Also: ${flagText(r, n)}</b></p>${flagAsk(r, i, n, ctx)}${controls(html`${flagCopy(r, { ...n, action: flagText(r, n) })}${flagControls(r, n, ctx)}`)}</div>`,
  )}`;
}

// What needs you first, then what runs, what's ready and what waits; the closed ones folded under one line.
const ORDER: Bucket[] = ["needs you", "working", "ready", "pending", "landed"];

function groupRows(r: RequestState, items: ItemView[], ctx: RenderContext, withClosed = true): Html {
  const bucket = new Map(items.map((i) => [i.id, itemBucket(r, i, ctx)]));
  return html`<div class="rows">${ORDER.flatMap((b) => items.filter((i) => bucket.get(i.id) === b)).map((i) => itemRows(r, i, ctx))}${
    withClosed ? closedFold(r, items.filter((i) => bucket.get(i.id) === "closed"), ctx) : null
  }</div>`;
}

// The groups you took over, with their patches, and the prompt for your session to copy (folded below). Those moved to
// another request are with the closed ones: the other request works on them.
function handOffs(r: RequestState, ctx: RenderContext): Html | null {
  const taken = Object.values(r.items).filter((i) => i.state === "taken over" && r.movedTo?.[i.id] === undefined);
  if (!taken.length) {
    return null;
  }
  return html`<h3>Taken over by you</h3>${r.handOffs.map((h) => {
    const id = `hand-off-${h.job}`;
    return html`<div class="handoff"><div class="testplanctl"><textarea hidden id="${id}">${h.text}</textarea><button type="button" class="btn small primary" data-copy="${id}">Copy the prompt for your session</button><span class="sub">written ${formatDate(h.t)}</span></div><details class="fold" data-fold="${id}"><summary>the prompt</summary><div class="testplan">${md(h.text)}</div></details></div>`;
  })}<div class="rows">${taken.map((i) => itemRows(r, i, ctx))}</div>`;
}

// What the factory no longer works on, taken over or closed: one grey edge down its headers and rows, as Landed's.
function closedSection(...parts: (Html | null)[]): Html | null {
  return parts.some((x) => x !== null) ? html`<div class="closed-section">${parts}</div>` : null;
}

function closedFold(r: RequestState, closed: ItemView[], ctx: RenderContext): Html | null {
  return closed.length ? html`<details class="fold" data-fold="closed-groups"><summary class="sec-head">${sectionHead("Closed", closed.length, costOf(r, closed.flatMap((i) => i.jobs.map((j) => r.jobs[j])), ctx))}</summary>${foldContent(r, ctx, "closed-groups", () => html`<div class="rows compact-rows">${closed.map((i) => itemRows(r, i, ctx))}</div>`)}</details>` : null;
}

// Once a group has a reviewed patch, the patch's row replaces the group's.
function itemRows(r: RequestState, i: ItemView, ctx: RenderContext): Html {
  // A commit its author squashed away stays a patch of the group, outside every stack, while a sibling is in one.
  const stacked = new Set(Object.values(r.stacks).flatMap((s) => s.order));
  // Closed with its fix in the stack: its row is its patches', with why it was closed, under Closed.
  const closed = stateClass(i.state) === "closed" && i.state !== "taken over";
  const own = Object.values(r.patches).filter((p) => p.item === i.id && !isDraft(r, p) && (closed ? stacked.has(p.id) && !outOfLatestFix(r, p) : !isDropped(r, p)));
  const live = own.some((p) => stacked.has(p.id)) ? own.filter((p) => stacked.has(p.id)) : own;
  // Patches still drafts (their critical review hasn't passed) get the rows of patches all the same: a line each.
  const drafts = Object.values(r.patches).filter((p) => p.item === i.id && isDraft(r, p) && !isDropped(r, p));
  return live.length ? patchRows(r, live, ctx) : drafts.length ? patchRows(r, drafts, ctx) : groupRow(r, i, ctx);
}

// What the rows a fold hides cost, on its summary.
// A work item's cost opens its own profile.
function costLabel(r: RequestState, i: ItemView, ctx: RenderContext): Html | null {
  const c = costOf(r, i.jobs.map((j) => r.jobs[j]), ctx);
  return c.usd > 0 ? html`<a class="cost" href="${profileUrl(ctx, r.id, i.id)}" target="_blank" rel="noopener" title="Agent cost of this item so far${c.running ? ", with an estimate for its running agent" : ""}: its profile">${shownCost(c)}</a>` : null;
}

function stateText(r: RequestState, i: ItemView, ctx: RenderContext): Html {
  const s = itemSentence(r, i, ctx);
  return html`${s.text}${s.detail ? `: ${s.detail}` : null}`;
}

// A ready group or patch gets the ✓, even while it waits for the rest of its stack.
// A closed group's icon, in words: what closed it.
function closedTip(r: RequestState, i: ItemView): string | undefined {
  if (r.movedTo?.[i.id]) return `Moved to ${r.movedTo[i.id]}`;
  if (i.state === "taken over") return "Taken over by you";
  if (i.state === "handed back") return "Dropped by you: the factory stopped working on it";
  if (i.state === "left as-is") return `Left as-is${i.detail ? `: ${i.detail}` : ""}`;
  return undefined;
}

// A waiting row's icon says what it waits for: its own sentence, as plain text for the tooltip.
function waitTip(r: RequestState, i: ItemView, ctx: RenderContext): string | undefined {
  const s = itemSentence(r, i, ctx);
  if (s.cls !== "wait") return undefined;
  const text = s.text.value.replace(/<[^>]*>/g, "").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return text.replace(/^./, (c) => c.toUpperCase());
}

// What a work item's or patch's icon means.
const ICON_TIPS: Record<StateClass, string> = {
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

// A ready patch on Phabricator gets its icon there: accepted (✓), waiting for review (</>), landed (☑); an abandoned
// one, ✈, whatever its group.
function phabClass(p: PatchView, cls: StateClass, ctx: RenderContext): StateClass {
  if (p.review?.status === "abandoned") return "abandoned";
  if (cls !== "ok") return cls;
  // Not submitted yet: Phabricator's draft once you self-reviewed it.
  if (p.revision === undefined) return reviewStatus(p, ctx.fingerprint) === "approved" ? "draft" : "selfreview";
  // Submitted, its review not read yet, or a draft Phabricator hasn't sent its reviewers yet: waiting for review.
  return ({ published: "landed", accepted: "accepted", "needs-review": "review", draft: "review" } as const)[p.review?.status as "published" | "accepted" | "needs-review" | "draft"] ?? (p.review === undefined ? "review" : cls);
}

// A fix's row: its least advanced patch's (one accepted while another waits for review waits for review).
function fixClass(ps: PatchView[], cls: StateClass, ctx: RenderContext): StateClass {
  const rank: StateClass[] = ["selfreview", "draft", "review", "accepted", "landed"];
  const classes = ps.map((p) => phabClass(p, cls, ctx));
  return classes.reduce((a, b) => (rank.includes(a) && rank.includes(b) && rank.indexOf(b) < rank.indexOf(a) ? b : a));
}

// A ready item's row, by its patches: landable, to review while one not submitted yet waits for your self-review.
function patchBucket(r: RequestState, i: ItemView, ps: PatchView[], landable: boolean, ctx: RenderContext): Bucket {
  const b = itemBucket(r, i, ctx);
  if (b !== "ready") return b;
  if (landable) return "landable";
  return ps.some((p) => p.revision === undefined && reviewStatus(p, ctx.fingerprint) !== "approved") ? "to review" : b;
}

function rowClass(r: RequestState, i: ItemView, ctx: RenderContext): StateClass {
  // Closed: ✈ handed over to someone else (moved, taken over by you), ✕ dropped by you or closed.
  if (i.state === "taken over" || r.movedTo?.[i.id]) return "handedover";
  if (i.state === "handed back") return "dropped";
  if (itemSentence(r, i, ctx).cls === "closed") return "abandoned";
  return itemBucket(r, i, ctx) === "ready" ? "ok" : itemSentence(r, i, ctx).cls;
}

function groupRow(r: RequestState, i: ItemView, ctx: RenderContext): Html {
  const sentence = itemSentence(r, i, ctx);
  const patches = Object.values(r.patches).filter((p) => p.item === i.id);
  // Its worktree may have been removed: reopening restores it first.
  const reopen = stateClass(i.state) === "closed" && hasAuthorSession(r, i.id) && !r.needsUser.some((n) => n.item === i.id);
  const debug = i.state === "waiting for a try repro" ? ((i.lastReport?.report as { commits?: string[] } | undefined)?.commits ?? []) : [];
  const debugTitles = debug.map((sha) => ctx.commitTitle?.(sha)).filter((t) => t !== undefined);
  const named = debugTitles.length === debug.length ? debugTitles : [];
  const menu = rowMenu(r, undefined, i, ctx);
  return row({
    anchor: html`id="item-${i.id}" data-item="${i.id}"`,
    fold: `item-${i.id}`,
    bucket: itemBucket(r, i, ctx),
    cls: rowClass(r, i, ctx),
    tip: closedTip(r, i) ?? (rowClass(r, i, ctx) === "abandoned" ? "Closed without a fix" : waitTip(r, i, ctx)),
    // Named by the DEBUG commits it waits with, a line each as a fix's patches, the tests in its state; otherwise by its
    // tests. Tests are linked to their failures on tests.firefox.dev.
    name: named.length ? html`<span class="patchlines">${named.map((t) => html`<span class="patchline"><span class="pphab"></span><span class="pbug"></span><span class="pname" title="${t}">${t}</span><span class="end"></span></span>`)}</span>` : groupLinks(r, i),
    title: i.group.task !== undefined ? i.group.message : [...i.group.tests, i.group.configs.join(", ")].join("\n"),
    // Redo is on the top line: the group's patches are in its folded body, and it's what you'd want of it.
    end: i.id === ANNOTATIONS_ITEM && !jobsOf(r).item(i.id).some((j) => j.endedAt === undefined)
      ? html`${redoAnnotationsButton(r.id, requestUrl(r.id))} ${costLabel(r, i, ctx)}`
      : html`${closable(r, i, ctx) || menu ? html`<span class="onhover">${closable(r, i, ctx) ? closeButton(r, i) : null}${menu}</span>` : null}${debugLink(r, i)}${costLabel(r, i, ctx)}`,
    state: named.length ? html`${stateText(r, i, ctx)} · for <b>${groupLinks(r, i)}</b>` : stateText(r, i, ctx),
    trust: trustLine(r, i, ctx),
    ask: askBlock(r, i, ctx, []),
    lazy: { r, ctx },
    body: () => html`${failure(r, i)}${investigationHtml(i) ? html`<h4 class="part">The fix</h4>${investigationHtml(i)}` : null}${debugCommitsHtml(r, i)}${talkBox(r, i, ctx)}${sentence.ask ? null : sentence.controls ? html`<div class="jobctl">${sentence.controls}</div>` : null}${patches
      .filter((p) => isDropped(r, p))
      .map((p) => html`<div>Dropped patch: “${patchTitle(p)}” ${viewLink(r, p)}</div>`)}${
      reopen ? html`<div class="jobctl">${continueBox(r.id, i.id, requestUrl(r.id), false, "Reopen it: tell its author what to do…")}</div>` : null
    }${itemJobs(r, i, ctx)}`,
  });
}

// Whatever its state, you can tell its author what to change, or close it; a group asking you has these in its
// question (when its ⚑'s controls have them: one approving a try push hasn't), a closed one Reopen.
// On a patch's row, what you say is a comment on its fix: listed under Your comments with its answer.
function talkBox(r: RequestState, i: ItemView, ctx: RenderContext, p?: PatchView): Html | null {
  const s = itemSentence(r, i, ctx);
  if ((s.ask && s.talks !== false) || s.cls === "run" || ["fixed", "landed", "left as-is", "handed back", "taken over"].includes(i.state)) {
    return null;
  }
  if (!hasAuthorSession(r, i.id)) return null;
  return html`<div class="jobctl">${
    p
      ? html`<form class="inline cmd joined" method="post" action="/api/commands">${commandFields([{ cmd: "comment-fix", request: r.id, patch: p.id }], requestUrl(r.id))}<textarea class="oneline" name="text" required rows="1" placeholder="Tell its author what to do…"></textarea><button class="btn small" title="Resumes its author's session with your message; its patch then goes through lint and critical review again">Send</button></form>`
      : continueBox(r.id, i.id, requestUrl(r.id))
  }</div>`;
}

// Whether the factory may still be told to stop working on a group: the row's Close.
function closable(r: RequestState, i: ItemView, ctx: RenderContext): boolean {
  const s = itemSentence(r, i, ctx);
  return !s.ask && s.cls !== "run" && !["fixed", "landed", "left as-is", "handed back", "taken over"].includes(i.state);
}

function closeButton(r: RequestState, i: ItemView): Html {
  return handBackButton(r.id, i.id, requestUrl(r.id));
}

// Agents can't push to try; you can let its author make one push (it may be running).
// The failure a group is about: its message, its tests when there are several, and where it failed, laid out like
// tests.firefox.dev's pass/fail table (its rates are a click away).
function failure(r: RequestState, i: ItemView, prefix: string | null = "The failure"): Html {
  const g = i.group;
  if (g.task !== undefined) {
    const body = html`<div class="failure">${g.message}</div>${g.tests.length ? html`<div class="sub">${g.tests.join(", ")}</div>` : null}<div class="testplan">${md(g.task, g.tests)}</div>`;
    return prefix === null ? body : html`<h4 class="part">The work item</h4><div class="partbody">${body}</div>`;
  }
  const tests = g.tests.length > 1 ? g.tests.map((t) => (r.folder && t.startsWith(`${r.folder}/`) ? t.slice(r.folder.length + 1) : t)).join(", ") : null;
  const dashboard = /\.(toml|ini)$/.test(g.tests[0]) ? null : html` · <a href="https://tests.firefox.dev/test.html?test=${encodeURIComponent(g.tests[0])}" target="_blank" rel="noopener">rates on tests.firefox.dev ↗</a>`;
  const rate = g.ratePerWeek === undefined ? null : html` · ${g.ratePerWeek} failures/week`;
  const body = html`<div class="failure">${g.message}</div>${tests ? html`<div class="sub">${tests}</div>` : null}${
    g.configs.length ? html`${configTable(g.configs)}<div class="sub">${plural(g.configs.length, "config")}${rate}${dashboard}</div>` : null
  }`;
  return prefix === null ? body : html`<h4 class="part">${prefix}</h4><div class="partbody">${body}</div>`;
}

// On a patch's row: its cause, then the failure in one sentence and where it failed.
function whyPart(r: RequestState, i: ItemView): Html {
  return html`${investigationHtml(i)}<h4 class="part">${i.group.task !== undefined ? "The work item" : "The failure"}</h4><div class="partbody">${failureLine(r, i)}</div>`;
}

// Why a push wasn't made, from its push job's error: mach try's last line (Lando's reason), not its progress lines.
function pushError(error: string | undefined): string {
  const lines = (error ?? "").split("\n").map((l) => l.trim().replace(/^- /, "")).filter(Boolean);
  return lines.at(-1) ?? "its push failed";
}

// The harness's words for a failure it retried in a fresh browser, which say nothing on their own.
const RETRIED = /^Test had failures, will retry$/;

// “Failed, then passed when retried in a fresh browser · 3 failures/week · rates on tests.firefox.dev ↗”, then where,
// laid out like tests.firefox.dev's pass/fail table.
function failureLine(r: RequestState, i: ItemView): Html {
  const g = i.group;
  if (g.task !== undefined) return html`<div class="failure">${g.message}</div>`;
  const what = RETRIED.test(g.message) ? "Failed, then passed when retried in a fresh browser" : g.message;
  const rate = g.ratePerWeek === undefined ? null : html` · ${g.ratePerWeek} failures/week`;
  const dashboard = /\.(toml|ini)$/.test(g.tests[0]) ? null : html` · <a href="https://tests.firefox.dev/test.html?test=${encodeURIComponent(g.tests[0])}" target="_blank" rel="noopener">rates on tests.firefox.dev ↗</a>`;
  return html`<div class="failure">${what}${rate}${dashboard}</div>${g.configs.length ? configTable(g.configs) : null}`;
}

const OSES: [RegExp, string][] = [[/^linux/, "Linux"], [/^macosx/, "macOS"], [/^windows/, "Windows"], [/^android/, "Android"]];
const BUILDS = ["opt", "debug", "asan", "tsan", "ccov"];

// test-linux2404-64-shippable/opt-mochitest-browser-chrome-swr → Linux, opt, browser-chrome-swr.
export function parseConfig(config: string): { os: string; build: string; suite: string } | undefined {
  const m = /^(?:test-)?([^/]+)\/([a-z]+)-(.+)$/.exec(config);
  const os = m && OSES.find(([re]) => re.test(m[1]))?.[1];
  if (!m || !os) return undefined;
  const variant = /-(asan|tsan|ccov)(?:-|$)/.exec(m[1])?.[1];
  // Chunks are one job, as on tests.firefox.dev.
  return { os, build: variant ?? m[2], suite: m[3].replace(/^mochitest-/, "").replace(/-\d+$/, "") };
}

export function configTable(configs: string[]): Html {
  const parsed = configs.map((c) => ({ c, p: parseConfig(c) }));
  const known = parsed.filter((x) => x.p);
  const oses = OSES.map(([, os]) => os).filter((os) => known.some((x) => x.p!.os === os));
  const rows = [...new Set(known.map((x) => `${x.p!.build} ${x.p!.suite}`))].sort((a, b) => {
    const [ba, sa] = a.split(" ");
    const [bb, sb] = b.split(" ");
    return (BUILDS.indexOf(ba) + 1 || 99) - (BUILDS.indexOf(bb) + 1 || 99) || sa.localeCompare(sb);
  });
  const others = parsed.filter((x) => !x.p).map((x) => x.c);
  return html`${rows.length ? html`<table class="ptable"><thead><tr><th>Job</th>${oses.map((os) => html`<th>${os}</th>`)}</tr></thead><tbody>${rows.map((row) => {
    return html`<tr><td class="mono">${row}</td>${oses.map((os) => {
      const here = known.filter((x) => x.p!.os === os && `${x.p!.build} ${x.p!.suite}` === row).map((x) => x.c);
      return here.length ? html`<td><span class="failbadge" title="${here.join("\n")}">FAIL</span></td>` : html`<td class="none">—</td>`;
    })}</tr>`;
  })}</tbody></table>` : null}${others.length ? html`<div class="sub">${others.join(", ")}</div>` : null}`;
}

// What a patch shows of itself, whether alone on its row or as a line of its fix's row.
function patchParts(r: RequestState, p: PatchView, ctx: RenderContext) {
  const back = requestUrl(r.id);
  const item = itemOf(r, p);
  const landable = isLandable(r, p);
  // Patches sharing a bug draft have it filed once, from the first one's row.
  const first = sameBugDraft(r, p.id)[0];
  const bugBoxShown = !hasBug(p) && p.bugDraft !== undefined && first.id === p.id && !isDraft(r, p);
  // What it waits for you to do (resubmit after review fixes, file its bug…), said on the row; those about no group are
  // asked right under it.
  const yours = r.needsUser.filter((n) => n.patch === p.id);
  // Resubmitting or posting replies: a line of the row; anything else it asks, in the box under it.
  const onLine = (n: NeedsUser) => ["resubmit", "reply"].includes(actionKind(n, r));
  const own = yours.filter((n) => flagItemOf(r, n) === undefined && flagPlaceOf(r, n) !== undefined);
  return {
    item,
    landable,
    bugBoxShown,
    yours,
    own,
    onLine,
    cls: own.some((n) => actionKind(n, r) === "resubmit") ? ("resubmit" as StateClass) : phabClass(p, item ? rowClass(r, item, ctx) : landable ? "ok" : "wait", ctx),
    name: html`${p.revision ? html`<a class="phab" href="${phabUrl(p.revision)}" title="D${p.revision}" target="_blank" rel="noopener">${PHAB_ICON}</a>` : null}${
      first.id === p.id ? bugLabel(r, p, ctx) : html`<a class="bug tofile" href="#patch-${first.id}" title="Filed from ${first.title}">same bug</a>`
    }<span class="ptitle">${patchTitle(p)}</span>`,
    // On a fix's row: its bug, once for the patches that share it, then its revision and title.
    bug: first.id === p.id ? bugLabel(r, p, ctx) : bugLabel(r, first, ctx),
    phab: p.revision ? html`<a class="phab" href="${phabUrl(p.revision)}" title="D${p.revision}" target="_blank" rel="noopener">${PHAB_ICON}</a>` : null,
    title: html`${patchTitle(p)}`,
    end: html`${hoverInfo(r, p, item, ctx)}${viewLink(r, p)}`,
    // Where its review stands, whether it can land, what you need to do about it.
    status: [
      // Landable first; its reviewers whenever it's on Phabricator, submitted with the rest or before them.
      // Landable from Lando: the word is its link, Lando's icon before it, under the row's Phabricator icon.
      landable
        ? landoReady(r, p)
          ? html`<a class="lando" href="${landoUrl(p.revision!)}" title="Land D${p.revision} (with those under it) in Lando" target="_blank" rel="noopener"><span class="landable">landable</span></a>`
          : html`<span class="landable">landable</span>`
        : null,
      p.review ? html`${reviewText(p)}` : null,
      // Nothing to resubmit (the planner asks once its code differs from Phabricator's): said, with when it got there.
      p.review?.diff && p.review.status !== "published" && !r.needsUser.some((n) => n.patch === p.id && n.key.startsWith("resubmit:"))
        ? html`<span class="sub" title="Phabricator's latest diff of it, ${formatDate(p.review.diff.created)}, has its code: nothing to resubmit">up to date on Phabricator</span>`
        : null,
      backoutText(r, p),
      approvalText(r, p, ctx),
      r.tryNeeded?.[p.id] && !r.tryNeeded[p.id].verified ? html`<span class="bad" title="Not landable yet: it was changed for ${r.tryNeeded[p.id].why}, and no green try push has carried that change since">needs a green try push</span>` : null,
      ...yours.filter((n) => (!own.includes(n) || !onLine(n)) && actionKind(n, r) !== "file-bug").map((n) => html`<b class="you">${n.action}</b>`),
    ].filter((x) => x !== null),
    flag: own.some(onLine) ? html`${own.filter(onLine).map((n) => html`<span class="flagitem" data-key="${n.key}"><b>${n.action}</b>${n.detail ? html` <span class="sub">${n.detail}</span>` : null}${flagCopy(r, n)}${flagControls(r, n, ctx)}</span>`)}` : null,
    rest: own.filter((n) => !onLine(n)).map((n) => renderAction(r, n, ctx)),
    under: bugBoxShown ? bugDraftBox(r, p, back, ctx) : null,
    body: () => html`${testPlanSection(r, p, back)}${yourComments(r, p)}${p.deps.map((d) => depLine(r, d))}${reviewBox(r, p, p.interdiffFile === undefined ? undefined : ctx.interdiff?.(p))}${p.revision === undefined ? sinceApprovedBox(r, p, ctx) : null}${leftFindings(r, p, ctx)}`,
  };
}

function patchRow(r: RequestState, p: PatchView, ctx: RenderContext): Html {
  const parts = patchParts(r, p, ctx);
  const { item, landable } = parts;
  const sentence = item ? itemSentence(r, item, ctx) : undefined;
  // Groups whose own fix was dropped because this patch fixes them too.
  const covered = Object.values(r.items).filter((i) => i.coveredBy === p.id);
  const fixes = item ? html`fixes <b>${groupLinks(r, item)}</b>${covered.length ? html` and <b>${join(covered.map((i) => groupLinks(r, i)), ", ")}</b>` : null}` : null;
  const landed = isLanded(r, p);
  // A "file the bug" ⚑'s buttons are the bug box's.
  // The bug box stands for the item's controls while its bug is to be filed, unless another ⚑ of it is what its sentence asks.
  const controls = parts.bugBoxShown && r.needsUser.some((n) => n.patch === p.id && actionKind(n, r) === "file-bug") && !otherFlag(r, item) ? null : sentence?.controls;
  // A group's question is asked once, on the row of its first patch.
  // A blocked group's patch still in its stack counts: that row is the only one it has.
  const stacked = new Set(Object.values(r.stacks).flatMap((st) => st.order));
  // An item whose patches are all drafts asks on its first draft's row.
  const mine = item === undefined ? [] : Object.values(r.patches).filter((x) => x.item === item.id && !isDropped(r, x));
  const asks = item !== undefined && (mine.find((x) => !isDraft(r, x) || stacked.has(x.id)) ?? mine[0]) === p;
  // Your approval, when its icon shows something else (its group waiting for the stack's try push).
  const approvedByYou = p.revision === undefined && parts.cls !== "draft" && reviewStatus(p, ctx.fingerprint) === "approved";
  return row({
    you: parts.yours.some((n) => !selfReview(n, r)) || (asks && item !== undefined && r.needsUser.some((n) => flagItemOf(r, n) === item.id && !selfReview(n, r))),
    anchor: html`id="patch-${p.id}" data-patch="${p.id}"`,
    fold: `patch-${p.id}`,
    bucket: item ? patchBucket(r, item, [p], landable, ctx) : landable ? "landable" : undefined,
    cls: parts.cls,
    tip: item && p.review?.status !== "abandoned" ? (closedTip(r, item) ?? (parts.cls === "wait" ? `${approvedByYou ? "You approved it; " : ""}${waitTip(r, item, ctx)}` : undefined)) : undefined,
    name: parts.name,
    title: p.title,
    end: html`${parts.end}${item ? costLabel(r, item, ctx) : null}`,
    // "in the stack" says nothing a patch row in its stack's section doesn't.
    // What matters most first (where its review stands, landable, what you need to do): a long list of tests is cut off.
    // Landed, its group's state (another patch's) is left out.
    state: html`${[
      !item || landed ? null : item.state === "in stack" || item.state === "landed" ? null : item.state === "waiting for review" && p.review ? null : item.state === "waiting for review" && p.revision === undefined ? html`reviewed, not submitted yet` : html`${stateText(r, item, ctx)}`,
      approvedByYou ? "approved by you" : null,
      ...parts.status,
      fixes,
    ]
      .filter((x) => x !== null)
      .map((x, i) => (i ? html` · ${x}` : x))}`,
    trust: item ? trustLine(r, item, ctx) : null,
    flag: parts.flag,
    ask: (() => {
      const group = item && asks ? askBlock(r, item, ctx, [], controls !== null) : undefined;
      return group || parts.rest.length ? html`${group}${parts.rest}` : undefined;
    })(),
    under: parts.under,
    lazy: { r, ctx },
    // The patch's own parts, then its item's, set off by a line, as on a fix of several patches.
    body: () =>
      html`${parts.body()}${item ? talkBox(r, item, ctx, p) : null}${
        item
          ? html`<div class="shared">${whyPart(r, item)}${debugCommitsHtml(r, item)}${controls && !sentence?.ask ? html`<div class="jobctl">${controls}</div>` : null}<h4 class="part">What the factory did</h4>${itemJobs(r, item, ctx)}</div>`
          : controls && !sentence?.ask
            ? html`<div class="jobctl">${controls}</div>`
            : null
      }`,
  });
}

// A fix of several patches: one row, a line per patch (its icon, review, landable, what it waits for you to do) in sight,
// what's the fix's (its state, evidence, question, agents) once.
function fixRow(r: RequestState, ps: PatchView[], ctx: RenderContext): Html {
  const item = itemOf(r, ps[0])!;
  const parts = ps.map((p) => patchParts(r, p, ctx));
  const sentence = itemSentence(r, item, ctx);
  const covered = Object.values(r.items).filter((i) => ps.some((p) => i.coveredBy === p.id));
  const landable = parts.every((x) => x.landable);
  // Each patch's revision, bug and title where a row's name is, its own links at its end; under it, what's its own (its
  // review, landable, what it waits for you to do), where a row's state is.
  const line = (p: PatchView, n: number) =>
    html`<span class="patchline" id="patch-${p.id}" data-patch="${p.id}"><span class="pphab">${parts[n].phab}</span><span class="pbug" style="--span: 1">${parts[n].bug}</span><span class="pname" title="${p.title}">${parts[n].title}</span><span class="end">${parts[n].end}</span>${
      parts[n].status.length ? html`<span class="pstate">${join(parts[n].status, " · ")}</span>` : null
    }${parts[n].flag ? html`<span class="rowflag">${parts[n].flag}</span>` : null}</span>`;
  const stateLine = html`${[
    item.state === "in stack" || item.state === "landed" || item.state === "waiting for review" ? null : html`${stateText(r, item, ctx)}`,
    html`fixes <b>${groupLinks(r, item)}</b>${covered.length ? html` and <b>${join(covered.map((i) => groupLinks(r, i)), ", ")}</b>` : null}`,
  ]
    .filter((x) => x !== null)
    .map((x, i) => (i ? html` · ${x}` : x))}`;
  const trust = trustLine(r, item, ctx);
  const controls = parts.some((x) => x.bugBoxShown) && r.needsUser.some((n) => ps.some((p) => n.patch === p.id) && actionKind(n, r) === "file-bug") && !otherFlag(r, item) ? null : sentence.controls;
  const you = parts.some((x) => x.yours.some((n) => !selfReview(n, r))) || r.needsUser.some((n) => flagItemOf(r, n) === item.id && !selfReview(n, r));
  const bucket = patchBucket(r, item, ps, landable, ctx);
  const cls = fixClass(ps, rowClass(r, item, ctx), ctx);
  // A fold per patch, its line where it is closed: opening one moves nothing above it. Its test plan, comments and
  // interdiff under its line; then the fix's line (what it fixes), a fold of its own over the fix's evidence and what the
  // factory did, opened with a patch (client.js).
  const rows = html`${ps.map((p, n) =>
    row({
      you,
      bucket,
      anchor: html`data-patch="${p.id}"`,
      fold: `fix-${item.id}/${p.id}`,
      cls,
      noIcon: n > 0,
      tip: closedTip(r, item) ?? (cls === "wait" ? waitTip(r, item, ctx) : undefined),
      name: html`<span class="patchlines">${line(p, n)}</span>`,
      title: p.title,
      end: n === 0 ? costLabel(r, item, ctx) : null,
      state: html``,
      under: parts[n].under,
      lazy: { r, ctx },
      body: () => {
        const b = parts[n].body();
        return html`${b.value.trim() ? b : html`<p class="sub">No test plan, review or comment on this patch yet.</p>`}${talkBox(r, item, ctx, p)}`;
      },
    }),
  )}${row({
    you,
    bucket,
    anchor: html`data-fix="${item.id}"`,
    fold: `fix-${item.id}`,
    cls,
    noIcon: true,
    name: html``,
    title: "",
    end: null,
    state: stateLine,
    trust,
    lazy: { r, ctx },
    body: () =>
      html`${whyPart(r, item)}${debugCommitsHtml(r, item)}${controls && !sentence.ask ? html`<div class="jobctl">${controls}</div>` : null}<h4 class="part">What the factory did</h4>${itemJobs(r, item, ctx)}`,
  })}`;
  const ask = (() => {
    const group = askBlock(r, item, ctx, [], controls !== null);
    const rest = parts.flatMap((x) => x.rest);
    return group || rest.length ? html`${group}${rest}` : undefined;
  })();
  const fix = html`<div class="fixrow" id="fix-${item.id}" data-item="${item.id}">${rows}</div>`;
  return ask ? html`<div class="asks">${fix}<div class="ask-you">${ask}</div></div>` : fix;
}

// Rows of patches in order, a fix's patches next to each other in one.
function patchRows(r: RequestState, ps: PatchView[], ctx: RenderContext): Html {
  const out: Html[] = [];
  for (let n = 0; n < ps.length; n++) {
    const run = [ps[n]];
    while (ps[n].item !== undefined && ps[n + 1]?.item === ps[n].item) run.push(ps[++n]);
    out.push(run.length > 1 ? fixRow(r, run, ctx) : patchRow(r, run[0], ctx));
  }
  return html`${out}`;
}

// What you told its author, each with the answer of the run it started (its summary starts with one line per point).
function yourComments(r: RequestState, p: PatchView): Html | null {
  if (!p.yourComments?.length) {
    return null;
  }
  const answer = (key: string): Html => {
    const a = answerTo(r, key);
    if (a.state === "none") return html`<span class="sub">not answered yet</span>`;
    if (a.state === "running") return html`<span class="working">being answered</span>`;
    return a.state === "answered" ? html`${md(a.text)}` : html`<span class="sub">${a.error ?? "no answer"}</span>`;
  };
  return html`<h4 class="part">Your comments</h4>${p.yourComments.map((c) => html`<div class="yourcomment"><div class="comment-text">${md(c.text)}</div><div class="answer"><b>Its answer</b>${answer(c.key)}</div></div>`)}`;
}

// Its test plan for reviewers, as Phabricator will show it: copied, set on its revision with a click (the factory's
// one write to Phabricator), or revised by the agent that wrote it.
function testPlanSection(r: RequestState, p: PatchView, back: string): Html | null {
  const text = p.testPlan ?? p.testPlanSent?.text;
  if (text === undefined) {
    return null;
  }
  const sent = p.testPlanSent;
  const id = `test-plan-${p.id}`;
  const status = sent ? html`<span class="sub">on D${sent.revision} since ${formatDate(sent.t)}${sent.text !== text ? ", not this version" : ""}</span>` : null;
  // Being set: the button would come back until Phabricator has it.
  const setting = settingTestPlan(r, p);
  const set =
    p.revision === undefined || sent?.text === text
      ? null
      : setting
        ? html`<span class="sub working">setting it on D${p.revision}</span>`
        : html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "set-test-plan", request: r.id, patch: p.id, text }], back)}<button class="btn small primary">${sent ? `Update D${p.revision}'s test plan` : `Set as D${p.revision}'s test plan`}</button></form>`;
  const revise = p.testPlan === undefined ? null : reviseTestPlanBox(r, p, back, id);
  return html`<div class="parthead"><h4 class="part">Test plan</h4>${status}<textarea hidden id="${id}">${text}</textarea>${revise ? null : html`<button type="button" class="btn small" data-copy="${id}">Copy</button>`}${set}</div><div class="testplan">${testPlanBody(r, p, text)}${revise}</div>`;
}

function settingTestPlan(r: RequestState, p: PatchView): boolean {
  return jobsOf(r).patch(p.id).some((j) => j.purpose?.key.startsWith(`set-test-plan:${p.id}:`) && j.endedAt === undefined);
}

// A version other than the revision's: what changed from that one, its lines struck out or added.
function testPlanBody(r: RequestState, p: PatchView, text: string): Html {
  const sent = p.testPlanSent;
  const tests = itemOf(r, p)?.group.tests;
  return sent && sent.text !== text ? join(lineDiff(sent.text, text).map(({ op, lines }) => (op === "=" ? md(lines.join("\n"), tests) : html`<div class="${op === "-" ? "tp-del" : "tp-add"}" title="${op === "-" ? `On D${sent.revision}, not in this version` : `New in this version`}">${md(lines.join("\n"), tests)}</div>`)), "") : md(text, tests);
}

// copy: the id of the hidden textarea with its text, for its Copy button. oneline: a box of one line, growing as you type.
function reviseTestPlanBox(r: RequestState, p: PatchView, back: string, copy?: string, oneline = false): Html {
  return html`<form class="cmd revise joined" method="post" action="/api/commands">${commandFields([{ cmd: "revise-test-plan", request: r.id, patch: p.id }], back)}${copy ? html`<button type="button" class="btn small" data-copy="${copy}">Copy</button>` : null}<textarea${oneline ? html` class="oneline"` : null} name="text" required rows="${oneline ? 1 : 2}" placeholder="What should change? The agent that wrote it gets this"></textarea><button class="btn small" title="Enter sends; Shift+Enter for a new line">Send</button></form>`;
}

// The test plans of a stack's patches, in a panel its button opens, to review and send them together once the stack is
// on Phabricator: each a line saying whether its revision needs it, opening on the plan as the pointer comes over it,
// with its box to have it revised, and while its agent writes it, that agent's line. Clicking the plan checks it: you
// accepted it (a new version of it comes unchecked). Its Send button sets the checked ones on their revisions.
function testPlansPanel(r: RequestState, s: StackView, ctx: RenderContext): Html | null {
  const writing = (p: PatchView) => jobsOf(r).patch(p.id).findLast((j) => j.purpose?.what === "test-plan" && j.endedAt === undefined);
  const patches = livePatches(r, s)
    .filter((p) => !isDropped(r, p) && (p.testPlan ?? p.testPlanSent?.text ?? writing(p)) !== undefined)
    .reverse();
  if (!patches.length) return null;
  const back = requestUrl(r.id);
  const fold = `test-plans-${s.id}`;
  const form = `tp-send-${r.id}-${s.id}`;
  const content = () => {
    const entries = patches.map((p) => {
      const text = p.testPlan ?? p.testPlanSent?.text;
      const sent = p.testPlanSent;
      const job = writing(p);
      const why =
        text === undefined ? "Being written" : p.revision === undefined ? "Not on Phabricator yet" : settingTestPlan(r, p) ? `Being set on D${p.revision}` : sent?.text === text ? `D${p.revision} has it` : job ? "Being revised" : undefined;
      const box = html`<input type="checkbox" name="command" form="${form}" value="${JSON.stringify({ cmd: "set-test-plan", request: r.id, patch: p.id, text })}"${why ? html` disabled title="${why}"` : html` title="Accepted: Send sets it on D${p.revision}"`}>`;
      const status = why ? html`<span class="sub">${why}</span>` : html`<span class="tp-todo">${sent ? `To update on D${p.revision}, set ${formatDate(sent.t)}` : `To set on D${p.revision}`}</span>`;
      const link = p.revision ? html`<a class="phab" href="${phabUrl(p.revision)}" title="D${p.revision}" target="_blank" rel="noopener">${PHAB_ICON}</a>` : null;
      return html`<div class="tp-entry${why ? " tp-done" : null}${settingTestPlan(r, p) ? " tp-setting" : null}"><label class="tp-check">${box}</label><div class="tp-main"><div class="tp-title">${link}<b>${p.title}</b> ${status}</div>${
        text === undefined ? null : html`<div class="testplan">${testPlanBody(r, p, text)}</div>`
      }${job ? html`<div class="jobs">${jobLine(r, job, ctx)}</div>` : p.testPlan !== undefined ? reviseTestPlanBox(r, p, back, undefined, true) : null}</div></div>`;
    });
    return html`<div class="tp-list">${entries}</div><form class="cmd tp-foot" id="${form}" method="post" action="/api/commands"><input type="hidden" name="back" value="${back}"><button class="btn primary" data-tp-send disabled>${sendTestPlansLabel(0)}</button></form>`;
  };
  return html`<details class="tp-panel" data-fold="${fold}"><summary class="btn small" title="Review the stack's test plans, and set them on their revisions together">Test plans</summary><div class="tp-backdrop"><div class="tp-box" role="dialog" aria-label="Test plans"><div class="tp-headline"><b>Test plans</b><button type="button" class="btn small tp-close" title="Escape">Close</button></div>${foldContent(r, ctx, fold, content)}</div></div></details>`;
}

// Same text as client.js's.
function sendTestPlansLabel(n: number): string {
  return `Send ${n} test plan${n === 1 ? "" : "s"}`;
}

// The lines of b against a's, by their longest common subsequence: runs of kept (=), removed (-) and added (+) lines.
export function lineDiff(a: string, b: string): { op: "=" | "-" | "+"; lines: string[] }[] {
  const x = a.split("\n"), y = b.split("\n");
  const lcs = Array.from({ length: x.length + 1 }, () => new Array<number>(y.length + 1).fill(0));
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: { op: "=" | "-" | "+"; lines: string[] }[] = [];
  const add = (op: "=" | "-" | "+", line: string) => (out.at(-1)?.op === op ? out.at(-1)!.lines.push(line) : out.push({ op, lines: [line] }));
  let i = 0, j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) (add("=", x[i]), i++, j++);
    else if (i < x.length && (j === y.length || lcs[i + 1][j] >= lcs[i][j + 1])) add("-", x[i++]);
    else add("+", y[j++]);
  }
  return out;
}

// The bug its commit message starts with; the link of one to file opens Bugzilla's form prefilled with its draft.
function bugLabel(r: RequestState, p: PatchView, ctx: RenderContext): Html | null {
  if (hasBug(p)) {
    return html`<a class="bug" href="${bugUrl(p.bug)}" target="_blank" rel="noopener">Bug ${p.bug}</a>`;
  }
  // Filed once its critical review passed: it may still be dropped.
  if (p.bugDraft && isDraft(r, p)) {
    return html`<span class="bug none" title="To file once its critical review passes">bug to file</span>`;
  }
  if (p.bugDraft) {
    return html`<a class="bug tofile" data-patch="${p.id}" href="${enterBugUrl(p.bugDraft, ctx)}" data-bug-draft="${bugDraftData(r, p, p.bugDraft)}" target="_blank" rel="noopener" title="Opens a prefilled enter_bug.cgi; back here, paste its number in the field it leaves in its place">Bug to file</a>`;
  }
  return p.item === ANNOTATIONS_ITEM ? html`<span class="bug none" title="Goes under the meta bug">meta bug</span>` : html`<span class="bug missing" title="Its author gives it one: an open bug for this failure, or a draft to file">no bug yet</span>`;
}

// A recovery plan already answered: what you said, then what it planned, couldn't do and asked.
function pastPlan(r: RequestState, p: RequestState["recoveryPlans"][number]): Html {
  return html`<details class="note" data-fold="plan-${p.t}"><summary><b>You said: “${p.text.split("\n")[0]}”</b> <span class="sub">${formatDate(p.t)}</span></summary>${p.answer ? md(p.answer) : null}<ul>${p.plan.map(
    (c) => html`<li>${plannedLabel(c, r)}<div class="sub">${c.reason}</div></li>`,
  )}${p.cannotDo.map((t) => html`<li>Can't do: ${t}</li>`)}${p.questions.map((t) => html`<li>Asked you: ${t}</li>`)}</ul></details>`;
}

// What its authors found outside its scope and didn't fix, each from its item's latest report: those not sent yet
// become a request of their own on your click. Sent ones say where they went.
function findingsSection(r: RequestState, ctx: RenderContext): Html | null {
  // One fixed here is a work item of this request now: listed with the others, not here.
  // Those up to you first, then the others; the most recent first in each (a job id sorts by its start).
  const listed = findingsOf(r)
    .filter((f) => f.sentTo !== r.id)
    .sort((a, b) => Number(isOpen(b)) - Number(isOpen(a)) || b.job.localeCompare(a.job) || a.key.localeCompare(b.key));
  if (!listed.length) return null;
  const unsent = listed.filter(isOpen);
  // Items still investigating may find more: said, not waited for.
  const working = Object.values(r.items).filter((i) => !SETTLED.includes(i.state)).length;
  const head = sectionHead("Issues found outside its scope", listed.filter((f) => !f.dropped).length, undefined, unsent.length && working ? html`<span class="sub">${plural(working, "item")} still at work may find more</span>` : null, unsent.length ? html`<span class="sec-link">${planFindingsButton(r.id, unsent.length, requestUrl(r.id))}</span>` : null);
  const findingRow = (f: FindingEntry) => {
    const i = r.items[f.item];
    const where = f.filed !== undefined ? html` · on <a href="${bugUrl(f.filed)}" target="_blank" rel="noopener">Bug ${f.filed}</a>` : f.sentTo ? html` · sent to <a href="${requestUrl(f.sentTo)}">${f.sentTo}</a>` : null;
    const open = isOpen(f);
    return row({
      anchor: html`id="finding-${f.key}"`,
      fold: `finding-${f.key}`,
      // ✕ dropped by you, ✈ gone to a bug or another request.
      cls: open ? "choose" : f.dropped ? "dropped" : "handedover",
      tip: open ? "Up to you, nothing happens to it until then: Fix it makes it a work item of this request, File a bug puts it on a bug for someone else, 🗑 drops it, Make a request sends it with the others to a request of their own" : f.dropped ? "Dropped by you: nobody works on it" : f.filed !== undefined ? "On a bug you filed" : "Sent to another request",
      name: html`${f.title}`,
      title: f.title,
      end: open ? html`${fixFindingButton(r.id, f.key, requestUrl(r.id))}${fileFindingButton(r.id, f, ctx)}${dropFindingButton(r.id, f.key, requestUrl(r.id))}` : null,
      state: html`from <a href="#item-${f.item}">${i ? itemShortName(i) : f.item}</a>${where}`,
      body: html`<div class="testplan">${md(f.text, i?.group.tests ?? [], i ? itemFileLink(r.id, i.id) : undefined)}</div>`,
    });
  };
  const rows = html`<div class="rows">${listed.map(findingRow)}</div>`;
  const about = html`<p class="sub">Its agents came across these while fixing its work items, and left them: they aren't what this request asked for. ${unsent.length ? "“Fix it” makes one a work item of this request; “File a bug” puts one on a bug for someone else; “Make a request” sends all those not sent or dropped yet to a new request, whose agent merges duplicates, leaves out what's fixed elsewhere, and proposes work items for you to accept." : "Each went where its line says."}</p>`;
  return foldSection(r, ctx, "findings", "findings-section", head, () => html`${about}${rows}`);
}

// A note's subject on one line in bold, the rest when opened, one point per line.
// The factory's notes and the recovery plans already answered are all notes, oldest first.
function notesFold(r: RequestState, plans: RequestState["recoveryPlans"]): Html | null {
  const notes = [...r.notes.slice(-10).map((n) => ({ t: n.t, h: noteHtml(n) })), ...plans.map((p) => ({ t: p.t, h: pastPlan(r, p) }))].sort((a, b) => a.t.localeCompare(b.t));
  return notes.length ? html`<details class="fold" data-fold="notes"><summary class="sec-head">${sectionHead("Notes", notes.length)}</summary><div class="notes">${notes.map((n) => n.h)}</div></details>` : null;
}

function noteHtml(n: RequestState["notes"][number]): Html {
  const colon = n.text.indexOf(": ");
  const [title, body] = colon > 0 && colon < 80 ? [n.text.slice(0, colon), n.text.slice(colon + 2)] : [n.text, ""];
  const items = body.split("\n");
  const fold = `note-${n.t}`;
  return body
    ? html`<details class="note" data-fold="${fold}"><summary><b>${title}</b> <span class="sub">${formatDate(n.t)}${items.length > 1 ? ` · ${items.length} points` : ""}</span></summary>${
        items.length > 1 ? html`<ul>${items.map((x) => html`<li>${x}</li>`)}</ul>` : html`<p>${body}</p>`
      }</details>`
    : html`<div class="note"><b>${title}</b> <span class="sub">${formatDate(n.t)}</span></div>`;
}

// How we know, on one line: the kinds of evidence and whether the failure was reproduced, each label a link to
// the file its author wrote about it. A cause read off the code alone, or a failure nobody reproduced, is flagged.
function trustLine(r: RequestState, i: ItemView, ctx: RenderContext): Html | null {
  const inv = i.investigation;
  if (!inv) {
    return null;
  }
  // Reports from before evidence and reproduction were asked for: its author can still say.
  const ask = (!inv.files || !inv.reproduction) && itemBucket(r, i, ctx) !== "working" && hasAuthorSession(r, i.id) ? askEvidence(r, i) : null;
  const sources = [...new Set((inv.evidence ?? []).map((e) => e.source))];
  const evidence = !inv.evidence
    ? html`<span class="weak">Evidence not reported</span>`
    : html`${fileLink(r, i, "evidence", "Evidence")}: ${sources.every((x) => x === "code reading") ? html`<span class="weak">code reading only</span>` : sources.join(", ")}`;
  const rp = inv.reproduction;
  const repro = !rp
    ? html`<span class="weak">Reproduction not reported</span>`
    : !rp.reproduced
      ? html`<span class="bad">${fileLink(r, i, "reproduction", "Not reproduced")}</span>`
      : html`${fileLink(r, i, "reproduction", `Reproduced ${rp.where ?? ""}`.trim())}${rp.widened ? html`, ${fileLink(r, i, "widening", "race widened")}` : null}: <span class="rates" title="${rp.before}${rp.after ? ` → with the fix ${rp.after}` : ""}">${rp.before}${rp.after ? ` → ${rp.after}` : ""}</span>`;
  return html`${evidence} · ${repro}${ask}`;
}

// Verifying, with no push planned or on try: what the next one waits for (the stack changing: an item's fix, its
// reviews, the stack's), so it doesn't look stuck.
export function nextPushLine(r: RequestState): Html | null {
  if (r.step !== "verify on try") return null;
  const name = (item: ItemId | undefined) => (item === undefined ? "" : ` of ${r.items[item] ? itemShortName(r.items[item]) : item}`);
  const jobs = jobsOf(r).all.filter((j) => j.endedAt === undefined && j.kind !== "try-watch");
  const running = jobs.map((j) => `${jobLabel(j.name)}${name(j.item)}`);
  // An item's state, when none of its jobs runs (they say it already).
  const unsettled = Object.values(r.items).filter((i) => !SETTLED.includes(i.state) && !jobs.some((j) => j.item === i.id)).map((i) => `${itemShortName(i)} (${i.state})`);
  const waits = [...new Set([...running, ...unsettled])];
  if (!waits.length) return null;
  return html`<div class="sub">The next try push is planned once the stack is ready: waiting for ${waits.slice(0, 5).join(", ")}${waits.length > 5 ? ` and ${waits.length - 5} more` : ""}.</div>`;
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

// The file its author wrote about it, rendered in a new tab; the label alone when there is none.
function fileLink(r: RequestState, i: ItemView, which: "evidence" | "reproduction" | "widening", label: string): Html {
  const file = i.investigation?.files?.[which];
  return file ? html`<a href="/requests/${encodeURIComponent(r.id)}/items/${encodeURIComponent(i.id)}/files/${which}" target="_blank" rel="noopener" title="${file}">${label}</a>` : html`${label}`;
}

// Its DEBUG commits waiting for the stack's next try push, in stack-viewer: in its row's corner, as a patch's review link.
function debugLink(r: RequestState, i: ItemView): Html | null {
  const commits = i.state === "waiting for a try repro" ? (i.lastReport?.report as { commits?: string[] } | undefined)?.commits : undefined;
  return commits?.length ? html`<a href="/requests/${encodeURIComponent(r.id)}/items/${encodeURIComponent(i.id)}/debug" target="_blank" rel="noopener" title="Its DEBUG ${commits.length === 1 ? "commit" : "commits"}, in stack-viewer">review</a>` : null;
}

// In its ⋯ menu: a try push of its DEBUG commits, now; one of theirs waiting for your approval is replaced.
function debugPushEntry(r: RequestState, i: ItemView): Html | null {
  const commits = i.state === "waiting for a try repro" ? (i.lastReport?.report as { commits?: string[] } | undefined)?.commits : undefined;
  if (!commits?.length) return null;
  const since = i.lastReport ? r.jobs[i.lastReport.job]?.endedAt : undefined;
  const own = jobsOf(r).all.findLast((j) => j.purpose && /^plan:debug:[0-9a-f]+$/.test(j.purpose.key) && j.purpose.items?.includes(i.id) && (since === undefined || j.startedAt >= since));
  const ownPushes = own ? Object.keys(r.pushes).filter((id) => id.startsWith(`debug-${own.purpose!.key.slice("plan:debug:".length)}-`)) : [];
  return pushDebugButton(r.id, i.id, requestUrl(r.id), commits.map((c) => c.slice(0, 12)), waiting(r, ownPushes));
}

// Its push of their own still waiting for your approval: a new one replaces it.
function waiting(r: RequestState, pushes: string[]): string | undefined {
  return pushes.find((id) => !r.pushes[id].rev && r.pushes[id].declined === undefined && r.needsUser.some((n) => n.key === `approve-push:${id}`));
}

// What goes to try on top of the stack for a group that needs CI evidence: you see it before approving that push.
function debugCommitsHtml(r: RequestState, i: ItemView): Html | null {
  const report = i.state === "waiting for a try repro" ? (i.lastReport?.report as { commits?: string[]; profileGap?: string } | undefined) : undefined;
  const commits = report?.commits;
  if (!commits?.length) {
    return null;
  }
  // A push of their own planned since its author asked (plan:debug:…, its pushes debug-…).
  const since = i.lastReport ? r.jobs[i.lastReport.job]?.endedAt : undefined;
  const own = jobsOf(r).all.findLast((j) => j.purpose && /^plan:debug:[0-9a-f]+$/.test(j.purpose.key) && j.purpose.items?.includes(i.id) && (since === undefined || j.startedAt >= since));
  const ownPushes = own ? Object.keys(r.pushes).filter((id) => id.startsWith(`debug-${own.purpose!.key.slice("plan:debug:".length)}-`)) : [];
  const where = own
    ? html`go to try in a push of their own${ownPushes.length ? html` (${ownPushes.join(", ")})` : " being planned"}.`
    : html`go to try on top of the stack's next push.`;
  const list = commits.map((c) => c.slice(0, 12)).join(", ");
  return html`<p class="sub">Its DEBUG ${commits.length === 1 ? "commit" : "commits"} (${list}) ${where} <a href="/requests/${encodeURIComponent(r.id)}/items/${encodeURIComponent(i.id)}/debug" target="_blank">View ↗</a></p>${
    report?.profileGap ? html`<div class="note"><b>Why the profiles weren't enough:</b> ${md(report.profileGap, i.group.tests, itemFileLink(r.id, i.id))}</div>` : null
  }`;
}

function investigationHtml(i: ItemView): Html | null {
  const inv = i.investigation;
  if (!inv?.cause) {
    return null;
  }
  return html`<div class="why cause"><span>Cause:</span>${md(inv.cause, i.group.tests)}</div>`;
}

const ASK_EVIDENCE =
  "Before this goes further, show how you know. In the notes folder your prompt names (artifacts/ in your worktree if it names none), write evidence.md: what shows the cause (profiles, logs, local runs, or only reading the code), and why the fix belongs where it is. Write reproduction.md: how you reproduced the failure before your fix, locally (or, for a platform you don't have, in the factory's un-skip try push: never push to try yourself), and how often it failed without and with the fix; save a patch that widens the race as reproduction.diff. If you never reproduced it, do it now; if you can't, report the state \"not reproduced\". Don't change the fix unless reproducing it shows it is wrong.";

function askEvidence(r: RequestState, i: ItemView): Html {
  return html` <form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "continue", request: r.id, item: i.id }], requestUrl(r.id))}<input type="hidden" name="text" value="${ASK_EVIDENCE}"><button class="btn small" title="Resumes its author with: ${ASK_EVIDENCE}">Ask its author</button></form>`;
}

// The agents of a group, newest first, with what runs or failed, its builds (their mach profiles) and its patch's
// moz-phab runs (their profiles); the other scripts that went fine aren't worth a line.
function itemJobs(r: RequestState, i: ItemView, ctx: RenderContext): Html | null {
  const jobs = i.jobs
    .map((j) => r.jobs[j])
    .filter((j) => j.kind === "agent" || j.endedAt === undefined || j.exitCode !== 0 || j.machProfiles || j.purpose?.what === "mozphab")
    .reverse();
  return groupJobs(r, i, jobs, ctx);
}

// The request's own jobs (route-request, plan-try-pushes, phab polls…), newest first; what runs is said on its heading,
// a label each with how many run, so the page doesn't shift as they start and end. A try push's jobs (push, watch) are
// on its row, an answer to you above the box you typed in.
function requestJobs(r: RequestState, ctx: RenderContext): Html | null {
  const jobs = jobsOf(r).all
    .filter((j) => j.item === undefined && (j.endedAt !== undefined || !(j.name === "recover" || (j.purpose?.push !== undefined && j.purpose.push in r.pushes))))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const running = new Map<string, number>();
  for (const j of jobs.filter((j) => j.endedAt === undefined)) running.set(jobLabel(j.name), (running.get(jobLabel(j.name)) ?? 0) + 1);
  const now = running.size ? html`<span class="sub working">${[...running].map(([label, n]) => (n > 1 ? `${label} (${n})` : label)).join(", ")}</span>` : null;
  return jobs.length ? html`<details class="fold" data-fold="jobs"><summary class="sec-head">${sectionHead("Tasks", jobs.length, costOf(r, jobs, ctx), now)}</summary>${foldContent(r, ctx, "jobs", () => html`<div class="jobs">${jobs.map((j) => jobLine(r, j, ctx))}</div>`)}</details>` : null;
}

// A bug draft's description, its markdown to copy: to paste in the form when it's too long for the form's URL. Its id
// has its request's: a page shows several requests' meta bugs, and a split-off request keeps its patches' ids.
function description(r: RequestState, patch: string, text: string, leftOut: boolean): Html {
  const id = `${r.id}-${patch}`;
  return html`<details data-fold="desc-${id}"><summary>Description <textarea hidden id="desc-text-${id}">${text}</textarea><button type="button" class="btn small" data-copy="desc-text-${id}">Copy</button>${
    leftOut ? html` <span class="sub">not in the form: too long for its URL, paste it there</span>` : null
  }</summary><div class="desc">${md(text)}</div></details>`;
}

function bugDraftBox(r: RequestState, p: PatchView, back: string, ctx: RenderContext): Html {
  const d = p.bugDraft!;
  return html`<div class="box tofile">
    <h4>${d.product}::${d.component} · “${d.summary}”</h4>
    ${description(r, p.id, d.description, descriptionLeftOut(enterBugUrl(d, ctx)))}
    ${revisions(r, p.id)}${bugBox(r.id, p.id, back, "row")}
  </div>`;
}

// What your comments on a bug draft did: the draft above is the latest revision. Jobs from before 2026-10-19 don't
// have the comment.
function revisions(r: RequestState, patch: string): Html | null {
  const jobs = jobsOf(r).all.filter((j) => (j.purpose?.what === "revise-draft" && j.purpose.patch === patch) || (patch === "meta" && j.purpose?.what === "meta-draft" && j.purpose.key.includes(":revise:")));
  return jobs.length
    ? html`<div class="revisions">${jobs.map(
        (j) =>
          html`<div class="sub">${j.endedAt === undefined ? "Revising it after" : j.exitCode === 0 ? "Revised after" : "Couldn't revise it after"} your comment${j.purpose!.reason === undefined ? null : html` “${j.purpose!.reason}”`} · ${formatDate(j.startedAt)}${
            (j.said ?? j.outcome) ? html`<div class="answer"><b>It answered:</b> ${md(j.said ?? j.outcome!)}</div>` : null
          }</div>`,
      )}</div>`
    : null;
}

function depLine(r: RequestState, d: PatchView["deps"][number]): Html {
  const needed = r.patches[d.needs];
  const label = needed ? `“${patchTitle(needed)}”${needed.revision ? ` (D${needed.revision})` : ""}` : d.needs;
  const met = needed === undefined ? landedOutside(r, d.needs) : isLanded(r, needed);
  return html`<div class="dep${met ? " met" : ""}">${d.kind === "hard" ? "⛔ hard" : "🔗 soft"}: needs ${label} (${d.reason})</div>`;
}

// Who it waits for on Phabricator, or who accepted it or asked for changes.
// Where its revision stands, then each reviewer with its icon as on Phabricator.
const REVIEWER_TIPS: Record<ReviewerStatus["status"], string> = {
  accepted: "accepted",
  "accepted-prior": "accepted a prior diff",
  pending: "hasn't reviewed it yet",
  required: "is a blocking reviewer and hasn't reviewed it yet",
  blocking: "requested changes",
  "rejected-prior": "requested changes on a prior diff",
  resigned: "resigned",
};
function reviewText(p: PatchView): Html {
  const rv = p.review!;
  const what =
    rv.status === "accepted"
      ? "accepted"
      : rv.reviewers.some((x) => x.status === "blocking")
        ? "changes requested"
        : (({ "needs-review": "waiting for review", draft: "submitted", published: "landed", abandoned: "abandoned" }) as Record<string, string>)[rv.status] ?? rv.status;
  return html`${what}${rv.reviewers.length ? html`: ${join(rv.reviewers.map((x) => html`<span class="rv ${x.status}" title="${x.name} ${REVIEWER_TIPS[x.status]}">${x.name}</span>`), " ")}` : null}`;
}

// On the row's first line, shown on hover: its review effort (why, in its title), its size, and its Close.
function hoverInfo(r: RequestState, p: PatchView, item: ItemView | undefined, ctx: RenderContext): Html | null {
  const ix = indexes(r);
  if (!ix.effort) {
    ix.effort = new Map();
    for (const j of jobsOf(r).all) if (j.purpose?.what === "effort" && j.purpose.patch !== undefined) ix.effort.set(j.purpose.patch, j);
  }
  const why = ix.effort.get(p.id)?.outcome;
  const stat = ctx.diffStat?.(p);
  const parts = [
    p.effort === undefined ? null : html`<span${why ? html` title="${why}"` : null}>review effort ${p.effort}/5</span>`,
    stat ? html`<span class="stat"><span class="add">+${stat.added}</span> <span class="del">−${stat.removed}</span></span>` : null,
    rowMenu(r, p, item, ctx),
  ].filter((x) => x !== null);
  return parts.length ? html`<span class="onhover">${parts}</span>` : null;
}

// What's rarely needed on a patch's row, in a ⋯ menu: submitting it alone or with those under it, checking Phabricator now, dropping its group.
function rowMenu(r: RequestState, p: PatchView | undefined, item: ItemView | undefined, ctx: RenderContext): Html | null {
  const items = [
    p ? singleSubmitEntry(r, p, ctx) : null,
    p ? submitUpToEntry(r, p, ctx) : null,
    p?.revision !== undefined && r.step !== "done" ? pollPhabButton(r.id, requestUrl(r.id)) : null,
    item ? debugPushEntry(r, item) : null,
    item ? terminalButton(r, item.id, ctx) : null,
    p && item && closable(r, item, ctx) ? handBackButton(r.id, item.id, requestUrl(r.id)) : null,
  ].filter((x) => x !== null);
  return items.length ? html`<details class="menu"><summary class="btn small" title="More">⋯</summary><div class="menu-items">${items}</div></details>` : null;
}

// What changed since the version you approved, for the version it is now (the planner's approved-interdiff).
function sinceApprovedBox(r: RequestState, p: PatchView, ctx: RenderContext): Html | null {
  if (!p.approved) return null;
  const job = jobsOf(r).patch(p.id).findLast((j) => j.purpose?.what === "approved-interdiff" && j.purpose.sha === p.sha && j.purpose.approved === p.approved!.sha && j.exitCode === 0);
  const text = job && ctx.readData?.(`jobs/${job.job}/out.log`);
  if (!text) return null;
  const d = (JSON.parse(text) as { diff: string }).diff;
  return d.trim() ? html`<h4 class="part" title="Against ${p.approved.sha.slice(0, 12)}, the version you approved on ${p.approved.t.slice(0, 16).replace("T", " ")}">Interdiff since you approved it</h4>${diff(d, `approved-interdiff-${p.id}`)}` : null;
}

// Interdiff, the comments still to answer, and the drafted replies to post.
function reviewBox(r: RequestState, p: PatchView, interdiff: string | undefined): Html | null {
  const comments = p.review?.comments ?? [];
  const drafts = new Map(p.replyDrafts.map((d) => [d.commentId, d.text]));
  // Thanks, apologies too, said so: the classifier may have got one wrong.
  const shown = comments.filter((c) => c.author !== p.review?.author && (!c.done || drafts.has(c.id)) && !isAnswered(p, c));
  // An empty interdiff (from before they stopped being recorded): nothing changed.
  // One Phabricator has (resubmitted since): nothing left to look at.
  const changed = p.interdiffFile !== undefined && interdiff?.trim() !== "" && p.review?.diff?.commit !== p.sha;
  if (!changed && !shown.length) {
    return null;
  }
  const revision = p.review?.revision ?? p.revision;
  // Where each comment's answer stands: its draft reply is the answer; without one, the code is (its run's summary,
  // about all the comments it was given, on hover).
  const answer = (id: number): Html | null => {
    const job = jobsOf(r).patch(p.id).findLast((j) => j.purpose?.comments?.includes(id));
    if (!job) return comments.find((c) => c.id === id)?.kind === "none" ? null : html`<div class="answer sub">not answered yet</div>`;
    if (job.endedAt === undefined) return html`<div class="answer"><span class="working">being answered by its author</span></div>`;
    if (drafts.has(id)) return null;
    // Why it failed is on its ⚑ and its run, below: not repeated under each comment.
    if (job.exitCode !== 0) return html`<div class="answer sub">not answered: its author's run failed</div>`;
    const said = job.said ?? job.outcome ?? "";
    // Where that code is: on Phabricator (a diff since), in the interdiff above, still to reach the stack, or missing
    // from it (the stack's patch is Phabricator's: an answer lost on its way).
    const diff = p.review?.diff;
    if (diff && Date.parse(diff.created) > Date.parse(job.endedAt)) return html`<div class="answer sub" title="${said}">handled in the code, on Phabricator</div>`;
    if (changed) return html`<div class="answer sub" title="${said}">handled in the code, no reply</div>`;
    if (itemOf(r, p)?.state === "waiting for review") return html`<div class="answer warn" title="${said}">handled in the code, its author said, but the stack's patch is the one on Phabricator: its answer isn't in the stack</div>`;
    return html`<div class="answer sub" title="${said}">handled in the code, not in the stack yet</div>`;
  };
  // Each comment a thread under one bar: the comment, its author's answer, the reply to post.
  return html`${!changed ? null : html`<h4 class="part">Interdiff</h4>${interdiff === undefined ? html`<div class="sub">${p.interdiffFile} can't be read</div>` : diff(interdiff, `interdiff-${p.id}`)}`}${
    shown.length ? html`<h4 class="part">Review comments</h4>` : null
  }${(() => {
    // Inline comments made with a top-level comment (one submit) go under it, by file, as on Phabricator's timeline;
    // those of a submit without one under a head saying who and what they did.
    const parentOf = (c: InlineComment) => (c.file && c.group ? shown.find((x) => !x.file && x.group === c.group && x.author === c.author) : undefined);
    const nested = (inlines: InlineComment[]) => {
      // By path as Phabricator orders them (ExtensionChild.sys.mjs before child/).
      const files = [...new Set(inlines.map((x) => x.file!))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return html`<div class="nested">${files.map((f) => html`<div class="nested-file mono">${f}</div>${inlines.filter((x) => x.file === f).map((x) => thread(x, true))}`)}</div>`;
    };
    const drawn = new Set<number>();
    return shown.map((c) => {
      if (drawn.has(c.id) || parentOf(c)) return null;
      if (!c.file) {
        const inlines = shown.filter((x) => parentOf(x) === c);
        return thread(c, false, inlines.length ? nested(inlines) : null);
      }
      if (!c.group) return thread(c);
      const inlines = shown.filter((x) => x.file && x.group === c.group && x.author === c.author && !parentOf(x));
      for (const x of inlines) drawn.add(x.id);
      return html`<div class="thread"><div class="comment"><b>${c.author}</b>${did(c)}</div>${nested(inlines)}</div>`;
    });
  })()}`;

  // What its submit did to the revision, as Phabricator's timeline says it.
  function did(c: InlineComment): Html | null {
    return c.submit ? html` <span class="sub">${c.submit === "accept" ? "accepted it" : "requested changes"}</span>` : null;
  }

  // The comment, its author's answer, the reply to post, then the inline comments of its submit (under its bar).
  // Nested: one of those, under its file.
  function thread(c: InlineComment, nested = false, inlines: Html | null = null): Html {
    const draft = drafts.get(c.id);
    const open = revision ? html`<a class="btn small" href="${phabUrl(revision, c.id)}" target="_blank" rel="noopener" title="D${revision}#inline-${c.id}">Open comment ↗</a>` : null;
    const { frontmatter: fm, text } = frontmatter(c.text);
    const answers = c.replyTo === undefined ? undefined : comments.find((x) => x.id === c.replyTo);
    const where = nested
      ? html`${c.line ? html`<span class="sub mono">${commentLines(c)}</span>` : null}${answers ? html`<span class="sub">reply to ${answers.author}</span>` : null}`
      : html`<b>${c.author}</b>${c.file ? null : did(c)}${c.file ? html` <span class="sub mono">${c.file}${c.line ? `:${commentLines(c)}` : ""}</span>` : null}${answers ? html` <span class="sub">reply to ${answers.author}</span>` : null}`;
    // Without a reply to copy (handled in the code), the comment's own header has the link: marking it done is there.
    return html`<div class="thread${nested ? " in" : ""}" data-comment="${c.id}"><div class="comment">${where}${fm ? badges(fm) : null}${c.kind ? html` <span class="sub">(${c.kind === "none" ? "nothing to answer" : c.kind})</span>` : null}${draft === undefined ? html` ${open}` : null}${remarkup(text)}${
      c.suggestion ? html`<pre class="diff">${c.suggestion}</pre>` : null
    }</div>${c.author === p.review?.author ? null : answer(c.id)}${
      draft !== undefined
        ? html`<div class="draftreply"><div class="parthead"><b>Draft reply</b>${copyButton(`reply-${p.id}-${c.id}`, "Copy reply", true, REPLY_PREFIX)}${open}</div><textarea rows="${replyRows(draft)}" id="reply-${p.id}-${c.id}">${draft}</textarea></div>`
        : null
    }${inlines}</div>`;
  }
}

// reviewhelper-bot's severity and category, as Phabricator's badges.
function badges(fm: Frontmatter): Html {
  return html` <span class="badge ${fm.severity}">${fm.severity}</span>${fm.category ? html`<span class="badge category">${raw(CATEGORY_ICONS[fm.category])}${capitalized(fm.category)}</span>` : null}`;
}

// Font Awesome's icons for reviewhelper-bot's categories, drawn small in the badge's color.
const CATEGORY_ICONS: Record<string, string> = Object.fromEntries(
  Object.entries({
    security: '<rect x="3" y="7" width="10" height="7" rx="1"/><path d="M5 7V5a3 3 0 0 1 6 0v2" fill="none" stroke="currentColor" stroke-width="1.6"/>',
    correctness: '<ellipse cx="8" cy="9.5" rx="3.5" ry="4.5"/><circle cx="8" cy="4" r="2"/><path d="M2 6l2.5 1.5M14 6l-2.5 1.5M1.5 10h3M14.5 10h-3M2 14l2.5-1.5M14 14l-2.5-1.5" stroke="currentColor" stroke-width="1.3"/>',
    performance: '<path d="M9.5 1L3 9h4l-1 6 6.5-8h-4z"/>',
    maintainability: '<path d="M14.5 4.2l-2.3 2.3-2.4-.4-.4-2.4 2.3-2.3a4 4 0 0 0-5 5L1.5 11.6a1.4 1.4 0 0 0 2 2l5.2-5.2a4 4 0 0 0 5.8-4.2z"/>',
    style: '<path d="M14.5 1.5c-1 0-6.5 5-8 7l1 1c2-1.5 7-7 7-8zM5.5 9.5c-2 0-2.5 1.5-2.5 2.5S2 14 1.5 14.5c2.5.5 5.5 0 5-3.5z"/>',
    scope: '<circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="8" cy="8" r="3.6" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="8" cy="8" r="1.3"/>',
  }).map(([k, v]) => [k, `<svg viewBox="0 0 16 16" width="10" height="10" fill="currentColor" aria-hidden="true">${v}</svg>`]),
);

// Tall enough to read it whole, wrapped at about 110 characters, up to 8 lines.
// What a reply the factory drafted says it is, on Phabricator (isAnswered reads past it).
const REPLY_PREFIX = "[Claude's reply]\n";

function replyRows(text: string): number {
  return Math.min(8, text.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 110)), 0));
}

// The lines a diff adds and removes (not those that changed only with the base).
function lineCounts(lines: string[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (/^(\+\+\+|---) /.test(line)) continue;
    if (line[0] === "+") added++;
    else if (line[0] === "-") removed++;
  }
  return { added, removed };
}

// Each file a diff changes, with its lines added and removed (not those that changed only with the base), then their total.
function diffStat(lines: string[]): Html {
  const files: { name: string; added: number; removed: number }[] = [];
  for (const line of lines) {
    const file = /^diff --git a\/.* b\/(.*)$/.exec(line);
    if (file) files.push({ name: file[1], added: 0, removed: 0 });
    else if (files.length && /^[+-]/.test(line) && !/^(\+\+\+|---) /.test(line)) files.at(-1)![line[0] === "+" ? "added" : "removed"]++;
  }
  const row = (name: string, added: number, removed: number) => html`<td>${name}</td><td class="a">${added ? `+${added}` : null}</td><td class="r">${removed ? `−${removed}` : null}</td>`;
  const sum = (k: "added" | "removed") => files.reduce((n, f) => n + f[k], 0);
  // Under several files, their total.
  return html`<table class="diffstat">${files.map((f) => html`<tr>${row(f.name, f.added, f.removed)}</tr>`)}${files.length > 1 ? html`<tr class="total">${row(`${files.length} files changed`, sum("added"), sum("removed"))}</tr>` : null}</table>`;
}

// Past CLIP_LINES lines, with a fold key (unique in its request): its start, faded out, then a button that shows it
// all, so what comes after a long one (replies to draft) stays a scroll away.
const CLIP_LINES = 25;
export function diff(text: string, fold?: string): Html {
  const lines = text.split("\n");
  const pre = html`<pre class="diff">${lines.map((line, i) => {
    const nl = i === 0 ? "" : "\n";
    // An interdiff's line that changed only with the base (stack.ts interdiff): pale, as on Phabricator.
    if (/^~[+-]/.test(line)) {
      return html`${nl}<span class="${line[1] === "+" ? "a" : "r"} rebase" title="Changed by the new base, not by the patch">${line.slice(1)}</span>`;
    }
    if (line.startsWith("@@")) {
      return html`${nl}<span class="h">${line}</span>`;
    }
    if (line.startsWith("+")) {
      return html`${nl}<span class="a">${line}</span>`;
    }
    if (line.startsWith("-")) {
      return html`${nl}<span class="r">${line}</span>`;
    }
    return html`${nl}${line}`;
  })}</pre>`;
  if (fold === undefined || lines.length <= CLIP_LINES + 10) return pre;
  return html`<div class="clip" data-fold="${fold}">${diffStat(lines)}${pre}<button type="button" class="btn small clip-toggle"><span class="more">Show all ${lines.length} lines</span><span class="less">Show less</span></button></div>`;
}


// The latest critical review's findings when no run of its author took them up (nits once it's submitted): yours to
// take or leave, rather than gone unseen.
function leftFindings(r: RequestState, p: PatchView, ctx: RenderContext): Html | null {
  // Landed or abandoned: too late for them.
  if (p.review?.status === "published" || p.review?.status === "abandoned") return null;
  const review = jobsOf(r).patch(p.id).findLast((j) => j.name === "review-patch" && j.exitCode === 0);
  if (!review || jobsOf(r).item(p.item).some((j) => j.purpose?.key.startsWith("author:") && j.startedAt > review.startedAt)) return null;
  const text = ctx.readData?.(`requests/${r.id}/reports/${review.job}.json`);
  const report = text === undefined ? undefined : (JSON.parse(text) as ReviewPatchReport);
  if (report?.verdict !== "findings") return null;
  const line = (f: ReviewPatchReport["findings"][number]) => `${f.severity}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}: ${f.text}`;
  const message = `A critical reviewer left these on your patch; address them by amending your commit, or say in one line why not:\n${report.findings.map((f) => `- ${line(f)}`).join("\n")}`;
  const item = p.item ? r.items[p.item] : undefined;
  const send = item && talkBox(r, item, ctx, p) ? html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "comment-fix", request: r.id, patch: p.id, text: message }], requestUrl(r.id))}<button class="btn small" title="Resumes its author's session with these findings; its patch then goes through lint and critical review again">Send to its author</button></form>` : null;
  return html`<h4 class="part">Critical review (Opus): not sent to its author${send}</h4><ul class="findings">${report.findings.map(
    (f) => html`<li><span class="sub">${f.severity}${f.file ? html` · <span class="mono">${f.file}${f.line ? `:${f.line}` : ""}</span>` : null}</span> ${f.text}</li>`,
  )}</ul>`;
}

// Once Lando took the push: what it waits for, with its Treeherder link.
function landoState(job: JobView, ctx: RenderContext, submitted: Html | string, before: Html | string): Html | string {
  const url = ctx.landoUrl?.(job);
  return url ? html`${submitted} · <a href="${url}" target="_blank" rel="noopener">Treeherder ↗</a>` : before;
}

// The patch in stack-viewer, where comments go back to its author.
function viewLink(r: RequestState, p: PatchView, label = "review"): Html {
  return html`<a href="/requests/${encodeURIComponent(r.id)}/patches/${encodeURIComponent(p.id)}/view" target="_blank" rel="noopener" title="Opens the patch in stack-viewer; your comments there go to its author">${label}</a>`;
}

// One row per try push: its purpose, tasks and, while it waits for you, Approve and Decline; then where it
// stands. Opened, its whole purpose, its jobs laid out like Treeherder, its command and try_task_config, and the box
// to say why not.
function pushRowOf(r: RequestState, p: PushView, ctx: RenderContext): Html {
  const tasks = `/api/requests/${encodeURIComponent(r.id)}/pushes/${encodeURIComponent(p.id)}/tasks`;
  const waiting = isWaiting(r, p);
  const job = jobsOf(r).push(p.id).findLast((j) => j.purpose?.what === "push");
  return row({
    anchor: html`id="push-${p.id}" data-push="${p.id}"${p.taskCount === undefined ? null : html` data-tasks="${tasks}"`}`,
    fold: `push-${p.id}`,
    cls: p.rev ? ({ ok: "ok", bad: "find", run: "run" } as const)[pushResultClass(p)] : waiting || (job && job.exitCode !== 0 && job.endedAt) ? "find" : p.declined === undefined ? "run" : "closed",
    tip: p.rev
      ? { ok: "Green on try", bad: "Failures on try", run: "Running on try" }[pushResultClass(p)]
      : waiting
        ? "Waiting for your approval"
        : job && job.exitCode !== 0 && job.endedAt
          ? "Not pushed: see its ⚑"
          : p.declined === undefined
            ? "Being pushed"
            : "Declined or withdrawn",
    // What it's for in a few words; its planner's full purpose in its title and body.
    name: html`${pushName(r, p.id)}: ${p.title ?? p.purpose}`,
    title: p.purpose,
    end: html`${p.taskCount === undefined ? null : html`<span>${plural(p.taskCount, "task")}</span><a class="btn small" href="/requests/${encodeURIComponent(r.id)}/pushes/${encodeURIComponent(p.id)}/view" target="_blank" rel="noopener" title="The commits it carries, in stack-viewer">View stack ↗</a>`}${
      p.rev ? html`<a class="mono" href="${pushUrl(p)}" target="_blank" rel="noopener">${p.rev.slice(0, 12)}</a>` : null
    }${waiting ? html`${approvePushControls(r, [p], requestUrl(r.id))}${discardButton(r, p)}` : null}${
      revisable(r, p) ? html`<button type="button" class="btn small" data-revise title="Tell the agent that planned it what to change">Revise…</button>` : null
    }`,
    state: html`${
      p.rev
        ? pushOutcome(r, p, ctx)
        : p.declined !== undefined
          ? p.withdrawn
            ? html`withdrawn by the factory: ${p.declined}`
            : p.replan
              ? html`you asked for a revision: ${p.declined}`
              : p.declined === DISCARDED
                ? "you discarded it"
                : html`you declined it: ${p.declined}`
          : waiting
            ? html`waiting for your approval${rebuildOf(p) > 1 ? html` · each job run ${rebuildOf(p)} times` : null}${p.title && p.purpose ? html`<div class="sub">${p.purpose}</div>` : null}`
            : !job
              ? submitHold(r, p, ctx) ?? "approved"
              : job.endedAt === undefined
                ? landoState(job, ctx, html`submitted, waiting for Lando to land it (${elapsed(job.startedAt, ctx)})`, html`approved, pushing for ${elapsed(job.startedAt, ctx)}`)
                : job.exitCode === 0
                  ? landoState(job, ctx, "submitted, waiting for Lando to land it", "pushed, waiting for its revision")
                  : r.needsUser.some((n) => n.key === `failed:${job.job}`)
                    ? "approved, not pushed: see its ⚑ above"
                    : html`not pushed: ${pushError(job.error)}`
    }`,
    trust: revisedText(r, p),
    warn: waiting ? dryRunWarnings(r, p) : null,
    // While it waits for you, what it would run; once made, what came of it, its jobs and command folded under it.
    // While it waits for you, what it would run is in sight once opened, without a fetch.
    ...(waiting ? {} : { lazy: { r, ctx } }),
    // Its goal, said while it waited for you, stays in sight once you've decided.
    body: () => html`${!waiting && p.title && p.purpose ? html`<div class="purpose">${p.purpose}</div>` : null}${sinceSection(r, p, ctx)}${waiting ? null : pushAnalysis(r, p, ctx)}${
      waiting ? pushJobs(p) : html`<details class="fold" data-fold="pushjobs-${p.id}"><summary>Its jobs, commits and command</summary>${pushJobs(p)}</details>`
    }${revisable(r, p) ? reviseBox(r, p) : null}`,
  });
}

// An approved push of a stack you copied the moz-phab submit command of: none is made from its worktree while moz-phab
// may be rewriting its branch (next.ts, submitting), at most SUBMIT_HOLD_MS after you copied it.
function submitHold(r: RequestState, p: PushView, ctx: RenderContext): string | undefined {
  const stack = jobsOf(r).push(p.id).find((j) => j.purpose?.what === "dry-run")?.purpose?.stack;
  const st = stack === undefined ? undefined : r.stacks[stack];
  if (!st?.submitCopied || !st.order.some((pid) => r.patches[pid]?.revision === undefined)) return undefined;
  const until = Date.parse(st.submitCopied) + SUBMIT_HOLD_MS;
  if (ctx.now >= until) return undefined;
  const hm = (t: number) => new Date(t).toISOString().slice(11, 16);
  return `approved, pushed at ${hm(until)} UTC at the latest: you copied the moz-phab submit command at ${hm(Date.parse(st.submitCopied))}, and until every patch has its revision moz-phab may still be rewriting the stack's branch`;
}

// How many times each of its jobs runs (mach try --rebuild): mach lowers it to 3 with --full.
function rebuildOf(p: PushView): number {
  const i = p.command?.indexOf("--rebuild") ?? -1;
  const asked = i >= 0 ? Number(p.command![i + 1]) : 1;
  return p.command?.includes("--full") ? Math.min(asked, 3) : asked;
}

// A push planned again after your comment: what you said, and what its planner answered (its revision run's answer).
function revisedText(r: RequestState, p: PushView): Html | null {
  if (!p.revises?.length) return null;
  const said = p.revises.map((id) => r.pushes[id]?.declined).filter((x) => x !== undefined);
  const job = jobsOf(r).all.findLast((j) => j.purpose?.what === "plan-pushes" && j.purpose.pushes?.join() === p.revises!.join());
  const yours = p.revises.every((id) => !r.pushes[id]?.withdrawn);
  return html`${yours ? "revised after you said" : "revised after"} <span class="said">“${said.join("”, “")}”</span>${job?.outcome ? html` · <b>its planner:</b> ${job.outcome}` : null}`;
}

// What it's judged by: what changed in the stack since its previous push (each changed patch's interdiff and what its
// author said it fixes), and that push's regressions with the patch that claims to fix each.
function sinceSection(r: RequestState, p: PushView, ctx: RenderContext): Html | null {
  // A push planned before the planner knew of the changes still shows them while it waits for you. One its author asked
  // for: its item's patches, compared with the latest push that had them (next.ts askedSince).
  const asker = r.needsUser.find((n) => n.key === `approve-push:${p.id}`)?.item;
  const stack = jobsOf(r).push(p.id).find((j) => j.purpose?.what === "dry-run")?.purpose?.stack ?? (asker === undefined ? undefined : `asked:${asker}`);
  const latest = stack === undefined ? undefined : r.pushChanges[stack];
  const since = p.since ?? (isWaiting(r, p) && latest?.since !== p.id ? latest?.since : undefined);
  if (since === undefined) {
    return null;
  }
  const prev = r.pushes[since];
  // Its own stack's (an asked push's: its item's), another stack's compared with the same push being another list.
  const changes = latest?.since === since ? latest : Object.values(r.pushChanges).find((c) => c.since === since);
  const title = (id: string) => (r.patches[id] ? patchTitle(r.patches[id]) : id);
  // Those nothing fixes first: this push won't fix them; each with a box to tell the author of the patch that broke it.
  const link = (id: string) => html`<a href="#patch-${id}">${title(id)}</a>`;
  const statusOf = (g: Regression) => regressionStatus(r, g);
  const tell = (g: Regression) => {
    const item = g.causedBy ? r.patches[g.causedBy]?.item : undefined;
    return item === undefined
      ? null
      : html`<form class="cmd inline-tell" method="post" action="/api/commands">${commandFields([{ cmd: "continue", request: r.id, item }], requestUrl(r.id))}<textarea class="oneline" name="text" required rows="1">${`The stack's last try push still has this regression from your patch, and nothing since fixes it: ${g.failure} Fix it, or show it fails the same way on central.`}</textarea><button class="btn small">Tell its author</button></form>`;
  };
  // One central has too isn't the stack's, but in a burndown it's still the request's to fix: who fixes it.
  const fixer = (g: Regression): Html => {
    const item = g.fixedBy ? r.items[r.patches[g.fixedBy]?.item ?? ""] : [...g.failure.matchAll(/[\w.-]+\.(?:js|html|xhtml|py)\b/g)].map((m) => itemOfTest(r, m[0])).find((i) => i !== undefined);
    if (!item) return html`no work item for it yet`;
    return html`${g.fixedBy ? html`its fix: ${link(g.fixedBy)}, ` : null}<a href="#${itemAnchor(r, item)}">${stateText(r, item, ctx)}</a>`;
  };
  const regression = (g: Regression) => {
    const central = statusOf(g) === "pre-existing";
    return html`<li><div class="clamp1" data-expand title="Click to see all of it">${md(g.failure)}</div><div class="sub clamp1" data-expand title="Click to see all of it">${g.causedBy && !central ? html`broken by ${link(g.causedBy)} · ` : null}${g.fixedBy && !central ? html`fixed by ${link(g.fixedBy)}: ` : null}${g.how}</div>${central ? html`<div class="next">→ ${fixer(g)}</div>` : null}${statusOf(g) === "not fixed" ? tell(g) : null}</li>`;
  };
  const STATUSES: [string, string][] = [["not fixed", "not fixed yet"], ["fixed", "fixed since"], ["patch removed", "gone with the patch that caused it"], ["pre-existing", "not from the stack: central fails the same way"]];
  // What it's meant to check, shown while you decide on it; once made, its own results say what it showed.
  const regressions = p.regressions?.length && !p.rev
    ? html`<h4 class="part">The regressions of ${pushName(r, since)}</h4>${STATUSES.map(([st, label]) => {
        const these = p.regressions!.filter((g) => statusOf(g) === st);
        return these.length ? html`<h5 class="verdict">${label} <span class="count">${these.length}</span>${st === "not fixed" ? html`: this push won't fix them` : null}</h5><ul class="regressions">${these.map(regression)}</ul>` : null;
      })}`
    : null;
  const changed = changes?.changes.filter((c) => c.status !== "same") ?? [];
  const list = changes
    ? html`<h4 class="part">Changed since ${pushName(r, since)}${prev?.rev ? html` (<a href="${pushUrl(prev)}" target="_blank" rel="noopener">${(prev.summary ?? prev.result ?? "").split(":")[0]}</a>)` : null}</h4>${
        changed.length === 0 && changes.removed.length === 0
          ? html`<div class="sub">Nothing: the same patches.</div>`
          // New first, then changed, then gone: one list, one "more".
          : html`<ul class="changes">${firstOf(5, [...changed.filter((c) => c.status === "new"), ...changed.filter((c) => c.status !== "new")].map((c) => {
              // A changed patch's interdiff, a new one's diff.
              const text = c.status === "new" ? (c.new ? ctx.commitDiff?.(c.new) : undefined) : c.interdiffFile ? ctx.readData?.(c.interdiffFile) : undefined;
              const said = authorSaid(r, c.patch);
              const head = html`<a href="#patch-${c.patch}">${title(c.patch)}</a>${said ? html`<div class="sub clamp1" title="${said}">${said}</div>` : null}`;
              if (text === undefined) return html`<li><b>${c.status === "new" ? "new" : "changed"}</b>: ${head}</li>`;
              // Its interdiff (its diff, for a new one) opens from its "changed", which says how much changed.
              const { added, removed } = lineCounts(text.split("\n"));
              return html`<li><details class="fold" data-fold="since-${p.id}-${c.patch}"><summary><b>${c.status === "new" ? "new" : "changed"}</b> <span class="diffcount" title="${c.status === "new" ? "Its diff" : "Its interdiff"}"><span class="a">+${added}</span> <span class="r">−${removed}</span></span>: ${head}</summary>${diff(text, `since-${p.id}-${c.patch}-diff`)}</details></li>`;
            }).concat(changes.removed.map((x) => html`<li><b>gone</b>: ${x.title}</li>`)), `since-changed-${p.id}`)}</ul>`
      }`
    : null;
  return html`${regressions}${list}`;
}

// Whether you approved it in stack-viewer: said once you did, and while a submit would send it without (not approved
// yet: from the submit step on, when it's what the factory waits for).
function approvalText(r: RequestState, p: PatchView, ctx: RenderContext): Html | null {
  // On Phabricator: resubmitted from its interdiff, with no approval.
  if (isLanded(r, p) || isDropped(r, p) || !stackOfPatch(r, p.id) || p.revision !== undefined) return null;
  const status = reviewStatus(p, ctx.fingerprint);
  if (status === "approved") return html`<span class="approved" title="You approved it: ready to submit">ready</span>`;
  if (!unapproved([p], ctx.fingerprint).length) return null;
  if (status === "changed") return html`<span class="sub" title="You approved an earlier version; it's submitted once you approve this one">changed since you approved it</span>`;
  return REQUEST_STEPS.indexOf(r.step) >= REQUEST_STEPS.indexOf("submit") ? html`<span class="sub" title="Review it and approve it: the stack is submitted once every patch is approved">needs your review</span>` : null;
}

// Its landing backed out: whether it caused it, and what it waits for.
function backoutText(r: RequestState, p: PatchView): Html | null {
  const b = r.backouts[p.id];
  if (!b || p.review?.status === "published") return null;
  const why = b.reason.split("\n")[0];
  const state = !b.culprit ? "backed out with another patch: it can land again" : b.verified ? "backed out, its fix green on try: it can land again" : "backed out: its fix needs a green try run first";
  return html`<span class="bad" title="${why}">${state}</span>`;
}

// A list's first two items, the rest folded under "+n more".
function firstTwo(fold: string, items: Html[]): Html {
  return firstOf(2, items, fold);
}

// What the latest run of a patch's author said it did.
function authorSaid(r: RequestState, patch: string): string | undefined {
  const item = r.patches[patch]?.item;
  return item === undefined ? undefined : (r.items[item]?.lastReport?.report as { summary?: string } | undefined)?.summary;
}

// Planned, and its approval is still asked.
function isWaiting(r: RequestState, p: PushView): boolean {
  return !p.rev && p.declined === undefined && r.needsUser.some((n) => n.key === `approve-push:${p.id}`);
}

// The dry run's warnings, which its approval ⚑ carries after "N tasks · purpose" (see handlers.ts, "dry-run").
function dryRunWarnings(r: RequestState, p: PushView): Html | null {
  let rest = r.needsUser.find((n) => n.key === `approve-push:${p.id}`)!.detail;
  for (const known of [`${p.taskCount} tasks`, p.purpose]) {
    if (rest === known) {
      return null;
    }
    if (!rest.startsWith(`${known} · `)) {
      // Not written by the dry run: nothing to tell apart.
      return known === p.purpose ? html`⚠ ${rest}` : null;
    }
    rest = rest.slice(known.length + 3);
  }
  return html`⚠ ${rest}`;
}

function pushJobs(p: PushView): Html {
  return p.taskCount === undefined ? html`<pre class="mono command">${p.command.join(" ")}</pre>` : html`<div class="ptasks">Loading…</div>`;
}

// The authors its failures were sent to (those in tests their patches change or fix).
function routedTo(r: RequestState, p: PushView): ItemView[] {
  let byPush = indexes(r).routed;
  if (!byPush) {
    byPush = indexes(r).routed = new Map();
    for (const j of jobsOf(r).all) {
      const m = j.purpose?.reason === "try" && j.item !== undefined ? /:try:([^:]+)(:final)?$/.exec(j.purpose.key) : null;
      if (m) byPush.set(m[1], (byPush.get(m[1]) ?? new Set()).add(j.item!));
    }
  }
  return [...(byPush.get(p.id) ?? [])].flatMap((id) => (r.items[id] ? [r.items[id]] : []));
}

// A push an author asked for (…-ask-<hash of the run that asked>): its results go back to that author, whose answer
// says what came of them: the run resumed with them (author:<item>:asked:<that run>), not a later push's.
function askedBy(r: RequestState, p: PushView): { item: ItemView; job?: JobView } | undefined {
  const m = /^(.*)-ask-([0-9a-f]{4})(-\d+)?(-v\d+)?$/.exec(p.id);
  const item = m ? Object.values(r.items).find((i) => i.id.replace(/^i-/, "").slice(0, 24) === m[1]) : undefined;
  if (!m || !item) return undefined;
  return { item, job: jobsOf(r).item(item.id).findLast((j) => j.purpose?.reason === "asked push" && shortHash([j.purpose.key.split(":asked:")[1] ?? ""]).startsWith(m[2])) };
}

// One line: how many jobs failed, and what the factory made of them.
function pushOutcome(r: RequestState, p: PushView, ctx: RenderContext): Html {
  const status = pushStatus(p);
  // "32 jobs, 5 failed (3 retried): <every job>…" → its count; the jobs are under it.
  const count = status.split(":")[0];
  // Once finished, a push of a stack says what it showed of its fixes.
  const commits = stackPushCommits(r, p, ctx);
  if (!(commits && p.result) && p.result !== "failures" && !p.progress?.failures) return html`${status}`;
  const d = pushDecisions(r, p, ctx);
  const o = commits && p.result ? stackOutcome(r, p, commits) : undefined;
  const fixes = [...(o?.held.length ? [`${plural(o.held.length, "fix", "fixes")} held`] : []), ...(o?.failed.length ? [`${plural(o.failed.length, "fix", "fixes")} failed`] : [])];
  const counts = BUCKETS.flatMap(([b, title]) => {
    const n = d.tests.filter((t) => t.decision.bucket === b).length;
    return n ? [`${n} ${title.toLowerCase()}`] : [];
  });
  const asker = askedBy(r, p);
  const answer = asker?.job?.outcome;
  const said = asker ? (asker.job ? (asker.job.endedAt ? html`its author: ${answer ?? "done"}` : "its author is reading the results") : p.result === undefined ? "results go to its author" : null) : null;
  const authors = asker ? [] : routedTo(r, p);
  const sent = authors.length ? `sent to the author${authors.length > 1 ? "s" : ""} of ${authors.map((i) => groupLabel(r, i)).join(", ")}` : null;
  return html`${count}${fixes.length ? html` · ${fixes.join(", ")}` : null}${counts.length ? html` · ${plural(d.tests.length, "test")}: ${counts.join(", ")}` : null}${sent ? html` · ${sent}` : null}${said ? html` · ${said}` : null}`;
}

// A burndown's own: of a push of no patch that ran other folders too (one given for several requests), only its
// folder's tests. A push of its stack's patches keeps them all: a patch may break a test elsewhere.
function ownFolder(r: RequestState, p: PushView): string | undefined {
  return r.kind === "burndown" && r.folder && !ofStack(r, p) ? r.folder.replace(/\/+$/, "") : undefined;
}

function ownFailing(r: RequestState, p: PushView): NonNullable<PushView["failing"]> {
  const folder = ownFolder(r, p);
  return (p.failing ?? []).filter((f) => folder === undefined || !f.test.includes("/") || f.test.startsWith(`${folder}/`));
}

// The same of what triage made of its failures (a job that failed as a whole stays: it names no test).
function ownAnalysis(r: RequestState, p: PushView): NonNullable<PushView["analysis"]> {
  const folder = ownFolder(r, p);
  return (p.analysis ?? []).filter((c) => folder === undefined || !c.test?.includes("/") || c.test.startsWith(`${folder}/`) || c.verdict === "infra");
}

// A test with no work item here, or one you dropped, that another open request has one for: that request's.
function leftTo(r: RequestState, test: string, item: ItemView | undefined, ctx: RenderContext): Html | null {
  if (item && item.state !== "handed back") return null;
  const other = ctx.testElsewhere?.(test, r.id);
  return other ? html`left to <a href="${requestUrl(other.id)}">${requestName(other)}</a>` : null;
}

// A test's latest work item, not one merged into another (closed as left as-is): the one it was merged into.
function itemOfTest(r: RequestState, test: string): ItemView | undefined {
  let byTest = indexes(r).items;
  if (!byTest) {
    byTest = indexes(r).items = new Map();
    for (const i of Object.values(r.items)) for (const k of new Set(i.group.tests.map(testKey))) byTest.set(k, [...(byTest.get(k) ?? []), i]);
  }
  const all = byTest.get(testKey(test)) ?? [];
  return all.findLast((i) => i.state !== "left as-is") ?? all.at(-1);
}

// A push of a stack, by the commits it carried (its dry run's): each fix in it whose tests failed, each other test that
// failed (with where its fix is, if it has one now), and each fix whose tests didn't fail.
interface StackOutcome {
  failed: { item: ItemView; pids: PatchId[]; tests: FailedTest[] }[];
  others: FailedTest[];
  held: { item: ItemView; pids: PatchId[] }[];
}
interface FailedTest {
  test: string; // as shown: relative to the request's folder
  path?: string; // as triage or the result table named it
  configs: string[];
  evidence?: string;
  verdict?: string; // triage's, when it looked
  patches: PatchId[]; // the patches triage blamed
}

// Every push row asks it of every patch, whose past shas run to hundreds: kept for the render.
function carried(r: RequestState, commits: string[], pid: PatchId): boolean {
  return scoped(r, `carried ${pid} ${commits.join()}`, () => {
    const x = r.patches[pid];
    const shas = [...(r.patchShas?.[pid] ?? []), ...(x.pastShas ?? []), x.sha];
    return commits.some((c) => shas.some((sha) => sha.startsWith(c) || c.startsWith(sha)));
  });
}

function stackOutcome(r: RequestState, p: PushView, commits: string[]): StackOutcome {
  const patchOf = (ref: string) => r.patches[ref] ?? Object.values(r.patches).find((x) => [x.sha, ...(x.pastShas ?? [])].some((s) => s.startsWith(ref) || ref.startsWith(s)));
  // Every test that failed, once: triage's cells (a test by its path or file name, configs as a job name or a list),
  // then those it didn't look at. "fixed" isn't a failure.
  const tests = new Map<string, FailedTest>();
  const configsOf = (c: string | undefined) => (c ?? "").split(/[;,]\s*/).map((x) => x.trim().replace(/^test-/, "")).filter(Boolean);
  for (const c of ownAnalysis(r, p)) {
    if (c.verdict === "fixed") continue;
    const name = c.test ? relativeTest(r, c.test).replace(/\s*\([^)]*\)/g, "").trim() : (c.taskId ?? "a job");
    const t = tests.get(testKey(name)) ?? { test: name, path: c.test, configs: [], patches: [] };
    if (name.length > t.test.length) t.test = name;
    for (const x of configsOf(c.config)) if (!t.configs.includes(x)) t.configs.push(x);
    // The most telling verdict: one blaming a patch over the others.
    if (t.verdict === undefined || VERDICT_ORDER.indexOf(c.verdict) < VERDICT_ORDER.indexOf(t.verdict)) t.verdict = c.verdict;
    t.evidence = c.evidence;
    const pv = c.patch ? patchOf(c.patch) : undefined;
    if (pv && !t.patches.includes(pv.id)) t.patches.push(pv.id);
    tests.set(testKey(name), t);
  }
  for (const f of p.failing ?? []) {
    if (tests.has(testKey(f.test))) continue;
    tests.set(testKey(f.test), { test: relativeTest(r, f.test), path: f.test, configs: f.configs.map((c) => c.replace(/^test-/, "")), patches: [] });
  }
  const inPush = new Map<ItemId, PatchId[]>();
  for (const x of Object.values(r.patches)) if (x.item && r.items[x.item] && carried(r, commits, x.id)) inPush.set(x.item, [...(inPush.get(x.item) ?? []), x.id]);
  const failed = new Map<ItemId, FailedTest[]>();
  const others: FailedTest[] = [];
  for (const t of tests.values()) {
    // Infra says nothing of a fix.
    const blamed = t.patches.map((pid) => r.patches[pid].item).find((i) => i && inPush.has(i));
    const own = t.verdict === "infra" ? undefined : [...inPush.keys()].find((i) => r.items[i].group.tests.some((x) => testKey(x) === testKey(t.test)));
    const item = blamed ?? own;
    if (item) failed.set(item, [...(failed.get(item) ?? []), t]);
    else others.push(t);
  }
  return {
    failed: [...failed].map(([item, ts]) => ({ item: r.items[item], pids: inPush.get(item)!, tests: ts })),
    others,
    held: [...inPush].filter(([item]) => !failed.has(item)).map(([item, pids]) => ({ item: r.items[item], pids })),
  };
}

// The commits a push carried, when the server could read its dry run, for a push of a stack.
function stackPushCommits(r: RequestState, p: PushView, ctx: RenderContext): string[] | undefined {
  const dry = jobsOf(r).push(p.id).find((j) => j.purpose?.what === "dry-run");
  if (dry?.purpose?.stack === undefined) return undefined;
  const commits = ctx.pushCommits?.(r, p);
  return commits?.length ? commits : undefined;
}

// Where a push stands, in a few words, for a line saying which push has a fix.
function pushWhere(r: RequestState, q: PushView): string {
  if (q.rev) return q.result === undefined ? "running" : q.result === "green" ? "green" : "with failures";
  return isWaiting(r, q) ? "waiting for your approval" : "approved";
}

function pushAnalysis(r: RequestState, p: PushView, ctx: RenderContext): Html | null {
  // Nothing shown before it's made.
  if (!p.rev) return null;
  const d = pushDecisions(r, p, ctx);
  if (!d.tests.length && !d.held.length) return null;
  const fixLink = (item: ItemView, pids: PatchId[]) => join(pids.map((pid) => html`<a href="#${itemAnchor(r, item)}">${patchTitle(r.patches[pid])}</a>`), " + ");
  // As try.html counts them: the tests that made a job fail, in every run or in some; then those the harness reran in
  // their job, where they passed (no job failed for them).
  const rerun = d.tests.filter((t) => t.intermittent).length;
  const failed = d.tests.filter((t) => !t.intermittent);
  const some = failed.filter((t) => t.passed).length;
  const tally = d.tests.length
    ? html`<div class="sub tally">${plural(failed.length, "test")} failed${p.result === undefined ? " so far" : null}${some ? `: ${failed.length - some} in every run, ${some} in some` : null}${rerun ? `; ${rerun} more failed, then passed when rerun in their job` : null}</div>`
    : null;
  const held = d.held.length
    ? html`<h5 class="verdict">Fixes that held, their tests didn't fail <span class="count">${plural(d.held.length, "fix", "fixes")}</span></h5><ul class="held">${firstOf(5, d.held.map(({ item, pids }) => html`<li class="clamp1">${item.group.tests.map((t) => basename(t)).join(", ")} · ${fixLink(item, pids)}</li>`), `held-${p.id}`)}</ul>`
    : null;
  const sections = BUCKETS.map(([bucket, title]) => {
    const these = d.tests.filter((t) => t.decision.bucket === bucket);
    if (!these.length) return null;
    const groups = new Map<string, ShownTest[]>();
    for (const t of these) groups.set(t.decision.key, [...(groups.get(t.decision.key) ?? []), t]);
    // The largest first: what most of them came to.
    // One table, a heading row for each decision.
    return html`<h5 class="verdict">${title} <span class="count">${plural(these.length, "test")}</span></h5><table class="fails"><colgroup><col class="c-n"><col class="c-st"><col class="c-os"><col class="c-b"><col></colgroup><tbody>${[...groups.values()].sort((a, b) => b.length - a.length).map(
      (ts) => html`<tr class="dhead"><td colspan="5">${ts.length > 1 ? `${ts.length} ` : null}${ts[0].decision.head}</td></tr>${ts.map(failRow)}`,
    )}</tbody></table>`;
  });
  return html`<h4 class="part">What it showed</h4>${tally}${held}${sections}`;
}

// What the factory did with the tests that failed, in the order you'd check it: what it works on, what it ignored
// and why, what nothing decided.
type DecisionBucket = "worked" | "ignored" | "unclear";
const BUCKETS: [DecisionBucket, string][] = [
  ["worked", "Worked on"],
  ["ignored", "Ignored"],
  ["unclear", "Not decided"],
];
interface Decision {
  bucket: DecisionBucket;
  key: string; // tests with the same key were decided alike: one heading
  head: Html;
}
interface ShownTest {
  test: string; // as shown: relative to the request's folder, or a job's name
  path?: string;
  configs: string[];
  jobs?: number;
  passed?: number;
  failures: string[];
  intermittent: boolean;
  evidence?: string; // triage's
  decision: Decision;
  why?: Html; // what its heading doesn't say: its work item's state, its author's reason for closing it
}

// One row, as try.html shows a test: its failed jobs, its status, where, its test and its first failure message.
function failRow(t: ShownTest): Html {
  const msg = t.failures[0];
  const status = msg && /exceeded the timeout threshold/.test(msg) ? ["slow", "SLOW", "It ran past the timeout threshold: slow, not stuck"] : msg && /^Test timed out|TEST-TIMEOUT/i.test(msg) ? ["timeout", "TIMEOUT", "It timed out"] : ["fail", "FAIL", ""];
  const parsed = t.configs.flatMap((c) => parseConfig(c) ?? []);
  const os = OSES.map(([, os]) => os).filter((os) => parsed.some((x) => x.os === os));
  const build = BUILDS.filter((b) => parsed.some((x) => x.build === b));
  const n = t.jobs ?? t.configs.length;
  const count = t.passed ? html`${n}<span class="of">/${n + t.passed}</span>` : html`${n}`;
  const tip = [t.configs.map((c) => c.replace(/^test-/, "")).join(", "), t.evidence].filter(Boolean).join("\n");
  return html`<tr${tip ? html` title="${tip}"` : null}>${n ? html`<td class="n${t.intermittent ? " int" : ""}" title="${t.passed ? `Failed in ${plural(n, "job")}, passed in ${t.passed}` : `Failed in ${plural(n, "job")}`}">${count}</td>` : html`<td class="n"></td>`}<td><span class="st ${status[0]}"${status[2] ? html` title="${status[2]}"` : null}>${status[1]}</span></td><td class="chips">${os.map((x) => html`<span class="fchip os-${x.toLowerCase()}">${x}</span>`)}</td><td class="chips">${build.map((x) => html`<span class="fchip b-${x}">${x}</span>`)}</td><td class="t"><div class="path">${t.path?.includes("/") && !/\.(toml|ini)$/.test(t.path) ? html`<a href="https://tests.firefox.dev/test.html?test=${encodeURIComponent(t.path)}" target="_blank" rel="noopener" title="Its failures on central, on tests.firefox.dev">${t.test}</a>` : t.test}${t.intermittent ? html` <span class="int" title="It passed when retried, everywhere it failed">passed on rerun</span>` : null}</div>${msg ? html`<div class="msg mono clamp1" data-expand title="Click to see all of it">${t.failures.join(" · ")}</div>` : null}${t.why ? html`<div class="why">→ ${t.why}</div>` : null}</td></tr>`;
}

function pushDecisions(r: RequestState, p: PushView, ctx: RenderContext): { tests: ShownTest[]; held: StackOutcome["held"] } {
  const commits = stackPushCommits(r, p, ctx);
  const outcome = commits ? stackOutcome(r, p, commits) : undefined;
  const ownFix = new Map<string, { item: ItemView; pids: PatchId[] }>();
  for (const f of outcome?.failed ?? []) for (const t of f.tests) ownFix.set(testKey(t.test), f);
  const patchOf = (ref: string) => r.patches[ref] ?? Object.values(r.patches).find((x) => [x.sha, ...(x.pastShas ?? [])].some((s) => s.startsWith(ref) || ref.startsWith(s)));
  const configsOf = (c: string | undefined) => (c ?? "").split(/[;,]\s*/).map((x) => x.trim()).filter(Boolean);
  // A job that failed as a whole (infra) is named by its job: triage gives its manifest or task id as its "test".
  const isTest = (t: string) => /\.(js|mjs|html|xhtml|xht|py|toml\b.*\[)/.test(t) && !/\.toml$/.test(t);
  // Each test once: the read of its results, then triage's cells (the most telling verdict, the latest evidence).
  const tests = new Map<string, Omit<ShownTest, "decision"> & { verdict?: string; pids: PatchId[] }>();
  for (const f of ownFailing(r, p)) {
    tests.set(testKey(f.test), { test: relativeTest(r, f.test), path: f.test, configs: f.configs, jobs: f.jobs, passed: f.passed, failures: f.failures ?? [], intermittent: f.intermittent === true, pids: [] });
  }
  for (const c of ownAnalysis(r, p)) {
    const job = c.verdict === "infra" && !(c.test && isTest(c.test));
    const name = job ? configsOf(c.config).map((x) => x.replace(/^test-/, "")).join(", ") || c.taskId || "a job" : c.test ? relativeTest(r, c.test).replace(/\s*\([^)]*\)/g, "").trim() : (c.taskId ?? "a job");
    const key = job ? `job ${name}` : testKey(name);
    const t = tests.get(key) ?? { test: name, path: c.test, configs: [], failures: [], intermittent: false, pids: [] };
    if (!job) for (const x of configsOf(c.config)) if (!t.configs.some((y) => y.replace(/^test-/, "") === x.replace(/^test-/, ""))) t.configs.push(x);
    if (t.verdict === undefined || VERDICT_ORDER.indexOf(c.verdict) < VERDICT_ORDER.indexOf(t.verdict)) t.verdict = c.verdict;
    t.evidence = c.evidence;
    const pv = c.patch ? patchOf(c.patch) : undefined;
    if (pv && !t.pids.includes(pv.id)) t.pids.push(pv.id);
    tests.set(key, t);
  }
  const asker = askedBy(r, p);
  const routed = new Set(routedTo(r, p).map((i) => i.id));
  const triaging = jobsOf(r).push(p.id).some((j) => j.purpose?.key.startsWith(`triage:${p.id}:`) && j.endedAt === undefined);
  const folder = r.kind === "burndown" ? r.folder : undefined;
  const item = (i: ItemView) => html`<a href="#${itemAnchor(r, i)}">${groupLabel(r, i)}</a>`;
  // A work item of only this test is "its work item"; one of several, by its tests.
  const itemOf = (i: ItemView) => html`<a href="#${itemAnchor(r, i)}">${i.group.tests.length === 1 ? "its work item" : `its work item, ${groupLabel(r, i)}`}</a>`;
  const decide = (t: Omit<ShownTest, "decision"> & { verdict?: string; pids: PatchId[] }): (Decision & { why?: Html }) | undefined => {
    if (t.verdict === "fixed") return undefined;
    const fix = ownFix.get(testKey(t.test));
    if (fix) return { bucket: "worked", key: `fix ${fix.item.id}`, head: html`its fix in this push failed: ${fixLink(r, fix.item, fix.pids)} · ${failedNext(r, p, ctx, fix.item, fix.pids)}` };
    if (t.verdict === "broken by patch" && t.pids.length) return { bucket: "worked", key: `patch ${t.pids.join(" ")}`, head: html`blamed on ${join(t.pids.map((pid) => html`<a href="#patch-${pid}">${patchTitle(r.patches[pid])}</a>`), ", ")} · ${blamedNext(r, p, t.pids)}` };
    const it = itemOfTest(r, t.path ?? t.test);
    if (asker && it?.id === asker.item.id) return { bucket: "worked", key: "asker", head: html`results for ${item(asker.item)}, whose author asked for this push` };
    const left = leftTo(r, t.path ?? t.test, it, ctx);
    if (left) return { bucket: "ignored", key: `left ${left.value}`, head: html`${left}: it has a work item for it` };
    if (it) {
      const state = stateText(r, it, ctx);
      const covering = it.coveredBy !== undefined ? r.patches[it.coveredBy] : undefined;
      if (covering?.item && r.items[covering.item]) return { bucket: "worked", key: `covered ${covering.id}`, head: html`fixed by <a href="#${itemAnchor(r, r.items[covering.item])}">${patchTitle(covering)}</a>` };
      const found = it.group.foundOn === p.id;
      // Closed: by its author (their reason), or by you.
      if (TERMINAL.includes(it.state)) {
        return it.state === "left as-is"
          ? { bucket: "ignored", key: `closed ${found}`, head: html`${found ? "a new work item for it, closed by its author" : "closed by the author of its work item"}`, why: html`${itemOf(it)}: ${it.detail ?? state}` }
          : { bucket: "ignored", key: `closed ${it.state}`, head: html`${closedTip(r, it) ?? state}`, why: itemOf(it) };
      }
      if (found) return { bucket: "worked", key: `new ${t.verdict}`, head: html`a new work item for it${t.verdict === "still failing" ? ": central doesn't fail this way" : t.verdict === "pre-existing" ? ": central fails this way, and its folder is this request's" : null}`, why: html`${itemOf(it)}: ${state}` };
      if (routed.has(it.id)) return { bucket: "worked", key: "routed", head: html`sent to the author of its work item`, why: html`${itemOf(it)}: ${state}` };
      if (Object.values(r.patches).some((x) => x.item === it.id && !outOfLatestFix(r, x))) return { bucket: "worked", key: "fixed since", head: html`a fix made since`, why: laterLine(r, p, ctx, it, itemOf(it)) };
      return { bucket: "worked", key: "item", head: html`its work item has it`, why: html`${itemOf(it)}: ${state}` };
    }
    if (t.verdict === "infra") return { bucket: "ignored", key: "infra", head: html`infra: the job failed, not a test; a retrigger is a push, ask for it` };
    // What central fails too is the request's to fix only in its burndown folder, or when its config says so.
    const outside = folder !== undefined && t.path?.includes("/") === true && !t.path.startsWith(`${folder}/`);
    if (t.verdict === "pre-existing" && (outside || (!folder && r.config.fixCentralFailures !== true))) {
      return { bucket: "ignored", key: "central", head: html`${ofStack(r, p) ? "not from the stack: " : ""}central fails the same way${outside ? html`, outside ${folder}` : null}: not this request's to fix` };
    }
    if (t.intermittent && !folder) return { bucket: "ignored", key: "intermittent", head: html`passed on rerun: an intermittent failure, not this request's to fix` };
    if (t.verdict === undefined) return { bucket: "unclear", key: "untriaged", head: triaging ? html`<span class="working">its triage is reading it</span>` : html`not triaged` };
    return { bucket: "unclear", key: "none", head: html`no work item for it yet` };
  };
  const shown: ShownTest[] = [];
  for (const t of tests.values()) {
    const d = decide(t);
    if (d) shown.push({ ...t, decision: { bucket: d.bucket, key: d.key, head: d.head }, ...(d.why ? { why: d.why } : {}) });
  }
  return { tests: shown, held: p.result === undefined ? [] : (outcome?.held ?? []) };
}

function fixLink(r: RequestState, item: ItemView, pids: PatchId[]): Html {
  return join(pids.map((pid) => html`<a href="#${itemAnchor(r, item)}">${patchTitle(r.patches[pid])}</a>`), " + ");
}

// The pushes made or planned after this one that carry a patch of the item: what checks its fix now.
function laterLine(r: RequestState, p: PushView, ctx: RenderContext, item: ItemView, what: Html | string): Html {
  const pids = Object.values(r.patches).filter((x) => x.item === item.id).map((x) => x.id);
  const ids = Object.keys(r.pushes);
  const qs = ids.slice(ids.indexOf(p.id) + 1).map((id) => r.pushes[id]).filter((q) => q.declined === undefined && pids.some((pid) => { const c = ctx.pushCommits?.(r, q); return c !== undefined && carried(r, c, pid); }));
  return qs.length
    ? html`${what}, in ${join(qs.map((q) => html`<a href="#push-${q.id}">${pushName(r, q.id)}</a> (${pushWhere(r, q)})`), ", ")}`
    : html`${what}, in no try push yet: <a href="#${itemAnchor(r, item)}">${stateText(r, item, ctx)}</a>`;
}

// A fix in it whose tests failed: what its author made of it, and the version that came of it.
function failedNext(r: RequestState, p: PushView, ctx: RenderContext, item: ItemView, pids: PatchId[]): Html {
  const t = pids.map((pid) => r.tryNeeded?.[pid]).find((x) => x !== undefined && !x.verified);
  const changed = t && Date.parse(t.at) > Date.parse(jobsOf(r).push(p.id).find((j) => j.purpose?.what === "push")?.startedAt ?? "");
  const answer = authorAnswer(r, p, item);
  return changed ? html`${answer ? html`${answer} · ` : null}${laterLine(r, p, ctx, item, "its new version")}` : (answer ?? html`<a href="#${itemAnchor(r, item)}">${stateText(r, item, ctx)}</a>`);
}

// What the author of a fix the push carried answered about its failures, or why it wasn't asked.
function authorAnswer(r: RequestState, p: PushView, item: ItemView): Html | null {
  if (r.followUps?.includes(`${p.id} ${item.id}`)) return html`left as a follow-up by you: it doesn't hold its patch back`;
  const job = tryRunOf(r, p.id, item.id);
  if (!job) return null;
  if (job.endedAt === undefined) return html`<span class="working">its author is looking at it</span>`;
  return html`its author: ${job.said ?? job.outcome ?? job.error ?? "no answer"}`;
}

// An item's author's latest run about a push's failures ("author:<item>:try:<push>[:…]").
function tryRunOf(r: RequestState, push: string, item: ItemId): JobView | undefined {
  let runs = indexes(r).tryRuns;
  if (!runs) {
    runs = indexes(r).tryRuns = new Map();
    for (const j of jobsOf(r).all) {
      const at = j.purpose?.reason === "try" && j.item !== undefined ? j.purpose.key.indexOf(":try:") : -1;
      if (at >= 0) runs.set(`${j.purpose!.key.slice(at + 5).split(":")[0]} ${j.item}`, j);
    }
  }
  return runs.get(`${push} ${item}`);
}

// A failure triage pinned on a patch: its author's run for this push, or why there's none.
function blamedNext(r: RequestState, p: PushView, pids: PatchId[]): Html {
  return join(
    pids.map((pid) => {
      const item = r.patches[pid]?.item;
      const job = item && tryRunOf(r, p.id, item);
      const t = r.tryNeeded?.[pid];
      if (item && r.followUps?.includes(`${p.id} ${item}`)) return html`left as a follow-up by you: it doesn't hold its patch back`;
      // Not worth a fix now (a test too slow in chaos mode…): it neither goes to its author nor holds its patch back.
      const followUp = html` <form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "follow-up", request: r.id, push: p.id, patch: pid }], requestUrl(r.id))}<button class="btn small" title="It doesn't go to its author and doesn't keep its patch from landing">Leave as a follow-up</button></form>`;
      if (!job) return html`not sent to its author: ${t && !t.verified ? "its newer fix wasn't in this push, and goes to try in a push of its own" : "they changed the patch since this push, and its next push tells"}${followUp}`;
      if (job.endedAt === undefined) return html`<span class="working">its author is looking at it</span>`;
      return html`its author: ${job.said ?? job.outcome ?? job.error ?? "no answer"}${followUp}`;
    }),
    " · ",
  );
}

// A push of a stack's patches: on one of none (the un-skip one, the folder's test-verify), a failure central has too is
// just a failure.
function ofStack(r: RequestState, p: PushView): boolean {
  return jobsOf(r).push(p.id).some((j) => j.purpose?.what === "dry-run" && j.purpose.stack !== undefined);
}

// Where an item's row is: its patch's, its fix's, or its own.
function itemAnchor(r: RequestState, item: ItemView): string {
  const ps = Object.values(r.patches).filter((p) => p.item === item.id);
  return ps.length === 0 ? `item-${item.id}` : ps.length === 1 ? `patch-${ps[0].id}` : `fix-${item.id}`;
}

const testKeys = new Map<string, string>();
const testKey = (t: string) => {
  let k = testKeys.get(t);
  if (k === undefined) {
    if (testKeys.size > 50_000) testKeys.clear();
    testKeys.set(t, (k = t.replace(/\s*\([^)]*\)/g, "").trim().split("/").pop()!));
  }
  return k;
};

const VERDICT_ORDER = ["broken by patch", "still failing", "fixed", "infra", "pre-existing"];

function relativeTest(r: RequestState, t: string): string {
  return r.folder && t.startsWith(`${r.folder}/`) ? t.slice(r.folder.length + 1) : t;
}

const DISCARDED = "discarded";

// Removes it, and nothing else happens.
function discardButton(r: RequestState, p: PushView): Html {
  return html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "decline-push", request: r.id, push: p.id, text: DISCARDED }], requestUrl(r.id))}<button class="btn small icon" title="Discard this push: it won't be made, and nothing else happens" aria-label="Discard">🗑</button></form>`;
}

// While it waits for you, or after you declined it without asking for a revision.
function revisable(r: RequestState, p: PushView): boolean {
  return !p.rev && !p.replan && (isWaiting(r, p) || (p.declined !== undefined && !p.withdrawn));
}

// The agent that planned it gets what you write, in its session, and plans what replaces it.
function reviseBox(r: RequestState, p: PushView): Html {
  const declined = p.declined !== undefined && p.declined !== DISCARDED ? p.declined : "";
  return html`<form class="cmd revise joined" method="post" action="/api/commands">${commandFields([{ cmd: "revise-push", request: r.id, push: p.id }], requestUrl(r.id))}<textarea name="text" required rows="2" placeholder="What should it run instead? The agent that planned it gets this; what it returns replaces this push and its plan's others still waiting">${declined}</textarea><button class="btn small" title="Enter sends; Shift+Enter for a new line">Send</button></form>`;
}

// A comment's line, or its lines: 940–948 (9 lines).
function commentLines(c: InlineComment): string {
  return c.length && c.length > 1 ? `${c.line}–${c.line! + c.length - 1}` : String(c.line);
}
