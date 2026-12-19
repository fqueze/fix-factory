// The overview rendered from its data (GET /api/requests): the strip at the top, the box for a new request, what's on
// try now, and the requests by section, each its box (request.ts) or, queued or unrouted, a line.
import { html, type Html } from "./html.ts";
import { commandFields } from "./forms.ts";
import { formatCost } from "./format.ts";
import { profileUrl, requestUrl } from "./links.ts";
import { progressLine, since } from "./progress.ts";
import type { ViewEnv } from "./env.ts";
import type { CountedLine, OnTry, RunningLine, Strip } from "../model/overview.ts";
import type { Overview, RequestSummary } from "../model/summary.ts";

export const PHAB_SYMBOL = html`<svg style="display:none"><symbol id="phab" viewBox="0 0 16 16"><path d="M1 8s2.6-5 7-5 7 5 7 5-2.6 5-7 5-7-5-7-5z" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="8" cy="8" r="2.3" fill="currentColor"/></symbol></svg>`;

export function stripHtml(s: Strip, env: ViewEnv): Html {
  return html`<div class="strip" id="strip" data-view="strip">
    ${running("agents", s.agents, s.maxAgents, env)}
    ${running("builds", s.builds, s.maxBuilds, env)}
    ${s.spent > 0 ? html`<span title="What the agents of every request cost; ${formatCost(s.spentActive)} of it for those not finished">spent <b>${formatCost(s.spent)}</b></span>` : null}
    ${s.freeDiskGB === undefined ? null : html`<span class="${s.freeDiskGB < 100 ? "disk-low" : ""}" title="Free space for worktrees; none is created below 20 GB">disk <b>${diskSize(s.freeDiskGB)}</b> free</span>`}
    ${s.worktrees ? html`<span title="${s.worktrees.lines.join("\n")}">worktrees <b>${s.worktrees.count}</b></span>` : null}
    <a href="/feedback" target="_blank">agents' feedback</a>
    <span class="progress">${progressLine(s.progress, "", false, "", false, { landable: s.counted.landable.map((x) => countedLine(x, env)), working: s.counted.working.map((x) => countedLine(x, env)) })}</span>
  </div>`;
}

// The count, and on hover what runs: each job with its group and request, linked to its row.
function running(what: string, jobs: RunningLine[], max: number | undefined, env: ViewEnv): Html {
  const count = html`${what} <b>${jobs.length}${max ? `/${max}` : ""}</b>`;
  if (jobs.length === 0) return html`<span>${count}</span>`;
  const line = (j: RunningLine) =>
    html`<a href="#${j.target}"><b>${j.sentence}</b> ${j.subject}${j.request !== undefined ? html` <span class="sub">· ${j.request}</span>` : null} <span class="sub">· ${since(j.since, env.now)}</span></a>`;
  return html`<span class="running" tabindex="0">${count}<span class="running-list">${jobs.map(line)}</span></span>`;
}

function countedLine(x: CountedLine, env: ViewEnv): Html {
  const what = x.patch ? html`${x.patch.title}${x.patch.revision ? html` <span class="sub">· D${x.patch.revision}</span>` : null}` : html`${x.job ? html`<b>${x.job.sentence}</b> ` : null}${x.item}`;
  return html`<a href="#${x.target}">${what} <span class="sub">· ${x.request}${x.job && !x.patch ? html` · ${since(x.job.since, env.now)}` : null}</span></a>`;
}

function diskSize(gb: number): string {
  return gb >= 1000 ? `${(gb / 1000).toFixed(1)} TB` : `${Math.floor(gb)} GB`;
}

// Its own box: pushes of several requests.
export function onTryHtml(list: OnTry[]): Html {
  return html`<div id="on-try" data-view="on-try">${
    list.length
      ? html`<h2>On try now</h2>
  <div class="simple" id="recent-pushes">${list.map(
    (p) =>
      html`<div class="row tryrow">${
        p.rev
          ? html`<a class="mono" href="${p.url!}" target="_blank" rel="noopener">${p.rev.slice(0, 12)}</a><span class="res ${p.cls!}">${p.status!}</span>`
          : html`<a class="mono" href="${p.lando!}" target="_blank" rel="noopener" title="Submitted: Treeherder by Lando's id">Lando</a><span class="res run">waiting for Lando to land it</span>`
      }<a class="grow ellipsis" href="${requestUrl(p.request)}#push-${p.push}" title="${p.purpose}">${p.name}: ${p.purpose}</a></div>`,
  )}</div>`
      : null
  }</div>`;
}

const FINISHED_SHOWN = 5;

// Everything under the header. box: a request's box, open or not.
export function mainHtml(order: Overview, summaries: Record<string, RequestSummary>, onTry: OnTry[], env: ViewEnv, box: (id: string) => Html, opened: (id: string) => boolean): Html {
  const queued = order.queued.map((id) => summaries[id]);
  const unrouted = order.unrouted.map((id) => summaries[id]);
  // The last five finished, and any finished in the last day; the others under "+n more", unfolded with one of them open.
  const recent = (s: RequestSummary) => env.now - Date.parse(s.finishedAt ?? s.updatedAt) < 24 * 3600 * 1000;
  const shown = order.finished.filter((id, i) => i < FINISHED_SHOWN || recent(summaries[id]));
  const rest = order.finished.filter((id) => !shown.includes(id));
  const finished = order.finished.length + order.unrouted.length;
  return html`<form class="ask cmd joined" method="post" action="/api/commands">${commandFields([{ cmd: "tell-factory" }], "/")}<textarea class="oneline" name="text" required rows="1" placeholder="New request, or more for an active one: tell the factory… (e.g. “burn down dom/base/test”, or “Lando was down this morning, re-push what failed”)"></textarea><button class="btn">Send</button></form>

  ${onTryHtml(onTry)}

  ${queued.length ? html`<h2>Queued requests <span class="count">${queued.length}</span></h2>
  <div class="simple" id="section-queued">${queued.map(
    (s) =>
      html`<div class="row" data-request="${s.id}" data-section="queued"><span class="grow"><b>${s.name}</b> <span class="sub">· ${s.unrouted ? "not routed yet, " : ""}waits for an agent slot</span></span><form class="inline cmd" method="post" action="/api/commands">${commandFields(
        [{ cmd: "start-now", request: s.id }],
        "/",
      )}<button class="btn small">Start now</button></form></div>`,
  )}</div>` : null}

  <h2>Active requests <span class="count">${order.active.length}</span></h2>
  <div id="section-active">${order.active.map(box)}</div>

  ${finished ? html`<h2>Finished requests <span class="count">${finished}</span></h2>
  <div id="section-finished">${shown.map(box)}${
    rest.length ? html`<details class="fold rest" id="finished-rest"${rest.some(opened) ? html` open` : null}><summary>+${rest.length} more</summary>${rest.map(box)}</details>` : null
  }</div>
  ${unrouted.length ? html`<div class="simple">${unrouted.map(
    (s) =>
      html`<div class="row" data-request="${s.id}" data-section="finished"><span class="grow"><b>${s.name}</b> <span class="sub">· ${s.routeOutcome ?? ""}</span></span>${s.cost > 0 ? html`<a class="cost" href="${profileUrl(env, s.id)}" target="_blank" rel="noopener" title="What its agents cost: its profile">${formatCost(s.cost)}</a>` : null}</div>`,
  )}</div>` : null}` : null}`;
}

// The page's header: its title, linked to its source, and the strip.
export function headerHtml(strip: Html): Html {
  return html`<div class="hwrap">
  <h1><a href="https://github.com/fqueze/fix-factory" target="_blank" rel="noopener" title="Its source">🏭 Fix factory</a></h1>
  ${strip}
</div>`;
}

