// A request's box rendered from its model: its line (name, progress, ⋯ menu, ⚑s), and its body: what's in progress by
// stack, what landed, what closed, the issues found outside its scope, its Tasks, its try pushes, its notes, and the box
// to tell the factory about it. Each row's line is rendered here; what it shows once opened, by bodies.ts.
import { html, type Html } from "./html.ts";
import { md } from "./md.ts";
import { commandFields, PHAB_ICON } from "./forms.ts";
import { bugUrl, itemFileLink, linkRequestText, patchViewLink, phabUrl, profileUrl, requestUrl } from "./links.ts";
import { bugBox, commandButton, handBackButton } from "./controls.ts";
import { formatDate, plural, shownCost } from "./format.ts";
import { summaryParts } from "./summary.ts";
import { patchLineState, rowIcon, rowState, groupLinks } from "./rows.ts";
import { row } from "./row.ts";
import { fixBody, fixPatchBody, itemBody, jobLine, patchBody, requestJobs, type BodyEnv, type RowExtras } from "./bodies.ts";
import { approveForm, pushRows } from "./push-rows.ts";
import { testPlansPanel } from "./test-plans.ts";
import { actionsHtml, askBlockHtml, control, copyFlag, controls, flagHtml, moreMenu, pastPlan, phabMenu, phabMenuItems, stackViewerLink, submitControlsHtml } from "./flags.ts";
import type { RequestModel } from "../model/request.ts";
import type { ViewEnv } from "./env.ts";
import type { Control } from "../model/flags.ts";
import type { BugDraftBox, BugLabel, Cost, FindingRow, FixRow, ItemRow, MetaBug, Note, PatchParts, PatchRow, Revision, Row, Sections, StackSection, Trust } from "../model/sections.ts";
import type { RequestSummary } from "../model/summary.ts";
import type { PatchExtras } from "../model/bodies.ts";
import type { PushExtras } from "../model/pushes.ts";

export interface RequestEnv extends BodyEnv {
  folded?: (fold: string) => boolean; // a section you folded by clicking its heading
  extras?: RowExtras; // what a patch's or push's fold read when it opened
}

// One line per request; the body when expanded, or when active (its rows are what the page links to).
export function requestBox(s: RequestSummary, body: Html | undefined, env: ViewEnv, open: boolean): Html {
  const parts = Object.values(summaryParts(s, env));
  return html`<details class="req${s.needs ? " needs" : ""}" id="req-${s.id}" data-view="req:${s.id}" data-request="${s.id}" data-section="${s.section}"${open ? html` open` : null}>
    <summary>
      ${parts[0]}
      ${parts[1]}
      ${parts[2]}
      ${parts[3]}
      <span class="rmenu">${requestMenu(s, env)}</span>
      ${actionsHtml(s.id, s.actions, env)}
    </summary>
    ${body ?? html`<div class="rbody" data-lazy><a href="${requestUrl(s.id)}">Open this request</a></div>`}
  </details>`;
}

// Its ⋯ menu: its own page in a new tab, its id to copy (what src/cli/ui.ts takes); with one stack, when Phabricator was
// last read.
function requestMenu(s: RequestSummary, env: ViewEnv): Html {
  const phab = s.oneStack && s.menu ? s.menu : undefined;
  return moreMenu(
    html`<a class="btn small" href="${requestUrl(s.id)}" target="_blank" rel="noopener" title="This request alone, on its own page">Open in a new tab</a><button type="button" class="btn small" data-copy-text="${s.id}" title="${s.id}: to ask Claude about it, or for node src/cli/ui.ts">Copy id</button>${phab ? phabMenuItems(s.id, phab, env) : null}`,
    phab?.checking,
  );
}

export function requestBody(m: RequestModel, env: RequestEnv): Html {
  const id = m.id;
  const x = m.sections;
  const top = topLines(m, env);
  return html`<div class="rbody">
    ${top.length ? html`<div class="rtop">${top}</div>` : null}
    ${x.wip
      ? foldSection(
          env,
          "wip",
          "wip-section",
          // One stack: its patches' viewer is for what's in progress (landed ones aren't in it).
          sectionHead("Work in progress", x.wip.count.patches + x.wip.count.patchless, x.wip.cost, null, x.wip.one ? html`<span class="sec-link">${submitControlsHtml(x.wip.one.submit)}${testPlans(m, x.wip.one.stack, env)}${stackViewerLink(id, x.wip.one.stack)}</span>` : null, patchesOf(x.wip.count)),
          () => html`${x.wip!.stacks.map((s) => stackSection(m, s, env))}
    ${x.wip!.loose.length ? html`<h3>Patches</h3><div class="rows">${rows(m, x.wip!.loose, env)}</div>` : null}
    ${
      // Groups with only DEBUG commits aren't on their way into the stack: those commits ride on top of its next push.
      x.wip!.repro.length ? html`<h3>DEBUG commits for the stack's next try push</h3><div class="rows">${rows(m, x.wip!.repro, env)}</div>` : null
    }
    ${x.wip!.open ? html`${x.wip!.open.head !== undefined ? html`<h3>${x.wip!.open.head}</h3>` : null}<div class="rows">${rows(m, x.wip!.open.rows, env)}</div>` : null}`,
        )
      : null}
    ${x.landed ? landedSection(m, x.landed, env) : null}
    ${x.taken || x.closed ? html`<div class="closed-section">${x.taken ? handOffs(m, x.taken, env) : null}${x.closed ? closedFold(m, x.closed, env) : null}</div>` : null}
    ${x.findings ? findingsSection(m, x.findings, env) : null}
    ${x.rule ? html`<hr class="part">` : null}
    ${x.tasks ? tasksFold(m, x.tasks, env) : null}
    ${x.pushes
      ? foldSection(
          env,
          "pushes",
          "pushes-section",
          sectionHead(
            "Try pushes",
            x.pushes.count,
            undefined,
            html`${x.pushes.check ? html`<span class="checks sec-check"><span class="bad">${x.pushes.check}</span></span>` : null}${x.pushes.approve ? html`<span class="sec-controls">${approveForm(id, x.pushes.approve)}</span>` : null}`,
            x.pushes.pushable ? html`<span class="sec-link">${verifyStackButton()}</span>` : null,
          ),
          () =>
            html`${x.pushes!.pushable ? verifyStackBox(id) : null}${x.pushes!.asked ? html`<div class="asked-push">You asked for a try push of the stack: “${x.pushes!.asked.text}” <span class="sub">· ${x.pushes!.asked.state}</span></div>` : null}${pushRows(id, m.pushList, { rows: m.pushRows, bodies: m.pushes }, env, (p) => env.extras?.push?.(p) ?? { diffs: {} })}${
              x.pushes!.next ? html`<div class="sub">${x.pushes!.next}</div>` : null
            }`,
        )
      : null}
    ${notesFold(x.notes)}
    ${x.answers.map((n) => flagHtml(id, n, env))}
    ${x.recovering.length ? html`<div class="jobs">${x.recovering.map((j) => jobLine(id, j, env))}</div>` : null}
    <form class="ask cmd reqask" method="post" action="/api/commands">${commandFields([{ cmd: "tell-factory", request: id }])}<textarea class="oneline" name="text" required rows="1" placeholder="Tell the factory about this request…"></textarea><button class="btn">Send</button></form>
  </div>`;
}

// ---------------------------------------------------------------------------------------------------------------
// Sections

// A section open unless you folded it, clicking its heading (client.js).
function foldSection(env: RequestEnv, name: string, cls: string, head: Html, body: () => Html): Html {
  const folded = env.folded?.(`${name}-folded`) ?? false;
  return html`<div class="sec ${cls}${folded ? " folded" : null}" data-fold="${name}-folded"><h3 class="sec-head">${head}</h3><div class="sec-body">${body()}</div></div>`;
}

// A section's heading: what's in it, how many, and their cost where its rows have theirs. beforeCost: at its right end,
// before its cost. tip: what its count counts, when it isn't plain.
function sectionHead(name: string, n: number, cost?: Cost, extra?: Html | null, beforeCost?: Html | null, tip?: string): Html {
  return html`<span class="sec-name"${tip ? html` title="${tip}"` : null}>${name} (${n})</span>${extra ?? null}${beforeCost ?? null}${cost && cost.usd > 0 ? html`<span class="sec-cost">${shownCost(cost)}</span>` : null}`;
}

// A section's count, its patches, said with the work items they're from.
function patchesOf(c: { patches: number; items: number; patchless?: number }): string {
  return `${plural(c.patches, "patch", "patches")} from ${plural(c.items - (c.patchless ?? 0), "work item")}${c.patchless ? `, and ${plural(c.patchless, "work item")} without a patch yet` : ""}`;
}

const LANDED_SHOWN = 5;

// What landed, newest first: the first five, the others a click away.
function landedSection(m: RequestModel, l: NonNullable<Sections["landed"]>, env: RequestEnv): Html {
  const all = l.rows.map((r) => rowHtml(m, r, env));
  const rest = all.slice(LANDED_SHOWN);
  return foldSection(env, "landed", "landed-section", sectionHead("Landed", l.count.patches, l.cost, null, null, patchesOf(l.count)), () => html`<div class="landed-rows compact-rows"><div class="rows">${all.slice(0, LANDED_SHOWN)}</div>${
    rest.length ? html`<details class="fold rest" data-fold="landed-rest"><summary>+${rest.length} more</summary><div class="rows">${rest}</div></details>` : null
  }</div>`);
}

// The items you took over, with the prompt for your session to copy.
function handOffs(m: RequestModel, t: NonNullable<Sections["taken"]>, env: RequestEnv): Html {
  return html`<h3>Taken over by you</h3>${t.handOffs.map((h) => {
    const id = `hand-off-${h.job}`;
    return html`<div class="handoff"><div class="testplanctl"><textarea hidden id="${id}">${h.text}</textarea><button type="button" class="btn small primary" data-copy="${id}">Copy the prompt for your session</button><span class="sub">written ${formatDate(h.t)}</span></div><details class="fold" data-fold="${id}"><summary>the prompt</summary><div class="testplan">${md(h.text)}</div></details></div>`;
  })}<div class="rows">${rows(m, t.rows, env)}</div>`;
}

function closedFold(m: RequestModel, c: NonNullable<Sections["closed"]>, env: RequestEnv): Html {
  return html`<details class="fold" data-fold="closed-groups"><summary class="sec-head">${sectionHead("Closed", c.count, c.cost)}</summary>${env.lazy("closed-groups", () => html`<div class="rows compact-rows">${rows(m, c.rows, env)}</div>`)}</details>`;
}

function tasksFold(m: RequestModel, t: NonNullable<Sections["tasks"]>, env: RequestEnv): Html {
  const now = t.running.length ? html`<span class="sub working">${t.running.map(([label, n]) => (n > 1 ? `${label} (${n})` : label)).join(", ")}</span>` : null;
  return html`<details class="fold" data-fold="jobs"><summary class="sec-head">${sectionHead("Tasks", t.count, t.cost, now)}</summary>${env.lazy("jobs", () => requestJobs(m.id, m.bodies.jobs, env))}</details>`;
}

function notesFold(notes: Note[]): Html | null {
  return notes.length ? html`<details class="fold" data-fold="notes"><summary class="sec-head">${sectionHead("Notes", notes.length)}</summary><div class="notes">${notes.map((n) => (n.plan ? pastPlan(n.plan) : noteHtml(n)))}</div></details>` : null;
}

// A note's subject on one line in bold, the rest when opened, one point per line.
function noteHtml(n: Note): Html {
  const { title, body } = n.note!;
  const items = (body ?? "").split("\n");
  return body
    ? html`<details class="note" data-fold="note-${n.t}"><summary><b>${title}</b> <span class="sub">${formatDate(n.t)}${items.length > 1 ? ` · ${items.length} points` : ""}</span></summary>${
        items.length > 1 ? html`<ul>${items.map((x) => html`<li>${x}</li>`)}</ul>` : html`<p>${body}</p>`
      }</details>`
    : html`<div class="note"><b>${title}</b> <span class="sub">${formatDate(n.t)}</span></div>`;
}

// Opens the box under its line (client.js): what the push should verify, for the agent that plans it.
function verifyStackButton(): Html {
  return html`<button type="button" class="btn small" data-ask-push title="Plans a try push of the stack as it stands, for your approval">Push to try…</button>`;
}

function verifyStackBox(request: string): Html {
  return html`<form class="cmd joined ask-push" method="post" action="/api/commands" hidden>${commandFields([{ cmd: "verify-stack", reason: "", request }])}<textarea class="oneline" name="text" required rows="1" placeholder="What should this try push verify? The agent that plans try pushes gets this"></textarea><button class="btn small">Send</button></form>`;
}

function testPlans(m: RequestModel, stack: string, env: RequestEnv): Html | null {
  const tp = m.testPlans.find((x) => x.stack === stack);
  return tp ? testPlansPanel(tp, env) : null;
}

// Under your request's prompt: its text, its details, the request it was split from or into, its meta bug.
function topLines(m: RequestModel, env: RequestEnv): Html[] {
  const t = m.sections.top;
  const link = (id: string) => html`<a href="${requestUrl(id)}">${id}</a>`;
  const out: Html[] = [];
  if (t.text !== undefined) out.push(html`<details class="fold config" data-fold="text"><summary>Its text in full</summary><div class="testplan">${md(t.text)}</div></details>`);
  if (t.config) {
    // Mostly your request said back, or what the title says: folded, an entry a line.
    const value = (v: string | string[]) => (Array.isArray(v) ? html`<ul>${v.map((x) => html`<li>${linkRequestText(x)}</li>`)}</ul>` : linkRequestText(v));
    out.push(html`<details class="fold config" data-fold="config"><summary>Details: ${t.config.map((e) => e.key).join(", ")}</summary><div class="config-entries">${t.config.map((e) => html`<div><b>${e.key}</b>: ${value(e.value)}</div>`)}</div></details>`);
  }
  if (t.split?.into) out.push(html`<div class="sub">Split into ${joinHtml(t.split.into.map(link), ", ")}: its work items, patches and pushes went there.</div>`);
  else if (t.split?.from) out.push(html`<div class="sub">Split from ${link(t.split.from)}, whose try pushes it keeps.</div>`);
  if (t.meta) out.push(metaBugLine(m.id, t.meta));
  else if (t.optionalMeta) {
    const o = t.optionalMeta;
    const state =
      o.state.t === "drafting"
        ? "its draft is being written"
        : o.state.t === "waits"
          ? o.state.names !== undefined
            ? `its draft is written once ${o.state.names} ${o.state.many ? "are" : "is"} done`
            : "its draft is written once the stack is assembled"
          : html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "draft-meta-bug", request: m.id }])}<button class="btn small">Draft it</button></form>`;
    out.push(html`<div class="metabug sub">${o.lead}: ${state}</div>`);
  }
  return out;
}

function joinHtml(list: Html[], sep: string): Html {
  return html`${list.flatMap((x, i) => (i ? [html`${sep}`, x] : [x]))}`;
}

function metaBugLine(request: string, m: MetaBug): Html {
  if (m.t === "filed") return html`<h3 class="stackhead"><span><a class="bug" href="${bugUrl(m.bug)}" target="_blank" rel="noopener">Bug ${m.bug}</a> ${m.summary ?? "meta bug"}</span></h3>`;
  const d = m.draft;
  const link = !d
    ? null
    : m.unfiled
      ? html`· <span class="sub">to file once the stack's ${plural(m.unfiled, "other bug")} ${m.unfiled === 1 ? "is" : "are"} filed</span>`
      : html`· <a class="bug tofile" data-patch="meta" href="${d.href}" data-bug-draft="${d.data}" target="_blank" rel="noopener">Bug to file</a>`;
  const head = html`Meta bug${m.required ? null : html` <span class="sub">(optional)</span>`} ${link} ${d ? html`· “${d.summary}”` : null}`;
  if (!d) return html`<div class="metabug"><div class="metabug-head">${head}</div>${bugBox(request, "meta", "joined")}</div>`;
  // Its description, its markdown to copy and its box, a click on its line away. Their ids have the request's: a page
  // shows several requests' meta bugs.
  const id = `${request}-meta`;
  const copy = html`<textarea hidden id="desc-text-${id}">${d.description}</textarea><button type="button" class="btn small icon" data-copy="desc-text-${id}" title="Copy the description" aria-label="Copy the description">⧉</button>`;
  return html`<details class="metabug" data-fold="desc-${id}"><summary class="metabug-head">${head}${d.leftOut ? html` <span class="sub">· description not in the form: too long for its URL, paste it there</span>` : null}</summary><div class="desc">${md(d.description)}</div>${revisionsHtml(m.revisions)}${bugBox(request, "meta", "joined", copy)}</details>`;
}

// Its header only when the request has several: one stack's title and buttons are the request's.
function stackSection(m: RequestModel, s: StackSection, env: RequestEnv): Html {
  const id = m.id;
  const h = s.header;
  const title = h ? (h.bug !== undefined ? html`<a class="bug" href="${bugUrl(h.bug)}" target="_blank" rel="noopener">Bug ${h.bug}</a> ${h.title}` : html`${h.title}`) : null;
  return html`${h ? html`<h3 class="stackhead"><span title="Branch ${h.branch}; as on Phabricator, its top first: in review order from the bottom up, easy and valuable first, each after its hard deps">${title}</span>${stackViewerLink(id, s.id)}${h.menu ? phabMenu(id, h.menu, env) : null}</h3>` : null}
    ${s.flags.map((n) => flagHtml(id, n, env))}
    <div class="rows">${rows(m, s.rows, env)}${s.land.map((n) => flagHtml(id, n, env))}${
      s.dropped.length ? html`<details class="fold" data-fold="dropped-${s.id}"><summary>${plural(s.dropped.length, "commit")} dropped by ${s.dropped.length === 1 ? "its author" : "their authors"}</summary><div class="rows">${rows(m, s.dropped, env)}</div></details>` : null
    }</div>
    ${h ? html`<div class="stack-submit">${h.submit.submitted ? verifyStackButton() : null}${submitControlsHtml(h.submit.controls)}${testPlans(m, s.id, env)}</div>${h.submit.submitted ? verifyStackBox(id) : null}` : null}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Rows

function rows(m: RequestModel, list: Row[], env: RequestEnv): Html {
  return html`${list.map((r) => rowHtml(m, r, env))}`;
}

export function rowHtml(m: RequestModel, r: Row, env: RequestEnv): Html {
  return r.t === "item" ? itemRow(m, r, env) : r.t === "patch" ? patchRow(m, r, env) : fixRow(m, r, env);
}

function viewParts(m: RequestModel, fold: string, env: RequestEnv): { icon: Html; stateLine: Html; cls: string; tip: string } {
  const r = m.rows.rows[fold];
  return { icon: rowIcon(m.id, fold, r), stateLine: rowState(m.id, fold, r, env.now), cls: r.cls, tip: r.tip };
}

function costLabel(request: string, item: string, c: Cost | undefined, env: RequestEnv): Html | null {
  return c && c.usd > 0 ? html`<a class="cost" href="${profileUrl(env, request, item)}" target="_blank" rel="noopener" title="Agent cost of this item so far${c.running ? ", with an estimate for its running agent" : ""}: its profile">${shownCost(c)}</a>` : null;
}

function menuHtml(request: string, list: Control[]): Html | null {
  return list.length ? html`<details class="menu"><summary class="btn small" title="More">⋯</summary><div class="menu-items">${list.map((c) => control(request, c))}</div></details>` : null;
}

const ASK_EVIDENCE =
  "Before this goes further, show how you know. In the notes folder your prompt names (artifacts/ in your worktree if it names none), write evidence.md: what shows the cause (profiles, logs, local runs, or only reading the code), and why the fix belongs where it is. Write reproduction.md: how you reproduced the failure before your fix, locally (or, for a platform you don't have, in the factory's un-skip try push: never push to try yourself), and how often it failed without and with the fix; save a patch that widens the race as reproduction.diff. If you never reproduced it, do it now; if you can't, report the state \"not reproduced\". Don't change the fix unless reproducing it shows it is wrong.";

// How we know, on one line: the kinds of evidence and whether the failure was reproduced, each label a link to the file
// its author wrote about it. A cause read off the code alone, or a failure nobody reproduced, is flagged.
function trustLine(request: string, t: Trust | undefined): Html | null {
  if (!t) return null;
  const fileLink = (which: string, file: string | undefined, label: string) =>
    file ? html`<a href="/requests/${encodeURIComponent(request)}/items/${encodeURIComponent(t.item)}/files/${which}" target="_blank" rel="noopener" title="${file}">${label}</a>` : html`${label}`;
  const ask = t.askEvidence
    ? html` <form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "continue", request, item: t.item }])}<input type="hidden" name="text" value="${ASK_EVIDENCE}"><button class="btn small" title="Resumes its author with: ${ASK_EVIDENCE}">Ask its author</button></form>`
    : null;
  const e = t.evidence;
  const evidence = !e ? html`<span class="weak">Evidence not reported</span>` : html`${fileLink("evidence", e.file, "Evidence")}: ${e.sources.every((x) => x === "code reading") ? html`<span class="weak">code reading only</span>` : e.sources.join(", ")}`;
  const rp = t.reproduction;
  const repro = !rp
    ? html`<span class="weak">Reproduction not reported</span>`
    : !rp.reproduced
      ? html`<span class="bad">${fileLink("reproduction", rp.file, "Not reproduced")}</span>`
      : html`${fileLink("reproduction", rp.file, `Reproduced ${rp.where ?? ""}`.trim())}${rp.widened ? html`, ${fileLink("widening", rp.widening, "race widened")}` : null}: <span class="rates" title="${rp.before}${rp.after ? ` → with the fix ${rp.after}` : ""}">${rp.before}${rp.after ? ` → ${rp.after}` : ""}</span>`;
  return html`${evidence} · ${repro}${ask}`;
}

function itemRow(m: RequestModel, x: ItemRow, env: RequestEnv): Html {
  const id = m.id;
  const fold = `item-${x.item}`;
  const menu = menuHtml(id, x.menu);
  const debug = x.debug
    ? html`<a href="/requests/${encodeURIComponent(id)}/items/${encodeURIComponent(x.item)}/debug" target="_blank" rel="noopener" title="Its DEBUG ${x.debug === 1 ? "commit" : "commits"}, in stack-viewer">review</a>`
    : null;
  return row({
    request: id,
    anchor: html`id="item-${x.item}" data-item="${x.item}"`,
    fold,
    bucket: x.bucket,
    ...viewParts(m, fold, env),
    // Named by the DEBUG commits it waits with, a line each as a fix's patches, the tests in its state; otherwise by its
    // tests. Tests are linked to their failures on tests.firefox.dev.
    name: "debug" in x.name
      ? html`<span class="patchlines">${x.name.debug.map((t) => html`<span class="patchline"><span class="pphab"></span><span class="pbug"></span><span class="pname" title="${t}">${t}</span><span class="end"></span></span>`)}</span>`
      : groupLinks(x.name),
    title: x.title,
    // Redo is on the top line: the group's patches are in its folded body, and it's what you'd want of it.
    end: x.redo
      ? html`${commandButton(id, { cmd: "redo-annotations" }, "Redo with today's skip-ifs", false, "Lists and classifies the folder's skip-ifs again, writes the patches and plans the un-skip push")} ${costLabel(id, x.item, x.cost, env)}`
      : html`${x.close || menu ? html`<span class="onhover">${x.close ? handBackButton(id, x.item) : null}${menu}</span>` : null}${debug}${costLabel(id, x.item, x.cost, env)}`,
    state: html``,
    trust: trustLine(id, x.trust),
    ...(x.ask ? { ask: askBlockHtml(id, x.ask, env) } : {}),
    lazy: env.lazy,
    body: () => itemBody(id, m.bodies.items[x.item], env),
  });
}

function bugLabel(b: BugLabel): Html {
  switch (b.t) {
    case "bug":
      return html`<a class="bug" href="${bugUrl(b.bug)}" target="_blank" rel="noopener">Bug ${b.bug}</a>`;
    // Filed once its critical review passed: it may still be dropped.
    case "pending":
      return html`<span class="bug none" title="To file once its critical review passes">bug to file</span>`;
    case "to-file":
      return html`<a class="bug tofile" data-patch="${b.patch}" href="${b.href}" data-bug-draft="${b.draft}" target="_blank" rel="noopener" title="Opens a prefilled enter_bug.cgi; back here, paste its number in the field it leaves in its place">Bug to file</a>`;
    case "meta":
      return html`<span class="bug none" title="Goes under the meta bug">meta bug</span>`;
    case "missing":
      return html`<span class="bug missing" title="Its author gives it one: an open bug for this failure, or a draft to file">no bug yet</span>`;
  }
}

function phabLink(revision: number | undefined): Html | null {
  return revision ? html`<a class="phab" href="${phabUrl(revision)}" title="D${revision}" target="_blank" rel="noopener">${PHAB_ICON}</a>` : null;
}

// On the row's first line, shown on hover: its review effort (why, in its title), its size, and its ⋯ menu.
function hoverInfo(request: string, p: PatchParts): Html | null {
  const h = p.hover;
  const list = [
    h.effort === undefined ? null : html`<span${h.why ? html` title="${h.why}"` : null}>review effort ${h.effort}/5</span>`,
    h.stat ? html`<span class="stat"><span class="add">+${h.stat.added}</span> <span class="del">−${h.stat.removed}</span></span>` : null,
    menuHtml(request, h.menu),
  ].filter((x) => x !== null);
  return list.length ? html`<span class="onhover">${list}</span>` : null;
}

function patchEnd(request: string, p: PatchParts): Html {
  return html`${hoverInfo(request, p)}${patchViewLink(request, p.patch, "review")}`;
}

function lineFlags(request: string, p: PatchParts): Html | null {
  return p.flags.length
    ? html`${p.flags.map((n) => html`<span class="flagitem" data-key="${n.key}"><b>${n.action}</b>${n.detail ? html` <span class="sub">${n.detail}</span>` : null}${copyFlag(n.copy)}${controls(request, n.controls)}</span>`)}`
    : null;
}

function revisionsHtml(list: Revision[]): Html | null {
  return list.length
    ? html`<div class="revisions">${list.map(
        (j) =>
          html`<div class="sub">${j.state === "running" ? "Revising it after" : j.state === "done" ? "Revised after" : "Couldn't revise it after"} your comment${j.reason === undefined ? null : html` “${j.reason}”`} · ${formatDate(j.t)}${
            j.said ? html`<div class="answer"><b>It answered:</b> ${md(j.said)}</div>` : null
          }</div>`,
      )}</div>`
    : null;
}

// A bug draft's description, its markdown to copy: to paste in the form when it's too long for the form's URL. Its id
// has its request's: a page shows several requests' meta bugs, and a split-off request keeps its patches' ids.
function bugDraftBox(request: string, patch: string, d: BugDraftBox): Html {
  const id = `${request}-${patch}`;
  return html`<div class="box tofile">
    <h4>${d.product}::${d.component} · “${d.summary}”</h4>
    ${html`<details data-fold="desc-${id}"><summary>Description <textarea hidden id="desc-text-${id}">${d.description}</textarea><button type="button" class="btn small" data-copy="desc-text-${id}">Copy</button>${
      d.leftOut ? html` <span class="sub">not in the form: too long for its URL, paste it there</span>` : null
    }</summary><div class="desc">${md(d.description)}</div></details>`}
    ${revisionsHtml(d.revisions)}${bugBox(request, patch, "row")}
  </div>`;
}

function rowAsk(request: string, a: PatchRow["ask"], env: RequestEnv): Html | undefined {
  if (!a) return undefined;
  return html`${a.block ? askBlockHtml(request, a.block, env, a.withFirst) : null}${a.rest.map((n) => flagHtml(request, n, env))}`;
}

function extrasOf(env: RequestEnv, patch: string): PatchExtras {
  return env.extras?.patch?.(patch) ?? {};
}

function patchRow(m: RequestModel, x: PatchRow, env: RequestEnv): Html {
  const id = m.id;
  const p = x.parts;
  const fold = `patch-${x.patch}`;
  const name = html`${phabLink(p.revision)}${p.same ? html`<a class="bug tofile" href="#patch-${p.same.patch}" title="Filed from ${p.same.title}">same bug</a>` : bugLabel(p.bug)}<span class="ptitle">${p.title}</span>`;
  const ask = rowAsk(id, x.ask, env);
  return row({
    request: id,
    you: x.you,
    anchor: html`id="patch-${x.patch}" data-patch="${x.patch}"`,
    fold,
    ...(x.bucket ? { bucket: x.bucket } : {}),
    ...viewParts(m, fold, env),
    name,
    title: p.fullTitle,
    end: html`${patchEnd(id, p)}${x.item !== undefined ? costLabel(id, x.item, x.cost, env) : null}`,
    state: html``,
    trust: trustLine(id, x.trust),
    flag: lineFlags(id, p),
    ...(ask ? { ask } : {}),
    under: p.under ? bugDraftBox(id, x.patch, p.under) : null,
    lazy: env.lazy,
    body: () => patchBody(id, m.bodies, m.bodies.patches[x.patch], extrasOf(env, x.patch), env),
  });
}

// A fix of several patches: one row, a line per patch (its icon, review, landable, what it waits for you to do) in sight,
// what's the fix's (its state, evidence, question, agents) once. A fold per patch, its line where it is closed: opening
// one moves nothing above it; then the fix's line, a fold of its own over the fix's evidence and what the factory did,
// opened with a patch (client.js).
function fixRow(m: RequestModel, x: FixRow, env: RequestEnv): Html {
  const id = m.id;
  const fold = `fix-${x.item}`;
  const fixModel = m.rows.rows[fold];
  const line = (p: PatchParts) => {
    const pl = m.rows.lines[p.patch];
    const flag = lineFlags(id, p);
    return html`<span class="patchline" id="patch-${p.patch}" data-patch="${p.patch}"><span class="pphab">${phabLink(p.revision)}</span><span class="pbug" style="--span: 1">${bugLabel(p.bug)}</span><span class="pname" title="${p.fullTitle}">${p.title}</span><span class="end">${patchEnd(id, p)}</span>${
      pl?.length ? patchLineState(id, p.patch, pl, env.now) : null
    }${flag ? html`<span class="rowflag">${flag}</span>` : null}</span>`;
  };
  const list = html`${x.patches.map((p, n) =>
    row({
    request: id,
      you: x.you,
      bucket: x.bucket,
      anchor: html`data-patch="${p.patch}"`,
      fold: `fix-${x.item}/${p.patch}`,
      cls: fixModel.cls,
      tip: fixModel.tip,
      noIcon: n > 0,
      icon: rowIcon(id, fold, fixModel),
      name: html`<span class="patchlines">${line(p)}</span>`,
      title: p.fullTitle,
      end: n === 0 ? costLabel(id, x.item, x.cost, env) : null,
      state: html``,
      under: p.under ? bugDraftBox(id, p.patch, p.under) : null,
      lazy: env.lazy,
      body: () => fixPatchBody(id, m.bodies.items[x.item], m.bodies.patches[p.patch], extrasOf(env, p.patch), env),
    }),
  )}${row({
    request: id,
    you: x.you,
    bucket: x.bucket,
    anchor: html`data-fix="${x.item}"`,
    fold,
    cls: fixModel.cls,
    tip: fixModel.tip,
    noIcon: true,
    name: html``,
    title: "",
    end: null,
    state: html``,
    stateLine: rowState(id, fold, fixModel, env.now),
    trust: trustLine(id, x.trust),
    lazy: env.lazy,
    body: () => fixBody(id, m.bodies.items[x.item], env),
  })}`;
  const ask = rowAsk(id, x.ask, env);
  const fix = html`<div class="fixrow" id="fix-${x.item}" data-item="${x.item}">${list}</div>`;
  return ask ? html`<div class="asks">${fix}<div class="ask-you">${ask}</div></div>` : fix;
}

// ---------------------------------------------------------------------------------------------------------------
// Issues found outside its scope

function findingsSection(m: RequestModel, f: NonNullable<Sections["findings"]>, env: RequestEnv): Html {
  const id = m.id;
  const head = sectionHead(
    "Issues found outside its scope",
    f.count,
    undefined,
    f.unsent && f.working ? html`<span class="sub">${plural(f.working, "item")} still at work may find more</span>` : null,
    f.plan ? html`<span class="sec-link">${control(id, f.plan)}</span>` : null,
  );
  const about = html`<p class="sub">Its agents came across these while fixing its work items, and left them: they aren't what this request asked for. ${
    f.unsent
      ? "“Fix it” makes one a work item of this request; “File a bug” puts one on a bug for someone else; “Make a request” sends all those not sent or dropped yet to a new request, whose agent merges duplicates, leaves out what's fixed elsewhere, and proposes work items for you to accept."
      : "Each went where its line says."
  }</p>`;
  return foldSection(env, "findings", "findings-section", head, () => html`${about}<div class="rows">${f.rows.map((x) => findingRow(id, x))}</div>`);
}

function findingRow(request: string, f: FindingRow): Html {
  const where = f.filed !== undefined ? html` · on <a href="${bugUrl(f.filed)}" target="_blank" rel="noopener">Bug ${f.filed}</a>` : f.sentTo ? html` · sent to <a href="${requestUrl(f.sentTo)}">${f.sentTo}</a>` : null;
  return row({
    request: request,
    anchor: html`id="finding-${f.key}"`,
    fold: `finding-${f.key}`,
    // ✕ dropped by you, ✈ gone to a bug or another request.
    cls: f.open ? "choose" : f.dropped ? "dropped" : "handedover",
    tip: f.open
      ? "Up to you, nothing happens to it until then: Fix it makes it a work item of this request, File a bug puts it on a bug for someone else, 🗑 drops it, Make a request sends it with the others to a request of their own"
      : f.dropped
        ? "Dropped by you: nobody works on it"
        : f.filed !== undefined
          ? "On a bug you filed"
          : "Sent to another request",
    name: html`${f.title}`,
    title: f.title,
    end: f.open
      ? html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "fix-finding", key: f.key, request }])}<button class="btn small" title="A work item of this request: its author starts from what was found">Fix it</button></form>${
          f.file
            ? html`<a class="btn small" href="${f.file.href}" data-bug-draft="${f.file.watched}" target="_blank" rel="noopener" title="Opens Bugzilla's form prefilled (${f.file.product} :: ${f.file.component}); the bug you file is found when you come back, and the issue is on it">File a bug ↗</a>`
            : null
        }<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "drop-finding", key: f.key, request }])}<button class="btn small icon" title="Drop it: nobody works on it" aria-label="Drop">🗑</button></form>`
      : null,
    state: html`from <a href="#item-${f.item}">${f.itemName}</a>${where}`,
    body: html`<div class="testplan">${md(f.text, f.tests, f.known ? itemFileLink(request, f.item) : undefined)}</div>`,
  });
}
