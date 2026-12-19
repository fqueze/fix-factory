import { ANNOTATIONS_ITEM, needsMetaBug as stackNeedsMetaBug, sameBugDraft } from "../../state/meta-bug.ts";
import { md } from "./md.ts";
import { findingsOf, isOpen, type FindingEntry } from "../../state/issue-findings.ts";
import { configEntries, inWords, requestSummary } from "../../view/model/summary.ts";
export { requestSummary };
import { buildSummary } from "../../view/model/summary.ts";
import { summaryParts } from "../../view/html/summary.ts";
import { buildRows, fixRowState, ICON_TIPS, patchBucket, patchClass, patchStatus, rowClass, rowPatches, type Rows } from "../../view/model/rows.ts";
import { patchLineState, rowIcon, rowState } from "../../view/html/rows.ts";
import { buildTestPlans, livePatches, liveStacks } from "../../view/model/test-plans.ts";
import { lineDiff, testPlansPanel as testPlansPanelHtml } from "../../view/html/test-plans.ts";
export { lineDiff };
import type { ItemId, ItemView, PatchId, JobView, NeedsUser, PatchView, PushView, RequestState, StackView } from "../../types.ts";
import { escapeHtml, html, join, raw, type Html } from "../html.ts";
import { actionsSummary, flagCopy, flagPlaceOf, renderAction, recoveryAnswers, pollPhabButton, pushDebugButton, terminalButton, verifyStackButton, verifyStackBox, redoAnnotationsButton, approvePushControls, bugBox, handBackButton, flagControls, flagItemOf, planFindingsButton, fixFindingButton, dropFindingButton, fileFindingButton, flagText, plannedLabel, recoveryPlanFor, hasAuthorSession, stackViewerLink, submitControls, singleSubmitEntry, submitUpToEntry, untakenFix } from "./actions.ts";
import { patchViewLink } from "../../view/html/links.ts";
import { buildBodies, requestJobs as requestJobsOf, patchExtras, type Bodies, type PatchExtras } from "../../view/model/bodies.ts";
import { fixBody, fixPatchBody, itemBody, needsExtras, patchBody, requestJobs as requestJobsHtml } from "../../view/html/bodies.ts";
import { buildPushes, buildPushRows, Indexes, pushList as pushListOf, type PushRow as PushRowModel, isWaiting, pushExtras, type PushBody, type PushExtras } from "../../view/model/pushes.ts";
import { pushRows } from "../../view/html/push-rows.ts";
import { bodyEnvOf } from "./activity.ts";
import { SETTLED } from "../../orchestrator/next.ts";
import { outOfLatestFix } from "../../state/patch-ids.ts";
import { jobLine } from "./activity.ts";
import { diff } from "../../view/html/diff.ts";
export { configTable, parseConfig } from "../../view/html/failure.ts";
export { diff };
import { flagAsk, itemBucket, itemSentence, type Bucket } from "./progress.ts";
import { actionKind, bugUrl, commandFields, elapsed, descriptionLeftOut, enterBugUrl, bugDraftData, metaBugUrl, foldContent, formatDate, groupLabel, itemShortName, linkRequestText, groupLinks, hasBug, isDraft, isDropped, isLandable, jobLabel, itemOf, needsYou, plural, patchTitle, phabUrl, PHAB_ICON, profileUrl, costOf, shownCost, requestUrl, sectionOf, stackPatches, stateClass, type RenderContext, type StateClass, selfReview, isLanded, itemFileLink, submitChecks, jobsOf, renderScope, scoped } from "./common.ts";

// One line per request; the body only when expanded, so the overview stays small.
export function renderRequest(r: RequestState, ctx: RenderContext, open = ctx.open?.includes(r.id) ?? false): Html {
  return renderScope(() => renderRequestIn(r, ctx, open));
}

function renderRequestIn(r: RequestState, ctx: RenderContext, open: boolean): Html {
  const parts = Object.values(summaryParts(buildSummary(r, ctx), ctx));
  // One stack: its buttons are the request's, at the top right.
  const stacks = liveStacks(r);
  const one = stacks.length === 1 ? stacks[0] : undefined;
  return html`<details class="req${needsYou(r) ? " needs" : ""}" id="req-${r.id}" data-request="${r.id}" data-section="${sectionOf(r)}"${open ? html` open` : null}>
    <summary>
      ${parts[0]}
      ${parts[1]}
      ${parts[2]}
      ${parts[3]}
      ${one ? html`<span class="rmenu">${stackMenu(r, one, ctx)}</span>` : null}
      ${actionsSummary(r, ctx)}
    </summary>
    ${
      // Active ones come with their rows (what they hold is fetched as it opens); queued and finished ones when opened.
      open || sectionOf(r) === "active" ? reopen(renderRequestBody(r, ctx), ctx.openFolds?.get(r.id)) : html`<div class="rbody" data-lazy><a href="${requestUrl(r.id)}">Open this request</a></div>`
    }
  </details>`;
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
          () => html`${pushable ? verifyStackBox(r.id, back) : null}${askedPush(r)}${pushRows(r.id, pushListOf(r), { rows: pushRowsOf(r, ctx), bodies: pushesOf(r, ctx) }, bodyEnvOf(r, ctx), (id) => pushExtrasOf(r, r.pushes[id], ctx))}${active.length ? null : nextPushLine(r)}`,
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
  // Rendered from the request's model (src/view/html/rows.ts): its icon, its state line, in place of cls and state.
  icon?: Html;
  stateLine?: Html;
}

// Opened, the box under its name comes first in the body (clicking in it mustn't fold the row), styled as hanging
// from its label; its state and trust lines then move under the box.
function row(x: Row): Html {
  const lines = html`${x.stateLine ?? html`<span class="state">${x.state}</span>`}${x.flag ? html`<span class="rowflag">${x.flag}</span>` : null}${x.trust ? html`<span class="trust">${x.trust}</span>` : null}`;
  const d = html`<details class="row${x.you ? " you" : null}${x.bucket ? ` b-${x.bucket.replaceAll(" ", "-")}` : null}" ${x.anchor} data-fold="${x.fold}"><summary>${x.noIcon ? html`<span></span>` : (x.icon ?? html`<span class="st ${x.cls}" title="${x.tip ?? ICON_TIPS[x.cls]}"></span>`)}<span class="name" title="${x.title}">${x.name}</span><span class="end">${x.end}</span>${lines}${
    x.warn ? html`<span class="warn">${x.warn}</span>` : null
  }</summary>${x.under ? html`<div class="under">${x.under}<div class="lines">${raw(lines.value.replace(/ id="patch-[^"]*"| data-view="[^"]*"/g, ""))}</div></div>` : null}<div class="rowbody">${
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

// The rows' icons and state lines, from the request's model.
function rowsOf(r: RequestState, ctx: RenderContext): Rows {
  return scoped(r, "rows", () => buildRows(r, ctx));
}
function viewParts(r: RequestState, ctx: RenderContext, fold: string): { icon: Html; stateLine: Html } {
  const m = rowsOf(r, ctx).rows[fold];
  return { icon: rowIcon(r.id, fold, m), stateLine: rowState(r.id, fold, m, ctx.now) };
}

// What its rows show once opened, from the request's model.
function bodiesOf(r: RequestState, ctx: RenderContext): Bodies {
  return scoped(r, "bodies", () => buildBodies(r, ctx));
}
function extrasOf(r: RequestState, p: PatchView, ctx: RenderContext): PatchExtras {
  const m = bodiesOf(r, ctx).patches[p.id];
  return needsExtras(m) ? patchExtras(r, m, ctx.readData ?? (() => undefined), () => ctx.interdiff?.(p)) : {};
}

// Once a group has a reviewed patch, the patch's row replaces the group's.
function itemRows(r: RequestState, i: ItemView, ctx: RenderContext): Html {
  const ps = rowPatches(r, i);
  return ps.length ? patchRows(r, ps, ctx) : groupRow(r, i, ctx);
}

// What the rows a fold hides cost, on its summary.
// A work item's cost opens its own profile.
function costLabel(r: RequestState, i: ItemView, ctx: RenderContext): Html | null {
  const c = costOf(r, i.jobs.map((j) => r.jobs[j]), ctx);
  return c.usd > 0 ? html`<a class="cost" href="${profileUrl(ctx, r.id, i.id)}" target="_blank" rel="noopener" title="Agent cost of this item so far${c.running ? ", with an estimate for its running agent" : ""}: its profile">${shownCost(c)}</a>` : null;
}









function groupRow(r: RequestState, i: ItemView, ctx: RenderContext): Html {
  const debug = i.state === "waiting for a try repro" ? ((i.lastReport?.report as { commits?: string[] } | undefined)?.commits ?? []) : [];
  const debugTitles = debug.map((sha) => ctx.commitTitle?.(sha)).filter((t) => t !== undefined);
  const named = debugTitles.length === debug.length ? debugTitles : [];
  const menu = rowMenu(r, undefined, i, ctx);
  return row({
    anchor: html`id="item-${i.id}" data-item="${i.id}"`,
    fold: `item-${i.id}`,
    bucket: itemBucket(r, i, ctx),
    cls: rowClass(r, i, ctx),
    ...viewParts(r, ctx, `item-${i.id}`),
    // Named by the DEBUG commits it waits with, a line each as a fix's patches, the tests in its state; otherwise by its
    // tests. Tests are linked to their failures on tests.firefox.dev.
    name: named.length ? html`<span class="patchlines">${named.map((t) => html`<span class="patchline"><span class="pphab"></span><span class="pbug"></span><span class="pname" title="${t}">${t}</span><span class="end"></span></span>`)}</span>` : groupLinks(r, i),
    title: i.group.task !== undefined ? i.group.message : [...i.group.tests, i.group.configs.join(", ")].join("\n"),
    // Redo is on the top line: the group's patches are in its folded body, and it's what you'd want of it.
    end: i.id === ANNOTATIONS_ITEM && !jobsOf(r).item(i.id).some((j) => j.endedAt === undefined)
      ? html`${redoAnnotationsButton(r.id, requestUrl(r.id))} ${costLabel(r, i, ctx)}`
      : html`${closable(r, i, ctx) || menu ? html`<span class="onhover">${closable(r, i, ctx) ? closeButton(r, i) : null}${menu}</span>` : null}${debugLink(r, i)}${costLabel(r, i, ctx)}`,
    state: html``,
    trust: trustLine(r, i, ctx),
    ask: askBlock(r, i, ctx, []),
    lazy: { r, ctx },
    body: () => itemBody(r.id, bodiesOf(r, ctx).items[i.id], bodyEnvOf(r, ctx)),
  });
}


// Whether the factory may still be told to stop working on a group: the row's Close.
function closable(r: RequestState, i: ItemView, ctx: RenderContext): boolean {
  const s = itemSentence(r, i, ctx);
  return !s.ask && s.cls !== "run" && !["fixed", "landed", "left as-is", "handed back", "taken over"].includes(i.state);
}

function closeButton(r: RequestState, i: ItemView): Html {
  return handBackButton(r.id, i.id, requestUrl(r.id));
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
    cls: patchClass(r, p, ctx),
    name: html`${p.revision ? html`<a class="phab" href="${phabUrl(p.revision)}" title="D${p.revision}" target="_blank" rel="noopener">${PHAB_ICON}</a>` : null}${
      first.id === p.id ? bugLabel(r, p, ctx) : html`<a class="bug tofile" href="#patch-${first.id}" title="Filed from ${first.title}">same bug</a>`
    }<span class="ptitle">${patchTitle(p)}</span>`,
    // On a fix's row: its bug, once for the patches that share it, then its revision and title.
    bug: first.id === p.id ? bugLabel(r, p, ctx) : bugLabel(r, first, ctx),
    phab: p.revision ? html`<a class="phab" href="${phabUrl(p.revision)}" title="D${p.revision}" target="_blank" rel="noopener">${PHAB_ICON}</a>` : null,
    title: html`${patchTitle(p)}`,
    end: html`${hoverInfo(r, p, item, ctx)}${viewLink(r, p)}`,
    flag: own.some(onLine) ? html`${own.filter(onLine).map((n) => html`<span class="flagitem" data-key="${n.key}"><b>${n.action}</b>${n.detail ? html` <span class="sub">${n.detail}</span>` : null}${flagCopy(r, n)}${flagControls(r, n, ctx)}</span>`)}` : null,
    rest: own.filter((n) => !onLine(n)).map((n) => renderAction(r, n, ctx)),
    under: bugBoxShown ? bugDraftBox(r, p, back, ctx) : null,
  };
}

function patchRow(r: RequestState, p: PatchView, ctx: RenderContext): Html {
  const parts = patchParts(r, p, ctx);
  const { item, landable } = parts;
  const sentence = item ? itemSentence(r, item, ctx) : undefined;
  // A "file the bug" ⚑'s buttons are the bug box's.
  // The bug box stands for the item's controls while its bug is to be filed, unless another ⚑ of it is what its sentence asks.
  const controls = parts.bugBoxShown && r.needsUser.some((n) => n.patch === p.id && actionKind(n, r) === "file-bug") && !otherFlag(r, item) ? null : sentence?.controls;
  // A group's question is asked once, on the row of its first patch.
  // A blocked group's patch still in its stack counts: that row is the only one it has.
  const stacked = new Set(Object.values(r.stacks).flatMap((st) => st.order));
  // An item whose patches are all drafts asks on its first draft's row.
  const mine = item === undefined ? [] : Object.values(r.patches).filter((x) => x.item === item.id && !isDropped(r, x));
  const asks = item !== undefined && (mine.find((x) => !isDraft(r, x) || stacked.has(x.id)) ?? mine[0]) === p;
  return row({
    you: parts.yours.some((n) => !selfReview(n, r)) || (asks && item !== undefined && r.needsUser.some((n) => flagItemOf(r, n) === item.id && !selfReview(n, r))),
    anchor: html`id="patch-${p.id}" data-patch="${p.id}"`,
    fold: `patch-${p.id}`,
    bucket: item ? patchBucket(r, item, [p], landable, ctx) : landable ? "landable" : undefined,
    cls: parts.cls,
    ...viewParts(r, ctx, `patch-${p.id}`),
    name: parts.name,
    title: p.title,
    end: html`${parts.end}${item ? costLabel(r, item, ctx) : null}`,
    // "in the stack" says nothing a patch row in its stack's section doesn't.
    // What matters most first (where its review stands, landable, what you need to do): a long list of tests is cut off.
    // Landed, its group's state (another patch's) is left out.
    state: html``,
    trust: item ? trustLine(r, item, ctx) : null,
    flag: parts.flag,
    ask: (() => {
      const group = item && asks ? askBlock(r, item, ctx, [], controls !== null) : undefined;
      return group || parts.rest.length ? html`${group}${parts.rest}` : undefined;
    })(),
    under: parts.under,
    lazy: { r, ctx },
    body: () => {
      const b = bodiesOf(r, ctx);
      return patchBody(r.id, b, b.patches[p.id], extrasOf(r, p, ctx), bodyEnvOf(r, ctx));
    },
  });
}

// A fix of several patches: one row, a line per patch (its icon, review, landable, what it waits for you to do) in sight,
// what's the fix's (its state, evidence, question, agents) once.
function fixRow(r: RequestState, ps: PatchView[], ctx: RenderContext): Html {
  const item = itemOf(r, ps[0])!;
  const parts = ps.map((p) => patchParts(r, p, ctx));
  const sentence = itemSentence(r, item, ctx);
  const landable = parts.every((x) => x.landable);
  // Each patch's revision, bug and title where a row's name is, its own links at its end; under it, what's its own (its
  // review, landable, what it waits for you to do), where a row's state is.
  const line = (p: PatchView, n: number) =>
    html`<span class="patchline" id="patch-${p.id}" data-patch="${p.id}"><span class="pphab">${parts[n].phab}</span><span class="pbug" style="--span: 1">${parts[n].bug}</span><span class="pname" title="${p.title}">${parts[n].title}</span><span class="end">${parts[n].end}</span>${
      lines[p.id].length ? patchLineState(r.id, p.id, lines[p.id], ctx.now) : null
    }${parts[n].flag ? html`<span class="rowflag">${parts[n].flag}</span>` : null}</span>`;
  const model = rowsOf(r, ctx);
  const lines = Object.fromEntries(ps.map((p) => [p.id, model.lines[p.id] ?? patchStatus(r, p, ctx)]));
  const fixModel = model.rows[`fix-${item.id}`] ?? fixRowState(r, item, ps, ctx);
  const trust = trustLine(r, item, ctx);
  const controls = parts.some((x) => x.bugBoxShown) && r.needsUser.some((n) => ps.some((p) => n.patch === p.id) && actionKind(n, r) === "file-bug") && !otherFlag(r, item) ? null : sentence.controls;
  const you = parts.some((x) => x.yours.some((n) => !selfReview(n, r))) || r.needsUser.some((n) => flagItemOf(r, n) === item.id && !selfReview(n, r));
  const bucket = patchBucket(r, item, ps, landable, ctx);
  const cls = fixModel.cls;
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
      icon: rowIcon(r.id, `fix-${item.id}`, fixModel),
      name: html`<span class="patchlines">${line(p, n)}</span>`,
      title: p.title,
      end: n === 0 ? costLabel(r, item, ctx) : null,
      state: html``,
      under: parts[n].under,
      lazy: { r, ctx },
      body: () => fixPatchBody(r.id, bodiesOf(r, ctx).items[item.id], bodiesOf(r, ctx).patches[p.id], extrasOf(r, p, ctx), bodyEnvOf(r, ctx)),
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
    state: html``,
    stateLine: rowState(r.id, `fix-${item.id}`, fixModel, ctx.now),
    trust,
    lazy: { r, ctx },
    body: () => fixBody(r.id, bodiesOf(r, ctx).items[item.id], bodyEnvOf(r, ctx)),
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


// The test plans of a stack's patches, in a panel its button opens (src/view/html/test-plans.ts), its agents' lines the
// server's still.
function testPlansPanel(r: RequestState, s: StackView, ctx: RenderContext): Html | null {
  const m = buildTestPlans(r, s);
  if (!m) return null;
  const legacy = Object.fromEntries(m.entries.filter((e) => e.writing).map((e) => [`tp-job:${e.patch}`, jobLine(r, r.jobs[e.writing!], ctx)]));
  return testPlansPanelHtml(m, legacy);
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



const ASK_EVIDENCE =
  "Before this goes further, show how you know. In the notes folder your prompt names (artifacts/ in your worktree if it names none), write evidence.md: what shows the cause (profiles, logs, local runs, or only reading the code), and why the fix belongs where it is. Write reproduction.md: how you reproduced the failure before your fix, locally (or, for a platform you don't have, in the factory's un-skip try push: never push to try yourself), and how often it failed without and with the fix; save a patch that widens the race as reproduction.diff. If you never reproduced it, do it now; if you can't, report the state \"not reproduced\". Don't change the fix unless reproducing it shows it is wrong.";

function askEvidence(r: RequestState, i: ItemView): Html {
  return html` <form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "continue", request: r.id, item: i.id }], requestUrl(r.id))}<input type="hidden" name="text" value="${ASK_EVIDENCE}"><button class="btn small" title="Resumes its author with: ${ASK_EVIDENCE}">Ask its author</button></form>`;
}



// The request's own jobs (route-request, plan-try-pushes, phab polls…), newest first; what runs is said on its heading,
// a label each with how many run, so the page doesn't shift as they start and end. A try push's jobs (push, watch) are
// on its row, an answer to you above the box you typed in.
function requestJobs(r: RequestState, ctx: RenderContext): Html | null {
  const jobs = requestJobsOf(r);
  const running = new Map<string, number>();
  for (const j of jobs.filter((j) => j.endedAt === undefined)) running.set(jobLabel(j.name), (running.get(jobLabel(j.name)) ?? 0) + 1);
  const now = running.size ? html`<span class="sub working">${[...running].map(([label, n]) => (n > 1 ? `${label} (${n})` : label)).join(", ")}</span>` : null;
  return jobs.length ? html`<details class="fold" data-fold="jobs"><summary class="sec-head">${sectionHead("Tasks", jobs.length, costOf(r, jobs, ctx), now)}</summary>${foldContent(r, ctx, "jobs", () => requestJobsHtml(r.id, bodiesOf(r, ctx).jobs, bodyEnvOf(r, ctx)))}</details>` : null;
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








function viewLink(r: RequestState, p: PatchView, label = "review"): Html {
  return patchViewLink(r.id, p.id, label);
}








function pushExtrasOf(r: RequestState, p: PushView, ctx: RenderContext): PushExtras {
  return scoped(r, `push extras ${p.id}`, () => pushExtras(r, pushesOf(r, ctx)[p.id], ctx, pushIndexes(r)));
}


function pushRowsOf(r: RequestState, ctx: RenderContext): Record<string, PushRowModel> {
  return scoped(r, "push rows", () => buildPushRows(r, ctx, pushIndexes(r)));
}

// What its rows show once opened, from the request's model.
function pushesOf(r: RequestState, ctx: RenderContext): Record<string, PushBody> {
  return scoped(r, "pushes", () => buildPushes(r, ctx, pushIndexes(r)));
}
function pushIndexes(r: RequestState): Indexes {
  return scoped(r, "push indexes", () => new Indexes(r));
}

