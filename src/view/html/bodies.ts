// What a work item's or patch's row shows once opened, rendered from its request's model (model/bodies.ts): when it
// opens, in the browser (page.ts), or by the server for a fold rendered open.
import { html, type Html } from "./html.ts";
import { md, remarkup } from "./md.ts";
import { capitalized, frontmatter, type Frontmatter } from "./remarkup.ts";
import { formatCost, formatDate, formatDuration, shownCost } from "./format.ts";
import { commandFields } from "./forms.ts";
import { itemFileLink, jobUrl, patchViewLink, phabUrl, profileUrl, requestUrl } from "./links.ts";
import { commentFixBox, continueBox, copyButton, stopButton, tellAgentBox } from "./controls.ts";
import { since } from "./progress.ts";
import { diff } from "./diff.ts";
import { failure, failureLine } from "./failure.ts";
import { reviseTestPlanBox, testPlanBody } from "./test-plans.ts";
import type { ViewEnv } from "./env.ts";
import { pushBody } from "./pushes.ts";
import { declinedPushes, finishedRest } from "./push-rows.ts";
import type { Answer, Bodies, ItemBody, ItemJobs, JobLine, PatchBody, PatchExtras, ReviewComment } from "../model/bodies.ts";
import type { PushExtras } from "../model/pushes.ts";
import type { RequestModel } from "../model/request.ts";

export interface BodyEnv extends ViewEnv {
  // A fold's contents: rendered when it's open, or a box filled when it opens.
  lazy: (fold: string, content: () => Html) => Html;
  activity?: (job: string) => Html | undefined; // an open agent's conversation, when the server renders it
}

// A fold of a row, by its name: item-<item>, patch-<patch>, fix-<item>/<patch>, fix-<item>, jobs-<item>, push-<push>;
// or of rows: jobs (the request's own), finished-rest and declined-pushes (try pushes). extras: what a patch's or push's
// fold reads when it opens (PatchExtras, PushExtras), when it has some. Undefined: a fold the server renders.
export function rowFold(request: string, model: Pick<RequestModel, "bodies" | "pushes" | "pushRows" | "pushList">, fold: string, env: BodyEnv, extras: RowExtras = {}): Html | undefined {
  const b = model.bodies;
  const pushExtras = (p: string) => extras.push?.(p) ?? { diffs: {} };
  const pushes = { rows: model.pushRows, bodies: model.pushes };
  if (fold === "jobs") return requestJobs(request, b.jobs, env);
  if (fold === "finished-rest") return finishedRest(request, model.pushList, pushes, env, pushExtras);
  if (fold === "declined-pushes") return declinedPushes(request, model.pushList, pushes, env, pushExtras);
  const m = /^(item|patch|fix|jobs|push)-([^/]+)(?:\/(.+))?$/.exec(fold);
  if (!m) return undefined;
  const [, kind, id, patch] = m;
  const patchExtras = (p: string) => extras.patch?.(p) ?? {};
  if (kind === "push") return model.pushes[id] && pushBody(request, model.pushes[id], pushExtras(id), env);
  if (kind === "item") return b.items[id] && itemBody(request, b.items[id], env);
  if (kind === "patch") return b.patches[id] && patchBody(request, b, b.patches[id], patchExtras(id), env);
  if (kind === "jobs") return b.items[id]?.jobs?.ended && endedJobs(request, b.items[id].jobs!, env);
  if (patch === undefined) return b.items[id] && fixBody(request, b.items[id], env);
  return b.items[id] && b.patches[patch] && fixPatchBody(request, b.items[id], b.patches[patch], patchExtras(patch), env);
}

// The request's own jobs, newest first: its Tasks.
export function requestJobs(request: string, jobs: JobLine[], env: BodyEnv): Html {
  return html`<div class="jobs">${jobs.map((j) => jobLine(request, j, env))}</div>`;
}

export interface RowExtras {
  patch?: (patch: string) => PatchExtras;
  push?: (push: string) => PushExtras;
}

// The patch's extras its body needs read: none, when it has nothing read when opened.
export function needsExtras(p: PatchBody): boolean {
  return p.review?.interdiff !== undefined || p.approved !== undefined || p.findings !== undefined;
}

export function itemBody(request: string, i: ItemBody, env: BodyEnv): Html {
  const back = requestUrl(request);
  return html`${failure(i.failure)}${i.cause ? html`<h4 class="part">The fix</h4>${cause(i)}` : null}${debugCommits(request, i)}${i.talk ? html`<div class="jobctl">${continueBox(request, i.id, back)}</div>` : null}${i.dropped.map(
    (p) => html`<div>Dropped patch: “${p.title}” ${patchViewLink(request, p.patch)}</div>`,
  )}${i.reopen ? html`<div class="jobctl">${continueBox(request, i.id, back, false, "Reopen it: tell its author what to do…")}</div>` : null}${itemJobs(request, i, env)}`;
}

// A patch's own parts, then its item's, set off by a line, as on a fix of several patches.
export function patchBody(request: string, b: Bodies, p: PatchBody, extras: PatchExtras, env: BodyEnv): Html {
  const i = p.item === undefined ? undefined : b.items[p.item];
  return html`${patchOwn(request, p, extras)}${i ? talkBox(request, i, p) : null}${
    i ? html`<div class="shared">${whyPart(i)}${debugCommits(request, i)}<h4 class="part">What the factory did</h4>${itemJobs(request, i, env)}</div>` : null
  }`;
}

// A patch of a fix of several: its own parts; the fix's are on the fix's line (fixBody).
export function fixPatchBody(request: string, i: ItemBody, p: PatchBody, extras: PatchExtras, env: BodyEnv): Html {
  const own = patchOwn(request, p, extras);
  return html`${own.value.trim() ? own : html`<p class="sub">No test plan, review or comment on this patch yet.</p>`}${talkBox(request, i, p)}`;
}

export function fixBody(request: string, i: ItemBody, env: BodyEnv): Html {
  return html`${whyPart(i)}${debugCommits(request, i)}<h4 class="part">What the factory did</h4>${itemJobs(request, i, env)}`;
}

function talkBox(request: string, i: ItemBody, p: PatchBody): Html | null {
  return i.talk ? html`<div class="jobctl">${commentFixBox(request, p.id, requestUrl(request))}</div>` : null;
}

function cause(i: ItemBody): Html | null {
  return i.cause ? html`<div class="why cause"><span>Cause:</span>${md(i.cause, i.failure.tests)}</div>` : null;
}

// On a patch's row: its cause, then the failure in one sentence and where it failed.
function whyPart(i: ItemBody): Html {
  return html`${cause(i)}<h4 class="part">${i.failure.task !== undefined ? "The work item" : "The failure"}</h4><div class="partbody">${failureLine(i.failure)}</div>`;
}

// What goes to try on top of the stack for an item that needs CI evidence: you see it before approving that push.
function debugCommits(request: string, i: ItemBody): Html | null {
  const d = i.debug;
  if (!d) return null;
  const where = d.own ? html`go to try in a push of their own${d.own.length ? html` (${d.own.join(", ")})` : " being planned"}.` : html`go to try on top of the stack's next push.`;
  return html`<p class="sub">Its DEBUG ${d.commits.length === 1 ? "commit" : "commits"} (${d.commits.join(", ")}) ${where} <a href="/requests/${encodeURIComponent(request)}/items/${encodeURIComponent(i.id)}/debug" target="_blank">View ↗</a></p>${
    d.profileGap ? html`<div class="note"><b>Why the profiles weren't enough:</b> ${md(d.profileGap, i.failure.tests, itemFileLink(request, i.id))}</div>` : null
  }`;
}

// ---------------------------------------------------------------------------------------------------------------
// Jobs

function itemJobs(request: string, i: ItemBody, env: BodyEnv): Html | null {
  const jobs = i.jobs;
  if (!jobs) return null;
  if (!jobs.ended) return html`<div class="jobs">${jobs.lines.map((j) => jobLine(request, j, env))}</div>`;
  const e = jobs.ended;
  const summary = html`${e.summary}${e.byModel ? html` · <a class="cost" href="${profileUrl(env, request, i.id)}" target="_blank" rel="noopener" title="${e.byModel.map(([m, c]) => `${m} ${formatCost(c)}`).join(" · ")} · its profile">${formatCost(e.cost!)}</a>` : null}`;
  return html`<div class="jobs">${jobs.lines.map((j) => jobLine(request, j, env))}<details class="fold ended" data-fold="jobs-${i.id}"><summary>${summary}</summary>${env.lazy(`jobs-${i.id}`, () => endedJobs(request, jobs, env))}</details></div>`;
}

function endedJobs(request: string, jobs: ItemJobs, env: BodyEnv): Html {
  return html`<div class="jobs">${jobs.ended!.lines.map((j) => jobLine(request, j, env))}</div>`;
}

// " · build profile" links to a script's or build's mach profiles (a moz-phab run, moz-phab's), in the Firefox Profiler.
export function machProfileLinks(request: string, j: Pick<JobLine, "job" | "name" | "kind" | "profiles">, env: ViewEnv): Html[] {
  const n = j.profiles ?? 0;
  return Array.from({ length: n }, (_, k) => {
    const url = `${env.baseUrl}${jobUrl(request, j.job, `mach-profile-${k + 1}`)}`;
    const name = `${j.kind === "build" || j.name.startsWith("worktree.ts") ? "build profile" : "profile"}${n > 1 ? ` ${k + 1}` : ""}`;
    return html` · <a href="${env.profilerOrigin}/from-url/${encodeURIComponent(url)}" target="_blank" rel="noopener" title="${j.name.startsWith("moz-phab") ? "moz-phab's profile of it" : "Its mach resource-usage profile"}, in the Firefox Profiler">${name}</a>`;
  });
}

// One line per job: what it did, how long, what it cost. An agent's line opens on its conversation, which client.js
// reloads every few seconds while it runs and stays open.
export function jobLine(request: string, j: JobLine, env: BodyEnv): Html {
  const running = j.ms === undefined;
  const agent = j.kind === "agent";
  const cls = running ? "run" : j.exit === 0 ? "ok" : "bad";
  const time = running ? html`running ${since(j.startedAt, env.now)}` : html`${formatDuration(j.ms!)}${j.exit ? `, exit ${j.exit}` : ""}`;
  const what = j.said ? html`working on <span class="said" title="${j.said}">“${j.said.split("\n")[0]}”</span>` : html`${j.what}`;
  // A script or build opens its log; its mach builds and test runs, their profiles (a moz-phab run, moz-phab's).
  const label = agent ? what : html`<a href="${jobUrl(request, j.job, "log")}" target="_blank" rel="noopener" title="Its output">${what}</a>`;
  // An agent's cost opens its profile; while it runs (no cost yet), its time does.
  const agentProfile = `${env.profilerOrigin}/from-url/${encodeURIComponent(`${env.baseUrl}${jobUrl(request, j.job, "profile")}`)}?thread=0`;
  const cost =
    j.cost === undefined
      ? j.sofar !== undefined
        ? html` · <a class="cost" href="${agentProfile}" target="_blank" rel="noopener" title="Its cost so far, estimated from its transcript: its profile">${shownCost({ usd: j.sofar, running: true })}</a>`
        : null
      : agent
        ? html` · <a class="cost" href="${agentProfile}" target="_blank" rel="noopener" title="Its profile">${formatCost(j.cost)}</a>`
        : html` · ${formatCost(j.cost)}`;
  const shownTime = agent && j.cost === undefined ? html`<a href="${agentProfile}" target="_blank" rel="noopener" title="Its profile, so far">${time}</a>` : time;
  const back = requestUrl(request);
  const line = html`<span class="res ${cls}">${label}</span> <span class="sub">${j.model ? `${j.model} · ` : ""}${shownTime}${cost}</span>${j.stop ? html` ${stopButton(request, j.job, back)}` : null}${machProfileLinks(request, j, env)}${
    j.outcome ? html`<span class="outcome clamp1" title="${j.outcome}">${j.outcome}</span>` : !agent && j.error ? html`<span class="outcome clamp1" title="${j.error}">${j.error}</span>` : null
  }`;
  const title = j.error ? html` title="${j.error}"` : null;
  if (!agent) return html`<div class="job"${title}>${line}</div>`;
  const sent = j.sent
    ? html`<ul class="sent">${j.sent.map((m) => html`<li><span class="sub">you, <span data-since="${m.t}"></span> ago:</span> ${m.text} <span class="sub">· ${m.status}</span></li>`)}</ul>`
    : null;
  // The box to answer is outside the reloaded part, so what you type stays.
  const talk = !j.talk ? (sent ? html`<div class="talk">${sent}</div>` : null) : html`<div class="talk">${sent}${"item" in j.talk ? continueBox(request, j.talk.item, back, j.talk.running) : tellAgentBox(request, j.job, back)}</div>`;
  return html`<details class="job" data-fold="job-${j.job}" data-watch="${jobUrl(request, j.job, "activity")}"${running ? html` data-live` : null}><summary${title}>${line}</summary><div class="activity">${env.activity?.(j.job) ?? "Loading…"}</div>${talk}</details>`;
}

// ---------------------------------------------------------------------------------------------------------------
// A patch's own parts

function patchOwn(request: string, p: PatchBody, extras: PatchExtras): Html {
  return html`${testPlanSection(request, p)}${yourComments(p)}${p.deps.map((d) => html`<div class="dep${d.met ? " met" : ""}">${d.hard ? "⛔ hard" : "🔗 soft"}: needs ${d.label} (${d.reason})</div>`)}${
    p.review ? reviewBox(p, p.review, extras.interdiff) : null
  }${sinceApproved(p, extras.approved)}${leftFindings(request, p, extras.findings)}`;
}

// Its test plan for reviewers, as Phabricator will show it: copied, set on its revision with a click (the factory's
// one write to Phabricator), or revised by the agent that wrote it.
function testPlanSection(request: string, p: PatchBody): Html | null {
  const tp = p.testPlan;
  if (!tp) return null;
  const back = requestUrl(request);
  const { text, sent } = tp;
  const id = `test-plan-${p.id}`;
  const status = sent ? html`<span class="sub">on D${sent.revision} since ${formatDate(sent.t)}${sent.text !== text ? ", not this version" : ""}</span>` : null;
  // Being set: the button would come back until Phabricator has it.
  const set =
    tp.revision === undefined || sent?.text === text
      ? null
      : tp.setting
        ? html`<span class="sub working">setting it on D${tp.revision}</span>`
        : html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "set-test-plan", request, patch: p.id, text }], back)}<button class="btn small primary">${sent ? `Update D${tp.revision}'s test plan` : `Set as D${tp.revision}'s test plan`}</button></form>`;
  const revise = tp.revisable ? reviseTestPlanBox(request, p.id, back, id) : null;
  return html`<div class="parthead"><h4 class="part">Test plan</h4>${status}<textarea hidden id="${id}">${text}</textarea>${revise ? null : html`<button type="button" class="btn small" data-copy="${id}">Copy</button>`}${set}</div><div class="testplan">${testPlanBody(text, sent, tp.tests)}${revise}</div>`;
}

// What you told its author, each with the answer of the run it started (its summary starts with one line per point).
function yourComments(p: PatchBody): Html | null {
  if (!p.comments.length) return null;
  const answer = (a: PatchBody["comments"][number]["answer"]): Html => {
    if (a.state === "none") return html`<span class="sub">not answered yet</span>`;
    if (a.state === "running") return html`<span class="working">being answered</span>`;
    return a.state === "answered" ? html`${md(a.text)}` : html`<span class="sub">${a.error ?? "no answer"}</span>`;
  };
  return html`<h4 class="part">Your comments</h4>${p.comments.map((c) => html`<div class="yourcomment"><div class="comment-text">${md(c.text)}</div><div class="answer"><b>Its answer</b>${answer(c.answer)}</div></div>`)}`;
}

// What changed since the version you approved, for the version it is now.
function sinceApproved(p: PatchBody, d: string | undefined): Html | null {
  const a = p.approved;
  return a && d?.trim() ? html`<h4 class="part" title="Against ${a.sha.slice(0, 12)}, the version you approved on ${a.t.slice(0, 16).replace("T", " ")}">Interdiff since you approved it</h4>${diff(d, `approved-interdiff-${p.id}`)}` : null;
}

// The latest critical review's findings when no run of its author took them up (nits once it's submitted): yours to
// take or leave, rather than gone unseen.
function leftFindings(request: string, p: PatchBody, findings: PatchExtras["findings"]): Html | null {
  if (!p.findings || !findings) return null;
  const line = (f: (typeof findings)[number]) => `${f.severity}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}: ${f.text}`;
  const message = `A critical reviewer left these on your patch; address them by amending your commit, or say in one line why not:\n${findings.map((f) => `- ${line(f)}`).join("\n")}`;
  const send = p.findings.send
    ? html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "comment-fix", request, patch: p.id, text: message }], requestUrl(request))}<button class="btn small" title="Resumes its author's session with these findings; its patch then goes through lint and critical review again">Send to its author</button></form>`
    : null;
  return html`<h4 class="part">Critical review (Opus): not sent to its author${send}</h4><ul class="findings">${findings.map(
    (f) => html`<li><span class="sub">${f.severity}${f.file ? html` · <span class="mono">${f.file}${f.line ? `:${f.line}` : ""}</span>` : null}</span> ${f.text}</li>`,
  )}</ul>`;
}

// Interdiff, the comments still to answer, and the drafted replies to post. interdiff: its text, null when it can't be
// read.
function reviewBox(p: PatchBody, review: NonNullable<PatchBody["review"]>, interdiff: string | null | undefined): Html | null {
  const shown = review.comments;
  // An empty interdiff (from before they stopped being recorded): nothing changed.
  const changed = review.interdiff !== undefined && (interdiff ?? undefined)?.trim() !== "";
  if (!changed && !shown.length) return null;
  const revision = review.revision;
  const answer = (a: Answer | undefined): Html | null => {
    if (!a) return null;
    if (a.s === "none") return html`<div class="answer sub">not answered yet</div>`;
    if (a.s === "running") return html`<div class="answer"><span class="working">being answered by its author</span></div>`;
    // Why it failed is on its ⚑ and its run, below: not repeated under each comment.
    if (a.s === "failed") return html`<div class="answer sub">not answered: its author's run failed</div>`;
    // Where that code is: on Phabricator (a diff since), in the interdiff above, still to reach the stack, or missing
    // from it (the stack's patch is Phabricator's: an answer lost on its way).
    if (a.onPhab) return html`<div class="answer sub" title="${a.said}">handled in the code, on Phabricator</div>`;
    if (changed) return html`<div class="answer sub" title="${a.said}">handled in the code, no reply</div>`;
    if (a.waiting) return html`<div class="answer warn" title="${a.said}">handled in the code, its author said, but the stack's patch is the one on Phabricator: its answer isn't in the stack</div>`;
    return html`<div class="answer sub" title="${a.said}">handled in the code, not in the stack yet</div>`;
  };
  // What its submit did to the revision, as Phabricator's timeline says it.
  const did = (c: ReviewComment): Html | null => (c.submit ? html` <span class="sub">${c.submit === "accept" ? "accepted it" : "requested changes"}</span>` : null);
  // The comment, its author's answer, the reply to post, then the inline comments of its submit (under its bar).
  // Nested: one of those, under its file.
  const thread = (c: ReviewComment, nested = false, inlines: Html | null = null): Html => {
    const open = revision ? html`<a class="btn small" href="${phabUrl(revision, c.id)}" target="_blank" rel="noopener" title="D${revision}#inline-${c.id}">Open comment ↗</a>` : null;
    const { frontmatter: fm, text } = frontmatter(c.text);
    const where = nested
      ? html`${c.line ? html`<span class="sub mono">${commentLines(c)}</span>` : null}${c.replyTo !== undefined ? html`<span class="sub">reply to ${c.replyTo}</span>` : null}`
      : html`<b>${c.author}</b>${c.file ? null : did(c)}${c.file ? html` <span class="sub mono">${c.file}${c.line ? `:${commentLines(c)}` : ""}</span>` : null}${c.replyTo !== undefined ? html` <span class="sub">reply to ${c.replyTo}</span>` : null}`;
    // Without a reply to copy (handled in the code), the comment's own header has the link: marking it done is there.
    return html`<div class="thread${nested ? " in" : ""}" data-comment="${c.id}"><div class="comment">${where}${fm ? badges(fm) : null}${c.kind ? html` <span class="sub">(${c.kind === "none" ? "nothing to answer" : c.kind})</span>` : null}${c.draft === undefined ? html` ${open}` : null}${remarkup(text)}${
      c.suggestion ? html`<pre class="diff">${c.suggestion}</pre>` : null
    }</div>${answer(c.answer)}${
      c.draft !== undefined
        ? html`<div class="draftreply"><div class="parthead"><b>Draft reply</b>${copyButton(`reply-${p.id}-${c.id}`, "Copy reply", true, REPLY_PREFIX)}${open}</div><textarea rows="${replyRows(c.draft)}" id="reply-${p.id}-${c.id}">${c.draft}</textarea></div>`
        : null
    }${inlines}</div>`;
  };
  // Inline comments made with a top-level comment (one submit) go under it, by file, as on Phabricator's timeline;
  // those of a submit without one under a head saying who and what they did.
  const parentOf = (c: ReviewComment) => (c.file && c.group ? shown.find((x) => !x.file && x.group === c.group && x.author === c.author) : undefined);
  const nested = (inlines: ReviewComment[]) => {
    // By path as Phabricator orders them (ExtensionChild.sys.mjs before child/).
    const files = [...new Set(inlines.map((x) => x.file!))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return html`<div class="nested">${files.map((f) => html`<div class="nested-file mono">${f}</div>${inlines.filter((x) => x.file === f).map((x) => thread(x, true))}`)}</div>`;
  };
  const drawn = new Set<number>();
  const threads = shown.map((c) => {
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
  return html`${!changed ? null : html`<h4 class="part">Interdiff</h4>${interdiff == null ? html`<div class="sub">${review.interdiff} can't be read</div>` : diff(interdiff, `interdiff-${p.id}`)}`}${
    shown.length ? html`<h4 class="part">Review comments</h4>` : null
  }${threads}`;
}

// reviewhelper-bot's severity and category, as Phabricator's badges.
function badges(fm: Frontmatter): Html {
  return html` <span class="badge ${fm.severity}">${fm.severity}</span>${fm.category ? html`<span class="badge category">${CATEGORY_ICONS[fm.category] ?? null}${capitalized(fm.category)}</span>` : null}`;
}

// Font Awesome's icons for reviewhelper-bot's categories, drawn small in the badge's color.
const CATEGORY_ICONS: Record<string, Html> = Object.fromEntries(
  Object.entries({
    security: html`<rect x="3" y="7" width="10" height="7" rx="1"/><path d="M5 7V5a3 3 0 0 1 6 0v2" fill="none" stroke="currentColor" stroke-width="1.6"/>`,
    correctness: html`<ellipse cx="8" cy="9.5" rx="3.5" ry="4.5"/><circle cx="8" cy="4" r="2"/><path d="M2 6l2.5 1.5M14 6l-2.5 1.5M1.5 10h3M14.5 10h-3M2 14l2.5-1.5M14 14l-2.5-1.5" stroke="currentColor" stroke-width="1.3"/>`,
    performance: html`<path d="M9.5 1L3 9h4l-1 6 6.5-8h-4z"/>`,
    maintainability: html`<path d="M14.5 4.2l-2.3 2.3-2.4-.4-.4-2.4 2.3-2.3a4 4 0 0 0-5 5L1.5 11.6a1.4 1.4 0 0 0 2 2l5.2-5.2a4 4 0 0 0 5.8-4.2z"/>`,
    style: html`<path d="M14.5 1.5c-1 0-6.5 5-8 7l1 1c2-1.5 7-7 7-8zM5.5 9.5c-2 0-2.5 1.5-2.5 2.5S2 14 1.5 14.5c2.5.5 5.5 0 5-3.5z"/>`,
    scope: html`<circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="8" cy="8" r="3.6" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="8" cy="8" r="1.3"/>`,
  }).map(([k, v]) => [k, html`<svg viewBox="0 0 16 16" width="10" height="10" fill="currentColor" aria-hidden="true">${v}</svg>`]),
);

// What a reply the factory drafted says it is, on Phabricator (isAnswered reads past it).
const REPLY_PREFIX = "[Claude's reply]\n";

// Tall enough to read it whole, wrapped at about 110 characters, up to 8 lines.
function replyRows(text: string): number {
  return Math.min(8, text.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 110)), 0));
}

// A comment's line, or its lines: 940–948 (9 lines).
function commentLines(c: Pick<ReviewComment, "line" | "length">): string {
  return c.length && c.length > 1 ? `${c.line}–${c.line! + c.length - 1}` : String(c.line);
}

