import type { BugDraft, JobView, NeedsUser, PatchView, PlannedCommand, PushView, RefusedCommand, RequestState, StackView } from "../../types.ts";
import { reviewStatus, unapproved } from "../../state/approval.ts";
import { md } from "./md.ts";
import type { FindingEntry } from "../../state/issue-findings.ts";
import { jobUrl, machProfileLinks } from "./activity.ts";
import { canDismiss, canRetry, reviewLimitFlag, unreachable } from "../../state/flags.ts";
import { html, join, type Html } from "../html.ts";
import { bugDraftData, actionKind, COMMAND_LABELS, isLanded, linkify, commandFields, enterBugUrl, metaBugUrl, groupLabel, jobLabel, pushName, jobNoun, refusedOf, needsMetaBug, plural, requestUrl, elapsed, stackOfPatch, submitChecks, regressionStatus, itemFileLink, type ActionKind, type FileLink, type RenderContext } from "./common.ts";

// The ⚑ area of one open needs-user entry: what you're asked, why, and the buttons.
export function renderAction(r: RequestState, n: NeedsUser, ctx: RenderContext): Html {
  const plan = recoveryPlanFor(r, n);
  if (plan) {
    // What you said first, then its answer, what it would do, and what it asks you.
    // Moot once you've done it another way: Dismiss.
    return html`<div class="action reply" data-key="${n.key}"><span class="flag">You asked</span> ${dismissButton(r.id, n.key, requestUrl(r.id))}<span class="said clamp1" data-expand title="${plan.text}">“${plan.text}”</span>${recoveryPlan(r, plan, requestUrl(r.id))}</div>`;
  }
  return html`<div class="action" data-key="${n.key}"><span class="flag">${flagTitle(r, n)}</span>${flagJobLinks(r, n, ctx)}${flagCopy(r, n)}${flagControls(r, n, ctx)}${actionKind(n, r) === "submit" ? null : why(n.detail, flagTests(r, n), flagFiles(r, n))}</div>`;
}

// ⚑s asking you to do something the factory expected of you, not saying something went wrong.
const ASKS: ActionKind[] = ["approve-push", "take-it", "file-bug", "follow-up-bug", "meta-bug", "approve", "submit", "resubmit", "reply", "reopen-bug", "land", "reviewers"];

// A failed script's or build's ⚑: its log and its build's profile, a click away.
export function flagJobLinks(r: RequestState, n: NeedsUser, ctx: RenderContext): Html | null {
  const job = n.job === undefined ? undefined : r.jobs[n.job];
  if (!job || job.kind === "agent" || !n.key.startsWith("failed:")) return null;
  return html`<span class="sub"><a href="${jobUrl(r.id, job.job, "log")}" target="_blank" rel="noopener" title="Its output">log</a>${machProfileLinks(r, job, ctx)}</span> `;
}

// ⧉: what a ⚑ saying something went wrong says, and what it's about by id, to paste to whoever looks into it.
// Without a key: what an item's row asks of you on its own (it stalled), not a ⚑.
export function flagCopy(r: RequestState, n: Partial<Pick<NeedsUser, "item" | "patch" | "stack" | "job" | "detail" | "push" | "key">> & { action: string }): Html | null {
  if (n.key !== undefined && !n.key.startsWith("refused:") && ASKS.includes(actionKind(n as NeedsUser, r))) return null;
  const item = n.item ?? (n.job === undefined ? undefined : r.jobs[n.job]?.item);
  const job = n.job === undefined ? undefined : r.jobs[n.job];
  const text = [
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
  return html`<button type="button" class="btn small icon copyflag" data-copy-text="${text}" title="Copy what it says, with its request, item and job ids" aria-label="Copy">⧉</button>`;
}

// Under the title and its buttons, the whole width: one line, all of it when clicked.
function why(text: string | undefined, tests: string[] = [], file?: FileLink): Html | null {
  return text ? html`<span class="why clamp1" data-expand title="${text}">${linkify(text, tests, file)}</span>` : null;
}

function flagFiles(r: RequestState, n: NeedsUser): FileLink | undefined {
  const item = n.item ?? (n.job === undefined ? undefined : r.jobs[n.job]?.item);
  return item !== undefined && item in r.items ? itemFileLink(r.id, item) : undefined;
}

function flagTests(r: RequestState, n: NeedsUser): string[] {
  const item = n.item ?? (n.job === undefined ? undefined : r.jobs[n.job]?.item);
  return item !== undefined && item in r.items ? r.items[item].group.tests.filter((t) => !/\.(toml|ini)$/.test(t)) : [];
}

// A stopped job by its label rather than its tool or prompt name.
function flagTitle(r: RequestState, n: NeedsUser): string {
  const text = flagText(r, n);
  const item = n.item ?? (n.job === undefined ? undefined : r.jobs[n.job]?.item);
  return item !== undefined && item in r.items ? `${groupLabel(r, r.items[item])}: ${text}` : text.charAt(0).toUpperCase() + text.slice(1);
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

// The buttons of a ⚑ (also on its group row): every ⚑ has a way out.
export function flagControls(r: RequestState, n: NeedsUser, ctx: RenderContext): Html | null {
  return flagControlsOf(r, n, ctx).controls;
}

// Its buttons, and whether they have the box to talk to its author (the row then doesn't add its own).
export function flagControlsOf(r: RequestState, n: NeedsUser, ctx: RenderContext): { controls: Html | null; talks: boolean } {
  let talks = false;
  const said = (x: Html | null): Html | null => {
    if (x !== null) talks = true;
    return x;
  };
  const done = (controls: Html | null) => ({ controls, talks });
  const back = requestUrl(r.id);
  const job = n.job === undefined ? undefined : r.jobs[n.job];
  const item = n.item ?? job?.item;
  const retry = job && canRetry(r, job) ? retryButton(r.id, job, back) : null;
  const talk = item !== undefined && hasAuthorSession(r, item) ? continueBox(r.id, item, back) : null;
  const handBack = item === undefined ? null : handBackButton(r.id, item, back);
  let controls: Html | null = null;
  // Skips whose tests still fail: yes puts them back; anything else, say it to the author (fix them, say).
  if (n.key.startsWith("keep-skips:") && item !== undefined) {
    return done(buttons(
      commandButton(r.id, { cmd: "continue", item, text: "Yes, keep them: put exactly those skip-ifs back in your removal commit, change nothing else, and report it as `removal`; if that leaves it nothing to remove, drop it and report without `removal`." }, "Keep them", back, true, "Those failures stay unfixed, skipped as before"),
      said(talk),
    ));
  }
  switch (actionKind(n, r)) {
    case "approve-push": {
      const push = n.push === undefined ? undefined : r.pushes[n.push];
      controls = push ? approvePushControls(r, [push], back) : null;
      break;
    }
    case "take-it": {
      const item = n.item;
      controls =
        item === undefined
          ? null
          : html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "take-it", request: r.id, item }], back)}<button class="btn small primary">Fix it anyway</button></form><form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "hand-back", request: r.id, item }], back)}<button class="btn small">Leave it to them</button></form><form class="inline cmd joined" method="post" action="/api/commands">${commandFields([{ cmd: "take-it", request: r.id, item }], back)}<textarea class="oneline" name="text" required rows="1" placeholder="Or tell its author what to do about it (e.g. check whether their patch fixes it)…"></textarea><button class="btn small" title="Works on it, telling its author this">Send</button></form>`;
      break;
    }
    case "reviewers":
      controls = n.patch === undefined ? null : html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "set-reviewer", request: r.id, patch: n.patch }], back)}<input type="text" name="reviewer" required placeholder="A reviewer or #group Phabricator knows"><button class="btn small">Use it</button></form>`;
      break;
    case "file-bug": {
      const patch = n.patch === undefined ? undefined : r.patches[n.patch];
      controls = patch?.bugDraft
        ? html`<a class="btn small" href="${enterBugUrl(patch.bugDraft, ctx)}" data-bug-draft="${bugDraftData(r, patch, patch.bugDraft)}" target="_blank" rel="noopener">Bug to file ↗</a>${bugBox(r.id, patch.id, back)}`
        : null;
      break;
    }
    // Not assigned to you: nobody is writing its patch. Dismissing it is not filing it.
    case "follow-up-bug":
      controls =
        n.bugDraft && item !== undefined
          ? html`<a class="btn small" href="${enterBugUrl(n.bugDraft, { ...ctx, bugzillaEmail: undefined })}" target="_blank" rel="noopener">Bug to file ↗</a><form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "follow-up-bug", request: r.id, item, key: n.key }], back)}<input type="text" name="bugOrText" required placeholder="Paste the bug number, or tell its author something about it"><button class="btn small" title="A bug number: its author references it. Anything else goes to its author">Send</button></form>${commandButton(r.id, { cmd: "dismiss", key: n.key }, "Don't file it", back)}`
          : null;
      break;
    case "meta-bug": {
      const draft = r.metaBug?.draft;
      const stack = findStack(r, n);
      controls = html`${draft ? html`<a class="btn small" href="${metaBugUrl(r, draft, ctx)}" data-bug-draft="${bugDraftData(r, "meta", draft)}" target="_blank" rel="noopener">Meta: Bug to file ↗</a>` : null}${bugBox(r.id, "meta", back)}${stack ? submitControls(r, stack, back, ctx) : null}`;
      break;
    }
    // What it asks, in its buttons; the checks are on the stack, below.
    case "approve": {
      const stack = findStack(r, n);
      controls = stack ? stackViewerLink(r, stack, true) : null;
      break;
    }
    case "submit": {
      const stack = findStack(r, n);
      const blocking = stack ? submitChecks(r, stack, ctx).filter((c) => c.blocks && !c.ok) : [];
      controls = stack ? html`${stackViewerLink(r, stack)}${mozPhabButton(r, stack, blocking.length ? blocking.map((c) => c.text).join("; ") : undefined, ctx)}${blocking.map((c) => html`<span class="sub">${c.text}</span>`)}` : null;
      break;
    }
    case "resubmit": {
      const stack = findStack(r, n);
      const p = n.patch === undefined ? undefined : r.patches[n.patch];
      // Only its patch: the others stay as their reviewers saw them. Or decide against it (it lands as it is). Once you
      // approved this version of it.
      const waiting = p !== undefined && unapproved([p], ctx.fingerprint).length > 0;
      controls = stack
        ? html`${waiting ? html`<a class="btn small" href="${patchViewUrl(r, p!)}" target="_blank" rel="noopener">Review it ↗</a>` : null}${mozPhabButton(r, stack, waiting ? "This version needs your review: Review it, then Approve it in stack-viewer" : undefined, ctx, p?.sha)}${dismissButton(r.id, n.key, back)}`
        : null;
      break;
    }
    case "reopen-bug": {
      const bug = n.key.split(":")[1];
      controls = html`<a class="btn small" href="https://bugzilla.mozilla.org/show_bug.cgi?id=${bug}" target="_blank" rel="noopener">Bug ${bug} ↗</a>${commandButton(r.id, { cmd: "dismiss", key: n.key }, "Reopened", back)}`;
      break;
    }
    case "reply":
      // Posted on Phabricator: the next poll shows them, this says you're done.
      controls = html`${commandButton(r.id, { cmd: "dismiss", key: n.key }, "Posted", back)}`;
      break;
    case "land": {
      const stack = findStack(r, n);
      controls = stack ? reorgButton(r, stack, n.key, ctx) : null;
      break;
    }
    case "failed": {
      // A critical review that ran but never said ok: the work is there, you judge it. A crashed one is retried.
      const accept = item !== undefined && reviewLimitFlag(r, item) === n;
      const take = item !== undefined && untakenFix(r, item, n) ? commandButton(r.id, { cmd: "take-patch", item }, "Take its patch", back, false, "Its fix goes on to critical review as it is, without a reproduction of the failure") : null;
      controls = buttons(
        accept ? commandButton(r.id, { cmd: "accept-review", item }, "Accept the patch as it is", back, true, "Takes the patch without another critical review") : retry,
        take,
        // Its findings are its author's to address: what you tell it goes to that author, as on its row.
        job?.kind === "agent" && !isAuthorJob(job) && !accept ? null : said(talk),
        accept ? null : handBack,
        // One later work made moot (a script of the request's own, a try dry run, say; an author's, its item since
        // fixed otherwise): it goes, nothing else changed.
        dismissButton(r.id, n.key, back),
      );
      break;
    }
    case "stopped":
      return done(buttons(retry, said(talk), handBack, dismissButton(r.id, n.key, back)));
    case "question":
      return done(buttons(said(talk), commandButton(r.id, { cmd: "dismiss", key: n.key }, "Go ahead with its patch", back, false, "Its patch goes on as it is, the question left unanswered"), handBack));
    case "disagrees":
      return done(buttons(said(talk), commandButton(r.id, { cmd: "dismiss", key: n.key }, "Go ahead with its patch", back, false, "Its patch goes on to critical review as it is"), handBack));
    case "disowned":
      return done(buttons(
        commandButton(r.id, { cmd: "not-its-patch", key: n.key }, "Its author is right", back, true, "Its patch goes on as it is, and these failures become a work item of their own"),
        commandButton(r.id, { cmd: "dismiss", key: n.key }, "Ignore them", back, false, "Its patch goes on as it is, and these failures aren't fixed"),
        said(talk),
      ));
    case "recovery":
    case "other":
      break;
  }
  if (controls?.value) {
    return done(controls);
  }
  return done(canDismiss(n.key) ? dismissButton(r.id, n.key, back) : null);
}

// Its author's latest run stopped with a fix of a failure it couldn't reproduce (this ⚑): you can take that fix.
export function untakenFix(r: RequestState, item: string, n: { key: string }): boolean {
  const last = r.items[item]?.lastReport;
  const rep = last?.report as { state?: string; commits?: string[]; reproduction?: { reproduced?: boolean } } | undefined;
  return n.key === `failed:${last?.job}` && !!rep?.commits?.length && (rep.state === "not reproduced" || (rep.state === "fix verified locally" && rep.reproduction?.reproduced === false));
}

function buttons(...list: (Html | null)[]): Html {
  return join(
    list.filter((x) => x !== null),
    "",
  );
}

// Continue resumes the author's session: there has to be one.
export function hasAuthorSession(r: RequestState, item: string): boolean {
  return r.items[item].jobs.some((j) => r.jobs[j].sessionId !== undefined && isAuthorJob(r.jobs[j]));
}

// Its author's session forked into a terminal of yours, in a worktree of yours on its latest commit (the factory frees
// and reuses its own): what you do there stays there, and the factory goes on with the item.
export function terminalCommand(r: RequestState, item: string, t: NonNullable<RenderContext["terminal"]>): string | undefined {
  const i = r.items[item];
  const session = i.jobs.map((j) => r.jobs[j]).findLast((j) => j.sessionId !== undefined && isAuthorJob(j))?.sessionId;
  if (!session) return undefined;
  const commit = i.investigation?.commits?.at(-1) ?? (i.lastReport?.report as { commits?: string[] } | undefined)?.commits?.at(-1) ?? t.baseRef;
  const dir = `${t.worktreesDir}/mine-${r.id}-${item}`;
  const prompt = `You are now in ${dir}, a worktree of mine on ${commit}, outside the factory: its rules (no try pushes, its worktree) do not apply here. Wait for what I ask.`; // No ' in it: it's quoted with them
  return `git -C ${t.firefoxRepo} worktree add --detach ${dir} ${commit} && cd ${dir} && ${t.claude} --resume ${session} --fork-session '${prompt}'`;
}

export function terminalButton(r: RequestState, item: string, ctx: RenderContext): Html | null {
  const command = ctx.terminal && terminalCommand(r, item, ctx.terminal);
  if (!command) return null;
  const id = `terminal-${r.id}-${item}`;
  return html`<textarea hidden id="${id}">${command}</textarea><button type="button" class="btn small" data-copy="${id}" title="Copies the commands that make a worktree of yours on its latest commit and fork its author's session there. The factory goes on with this item; what you do there stays there">Work on it in a terminal</button>`;
}

// Jobs folded before JobView had a purpose: their name tells.
export function isAuthorJob(j: JobView): boolean {
  return j.purpose?.what === "author" || j.name === "investigate-and-fix";
}

// A command the orchestrator refused, until you dismiss it or the same kind of command succeeds.
export function renderRefused(r: RequestState, x: RefusedCommand): Html {
  const title = `Your ${x.cmd ? COMMAND_LABELS[x.cmd] : "command"} was refused`;
  return html`<div class="action" data-key="${x.key}"><span class="flag">${title}</span>${flagCopy(r, { ...x, action: `${title} (command ${x.command})` })}${dismissButton(r.id, x.key, requestUrl(r.id))}${why(x.detail)}</div>`;
}

// Close: the factory stops working on the group, deleting nothing (its row stays, closed; Reopen brings it back).
export function handBackButton(request: string, item: string, back: string): Html {
  return html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "hand-back", request, item }], back)}<button class="btn small" title="The factory stops working on this item. Nothing is deleted: its notes and branch stay, and Reopen brings it back">Close</button></form>`;
}

// An author with a session is resumed where it stopped; anything else runs again.
export function retryButton(request: string, job: JobView, back: string): Html {
  return job.kind === "agent" && job.sessionId && isAuthorJob(job)
    ? commandButton(request, { cmd: "retry", job: job.job }, "Resume", back, true, "Its author continues where it stopped")
    : commandButton(request, { cmd: "retry", job: job.job }, "Retry", back, true, `Runs ${jobNoun(job.name)} again`);
}

function commandButton(request: string, c: object, label: string, back: string, primary = false, title?: string): Html {
  return html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ ...c, request }], back)}<button class="btn small${primary ? " primary" : ""}"${title ? html` title="${title}"` : null}>${label}</button></form>`;
}

// Its findings not sent yet become a plan request, whose agent proposes their work items for you to accept.
export function planFindingsButton(request: string, n: number, back: string): Html {
  return commandButton(request, { cmd: "plan-findings" }, `Make a request to fix ${n === 1 ? "it" : `these ${n}`}`, back, false, "A request of their own: its agent merges those that are one problem, leaves out what's fixed elsewhere, and proposes work items for you to accept");
}

// A finding on topic after all: a work item of this request.
export function fixFindingButton(request: string, key: string, back: string): Html {
  return html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "fix-finding", key, request }], back)}<button class="btn small" title="A work item of this request: its author starts from what was found">Fix it</button></form>`;
}

// A finding that goes on a bug of its own, for someone else: Bugzilla's form prefilled, not assigned to you; back here,
// bug-watch.js finds the bug you filed and the finding is on it. Only where its author said which component.
export function fileFindingButton(request: string, f: FindingEntry, ctx: RenderContext): Html | null {
  if (!f.product || !f.component) return null;
  const draft: BugDraft = { product: f.product, component: f.component, summary: f.title, description: f.text, ...(f.bugType ? { bugType: f.bugType } : {}) };
  const watched = JSON.stringify({ request, patch: `finding:${f.key}`, summary: draft.summary, title: f.title });
  return html`<a class="btn small" href="${enterBugUrl(draft, { ...ctx, bugzillaEmail: undefined })}" data-bug-draft="${watched}" target="_blank" rel="noopener" title="Opens Bugzilla's form prefilled (${f.product} :: ${f.component}); the bug you file is found when you come back, and the issue is on it">File a bug ↗</a>`;
}

// A finding that makes no sense: left out of the requests made of them, folded under the others.
export function dropFindingButton(request: string, key: string, back: string): Html {
  return html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "drop-finding", key, request }], back)}<button class="btn small icon" title="Drop it: nobody works on it" aria-label="Drop">🗑</button></form>`;
}

export function pollPhabButton(request: string, back: string): Html {
  return commandButton(request, { cmd: "poll-phab" }, "Check Phabricator now", back, false, "Otherwise checked every 10 minutes while you're on the page, every few hours while you're away");
}

// Opens the box under its line (client.js): what the push should verify, for the agent that plans it.
export function verifyStackButton(): Html {
  return html`<button type="button" class="btn small" data-ask-push title="Plans a try push of the stack as it stands, for your approval">Push to try…</button>`;
}

export function verifyStackBox(request: string, back: string): Html {
  return html`<form class="cmd joined ask-push" method="post" action="/api/commands" hidden>${commandFields([{ cmd: "verify-stack", reason: "", request }], back)}<textarea class="oneline" name="text" required rows="1" placeholder="What should this try push verify? The agent that plans try pushes gets this"></textarea><button class="btn small">Send</button></form>`;
}

export function pushDebugButton(request: string, item: string, back: string, commits: string[], replaces?: string): Html {
  const which = `its DEBUG commits (${commits.join(", ")})`;
  return replaces
    ? commandButton(request, { cmd: "push-debug", item }, "Plan its DEBUG push again", back, false, `Replaces push ${replaces}, waiting for your approval, with a new plan of a try push of ${which}, from what its author says the push must run`)
    : commandButton(request, { cmd: "push-debug", item }, "Try push of its DEBUG commits", back, false, `Plans a try push now of ${which}, on their own rather than on the stack's next push, from what its author says the push must run, for your approval`);
}

export function redoAnnotationsButton(request: string, back: string): Html {
  return commandButton(request, { cmd: "redo-annotations" }, "Redo with today's skip-ifs", back, false, "Lists and classifies the folder's skip-ifs again, writes the patches and plans the un-skip push");
}

function dismissButton(request: string, key: string, back: string): Html {
  return commandButton(request, { cmd: "dismiss", key }, "Dismiss", back);
}

export function stopButton(request: string, job: string, back: string): Html {
  return commandButton(request, { cmd: "stop", job }, "Stop", back);
}

// Resumes the item's author with what you type.
// running: its author gets it after its current tool call, rather than in a resumed session.
export function continueBox(request: string, item: string, back: string, running = false, placeholder = "Tell its author what to do…"): Html {
  const title = running ? "Its author gets your message after its current command, and goes on with it" : "Resumes its author's session with your message; its patch then goes through lint and critical review again";
  return html`<form class="inline cmd joined" method="post" action="/api/commands">${commandFields([{ cmd: "continue", request, item }], back)}<textarea class="oneline" name="text" required rows="1" placeholder="${placeholder}"></textarea><button class="btn small" title="${title}">Send</button></form>`;
}

// Your message to a running agent that isn't an item's author (one planning a request, say): it gets it after its
// current tool call.
export function tellAgentBox(request: string, job: string, back: string): Html {
  return html`<form class="inline cmd joined" method="post" action="/api/commands">${commandFields([{ cmd: "tell-agent", request, job }], back)}<textarea class="oneline" name="text" required rows="1" placeholder="Give it a hint…"></textarea><button class="btn small" title="It gets your message after its current command, and goes on with it; ended before, it never reads it">Send</button></form>`;
}

// The plan a recovery entry asks about: its job's latest plan, or the latest plan
// when it names no job.
export function recoveryPlanFor(r: RequestState, n: NeedsUser): RequestState["recoveryPlans"][number] | undefined {
  if (actionKind(n, r) !== "recovery") {
    return undefined;
  }
  return n.job === undefined ? r.recoveryPlans.at(-1) : r.recoveryPlans.findLast((p) => p.job === n.job);
}

function findStack(r: RequestState, n: NeedsUser): StackView | undefined {
  const stacks = Object.values(r.stacks);
  return (n.stack === undefined ? undefined : r.stacks[n.stack]) ?? stackOfPatch(r, n.patch) ?? (stacks.length === 1 ? stacks[0] : undefined);
}

// One button for these pushes; their commands and tasks are on their rows.
export function approvePushControls(r: RequestState, pushes: PushView[], back: string): Html {
  // A push after regressions nothing fixes yet won't fix them: pushing is your call.
  // Its tooltip says what "anyway" ignores: each push's failures from its stack's previous push that nothing fixes.
  const unfixed = pushes.flatMap((p) => {
    const list = (p.regressions ?? []).filter((g) => regressionStatus(r, g) === "not fixed");
    return list.length ? [`${pushes.length > 1 ? `${p.title ?? p.id}: ` : ""}nothing fixes yet what ${p.since ? pushName(r, p.since) : "the previous push"} showed:\n${list.map((g) => `• ${g.failure}${g.causedBy ? ` (from ${g.causedBy})` : ""}`).join("\n")}`] : [];
  });
  const anyway = unfixed.length > 0;
  const label = anyway ? (pushes.length === 1 ? "Push anyway" : "Push all anyway") : pushes.length === 1 ? "Approve" : pushes.length === 2 ? "Approve both" : `Approve all ${pushes.length}`;
  return html`<form class="inline cmd" method="post" action="/api/commands">${commandFields(
    pushes.map((p) => ({ cmd: "approve-push", request: r.id, push: p.id })),
    back,
  )}<button class="btn small primary"${anyway ? html` title="${unfixed.join("\n\n")}"` : null}>${label}</button></form>`;
}

// One box for both answers to a bug draft: a number sets the bug, anything else
// is a comment for revise-bug-draft.md.
// before: what goes before its input (the meta bug's ⧉).
export function bugBox(request: string, patch: string, back: string, cls = "inline", before?: Html): Html {
  return html`<form class="${cls} cmd" method="post" action="/api/commands">${commandFields([{ cmd: "set-bug", request, patch }], back)}${before ?? null}<input type="text" name="bugOrText" required placeholder="${
    patch === "meta" ? "Paste the meta bug number, or comment on the draft" : "Paste the bug number, or comment on the draft"
  }"><button class="btn small">Send</button></form>`;
}

// The checks say what isn't ready yet; you decide, but a WIP or DEBUG commit is never submitted.
// Only the checks that fail, before the command: you decide, but a WIP or DEBUG commit is never submitted.
// withTry: false when the Try pushes heading says how try stands.
export function submitControls(r: RequestState, stack: StackView, back: string, ctx: RenderContext, withTry = true): Html {
  const checks = submitChecks(r, stack, ctx).filter((c) => withTry || !c.try);
  const failing = checks.filter((c) => !c.ok);
  return html`${failing.length ? html`<span class="checks">${failing.map((c) => html`<span class="bad">${c.text}</span>`)}</span>` : null}${mozPhabButton(r, stack, failing.some((c) => c.blocks) ? failing.filter((c) => c.blocks).map((c) => c.text).join("; ") : undefined, ctx)}`;
}

export function summaryId(request: string, stack: string): string {
  return `summary-${request}-${stack}`;
}

// Copies the value or text of the element with this id (see client.js).
// prefix: put before the text copied.
export function copyButton(id: string, label: string, primary = false, prefix?: string): Html {
  return html`<button type="button" class="btn small${primary ? " primary" : ""}" data-copy="${id}"${prefix ? html` data-copy-prefix="${prefix}"` : null}>${label}</button>`;
}

export function stackViewerLink(r: RequestState, stack: StackView, primary = false): Html {
  return html`<a class="btn small${primary ? " primary" : ""}" href="/requests/${encodeURIComponent(r.id)}/stacks/${encodeURIComponent(stack.id)}/review" target="_blank">Review patches ↗</a>`;
}

export function patchViewUrl(r: RequestState, p: PatchView): string {
  return `/requests/${encodeURIComponent(r.id)}/patches/${encodeURIComponent(p.id)}/view`;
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

// The stack of a land ⚑ whose reorg command the page runs (server.ts).
export function reorgStack(r: RequestState, key: string): StackView | undefined {
  const n = r.needsUser.find((x) => x.key === key);
  return n && findStack(r, n);
}

// What a moz-phab button runs (client.js posts it to /api/mozphab), and its ⧉ copying the command: running it or
// copying it tells the factory to look for the revisions moz-phab creates (and a reorg's answers its land ⚑): a run, once it
// went through.
// disabled: why it can't run yet, said on the button.
function mozPhabControl(id: string, label: string, command: string, run: object, disabled?: string): Html {
  const off = disabled ? html` disabled title="${disabled}"` : null;
  return html`<span class="mozphab"><textarea hidden id="${id}">${command}</textarea><button type="button" class="btn small primary" data-mozphab="${JSON.stringify(run)}"${off ?? html` title="Runs it here: you see its output and answer its question"`}>${label}</button><button type="button" class="btn small primary icon" data-copy="${id}" data-copy-mozphab="${JSON.stringify(run)}"${off ?? html` title="Copy the command, to run it yourself"`} aria-label="Copy the command">⧉</button></span>`;
}

// moz-phab switches to the stack's branch in its worktree: not while the factory rebuilds that branch there (a
// cherry-pick in progress, its conflict being resolved): the commits it would submit are about to change.
// Nor after a moz-phab submit rewrote it, until the factory read it again: the commits the page shows are gone.
function rebuilding(r: RequestState, stack: StackView): string | undefined {
  const job = Object.values(r.jobs).find((j) => j.endedAt === undefined && j.cwd === stack.worktree && (/^stack\.ts (rewrite|assemble)$/.test(j.name) || j.name === "resolve-conflict"));
  if (!job) {
    const jobs = Object.values(r.jobs).filter((j) => j.cwd === stack.worktree);
    const submit = jobs.findLast((j) => j.name.startsWith("moz-phab submit") && j.endedAt !== undefined && j.exitCode === 0);
    const read = submit && jobs.some((j) => j.name === "stack.ts import" && j.endedAt !== undefined && j.startedAt >= submit.endedAt!);
    return submit && !read ? "Wait: the factory is reading the branch moz-phab rewrote" : undefined;
  }
  return job.name === "resolve-conflict" ? "Wait: the factory is rebuilding the stack, and resolving a conflict in it" : "Wait: the factory is rebuilding the stack";
}

function reorgButton(r: RequestState, stack: StackView, key: string, ctx: RenderContext): Html {
  return mozPhabControl(`mozphab-reorg-${r.id}-${stack.id}`, "moz-phab reorg", mozPhabReorgCommand(r, stack, ctx.mozPhab), { request: r.id, key }, rebuilding(r, stack));
}

function mozPhabButton(r: RequestState, stack: StackView, disabled: string | undefined, ctx: RenderContext, single?: string, upTo?: string): Html {
  const request = r.id;
  const id = `mozphab-${request}-${stack.id}${single ? `-${single.slice(0, 12)}` : ""}${upTo ? `-to-${upTo.slice(0, 12)}` : ""}`;
  return mozPhabControl(id, single ? "moz-phab --single" : upTo ? "moz-phab submit up to here" : "moz-phab submit", mozPhabCommand(r, stack, ctx.mozPhab, single, upTo), { request, stack: stack.id, ...(single ? { single } : {}), ...(upTo ? { upTo } : {}) }, rebuilding(r, stack) ?? disabled);
}

// In an approved patch's ⋯ menu, below the stack's top: moz-phab submit of the stack up to it, to send what's ready
// while a patch above it needs more work. Not while a patch under it waits for your review (one not on Phabricator yet)
// or is WIP/DEBUG.
export function submitUpToEntry(r: RequestState, p: PatchView, ctx: RenderContext): Html | null {
  const stack = stackOfPatch(r, p.id);
  if (!stack || isLanded(r, p) || unapproved([p], ctx.fingerprint).length || wipTitle(p.title)) return null;
  const open = stack.order.map((id) => r.patches[id]).filter((q) => !isLanded(r, q));
  const at = open.indexOf(p);
  if (at === open.length - 1) return null;
  const under = open.slice(0, at);
  const titles = (qs: PatchView[]) => qs.map((q) => `“${q.title}”`).join(", ");
  const wip = under.filter((q) => wipTitle(q.title));
  // Those already on Phabricator are resubmitted from their interdiff: no approval asked (unapproved).
  const unseen = unapproved(under, ctx.fingerprint).filter((q) => !wipTitle(q.title));
  const reasons = [
    ...(unseen.length ? [`you haven't approved ${titles(unseen)} yet`] : []),
    ...(wip.length ? [`${titles(wip)} ${wip.length === 1 ? "is" : "are"} WIP/DEBUG`] : []),
  ];
  const why = reasons.length ? `Not yet: it would send the patches under this one too, and ${reasons.join("; ")}` : undefined;
  return html`<span>${mozPhabButton(r, stack, why, ctx, undefined, p.sha)}${why ? html` <span class="sub" title="${why}">${why}</span>` : null}</span>`;
}

function wipTitle(title: string): boolean {
  return /^(WIP|DEBUG)\b/i.test(title) || /DO NOT LAND/i.test(title);
}

// In an approved patch's ⋯ menu, before it's on Phabricator: moz-phab submit --single, to send that one ahead of the
// rest of its stack (an urgent fix). Not while it needs patches under it that aren't on Phabricator yet (its hard
// deps, as the stack's deps job found them on its base, and theirs): alone, it doesn't apply on central.
export function singleSubmitEntry(r: RequestState, p: PatchView, ctx: RenderContext): Html | null {
  const stack = stackOfPatch(r, p.id);
  if (!stack || p.revision !== undefined || isLanded(r, p) || reviewStatus(p, ctx.fingerprint) !== "approved") return null;
  if (wipTitle(p.title)) return null;
  const needs = unsentDeps(r, p, stack);
  const why = needs.length ? `Doesn't apply on central without ${needs.map((d) => `“${d.title}”`).join(", ")}, not on Phabricator yet: send ${needs.length === 1 ? "it" : "them"} first` : undefined;
  return html`<span>${mozPhabButton(r, stack, why, ctx, p.sha)}${why ? html` <span class="sub" title="${why}">${why}</span>` : null}</span>`;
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

export function plannedLabel(c: PlannedCommand, r: RequestState): Html {
  switch (c.cmd) {
    case "edit-config":
      return html`change the request config <code>${JSON.stringify(c.config)}</code>`;
    case "shell":
      return html`run in <code>${c.cwd}</code>: <code>${c.command}</code>`;
    default:
      return html`${plannedText(c, r)}`;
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

// What you told the factory, on one line; the full text in the title.
export function youSaid(text: string): Html {
  return html`<span class="why clamp1" title="${text}">${text}</span>`;
}

function patchLabel(r: RequestState, patch: string): string {
  const p = r.patches[patch];
  return p ? (p.revision !== undefined ? `D${p.revision}` : `“${p.title}”`) : patch;
}

function itemLabel(r: RequestState, item: string): string {
  const v = r.items[item];
  return v ? (v.group.tests.length === 1 ? (v.group.tests[0].split("/").pop() ?? item) : v.folder) : item;
}

export function recoveryPlan(r: RequestState, plan: RequestState["recoveryPlans"][number], back: string): Html {
  return html`${plan.answer ? html`<div class="answer">${md(plan.answer)}</div>` : null}${
    plan.plan.length
      ? html`<form class="inline cmd" id="plan-${plan.job}" method="post" action="/api/commands"><input type="hidden" name="back" value="${back}"><ul class="plan">${plan.plan.map(
          (c, i) =>
            // The shell escape hatch is opt-in; everything else is checked. An agent's instructions are folded.
            html`<li><label><input type="checkbox" name="command" value="${JSON.stringify({ ...c, request: r.id })}"${c.cmd === "shell" ? null : html` checked`}> ${shortLabel(c, r)}</label> <span class="reason">${c.reason}</span>${splitParts(c, r)}${
              instructions(c, r) ? html`<details class="fold" data-fold="plan-${plan.job}-${i}"><summary>its instructions</summary><div class="sub">${instructions(c, r)}</div></details>` : null
            }</li>`,
        )}</ul></form>`
      : null
  }${plan.questions.length ? html`<ul class="plan-notes">${plan.questions.map((t) => html`<li>❓ ${t}</li>`)}</ul>` : null}${
    plan.cannotDo.length ? html`<details class="fold" data-fold="cannot-${plan.job}"><summary>${plural(plan.cannotDo.length, "thing")} it can't do</summary><ul class="plan-notes">${plan.cannotDo.map((t) => html`<li>${t}</li>`)}</ul></details>` : null
  }<div class="plan-actions">${plan.plan.length ? html`<button class="btn small primary" form="plan-${plan.job}">${plan.plan.length === 1 ? "Do it" : "Do these"}</button>` : null}<form class="inline cmd joined plan-reply" method="post" action="/api/commands">${commandFields([{ cmd: "reply-recovery", request: r.id, job: plan.job }], back)}<textarea class="oneline" name="text" required rows="1" placeholder="${plan.questions.length ? "Answer it, or say what to change…" : "Say what to change…"}"></textarea><button class="btn small">Reply</button></form></div>`;
}

// What a command does, without the text it hands an agent.
function shortLabel(c: PlannedCommand, r: RequestState): Html {
  switch (c.cmd) {
    case "resume-agent":
      return html`tell ${itemLabel(r, c.item)}’s author`;
    case "start-agent":
      return html`restart the investigation of ${itemLabel(r, c.item)}`;
    default:
      return plannedLabel(c, r);
  }
}

// A group by its test, or its first test and how many others: a folder doesn't tell groups apart.
function groupName(r: RequestState, item: string): string {
  const tests = r.items[item]?.group.tests ?? [];
  const first = tests[0]?.split("/").pop() ?? item;
  return tests.length > 1 ? `${first} and ${plural(tests.length - 1, "other test")}` : first;
}

// A split's parts, each with its groups and why they go there.
function splitParts(c: PlannedCommand, r: RequestState): Html | null {
  if (c.cmd !== "split-request") {
    return null;
  }
  return html`<div class="parts">${c.parts.map((p) => html`<div class="part"><b>${p.title}</b> <span class="sub">${plural(p.groups.length, "group")}</span><ul>${p.groups.map((g) => html`<li>${groupName(r, g.item)} <span class="reason">${g.why}</span></li>`)}</ul></div>`)}</div>`;
}

function instructions(c: PlannedCommand, r: RequestState): string | undefined {
  return c.cmd === "resume-agent" ? c.message : c.cmd === "start-agent" ? c.prompt : c.cmd === "add-item" ? c.task : undefined;
}

// A group's ⚑ is handled on its row, a try push's on its row too; the request's own ⚑s (recovery plans,
// meta bug, submit…) here, under its name.
export function actionsSummary(r: RequestState, ctx: RenderContext): Html {
  return join([phabRefused(r, ctx), ...r.needsUser.filter((n) => flagItemOf(r, n) === undefined && flagPlaceOf(r, n) === undefined && !isPushApproval(r, n) && !recoveryPlanFor(r, n)).map((n) => renderAction(r, n, ctx)), ...refusedOf(r).map((x) => renderRefused(r, x))].filter((x) => x !== null), "");
}

// The last check of Phabricator failed: what it shows may be newer than this page.
function phabRefused(r: RequestState, ctx: RenderContext): Html | null {
  const polls = Object.values(r.jobs).filter((j) => j.name === "phab.ts poll");
  if (polls.some((j) => j.endedAt === undefined)) return null;
  const last = polls.sort((a, b) => a.endedAt!.localeCompare(b.endedAt!)).at(-1);
  if (!last || last.exitCode === 0 || !last.error) return null;
  if (unreachable(last.error)) return html`<div class="action quiet"><span class="flag">Phabricator unreachable (no network?) ${elapsed(last.endedAt!, ctx)} ago: trying again soon</span>${pollPhabButton(r.id, requestUrl(r.id))}${why(last.error)}</div>`;
  return html`<div class="action warn"><span class="flag">Phabricator refused the last check, ${elapsed(last.endedAt!, ctx)} ago${/\b429\b/.test(last.error) ? ": rate limited" : null}</span>${pollPhabButton(r.id, requestUrl(r.id))}${why(last.error)}</div>`;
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

// Answers to what you typed in the request's box go right above that box, in its body: folds there open.
export function recoveryAnswers(r: RequestState, ctx: RenderContext): Html {
  return join(r.needsUser.filter((n) => recoveryPlanFor(r, n)).map((n) => renderAction(r, n, ctx)), "");
}

// A planned push is approved on its row of the request's try pushes.
export function isPushApproval(r: RequestState, n: NeedsUser): boolean {
  return actionKind(n, r) === "approve-push" && n.push !== undefined && n.push in r.pushes && !r.pushes[n.push].rev;
}

// The group a ⚑ is about: its item, or its job's.
export function flagItemOf(r: RequestState, n: NeedsUser): string | undefined {
  const item = n.item ?? (n.job === undefined ? undefined : r.jobs[n.job]?.item);
  return item !== undefined && item in r.items ? item : undefined;
}
