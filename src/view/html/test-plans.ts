// The test plans panel of a stack: each plan a line saying whether its revision needs it, opening on the plan as the
// pointer comes over it, with its box to have it revised, and while its agent writes it, that agent's line. Clicking
// the plan checks it: you accepted it (a new version of it comes unchecked). Its Send button sets the checked ones on
// their revisions. One part, keyed "tp:<request>:<stack>"; its agents' lines are the server's still (data-legacy).
import { html, join, type Html } from "./html.ts";
import { commandFields, PHAB_ICON } from "./forms.ts";
import { formatDate } from "./format.ts";
import { phabUrl, requestUrl } from "./links.ts";
import { md } from "./md.ts";
import type { TestPlans } from "../model/test-plans.ts";

// legacy: the server's HTML of the parts it still renders, by their data-legacy key; none in the browser (the page
// keeps what the server put there).
export function testPlansPanel(m: TestPlans, legacy: Record<string, Html> = {}): Html {
  const back = requestUrl(m.request);
  const form = `tp-send-${m.request}-${m.stack}`;
  const entries = m.entries.map((e) => {
    const box = html`<input type="checkbox" name="command" form="${form}" value="${JSON.stringify({ cmd: "set-test-plan", request: m.request, patch: e.patch, text: e.text })}"${e.waits ? html` disabled title="${e.waits}"` : html` title="Accepted: Send sets it on D${e.revision}"`}>`;
    const status = e.waits ? html`<span class="sub">${e.waits}</span>` : html`<span class="tp-todo">${e.sent ? `To update on D${e.revision}, set ${formatDate(e.sent.t)}` : `To set on D${e.revision}`}</span>`;
    const link = e.revision ? html`<a class="phab" href="${phabUrl(e.revision)}" title="D${e.revision}" target="_blank" rel="noopener">${PHAB_ICON}</a>` : null;
    const job = `tp-job:${e.patch}`;
    return html`<div class="tp-entry${e.waits ? " tp-done" : null}${e.setting ? " tp-setting" : null}"><label class="tp-check">${box}</label><div class="tp-main"><div class="tp-title">${link}<b>${e.title}</b> ${status}</div>${
      e.text === undefined ? null : html`<div class="testplan">${testPlanBody(e.text, e.sent, e.tests)}</div>`
    }${e.writing ? html`<div class="jobs" data-legacy="${job}">${legacy[job] ?? null}</div>` : e.revisable ? reviseTestPlanBox(m.request, e.patch, back, undefined, true) : null}</div></div>`;
  });
  return html`<details class="tp-panel" data-fold="test-plans-${m.stack}" data-view="tp:${m.request}:${m.stack}"><summary class="btn small" title="Review the stack's test plans, and set them on their revisions together">Test plans</summary><div class="tp-backdrop"><div class="tp-box" role="dialog" aria-label="Test plans"><div class="tp-headline"><b>Test plans</b><button type="button" class="btn small tp-close" title="Escape">Close</button></div><div class="tp-list">${entries}</div><form class="cmd tp-foot" id="${form}" method="post" action="/api/commands"><input type="hidden" name="back" value="${back}"><button class="btn primary" data-tp-send disabled>${sendTestPlansLabel(0)}</button></form></div></div></details>`;
}

// Same text as client.js's.
function sendTestPlansLabel(n: number): string {
  return `Send ${n} test plan${n === 1 ? "" : "s"}`;
}

// A version other than the revision's: what changed from that one, its lines struck out or added.
export function testPlanBody(text: string, sent: { revision: number; text: string } | undefined, tests?: string[]): Html {
  return sent && sent.text !== text ? join(lineDiff(sent.text, text).map(({ op, lines }) => (op === "=" ? md(lines.join("\n"), tests) : html`<div class="${op === "-" ? "tp-del" : "tp-add"}" title="${op === "-" ? `On D${sent.revision}, not in this version` : `New in this version`}">${md(lines.join("\n"), tests)}</div>`)), "") : md(text, tests);
}

// copy: the id of the hidden textarea with its text, for its Copy button. oneline: a box of one line, growing as you type.
export function reviseTestPlanBox(request: string, patch: string, back: string, copy?: string, oneline = false): Html {
  return html`<form class="cmd revise joined" method="post" action="/api/commands">${commandFields([{ cmd: "revise-test-plan", request, patch }], back)}${copy ? html`<button type="button" class="btn small" data-copy="${copy}">Copy</button>` : null}<textarea${oneline ? html` class="oneline"` : null} name="text" required rows="${oneline ? 1 : 2}" placeholder="What should change? The agent that wrote it gets this"></textarea><button class="btn small" title="Enter sends; Shift+Enter for a new line">Send</button></form>`;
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
