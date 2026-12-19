// The review pages' and agent files' script (src/server/review.html): reads the page's data, the URL's own path under
// /api (docs/API.md), renders it with md-viewer's renderers (review.ts) and puts it in place of the shell. A
// commit's page is in place before its load event, scripts and all, as md-viewer's stack page expects of its frames:
// its data is read synchronously, md-viewer's modules being imported before this runs. The other pages' data is asked
// for by the shell while the modules load.
import { assetText, buildCommitPage, buildStackShell } from "md-viewer/api.js";
import { renderMarkdown } from "md-viewer/render.js";
import { buildDiffPage } from "md-viewer/diff-page.js";
import { AGENT_FILE_CSP, agentFileHtml, commitPageHtml, stackPageHtml, type MdViewer } from "./review.ts";
import type { ReviewCommit, ReviewStack } from "../../server/stack-review.ts";
import type { AgentFileModel } from "../../server/agent-files.ts";

const mdv: MdViewer = { buildStackShell, buildCommitPage, renderMarkdown, buildDiffPage, assetText };

const COMMIT = /^\/requests\/[^/]+\/review\/[0-9a-f]{40}$/;

function readSync<T>(url: string): T {
  const xhr = new XMLHttpRequest();
  xhr.open("GET", url, false);
  xhr.setRequestHeader("Accept", "application/json");
  xhr.send();
  const body = JSON.parse(xhr.responseText) as T & { error?: string };
  if (xhr.status !== 200) throw new Error(body.error ?? xhr.statusText);
  return body;
}

// The rendered page in place of the shell: its scripts run in order, as the parser would have run them.
function replaceDocument(html: string): void {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const scripts = [...doc.querySelectorAll("script")];
  for (const a of [...document.documentElement.attributes]) document.documentElement.removeAttribute(a.name);
  for (const a of [...doc.documentElement.attributes]) document.documentElement.setAttribute(a.name, a.value);
  document.documentElement.replaceChildren(document.adoptNode(doc.head), document.adoptNode(doc.body));
  for (const s of scripts) {
    if (s.type && s.type !== "text/javascript" && s.type !== "module") continue;
    const live = document.createElement("script");
    for (const a of [...s.attributes]) live.setAttribute(a.name, a.value);
    if (!s.src) live.src = URL.createObjectURL(new Blob([s.textContent ?? ""], { type: "text/javascript" }));
    live.async = false;
    s.replaceWith(live);
  }
}

function failed(e: unknown): void {
  document.title = "Fix factory";
  const pre = document.createElement("pre");
  pre.textContent = e instanceof Error ? e.message : String(e);
  document.body.replaceChildren(pre);
}

// md-viewer's stack page fetches its commits' pages as text, ahead of showing them: rendered here.
function renderCommitPages(): void {
  const fetched = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.origin !== location.origin || !COMMIT.test(url.pathname)) return fetched(input, init);
    return fetched(`/api${url.pathname}${url.search}`, { headers: { Accept: "application/json" } })
      .then(async (r) => {
        const body = (await r.json()) as ReviewCommit & { error?: string };
        if (!r.ok) throw new Error(body.error ?? r.statusText);
        return commitPageHtml(mdv, body);
      })
      .then((html) => new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } }));
  };
}

// An agent's file, in a sandboxed frame filling the page: it can hold the agent's raw HTML.
function showSandboxed(html: string): void {
  const doc = new DOMParser().parseFromString(html, "text/html");
  document.title = doc.title;
  const meta = doc.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = AGENT_FILE_CSP;
  doc.head.prepend(meta);
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts allow-popups allow-popups-to-escape-sandbox");
  frame.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0";
  frame.srcdoc = `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
  document.body.style.margin = "0";
  document.body.replaceChildren(frame);
}

// The page's data, asked for by the shell (review.html) as it loaded.
const data = (window as unknown as { ffData: Promise<unknown> }).ffData;
try {
  if (COMMIT.test(location.pathname)) {
    commitPageHtml(mdv, readSync<ReviewCommit>(`/api${location.pathname}${location.search}`)).then(replaceDocument, failed);
  } else if (/\/items\/[^/]+\/files?(\/|$)/.test(location.pathname)) {
    data.then((m) => agentFileHtml(mdv, m as AgentFileModel)).then(showSandboxed, failed);
  } else {
    renderCommitPages();
    data.then((m) => stackPageHtml(mdv, m as ReviewStack)).then(replaceDocument, failed);
  }
} catch (e) {
  failed(e);
}
