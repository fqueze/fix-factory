// A request's try pushes, a row each, rendered from its model (model/pushes.ts): its purpose and tasks, while it waits
// for you Approve and Decline, then where it stands; opened, what html/pushes.ts renders.
import { html, type Html } from "./html.ts";
import { plural } from "./format.ts";
import { commandFields } from "./forms.ts";
import { requestUrl } from "./links.ts";
import { since } from "./progress.ts";
import { row } from "./row.ts";
import { pushBody, needsPushExtras } from "./pushes.ts";
import type { BodyEnv } from "./bodies.ts";
import type { Approve, PushBody, PushExtras, PushList, PushRow, PushState } from "../model/pushes.ts";

export interface Pushes {
  rows: Record<string, PushRow>;
  bodies: Record<string, PushBody>;
}

// One button for these pushes; their commands and tasks are on their rows.
export function approveForm(request: string, a: Approve, back: string): Html {
  return html`<form class="inline cmd" method="post" action="/api/commands">${commandFields(
    a.pushes.map((push) => ({ cmd: "approve-push", request, push })),
    back,
  )}<button class="btn small primary"${a.unfixed ? html` title="${a.unfixed}"` : null}>${a.label}</button></form>`;
}

// Removes it, and nothing else happens.
function discardButton(request: string, push: string): Html {
  return html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "decline-push", request, push, text: "discarded" }], requestUrl(request))}<button class="btn small icon" title="Discard this push: it won't be made, and nothing else happens" aria-label="Discard">🗑</button></form>`;
}

function state(s: PushState, now: number): Html {
  switch (s.t) {
    case "text":
      return html`${s.text}`;
    case "waiting":
      return html`waiting for your approval${s.rebuild ? html` · each job run ${s.rebuild} times` : null}${s.purpose ? html`<div class="sub">${s.purpose}</div>` : null}`;
    case "approved": {
      if (!s.hold || now >= s.hold.until) return html`approved`;
      const hm = (t: number) => new Date(t).toISOString().slice(11, 16);
      return html`approved, pushed at ${hm(s.hold.until)} UTC at the latest: you copied the moz-phab submit command at ${hm(s.hold.copied)}, and until every patch has its revision moz-phab may still be rewriting the stack's branch`;
    }
    case "pushing":
      return s.lando ? html`submitted, waiting for Lando to land it (${since(s.since, now)}) · <a href="${s.lando}" target="_blank" rel="noopener">Treeherder ↗</a>` : html`approved, pushing for ${since(s.since, now)}`;
    case "pushed":
      return s.lando ? html`submitted, waiting for Lando to land it · <a href="${s.lando}" target="_blank" rel="noopener">Treeherder ↗</a>` : html`pushed, waiting for its revision`;
  }
}

// extras: what its fold reads when it opens, read when the fold is rendered open.
export function pushRow(request: string, m: PushRow, body: PushBody, env: BodyEnv, extras: (push: string) => PushExtras): Html {
  const tasks = `/api/requests/${encodeURIComponent(request)}/pushes/${encodeURIComponent(m.id)}/tasks`;
  return row({
    request,
    anchor: html`id="push-${m.id}" data-push="${m.id}"${m.tasks === undefined ? null : html` data-tasks="${tasks}"`}`,
    fold: `push-${m.id}`,
    cls: m.cls,
    tip: m.tip,
    // What it's for in a few words; its planner's full purpose in its title and body.
    name: html`${m.name}: ${m.title}`,
    title: m.purpose,
    end: html`${m.tasks === undefined ? null : html`<span>${plural(m.tasks, "task")}</span><a class="btn small" href="/requests/${encodeURIComponent(request)}/pushes/${encodeURIComponent(m.id)}/view" target="_blank" rel="noopener" title="The commits it carries, in stack-viewer">View stack ↗</a>`}${
      m.rev ? html`<a class="mono" href="${m.url!}" target="_blank" rel="noopener">${m.rev.slice(0, 12)}</a>` : null
    }${m.approve ? html`${approveForm(request, m.approve, requestUrl(request))}${discardButton(request, m.id)}` : null}${
      m.revisable ? html`<button type="button" class="btn small" data-revise title="Tell the agent that planned it what to change">Revise…</button>` : null
    }`,
    state: state(m.state, env.now),
    trust: m.revised ? html`${m.revised.yours ? "revised after you said" : "revised after"} <span class="said">“${m.revised.said.join("”, “")}”</span>${m.revised.planner ? html` · <b>its planner:</b> ${m.revised.planner}` : null}` : null,
    warn: m.warn ? html`⚠ ${m.warn}` : null,
    // While it waits for you, what it would run is in sight once opened, without a fetch; once made, what came of it.
    ...(body.waiting ? {} : { lazy: env.lazy }),
    body: () => pushBody(request, body, needsPushExtras(body) ? extras(m.id) : { diffs: {} }, env),
  });
}

// The pushes waiting for you, then those running, then the latest finished ones, the others a click away; after them
// all, those declined or withdrawn, folded, a line each until hovered.
const FINISHED_SHOWN = 5;
export function pushRows(request: string, list: PushList, p: Pushes, env: BodyEnv, extras: (push: string) => PushExtras): Html | null {
  const one = (id: string) => pushRow(request, p.rows[id], p.bodies[id], env, extras);
  const shown = [...list.active, ...list.finished.slice(0, FINISHED_SHOWN)];
  const rest = list.finished.slice(FINISHED_SHOWN);
  const gone = list.declined.length
    ? html`<details class="fold declined" data-fold="declined-pushes"><summary>${list.declined.length} declined or withdrawn</summary>${env.lazy("declined-pushes", () => declinedPushes(request, list, p, env, extras))}</details>`
    : null;
  if (!shown.length && !gone) return null;
  return html`${shown.length ? html`<div class="rows">${shown.map(one)}</div>` : null}${
    rest.length ? html`<details class="fold rest" data-fold="finished-rest"><summary>+${rest.length} more</summary>${env.lazy("finished-rest", () => finishedRest(request, list, p, env, extras))}${gone}</details>` : gone
  }`;
}

export function declinedPushes(request: string, list: PushList, p: Pushes, env: BodyEnv, extras: (push: string) => PushExtras): Html {
  return html`<div class="rows compact-rows">${list.declined.map((id) => pushRow(request, p.rows[id], p.bodies[id], env, extras))}</div>`;
}

export function finishedRest(request: string, list: PushList, p: Pushes, env: BodyEnv, extras: (push: string) => PushExtras): Html {
  return html`<div class="rows">${list.finished.slice(FINISHED_SHOWN).map((id) => pushRow(request, p.rows[id], p.bodies[id], env, extras))}</div>`;
}
