// A request's line in the overview: its name, its progress and what its own jobs do, what needs you, its cost. Each
// a part of its own, keyed "<class>:<request>" (data-view): its ⋯ menu and ⚑s, between them, are the server's still.
import { html, type Html } from "./html.ts";
import { formatCost } from "./format.ts";
import { bugUrl, linkRequestText, profileUrl } from "./links.ts";
import { needsYouLine, progressLine } from "./progress.ts";
import type { ViewEnv } from "./env.ts";
import type { RequestSummary } from "../model/summary.ts";

export function summaryParts(s: RequestSummary, env: ViewEnv): Record<string, Html> {
  const key = (part: string) => `${part}:${s.id}`;
  return {
    [key("rname")]: html`<span class="rname" data-view="${key("rname")}">${s.metaBug ? html`<a class="bug" href="${bugUrl(s.metaBug.bug)}" target="_blank" rel="noopener">Bug ${s.metaBug.bug}</a> ${s.metaBug.summary}` : s.name}</span>`,
    [key("rsum")]: html`<span class="rsum" data-view="${key("rsum")}"><span class="rprog">${progressLine(s.progress, s.submitted, true, "", true)}</span>${s.summary ? ` · ${s.summary}` : null}</span>`,
    [key("rline")]: html`<span class="rline" data-view="${key("rline")}">${needsYouLine(s.progress, s.needsYou)}${s.prompt !== undefined ? html`<span class="rprompt" title="${s.prompt}">${linkRequestText(s.prompt.trim().split("\n")[0])}</span>` : null}</span>`,
    [key("rright")]: html`<span class="rright" data-view="${key("rright")}">${s.cost > 0 ? html`<a class="cost hide-sm" href="${profileUrl(env, s.id)}" target="_blank" rel="noopener" title="What the agents of this request cost so far: its profile">${formatCost(s.cost)}</a>` : null}</span>`,
  };
}
