// The page's buttons and boxes that send a command, from what they act on alone.
import { html, type Html } from "./html.ts";
import { commandFields } from "./forms.ts";

export function commandButton(request: string, c: object, label: string, back: string, primary = false, title?: string): Html {
  return html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ ...c, request }], back)}<button class="btn small${primary ? " primary" : ""}"${title ? html` title="${title}"` : null}>${label}</button></form>`;
}

// Close: the factory stops working on the group, deleting nothing (its row stays, closed; Reopen brings it back).
export function handBackButton(request: string, item: string, back: string): Html {
  return html`<form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "hand-back", request, item }], back)}<button class="btn small" title="The factory stops working on this item. Nothing is deleted: its notes and branch stay, and Reopen brings it back">Close</button></form>`;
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

// What you say on a patch's row: a comment on its fix, listed under Your comments with its answer.
export function commentFixBox(request: string, patch: string, back: string): Html {
  return html`<form class="inline cmd joined" method="post" action="/api/commands">${commandFields([{ cmd: "comment-fix", request, patch }], back)}<textarea class="oneline" name="text" required rows="1" placeholder="Tell its author what to do…"></textarea><button class="btn small" title="Resumes its author's session with your message; its patch then goes through lint and critical review again">Send</button></form>`;
}

// One box for both answers to a bug draft: a number sets the bug, anything else
// is a comment for revise-bug-draft.md.
// before: what goes before its input (the meta bug's ⧉).
export function bugBox(request: string, patch: string, back: string, cls = "inline", before?: Html): Html {
  return html`<form class="${cls} cmd" method="post" action="/api/commands">${commandFields([{ cmd: "set-bug", request, patch }], back)}${before ?? null}<input type="text" name="bugOrText" required placeholder="${
    patch === "meta" ? "Paste the meta bug number, or comment on the draft" : "Paste the bug number, or comment on the draft"
  }"><button class="btn small">Send</button></form>`;
}

// Copies the value or text of the element with this id (see client.js).
// prefix: put before the text copied.
export function copyButton(id: string, label: string, primary = false, prefix?: string): Html {
  return html`<button type="button" class="btn small${primary ? " primary" : ""}" data-copy="${id}"${prefix ? html` data-copy-prefix="${prefix}"` : null}>${label}</button>`;
}

// A fold's contents not rendered yet: filled when it opens (client.js; from the request's model when page.ts has it).
export function lazyBox(request: string, fold: string): Html {
  return html`<div class="lazy" data-src="/fragments/requests/${encodeURIComponent(request)}/folds/${encodeURIComponent(fold)}"></div>`;
}
