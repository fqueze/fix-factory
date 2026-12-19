// An agent's conversation, rendered from its model (model/activity.ts) in its job line's fold: where to read more, then
// what it was told, what it said, its tool calls (the earlier ones of a long run folded) and its report.
import { html, join, type Html } from "./html.ts";
import { md } from "./md.ts";
import { plural } from "./format.ts";
import { itemFileLink, jobUrl, linkify, type FileLink } from "./links.ts";
import { since } from "./progress.ts";
import type { ActivityModel, Clip, ShownTurn } from "../model/activity.ts";

const SHOWN_CALLS = 3; // of a long run of tool calls, the last ones; the earlier ones folded

type Call = Extract<ShownTurn, { kind: "call" }>;

export function activityHtml(request: string, job: string, a: ActivityModel, now: number): Html {
  const head = a.transcript ? html`<div class="sub links"><a href="${jobUrl(request, job, "transcript")}" target="_blank" rel="noopener">Transcript</a></div>` : null;
  if (!a.found) return html`${head}<div class="sub">No output yet.</div>`;
  // Runs of tool calls between messages.
  const groups: ShownTurn[][] = [];
  for (const t of a.turns) {
    const last = groups.at(-1);
    if (t.kind === "call" && last?.[0].kind === "call") last.push(t);
    else groups.push([t]);
  }
  // The files it names (artifacts/x.md), rendered by md-viewer, when it works on an item.
  const file = a.job.item !== undefined ? itemFileLink(request, a.job.item) : undefined;
  const end =
    a.report !== undefined
      ? html`<div class="turn agent report">${reportHtml(a.report, file)}</div>`
      : a.error
        ? html`<div class="turn agent bad">${md(a.error)}</div>`
        : a.job.running
          ? html`<div class="sub">working ${since(a.job.startedAt, now)}…</div>`
          : null;
  return html`${head}<div class="convo">${a.prompt ? html`<div class="turn user prompt" data-expand title="Click to expand">${md(a.prompt)}</div>` : null}${groups.map((g, n) =>
    g[0].kind === "call" ? callRun(g as Call[]) : turnHtml(g[0], n, file),
  )}${end}</div>`;
}

function clipped(c: Clip): string {
  return c.more ? `${c.text}\n… ${c.more} more characters` : c.text;
}

function turnHtml(t: Exclude<ShownTurn, Call>, n: number, file?: FileLink): Html {
  if (t.kind === "said") return html`<div class="turn agent">${md(t.text, [], file)}</div>`;
  if (t.kind === "loaded") return html`<div class="calls"><details class="call" data-more="loaded-${n}"><summary>${t.skill ? "the skill's instructions" : "instructions"}</summary><pre class="out">${clipped(t.text)}</pre></details></div>`;
  return html`<div class="turn user">${md(t.text)}</div>`;
}

function callRun(calls: Call[]): Html {
  const folded = calls.length > SHOWN_CALLS + 1 ? calls.slice(0, -SHOWN_CALLS) : [];
  return html`<div class="calls">${
    folded.length ? html`<details class="more" data-more="calls-${calls[0].id}"><summary>${plural(folded.length, "earlier tool call")}</summary>${folded.map(callHtml)}</details>` : null
  }${calls.slice(folded.length).map(callHtml)}</div>`;
}

function callHtml(c: Call): Html {
  return html`<details class="call${c.subagent ? " subagent" : ""}${c.error ? " bad" : ""}" data-more="call-${c.id}"${c.subagent ? html` title="in a subagent"` : null}><summary><b>${c.tool}</b>${
    c.text ? html` <span class="mono">${c.text}</span>` : null
  }${c.pending ? html` <span class="sub">…</span>` : null}</summary><pre class="in">${clipped(c.input)}</pre>${c.output?.text ? html`<pre class="out">${clipped(c.output)}</pre>` : null}</details>`;
}

// A report in words: its fields as headings, lists as lists; empty fields left out, the agent's feedback on the factory
// last.
function reportHtml(v: unknown, file?: FileLink): Html | null {
  if (v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length)) {
    return null;
  }
  if (Array.isArray(v)) {
    return html`<ul>${v.map((x) => html`<li>${x !== null && typeof x === "object" && !Array.isArray(x) ? inline(x as Record<string, unknown>, file) : reportHtml(x, file)}</li>`)}</ul>`;
  }
  if (typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => reportHtml(x) !== null);
    const sorted = [...entries.filter(([k]) => k !== "feedback"), ...entries.filter(([k]) => k === "feedback")];
    return html`<dl>${sorted.map(([k, x]) => html`<dt>${inWords(k)}</dt><dd>${reportHtml(x, file)}</dd>`)}</dl>`;
  }
  return typeof v === "string" ? html`<div class="rtext">${md(v, [], file)}</div>` : html`<span class="rtext">${String(v)}</span>`;
}

// A list item's short fields on one line ("must-fix · foo.js · 12"), its long text after them.
function inline(o: Record<string, unknown>, file?: FileLink): Html {
  const short = Object.entries(o).filter(([, x]) => (typeof x === "string" && x.length <= 60) || typeof x === "number" || typeof x === "boolean");
  const rest = Object.entries(o).filter(([k]) => !short.some(([s]) => s === k));
  return html`${short.length ? html`<span class="sub">${join(short.map(([, x]) => linkify(String(x), [], file)), " · ")}</span> ` : null}${rest.map(([k, x]) =>
    typeof x === "string" ? html`<div class="rtext">${md(x, [], file)}</div>` : reportHtml(x) === null ? null : html`<div><b>${inWords(k)}</b> ${reportHtml(x, file)}</div>`,
  )}`;
}

function inWords(key: string): string {
  const words = key.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
