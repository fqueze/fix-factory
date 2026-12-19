// The feedback page rendered from its model (model/feedback.ts): a tab per target, the target's points newest first,
// and its list to copy as Markdown.
import { html, type Html } from "./html.ts";
import { md } from "./md.ts";
import { requestUrl } from "./links.ts";
import type { FeedbackModel } from "../model/feedback.ts";

const TARGETS = ["factory", "inputs", "fx-tests", "profiler-cli", "searchfox-cli"] as const;

export function feedbackHeader(m: FeedbackModel): Html {
  return html`<div class="hwrap">
  <h1><a href="/">🏭 Fix factory</a> · Agents' feedback</h1>
  <nav class="fbtabs">${TARGETS.map((t) => html`<a href="/feedback?target=${t}" class="${t === m.target ? "current" : ""}">${t} <b>${m.counts[t]}</b></a>`)}</nav>
</div>`;
}

export function feedbackMain(m: FeedbackModel): Html {
  return html`
<div class="fbcopy"><textarea hidden id="fb-markdown">${m.markdown}</textarea><button type="button" class="btn small" id="fb-copy">Copy as Markdown</button></div>
<ul class="fblist">${m.entries.map(
    (e) =>
      html`<li class="fb"><div class="sub">${e.at.slice(0, 16).replace("T", " ")} · ${e.request ? html`<a href="${requestUrl(e.request.id)}">${e.request.name}</a>` : "unknown request"}${e.jobName ? html` · ${e.jobName}${e.item ? ` (${e.item})` : ""}` : null} · <code>${e.job}</code>${e.times > 1 ? html` · in ${e.times} of its reports` : null}</div>${md(e.text)}</li>`,
  )}</ul>
`;
}
