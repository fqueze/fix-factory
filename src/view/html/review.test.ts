// The review pages as the browser renders them, and the script a review page gets, in a vm context with just enough
// of stack-viewer's page.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import { agentFileHtml, commitPageHtml, injectSendButton, sendFromReviewBar, stackPageHtml, type MdViewer } from "./review.ts";
import type { Annotations } from "../../server/review-annotations.ts";

const SHA = "a".repeat(40);

function loadPage() {
  const annotations: Annotations = { commits: { [SHA]: { draftKey: "r-1:p-a", status: { kind: "unreviewed", label: "Not approved yet", tooltip: "t" }, sections: [], history: [], panels: [{ id: "bug", tone: "attention", markdown: "m", details: [], input: { id: "bug-draft", placeholder: "p", button: "Send" } }], titleLinks: [{ text: "Bug XXXXXXX", href: "x" }], actions: [{ id: "approve", label: "Approve", kind: "button", at: "end", tooltip: "t" }, { id: "send", label: "Send comments to the factory", kind: "button", at: "end", tooltip: "t" }], comments: [] } } };
  const page = injectSendButton("<body></body>", { request: "r-1", stack: "root", shas: { [SHA]: "p-a" }, annotations, bugDrafts: { "p-a": { summary: "Popup left open", title: "Wait for the popup", patches: ["p-a"] } } });
  const script = page.match(/<script>([\s\S]*?)<\/script>/)![1];
  const filing: unknown[] = [];
  const config = page.match(/<script type="application\/json" id="ff-review-config">(.*?)<\/script>/)![1];
  const sent: unknown[] = [];
  const marked: string[][] = [];
  const updated: [string, { status: { kind: string }; actions: { id: string; label?: string; disabled?: boolean }[]; titleLinks?: unknown[]; panels?: { id: string }[] }][] = [];
  const listeners = new Map<string, (e: unknown) => void>();
  const button = { textContent: "Send comments to the factory", disabled: false, click: () => {}, addEventListener: (_: string, f: () => void) => (button.click = f) };
  let comments = [{ id: "c-1", text: "Why?", quote: "x", line: 3, anchor: { file: "(commit)", line: 3 } }];
  let responses = [{ id: "phab-4", response: "ignore" }];
  const frame = {
    document: { querySelector: () => ({ getAttribute: () => SHA.slice(0, 12) }) },
    mdvReviewComments: () => comments,
    mdvReviewResponses: () => responses,
    mdvReviewMarkSent: (ids: string[]) => {
      marked.push(ids);
      comments = [];
      responses = [];
    },
  };
  const window: Record<string, unknown> = {
    addEventListener: (type: string, f: (e: unknown) => void) => listeners.set(type, f),
    mdvSetAnnotations: (sha: string, a: (typeof updated)[number][1]) => updated.push([sha, structuredClone(a)]),
    ffBugWatch: { add: (d: unknown) => filing.push(d) },
  };
  const document = {
    getElementById: (id: string) => (id === "ff-send" ? button : { textContent: config }),
    querySelectorAll: () => [{ contentWindow: frame }],
  };
  window.document = document;
  // send.js's, which sends it as JSON.
  const ffSend = (command: unknown) => {
    sent.push(structuredClone(command));
    return Promise.resolve({ ok: true });
  };
  runInNewContext(script, { window, document, ffSend, setTimeout: () => 0, JSON, Number, String });
  return { sent, marked, updated, button, filing, fire: (type: string, detail: object) => {
      let prevented = false;
      listeners.get(type)!({ detail, preventDefault: () => (prevented = true) });
      return prevented;
    }, action: (detail: object) => listeners.get("mdv-action")!({ detail }) };
}

const settle = () => new Promise((done) => setImmediate(done));

describe("the review page's script", () => {
  it("approves a commit, then shows it approved in place; a bug number goes as set-bug, anything else as a comment on its draft", async () => {
    const p = loadPage();
    p.action({ commit: SHA.slice(0, 12), id: "approve" });
    await settle();
    assert.deepEqual(p.sent, [{ cmd: "approve", patch: "p-a", sha: SHA, request: "r-1" }]);
    assert.deepEqual([p.updated[0][0], p.updated[0][1].status.kind, p.updated[0][1].actions.map((a) => a.id)], [SHA, "approved", ["send"]]);
    p.action({ commit: SHA, id: "bug-draft", value: "Bug 2081216" });
    await settle();
    assert.deepEqual(p.sent[1], { cmd: "set-bug", patch: "p-a", bug: 2081216, request: "r-1" });
    p.action({ commit: SHA, id: "bug-draft", value: "Should be Core::Networking" });
    await settle();
    assert.deepEqual(p.sent[2], { cmd: "comment-bug-draft", patch: "p-a", text: "Should be Core::Networking", request: "r-1" }, "anything else comments on the draft");
  });

  it("sends new comments and answers once, marks them sent, and stays usable for what comes next", async () => {
    const p = loadPage();
    const send = () => p.action({ commit: SHA.slice(0, 12), id: "send" });
    const sendButton = () => p.updated.at(-1)![1].actions.find((a) => a.id === "send")!;
    send();
    await settle();
    assert.deepEqual(p.sent, [
      {
        cmd: "review-send",
        comments: [{ patch: "p-a", text: "Why?", anchor: { file: "(commit)", line: 3 }, sha: SHA, quote: "x", id: "c-1" }],
        responses: [{ patch: "p-a", id: "phab-4", response: "ignore" }],
        request: "r-1",
      },
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(p.marked)), [["c-1", "phab-4"]]);
    assert.deepEqual([sendButton().label, sendButton().disabled], ["Sent 1 comment and 1 answer", false], "on the Send clicked");
    send();
    await settle();
    assert.equal(p.sent.length, 1, "nothing new: nothing sent");
    assert.equal(sendButton().label, "Nothing new to send");
  });

  it("keeps the bug to file whose link you followed for bug-watch.js, and once its bug is recorded links it under its number and drops its panel", () => {
    const p = loadPage();
    p.fire("mdv-link", { commit: SHA, text: "bug 1234567", href: "x" });
    p.fire("mdv-link", { commit: SHA.slice(0, 12), text: "Bug XXXXXXX", href: "x" });
    assert.deepEqual(JSON.parse(JSON.stringify(p.filing)), [{ request: "r-1", patch: "p-a", summary: "Popup left open", title: "Wait for the popup" }]);
    assert.equal(p.fire("ff-bug-recorded", { request: "r-1", patch: "p-a", bug: 2000001 }), true, "shown here: no notice at the bottom");
    // Nothing left to file: where its bug to file was, the bug recorded, with a field for the right number.
    assert.deepEqual(JSON.parse(JSON.stringify([p.updated[0][0], (p.updated[0][1].panels as unknown as { id: string; title: string; href: string; input: { id: string } }[]).map((x) => [x.id, x.title, x.href, x.input.id])])), [SHA, [["bug", "Bug 2000001 recorded", "https://bugzilla.mozilla.org/show_bug.cgi?id=2000001", "bug-draft"]]]);
    assert.equal(p.fire("ff-bug-recorded", { request: "r-other", patch: "p-a", bug: 2000002 }), false, "another request's: its notice");
    p.fire("mdv-link", { commit: SHA, text: "⚑ Bug to file", href: "x" });
    assert.equal(p.filing.length, 2, "the panel's link too");
    assert.deepEqual(JSON.parse(JSON.stringify(p.updated[0][1].titleLinks)), [{ text: "Bug XXXXXXX", href: "https://bugzilla.mozilla.org/show_bug.cgi?id=2000001", label: "Bug 2000001", tooltip: "The factory puts it in the commit message" }], "the link goes to the bug, under its number");
  });
});

describe("a commit's frame", () => {
  it("makes md-viewer's floating Copy review the factory's Send, before </body>", () => {
    const page = sendFromReviewBar('<body><div id="mdv-review"><button class="mdv-review-copy">Copy review</button></div></body>');
    assert.match(page, /<script>[^]*\.mdv-review-copy[^]*data-action="send"[^]*Send comments to the factory[^]*<\/script><\/body>$/);
  });
});

// md-viewer's renderers, saying what they were given.
const mdv: MdViewer = {
  buildStackShell: async (commits, o) => `<html><body><pre>${JSON.stringify({ commits, title: o.title, where: o.where, annotations: o.annotations, pages: commits.map((_, i) => o.pageUrl(i)), asset: o.assetUrl("x.css") })}</pre></body></html>`,
  buildCommitPage: async (p, o) => `<html><body><div id="mdv-review"></div><pre>${JSON.stringify({ p, annotation: o.annotation, annotated: o.annotated, asset: o.assetUrl("x.css") })}</pre></body></html>`,
  renderMarkdown: (source) => ({ html: `<h1>${source}</h1>`, title: source }),
  buildDiffPage: async (source, o) => `<diff title="${o.title}">${source}</diff>`,
  assetText: async (name) => `/* ${name} */`,
};
const given = (page: string) => JSON.parse(/<pre>(.*?)<\/pre>/.exec(page)![1]);

describe("rendering", () => {
  it("renders a stack's page with md-viewer, its commits' pages where the data says, with the factory's script when it has somewhere to send to", async () => {
    const m = { title: "a..b", where: "/repo", commits: [{ sha: SHA }], pages: ["/requests/r-1/review/x?a=1"], assetRev: "abc", annotations: null };
    const page = await stackPageHtml(mdv, m);
    assert.deepEqual(given(page), { commits: [{ sha: SHA }], title: "a..b", where: "/repo", annotations: null, pages: ["/requests/r-1/review/x?a=1"], asset: "/review-assets/abc/x.css" });
    assert.doesNotMatch(page, /ff-review-config/, "a push's: nothing to send");
    const sending = await stackPageHtml(mdv, { ...m, send: { request: "r-1", stack: "root", shas: { [SHA]: "p-a" } } });
    assert.match(sending, /<script type="application\/json" id="ff-review-config">\{"request":"r-1","stack":"root","shas":\{"a{40}":"p-a"\}\}<\/script><script src="\/send\.js"><\/script><script src="\/bug-watch\.js"><\/script><script>[^]*"mdv-action"[^]*<\/script><\/body>/);
  });

  it("renders a commit's page with its annotation, its Copy review the factory's Send when annotated for a patch", async () => {
    const m = { sha: SHA, label: "aaaa", source: "s", versions: {}, annotated: true, annotation: { x: 1 }, sendBar: true, assetRev: "abc" };
    const page = await commitPageHtml(mdv, m);
    assert.deepEqual(given(page), { p: { sha: SHA, label: "aaaa", source: "s", versions: {} }, annotation: { x: 1 }, annotated: true, asset: "/review-assets/abc/x.css" });
    assert.match(page, /mdv-review-copy/);
    assert.doesNotMatch(await commitPageHtml(mdv, { ...m, sendBar: false }), /mdv-review-copy/);
  });

  it("renders an agent's Markdown file as md-viewer's standalone page, its patch as diff-viewer's", async () => {
    const m = { kind: "markdown" as const, title: "evidence: t", file: "/home/me/wt/notes/evidence.md", home: "/home/me", text: "Why", assetRev: "abc" };
    assert.equal(
      await agentFileHtml(mdv, m),
      `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>Why — evidence.md</title>\n<style>\n/* style.css */</style>\n</head>\n<body>\n<div id="mdv-root" data-file="/home/me/wt/notes/evidence.md">\n<div class="mdv-path" title="/home/me/wt/notes/evidence.md"><span class="mdv-path-dir">~/wt/notes/</span>evidence.md</div>\n<article id="mdv-content">\n<h1>Why</h1>\n</article>\n</div>\n\n</body>\n</html>\n`,
    );
    assert.equal(await agentFileHtml(mdv, { ...m, kind: "diff", title: "widening: t", text: "--- a" }), '<diff title="widening: t">--- a</diff>');
  });
});
