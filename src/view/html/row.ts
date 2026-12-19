// A row of a request's page: a work item, a patch, a try push, a finding. One line (its icon, name, buttons, where it
// stands); opened, the rest under it.
import { html, raw, type Html } from "./html.ts";
import { part } from "./parts.ts";

export interface Row {
  request?: string; // its request's id, for its key
  anchor: Html; // its id and data- attributes
  fold: string;
  cls: string;
  tip: string; // what its icon means
  noIcon?: boolean; // a fix's line after its first: the fix's icon is on its first
  name: Html;
  title: string;
  end: Html | null;
  state: Html;
  trust?: Html | null; // the evidence and reproduction behind it, once opened
  flag?: Html | null; // what it waits for you to do on Phabricator, with its buttons, on a line of its own
  warn?: Html | null; // what you should know before answering, under its state
  ask?: Html; // what an item needing you asks, with its buttons: in sight without opening the row
  under?: Html | null; // opened, right under its name: a patch's bug to file
  body: Html | (() => Html); // a function: rendered once opened (lazy)
  lazy?: (fold: string, content: () => Html) => Html;
  you?: boolean; // waiting for you: the whole row stands out
  bucket?: string; // its color on its left edge, as in the progress bar
  // Rendered from the request's model (src/view/html/rows.ts): its icon, its state line, in place of cls and state.
  icon?: Html;
  stateLine?: Html;
}

// Opened, the box under its name comes first in the body (clicking in it mustn't fold the row), styled as hanging
// from its label; its state and trust lines then move under the box.
// Keyed "row:<request>:<fold>", on its outermost element (a part of its own: page.ts morphs it only when it changed).
export function row(x: Row): Html {
  const lines = html`${x.stateLine ?? html`<span class="state">${x.state}</span>`}${x.flag ? html`<span class="rowflag">${x.flag}</span>` : null}${x.trust ? html`<span class="trust">${x.trust}</span>` : null}`;
  const d = html`<details class="row${x.you ? " you" : null}${x.bucket ? ` b-${x.bucket.replaceAll(" ", "-")}` : null}" ${x.anchor} data-fold="${x.fold}"${x.request === undefined || x.ask ? null : html` data-view="row:${x.request}:${x.fold}"`}><summary>${x.noIcon ? html`<span></span>` : (x.icon ?? html`<span class="st ${x.cls}" title="${x.tip}"></span>`)}<span class="name" title="${x.title}">${x.name}</span><span class="end">${x.end}</span>${lines}${
    x.warn ? html`<span class="warn">${x.warn}</span>` : null
  }</summary>${x.under ? html`<div class="under">${x.under}<div class="lines">${raw(lines.value.replace(/ id="patch-[^"]*"| data-view="[^"]*"/g, ""))}</div></div>` : null}<div class="rowbody">${
    typeof x.body === "function" ? (x.lazy ? x.lazy(x.fold, x.body) : x.body()) : x.body
  }</div></details>`;
  const out = x.ask ? html`<div class="asks"${x.request === undefined ? null : html` data-view="row:${x.request}:${x.fold}"`}>${d}<div class="ask-you">${x.ask}</div></div>` : d;
  return x.request === undefined ? out : part(`row:${x.request}:${x.fold}`, out);
}
