// What a work item's or patch's row says of where it stands, rendered from its model: its icon, keyed
// "st:<request>:<fold>", its state line, "state:<request>:<fold>", and a fix's patch lines, "pstate:<request>:<patch>".
// The rest of a row (its name, buttons, ⚑s, body) is request.ts's and bodies.ts's.
import { html, join, type Html } from "./html.ts";
import { formatDate } from "./format.ts";
import { linkify } from "./links.ts";
import { statusText } from "./progress.ts";
import type { ItemRef, Rows, RowState, Segment } from "../model/rows.ts";

const REVIEWER_TIPS: Record<string, string> = {
  accepted: "accepted",
  "accepted-prior": "accepted a prior diff",
  pending: "hasn't reviewed it yet",
  required: "is a blocking reviewer and hasn't reviewed it yet",
  blocking: "requested changes",
  "rejected-prior": "requested changes on a prior diff",
  resigned: "resigned",
};

export function rowIcon(request: string, fold: string, row: RowState): Html {
  return html`<span class="st ${row.cls}" title="${row.tip}" data-view="st:${request}:${fold}"></span>`;
}

export function rowState(request: string, fold: string, row: RowState, now: number): Html {
  return html`<span class="state" data-view="state:${request}:${fold}">${segments(row.state, now)}</span>`;
}

export function patchLineState(request: string, patch: string, line: Segment[], now: number): Html {
  return html`<span class="pstate" data-view="pstate:${request}:${patch}">${segments(line, now)}</span>`;
}

export function rowParts(request: string, m: Rows, now: number): Record<string, Html> {
  const parts: Record<string, Html> = {};
  for (const [fold, row] of Object.entries(m.rows)) {
    parts[`st:${request}:${fold}`] = rowIcon(request, fold, row);
    parts[`state:${request}:${fold}`] = rowState(request, fold, row, now);
  }
  for (const [patch, line] of Object.entries(m.lines)) parts[`pstate:${request}:${patch}`] = patchLineState(request, patch, line, now);
  return parts;
}

export function segments(list: Segment[], now: number): Html {
  return join(list.map((s) => segment(s, now)), " · ");
}

function segment(s: Segment, now: number): Html {
  switch (s.t) {
    case "status":
      return html`${statusText(s.status, now)}${s.status.detail ? `: ${s.status.detail}` : null}`;
    case "text": {
      const attrs = html`${s.cls ? html` class="${s.cls}"` : null}${s.title ? html` title="${s.title}"` : null}`;
      return s.tag === "b" ? html`<b${attrs}>${s.text}</b>` : s.cls || s.title ? html`<span${attrs}>${s.text}</span>` : html`${s.text}`;
    }
    case "fixes":
      return html`fixes <b>${groupLinks(s.items[0])}</b>${s.items.length > 1 ? html` and <b>${join(s.items.slice(1).map(groupLinks), ", ")}</b>` : null}`;
    case "for":
      return html`for <b>${groupLinks(s.item)}</b>`;
    case "landable":
      return s.lando !== undefined
        ? html`<a class="lando" href="https://lando.moz.tools/D${s.lando}/" title="Land D${s.lando} (with those under it) in Lando" target="_blank" rel="noopener"><span class="landable">landable</span></a>`
        : html`<span class="landable">landable</span>`;
    case "up to date":
      return html`<span class="sub" title="Phabricator's latest diff of it, ${formatDate(s.since)}, has its code: nothing to resubmit">up to date on Phabricator</span>`;
    case "review":
      return html`${s.what}${s.reviewers.length ? html`: ${join(s.reviewers.map((x) => html`<span class="rv ${x.status}" title="${x.name} ${REVIEWER_TIPS[x.status]}">${x.name}</span>`), " ")}` : null}`;
  }
}

// Test paths are long and share the request's folder: what follows it.
function relativePath(path: string, folder: string | undefined): string {
  return folder && path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path;
}

// "browser_foo.js", "sub/browser_foo.js, browser_bar.js", or the subfolder and test count of a larger item.
export function groupLabel(i: ItemRef): string {
  if (i.task) return i.message;
  if (i.tests.length <= 3) return i.tests.map((t) => relativePath(t, i.folder)).join(", ");
  const folder = i.itemFolder === i.folder ? "" : relativePath(i.itemFolder, i.folder);
  return `${folder ? `${folder}, ` : ""}${i.tests.length} tests`;
}

// Each test linked to its dashboard on tests.firefox.dev (manifests aren't tests).
export function groupLinks(i: ItemRef): Html {
  // An item that isn't a test failure: its title, with the bugs and the tests it names linked.
  if (i.task) return linkify(i.message, i.tests.filter((t) => !/\.(toml|ini)$/.test(t)));
  if (i.tests.length > 3) return html`${groupLabel(i)}`;
  return join(
    i.tests.map((t) =>
      /\.(toml|ini)$/.test(t)
        ? html`${relativePath(t, i.folder)}`
        : html`<a href="https://tests.firefox.dev/test.html?test=${encodeURIComponent(t)}" target="_blank" rel="noopener" title="Its failures on tests.firefox.dev">${relativePath(t, i.folder)}</a>`,
    ),
    ", ",
  );
}
