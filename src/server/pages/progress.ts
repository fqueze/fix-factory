// An item's sentence as the server's pages show it, with its ⚑'s question and buttons; what it says is its model's
// (src/view/model/progress.ts).
import { md } from "./md.ts";
import { disowned, reviewLimitFlag } from "../../state/flags.ts";
import type { ItemView, JobView, NeedsUser, RequestState, ReviewPatchReport } from "../../types.ts";
import { html, type Html } from "../html.ts";
import { continueBox, flagControlsOf, flagJobLinks, handBackButton, hasAuthorSession, isAuthorJob, retryButton, untakenFix } from "./actions.ts";
import { actionKind, itemFileLink, isDropped, linkify, jobLabel, jobNoun, requestUrl, type RenderContext, type StateClass } from "./common.ts";
import { DONE, itemStatus, retryable } from "../../view/model/progress.ts";
import { statusText } from "../../view/html/progress.ts";
export { BUCKETS, IDLE, itemBucket, needsYouDetail, requestProgress, runningJobOf, runningSentence, submittedDetail, sumProgress, type Bucket, type Counted, type Progress } from "../../view/model/progress.ts";
export { needsYouLine, progressLine } from "../../view/html/progress.ts";

export interface ItemSentence {
  text: Html;
  cls: StateClass;
  controls: Html | null; // the ⚑'s buttons, or Continue/Retry for a stalled group
  detail?: string; // what adds to the sentence
  ask?: Html; // what you're asked to decide, and what you need to decide it
  talks?: boolean; // its controls have the box to talk to its author (a ⚑ approving a try push hasn't)
}

export function itemSentence(r: RequestState, i: ItemView, ctx: RenderContext): ItemSentence {
  const s = itemStatus(r, i, ctx);
  const text = statusText(s, ctx.now);
  if (s.flag !== undefined) {
    const flag = r.needsUser.find((n) => n.key === s.flag)!;
    const { controls, talks } = flagControlsOf(r, flag, ctx);
    return { text, cls: s.cls, controls, ask: flagAsk(r, i, flag, ctx), talks };
  }
  if (s.stalled) {
    return {
      text,
      cls: s.cls,
      controls: stalledControls(r, i),
      detail: s.detail,
      ask: html`<p>The factory should be working on it, but nothing runs and nothing will on its own: a factory bug, or a job that was lost. ${
        [retryable(r, i) ? "retry its last job" : null, hasAuthorSession(r, i.id) ? "tell its author what to do" : null, "close it, if you took care of it yourself"]
          .filter((x) => x !== null)
          .join(", ")
          .replace(/, (?=[^,]*$)/, ", or ")
          .replace(/^./, (c) => c.toUpperCase()) + "."
      }</p>`,
    };
  }
  return { text, cls: s.cls, controls: null, ...(s.detail === undefined ? {} : { detail: s.detail }) };
}

// The question a group's ⚑ asks, with what you need to answer it; its buttons say what each answer does.
export function flagAsk(r: RequestState, i: ItemView, n: NeedsUser, ctx: RenderContext): Html {
  const job = n.job === undefined ? undefined : r.jobs[n.job];
  const detail = md(n.detail, i.group.tests, itemFileLink(r.id, i.id));
  if (reviewLimitFlag(r, i.id) === n) {
    const report = i.lastReport?.prompt === "review-patch" ? (i.lastReport.report as ReviewPatchReport) : undefined;
    const findings = report?.findings.filter((f) => f.severity === "must-fix").map((f) => `${f.file ? `${f.file}${f.line ? `:${f.line}` : ""}: ` : ""}${f.text}`) ?? n.detail.split("; ");
    return html`<p>Its critical reviews still find problems they say must be fixed. Read them and the patch, then accept the patch as it is, or tell its author what to change below. Answer this before resubmitting: a change makes a new version to resubmit.</p><ul class="findings">${findings.map((f) => html`<li>${linkify(f, i.group.tests)}</li>`)}</ul>`;
  }
  switch (actionKind(n, r)) {
    case "stopped":
      return html`<p>You stopped ${job ? jobNoun(job.name) : "its job"}. Resume it, tell its author what to do instead, or dismiss this.</p>`;
    case "failed":
      if (job?.kind !== "agent") {
        return html`${detail}<p>${flagJobLinks(r, n, ctx)}</p><p>Retry it, tell its author what to do, or close it (if you took care of it yourself).</p>`;
      }
      if (isAuthorJob(job) && untakenFix(r, i.id, n)) {
        return html`<p>Its author couldn't reproduce the failure, but committed a fix:</p>${detail}<p>Take its patch as it is (critical review is told you took it without a reproduction), resume it where it stopped, tell it what to do, or close it (if you took care of it yourself).</p>`;
      }
      if (isAuthorJob(job)) {
        // Its patch, if it has one, stays as it is: on Phabricator, or in the stack.
        const patches = Object.values(r.patches).filter((p) => p.item === i.id && !isDropped(r, p));
        const names = patches.map((p) => (p.revision !== undefined ? `D${p.revision}` : "its patch")).filter((x, k, all) => all.indexOf(x) === k);
        return patches.length
          ? html`<p>Its author stopped, ${names.join(", ")} as ${patches.length > 1 ? "they were" : "it was"}:</p>${detail}<p>Resume it where it stopped, tell it what to do, or dismiss this to keep ${patches.length > 1 ? "them" : "it"} as ${patches.length > 1 ? "they are" : "it is"}.</p>`
          : html`<p>Its author stopped without a fix:</p>${detail}<p>Resume it where it stopped, tell it what to do, or close it (if you took care of it yourself).</p>`;
      }
      return html`<p>${jobNoun(job.name).replace(/^./, (c) => c.toUpperCase())} failed:</p>${detail}<p>Retry it, dismiss this, or close it (if you took care of it yourself).</p>`;
    case "question":
      return html`<p>Its author leaves this to you:</p>${detail}<p>Answer it (its author gets your answer), go ahead with its patch as it is, or close it (if you took care of it yourself).</p>`;
    case "disagrees":
      return html`<p>Its author didn't do what you asked:</p>${detail}<p>Tell it again, go ahead with its patch as it is, or close it (if you took care of it yourself).</p>`;
    case "disowned": {
      const { failures, answer } = disowned(n.detail);
      // A test with an open item of its own: its author is the one told, not a new item.
      const own = (test: string) => Object.values(r.items).find((x) => x.id !== i.id && !DONE.includes(x.state) && x.group.tests.some((t) => t.endsWith(test) || test.endsWith(t)));
      const where = (test: string) => {
        const x = own(test);
        return x ? html` <span class="sub">(its own item, ${x.state}, gets it)</span>` : null;
      };
      return html`<p>The triage of its try push pins these failures on its patch:</p><ul class="findings">${failures.map((f) => html`<li>${linkify(f.line, i.group.tests)}${where(f.test)}</li>`)}</ul><p>Its author left its commits as they were, and says:</p>${md(answer, i.group.tests, itemFileLink(r.id, i.id))}<p>If its author is right, its patch goes on as it is, and these failures go to their test's own item (made, or reopened, if it has none open); you can also ignore them. Else tell its author what to fix.</p>`;
    }
    case "take-it":
      return html`${detail}<p>Fix it anyway, or leave it to them: the factory then stops working on this test.</p>`;
    default:
      return detail;
  }
}

function stalledControls(r: RequestState, i: ItemView): Html {
  const back = requestUrl(r.id);
  const last = i.jobs.map((j) => r.jobs[j]).at(-1);
  const retry = last && retryable(r, i) ? retryButton(r.id, last, back) : null;
  const talk = hasAuthorSession(r, i.id) ? continueBox(r.id, i.id, back) : null;
  return html`${retry}${talk}${handBackButton(r.id, i.id, back)}`;
}

// A recover run started by what you typed says so; its purpose keeps the text.
export function workLabel(j: JobView): Html {
  const said = j.name === "recover" ? j.purpose?.reason : undefined;
  return said ? html`working on <span class="said" title="${said}">“${said.split("\n")[0]}”</span>` : html`${jobLabel(j.name)}`;
}

