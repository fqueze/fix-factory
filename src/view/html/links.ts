// Links of the page: to the factory's pages, Bugzilla, Phabricator, Treeherder, tests.firefox.dev.
import { html, join, type Html } from "./html.ts";
import type { ItemId, RequestId } from "../../types.ts";

export const PHABRICATOR = "https://phabricator.services.mozilla.com";
export const BUGZILLA = "https://bugzilla.mozilla.org";
export const TREEHERDER = "https://treeherder.mozilla.org/jobs?repo=try&revision=";

// A job's files and what's made of them, served by the server.
export function jobUrl(request: RequestId, job: string, what: "activity" | "transcript" | "profile" | "log" | `mach-profile-${number}`): string {
  return `/api/requests/${encodeURIComponent(request)}/jobs/${encodeURIComponent(job)}/${what}`;
}

// The patch in stack-viewer, where comments go back to its author.
export function patchViewLink(request: string, patch: string, label = "review"): Html {
  return html`<a href="/requests/${encodeURIComponent(request)}/patches/${encodeURIComponent(patch)}/view" target="_blank" rel="noopener" title="Opens the patch in stack-viewer; your comments there go to its author">${label}</a>`;
}

export function requestUrl(id: string): string {
  return `/requests/${encodeURIComponent(id)}`;
}

// The request's profile, or only one group's track.
export function profileUrl(ctx: { profilerOrigin: string; baseUrl: string }, id: string, item?: string): string {
  const url = `${ctx.baseUrl}/api/requests/${encodeURIComponent(id)}/profile${item === undefined ? "" : `?item=${encodeURIComponent(item)}`}`;
  return `${ctx.profilerOrigin}/from-url/${encodeURIComponent(url)}?thread=0`;
}

export function phabUrl(revision: number, inline?: number): string {
  return `${PHABRICATOR}/D${revision}${inline === undefined ? "" : `#inline-${inline}`}`;
}

export function bugUrl(bug: number): string {
  return `${BUGZILLA}/show_bug.cgi?id=${bug}`;
}

// Bug numbers, revisions and the given tests (by full path or file name) of a text, as links.
// A file an agent wrote, named by its path in its item's notes or its worktree's artifacts (notes/x.md).
export const AGENT_PATH = /^(?:notes|artifacts)\/[\w.\/-]+\.(?:md|txt|diff|patch|json|log)$/;
export type FileLink = (rel: string) => string;

// Such a file of an item's, rendered by the factory (md-viewer, diff-viewer).
export function itemFileLink(request: RequestId, item: ItemId): FileLink {
  return (rel) => `/requests/${encodeURIComponent(request)}/items/${encodeURIComponent(item)}/file?path=${encodeURIComponent(rel)}`;
}

export function linkify(text: string, tests: string[] = [], file?: FileLink): Html {
  const byName = new Map(tests.flatMap((t) => [[t, t], [t.slice(t.lastIndexOf("/") + 1), t]]));
  const names = [...byName.keys()].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const paths = file ? `|\\b(?<path>(?:notes|artifacts)\\/[\\w.\\/-]+\\.(?:md|txt|diff|patch|json|log))\\b` : "";
  const re = new RegExp(`\\b([Bb]ug (\\d{5,8}))\\b|\\b(D(\\d{5,7}))\\b${names.length ? `|(?<test>${names.join("|")})` : ""}${paths}`, "g");
  const parts: Html[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    parts.push(html`${text.slice(last, m.index)}`);
    const href = m[1] ? `${BUGZILLA}/show_bug.cgi?id=${m[2]}` : m[3] ? `${PHABRICATOR}/${m[3]}` : m.groups?.path ? file!(m.groups.path) : `https://tests.firefox.dev/test.html?test=${encodeURIComponent(byName.get(m.groups!.test)!)}`;
    parts.push(html`<a href="${href}" target="_blank" rel="noopener">${m[0]}</a>`);
    last = m.index + m[0].length;
  }
  parts.push(html`${text.slice(last)}`);
  return join(parts, "");
}

// A request's text as you wrote it: its URLs, bugs and revisions linked, and its paths in the tree, a folder to its
// tests' dashboard on tests.firefox.dev, a test to its own (other files, manifests and absolute paths stay text).
export function linkRequestText(text: string): Html {
  // A revision linked is one a try push is named by: after "push" or "revision", or alone (a config's signalPush).
  const re = /\bhttps?:\/\/[^\s<>"]+[^\s<>".,;:!?)']|\b[Bb]ug (\d{5,8})\b|\bD(\d{5,7})\b|(?<![\w/.:-])((?:[a-z][\w-]*\/)+[\w-]+(?:\/|\.[a-z]+)?)(?![\w/])|(?:(?<=\b(?:push|revision) )|^)([0-9a-f]{12,40})\b/g;
  const parts: Html[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const path = m[3];
    const href = m[1] ? `${BUGZILLA}/show_bug.cgi?id=${m[1]}` : m[2] ? `${PHABRICATOR}/D${m[2]}` : m[4] ? `${TREEHERDER}${m[4]}` : path === undefined ? m[0] : /\.[a-z]+$/.test(path) ? (/\.(js|mjs|html|xhtml|htm|xul|svg)$/.test(path) ? `https://tests.firefox.dev/test.html?test=${encodeURIComponent(path)}` : undefined) : `https://tests.firefox.dev/tests.html?path=${encodeURIComponent(path.replace(/\/$/, ""))}`;
    if (href === undefined) continue;
    parts.push(html`${text.slice(last, m.index)}`, html`<a href="${href}" target="_blank" rel="noopener">${m[0]}</a>`);
    last = m.index + m[0].length;
  }
  parts.push(html`${text.slice(last)}`);
  return join(parts, "");
}
