// ⚑s, their questions and the controls answering them, rendered from their models (model/flags.ts).
import { html, join, type Html } from "./html.ts";
import { md } from "./md.ts";
import { commandFields } from "./forms.ts";
import { itemFileLink, jobUrl, linkify } from "./links.ts";
import { bugBox, commandButton, continueBox, handBackButton } from "./controls.ts";
import { approveForm } from "./push-rows.ts";
import { machProfileLinks } from "./bodies.ts";
import { formatDate as formatDateOf, plural } from "./format.ts";
import type { ViewEnv } from "./env.ts";
import type { Ask, AskBlock, Control, Flag, JobRef, MozPhab, PhabCheck, Plan, PlannedLabel, Refused, RequestActions, SubmitControls } from "../model/flags.ts";
import { since } from "./progress.ts";

// What a moz-phab button runs (client.js posts it to /api/mozphab), and its ⧉ copying the command: running it or
// copying it tells the factory to look for the revisions moz-phab creates (and a reorg's answers its land ⚑).
export function mozPhabControl(m: MozPhab): Html {
  const off = m.disabled ? html` disabled title="${m.disabled}"` : null;
  return html`<span class="mozphab"><textarea hidden id="${m.id}">${m.command}</textarea><button type="button" class="btn small primary" data-mozphab="${JSON.stringify(m.run)}"${off ?? html` title="Runs it here: you see its output and answer its question"`}>${m.label}</button><button type="button" class="btn small primary icon" data-copy="${m.id}" data-copy-mozphab="${JSON.stringify(m.run)}"${off ?? html` title="Copy the command, to run it yourself"`} aria-label="Copy the command">⧉</button></span>`;
}

// The checks a stack fails, then its moz-phab submit.
export function submitControlsHtml(s: SubmitControls): Html {
  return html`${s.failing.length ? html`<span class="checks">${s.failing.map((c) => html`<span class="bad">${c}</span>`)}</span>` : null}${mozPhabControl(s.mozphab)}`;
}

export function stackViewerLink(request: string, stack: string, primary = false): Html {
  return html`<a class="btn small${primary ? " primary" : ""}" href="/requests/${encodeURIComponent(request)}/stacks/${encodeURIComponent(stack)}/review" target="_blank">Review patches ↗</a>`;
}

export function control(request: string, c: Control): Html {
  switch (c.t) {
    case "cmd":
      return commandButton(request, c.cmd, c.label, c.primary === true, c.tip);
    case "continue":
      return continueBox(request, c.item);
    case "hand-back":
      return handBackButton(request, c.item);
    case "approve":
      return approveForm(request, c.approve);
    case "take-it":
      return html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "take-it", request, item: c.item }])}<button class="btn small primary">Fix it anyway</button></form><form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "hand-back", request, item: c.item }])}<button class="btn small">Leave it to them</button></form><form class="inline cmd joined" method="post" action="/api/commands">${commandFields([{ cmd: "take-it", request, item: c.item }])}<textarea class="oneline" name="text" required rows="1" placeholder="Or tell its author what to do about it (e.g. check whether their patch fixes it)…"></textarea><button class="btn small" title="Works on it, telling its author this">Send</button></form>`;
    case "reviewer":
      return html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "set-reviewer", request, patch: c.patch }])}<input type="text" name="reviewer" required placeholder="A reviewer or #group Phabricator knows"><button class="btn small">Use it</button></form>`;
    case "link":
      return html`<a class="btn small" href="${c.href}"${c.draft ? html` data-bug-draft="${c.draft}"` : null} target="_blank" rel="noopener">${c.label}</a>`;
    case "bug-box":
      return bugBox(request, c.patch);
    case "follow-up":
      return html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "follow-up-bug", request, item: c.item, key: c.key }])}<input type="text" name="bugOrText" required placeholder="Paste the bug number, or tell its author something about it"><button class="btn small" title="A bug number: its author references it. Anything else goes to its author">Send</button></form>`;
    case "stack-review":
      return stackViewerLink(c.request, c.stack, c.primary === true);
    case "mozphab":
      return mozPhabControl(c.m);
    case "mozphab-entry":
      return html`<span>${mozPhabControl(c.m)}${c.why ? html` <span class="sub" title="${c.why}">${c.why}</span>` : null}</span>`;
    case "submit":
      return submitControlsHtml(c.s);
    case "terminal":
      return html`<textarea hidden id="${c.id}">${c.command}</textarea><button type="button" class="btn small" data-copy="${c.id}" title="Copies the commands that make a worktree of yours on its latest commit and fork its author's session there. The factory goes on with this item; what you do there stays there">Work on it in a terminal</button>`;
    case "sub":
      return html`<span class="sub">${c.text}</span>`;
  }
}

export function controls(request: string, list: Control[] | null): Html | null {
  return list === null ? null : join(list.map((c) => control(request, c)), "");
}

// ⧉: what a ⚑ says, with its ids.
export function copyFlag(text: string | undefined): Html | null {
  return text === undefined ? null : html`<button type="button" class="btn small icon copyflag" data-copy-text="${text}" title="Copy what it says, with its request, item and job ids" aria-label="Copy">⧉</button>`;
}

// Under the title and its buttons, the whole width: one line, all of it when clicked.
function why(text: string | undefined, tests: string[] = [], file?: (rel: string) => string): Html | null {
  return text ? html`<span class="why clamp1" data-expand title="${text}">${linkify(text, tests, file)}</span>` : null;
}

// A failed script's or build's ⚑: its log and its build's profile, a click away.
export function jobLinks(request: string, j: JobRef | undefined, env: ViewEnv): Html | null {
  return j ? html`<span class="sub"><a href="${jobUrl(request, j.job, "log")}" target="_blank" rel="noopener" title="Its output">log</a>${machProfileLinks(request, j, env)}</span> ` : null;
}

// The ⚑ area of one open needs-user entry: what you're asked, why, and the buttons.
export function flagHtml(request: string, n: Flag, env: ViewEnv): Html {
  if (n.plan) {
    // What you said first, then its answer, what it would do, and what it asks you. Moot once you've done it another way: Dismiss.
    return html`<div class="action reply" data-key="${n.key}"><span class="flag">You asked</span> ${commandButton(request, { cmd: "dismiss", key: n.key }, "Dismiss")}<span class="said clamp1" data-expand title="${n.plan.text}">“${n.plan.text}”</span>${recoveryPlan(request, n.plan)}</div>`;
  }
  return html`<div class="action" data-key="${n.key}"><span class="flag">${n.title}</span>${jobLinks(request, n.log, env)}${copyFlag(n.copy)}${controls(request, n.controls)}${
    n.why ? why(n.why.text, n.why.tests, n.why.item === undefined ? undefined : itemFileLink(request, n.why.item)) : null
  }</div>`;
}

export function refusedHtml(request: string, x: Refused): Html {
  return html`<div class="action" data-key="${x.key}"><span class="flag">${x.title}</span>${copyFlag(x.copy)}${commandButton(request, { cmd: "dismiss", key: x.key }, "Dismiss")}${why(x.detail)}</div>`;
}

// The request's own ⚑s, under its name.
export function actionsHtml(request: string, a: RequestActions, env: ViewEnv): Html {
  const poll = commandButton(request, { cmd: "poll-phab" }, "Check Phabricator now", false, "Otherwise checked every 10 minutes while you're on the page, every few hours while you're away");
  const phab = a.phab
    ? a.phab.unreachable
      ? html`<div class="action quiet"><span class="flag">Phabricator unreachable (no network?) ${since(a.phab.at, env.now)} ago: trying again soon</span>${poll}${why(a.phab.error)}</div>`
      : html`<div class="action warn"><span class="flag">Phabricator refused the last check, ${since(a.phab.at, env.now)} ago${a.phab.rateLimited ? ": rate limited" : null}</span>${poll}${why(a.phab.error)}</div>`
    : null;
  return join([phab, ...a.flags.map((n) => flagHtml(request, n, env)), ...a.refused.map((x) => refusedHtml(request, x))].filter((x) => x !== null), "");
}

// A ⋯ menu: what's rarely needed. checking: Phabricator is being read.
export function moreMenu(items: Html, checking = false): Html {
  return html`<details class="menu"><summary class="btn small" title="${checking ? "Checking Phabricator…" : "More"}">⋯</summary><div class="menu-items">${items}</div></details>`;
}

// When Phabricator was last read, and the button to read it now: rarely needed, in a ⋯ menu.
export function phabMenuItems(request: string, m: PhabCheck, env: ViewEnv): Html {
  return html`${
    m.checking ? html`<span class="sub working">checking Phabricator…</span>` : commandButton(request, { cmd: "poll-phab" }, "Check Phabricator now", false, "Otherwise checked every 10 minutes while you're on the page, every few hours while you're away")
  }${m.last ? html`<span class="sub">last checked ${since(m.last, env.now)} ago</span>` : null}`;
}

export function phabMenu(request: string, m: PhabCheck, env: ViewEnv): Html {
  return moreMenu(phabMenuItems(request, m, env), m.checking);
}

// ---------------------------------------------------------------------------------------------------------------
// Recovery plans

export function plannedLabel(l: PlannedLabel): Html {
  switch (l.t) {
    case "config":
      return html`change the request config <code>${l.config}</code>`;
    case "shell":
      return html`run in <code>${l.cwd}</code>: <code>${l.command}</code>`;
    case "text":
      return html`${l.text}`;
  }
}

export function recoveryPlan(request: string, plan: Plan): Html {
  return html`${plan.answer ? html`<div class="answer">${md(plan.answer)}</div>` : null}${
    plan.steps.length
      ? html`<form class="inline cmd" id="plan-${plan.job}" method="post" action="/api/commands"><ul class="plan">${plan.steps.map(
          (c, i) =>
            // The shell escape hatch is opt-in; everything else is checked. An agent's instructions are folded.
            html`<li><label><input type="checkbox" name="command" value="${JSON.stringify({ ...c.command, request })}"${c.command.cmd === "shell" ? null : html` checked`}> ${plannedLabel(c.short)}</label> <span class="reason">${c.command.reason}</span>${
              c.parts ? html`<div class="parts">${c.parts.map((p) => html`<div class="part"><b>${p.title}</b> <span class="sub">${plural(p.groups.length, "group")}</span><ul>${p.groups.map((g) => html`<li>${g.name} <span class="reason">${g.why}</span></li>`)}</ul></div>`)}</div>` : null
            }${c.instructions ? html`<details class="fold" data-fold="plan-${plan.job}-${i}"><summary>its instructions</summary><div class="sub">${c.instructions}</div></details>` : null}</li>`,
        )}</ul></form>`
      : null
  }${plan.questions.length ? html`<ul class="plan-notes">${plan.questions.map((t) => html`<li>❓ ${t}</li>`)}</ul>` : null}${
    plan.cannotDo.length ? html`<details class="fold" data-fold="cannot-${plan.job}"><summary>${plural(plan.cannotDo.length, "thing")} it can't do</summary><ul class="plan-notes">${plan.cannotDo.map((t) => html`<li>${t}</li>`)}</ul></details>` : null
  }<div class="plan-actions">${plan.steps.length ? html`<button class="btn small primary" form="plan-${plan.job}">${plan.steps.length === 1 ? "Do it" : "Do these"}</button>` : null}<form class="inline cmd joined plan-reply" method="post" action="/api/commands">${commandFields([{ cmd: "reply-recovery", request, job: plan.job }])}<textarea class="oneline" name="text" required rows="1" placeholder="${plan.questions.length ? "Answer it, or say what to change…" : "Say what to change…"}"></textarea><button class="btn small">Reply</button></form></div>`;
}

// A recovery plan already answered: what you said, then what it planned, couldn't do and asked.
export function pastPlan(p: Plan): Html {
  return html`<details class="note" data-fold="plan-${p.t}"><summary><b>You said: “${p.text.split("\n")[0]}”</b> <span class="sub">${formatDateOf(p.t)}</span></summary>${p.answer ? md(p.answer) : null}<ul>${p.steps.map(
    (c) => html`<li>${plannedLabel(c.label)}<div class="sub">${c.command.reason}</div></li>`,
  )}${p.cannotDo.map((t) => html`<li>Can't do: ${t}</li>`)}${p.questions.map((t) => html`<li>Asked you: ${t}</li>`)}</ul></details>`;
}


// ---------------------------------------------------------------------------------------------------------------
// An item's question

export function askHtml(request: string, item: string, tests: string[], a: Ask, env: ViewEnv): Html {
  if (a.t === "stalled") return html`<p>${a.text}</p>`;
  const file = itemFileLink(request, item);
  const detail = md(a.detail, tests, file);
  const q = a.ask;
  switch (q.t) {
    case "review-limit":
      return html`<p>Its critical reviews still find problems they say must be fixed. Read them and the patch, then accept the patch as it is, or tell its author what to change below. Answer this before resubmitting: a change makes a new version to resubmit.</p><ul class="findings">${q.findings.map((f) => html`<li>${linkify(f, tests)}</li>`)}</ul>`;
    case "stopped":
      return html`<p>You stopped ${q.noun ?? "its job"}. Resume it, tell its author what to do instead, or dismiss this.</p>`;
    case "failed-script":
      return html`${detail}<p>${jobLinks(request, q.log, env)}</p><p>Retry it, tell its author what to do, or close it (if you took care of it yourself).</p>`;
    case "untaken":
      return html`<p>Its author couldn't reproduce the failure, but committed a fix:</p>${detail}<p>Take its patch as it is (critical review is told you took it without a reproduction), resume it where it stopped, tell it what to do, or close it (if you took care of it yourself).</p>`;
    case "author-stopped":
      return html`<p>Its author stopped, ${q.names.join(", ")} as ${q.many ? "they were" : "it was"}:</p>${detail}<p>Resume it where it stopped, tell it what to do, or dismiss this to keep ${q.many ? "them" : "it"} as ${q.many ? "they are" : "it is"}.</p>`;
    case "author-nofix":
      return html`<p>Its author stopped without a fix:</p>${detail}<p>Resume it where it stopped, tell it what to do, or close it (if you took care of it yourself).</p>`;
    case "failed":
      return html`<p>${q.noun.replace(/^./, (c) => c.toUpperCase())} failed:</p>${detail}<p>Retry it, dismiss this, or close it (if you took care of it yourself).</p>`;
    case "question":
      return html`<p>Its author leaves this to you:</p>${detail}<p>Answer it (its author gets your answer), go ahead with its patch as it is, or close it (if you took care of it yourself).</p>`;
    case "disagrees":
      return html`<p>Its author didn't do what you asked:</p>${detail}<p>Tell it again, go ahead with its patch as it is, or close it (if you took care of it yourself).</p>`;
    case "disowned":
      return html`<p>The triage of its try push pins these failures on its patch:</p><ul class="findings">${q.failures.map((f) => html`<li>${linkify(f.line, tests)}${f.own ? html` <span class="sub">(its own item, ${f.own}, gets it)</span>` : null}</li>`)}</ul><p>Its author left its commits as they were, and says:</p>${md(q.answer, tests, file)}<p>If its author is right, its patch goes on as it is, and these failures go to their test's own item (made, or reopened, if it has none open); you can also ignore them. Else tell its author what to fix.</p>`;
    case "take-it":
      return html`${detail}<p>Fix it anyway, or leave it to them: the factory then stops working on this test.</p>`;
    case "detail":
      return detail;
  }
}

// The question, the commits to look at, then the answers; then the item's other ⚑s, each with its own answers.
// withFirst: false when the first ⚑'s answers are elsewhere on the row (the bug box).
export function askBlockHtml(request: string, b: AskBlock, env: ViewEnv, withFirst = true): Html {
  const box = (c: Html) => html`<div class="jobctl">${c}</div>`;
  const view = b.first.view
    ? html`<p><a href="/requests/${encodeURIComponent(request)}/items/${encodeURIComponent(b.item)}/debug" target="_blank" rel="noopener">View its ${b.first.view.commits === 1 ? "commit" : `${b.first.view.commits} commits`}</a> (what “${b.first.view.take ? "Take its patch" : "Go ahead with its patch"}” takes)</p>`
    : null;
  return html`${withFirst ? html`${askHtml(request, b.item, b.tests, b.first.ask, env)}${view}${box(html`${copyFlag(b.first.copy)}${controls(request, b.first.controls)}`)}` : null}${b.more.map(
    (n) => html`<div class="ask-more" data-key="${n.key}"><p><b>Also: ${n.text}</b></p>${askHtml(request, b.item, b.tests, n.ask, env)}${box(html`${copyFlag(n.copy)}${controls(request, n.controls)}`)}</div>`,
  )}`;
}
