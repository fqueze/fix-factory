// The review pages (a stack's, a patch's, a push's, a commit's) and an agent's files, rendered in the browser from
// their data (src/server/stack-review.ts, agent-files.ts) with md-viewer's own renderers (served by
// src/server/review-lib.ts), and the factory's part of them: what sends your comments, approvals and bug numbers.
// review-page.ts runs it; this has no Node import, md-viewer's functions passed in.
import type { Annotations } from "../../server/review-annotations.ts";
import type { ReviewCommit, ReviewStack } from "../../server/stack-review.ts";
import type { AgentFileModel } from "../../server/agent-files.ts";
import type { PatchId } from "../../types.ts";

export const SEND_LABEL = "Send comments to the factory";

// The md-viewer functions the pages are rendered with (its lib/api.js, render.js, diff-page.js).
export interface MdViewer {
  buildStackShell(commits: unknown[], opts: { title: string; where: string; annotations: unknown; pageUrl: (i: number) => string; assetUrl: (name: string) => string }): Promise<string>;
  buildCommitPage(patch: { sha: string; label: string; source: string; versions?: unknown }, opts: { annotation: unknown; annotated: boolean; assetUrl: (name: string) => string }): Promise<string>;
  renderMarkdown(source: string, opts: { baseDir: string; linkMode: string; commits: null; docs: null }): { html: string; title?: string | null };
  buildDiffPage(source: string, opts: { title: string }): Promise<string>;
  assetText(name: string): Promise<string>;
}

const assets = (rev: string) => (name: string) => `/review-assets/${rev}/${name}`;

// A stack's page: md-viewer's list of its commits, each one's page fetched when shown, with what sends its comments.
export async function stackPageHtml(mdv: MdViewer, m: ReviewStack): Promise<string> {
  const page = await mdv.buildStackShell(m.commits, { title: m.title, where: m.where, annotations: m.annotations, pageUrl: (i) => m.pages[i], assetUrl: assets(m.assetRev) });
  return m.send ? injectSendButton(page, { ...m.send, ...(m.annotations ? { annotations: m.annotations } : {}) }) : page;
}

// One commit's page, for a stack page's frame.
export async function commitPageHtml(mdv: MdViewer, m: ReviewCommit): Promise<string> {
  const page = await mdv.buildCommitPage({ sha: m.sha, label: m.label, source: m.source, versions: m.versions }, { annotation: m.annotation, annotated: m.annotated, assetUrl: assets(m.assetRev) });
  return m.sendBar ? sendFromReviewBar(page) : page;
}

// An agent's file as md-viewer's standalone page (md-viewer -n) or diff-viewer's (-o).
export async function agentFileHtml(mdv: MdViewer, m: AgentFileModel): Promise<string> {
  if (m.kind === "diff") return mdv.buildDiffPage(m.text, { title: m.title });
  const { html, title } = mdv.renderMarkdown(m.text, { baseDir: m.file.replace(/\/[^/]*$/, "") || "/", linkMode: "file", commits: null, docs: null });
  const base = m.file.replace(/^.*\//, "");
  const css = await mdv.assetText("style.css");
  return markdownPage({ title: !title || title === base ? base : `${title} — ${base}`, body: html, file: m.file, home: m.home, head: `<style>\n${css}</style>` });
}

// What a sandboxed frame showing an agent's file allows: its inline scripts and styles (diff-viewer's), nothing from
// elsewhere. It holds the agent's raw HTML: in a frame without allow-same-origin, it can't reach the factory's pages.
export const AGENT_FILE_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:";

const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

// md-viewer's standalone page (page() and pathHeader() in its md-viewer.js): the file's path, ~ for the home directory.
function markdownPage(o: { title: string; body: string; file: string; home: string; head: string }): string {
  const inHome = o.file === o.home || o.file.startsWith(`${o.home}/`);
  const shown = inHome ? `~${o.file.slice(o.home.length)}` : o.file;
  const name = shown.replace(/^.*\//, "");
  const dir = shown.slice(0, shown.length - name.length);
  const header = `<div class="mdv-path" title="${escapeHtml(o.file)}"><span class="mdv-path-dir">${escapeHtml(dir)}</span>${escapeHtml(name)}</div>\n`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(o.title)}</title>
${o.head}
</head>
<body>
<div id="mdv-root" data-file="${escapeHtml(o.file)}">
${header}<article id="mdv-content">
${o.body}
</article>
</div>

</body>
</html>
`;
}

// JSON safe inside a <script> element.
function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

// With annotations (stack-viewer's contract with the factory, in md-viewer's README): its actions (approve, the bug
// number) become commands right away, and Send, at the end of each patch's page beside Approve, sends what's new on
// the whole page since the last send: new comments, those on the commit message, the test plan and the whole patch
// included, and what you did to earlier ones. Each commit's frame then marks those sent, so Send stays usable. What
// happened shows on the Send of the commit it was done on.
const REVIEW_SCRIPT = `
(function () {
  var cfg = JSON.parse(document.getElementById("ff-review-config").textContent);
  var LABEL = ${JSON.stringify(SEND_LABEL)};
  function fullSha(sha) {
    for (var full in cfg.shas) {
      if (full.indexOf(sha) === 0 || sha.indexOf(full) === 0) return full;
    }
    return null;
  }
  // The commit's Send says it, for a while; busy, it can't be clicked.
  function say(sha, text, busy) {
    if (!cfg.annotations.commits[sha]) return;
    update(sha, function (a) {
      a.actions.forEach(function (x) { if (x.id === "send") { x.label = text; x.disabled = Boolean(busy); } });
    });
    if (busy) return;
    setTimeout(function () {
      update(sha, function (a) {
        a.actions.forEach(function (x) { if (x.id === "send" && x.label === text) x.label = LABEL; });
      });
    }, 2500);
  }

  function post(command) {
    command.request = cfg.request;
    // Sent until it gets through (send.js).
    return ffSend(command);
  }
  // The commit's annotation changed in place: its badge, actions and comments.
  function update(sha, change) {
    var a = cfg.annotations.commits[sha];
    change(a);
    if (typeof window.mdvSetAnnotations === "function") window.mdvSetAnnotations(sha, a);
  }
  window.addEventListener("mdv-action", function (e) {
    var d = e.detail;
    var sha = fullSha(d.commit);
    var patch = sha && cfg.shas[sha];
    if (!patch) return;
    if (d.id === "send") {
      send(sha);
    } else if (d.id === "approve") {
      post({ cmd: "approve", patch: patch, sha: sha }).then(function () {
        update(sha, function (a) {
          a.status = { kind: "approved", label: "Approved", tooltip: "You approved it" };
          a.actions = a.actions.filter(function (x) { return x.id !== "approve"; });
        });
        say(sha, "Approved");
      }).catch(function (err) { say(sha, "Failed: " + err.message); });
    } else if (d.id === "bug-draft") {
      // A bug number (or its link), as the request page's field reads it; anything else is a comment on the draft.
      var text = String(d.value || "").trim();
      var m = /^(?:bug\\s*)?(\\d{4,8})$/i.exec(text) || /^https?:\\/\\/\\S*[?&\\/]id=(\\d{4,8})\\b\\S*$/.exec(text) || /^https?:\\/\\/bugzil\\.la\\/(\\d{4,8})$/.exec(text);
      if (m) {
        post({ cmd: "set-bug", patch: patch, bug: Number(m[1]) }).then(function () {
          bugSet(patch, Number(m[1]));
          say(sha, "Bug " + m[1] + " set: the factory puts it in the commit message");
        }).catch(function (err) { say(sha, "Failed: " + err.message); });
      } else {
        post({ cmd: "comment-bug-draft", patch: patch, text: text }).then(function () {
          say(sha, "Sent: the draft is revised after your comment");
        }).catch(function (err) { say(sha, "Failed: " + err.message); });
      }
    }
  });
  // Following a commit's "Bug XXXXXXX" link, or its panel's "Bug to file" (its bug to file): back here, bug-watch.js looks for the bug you filed.
  window.addEventListener("mdv-link", function (e) {
    var sha = fullSha(e.detail.commit);
    var patch = sha && cfg.shas[sha];
    var draft = patch && cfg.bugDrafts && cfg.bugDrafts[patch];
    if (draft && /^Bug X+$|Bug to file$/.test(e.detail.text)) window.ffBugWatch.add({ request: cfg.request, patch: patch, summary: draft.summary, title: draft.title });
  });
  // A bug given for a patch: it and the patches sharing its draft link their Bug XXXXXXX to it, under its number, until
  // the factory has put it in their commit messages; nothing left to file.
  // found: bug-watch.js found it among the bugs you filed. Its patch then says so where its bug to file was, with a
  // field for the right number, in place of a notice at the bottom of the page.
  function bugSet(patch, bug, found) {
    var draft = cfg.bugDrafts && cfg.bugDrafts[patch];
    var sharing = draft ? draft.patches : [patch];
    var url = "https://bugzilla.mozilla.org/show_bug.cgi?id=" + bug;
    for (var sha in cfg.shas) {
      if (sharing.indexOf(cfg.shas[sha]) === -1 || !cfg.annotations.commits[sha]) continue;
      update(sha, function (a) {
        a.panels = (a.panels || []).filter(function (x) { return x.id !== "bug"; });
        if (found && cfg.shas[sha] === patch) {
          a.panels.push({ id: "bug", tone: "info", title: "Bug " + bug + " recorded", href: url, tooltip: "The bug you filed from its draft", markdown: "Found among the bugs you filed. Not it? Give the right number.", input: { id: "bug-draft", placeholder: "The right number", button: "Change" } });
        }
        a.titleLinks = [{ text: "Bug XXXXXXX", href: url, label: "Bug " + bug, tooltip: "The factory puts it in the commit message" }];
      });
    }
  }
  // bug-watch.js recorded it: shown here, it shows no notice.
  window.addEventListener("ff-bug-recorded", function (e) {
    if (e.detail.request !== cfg.request || !cfg.annotations.commits[Object.keys(cfg.shas).find(function (sha) { return cfg.shas[sha] === e.detail.patch; })]) return;
    bugSet(e.detail.patch, e.detail.bug, true);
    e.preventDefault();
  });
  // An anchor stack-viewer gave, or one from where an older page says a comment is.
  function anchorOf(c) {
    if (c.anchor) return c.anchor;
    var place = c.place || {};
    var a = { file: place.message ? "(commit)" : place.path || "(commit)" };
    if (typeof c.line === "number" && c.line > 0) a.line = c.line;
    if (place.side === "old" || place.side === "new") a.side = place.side;
    return a;
  }
  function collect() {
    var out = { comments: [], responses: [], marks: [], unknown: 0 };
    var wins = [window];
    var frames = document.querySelectorAll("iframe");
    for (var i = 0; i < frames.length; i++) if (frames[i].contentWindow) wins.push(frames[i].contentWindow);
    for (var j = 0; j < wins.length; j++) {
      var win = wins[j];
      if (typeof win.mdvReviewComments !== "function") continue;
      var el = win.document.querySelector("[data-commit]");
      var sha = el && fullSha(el.getAttribute("data-commit"));
      var patch = sha && cfg.shas[sha];
      var comments = win.mdvReviewComments();
      var responses = typeof win.mdvReviewResponses === "function" ? win.mdvReviewResponses() : [];
      if (!comments.length && !responses.length) continue;
      if (!patch) { out.unknown++; continue; }
      var ids = [];
      for (var k = 0; k < comments.length; k++) {
        var c = comments[k];
        var item = { patch: patch, text: c.text, anchor: anchorOf(c), sha: sha };
        if (c.quote) item.quote = c.quote;
        if (c.id) { item.id = c.id; ids.push(c.id); }
        out.comments.push(item);
      }
      for (var n = 0; n < responses.length; n++) {
        var r = responses[n];
        var x = { patch: patch, id: r.id, response: r.response };
        if (typeof r.text === "string") x.text = r.text;
        out.responses.push(x);
        ids.push(r.id);
      }
      out.marks.push({ win: win, ids: ids });
    }
    return out;
  }
  function send(sha) {
    var c = collect();
    if (!c.comments.length && !c.responses.length) return say(sha, c.unknown ? "Comments on unknown commits" : "Nothing new to send");
    say(sha, "Sending…", true);
    post({ cmd: "review-send", comments: c.comments, responses: c.responses }).then(function () {
      for (var i = 0; i < c.marks.length; i++) if (typeof c.marks[i].win.mdvReviewMarkSent === "function") c.marks[i].win.mdvReviewMarkSent(c.marks[i].ids);
      var parts = [];
      if (c.comments.length) parts.push(c.comments.length + (c.comments.length === 1 ? " comment" : " comments"));
      if (c.responses.length) parts.push(c.responses.length + (c.responses.length === 1 ? " answer" : " answers"));
      say(sha, "Sent " + parts.join(" and "));
    }).catch(function (e) {
      say(sha, "Failed: " + e.message);
    });
  }
})();
`;

// In a commit's frame, md-viewer's floating Copy review is the factory's Send: the end of the page's, which it clicks
// and whose label it shows (Sending…, Sent), so it is at hand at any point of a long patch.
const BAR_SEND_SCRIPT = `
(function () {
  var copy = document.querySelector("#mdv-review .mdv-review-copy");
  if (!copy) return;
  var send = function () { return document.querySelector('.mdv-actions-end button[data-action="send"]'); };
  var mirror = function () {
    var b = send();
    var label = b ? b.textContent : ${JSON.stringify(SEND_LABEL)};
    if (copy.textContent !== label) copy.textContent = label;
    if (copy.disabled !== Boolean(b && b.disabled)) copy.disabled = Boolean(b && b.disabled);
  };
  document.addEventListener("click", function (event) {
    if (!event.target.closest || event.target.closest(".mdv-review-copy") !== copy) return;
    event.stopImmediatePropagation();
    var b = send();
    if (b) b.click();
  }, true);
  new MutationObserver(mirror).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled"] });
  mirror();
})();
`;

export function sendFromReviewBar(page: string): string {
  const i = page.lastIndexOf("</body>");
  const snippet = `<script>${BAR_SEND_SCRIPT}</script>`;
  return i < 0 ? page + snippet : page.slice(0, i) + snippet + page.slice(i);
}

// Send is each commit's own action, at the end of its page; this script does what it and the annotations' other
// actions say.
export function injectSendButton(
  page: string,
  cfg: { request: string; stack?: string; patch?: string; shas: Record<string, string>; annotations?: Annotations; bugDrafts?: Record<PatchId, { summary: string; title: string; patches: PatchId[] }> },
): string {
  const snippet =
    // A version changed since you approved it: a lighter green than an approved one's stripe, not stack-viewer's yellow.
    `<style>.sv-status-changed { background: color-mix(in srgb, var(--accent) 40%, var(--bg)); }</style>` +
    `<script type="application/json" id="ff-review-config">${jsonForScript(cfg)}</script>` +
    `<script src="/send.js"></script>` +
    `<script src="/bug-watch.js"></script><script>${REVIEW_SCRIPT}</script>`;
  const i = page.lastIndexOf("</body>");
  return i < 0 ? page + snippet : page.slice(0, i) + snippet + page.slice(i);
}
