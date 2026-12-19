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

// Commits' data, by their page's path and query, asked for once: the one a stack page opens on as soon as the page
// knows it, for its frame to find here (ffCommitData) rather than ask the server once its own script loaded.
const commitData = new Map<string, { data?: ReviewCommit; promise: Promise<ReviewCommit> }>();
function askCommit(page: string): Promise<ReviewCommit> {
  let x = commitData.get(page);
  if (!x) {
    const entry: { data?: ReviewCommit; promise: Promise<ReviewCommit> } = {
      promise: fetch(`/api${page}`, { headers: { Accept: "application/json" } }).then(async (r) => {
        const body = (await r.json()) as ReviewCommit & { error?: string };
        if (!r.ok) throw new Error(body.error ?? r.statusText);
        return (entry.data = body);
      }),
    };
    // Failed: asked again by whoever needs it.
    entry.promise.catch(() => commitData.delete(page));
    commitData.set(page, (x = entry));
  }
  return x.promise;
}
(window as unknown as { ffCommitData: (page: string) => ReviewCommit | undefined }).ffCommitData = (page) => commitData.get(page)?.data;

// The commit md-viewer's stack page opens on (stack.js's fromHash): the address's, else the annotations', else the first.
function openingPage(m: ReviewStack): string | undefined {
  const n = Number.parseInt(location.hash.slice(1), 10);
  const open = m.annotations?.open;
  const i = n >= 1 && n <= m.pages.length ? n - 1 : open ? Math.max(0, m.pages.findIndex((p) => p.includes(`/review/${open}`))) : 0;
  return m.pages[i];
}

// The pages md-viewer's stack page fetches ahead (all of them, at once), read and rendered a few at a time, the one you
// click first: a large stack's take a second, which the page you opened shouldn't wait behind.
const AHEAD_AT_ONCE = 4;
const ahead: { page: string; run: () => Promise<unknown> }[] = [];
let aheadRunning = 0;
function renderAhead(page: string, work: () => Promise<string>): Promise<string> {
  return new Promise((ok, fail) => {
    ahead.push({ page, run: () => work().then(ok, fail) });
    runAhead();
  });
}
function runAhead(): void {
  while (aheadRunning < AHEAD_AT_ONCE && ahead.length) {
    aheadRunning++;
    void ahead
      .shift()!
      .run()
      .finally(() => {
        aheadRunning--;
        // A task of its own each: what the browser has to do comes in between.
        setTimeout(runAhead, 0);
      });
  }
}
function wantedFirst(page: string): void {
  const i = ahead.findIndex((x) => x.page === page);
  if (i > 0) ahead.unshift(...ahead.splice(i, 1));
}

// md-viewer's stack page fetches its commits' pages as text, ahead of showing them: rendered here.
function renderCommitPages(pages: string[]): void {
  const fetched = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.origin !== location.origin || !COMMIT.test(url.pathname)) return fetched(input, init);
    const page = `${url.pathname}${url.search}`;
    return renderAhead(page, () => askCommit(page).then((body) => commitPageHtml(mdv, body))).then((html) => new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } }));
  };
  // A commit of the list clicked: its page first.
  document.addEventListener(
    "click",
    (e) => {
      const entry = (e.target as Element | null)?.closest?.(".sv-entry") as HTMLElement | null;
      const page = entry && pages[Number(entry.dataset.index)];
      if (page) wantedFirst(new URL(page, location.href).pathname + new URL(page, location.href).search);
    },
    true,
  );
}

// A commit's data: from the stack page holding its frame when it has it, else read now.
function commitOfPage(): ReviewCommit {
  const page = `${location.pathname}${location.search}`;
  let fromStack: ReviewCommit | undefined;
  try {
    fromStack = parent !== window ? (parent as unknown as { ffCommitData?: (page: string) => ReviewCommit | undefined }).ffCommitData?.(page) : undefined;
  } catch {
    // Not a review page's frame.
  }
  return fromStack ?? readSync<ReviewCommit>(`/api${page}`);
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
    commitPageHtml(mdv, commitOfPage()).then(replaceDocument, failed);
  } else if (/\/items\/[^/]+\/files?(\/|$)/.test(location.pathname)) {
    data.then((m) => agentFileHtml(mdv, m as AgentFileModel)).then(showSandboxed, failed);
  } else {
    data
      .then((m) => {
        renderCommitPages((m as ReviewStack).pages);
        const open = openingPage(m as ReviewStack);
        if (open) askCommit(open).catch(() => {});
        return stackPageHtml(mdv, m as ReviewStack);
      })
      .then(replaceDocument, failed);
  }
} catch (e) {
  failed(e);
}
