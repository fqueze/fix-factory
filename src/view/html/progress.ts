// Progress as the page draws it: a bar with one segment per bucket, the counts in words, an item's sentence.
import { html, join, type Html } from "./html.ts";
import { formatDuration } from "./format.ts";
import { requestUrl } from "./links.ts";
import type { Bucket, ItemStatus, Progress } from "../model/progress.ts";

const BUCKETS: Bucket[] = ["needs you", "working", "waiting for try", "landable", "submitted", "to review", "ready", "pending", "landed", "handed over", "closed"];

// The bar fills from the left with what's done, then what's ready, what waits on try, needs you, runs and waits, and
// last, grey, what was handed over; closed items aren't progress.
const BAR: Bucket[] = ["landed", "landable", "submitted", "ready", "to review", "waiting for try", "needs you", "working", "pending", "handed over"];

// A bar with one segment per bucket, then "2 need you · 1 working · 3 ready · 4 pending · 5 closed".
// Closed items aren't progress: never counted. Handed over ones only on a request's line (withHandedOver).
// needsYouApart: its "needs you" said by needsYouLine, elsewhere (a folded request's second line), not with the others.
// lists: what a count shows on hover (the header's: its links to the rows).
export function progressLine(p: Progress, submitted = "", withHandedOver = true, needsYou = "", needsYouApart = false, lists: Partial<Record<Bucket, Html[]>> = {}): Html {
  const shown = BUCKETS.filter((b) => p[b] > 0 && b !== "closed" && (withHandedOver || b !== "handed over"));
  if (!shown.length) {
    return html`<span class="sub">nothing to work on yet</span>`;
  }
  // The bar says what its parts are when pointed at, in their order: as a request's top edge, it has no words next to it.
  const bar = BAR.filter((b) => p[b] > 0 && (withHandedOver || b !== "handed over"));
  return html`<span class="pbar" title="${bar.map((b) => bucketWords(p, b, submitted)).join(" · ")}">${bar.map((b) => html`<span class="${bucketClass(b)}" style="flex-grow:${p[b]}"></span>`)}</span>${join(
    shown
      .filter((b) => !(needsYouApart && b === "needs you"))
      .map((b) =>
        lists[b]?.length
          ? html`<span class="${bucketClass(b)} running" tabindex="0">${bucketWords(p, b, submitted, needsYou)}<span class="running-list">${lists[b]}</span></span>`
          : html`<span class="${bucketClass(b)}">${bucketWords(p, b, submitted, needsYou)}</span>`,
      ),
    " · ",
  )}`;
}

export function needsYouLine(p: Progress, needsYou = ""): Html | null {
  return p["needs you"] > 0 ? html`<span class="needs-you">${bucketWords(p, "needs you", "", needsYou)}</span>` : null;
}

const bucketClass = (b: Bucket) => b.replaceAll(" ", "-");

// Submitted patches all in one state on Phabricator are named by it: "2 waiting for review".
function bucketWords(p: Progress, b: Bucket, submitted: string, needsYou = ""): string {
  return `${p[b]} ${b === "needs you" && p[b] === 1 ? "needs you" : b === "needs you" ? "need you" : b === "submitted" && submitted && !submitted.includes(",") ? submitted : b}${b === "submitted" && submitted && submitted.includes(",") ? `: ${submitted}` : b === "needs you" && needsYou ? `: ${needsYou}` : ""}`;
}

// A running duration; client.js keeps it ticking between updates.
export function since(t: string, now: number): Html {
  return html`<span data-since="${t}">${formatDuration(now - Date.parse(t))}</span>`;
}

// An item's sentence, without what it adds (detail).
export function statusText(s: ItemStatus, now: number): Html {
  if (s.movedTo !== undefined) return html`moved to <a href="${requestUrl(s.movedTo)}">${s.movedTo}</a>`;
  if (s.since !== undefined) return html`<span class="working">${s.text} · ${since(s.since, now)}</span>`;
  return html`${s.text}`;
}
