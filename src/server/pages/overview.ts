import type { JobView, RequestState } from "../../types.ts";
import { html, type Html } from "../html.ts";
import { commandFields, elapsed, formatCost, formatDate, isDraft, isDropped, itemShortName, patchTitle, plural, profileUrl, pushResultClass, pushStatus, pushUrl, requestCost, requestName, requestUrl, routeOutcome, sectionOf, shortName, type RenderContext } from "./common.ts";
import { progressLine, requestProgress, runningSentence, sumProgress, type Bucket, type Counted } from "./progress.ts";
import { renderRequest } from "./request.ts";

const PHAB_SYMBOL = html`<svg style="display:none"><symbol id="phab" viewBox="0 0 16 16"><path d="M1 8s2.6-5 7-5 7 5 7 5-2.6 5-7 5-7-5-7-5z" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="8" cy="8" r="2.3" fill="currentColor"/></symbol></svg>`;

export function renderOverview(requests: RequestState[], ctx: RenderContext): string {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fix factory</title>
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🏭</text></svg>">
<link rel="stylesheet" href="/style.css">
<script src="/send.js" defer></script>
<script type="module" src="/view/html/page.ts"></script>
<script src="/client.js" defer></script>
<script src="/bug-watch.js" defer></script>
</head>
<body>
${PHAB_SYMBOL}
<header><div class="hwrap">
  <h1><a href="https://github.com/fqueze/fix-factory" target="_blank" rel="noopener" title="Its source">🏭 Fix factory</a></h1>
  ${renderStrip(requests, ctx)}
</div></header>
<main id="main">
${renderMain(requests, ctx)}
</main>
</body>
</html>
`.value;
}

export function renderStrip(requests: RequestState[], ctx: RenderContext): Html {
  const jobs = requests.flatMap((r) => Object.values(r.jobs).filter((j) => j.endedAt === undefined).map((j) => ({ r, j })));
  const agents = jobs.filter(({ j }) => j.kind === "agent");
  const builds = jobs.filter(({ j }) => j.kind === "build");
  const counted = new Map<RequestState, Partial<Record<Bucket, Counted[]>>>();
  const progress = sumProgress(requests.filter((r) => sectionOf(r) !== "finished").map((r) => requestProgress(r, ctx, counted.set(r, {}).get(r))));
  // What landed counts whole: finished requests' too (the rest of theirs isn't work left).
  progress.landed += requests.filter((r) => sectionOf(r) === "finished").reduce((n, r) => n + requestProgress(r, ctx).landed, 0);
  return html`<div class="strip" id="strip">
    ${running("agents", agents, ctx.maxAgents, ctx)}
    ${running("builds", builds, ctx.maxBuilds, ctx)}
    ${totalCost(requests, ctx)}
    ${ctx.freeDiskGB === undefined ? null : html`<span class="${ctx.freeDiskGB < 100 ? "disk-low" : ""}" title="Free space for worktrees; none is created below 20 GB">disk <b>${diskSize(ctx.freeDiskGB)}</b> free</span>`}
    ${worktreeCount(requests, ctx)}
    <a href="/feedback" target="_blank">agents' feedback</a>
    <span class="progress">${progressLine(progress, "", false, "", false, { landable: countedLines("landable", counted, ctx), working: countedLines("working", counted, ctx) })}</span>
  </div>`;
}

// The count, and on hover what runs: each job with its group and request, linked to its row.
function running(what: string, jobs: { r: RequestState; j: JobView }[], max: number | undefined, ctx: RenderContext): Html {
  const count = html`${what} <b>${jobs.length}${max ? `/${max}` : ""}</b>`;
  if (jobs.length === 0) return html`<span>${count}</span>`;
  const line = ({ r, j }: { r: RequestState; j: JobView }) => {
    const item = j.item ? r.items[j.item] : undefined;
    const patch = j.purpose?.patch ?? Object.values(r.patches).find((p) => p.item === j.item)?.id;
    const target = patch ? `patch-${patch}` : item ? `item-${item.id}` : `req-${r.id}`;
    const subject = item ? (item.group.tests[0]?.split("/").pop() ?? item.id) : requestName(r);
    return html`<a href="#${target}"><b>${runningSentence(j)}</b> ${subject}${item ? html` <span class="sub">· ${requestName(r)}</span>` : null} <span class="sub">· ${elapsed(j.startedAt, ctx)}</span></a>`;
  };
  return html`<span class="running" tabindex="0">${count}<span class="running-list">${jobs.sort((a, b) => a.j.startedAt.localeCompare(b.j.startedAt)).map(line)}</span></span>`;
}

// A count's patches or items, each linked to its row: a landable patch by its title, a working item by what runs for it.
function countedLines(b: Bucket, counted: Map<RequestState, Partial<Record<Bucket, Counted[]>>>, ctx: RenderContext): Html[] {
  return [...counted].flatMap(([r, by]) =>
    (by[b] ?? []).map(({ item, patch }) => {
      const p = patch ?? Object.values(r.patches).find((x) => x.item === item.id);
      const job = Object.values(r.jobs).find((j) => j.item === item.id && j.endedAt === undefined);
      const what = patch ? html`${patchTitle(patch)}${patch.revision ? html` <span class="sub">· D${patch.revision}</span>` : null}` : html`${job ? html`<b>${runningSentence(job)}</b> ` : null}${itemShortName(item)}`;
      return html`<a href="#${p ? `patch-${p.id}` : `item-${item.id}`}">${what} <span class="sub">· ${requestName(r)}${job && !patch ? html` · ${elapsed(job.startedAt, ctx)}` : null}</span></a>`;
    }),
  );
}

// The worktrees on the disk, by request in the title (the longest request id a name starts with), and those that are
// no request's (yours).
function worktreeCount(requests: RequestState[], ctx: RenderContext): Html | null {
  if (!ctx.worktrees) return null;
  const ids = requests.map((r) => r.id).sort((a, b) => b.length - a.length);
  const by = new Map<string, number>();
  let yours = 0;
  for (const name of ctx.worktrees) {
    const id = ids.find((x) => name === x || name.startsWith(`${x}-`));
    if (id === undefined) yours++;
    else by.set(id, (by.get(id) ?? 0) + 1);
  }
  const named = new Map(requests.map((r) => [r.id, requestName(r)]));
  const lines = [...by].sort((a, b) => b[1] - a[1]).map(([id, n]) => `${n} · ${named.get(id)}${requests.find((r) => r.id === id)?.step === "done" ? " (finished)" : ""}`);
  if (yours) lines.push(`${yours} · not the factory's`);
  return html`<span title="${lines.join("\n")}">worktrees <b>${ctx.worktrees.length}</b></span>`;
}

// What all its agents cost, the active requests' share in the title.
function totalCost(requests: RequestState[], ctx: RenderContext): Html | null {
  const all = requests.reduce((n, r) => n + requestCost(r, ctx), 0);
  const active = requests.filter((r) => sectionOf(r) !== "finished").reduce((n, r) => n + requestCost(r, ctx), 0);
  return all > 0 ? html`<span title="What the agents of every request cost; ${formatCost(active)} of it for those not finished">spent <b>${formatCost(all)}</b></span>` : null;
}

function diskSize(gb: number): string {
  return gb >= 1000 ? `${(gb / 1000).toFixed(1)} TB` : `${Math.floor(gb)} GB`;
}

// Everything under the header, also served alone so the client can refresh it
// when a request appears or moves between sections.
export function renderMain(requests: RequestState[], ctx: RenderContext): Html {
  // A stable order: by latest activity, or with those needing you first, requests kept moving with every event.
  // Active ones newest first, queued ones in the order they start, finished ones latest finished first.
  // Text that became a request of its own, named by its title, is that request.
  const byCreation = requests.filter((r) => !r.becameNew).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const active = byCreation.filter((r) => sectionOf(r) === "active");
  const queued = byCreation.filter((r) => sectionOf(r) === "queued").reverse();
  // Finished requests open like the active ones; text that was forwarded or rephrased is one line.
  const finished = byCreation.filter((r) => sectionOf(r) === "finished").sort((a, b) => (b.finishedAt ?? b.updatedAt).localeCompare(a.finishedAt ?? a.updatedAt));
  return html`<form class="ask cmd joined" method="post" action="/api/commands">${commandFields([{ cmd: "tell-factory" }], "/")}<textarea class="oneline" name="text" required rows="1" placeholder="New request, or more for an active one: tell the factory… (e.g. “burn down dom/base/test”, or “Lando was down this morning, re-push what failed”)"></textarea><button class="btn">Send</button></form>

  ${renderOnTry(requests, ctx.landoUrl)}

  ${queued.length ? html`<h2>Queued requests <span class="count">${queued.length}</span></h2>
  <div class="simple" id="section-queued">${queued.map(
    (r) =>
      html`<div class="row" data-request="${r.id}" data-section="queued"><span class="grow"><b>${requestName(r)}</b> <span class="sub">· ${r.kind === "unrouted" ? "not routed yet, " : ""}waits for an agent slot</span></span><form class="inline cmd" method="post" action="/api/commands">${commandFields(
        [{ cmd: "start-now", request: r.id }],
        "/",
      )}<button class="btn small">Start now</button></form></div>`,
  )}</div>` : null}

  <h2>Active requests <span class="count">${active.length}</span></h2>
  <div id="section-active">${active.map((r) => renderRequest(r, ctx))}</div>

  ${finished.length ? html`<h2>Finished requests <span class="count">${finished.length}</span></h2>
  <div id="section-finished">${finishedRequests(finished.filter((r) => r.kind !== "unrouted"), ctx)}</div>
  ${finished.some((r) => r.kind === "unrouted") ? html`<div class="simple">${finished.filter((r) => r.kind === "unrouted").map(
    (r) =>
      html`<div class="row" data-request="${r.id}" data-section="finished"><span class="grow"><b>${requestName(r)}</b> <span class="sub">· ${routeOutcome(r)}</span></span>${requestCost(r) > 0 ? html`<a class="cost" href="${profileUrl(ctx, r.id)}" target="_blank" rel="noopener" title="What its agents cost: its profile">${formatCost(requestCost(r))}</a>` : null}</div>`,
  )}</div>` : null}` : null}`;
}

// The last five finished, and any finished in the last day; the others under "+n more", unfolded with one of them open.
function finishedRequests(finished: RequestState[], ctx: RenderContext): Html {
  const recent = (r: RequestState) => ctx.now - Date.parse(r.finishedAt ?? r.updatedAt) < 24 * 3600 * 1000;
  const shown = finished.filter((r, i) => i < FINISHED_SHOWN || recent(r));
  const rest = finished.filter((r) => !shown.includes(r));
  const row = (r: RequestState) => renderRequest(r, ctx, ctx.open?.includes(r.id));
  return html`${shown.map(row)}${
    rest.length ? html`<details class="fold rest" id="finished-rest"${rest.some((r) => ctx.open?.includes(r.id)) ? html` open` : null}><summary>+${rest.length} more</summary>${rest.map(row)}</details>` : null
  }`;
}
const FINISHED_SHOWN = 5;

// Its own box, refreshed on every change: a request's refresh redraws only that request.
export function renderOnTry(requests: RequestState[], landoUrl?: RenderContext["landoUrl"]): Html {
  return html`<div id="on-try">${renderRecentPushes(requests, landoUrl)}</div>`;
}

// The pushes still running, one line each: what's on try right now, and which request it's for. Those Lando took and
// hasn't landed on try yet too, linked to Treeherder by Lando's id.
export function renderRecentPushes(requests: RequestState[], landoUrl?: RenderContext["landoUrl"]): Html | null {
  // Not a try-push request's own push (yours, read, never watched), nor those of a finished request: no result comes.
  const pushes = requests.filter((r) => r.step !== "done").flatMap((r) =>
    Object.values(r.pushes)
      .filter((p) => p.result === undefined && p.id !== "initial" && p.declined === undefined)
      .map((p) => {
        const job = Object.values(r.jobs).findLast((j) => j.purpose?.push === p.id && j.purpose.what === "push");
        return { r, p, lando: !p.rev && job && (job.endedAt === undefined || job.exitCode === 0) ? landoUrl?.(job) : undefined };
      })
      .filter(({ p, lando }) => p.rev || lando)
      .reverse(),
  );
  if (!pushes.length) {
    return null;
  }
  return html`<h2>On try now</h2>
  <div class="simple" id="recent-pushes">${pushes.map(
    ({ r, p, lando }) =>
      html`<div class="row tryrow">${
        p.rev
          ? html`<a class="mono" href="${pushUrl(p)}" target="_blank" rel="noopener">${p.rev.slice(0, 12)}</a><span class="res ${pushResultClass(p)}">${pushStatus(p)}</span>`
          : html`<a class="mono" href="${lando}" target="_blank" rel="noopener" title="Submitted: Treeherder by Lando's id">Lando</a><span class="res run">waiting for Lando to land it</span>`
      }<a class="grow ellipsis" href="${requestUrl(r.id)}#push-${p.id}" title="${p.purpose}">${requestName(r).replace(/^Flakiness burndown: /, "")}: ${p.purpose}</a></div>`,
  )}</div>`;
}
