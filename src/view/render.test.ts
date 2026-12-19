import assert from "node:assert/strict";
import type { PlanningPass } from "../state/planning-pass.ts";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { FixtureStateSource } from "../server/state-source.ts";
import { escapeHtml } from "./html/html.ts";
import type { JobView, RequestState, StackView } from "../types.ts";
import { groupLabel, isLandable, jobLabel, pushStatus, stackOfPatch, requestName } from "./model/common.ts";
import { linkify, linkRequestText } from "./html/links.ts";
import { approvePushControls, renderActivity, renderOverview, renderRecentPushes, renderRequest, renderStrip, type TestEnv } from "./testkit.ts";
import { IDLE, itemBucket, needsYouDetail, requestProgress, runningSentence } from "./model/progress.ts";
import { progressLine } from "./html/progress.ts";
import { itemStatus } from "./model/progress.ts";
import { configTable, parseConfig } from "./html/failure.ts";
import { diff } from "./html/diff.ts";
import { lineDiff } from "./html/test-plans.ts";
import { nextPushLine, notStackedHead } from "./model/sections.ts";
import { requestSummary } from "./model/summary.ts";
import { flagText, itemSentence, mozPhabCommand } from "./model/flags.ts";
import { conversationOf } from "./model/activity.ts";
import { ITEM_STATES } from "../server/commands.ts";

const FIXTURES = resolve(import.meta.dirname, "../../test/fixtures/server");
const source = new FixtureStateSource(FIXTURES);
const ctx: TestEnv = {
  profilerOrigin: "http://localhost:4242",
  baseUrl: "http://factory:4300",
  now: Date.parse("2026-10-15T09:00:00Z"),
  maxAgents: 10,
  maxBuilds: 3,
  interdiff: (p) => readFileSync(resolve(FIXTURES, p.interdiffFile!), "utf8"),
};

function get(id: string): RequestState {
  const r = source.getRequest(id);
  assert.ok(r, id);
  return r;
}

// The row of a group (item-<id>) or patch (patch-<id>), up to the next row.
// A fix of several patches: its rows, up to the end of its box.
function fixOf(h: string, id: string): string {
  const start = h.indexOf(`<div class="fixrow" id="${id}"`);
  assert.ok(start >= 0, id);
  const tags = /<div\b|<\/div>/g;
  tags.lastIndex = start;
  let depth = 0;
  for (let m = tags.exec(h); m; m = tags.exec(h)) {
    depth += m[0] === "</div>" ? -1 : 1;
    if (depth === 0) return h.slice(start, tags.lastIndex);
  }
  return h.slice(start);
}

// What a push's row says the factory did with the tests that failed in it, as text: "section: heading: tests", with
// each test's own line after it.
function decisionsOf(row: string): string[] {
  const text = (h: string) => h.replace(/<form[^]*?<\/form>/g, "").replace(/<[^>]+>/g, "").replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
  return row.split('<h5 class="verdict">').slice(1).flatMap((sec) => {
    const title = text(sec.slice(0, sec.indexOf('<span class="count">')));
    const body = sec.slice(sec.indexOf("<tbody>"), sec.indexOf("</tbody>"));
    return body.split('<tr class="dhead"><td colspan="5">').slice(1).map((g) => {
      const head = g.slice(0, g.indexOf("</td></tr>")).replace(/^\d+ /, "");
      const tests = [...g.matchAll(/<div class="path">([^]*?)<\/div>(?:<div class="msg[^>]*>[^]*?<\/div>)?(?:<div class="why">→ ([^]*?)<\/div>)?<\/td>/g)].map(([, t, why]) => `${text(t)}${why ? ` (${text(why)})` : ""}`);
      return `${title}: ${text(head)}: ${tests.join(", ")}`;
    });
  });
}

function rowOf(h: string, id: string): string {
  const m = new RegExp(`<details class="row(?: you)?(?: b-[a-z-]+)?" id="${id}"`).exec(h);
  assert.ok(m, id);
  const start = m.index;
  // Up to its closing </details>, nested ones counted (or the next row, for the asks that follow it).
  const tags = /<details\b|<\/details>/g;
  tags.lastIndex = start;
  let depth = 0;
  for (let m = tags.exec(h); m; m = tags.exec(h)) {
    depth += m[0] === "</details>" ? -1 : 1;
    if (depth === 0) {
      const next = h.indexOf('<details class="row', tags.lastIndex);
      const end = h.indexOf("</div></div>", tags.lastIndex);
      // The last row's asks end where its list does.
      const stop = next < 0 ? (end < 0 ? tags.lastIndex : end) : Math.min(next, end < 0 ? next : end);
      return h.slice(start, Math.max(tags.lastIndex, stop));
    }
  }
  return h.slice(start);
}

// Every patch approved, as it is.
function approvedAll(r: RequestState): RequestState {
  const out = structuredClone(r);
  for (const p of Object.values(out.patches)) p.approved = { sha: p.sha, fingerprint: "fp", t: out.createdAt };
  return out;
}

function expanded(id: string): string {
  return renderRequest(get(id), ctx, true).value;
}

// The command JSON a form posts, as it appears in the escaped page.
function cmd(c: object): string {
  return JSON.stringify(c).replaceAll('"', "&quot;");
}

describe("overview", () => {
  const page = renderOverview(source.listRequests(), ctx);

  it("splits requests into active, queued and finished, each with its count", () => {
    const active = page.indexOf("<h2>Active");
    const queued = page.indexOf("<h2>Queued");
    const finished = page.indexOf("<h2>Finished");
    assert.ok(queued >= 0 && queued < active && active < finished, "queued first: in sight under the box");
    assert.match(page, /<h2>Finished requests <span class="count">3<\/span><\/h2>\n  <div id="section-finished">/, "not folded");
    assert.doesNotMatch(page, /class="archive"/);
    assert.ok(page.indexOf("r-20260930-errorsummary") > finished, "done requests are under Finished");
    assert.ok(page.indexOf("r-20261016-popups") > queued && page.indexOf("r-20261016-popups") < active);
    assert.ok(page.includes(cmd({ cmd: "start-now", request: "r-20261016-popups" })));
  });

  it("shows the last five finished requests, and those finished in the last day; the others under +n more", () => {
    const done = get("r-20260930-errorsummary");
    const day = 24 * 3600 * 1000;
    // Seven finished in the last hour, then three more than a day ago.
    const at = (n: number) => new Date(ctx.now - n).toISOString();
    const rs = [...Array(10).keys()].map((n) => ({ ...structuredClone(done), id: `r-done-${n}`, finishedAt: at(n < 7 ? (n + 1) * 60_000 : (n + 2) * day) }));
    const h = renderOverview(rs, ctx);
    const fold = h.indexOf('<details class="fold rest" id="finished-rest"><summary>+3 more</summary>');
    assert.ok(fold > 0, "folded");
    for (const id of ["r-done-0", "r-done-6"]) assert.ok(h.indexOf(`data-request="${id}"`) < fold, id);
    for (const id of ["r-done-7", "r-done-9"]) assert.ok(h.indexOf(`data-request="${id}"`) > fold, id);
    const old = rs.slice(7);
    assert.match(renderOverview([...old, ...old.map((r) => ({ ...r, id: `${r.id}-b` }))], ctx), /<summary>\+1 more<\/summary>/, "five of six older than a day");
    assert.match(renderOverview(rs, { ...ctx, open: ["r-done-9"] }), /<details class="fold rest" id="finished-rest" open>/, "unfolded with one of them open");
  });

  it("shows one line per active request with its cost, a link to its profile", () => {
    assert.equal((page.match(/<details class="req/g) ?? []).length, 12, "11 active, 1 finished");
    assert.doesNotMatch(page, /class="step"/, "no internal step names");
    assert.match(page, /<a class="cost hide-sm" href="[^"]*" target="_blank" rel="noopener" title="[^"]*">\$[\d.]+<\/a>/);
    const url = encodeURIComponent("http://factory:4300/api/requests/r-20261005-newtab/profile");
    assert.ok(page.includes(`href="http://localhost:4242/from-url/${url}?thread=0"`));
  });

  it("the header strip counts the worktrees, by request in its tooltip, and those that are no request's", () => {
    const r = get("r-20261005-newtab");
    const strip = String(renderStrip([r], { ...ctx, worktrees: [`${r.id}-root`, `${r.id}-i-a`, "my-own-checkout"] }));
    assert.match(strip, new RegExp(`<span title="2 · ${requestName(r).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\n1 · not the factory&#39;s">worktrees <b>3</b></span>`));
  });

  it("has the header strip and the global Tell the factory box", () => {
    assert.match(page, /agents <b>10\/10<\/b>/);
    assert.match(page, /<span title="What the agents of every request cost; \$[\d.]+ of it for those not finished">spent <b>\$[\d.]+<\/b><\/span>/);
    // Hovering the count lists what runs, each linked to its row.
    assert.match(page, /<span class="running" tabindex="0">agents <b>10\/10<\/b><span class="running-list"><a href="#(patch|item|req)-[^"]+"><b>[^<]+<\/b> /);
    assert.match(page, /<span class="progress"><span class="pbar" title="3 landed · 2 landable · 2 submitted · 9 to review · 18 need you · 8 working · 3 pending">(<span class="[a-z-]+" style="flex-grow:\d+"><\/span>){7}<\/span><span class="needs-you">18 need you<\/span> · <span class="working running" tabindex="0">8 working<span class="running-list">(<a href="#[^"]+">[^]*?<\/a>){8}<\/span><\/span> · <span class="landable running" tabindex="0">2 landable<span class="running-list">(<a href="#patch-[^"]+">[^]*?<\/a>){2}<\/span><\/span> · <span class="submitted">2 submitted<\/span> · <span class="to-review">9 to review<\/span> · <span class="pending">3 pending<\/span> · <span class="landed">3 landed<\/span><\/span>/, "landed: the finished requests' too; closed ones aren't progress; the working items and landable patches listed on hover");
    assert.match(page, /<a href="#patch-p-m1">Release the mouse in test_click.html, r=smaug. <span class="sub">· D326001<\/span>/, "a landable patch by its title and revision");
    assert.ok(page.includes(cmd({ cmd: "tell-factory" })));
    assert.match(page, /placeholder="New request, or more for an active one: tell the factory…/, "what it's for: a new request, or more for an active one");
    assert.match(readFileSync(resolve(import.meta.dirname, "../server/shell.html"), "utf8"), /<link rel="icon" href="data:image\/svg\+xml,[^"]*🏭/, "its shell");
  });
  it("archives text from the main box that was forwarded, or rephrased after it couldn't be routed, with what became of it", () => {
    assert.ok(page.indexOf("r-20261015-lando-was-down-re-push") > page.indexOf("<h2>Finished"));
    assert.match(page, /<b>Lando was down this morning, re-push what failed<\/b> <span class="sub">· Forwarded to r-20261013-tab-failures<\/span>/);
    assert.ok(page.indexOf("r-20261015-hmm") > page.indexOf("<h2>Finished"));
    assert.match(page, /<b>hmm<\/b> <span class="sub">· Superseded by r-20261015-sessionstore<\/span>/);
    const simple = page.slice(page.indexOf('<div class="simple">'));
    assert.ok(simple.includes('data-request="r-20261015-hmm"') && !simple.includes("r-20260930-errorsummary"), "one line each, in their own div");
  });
  it("opens finished requests in place like active ones: collapsed, or whole when opened", () => {
    const id = "r-20260930-errorsummary";
    assert.match(page, new RegExp(`<div id="section-finished"><details class="req" id="req-${id}" data-request="${id}" data-section="finished">`));
    assert.doesNotMatch(page, new RegExp(`id="req-${id}"[^>]* open>`));
    assert.doesNotMatch(page, /title="Its patches, pushes, agents and costs"/, "no link");
    const opened = String(renderOverview(source.listRequests(), { ...ctx, open: [id] }));
    assert.match(opened, new RegExp(`<details class="req[^"]*" id="req-${id}"[^>]* open>`));
    assert.ok(opened.includes('<div class="rbody">'), "its body, not a lazy one");
  });

  it("says a done request's groups landed, without where they stand on Phabricator", () => {
    const r = get("r-20260930-errorsummary");
    assert.equal(requestSummary(r), "");
    const head = page.slice(page.indexOf('id="req-r-20260930-errorsummary"'));
    assert.match(head.slice(0, head.indexOf("</summary>")), /<span class="rsum"[^>]*><span class="rprog"><span class="pbar" title="1 landed"><span class="landed" style="flex-grow:1"><\/span><\/span><span class="landed">1 landed<\/span><\/span><\/span>/);
  });

  it("lists the try pushes still running across requests, each linked to its row in its request", () => {
    const h = renderRecentPushes(source.listRequests())?.value ?? "";
    const running = source.listRequests().flatMap((r) => Object.values(r.pushes).filter((p) => p.rev && p.result === undefined).map((p) => ({ r, p })));
    const done = source.listRequests().flatMap((r) => Object.values(r.pushes).filter((p) => p.rev && p.result !== undefined));
    assert.ok(running.length > 0 && done.length > 0, "the fixtures have both");
    for (const { r, p } of running) assert.ok(h.includes(`href="/requests/${r.id}#push-${p.id}"`), p.id);
    for (const p of done) assert.ok(!h.includes(`>${p.rev!.slice(0, 12)}<`), p.id);
    assert.match(h, /<h2>On try now<\/h2>/);
    // A try-push request's own push and a finished request's pushes get no result: not listed.
    const { r, p } = running[0];
    const yours = { ...r, pushes: { initial: { ...p, id: "initial", rev: "c8d4699f7d2c798707aa" } } };
    assert.equal(renderRecentPushes([yours]), null);
    assert.equal(renderRecentPushes([{ ...r, step: "done" as const }]), null);
  });

  it("renders collapsed requests without their rows, active ones too", () => {
    assert.doesNotMatch(page, /class="rbody">/);
    assert.match(page, /data-section="active"[^>]*>[^]*?<div class="rbody" data-lazy>/);
  });
});

describe("one fixture per step of docs/MVP.md", () => {
  it("1. request: text from the main box, titled by its text, while route-request runs", () => {
    const h = expanded("r-20261015-sessionstore");
    assert.match(h, /<span class="rname"[^>]*>Burn down browser\/components\/sessionstore\/test, skip the mac pools for now<\/span>/);
    assert.match(h, /not routed yet/);
    assert.match(h, /<span class="res run">route request<\/span>/);
    assert.match(h, /<span class="rsum"[^>]*><span class="rprog"><span class="sub">nothing to work on yet<\/span><\/span> · not routed yet: a new request, or more for an active one\? · route request<\/span>/, "its own job isn't a group");
  });
  it("1. request: once routed, its title, your prompt under it, and try's counts without the failed jobs' list", () => {
    const r = structuredClone(source.getRequest("r-20261010-xpcshell-cwd")!);
    r.title = "xpcshell: failures of try abc";
    r.text = "Fix the failures of the try push, and see my notes in /tmp/triage.md";
    r.pushes.initial = { ...r.pushes.initial, result: "failures", summary: "133 jobs, 45 failed: test-a (testfailed), test-b (testfailed)" };
    const top = renderRequest(r, ctx, true).value.split("</summary>")[0];
    assert.match(top, /<span class="rname"[^>]*>xpcshell: failures of try abc<\/span>/);
    assert.match(top, /<span class="rprompt" title="Fix the failures of the try push, and see my notes in \/tmp\/triage.md">Fix the failures of the try push, and see my notes in \/tmp\/triage.md<\/span>/);
    assert.match(top, /try: 133 jobs, 45 failed</);
    assert.doesNotMatch(top, /test-a \(testfailed\)/);
  });

  it("2. first signal: approve or decline the un-skip push on its row, its jobs, command and try_task_config under it", () => {
    const h = expanded("r-20261014-extensions-xpcshell");
    assert.match(h, /Details: .*<b>platforms<\/b>: linux, windows/);
    const header = h.slice(0, h.indexOf("</summary>"));
    assert.doesNotMatch(header, /approve-push/, "not in the header: on its row");
    const row = rowOf(h, "push-unskip");
    assert.match(row, /<span class="state">waiting for your approval · each job run 10 times<\/span>/);
    const top = row.slice(0, row.indexOf("</summary>"));
    assert.ok(top.includes(cmd({ cmd: "approve-push", request: "r-20261014-extensions-xpcshell", push: "unskip" })), "Approve on its top line");
    assert.ok(top.includes(cmd({ cmd: "decline-push", request: "r-20261014-extensions-xpcshell", push: "unskip", text: "discarded" })), "🗑 on its top line");
    assert.match(top, /aria-label="Discard">🗑<\/button>/);
    assert.match(top, /data-revise[^>]*>Revise…<\/button>/);
    const body = row.slice(row.indexOf("</summary>"));
    assert.ok(body.includes(cmd({ cmd: "revise-push", request: "r-20261014-extensions-xpcshell", push: "unskip" })), "the revise box in its body");
    assert.match(body, /<form class="cmd revise joined"[^]*<textarea name="text" required[^>]*><\/textarea><button class="btn small" title="Enter sends; Shift\+Enter for a new line">Send<\/button><\/form>/);
    assert.match(row, /data-tasks="\/api\/requests\/r-20261014-extensions-xpcshell\/pushes\/unskip\/tasks"/);
    assert.match(top, /<span>186 tasks<\/span>/);
    assert.match(row, /<div class="ptasks">Loading…<\/div>/);
    assert.doesNotMatch(row, /pushjobs-unskip/, "not folded while it waits for you");

  });

  it("6. verify on try: a group on try waits for try, neither working nor ready, until its push has results", () => {
    const r = structuredClone(source.getRequest("r-20261010-xpcshell-cwd")!);
    const i = Object.values(r.items)[0];
    r.needsUser = r.needsUser.filter((n) => n.item !== i.id);
    i.state = "in try";
    assert.equal(itemBucket(r, i, ctx), "waiting for try");
    assert.match(progressLine(requestProgress(r, ctx)).value, /<span class="waiting-for-try">1 waiting for try<\/span>/);
    // Its sentence: what the stack's push waits for, try or your approval.
    r.pushes = { v: { id: "v", purpose: "p", title: "Verify the stack", command: [] } };
    r.needsUser.push({ key: "approve-push:v", action: "Approve try push v", detail: "", push: "v", since: r.createdAt });
    assert.equal(itemStatus(r, i, ctx).text, "waiting for your approval of the stack's try push “Verify the stack”");
    r.pushes.v.rev = "abc";
    assert.equal(itemStatus(r, i, ctx).text, "waiting for the stack's try push “Verify the stack”");
    delete r.pushes.v.title;
    assert.equal(itemStatus(r, i, ctx).text, "waiting for the stack's try results");
  });

  it("2. first signal: Revise, while it waits and on a push you declined; not once discarded-and-revised, withdrawn or revised", () => {
    const R = "r-20261014-extensions-xpcshell";
    const r = structuredClone(source.getRequest(R)!);
    r.needsUser = r.needsUser.filter((n) => n.key !== "approve-push:unskip");
    r.pushes.unskip.declined = "on mac";
    let row = rowOf(renderRequest(r, ctx, true).value, "push-unskip");
    assert.match(row, /<span class="state">you declined it: on mac<\/span>/);
    assert.match(row, /data-revise[^>]*>Revise…<\/button>/);
    assert.match(row, /<textarea name="text"[^>]*>on mac<\/textarea>/, "prefilled with what you wrote");
    assert.doesNotMatch(row, /Discard/, "no longer waiting");
    r.pushes.unskip.declined = "discarded";
    row = rowOf(renderRequest(r, ctx, true).value, "push-unskip");
    assert.match(row, /<span class="state">you discarded it<\/span>/);
    assert.match(row, /<textarea name="text"[^>]*><\/textarea>/, "not prefilled with “discarded”");
    r.pushes.unskip.declined = "on mac";
    r.pushes.unskip.replan = true;
    row = rowOf(renderRequest(r, ctx, true).value, "push-unskip");
    assert.match(row, /<span class="state">you asked for a revision: on mac<\/span>/);
    assert.doesNotMatch(row, /revise-push|Revise…/);
    r.pushes.unskip.replan = undefined;
    r.pushes.unskip.withdrawn = true;
    assert.doesNotMatch(rowOf(renderRequest(r, ctx, true).value, "push-unskip"), /revise-push|Revise…/);
  });

  it("2. first signal: an approved push says it's pushing on its row, not above the pushes", () => {
    const r = structuredClone(source.getRequest("r-20261014-extensions-xpcshell")!);
    r.needsUser = r.needsUser.filter((n) => n.key !== "approve-push:unskip");
    r.jobs["j-push"] = { job: "j-push", kind: "cli", name: "try.ts push", purpose: { key: "push:unskip", what: "push", push: "unskip" }, startedAt: "2026-10-15T08:59:00.000Z" } as unknown as RequestState["jobs"][string];
    const h = renderRequest(r, ctx, true).value;
    const row = rowOf(h, "push-unskip");
    assert.match(row, /<span class="state">approved, pushing for <span data-since/);
    assert.match(row, /<span class="st run" title="Being pushed"><\/span>/, "a push's icon says what it means for a push");
    assert.doesNotMatch(row, /approve-push|Revise…|Discard/);
    assert.doesNotMatch(h.slice(0, h.indexOf("Try pushes")), /push to try/, "its job is on its row");
    // Once Lando took it: what it waits for, and where to follow it.
    const url = "https://treeherder.mozilla.org/jobs?repo=try&landoInstance=lando-prod-2025&landoCommitID=113484";
    const lando = rowOf(renderRequest(r, { ...ctx, landoUrl: () => url }, true).value, "push-unskip");
    assert.match(renderRecentPushes([r], () => url)?.value ?? "", /<a class="mono" href="https:\/\/treeherder\.mozilla\.org\/jobs\?repo=try&amp;landoInstance=lando-prod-2025&amp;landoCommitID=113484"[^>]*>Lando<\/a><span class="res run">waiting for Lando to land it<\/span>[^]*#push-unskip/, "on try now too");
    assert.match(lando, /<span class="state">submitted, waiting for Lando to land it \(<span data-since[^]*?\) · <a href="https:\/\/treeherder\.mozilla\.org\/jobs\?repo=try&amp;landoInstance=lando-prod-2025&amp;landoCommitID=113484" target="_blank" rel="noopener">Treeherder ↗<\/a>/);
  });

  it("6. verify on try: an approved push of a stack you just copied the submit command of says what it waits for", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    const st = Object.values(r.stacks)[0];
    st.submitCopied = new Date(ctx.now - 5 * 60_000).toISOString();
    r.patches[st.order[0]].revision = undefined;
    r.pushes.x = { id: "x", purpose: "verify", command: [], taskCount: 3 };
    r.jobs["j-dry-x"] = { job: "j-dry-x", kind: "script", name: "try.ts dry-run", exitCode: 0, purpose: { key: "dry-run:x", what: "dry-run", push: "x", stack: st.id }, startedAt: r.createdAt } as unknown as RequestState["jobs"][string];
    r.pushChanges = {};
    const row = rowOf(renderRequest(r, ctx, true).value, "push-x");
    assert.match(row, /<span class="state">approved, pushed at \d\d:\d\d UTC at the latest: you copied the moz-phab submit command at \d\d:\d\d/);
  });

  it("3. work list: take it or hand it back", () => {
    const h = expanded("r-20261013-dom-indexeddb");
    assert.ok(h.includes(cmd({ cmd: "take-it", request: "r-20261013-dom-indexeddb", item: "i-idb-quota" })));
    assert.ok(h.includes(cmd({ cmd: "hand-back", request: "r-20261013-dom-indexeddb", item: "i-idb-quota" })));
    assert.match(h, />Fix it anyway</);
    assert.match(h, />Leave it to them</);
    assert.match(h, /<a href="https:\/\/bugzilla.mozilla.org\/show_bug.cgi\?id=2079911"[^>]*>Bug 2079911<\/a> has a patch in review/);
  });

  it("4. investigate and fix: item states, running agent, recovery plan with a checkbox per command", () => {
    const h = expanded("r-20261013-tab-failures");
    assert.match(rowOf(h, "item-i-spinner"), /<span class="st run" title="The factory is working on it"><\/span>[^]*<span class="state"><span class="working">investigating · <span data-since="[^"]+">6 h<\/span><\/span><\/span>/);
    assert.match(rowOf(h, "item-i-drag"), /<span class="st find" title="Needs you"><\/span>[^]*<span class="state">stalled: nothing running: the drag session is still left open on failure<\/span>/);
    assert.match(rowOf(h, "item-i-mute"), /<span class="st dropped" title="Dropped by you: the factory stopped working on it"><\/span>[^]*<span class="state">dropped by you: bug 2081413, dao active<\/span>/);
    assert.match(rowOf(h, "item-i-pin"), /<span class="state">waiting for a build slot \(0 builds running\)<\/span>/);
    assert.doesNotMatch(h, /<span class="state">(review findings|handed back|investigating)</, "no state names");
    const boxes = h.match(/<input type="checkbox" name="command"[^>]*>/g) ?? [];
    assert.equal(boxes.length, 8);
    assert.match(boxes[0], / checked>$/);
    assert.doesNotMatch(boxes[7], /checked/, "shell commands are opt-in");
    assert.match(h, /<button class="btn small primary" form="plan-[^"]+">Do these<\/button>/);
    assert.ok(h.includes(cmd({ cmd: "reply-recovery", request: "r-20261013-tab-failures", job: "j-recover" })));
    assert.match(h, /<details class="fold" data-fold="cannot-j-recover"><summary>1 thing it can't do<\/summary><ul class="plan-notes"><li>Read the profile/);
    assert.match(h, /<li>❓ Should the next attempt use a debug build\?<\/li>/);
    assert.match(h, /placeholder="Answer it, or say what to change…"/);
  });
  it("counts a working item once, however many patches it has, as the strip's list of what runs shows it", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    const patch = Object.values(r.patches)[0];
    const item = patch.item!;
    r.patches[`${patch.id}-2`] = { ...structuredClone(patch), id: `${patch.id}-2` };
    const job = { job: "j-run", kind: "agent", name: "investigate-and-fix", item, purpose: { key: `author:${item}:x`, what: "author", item }, startedAt: "2026-10-15T08:00:00.000Z" } as unknown as RequestState["jobs"][string];
    r.needsUser = [];
    const before = requestProgress(r, ctx).working;
    r.items[item].state = "investigating";
    r.jobs["j-run"] = job;
    r.items[item].jobs.push("j-run");
    assert.equal(itemBucket(r, r.items[item], ctx), "working");
    assert.equal(requestProgress(r, ctx).working, before + 1);
    // One of its patches landed: still counted landed while it works on the other (a review comment on it).
    const landed = requestProgress(r, ctx).landed;
    r.patches[`${patch.id}-2`].review = { ...r.patches[`${patch.id}-2`].review!, status: "published" };
    assert.equal(requestProgress(r, ctx).landed, landed + 1);
    assert.equal(requestProgress(r, ctx).working, before + 1);
  });
  it("4. investigate and fix: a request whose only ⚑ is its own says on its line what it is, its box being at the bottom", () => {
    const r = structuredClone(get("r-20261013-tab-failures"));
    const own = r.needsUser.find((n) => n.key.startsWith("recovery:"))!;
    own.action = "Its answer to you";
    const p = requestProgress(r, ctx);
    assert.equal(needsYouDetail(r, p), "", "not when items need you too: their rows say why");
    r.needsUser = [own];
    assert.equal(needsYouDetail(r, { ...p, "needs you": 1 }), "its answer to you, below");
    assert.match(progressLine({ ...p, "needs you": 1 }, "", true, "its answer to you, below").value, /<span class="needs-you">1 needs you: its answer to you, below<\/span>/);
  });
  it("4. investigate and fix: a split's parts, each with its groups and why they go there", () => {
    const r = structuredClone(get("r-20261013-tab-failures"));
    const [a, b] = Object.keys(r.items);
    r.recoveryPlans.at(-1)!.plan = [{ cmd: "split-request", parts: [{ title: "Fix the tests failing alone", groups: [{ item: a, why: "removes a standalone skip-if" }] }, { title: "Fix intermittents", groups: [{ item: b, why: "no skip-if" }] }], reason: "by whether a skip-if hid the failure" }];
    const h = renderRequest(r, ctx, true).value;
    assert.match(h, /> split this request into 2 requests, archiving it<\/label> <span class="reason">by whether a skip-if hid the failure<\/span><div class="parts"><div class="part"><b>Fix the tests failing alone<\/b> <span class="sub">1 group<\/span><ul><li>[^<]+ <span class="reason">removes a standalone skip-if<\/span><\/li><\/ul><\/div>/);
  });
  it("4. investigate and fix: what you asked, then one short line per planned command with its reason, an agent's instructions folded, notes after the list", () => {
    const h = expanded("r-20261013-tab-failures");
    assert.match(h, /<div class="action reply" data-key="recovery:j-recover"><span class="flag">You asked<\/span> <form class="inline cmd"[^>]*>.*?Dismiss<\/button><\/form><span class="said clamp1" data-expand title="the browser_tabSpinner agent has been at it for 6 hours">“the browser_tabSpinner agent has been at it for 6 hours”<\/span><form/, "a plan recorded without an answer still renders, without an empty answer");
    assert.ok(h.includes(cmd({ cmd: "dismiss", key: "recovery:j-recover", request: "r-20261013-tab-failures" })), "dismissed when done another way");
    assert.doesNotMatch(h, /<div class="answer"><div class="md">/);
    const items = [...h.matchAll(/<li><label><input type="checkbox"[^>]*> (.*?)<\/label> <span class="reason">[^<]*<\/span>(.*?)<\/li>/g)].map((m) => [m[1], m[2]]);
    assert.deepEqual(
      items.map(([label]) => label),
      [
        "tell browser_tabSpinner.js’s author",
        "restart the investigation of browser_pinnedTabs.js",
        "mark browser_mute.js as left as-is",
        "retry fetch test artifacts of browser_tab_drag_drop.js",
        "stop the investigation of browser_tabSpinner.js",
        "redo step work list",
        "change the request config <code>{&quot;platforms&quot;:[&quot;linux64/debug&quot;]}</code>",
        "run in <code>/build/worktrees/spinner</code>: <code>git stash list</code>",
      ],
    );
    assert.equal(items[0][1], '<details class="fold" data-fold="plan-j-recover-0"><summary>its instructions</summary><div class="sub">Stop and report what you have.</div></details>');
    assert.equal(items[1][1], '<details class="fold" data-fold="plan-j-recover-1"><summary>its instructions</summary><div class="sub">Start over from the worktree as it is; the profile of task Zx3 is gone.</div></details>');
    assert.ok(items.slice(2).every(([, rest]) => rest === ""), "only agents get instructions");
    assert.match(h, /<span class="reason">Taskcluster answered 503 at 07:00; it is back up\.<\/span>/);
    const list = h.indexOf('<ul class="plan">');
    const notes = h.indexOf('<ul class="plan-notes">');
    assert.ok(list >= 0 && notes > h.indexOf("</ul>", list), "questions and what it can't do come after the list");
  });

  it("4. investigate and fix: its answer to you comes right after what you asked; one command says Do it, none has no button", () => {
    const r = structuredClone(get("r-20261013-tab-failures"));
    const plan = r.recoveryPlans.find((p) => p.job === "j-recover")!;
    plan.answer = "I'll stop the <spinner> agent & restart it.";
    plan.plan = plan.plan.slice(4, 5);
    plan.questions = [];
    plan.cannotDo = [];
    let h = renderRequest(r, ctx, true).value;
    assert.match(h, /“the browser_tabSpinner agent has been at it for 6 hours”<\/span><div class="answer"><div class="md"><p>I&#39;ll stop the &lt;spinner&gt; agent &amp; restart it\.<\/p><\/div><\/div><form/);
    assert.match(h, /<button class="btn small primary" form="plan-[^"]+">Do it<\/button>/);
    assert.doesNotMatch(h, /plan-notes|it can't do/);
    assert.match(h, /placeholder="Say what to change…"/);

    plan.plan = [];
    h = renderRequest(r, ctx, true).value;
    const flag = h.slice(h.indexOf('data-key="recovery:j-recover"'), h.indexOf("</div>", h.indexOf("reply-recovery")));
    assert.doesNotMatch(flag, /<ul class="plan">|Do it|Do these/);
    assert.match(flag, /<div class="answer"><div class="md">[^]*reply-recovery/);
  });

  it("4. investigate and fix: a running recovery agent is named in the summary line, not counted with the groups, and shown right above the box you typed in", () => {
    const h = expanded("r-20261013-tab-failures");
    const said = "restart the browser_pinnedTabs.js item, it has been waiting for a build slot since this morning";
    const summary = h.slice(0, h.indexOf("</summary>"));
    assert.match(summary, /<span class="rline"[^>]*><span class="needs-you">2 need you/, "what needs you on its own line");
    assert.match(summary, /<span class="rprog"><span class="pbar"[^>]*>[^]*?<\/span><span class="working">1 working<\/span> · <span class="to-review">1 to review<\/span> · <span class="pending">1 pending<\/span><\/span> · answering you<\/span>/);
    assert.ok(!summary.includes('data-key="recovery:j-recover"'), "its answer isn't in the summary");
    const body = h.slice(h.indexOf('<div class="rbody">'));
    const answer = body.indexOf('<div class="action reply" data-key="recovery:j-recover">');
    assert.ok(answer > 0 && answer < body.indexOf('<form class="ask cmd reqask"'), "its answer is in the body, above the box");
    const line = `<div class="jobs"><details class="job" data-fold="job-j-recover-2" data-watch="/api/requests/r-20261013-tab-failures/jobs/j-recover-2/activity" data-live><summary><span class="res run">working on <span class="said" title="${said}">“${said}”</span></span> <span class="sub">Opus · <a href="http://localhost:4242/from-url/${encodeURIComponent("http://factory:4300/api/requests/r-20261013-tab-failures/jobs/j-recover-2/profile")}?thread=0" target="_blank" rel="noopener" title="Its profile, so far">running <span data-since="2026-10-15T08:59:00.000Z">1 min</span></a></span> <form`;
    const at = body.indexOf(line);
    assert.ok(at > 0 && at < body.indexOf('<form class="ask cmd reqask"') && body.indexOf("</details></div>", at) < body.indexOf('<form class="ask cmd reqask"'));
    assert.ok(!body.slice(at + line.length, body.indexOf('<form class="ask cmd reqask"')).includes('<details class="row'), "nothing between it and the box but its own line");
    assert.ok(body.includes(cmd({ cmd: "stop", job: "j-recover-2", request: "r-20261013-tab-failures" })));
    const old = structuredClone(get("r-20261013-tab-failures"));
    delete old.jobs["j-recover-2"].purpose;
    assert.match(renderRequest(old, ctx, true).value, /<span class="res run">answering you<\/span>/, "without a purpose");
  });
  it("4. investigate and fix: a group's jobs under it, Stop on the running ones, an agent's opening on its activity, Reopen on closed groups", () => {
    const h = expanded("r-20261013-tab-failures");
    assert.ok(rowOf(h, "item-i-spinner").includes(cmd({ cmd: "stop", job: "j-inv-spinner", request: "r-20261013-tab-failures" })));
    assert.match(rowOf(h, "item-i-spinner"), /<details class="job" data-fold="job-j-inv-spinner" data-watch="\/api\/requests\/r-20261013-tab-failures\/jobs\/j-inv-spinner\/activity" data-live><summary><span class="res run">investigating<\/span>/);
    assert.doesNotMatch(rowOf(h, "item-i-mute"), /cmd&quot;:&quot;(stop|continue)/);
    const closed = structuredClone(get("r-20261013-tab-failures"));
    closed.items["i-spinner"].state = "left as-is";
    closed.jobs["j-inv-spinner"].endedAt = "2026-10-15T08:00:00.000Z";
    const c = renderRequest(closed, ctx, true).value;
    assert.match(rowOf(c, "item-i-spinner"), /placeholder="Reopen it: tell its author what to do…"/);
    assert.ok(rowOf(c, "item-i-spinner").includes(cmd({ cmd: "continue", request: "r-20261013-tab-failures", item: "i-spinner" })));
    assert.ok(!c.includes(cmd({ cmd: "continue", request: "r-20261013-tab-failures", item: "i-mute" })), "no author session to talk to");
    // Its worktree removed once it closed: reopening restores it.
    closed.jobs["j-rm-spinner"] = { ...closed.jobs["j-inv-spinner"], job: "j-rm-spinner", kind: "script", name: "worktree.ts remove", exitCode: 0 };
    assert.match(rowOf(renderRequest(closed, ctx, true).value, "item-i-spinner"), /placeholder="Reopen it: tell its author what to do…"/);
    const jobs = h.slice(h.indexOf('data-fold="jobs"'));
    assert.match(jobs, /<span class="res ok">answering you<\/span> <span class="sub">Opus · 4 min · <a class="cost" href="http:\/\/localhost:4242\/from-url\/[^"]*%2Fprofile\?thread=0" target="_blank" rel="noopener" title="Its profile">\$0\.88<\/a><\/span>/);
    assert.ok(!jobs.includes(cmd({ cmd: "stop", job: "j-recover", request: "r-20261013-tab-failures" })), "finished jobs can't be stopped");
  });
  it("every ⚑ has a way out: accept after the review limit, retry a failed or stopped job, continue with its author, dismiss any failure, made moot since", () => {
    const D = "r-20261015-downloads-stuck";
    const h = expanded(D);
    const header = h.slice(0, h.indexOf('<div class="rbody"'));
    // A group's ⚑ is on its row, the request's own ones in the header.
    const flag = (key: string) => {
      const at = header.indexOf(`data-key="${key}"`);
      return at >= 0 ? header.slice(at, header.indexOf("</div>", at)) : "";
    };
    const has = (where: string, c: object) => where.includes(cmd(c));
    for (const key of ["failed:j-review-race", "failed:j-fetch", "stopped:j-author-slow"]) {
      assert.equal(flag(key), "", `${key} is on its group's row`);
    }
    const race = rowOf(h, "patch-p-race");
    assert.ok(has(race, { cmd: "accept-review", item: "i-race", request: D }));
    assert.ok(has(race, { cmd: "continue", request: D, item: "i-race" }));
    assert.doesNotMatch(race, />Retry</);
    assert.ok(has(race, { cmd: "dismiss", key: "failed:j-review-race", request: D }));
    const fetch = rowOf(h, "item-i-fetch");
    assert.ok(has(fetch, { cmd: "retry", job: "j-fetch", request: D }));
    assert.ok(has(fetch, { cmd: "continue", request: D, item: "i-fetch" }));
    assert.doesNotMatch(fetch, />Accept the patch as it is</);
    assert.ok(has(fetch, { cmd: "dismiss", key: "failed:j-fetch", request: D }));
    assert.match(fetch, /<span class="state">needs you: fetch test artifacts failed twice<\/span>/);
    assert.match(fetch, /title="Runs fetch test artifacts again">Retry</);
    // A failed script's log is a click away.
    assert.match(fetch, /<a href="\/api\/requests\/r-20261015-downloads-stuck\/jobs\/j-fetch\/log" target="_blank" rel="noopener" title="Its output">log<\/a>/);
    assert.ok(has(fetch, { cmd: "hand-back", request: D, item: "i-fetch" }));
    const slow = rowOf(h, "item-i-slow");
    assert.match(slow, /<span class="state">needs you: the investigation stopped by you<\/span>/);
    assert.match(slow, /<div class="ask-you"><p>You stopped the investigation\. Resume it, tell its author what to do instead, or dismiss this\.<\/p>/);
    assert.match(slow, /title="Its author continues where it stopped">Resume</);
    for (const c of [{ cmd: "retry", job: "j-author-slow", request: D }, { cmd: "continue", request: D, item: "i-slow" }, { cmd: "dismiss", key: "stopped:j-author-slow", request: D }]) {
      assert.ok(has(slow, c), JSON.stringify(c));
    }
    assert.match(flag("stopped:j-plan"), /<span class="flag">Plan try pushes stopped by you<\/span>/);
    assert.ok(has(flag("stopped:j-plan"), { cmd: "retry", job: "j-plan", request: D }));
    assert.ok(has(flag("stopped:j-plan"), { cmd: "dismiss", key: "stopped:j-plan", request: D }));
    assert.doesNotMatch(flag("stopped:j-plan"), /Continue/);
    assert.match(flag("refused:c-12"), /Your comment on the fix was refused<\/span><button[^>]*copyflag[^>]*>⧉<\/button><form[^]*?<\/form><span class="why clamp1" data-expand title="[^"]*">the author of i-nits is running/);
    assert.ok(has(flag("refused:c-12"), { cmd: "dismiss", key: "refused:c-12", request: D }));

    const r = structuredClone(get(D));
    r.jobs["j-push"] = { ...r.jobs["j-fetch"], job: "j-push", item: undefined, name: "try.ts push", purpose: { key: "push:A", what: "push", push: "A" } };
    r.needsUser = [
      { key: "failed:j-push", action: "try.ts push failed (not retried: it may have happened)", detail: "lando", job: "j-push", since: r.createdAt },
      { key: "approve-push:A", action: "Approve try push A", detail: "", since: r.createdAt },
      { key: "note:x", action: "Something to know", detail: "", since: r.createdAt },
    ];
    const h2 = renderRequest(r, ctx).value;
    const flag2 = (key: string) => h2.slice(h2.indexOf(`data-key="${key}"`), h2.indexOf("</div>", h2.indexOf(`data-key="${key}"`)));
    assert.doesNotMatch(flag2("failed:j-push"), />Retry</, "try pushes aren't retried");
    assert.ok(flag2("failed:j-push").includes(cmd({ cmd: "dismiss", key: "failed:j-push", request: D })));
    assert.doesNotMatch(flag2("approve-push:A"), /Dismiss/, "dismissing it would approve the push");
    assert.ok(flag2("note:x").includes(cmd({ cmd: "dismiss", key: "note:x", request: D })));
  });
  it("each group row says in plain words what is happening, what is stuck and what has stalled", () => {
    const h = expanded("r-20261015-downloads-stuck");
    const state = (item: string, html = h) => /<span class="state">(.*?)<\/span><\/summary>/.exec(rowOf(html, `item-${item}`))?.[1];
    assert.match(/<span class="state">(.*?)<\/span>/.exec(rowOf(h, "patch-p-race"))?.[1] ?? "", /^needs you: critical reviews didn&#39;t pass · fixes <b><a href="https:\/\/tests\.firefox\.dev\/test\.html\?test=[^"]*browser_download_race\.js"[^>]*>browser_download_race\.js<\/a><\/b>/, "its draft patch has its patch row, the tests it fixes linked");
    assert.match(rowOf(h, "patch-p-race"), /<\/details><div class="ask-you"><p>Its critical reviews still find problems[^<]*<\/p><ul class="findings"><li>[^<]+<\/li>/, "the question in sight, without opening the row");
    assert.match(rowOf(h, "patch-p-race"), /<span class="st find" title="Needs you"><\/span>/);
    assert.match(rowOf(h, "patch-p-race"), />Accept the patch as it is</);
    assert.ok(rowOf(h, "patch-p-race").includes(cmd({ cmd: "continue", request: "r-20261015-downloads-stuck", item: "i-race" })), "or tell its author what to change");
    assert.equal(state("i-idle"), "stalled: nothing running");
    assert.match(rowOf(h, "item-i-idle"), /title="Resumes its author(?:'|&#39;)s session with your message; its patch then goes through lint and critical review again">Send</);
    assert.ok(rowOf(h, "item-i-idle").includes(cmd({ cmd: "continue", request: "r-20261015-downloads-stuck", item: "i-idle" })));
    const r = structuredClone(get("r-20261015-downloads-stuck"));
    const atCap = renderRequest(r, { ...ctx, runningAgents: 10, maxAgents: 10 }, true).value;
    assert.equal(state("i-idle", atCap), "waiting for an agent (10/10 running)", "not stalled: waiting for a slot");
    const seen = (seenAt: string, held: PlanningPass["held"] = []) => state("i-idle", renderRequest(r, { ...ctx, planning: { seenAt, held } }, true).value);
    assert.equal(seen("2000-01-01T00:00:00Z"), "starting its next job", "planning hasn't seen its latest event yet");
    assert.equal(seen("2999-01-01T00:00:00Z", [{ request: r.id, item: "i-idle", key: "author:i-idle:x", why: "agent start gap" }]), "starting its next job", "planned, held back for a moment");
    assert.equal(seen("2999-01-01T00:00:00Z"), "stalled: nothing running", "seen, and nothing planned for it");
    r.jobs["j-lint-idle"] = { ...r.jobs["j-fetch"], job: "j-lint-idle", item: "i-idle", name: "lint-text.ts commit", error: "cancelled by you", exitCode: -1 };
    r.items["i-idle"].jobs.push("j-lint-idle");
    const stopped = renderRequest(r, ctx, true).value;
    assert.equal(state("i-idle", stopped), "stalled after you stopped its lint message");
    assert.match(rowOf(stopped, "item-i-idle"), /title="Runs lint message again">Retry</);
    assert.match(state("i-nits")!, /^<span class="working">author addressing review nits · <span data-since="2026-10-15T08:58:00.000Z">2 min<\/span><\/span>$/);
    assert.match(rowOf(h, "item-i-review"), /<span class="state"><span class="working">being reviewed by Opus · <span data-since="2026-10-15T08:59:00.000Z">1 min<\/span><\/span><\/span>/);
    assert.equal(state("i-wait"), "waiting for a build slot (0 builds running)");
    assert.equal(state("i-done"), "closed: already fixed by bug 2078564");
    assert.match(h, /<span class="rprog"><span class="pbar"[^>]*>.*?<\/span><span class="working">2 working<\/span>/);
    assert.match(h, /<span class="rline"[^>]*><span class="needs-you">6 need you/);
  });
  it("asks to retry a crashed reviewer, not to resume its author; and shows every ⚑ of a group, each with its answers", () => {
    const D = "r-20261015-downloads-stuck";
    const r = structuredClone(get(D));
    r.jobs["j-rev-idle"] = { ...r.jobs["j-review-race"], job: "j-rev-idle", item: "i-idle", exitCode: 1, endedAt: "2026-10-15T08:00:00.000Z" };
    r.items["i-idle"].jobs.push("j-rev-idle");
    r.needsUser.push(
      { key: "failed:j-rev-idle", action: "review-patch failed", detail: "API error", job: "j-rev-idle", item: "i-idle", since: r.createdAt },
      { key: "note:odd", action: "Something odd", detail: "look at it", item: "i-idle", since: r.createdAt },
    );
    const row = rowOf(renderRequest(r, ctx, true).value, "item-i-idle");
    const ask = row.slice(row.indexOf('<div class="ask-you">'));
    assert.match(ask, /^<div class="ask-you"><p>Critical review failed:<\/p><div class="md"><p>API error<\/p><\/div><p>Retry it, dismiss this, or close it \(if you took care of it yourself\)\.<\/p>/);
    assert.match(ask, /title="Runs critical review again">Retry</);
    assert.doesNotMatch(ask, /Its author|Resume/);
    assert.ok(!ask.includes(cmd({ cmd: "continue", request: D, item: "i-idle" })), "its author has nothing to do with it");
    assert.ok(ask.includes(cmd({ cmd: "hand-back", request: D, item: "i-idle" })));
    assert.match(ask, /<div class="ask-more" data-key="note:odd"><p><b>Also: Something odd<\/b><\/p><div class="md"><p>look at it<\/p><\/div><div class="jobctl"><button[^>]*copyflag[^>]*>⧉<\/button><form[^]*?>Dismiss<\/button>/, "the second ⚑ with its own buttons: a note isn't a take-it");
  });

  it("an author that stopped on an item whose patch is on Phabricator says the patch stays as it is, and can be dismissed", () => {
    const D = "r-20261015-downloads-stuck";
    const r = structuredClone(get(D));
    r.jobs["j-blocked"] = { ...r.jobs["j-author-slow"], job: "j-blocked", exitCode: 0, endedAt: "2026-10-15T08:00:00.000Z" };
    r.items["i-slow"].jobs.push("j-blocked");
    r.patches["p-slow"] = { ...Object.values(r.patches)[0], id: "p-slow", item: "i-slow", revision: 350624 };
    r.needsUser = [...r.needsUser.filter((n) => n.item !== "i-slow"), { key: "failed:j-blocked", action: "The author is blocked", detail: "No way to answer the last comment.", job: "j-blocked", item: "i-slow", since: r.createdAt }];
    const row = rowOf(renderRequest(r, ctx, true).value, "patch-p-slow");
    const ask = row.slice(row.indexOf('<div class="ask-you">'));
    assert.match(ask, /^<div class="ask-you"><p>Its author stopped, D350624 as it was:<\/p>/);
    assert.match(ask, /or dismiss this to keep it as it is\./);
    assert.doesNotMatch(ask, /without a fix/);
    assert.ok(ask.includes(cmd({ cmd: "dismiss", key: "failed:j-blocked", request: D })));
  });

  it("asks whether to keep the skip-ifs whose tests still fail, with Keep them and the talk box", () => {
    const D = "r-20261015-downloads-stuck";
    const r = structuredClone(get(D));
    r.needsUser.push({ key: "keep-skips:j-x", action: "Keep this skip-if? Their tests still fail on try", detail: "a/xpcshell.toml test_a.js os == 'win': boom on fed", job: "j-x", item: "i-idle", since: r.createdAt });
    const row = rowOf(renderRequest(r, ctx, true).value, "item-i-idle");
    const text = "Yes, keep them: put exactly those skip-ifs back in your removal commit, change nothing else, and report it as `removal`; if that leaves it nothing to remove, drop it and report without `removal`.";
    assert.ok(row.includes(cmd({ cmd: "continue", item: "i-idle", text, request: D })), "Keep them sends its canned answer");
    assert.match(row, /title="Those failures stay unfixed, skipped as before">Keep them</);
    assert.ok(row.includes(cmd({ cmd: "continue", request: D, item: "i-idle" })), "or tell its author something else");
    assert.doesNotMatch(row, />(Dismiss|Close)</);
  });

  it("a row asking you something shows how we know at its usual place, its files linked, without opening it; not in the question", () => {
    const D = "r-20261015-downloads-stuck";
    const r = structuredClone(get(D));
    const i = r.items["i-idle"];
    i.investigation = { state: "not reproduced", summary: "s", cause: "c", verification: "v", commits: [], landsAfter: [], feedback: [], evidence: [{ source: "log", finding: "x" }], reproduction: { reproduced: false, before: "0/6" }, files: { evidence: "notes/evidence.md", reproduction: "notes/reproduction.md" } } as typeof i.investigation;
    r.needsUser.push({ key: "failed:j-x", action: "Something to decide", detail: "d", job: "j-x", item: "i-idle", since: r.createdAt });
    const h = renderRequest(r, ctx, true).value;
    const asks = h.slice(h.lastIndexOf('<div class="asks">', h.indexOf('id="item-i-idle"')));
    const summary = asks.slice(0, asks.indexOf("</summary>"));
    assert.match(summary, /<span class="trust"><a href="\/requests\/[^"]+\/items\/i-idle\/files\/evidence"[^>]*>Evidence<\/a>: log · <span class="bad"><a href="[^"]+\/files\/reproduction"[^>]*>Not reproduced<\/a><\/span>/);
    const ask = asks.slice(asks.indexOf('<div class="ask-you">'));
    assert.doesNotMatch(ask.slice(0, ask.indexOf('<div class="jobctl">')), /Not reproduced/);
    assert.match(readFileSync(resolve(import.meta.dirname, "../server/style.css"), "utf8"), /div\.asks > details\.row > summary > \.trust \{ display: block; \}/, "shown closed");
  });

  it("a follow-up bug to file: its form, not assigned to you, the box for its number, and Don't file it", () => {
    const D = "r-20261015-downloads-stuck";
    const r = structuredClone(get(D));
    const bugDraft = { product: "Firefox", component: "Address Bar", summary: "Other callers leak", description: "d" };
    r.needsUser.push({ key: "follow-up-bug:j-x:0", action: "File the follow-up bug the reviewer asked for", detail: "Other callers leak (Firefox :: Address Bar), for comment 7", item: "i-idle", bugDraft, since: r.createdAt });
    const row = rowOf(renderRequest(r, { ...ctx, bugzillaEmail: "me@mozilla.com" }, true).value, "item-i-idle");
    const link = row.match(/<a class="btn small" href="([^"]*)"[^>]*>Bug to file ↗<\/a>/)![1].replaceAll("&amp;", "&");
    const params = new URL(link).searchParams;
    assert.deepEqual([params.get("short_desc"), params.get("component"), params.get("assigned_to"), params.get("bug_status")], ["Other callers leak", "Address Bar", null, null]);
    assert.ok(row.includes(cmd({ cmd: "follow-up-bug", request: D, item: "i-idle", key: "follow-up-bug:j-x:0" })));
    assert.match(row, />Don&#39;t file it</);
  });

  it("shows a fix of two patches as one row, a line per patch in sight, its question asked once", () => {
    const T = "r-20261013-tab-failures";
    const r = structuredClone(get(T));
    r.patches["p-close2"] = { ...r.patches["p-close"], id: "p-close2", sha: "e".repeat(40), title: "Bug 2 - Second part, r=dao." };
    const st = Object.values(r.stacks).find((x) => x.order.includes("p-close"));
    if (st) st.order.splice(st.order.indexOf("p-close") + 1, 0, "p-close2");
    r.needsUser.push({ key: "note:close", action: "Something odd", detail: "look at it", item: "i-close", since: r.createdAt });
    const h = renderRequest(r, ctx, true).value;
    const fix = fixOf(h, "fix-i-close");
    const rows = fix.split('<details class="row').slice(1);
    assert.equal(rows.length, 3, "a row per patch, then the fix's");
    assert.equal(fix.split('class="st ').length - 1, 1, "one icon");
    assert.match(rows[0], /^(?: you)? b-[a-z-]+" data-patch="p-close" data-fold="fix-i-close\/p-close"><summary><span class="st [^]*<span class="patchline" id="patch-p-close" data-patch="p-close">/);
    assert.match(rows[1], /^(?: you)? b-[a-z-]+" data-patch="p-close2" data-fold="fix-i-close\/p-close2"><summary><span><\/span>[^]*<span class="patchline" id="patch-p-close2" data-patch="p-close2">[^]*Second part/, "each patch on a line of its own");
    assert.match(rows[2], /^(?: you)? b-[a-z-]+" data-fix="i-close" data-fold="fix-i-close"><summary><span><\/span>[^]*<span class="state">[^]*fixes <b>/, "then what it fixes, once");
    assert.equal(h.split('<div class="ask-you">').length - 1 - (renderRequest(get(T), ctx, true).value.split('<div class="ask-you">').length - 1), 1, "its question once");
    assert.doesNotMatch(h, /<details class="row[^"]*" id="patch-p-close/, "no row of their own");
    // A filed bug they share, on each line.
    assert.equal(fix.split('class="pbug"').length - 1, 2, "on each line");
    assert.doesNotMatch(fix, /same bug/);
  });

  it("opens a patch of a fix of two under its own line, and the fix's own parts under its line", () => {
    const T = "r-20261013-tab-failures";
    const r = structuredClone(get(T));
    r.patches["p-close2"] = { ...r.patches["p-close"], id: "p-close2", sha: "e".repeat(40), title: "Bug 2 - Second part, r=dao.", testPlan: undefined, review: undefined };
    const st = Object.values(r.stacks).find((x) => x.order.includes("p-close"));
    if (st) st.order.splice(st.order.indexOf("p-close") + 1, 0, "p-close2");
    const fix = fixOf(renderRequest(r, { ...ctx, openFolds: new Map([[T, new Set(["fix-i-close", "fix-i-close/p-close2"])]]) }, true).value, "fix-i-close");
    const rows = fix.split('<details class="row').slice(1);
    assert.match(rows[0], /data-fold="fix-i-close\/p-close"><summary>[^]*<div class="rowbody"><div class="lazy"/, "closed, its parts loaded once opened");
    assert.match(rows[1], /data-fold="fix-i-close\/p-close2" open><summary>[^]*Second part[^]*<div class="rowbody">[^]*No test plan, review or comment on this patch yet/, "open, as you left it");
    assert.match(rows[2], /data-fold="fix-i-close" open><summary>[^]*fixes <b>[^]*<div class="rowbody">[^]*What the factory did/);
    assert.equal(fix.split('id="patch-p-close2"').length - 1, 1, "its anchor once");
  });

  it("renders a long diff you showed whole shown", () => {
    const long = `diff --git a/x.js b/x.js\n${"+added\n".repeat(40)}`;
    const h = renderRequest(get("r-20261005-newtab"), { ...ctx, interdiff: () => long, openFolds: new Map([["r-20261005-newtab", new Set(["patch-p-sponsored", "interdiff-p-sponsored"])]]) }, true).value;
    assert.match(h, /<div class="clip shown" data-fold="interdiff-p-sponsored">/);
  });

  it("asks you when its author disagrees with your message, with Tell it again, Go ahead and Close", () => {
    const D = "r-20261015-downloads-stuck";
    const r = structuredClone(get(D));
    r.needsUser.push({ key: "disagrees:j-author-nits", action: "Its author disagrees with you", detail: "there is no product leak", job: "j-author-nits", item: "i-nits", since: r.createdAt });
    r.jobs["j-author-nits"].endedAt = "2026-10-15T08:59:00.000Z";
    const row = rowOf(renderRequest(r, ctx, true).value, "item-i-nits");
    assert.match(row, /<span class="state">needs you: Its author disagrees with you<\/span>/);
    assert.match(row, /<p>Its author didn't do what you asked:<\/p><div class="md"><p>there is no product leak<\/p><\/div>/);
    assert.ok(row.includes(cmd({ cmd: "dismiss", key: "disagrees:j-author-nits", request: D })));
    assert.ok(row.includes(cmd({ cmd: "hand-back", request: D, item: "i-nits" })));
    assert.match(row, />Go ahead with its patch</);
  });

  it("maps every state, with nothing running, to a sentence: stalled when something should run", () => {
    const i = structuredClone(get("r-20261015-downloads-stuck").items["i-done"]);
    const shouldRun = ITEM_STATES.filter((s) => IDLE[s].active);
    assert.deepEqual(shouldRun, ["investigating", "fix verified locally", "in critical review", "review findings", "addressing review comments", "blocked"]);
    for (const s of ITEM_STATES.filter((x) => !IDLE[x].active)) {
      assert.doesNotMatch(IDLE[s].text({ ...i, state: s }, 2), /^(not started|in stack|in try|reviewed|left as-is|handed back)$/, s);
    }
    assert.equal(IDLE["waiting for a build slot"].text(i, 3), "waiting for a build slot (3 builds running)");
    const job = { ...get("r-20261015-downloads-stuck").jobs["j-author-nits"] };
    assert.equal(runningSentence(job), "author addressing review nits");
    assert.equal(runningSentence({ ...job, purpose: undefined }), "investigating");
    assert.equal(runningSentence({ ...job, name: "review-patch", model: "sonnet" }), "being reviewed by Sonnet");
    assert.equal(runningSentence({ ...job, name: "worktree.ts create --tests a" }), "building its worktree");
    assert.equal(runningSentence({ ...job, name: "failures.ts cluster" }), "group test failures by message");
  });

  it("a patch whose critical review hasn't passed has its patch row, without a bug to file", () => {
    const r = structuredClone(get("r-20261013-tab-failures"));
    r.patches["p-drag"] = {
      id: "p-drag",
      item: "i-drag",
      sha: "d".repeat(40),
      worktree: "/build/worktrees/drag",
      title: "Bug XXXXXXX - Close the drag session on failure, r=dao.",
      bug: null,
      bugDraft: { product: "Firefox", component: "Tabbed Browser", summary: "Drag session left open", description: "d" },
      deps: [],
      replyDrafts: [],
    };
    const h = renderRequest(r, ctx, true).value;
    // A line of its own, as a reviewed patch has, with its bug to file only once its critical review passed.
    assert.match(rowOf(h, "patch-p-drag"), /<span class="name" title="[^"]*"><span class="bug none" title="To file once its critical review passes">bug to file<\/span><span class="ptitle">Close the drag session on failure/);
    assert.doesNotMatch(h, /data-item="i-drag"/, "instead of its group's row");
    assert.match(h, /data-patch="p-close"/, "a reviewed patch replaces its group's row");
    assert.doesNotMatch(h, /data-item="i-close"/);
    assert.doesNotMatch(h, /Drag\+session\+left\+open/, "no Bug to file link");
    r.items["i-drag"].state = "blocked";
    assert.doesNotMatch(renderRequest(r, ctx, true).value, /Drag\+session\+left\+open/, "blocked after the review limit: still a draft");
    r.items["i-drag"].state = "reviewed";
    const reviewed = renderRequest(r, ctx, true).value;
    assert.match(rowOf(reviewed, "patch-p-drag"), /<span class="name" title="[^"]*"><a class="bug tofile" data-patch="p-drag" href="https:\/\/bugzilla\.mozilla\.org\/enter_bug\.cgi\?[^"]*Drag\+session\+left\+open[^"]*"[^>]*>Bug to file<\/a><span class="ptitle">Close the drag session/);
    assert.match(reviewed, /<span class="to-review">2 to review<\/span>/);
  });
  it("numbers the try pushes made in the order they went out, whatever they're for; not those planned", () => {
    const r = structuredClone(get("r-20261010-xpcshell-cwd"));
    const dry = (push: string, stack: string) =>
      ({ job: `j-dry-${push}`, kind: "script", name: "try.ts dry-run", purpose: { key: `dry-run:${push}`, what: "dry-run", push, stack }, startedAt: r.createdAt }) as unknown as RequestState["jobs"][string];
    r.pushes = {};
    r.stacks = { root: { ...Object.values(r.stacks)[0], id: "root" } };
    r.pushChanges = {};
    for (const [id, stack] of [["root-a62d-1", "root"], ["root-b71e-1", "root"], ["root-b71e-1-v1", "root"]]) {
      r.pushes[id] = { id, purpose: "verify", command: [] };
      r.jobs[`j-dry-${id}`] = dry(id, stack);
    }
    r.pushes["root-a62d-1"].rev = "abc";
    r.pushes["root-a62d-1"].number = 1;
    r.items["i-prefs"].group.tests = ["dom/test/test_windowminmaxsize.xhtml"];
    r.pushes["prefs-ask-1234"] = { id: "prefs-ask-1234", purpose: "Run the DEBUG commit's logging on Linux", command: [] };
    r.pushes.initial = { id: "initial", purpose: "", command: [] };
    r.needsUser.push({ key: "approve-push:root-b71e-1-v1", action: "Approve try push root-b71e-1-v1", detail: "6 tasks · why", push: "root-b71e-1-v1", since: r.createdAt });
    const h = renderRequest(r, ctx, true).value;
    assert.match(rowOf(h, "push-root-a62d-1"), /<span class="name" title="[^"]*">push 1: /);
    assert.match(rowOf(h, "push-root-b71e-1"), /<span class="name" title="[^"]*">planned push: /);
    assert.match(rowOf(h, "push-prefs-ask-1234"), /<span class="name" title="[^"]*">planned push: /);
    assert.equal(flagText(r, r.needsUser.at(-1)!), "Approve planned push", "its flag names it the same way");
  });

  it("a try push of the stack you asked for says what it waits for, until a push is planned since", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    const st = Object.values(r.stacks)[0];
    const item = r.items[r.patches[st.order[0]].item!];
    item.state = "in critical review";
    r.verifyAsked = ["the BrowserTestUtils change, across browser-chrome"];
    r.verifyAskedAt = ["2026-11-26T12:00:00.000Z"];
    const line = () => /<div class="asked-push">[^]*?<\/div>/.exec(renderRequest(r, ctx, true).value)?.[0];
    assert.equal(line(), `<div class="asked-push">You asked for a try push of the stack: “the BrowserTestUtils change, across browser-chrome” <span class="sub">· planned once ${groupLabel(r, item)} (in critical review) is settled</span></div>`);
    // One waiting only for your answer doesn't hold it up.
    item.state = "fix verified locally";
    r.needsUser.push({ key: "question:j-q", action: "Its author asks you", detail: "?", item: item.id, job: "j-q", since: r.createdAt });
    assert.match(line()!, /· not being planned, though nothing it waits for is left: tell the factory below</, "nothing planning it: said, not hidden");
    r.jobs["j-plan"] = { job: "j-plan", kind: "agent", name: "plan-try-pushes", cwd: "/wt", cmd: [], startedAt: "2026-11-26T12:01:00.000Z", purpose: { key: "plan:verify:root:x:ask1", what: "plan-pushes", stack: st.id } } as never;
    assert.match(line()!, /· being planned</);
    // A push its author asked for goes first: being planned…
    r.jobs["j-plan"] = { ...r.jobs["j-plan"], item: item.id, purpose: { key: "plan:asked:x", what: "plan-pushes", item: item.id } } as never;
    assert.ok(line()!.includes(`· planned after the try push ${groupLabel(r, item)}&#39;s author asked for, being planned now<`));
    // …then for you to approve, which doesn't hold yours up.
    delete r.jobs["j-plan"];
    r.needsUser.push({ key: "approve-push:asked-1", action: "Approve try push asked-1", detail: "", item: item.id, push: "asked-1", since: r.createdAt });
    r.needsUser = r.needsUser.filter((n) => n.key !== "question:j-q");
    assert.match(line()!, /· not being planned, though nothing it waits for is left/);
    r.pushes["root-ask1-abcd-1"] = { id: "root-ask1-abcd-1", purpose: "verify", command: [], plannedAt: "2026-11-26T12:05:00.000Z" };
    assert.equal(line(), undefined, "planned");
  });

  it("shows a planned push's dry-run warnings on its row, without its task count and purpose again", () => {
    const r = structuredClone(get("r-20261010-xpcshell-cwd"));
    const n = r.needsUser.find((x) => x.key === "approve-push:A")!;
    n.detail = `312 tasks · ${r.pushes.A.purpose} · --chemspill-priority is set · Large push: 312 tasks`;
    const h = renderRequest(r, ctx, true).value;
    assert.match(rowOf(h, "push-A"), /<span class="state">waiting for your approval · each job run 5 times<\/span><span class="warn">⚠ --chemspill-priority is set · Large push: 312 tasks<\/span><\/summary>/);
    assert.doesNotMatch(rowOf(h, "push-B"), /class="warn"/, "no warnings");
    r.pushes.A.purpose = "";
    n.detail = "312 tasks · chunks: xpcshell-1, xpcshell-2";
    assert.match(rowOf(renderRequest(r, ctx, true).value, "push-A"), /<span class="warn">⚠ chunks: xpcshell-1, xpcshell-2<\/span>/, "without a purpose");
  });

  it("shows a refused command as a ⚑ you can dismiss", () => {
    const r = structuredClone(get("r-20261013-tab-failures"));
    r.needsUser = [];
    r.refused = [{ key: "refused:c-7", command: "c-7", cmd: "start-agent", detail: "start-agent only starts a new investigate-and-fix on an item that already had one", t: r.createdAt }];
    const h = renderRequest(r, ctx).value;
    assert.match(h, /<details class="req needs"/);
    assert.match(h, /<span class="flag">Your restart of the investigation was refused<\/span><button[^>]*copyflag[^>]*>⧉<\/button><form[^]*?<\/form><span class="why clamp1" data-expand title="[^"]*">start-agent only starts a new investigate-and-fix on an item that already had one<\/span>/, "its title and button first, the reason under them");
    assert.ok(h.includes(`data-copy-text="Your restart of the investigation was refused (command c-7)\nstart-agent only starts a new investigate-and-fix on an item that already had one\n\nrequest: ${r.id}\nkey: refused:c-7"`), "⧉ copies what it says and what it's about");
    assert.ok(h.includes(cmd({ cmd: "dismiss", key: "refused:c-7", request: "r-20261013-tab-failures" })));
  });

  it("a group waiting for a try repro shows its DEBUG commits, with a link to view them", () => {
    const r = structuredClone(get("r-20261013-dom-indexeddb"));
    const i = r.items["i-idb-upgrade"];
    i.state = "waiting for a try repro";
    i.lastReport = { prompt: "investigate-and-fix", report: { state: "needs a try repro", commits: ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"] }, job: "j-1" };
    const row = rowOf(renderRequest(r, ctx, true).value, "item-i-idb-upgrade");
    assert.match(row, /Its DEBUG commits \(aaaaaaaaaaaa, bbbbbbbbbbbb\) go to try on top of the stack's next push\. <a href="\/requests\/r-20261013-dom-indexeddb\/items\/i-idb-upgrade\/debug"/);
    assert.match(row, /<span class="end">[^]*?<a href="\/requests\/r-20261013-dom-indexeddb\/items\/i-idb-upgrade\/debug"[^>]*>review<\/a>/, "in its row's corner too");
    assert.ok(row.includes(cmd({ cmd: "push-debug", item: "i-idb-upgrade", request: r.id })), "Push now, without waiting for the stack");
    // In its ⋯ menu, saying what it pushes.
    assert.match(row, /<details class="menu">[^]*title="Plans a try push now of its DEBUG commits \([0-9a-f, ]+\)[^"]*">Try push of its DEBUG commits<\/button>/);
    // Named by its DEBUG commits, its tests linked in its state.
    const titles: Record<string, string> = { aaaaaaaaaaaaaaaa: "DEBUG - Log the upgrade", bbbbbbbbbbbbbbbb: "DEBUG - Log the open" };
    const named = rowOf(renderRequest(r, { ...ctx, commitTitle: (sha) => titles[sha] }, true).value, "item-i-idb-upgrade");
    assert.match(named, /<span class="name"[^>]*><span class="patchlines"><span class="patchline">[^]*?<span class="pname" title="DEBUG - Log the upgrade">DEBUG - Log the upgrade<\/span>[^]*?<span class="pname" title="DEBUG - Log the open">DEBUG - Log the open<\/span>/, "a line each");
    assert.match(named, /<span class="state">[^<]* · for <b><a href="https:\/\/tests\.firefox\.dev\/test\.html\?test=[^"]+"/);
    // Once a push of their own is planned, it says so instead.
    r.jobs["j-2"] = { ...r.jobs[Object.keys(r.jobs)[0]], job: "j-2", startedAt: "2099-01-01T00:00:00.000Z", purpose: { key: "plan:debug:abc123", what: "plan-pushes", items: ["i-idb-upgrade"], onto: "central" } };
    r.pushes["debug-abc123-1"] = { id: "debug-abc123-1", purpose: "repro", command: [] };
    const planned = rowOf(renderRequest(r, ctx, true).value, "item-i-idb-upgrade");
    assert.match(planned, /go to try in a push of their own \(debug-abc123-1\)\./);
    // Still there: another push, of other jobs; one waiting for your approval it replaces.
    assert.match(planned, />Try push of its DEBUG commits<\/button>/);
    r.needsUser.push({ key: "approve-push:debug-abc123-1", action: "Approve", detail: "", t: "2099-01-01T00:00:00.000Z" } as never);
    assert.match(rowOf(renderRequest(r, ctx, true).value, "item-i-idb-upgrade"), /title="Replaces push debug-abc123-1, waiting for your approval[^"]*">Plan its DEBUG push again<\/button>/);
    // An item with a patch (back from a backout) shows them on its patch's row.
    r.patches["p-idb"] = { id: "p-idb", item: "i-idb-upgrade", sha: "f00", worktree: "/wt", title: "Bug 1 - Fix it, r=x.", bug: 1, revision: 9, deps: [], replyDrafts: [] } as never;
    const patchRow = rowOf(renderRequest(r, ctx, true).value, "patch-p-idb")!;
    assert.match(patchRow, /<details class="menu">[^]*>Plan its DEBUG push again<\/button>[^]*go to try in a push of their own \(debug-abc123-1\)\./);
  });

  it("a stack's patch that its author dropped from its fix shows under dropped", () => {
    const r = structuredClone(get("r-20261010-xpcshell-cwd"));
    const st = Object.values(r.stacks)[0];
    const p = r.patches[st.order[0]];
    r.patches[`${p.id}-2`] = { ...p, id: `${p.id}-2`, title: "Bug XXXXXXX - The commit it dropped, r=smaug." };
    st.order.push(`${p.id}-2`);
    r.items[p.item!].commitCount = 1;
    const h = renderRequest(r, ctx, true).value;
    assert.match(h, /<summary>1 commit dropped by its author<\/summary><div class="rows">[^]*The commit it dropped/);
    // Its item closed: its patches go with it under Closed, not under dropped.
    r.items[p.item!].state = "left as-is";
    const closed = renderRequest(r, ctx, true).value;
    assert.doesNotMatch(closed, /dropped by its author/);
  });

  it("an open group can be closed from its row", () => {
    const h = expanded("r-20261013-dom-indexeddb");
    assert.ok(rowOf(h, "item-i-idb-upgrade").includes(cmd({ cmd: "hand-back", request: "r-20261013-dom-indexeddb", item: "i-idb-upgrade" })));
  });

  it("7. bugs: the patch's Bug to file link, and the paste-number/comment box hanging from it", () => {
    const h = expanded("r-20261010-xpcshell-cwd");
    const row = rowOf(h, "patch-p-copydir");
    assert.match(row, /<a class="bug tofile" data-patch="[^"]*" href="https:\/\/bugzilla\.mozilla\.org\/enter_bug\.cgi\?product=Core&amp;component=XPCOM&amp;short_desc=CopyDirectoryTo\+leaves/);
    assert.match(row, /blocked=2081200/);
    assert.doesNotMatch(row, /assigned_to/, "no Bugzilla email configured");
    // Followed, it's what bug-watch.js looks for once you're back.
    const data = JSON.parse(row.match(/<a class="bug tofile" data-patch="p-copydir" href="[^"]*" data-bug-draft="([^"]*)"/)![1].replaceAll("&quot;", '"').replaceAll("&#39;", "'"));
    assert.deepEqual(data, { request: "r-20261010-xpcshell-cwd", patch: "p-copydir", summary: "CopyDirectoryTo leaves a read-only source directory's contents behind", title: data.title });
    assert.doesNotMatch(data.title, /^Bug /);
    const mine = rowOf(renderRequest(source.getRequest("r-20261010-xpcshell-cwd")!, { ...ctx, bugzillaEmail: "me@mozilla.com" }, true).value, "patch-p-copydir");
    assert.match(mine, /&amp;assigned_to=me%40mozilla\.com&amp;bug_status=ASSIGNED/, "yours to attach its patch to");
    assert.match(row, /<\/summary><div class="under"><div class="box tofile">\n    <h4>Core::XPCOM · “CopyDirectoryTo leaves a read-only source directory&#39;s contents behind”/, "first in the body: clicking in it doesn't fold the row");
    assert.match(row, /<\/div><div class="lines"><span class="state">[^]*?fixes <b>/, "its state under it");
    assert.ok(row.includes(cmd({ cmd: "set-bug", request: "r-20261010-xpcshell-cwd", patch: "p-copydir" })));
    assert.equal((row.match(/name="bugOrText"/g) ?? []).length, 1, "the ⚑'s buttons are the bug box");
    // Another ⚑ of its item raised first (a follow-up bug its author suggests): asked, with its buttons; filing its bug isn't asked again.
    const two = structuredClone(source.getRequest("r-20261010-xpcshell-cwd")!);
    const item = two.patches["p-copydir"].item!;
    assert.ok(two.needsUser.some((n) => n.key.startsWith("file-bug:p-copydir")));
    two.needsUser.unshift({ key: "follow-up-bug:j-x:0", action: "File the follow-up bug its author suggests", detail: "Other callers leak", item, bugDraft: { product: "Core", component: "XPCOM", summary: "Other callers leak", description: "d" }, since: two.createdAt });
    const both = rowOf(renderRequest(two, ctx, true).value, "patch-p-copydir");
    assert.ok(both.includes(cmd({ cmd: "follow-up-bug", request: "r-20261010-xpcshell-cwd", item, key: "follow-up-bug:j-x:0" })));
    assert.doesNotMatch(both, /Also: File the bug for/);

    const r = structuredClone(source.getRequest("r-20261010-xpcshell-cwd")!);
    r.jobs["j-revise"] = { job: "j-revise", kind: "agent", name: "revise-bug-draft", purpose: { key: "revise-draft:p-copydir:c-1", what: "revise-draft", patch: "p-copydir", reason: "use `backticks`" }, startedAt: "2026-10-15T08:00:00.000Z", endedAt: "2026-10-15T08:00:06.000Z", exitCode: 0, outcome: "Which functions?" } as RequestState["jobs"][string];
    assert.match(rowOf(renderRequest(r, ctx, true).value, "patch-p-copydir"), /<div class="revisions"><div class="sub">Revised after your comment “use `backticks`” · [^<]*<div class="answer"><b>It answered:<\/b> <div class="md"><p>Which functions\?<\/p><\/div><\/div>/);
  });
  it("5. stack: patches in stack order, deps, effort and value", () => {
    const h = expanded("r-20261010-xpcshell-cwd");
    // Its top first, as on Phabricator.
    const order = ["p-fixture", "p-copydir", "p-storage", "p-prefs"].map((p) => h.indexOf(`data-patch="${p}"`));
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.ok(order[0] > 0);
    assert.match(h, /<span class="bug missing" title="[^"]*">no bug yet<\/span><span class="ptitle">Save the prefs file of test_libPrefs\.js in the temp dir, r=gstoll\./, "only annotation patches go under the meta bug");
    const r = structuredClone(get("r-20261010-xpcshell-cwd"));
    r.patches["p-prefs"].item = "i-annotations";
    assert.match(renderRequest(r, ctx, true).value, /<span class="bug none" title="Goes under the meta bug">meta bug<\/span><span class="ptitle">Save the prefs file/);
    assert.match(h, /⛔ hard: needs “Make nsLocalFile::CopyDirectoryTo/);
    assert.match(h, /🔗 soft: needs a newer sqlite on the try builders \(the vacuum test is slow without it\)/);
    assert.match(rowOf(h, "patch-p-prefs"), /<h4 class="part">The failure<\/h4><div class="partbody"><div class="failure">Test wrote into its own directory · 31 failures\/week · <a href="https:\/\/tests\.firefox\.dev\/test\.html\?test=storage%2Ftest%2Funit%2Ftest_libPrefs\.js"[^>]*>rates on tests\.firefox\.dev ↗<\/a><\/div><div class="sub">linux64\/debug, windows11-64\/opt<\/div>/);
    assert.match(rowOf(h, "patch-p-prefs"), /<span class="onhover"><span>review effort 1\/5<\/span>/);
    assert.match(h, /<div class="failure">[^<]* · 40 failures\/week · /);
    assert.doesNotMatch(h, /Allow one try push/);
    assert.match(h, /href="\/requests\/r-20261010-xpcshell-cwd\/stacks\/storage-unit\/review"/);
  });
  it("6. verify on try: one row per push, planned ones with Approve and Approve both, finished ones with their result", () => {
    const h = expanded("r-20261010-xpcshell-cwd");
    assert.match(rowOf(h, "push-A"), /<span class="name" title="Same configs[^"]*">planned push: Same configs and paths as the un-skip push/);
    assert.match(h, /<h3 class="sec-head"><span class="sec-name">Try pushes \(\d+\)<\/span>(?:<span class="checks[^]*?<\/span><\/span>)?<span class="sec-controls"><form[^]*?>Approve both<\/button><\/form><\/span><\/h3>/);
    const done = Object.values(get("r-20261010-xpcshell-cwd").pushes).find((p) => p.result === "failures")!;
    assert.match(rowOf(h, `push-${done.id}`), /<span class="state">291 failures, 12 groups<\/span>/);
    assert.ok(h.indexOf('id="push-A"') > h.indexOf('data-fold="jobs"'), "after the Tasks");
  });

  it("each row's state on its left edge, as in the progress bar; landed rows in their own compact list", () => {
    const h = expanded("r-20261001-mouse-button");
    assert.match(h, /<details class="row[^"]* b-(landable|ready|landed)" id="patch-/);
  });

  it("6. verify on try: the pushes waiting for you, then running, then the 5 latest finished, the rest and those declined folded", () => {
    const r = structuredClone(get("r-20261010-xpcshell-cwd"));
    r.pushes = {};
    const push = (id: string, extra: Partial<RequestState["pushes"][string]> = {}) => (r.pushes[id] = { id, purpose: id, command: [], ...extra });
    for (let n = 1; n <= 7; n++) push(`f${n}`, { rev: `r${n}`, url: "u", result: "green", summary: "green" });
    push("d1", { declined: "no" });
    push("d2", { declined: "replaced", withdrawn: true });
    push("run", { rev: "rr", url: "u" });
    push("wait");
    r.needsUser.push({ key: "approve-push:wait", action: "a", detail: "d", push: "wait", since: r.createdAt });
    const h = renderRequest(r, ctx, true).value;
    const body = h.slice(h.indexOf('<span class="sec-name">Try pushes'));
    const ids = [...body.matchAll(/<details class="row[^"]*" id="push-([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(ids.slice(0, 7), ["wait", "run", "f7", "f6", "f5", "f4", "f3"], "newest first");
    assert.ok(body.indexOf('<details class="fold rest" data-fold="finished-rest"><summary>+2 more</summary>') > body.indexOf('id="push-f3"'));
    // Those declined or withdrawn come after the rest, inside its fold, a line each until hovered.
    const more = body.slice(body.indexOf('data-fold="finished-rest"'));
    assert.match(more, /id="push-f1"[^]*<details class="fold declined" data-fold="declined-pushes"><summary>2 declined or withdrawn<\/summary>/);
    assert.doesNotMatch(body, /finished try push/);
    // Fewer than 5 finished: right after them.
    for (const id of ["f1", "f2", "f3"]) delete r.pushes[id];
    const few = renderRequest(r, ctx, true).value;
    assert.doesNotMatch(few, /finished-rest/);
    assert.match(few, /id="push-f4"[^]*?<\/details><\/div><details class="fold declined" data-fold="declined-pushes">/);
  });

  it("6. verify on try: a push's row names it by its few-word title, its full purpose in its tooltip", () => {
    const r = structuredClone(get("r-20261010-xpcshell-cwd"));
    r.pushes.A.title = "Verify the browser_tab_groups.js fix";
    assert.match(rowOf(renderRequest(r, ctx, true).value, "push-A"), /<span class="name" title="Same configs[^"]*">planned push: Verify the browser_tab_groups\.js fix<\/span>/);
  });

  it("6. verify on try: a revised push says what you asked and what its planner answered", () => {
    const r = structuredClone(get("r-20261010-xpcshell-cwd"));
    r.pushes.old = { id: "old", purpose: "p", command: [], declined: "add the other patch", replan: true };
    r.pushes.A.revises = ["old"];
    r.jobs["j-rev"] = { job: "j-rev", kind: "agent", name: "plan-try-pushes", cmd: [], cwd: "", pid: 1, pidStartTime: 1, startedAt: "2026-10-16T07:00:00.000Z", endedAt: "2026-10-16T07:01:00.000Z", exitCode: 0, outcome: "It isn't in this branch: it can't be added.", purpose: { key: "plan:x:revise:1", what: "plan-pushes", pushes: ["old"] } };
    assert.match(rowOf(renderRequest(r, ctx, true).value, "push-A"), /<span class="trust">revised after you said <span class="said">“add the other patch”<\/span> · <b>its planner:<\/b> It isn&#39;t in this branch: it can&#39;t be added\.<\/span>/);
  });

  it("6. verify on try: a running push shows its progress", () => {
    const h = expanded("r-20261005-newtab");
    assert.match(h, /<span class="state">412\/440, 0 failures<\/span>/);
  });

  it("7. meta bug: Bug to file, paste box and the checks blocking submission", () => {
    const h = expanded("r-20261008-permissions");
    assert.match(h, /Meta: Bug to file ↗/);
    assert.ok(h.includes(cmd({ cmd: "set-bug", request: "r-20261008-permissions", patch: "meta" })));
    assert.match(h, /<span class="bad">2 patches still say Bug XXXXXXX<\/span>/);
    assert.match(h, /<span class="bad">waits for your review of 3 patches<\/span>/);
    assert.match(h, /data-mozphab="[^"]*" disabled title="[^"]*waits for your review of 3 patches[^"]*">moz-phab submit<\/button><button [^>]*data-copy="mozphab-r-20261008-permissions-[^"]*"[^>]* disabled/, "not before you approved them");
    const r = approvedAll(get("r-20261008-permissions"));
    assert.match(renderRequest(r, ctx, true).value, /data-mozphab="[^"]*" title="Runs it here[^"]*">moz-phab submit<\/button>/, "the other checks inform, you decide");
  });

  it("asks for your review of each patch before submitting, and says which are ready", () => {
    const r = approvedAll(get("r-20261007-focus"));
    r.patches["p-focus"].approved = { sha: "1".repeat(40), fingerprint: "fp", t: r.createdAt };
    assert.match(rowOf(renderRequest(r, { ...ctx, fingerprint: () => "other" }, true).value, "patch-p-focus"), /<span class="sub"[^>]*>changed since you approved it<\/span>/);
    assert.match(renderRequest(r, { ...ctx, fingerprint: () => "other" }, true).value, /<span class="bad">waits for your review of 1 patch<\/span>/);
    assert.match(rowOf(renderRequest(r, { ...ctx, fingerprint: (s) => (s === r.patches["p-focus"].sha ? "fp" : undefined) }, true).value, "patch-p-focus"), /<span class="approved"[^>]*>ready<\/span>/, "rebased, the same fingerprint");
    delete r.patches["p-focus"].approved;
    r.needsUser = [{ key: "approve:focus:1234", action: "Review and approve each patch in stack-viewer", detail: "0 of 1 approved", stack: "focus", since: r.createdAt }];
    const h = renderRequest(r, ctx, true).value;
    assert.match(rowOf(h, "patch-p-focus"), /needs your review/);
    assert.match(h, /<div class="action" data-key="approve:focus:1234"><span class="flag">Review and approve each patch in stack-viewer<\/span><a class="btn small primary" href="\/requests\/r-20261007-focus\/stacks\/focus\/review"/);
  });

  it("offers no moz-phab run while the factory rebuilds the stack's branch in its worktree", () => {
    const r = approvedAll(get("r-20261007-focus"));
    const stack = Object.values(r.stacks).find((s) => s.order.includes("p-focus"))!;
    const menu = () => /<details class="menu">[^]*?<\/details>/.exec(rowOf(renderRequest(r, ctx, true).value, "patch-p-focus"))?.[0] ?? "";
    assert.match(menu(), /title="Runs it here[^"]*">moz-phab --single<\/button>/);
    const job: JobView = { job: "j-resolve", kind: "agent", name: "resolve-conflict", cmd: [], cwd: stack.worktree, pid: 1, pidStartTime: 1, startedAt: r.createdAt };
    r.jobs["j-resolve"] = { ...job };
    assert.match(menu(), /<button[^>]* disabled title="Wait: the factory is rebuilding the stack, and resolving a conflict in it">moz-phab --single<\/button>/);
    r.jobs["j-resolve"] = { ...job, endedAt: r.createdAt, exitCode: 0 };
    assert.match(menu(), /title="Runs it here[^"]*">moz-phab --single<\/button>/);
  });

  it("an approved patch not on Phabricator yet offers moz-phab --single in its ⋯ menu, unless it needs a patch under it that isn't there either", () => {
    const r = approvedAll(get("r-20261007-focus"));
    const menu = () => /<details class="menu">[^]*?<\/details>/.exec(rowOf(renderRequest(r, ctx, true).value, "patch-p-focus"))?.[0] ?? "";
    assert.match(menu(), /moz-phab submit --single p-focus00000<\/textarea><button type="button" class="btn small primary" data-mozphab="[^"]*" title="Runs it here[^"]*">moz-phab --single<\/button>/);
    // Needing a patch under it, not sent: disabled, saying which.
    const stack = Object.values(r.stacks).find((s) => s.order.includes("p-focus"))!;
    const item = r.patches["p-focus"].item!;
    r.items["i-under"] = { ...structuredClone(r.items[item]), id: "i-under" };
    r.patches["p-under"] = { ...structuredClone(r.patches["p-focus"]), id: "p-under", item: "i-under", sha: "u".repeat(40), title: "Bug 1 - Under it, r=x" };
    stack.order.unshift("p-under");
    r.patches["p-focus"].deps = [{ patch: "p-focus", needs: "p-under", kind: "hard", reason: "conflicts", source: "textual" }];
    assert.match(menu(), /moz-phab submit --single p-focus00000<\/textarea><button[^>]* disabled title="Doesn&#39;t apply on central without “Bug 1 - Under it, r=x”, not on Phabricator yet: send it first">moz-phab --single<\/button>/);
    // Once that one is on Phabricator, it goes.
    r.patches["p-under"].revision = 7;
    assert.match(menu(), /title="Runs it here[^"]*">moz-phab --single<\/button>/);
    // Not approved, or already on Phabricator: not offered.
    delete r.patches["p-focus"].approved;
    assert.doesNotMatch(menu(), /--single/);
    r.patches["p-focus"].approved = { sha: r.patches["p-focus"].sha, fingerprint: "fp", t: r.createdAt };
    r.patches["p-focus"].revision = 8;
    assert.doesNotMatch(menu(), /--single/);
  });

  it("an approved patch below its stack's top offers moz-phab submit up to here in its ⋯ menu, disabled while a patch under it isn't approved", () => {
    const r = approvedAll(get("r-20261007-focus"));
    const stack = Object.values(r.stacks).find((s) => s.order.includes("p-focus"))!;
    const item = r.patches["p-focus"].item!;
    r.items["i-under"] = { ...structuredClone(r.items[item]), id: "i-under" };
    r.patches["p-under"] = { ...structuredClone(r.patches["p-focus"]), id: "p-under", item: "i-under", sha: "u".repeat(40), title: "Bug 1 - Under it, r=x" };
    r.items["i-over"] = { ...structuredClone(r.items[item]), id: "i-over" };
    r.patches["p-over"] = { ...structuredClone(r.patches["p-focus"]), id: "p-over", item: "i-over", sha: "o".repeat(40), title: "WIP: Bug 2 - Over it" };
    r.patches["p-under"].approved = { ...r.patches["p-focus"].approved!, sha: "u".repeat(40) };
    stack.order.unshift("p-under");
    stack.order.push("p-over");
    const menu = (p: string) => /<details class="menu">[^]*?<\/details>/.exec(rowOf(renderRequest(r, ctx, true).value, `patch-${p}`))?.[0] ?? "";
    assert.match(menu("p-focus"), /moz-phab submit uuuuuuuuuuuu\^ p-focus00000<\/textarea><button type="button" class="btn small primary" data-mozphab="[^"]*upTo[^"]*" title="Runs it here[^"]*">moz-phab submit up to here<\/button>/);
    // The top patch: that's the stack's own moz-phab submit.
    r.patches["p-over"].title = "Bug 2 - Over it, r=x";
    r.patches["p-over"].approved = { ...r.patches["p-focus"].approved!, sha: "o".repeat(40) };
    assert.match(menu("p-over"), /moz-phab --single/);
    assert.doesNotMatch(menu("p-over"), /up to here/);
    // A patch under it waiting for your review: disabled, saying which.
    delete r.patches["p-under"].approved;
    assert.match(menu("p-focus"), /<button[^>]* disabled title="Not yet: it would send the patches under this one too, and you haven&#39;t approved “Bug 1 - Under it, r=x” yet">moz-phab submit up to here<\/button>/);
    assert.doesNotMatch(menu("p-under"), /up to here/, "not approved itself: not offered");
    // Already on Phabricator: resubmitted from its interdiff, no approval asked.
    r.patches["p-under"].revision = 7;
    assert.match(menu("p-focus"), /<button type="button"[^>]* data-mozphab="[^"]*upTo[^"]*" title="Runs it here[^"]*">moz-phab submit up to here<\/button>/);
  });

  it("8. submit: the summary line tells try from the pushes made, not a declined one", () => {
    const r = structuredClone(get("r-20261007-focus"));
    r.pushes.x = { id: "x", purpose: "p", command: [], declined: "no" };
    assert.match(renderRequest(r, ctx, false).value, /· try: green<\/span>/);
    // Submitted: where its revisions stand, not try.
    r.step = "review comments";
    r.patches["p-focus"].revision = 5;
    assert.match(renderRequest(r, ctx, false).value, /<span class="submitted">1 waiting for review<\/span><\/span><\/span>/);
    // Counted per patch: a second one, accepted.
    const two = structuredClone(r);
    two.patches["p-focus"].review = { revision: 5, status: "needs-review", reviewers: [], comments: [] };
    two.patches["p-focus-2"] = { ...structuredClone(two.patches["p-focus"]), id: "p-focus-2", revision: 6, review: { revision: 6, status: "accepted", reviewers: [{ name: "smaug", status: "blocking" }], comments: [] } };
    assert.match(renderRequest(two, ctx, false).value, /<span class="submitted">2 submitted: 1 waiting for review, 1 accepted<\/span>/);
    const head = renderRequest(two, ctx, false).value;
    assert.doesNotMatch(head.slice(0, head.indexOf("</summary>")), /on Phabricator/);
  });

  it("a ready patch's icon is its status's on Phabricator: waiting for review, accepted, landed", () => {
    const r = structuredClone(get("r-20261007-focus"));
    r.step = "review comments";
    r.patches["p-focus"].revision = 5;
    const icon = (status: string) => {
      r.patches["p-focus"].review = { revision: 5, status, reviewers: [{ name: "smaug", status: status === "needs-review" ? "pending" : "accepted" }], comments: [] };
      r.needsUser = [];
      const m = /<span class="st ([a-z]+)" title="([^"]+)"><\/span>/.exec(rowOf(renderRequest(r, ctx, true).value, "patch-p-focus")!);
      return m && `${m[1]}: ${m[2]}`;
    };
    assert.deepEqual([icon("needs-review"), icon("accepted"), icon("published")], ["review: Needs review on Phabricator", "accepted: Accepted on Phabricator", "landed: Landed (closed on Phabricator)"]);
    assert.equal(icon("abandoned"), "abandoned: Abandoned on Phabricator");
  });

  it("one stack: Push to try… and how try stands on the Try pushes heading, moz-phab submit on Work in progress's before Review patches", () => {
    const r = structuredClone(get("r-20261010-xpcshell-cwd"));
    for (const [n, p] of Object.values(r.patches).entries()) p.revision = 100 + n;
    const h = renderRequest(r, ctx, true).value;
    const heading = (name: string) => {
      const at = h.search(new RegExp(`<span class="sec-name"[^>]*>${name} \\(`));
      return h.slice(at, h.indexOf("</h3>", at));
    };
    assert.match(heading("Try pushes"), /<span class="checks sec-check"><span class="bad">(no try push|try not complete and green)<\/span><\/span>[^]*data-ask-push/);
    assert.match(heading("Work in progress"), />moz-phab submit<[^]*Review patches/);
    assert.doesNotMatch(heading("Work in progress"), /try/i, "try is said on its own heading");
    assert.ok(h.indexOf('<form class="cmd joined ask-push"') > h.indexOf('<span class="sec-name">Try pushes ('), "its box in the Try pushes section");
    assert.doesNotMatch(h, /<div class="stack-submit">/);
  });

  it("the request's running jobs are said on its Tasks line, a label each with how many run, not at the top of its body", () => {
    const r = structuredClone(get("r-20261010-xpcshell-cwd"));
    const base = Object.values(r.jobs).find((j) => j.item === undefined)!;
    for (const [job, name] of [["j-e1", "estimate-review-effort"], ["j-e2", "estimate-review-effort"], ["j-poll", "phab.ts poll"]]) {
      r.jobs[job] = { ...base, job, name, kind: "script", startedAt: "2026-10-15T08:59:00.000Z", endedAt: undefined, exitCode: undefined };
    }
    const h = renderRequest(r, ctx, true).value;
    const head = h.slice(h.indexOf('data-fold="jobs"'), h.indexOf("</summary>", h.indexOf('data-fold="jobs"')));
    assert.match(head, new RegExp(`<span class="sub working">${jobLabel("estimate-review-effort")} \\(2\\), ${jobLabel("phab.ts poll")}</span>`));
    assert.ok(!h.slice(h.indexOf('<div class="rbody">'), h.indexOf('data-fold="jobs"')).includes("/jobs/j-poll/"), "not above them");
  });

  it("closed groups: Phabricator's abandoned icon, saying why, on one line until hovered, with a grey edge", () => {
    const h = expanded("r-20261015-enterprisepolicies");
    assert.match(h, /<div class="closed-section"><details class="fold" data-fold="closed-groups">/, "one grey edge down the section, its header included");
    const fold = h.slice(h.indexOf('data-fold="closed-groups"'));
    assert.match(fold, /^data-fold="closed-groups"><summary class="sec-head"><span class="sec-name">Closed \(\d+\)<\/span>(<span class="sec-cost">\$[\d.]+<\/span>)?<\/summary><div class="rows compact-rows">/);
    assert.match(fold, /<details class="row b-closed"[^>]*><summary><span class="st abandoned" title="Left as-is[^"]*">/);
  });

  it("an item you closed whose patch is still in the stack is listed with the closed ones", () => {
    const r = structuredClone(get("r-20261007-focus"));
    const item = r.patches["p-focus"].item!;
    r.items[item].state = "handed back";
    const h = renderRequest(r, ctx, true).value;
    const fold = h.slice(h.indexOf('data-fold="closed-groups"'));
    assert.ok(h.includes('data-fold="closed-groups"'), "a Closed section");
    assert.match(fold, /id="patch-p-focus"/);
  });

  it("8. submit: checks pass, stack-viewer link, moz-phab command to copy", () => {
    const h = renderRequest(approvedAll(get("r-20261007-focus")), ctx, true).value;
    assert.doesNotMatch(h, /class="bad"/);
    assert.match(h, /Review patches ↗/);
    assert.match(h, /<textarea hidden id="mozphab-r-20261007-focus-focus">cd [^<]+ &amp;&amp; git switch [^<]+ &amp;&amp; moz-phab submit<\/textarea>/);
    assert.ok(h.includes(`data-mozphab="${cmd({ request: "r-20261007-focus", stack: "focus" })}" title="Runs it here: you see its output and answer its question">moz-phab submit</button>`), "it runs here");
    assert.ok(h.includes(`data-copy="mozphab-r-20261007-focus-focus" data-copy-mozphab="${cmd({ request: "r-20261007-focus", stack: "focus" })}"`), "or you copy it, which tells the factory to look for the revisions");
    assert.doesNotMatch(h, /run-moz-phab/);
  });

  it("9. review comments: each comment says where its answer stands; one answered on Phabricator isn't shown", () => {
    const r = structuredClone(get("r-20261007-focus"));
    r.patches["p-focus"].revision = 5;
    r.step = "review comments";
    r.patches["p-focus"].review = {
      revision: 5,
      status: "needs-revision",
      reviewers: [{ name: "emilio", status: "blocking" }],
      comments: [
        { id: 7, author: "emilio", file: "a.cpp", line: 3, text: "Why not CheckForAnchorChange?", done: false },
        { id: 8, author: "emilio", text: "And this?", done: false },
        { id: 9, author: "emilio", file: "b.cpp", line: 1, text: "Rename it", done: false },
        { id: 10, author: "emilio", file: "c.cpp", line: 2, text: "Why here?", done: false },
        { id: 11, author: "florian", file: "c.cpp", line: 2, text: "[Claude's reply]\nMoved it.", done: false },
        { id: 12, author: "emilio", file: "d.cpp", line: 4, text: "Why new code?", done: true },
        { id: 13, author: "florian", file: "d.cpp", line: 4, text: "[Claude's first reply]\nIt returns early.", done: true },
      ],
      author: "florian",
    };
    r.patches["p-focus"].replyDrafts = [{ commentId: 7, text: "Menus don't follow their anchor." }, { commentId: 10, text: "Moved it." }, { commentId: 12, text: "Its tail is now shared." }];
    r.jobs["j-ans"] = { job: "j-ans", kind: "agent", name: "address-review", item: r.patches["p-focus"].item, cwd: "/wt", cmd: [], startedAt: "2026-10-07T10:00:00.000Z", endedAt: "2026-10-07T10:05:00.000Z", exitCode: 0, purpose: { key: "k", what: "author", patch: "p-focus", comments: [7, 9, 10] }, said: "Renamed it, answered the rest." } as never;
    const row = rowOf(renderRequest(r, ctx, true).value, "patch-p-focus");
    assert.match(row, /Why not CheckForAnchorChange\?<\/p><\/div><\/div><div class="draftreply">/, "its draft reply is its answer");
    assert.match(row, /And this\?<\/p><\/div><\/div><div class="answer sub">not answered yet<\/div>/);
    // Where that code is: not in the stack yet (its import, review and rewrite still to come)…
    assert.match(row, /Rename it<\/p><\/div><\/div><div class="answer sub" title="Renamed it, answered the rest.">handled in the code, not in the stack yet<\/div>/);
    // With no reply to copy, its own header opens it on Phabricator (to mark it done there).
    assert.match(row, /data-comment="9"><div class="comment"><b>[^<]*<\/b>.*?<a class="btn small" href="[^"]*#inline-9"[^>]*>Open comment ↗<\/a><div class="md"><p>Rename it/);
    const answer = (rr: typeof r, c: typeof ctx = ctx) => /Rename it<\/p><\/div><\/div><div class="answer[^"]*" title="[^"]*">([^<]*)<\/div>/.exec(rowOf(renderRequest(rr, c, true).value, "patch-p-focus"))![1];
    // …in the interdiff shown above…
    const shown = structuredClone(r);
    shown.patches["p-focus"].interdiffFile = "interdiff.txt";
    assert.equal(answer(shown, { ...ctx, interdiff: () => "diff --git a/b.cpp b/b.cpp\n+renamed\n" }), "handled in the code, no reply");
    // …missing from the stack, which has what Phabricator has: its answer was lost on its way…
    const lost = structuredClone(r);
    lost.items[lost.patches["p-focus"].item!].state = "waiting for review";
    assert.equal(answer(lost), "handled in the code, its author said, but the stack's patch is the one on Phabricator: its answer isn't in the stack");
    // …or on Phabricator, in a diff since.
    lost.patches["p-focus"].review!.diff = { id: 2, commit: "c", created: "2026-10-07T11:00:00.000Z" };
    assert.equal(answer(lost), "handled in the code, on Phabricator");
    assert.doesNotMatch(row, /Why here\?|Moved it/, "its reply is on Phabricator already");
    assert.doesNotMatch(row, /Why new code\?|tail is now shared/, "replied to and marked done there: a later draft is moot");
    // Its text as Phabricator shows it: code in backticks and fenced blocks.
    r.patches["p-focus"].review!.comments[1].text = "Use `mCount`:\n```\nuint32_t mCount = 0;\n```";
    assert.match(rowOf(renderRequest(r, ctx, true).value, "patch-p-focus"), /<div class="md"><p>Use <code>mCount<\/code>:<\/p><pre>uint32_t mCount = 0;<\/pre><\/div>/);
  });

  it("9. review comments: a critical review's findings no author run took up are shown on the patch", () => {
    const r = structuredClone(get("r-20261007-focus"));
    const item = r.patches["p-focus"].item;
    r.jobs["j-rev"] = { job: "j-rev", kind: "agent", name: "review-patch", item, cwd: "/wt", cmd: [], startedAt: "2026-10-07T10:00:00.000Z", endedAt: "2026-10-07T10:05:00.000Z", exitCode: 0, purpose: { key: "review:p-focus:j-a", what: "review", patch: "p-focus" } } as never;
    // An earlier author run: a session to send them to.
    r.jobs["j-a"] = { job: "j-a", kind: "agent", name: "investigate-and-fix", item, cwd: "/wt", cmd: [], startedAt: "2026-10-07T09:00:00.000Z", endedAt: "2026-10-07T09:30:00.000Z", exitCode: 0, sessionId: "s", purpose: { key: `author:${item}:initial`, what: "author" } } as never;
    r.items[item!].jobs.push("j-a");
    r.needsUser = [];
    const report = JSON.stringify({ verdict: "findings", findings: [{ severity: "nit", file: "a.js", line: 3, text: "Name it better." }], feedback: [] });
    const c = { ...ctx, readData: (rel: string) => (rel === "requests/r-20261007-focus/reports/j-rev.json" ? report : undefined) };
    assert.match(rowOf(renderRequest(r, c, true).value, "patch-p-focus"), /Critical review \(Opus\): not sent to its author(<form[^]*?Send to its author<\/button><\/form>)?<\/h4><ul class="findings"><li><span class="sub">nit · <span class="mono">a.js:3<\/span><\/span> Name it better.<\/li>/);
    const row = rowOf(renderRequest(r, c, true).value, "patch-p-focus")!;
    assert.match(row, /&quot;cmd&quot;:&quot;comment-fix&quot;[^"]*Name it better\.[^]*?Send to its author<\/button>/);
    // Landed: too late for them.
    const landed = structuredClone(r);
    landed.patches["p-focus"].review = { revision: 5, status: "published", reviewers: [], comments: [] };
    assert.doesNotMatch(rowOf(renderRequest(landed, c, true).value, "patch-p-focus")!, /not sent to its author/);
    // Its author ran after it: the findings went to it.
    r.jobs["j-auth"] = { job: "j-auth", kind: "agent", name: "investigate-and-fix", item, cwd: "/wt", cmd: [], startedAt: "2026-10-07T10:06:00.000Z", purpose: { key: `author:${item}:nits:j-a`, what: "author" } } as never;
    assert.doesNotMatch(rowOf(renderRequest(r, c, true).value, "patch-p-focus"), /not sent to its author/);
  });

  it("an item with an author session offers, in its row's ⋯ menu, the commands that fork that session into a worktree of yours", () => {
    const r = structuredClone(get("r-20261007-focus"));
    const item = r.patches["p-focus"].item!;
    r.jobs["j-a"] = { job: "j-a", kind: "agent", name: "investigate-and-fix", item, cwd: "/wt", cmd: [], startedAt: "2026-10-07T09:00:00.000Z", endedAt: "2026-10-07T09:30:00.000Z", exitCode: 0, sessionId: "s-auth", purpose: { key: `author:${item}:initial`, what: "author" } } as never;
    r.items[item].jobs.push("j-a");
    r.items[item].investigation = { commits: ["abc123"] } as never;
    const c = { ...ctx, terminal: { firefoxRepo: "/ff", worktreesDir: "/wts", baseRef: "origin/main", claude: "mozsb claude" } };
    const row = rowOf(renderRequest(r, c, true).value, "patch-p-focus")!;
    const dir = `/wts/mine-${r.id}-${item}`;
    assert.match(row, new RegExp(`<details class="menu">[^]*<textarea hidden id="terminal-[^"]+">git -C /ff worktree add --detach ${dir} abc123 &amp;&amp; cd ${dir} &amp;&amp; mozsb claude --resume s-auth --fork-session &#39;You are now in ${dir}`));
    assert.match(row, /data-copy="terminal-[^"]+"[^>]*>Work on it in a terminal<\/button>/);
    // Without the config's commands, nothing to offer.
    assert.doesNotMatch(rowOf(renderRequest(r, ctx, true).value, "patch-p-focus")!, /Work on it in a terminal/);
  });

  it("9. review comments: a patch waiting for you (resubmit after review fixes) stands out, saying what to do", () => {
    const r = structuredClone(get("r-20261007-focus"));
    r.patches["p-focus"].revision = 5;
    r.step = "review comments";
    assert.doesNotMatch(renderRequest(r, ctx, true).value, /<details class="row you[^"]*" id="patch-p-focus"/);
    r.needsUser.push({ key: "resubmit:focus:j1", action: "Post 1 reply, then resubmit D5", detail: "comments addressed", since: "2026-10-07T10:00:00.000Z", patch: "p-focus" });
    const h = renderRequest(r, ctx, true).value;
    assert.match(h, /<details class="row you[^"]*" id="patch-p-focus"/);
    // On a line of the row, not also on its state line.
    assert.match(rowOf(h, "patch-p-focus")!, /<span class="rowflag"><span class="flagitem" data-key="resubmit:focus:j1"><b>Post 1 reply, then resubmit D5<\/b> <span class="sub">comments addressed<\/span>/);
    assert.doesNotMatch(rowOf(h, "patch-p-focus")!, /<b class="you">Post 1 reply/);
    assert.match(rowOf(h, "patch-p-focus")!, /<span class="st resubmit"/);
    assert.match(rowOf(h, "patch-p-focus")!, /moz-phab submit --single p-focus00000<\/textarea>/, "only that patch, by its commit");
    // Never approved in stack-viewer, and changed since it was submitted: you review its interdiff, here.
    assert.match(rowOf(h, "patch-p-focus")!, /">moz-phab --single<\/button>/, "not disabled");
    assert.doesNotMatch(rowOf(h, "patch-p-focus")!, /needs your review|Review it ↗/);
    // Checking Phabricator now and dropping it: in its ⋯ menu.
    assert.match(rowOf(h, "patch-p-focus")!, /<span class="onhover">[^]*?<details class="menu"><summary class="btn small" title="More">⋯<\/summary><div class="menu-items">[^]*?Check Phabricator now/);
    assert.equal(h.split('data-key="resubmit:focus:j1"').length, 2, "and not also at the top");
  });

  it("9. review comments: Check Phabricator now, in a stack's header once it has revisions, until done", () => {
    const r = structuredClone(get("r-20261007-focus"));
    const button = cmd({ cmd: "poll-phab", request: "r-20261007-focus" });
    assert.ok(!renderRequest(r, ctx, true).value.includes(button), "not before it's submitted");
    // Every request's line has its ⋯ menu, with its own page in a new tab and its id to copy.
    assert.match(renderRequest(r, ctx, true).value, /<span class="rmenu"><details class="menu"><summary class="btn small" title="More">⋯<\/summary><div class="menu-items"><a class="btn small" href="\/requests\/r-20261007-focus" target="_blank" rel="noopener" title="This request alone, on its own page">Open in a new tab<\/a><button type="button" class="btn small" data-copy-text="r-20261007-focus" [^>]*>Copy id<\/button><\/div><\/details><\/span>/);
    r.patches["p-focus"].revision = 5;
    assert.ok(renderRequest(r, ctx, true).value.includes(button), "whatever the step, once a patch is on Phabricator");
    r.step = "review comments";
    assert.match(renderRequest(r, ctx, true).value, /<span class="rright"[^>]*>[^]*?<details class="menu"><summary class="btn small" title="More">⋯<\/summary><div class="menu-items"><a class="btn small" href="\/requests\/r-20261007-focus" target="_blank" rel="noopener" [^>]*>Open in a new tab<\/a><button [^>]*>Copy id<\/button><form[^]*?Check Phabricator now<\/button><\/form>[^]*?<\/details><\/span>/, "one stack: on the request's line");
    r.jobs["j-poll"] = { job: "j-poll", kind: "script", name: "phab.ts poll", cmd: [], cwd: "", pid: 1, pidStartTime: 1, startedAt: "2026-10-16T07:00:00.000Z", endedAt: "2026-10-16T07:30:00.000Z", exitCode: 0 };
    assert.match(renderRequest(r, ctx, true).value, /last checked <span data-since="2026-10-16T07:30:00.000Z">/);
    delete r.jobs["j-poll"].endedAt;
    // Said once, in its menu, which stays in place; not also on the request's line.
    const checking = renderRequest(r, ctx, true).value;
    assert.match(checking, /<details class="menu"><summary class="btn small" title="Checking Phabricator…">⋯<\/summary><div class="menu-items"><a [^>]*>Open in a new tab<\/a><button [^>]*>Copy id<\/button><span class="sub working">checking Phabricator…<\/span>/);
    assert.doesNotMatch(checking.slice(0, checking.indexOf('<span class="rright"')), /Phabricator/);
    r.jobs["j-poll"].endedAt = "2026-10-16T07:31:00.000Z";
    r.jobs["j-poll"].exitCode = 1;
    r.jobs["j-poll"].error = "differential.revision.search: HTTP 429";
    // A warning line with the flags, its button there.
    assert.match(renderRequest(r, ctx, true).value, /<div class="action warn"><span class="flag">Phabricator refused the last check, <span data-since="2026-10-16T07:31:00.000Z">[^<]*<\/span> ago: rate limited<\/span><form[^]*?Check Phabricator now<\/button><\/form><span class="why[^"]*" data-expand title="differential.revision.search: HTTP 429">/);
    // Unreachable (no network yet): said quietly, not as a refusal.
    r.jobs["j-poll"].error = "fetch failed";
    assert.match(renderRequest(r, ctx, true).value, /<div class="action quiet"><span class="flag">Phabricator unreachable \(no network\?\) <span data-since="2026-10-16T07:31:00.000Z">[^<]*<\/span> ago: trying again soon<\/span>/);
    delete r.jobs["j-poll"];
    r.step = "landing";
    assert.ok(renderRequest(r, ctx, true).value.includes(button));
    delete r.patches["p-focus"].revision;
    assert.ok(!renderRequest(r, ctx, true).value.includes(button), "not without revisions");
    r.patches["p-focus"].revision = 5;
    r.step = "done";
    assert.ok(!renderRequest(r, ctx, true).value.includes(button), "not once done");
  });

  it("8. submit: no meta-bug comment to copy; without a meta bug, one is optional when every patch has its own bug", () => {
    const h = expanded("r-20261008-permissions");
    assert.doesNotMatch(h, /summary-r-20261008-permissions-permissions|meta-bug comment/i);
    const focus = expanded("r-20261007-focus");
    assert.doesNotMatch(focus, /meta-bug comment/i);
    // Its agent drafts one when you ask.
    assert.match(focus, /A meta bug is optional here: <form class="inline cmd"[^>]*><input type="hidden" name="command" value="\{&quot;cmd&quot;:&quot;draft-meta-bug&quot;[^>]*>.*?<button class="btn small">Draft it<\/button><\/form><\/div>/);
    assert.ok(focus.indexOf("A meta bug is optional here") < focus.indexOf('data-fold="wip-folded"'), "in the request's top part, above its work");
    // Asked, it says what the draft waits for rather than offering it again.
    const asked = structuredClone(get("r-20261007-focus"));
    asked.metaDraftAsked = true;
    const item = Object.values(asked.items)[0];
    item.state = "investigating";
    assert.match(renderRequest(asked, ctx, true).value, new RegExp(`A meta bug is optional here: its draft is written once ${item.group.tests[0].split("/").pop()!.replace(/\./g, "\\.")} is done<`));
    item.state = "in stack";
    assert.match(renderRequest(asked, ctx, true).value, /A meta bug is optional here: its draft is written once the stack is assembled</);
  });

  it("7. meta bug: its box says when it's optional, waits for the stack's other bugs, then links to file it", () => {
    const box = (r: RequestState) => {
      const h = renderRequest(r, ctx, true).value;
      const i = h.indexOf('<summary class="metabug-head">Meta bug');
      return i < 0 ? null : h.slice(i, h.indexOf("</summary>", i));
    };
    const r = structuredClone(get("r-20261008-permissions"));
    // An annotation patch goes under it: required, and ready to file.
    r.patches["p-captive"].item = "i-annotations";
    r.patches["p-webrtc"].bug = 2079003;
    assert.doesNotMatch(box(r)!, /optional/);
    assert.match(box(r)!, /<a class="bug tofile" data-patch="meta" href="[^"]*dependson=2079003%2C2079001/);
    // A patch's own bug still to file: the meta bug, which depends on it, comes after.
    r.patches["p-webrtc"].bug = null;
    r.patches["p-webrtc"].bugDraft = { product: "Core", component: "DOM", summary: "s", description: "d" };
    assert.match(box(r)!, /to file once the stack's 1 other bug is filed/);
    assert.doesNotMatch(box(r)!, /tofile/);
    r.patches["p-perm"].bug = null;
    r.patches["p-perm"].bugDraft = { product: "Core", component: "DOM", summary: "s", description: "d" };
    assert.match(box(r)!, /to file once the stack's 2 other bugs are filed/);
    // Filed, and no annotation patch: nothing needs the meta bug.
    r.patches["p-captive"].item = "i-captive";
    r.patches["p-captive"].bug = 2079002;
    r.patches["p-webrtc"].bug = 2079003;
    r.patches["p-perm"].bug = 2079001;
    assert.match(box(r)!, /Meta bug <span class="sub">\(optional\)<\/span>/);
    assert.match(box(r)!, /tofile" data-patch="meta" href="[^"]*dependson=2079003%2C2079002%2C2079001/);
    // Filed: its link.
    r.metaBug = { bug: 2079009, draft: r.metaBug!.draft };
    assert.equal(box(r), null);
    // Filed, it names the request (its only stack).
    const filed = renderRequest(r, ctx, true).value;
    assert.match(filed, /<span class="rname"[^>]*><a class="bug" href="[^"]*2079009" target="_blank" rel="noopener">Bug 2079009<\/a> /);
    assert.doesNotMatch(filed, /Meta bug: <a/);
  });

  it("7. meta bug: a burndown's waits for its agent's draft; another request's, needed, says so", () => {
    const r = structuredClone(get("r-20261008-permissions"));
    delete r.metaBug;
    r.patches["p-captive"].item = "i-annotations";
    assert.match(renderRequest(r, ctx, true).value, /This stack needs a meta bug, for its annotation patches: <form class="inline cmd"/);
    r.kind = "burndown";
    const h = renderRequest(r, ctx, true).value;
    assert.doesNotMatch(h, /class="metabug|<h4>Meta bug/);
  });

  it("7. meta bug: the draft's bug type and keywords go into enter_bug.cgi", () => {
    const h = expanded("r-20261008-permissions");
    assert.match(h, /bug_type=task&amp;keywords=meta/);
  });

  it("7. meta bug: a description too long for enter_bug.cgi's URL is left out of it, to copy with its ⧉", () => {
    const r = structuredClone(get("r-20261008-permissions"));
    const short = renderRequest(r, ctx, true).value;
    assert.match(short, /<textarea hidden id="desc-text-r-20261008-permissions-meta">[^<]+<\/textarea><button type="button" class="btn small icon" data-copy="desc-text-r-20261008-permissions-meta"[^>]*>⧉<\/button><input/, "its id has its request's: a page shows several requests' meta bugs");
    assert.doesNotMatch(short, /too long for its URL/);
    r.metaBug!.draft!.description = "x".repeat(9000);
    const long = renderRequest(r, ctx, true).value;
    const url = /data-patch="meta" href="([^"]+)"/.exec(long)![1].replaceAll("&amp;", "&");
    assert.ok(url.length < 8192 && !new URL(url).searchParams.has("comment"));
    assert.match(long, /not in the form: too long for its URL, paste it there/);
  });

  it("buttons act on the stack and job the needs-user entry names", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    r.stacks.other = { ...r.stacks.newtab, id: "other" };
    r.needsUser = [{ key: "resubmit:x", action: "Resubmit", detail: "", stack: "other", since: r.createdAt }];
    const h = renderRequest(r, ctx, true).value; // on its stack, in the open request
    assert.match(h, /data-copy="mozphab-r-20261005-newtab-other"/);
    const flag = h.slice(h.indexOf('data-key="resubmit:x"'), h.indexOf("</div>", h.indexOf('data-key="resubmit:x"')));
    assert.ok(flag.includes(cmd({ cmd: "dismiss", key: "resubmit:x", request: "r-20261005-newtab" })), "a resubmit you decide against can be dismissed");

    const t = structuredClone(get("r-20261013-tab-failures"));
    t.recoveryPlans.push({ ...t.recoveryPlans[0], job: "j-later", text: "a later plan", plan: [] });
    assert.match(renderRequest(t, ctx, true).value, /the browser_tabSpinner agent/, "the plan of the entry's job, not the latest");
  });

  it("reports an interdiff that can't be read", () => {
    const h = renderRequest(get("r-20261005-newtab"), { ...ctx, interdiff: () => undefined }, true).value;
    assert.match(h, /interdiffs\/p-sponsored\.diff can't be read/);
  });

  it("clips a long interdiff under its diffstat, a short one shown whole", () => {
    const long = `diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n${"+added\n".repeat(40)}-removed\n~+rebased`;
    const h = renderRequest(get("r-20261005-newtab"), { ...ctx, interdiff: () => long }, true).value;
    assert.match(h, /<div class="clip" data-fold="interdiff-p-sponsored"><table class="diffstat"><tr><td>x\.js<\/td><td class="a">\+40<\/td><td class="r">−1<\/td><\/tr><\/table><pre class="diff">/);
    assert.match(h, /Show all 46 lines/);
    const two = renderRequest(get("r-20261005-newtab"), { ...ctx, interdiff: () => `diff --git a/y.js b/y.js\n+one\n-two\n-three\n${long}` }, true).value;
    assert.match(two, /<tr class="total"><td>2 files changed<\/td><td class="a">\+41<\/td><td class="r">−3<\/td><\/tr><\/table>/);
    assert.doesNotMatch(renderRequest(get("r-20261005-newtab"), ctx, true).value, /class="clip"/);
  });

  it("9. review comments: reviewers, interdiff, draft reply with Copy reply and Open comment", () => {
    const h = expanded("r-20261005-newtab");
    assert.match(h, /<a class="phab" href="https:\/\/phabricator\.services\.mozilla\.com\/D327101" title="D327101"/);
    assert.match(h, /<a class="bug" href="https:\/\/bugzilla\.mozilla\.org\/show_bug\.cgi\?id=2011958"[^>]*>Bug 2011958<\/a><span class="ptitle">Count the sponsored tiles/);
    assert.match(h, /accepted with comments/);
    assert.match(h, /<span class="r">-  let tiles = row\.querySelectorAll\(&quot;\.top-site-outer&quot;\);<\/span>/);
    assert.match(h, /<textarea rows="1" id="reply-p-sponsored-1873402">Done\.<\/textarea>/);
    assert.match(h, /data-copy="reply-p-sponsored-1873402" data-copy-prefix="\[Claude&#39;s reply\]\n">Copy reply</);
    assert.match(h, /href="https:\/\/phabricator\.services\.mozilla\.com\/D327101#inline-1873402"/);
    assert.match(h, /<h4 class="part">Review comments<\/h4><div class="thread" data-comment="1873402">/);
    assert.doesNotMatch(h, /Comment on the fix/, "the row's Tell its author box says it");
  });
  it("9. review comments: a bot's inline comments under the comment of their submit, by file, with its badges and Remarkup; another submit's under who did what; those with nothing to answer said so", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    const p = r.patches["p-sponsored"];
    const at = "2026-12-14T08:40:00.000Z";
    p.replyDrafts = [];
    p.review = {
      ...p.review!,
      comments: [
        { id: 11, author: "reviewhelper-bot", text: "Looks fine.\n\n---\n\n(NOTE) Please use {icon thumbs-up} reactions.", done: false, group: "g", at },
        { id: 12, author: "reviewhelper-bot", file: "a.js", line: 4, text: "---\nreviewhelper:\n  severity: major\n  category: performance\n---\nIt is slow.", done: false, kind: "change request", group: "g", at },
        { id: 13, author: "reviewhelper-bot", file: "a.js", line: 9, text: "Also here.", done: false, group: "g", at },
        { id: 14, author: "smaug", file: "a.js", line: 4, text: "This looks correct to me.", done: false, group: "h", at, submit: "request-changes", replyTo: 12, kind: "none" },
        { id: 15, author: "smaug", text: "Thanks!", done: false, kind: "none" },
      ],
    };
    const h = renderRequest(r, ctx, true).value;
    assert.match(h, /<div class="thread" data-comment="11"><div class="comment"><b>reviewhelper-bot<\/b> <a [^>]*>Open comment ↗<\/a><div class="md"><p>Looks fine\.<\/p><hr><div class="callout note">Please use 👍 reactions\.<\/div><\/div>/);
    assert.match(h, /<\/div><div class="nested"><div class="nested-file mono">a\.js<\/div><div class="thread in" data-comment="12"><div class="comment"><span class="sub mono">4<\/span> <span class="badge major">major<\/span><span class="badge category"><svg [^>]*>.*?<\/svg>Performance<\/span> <span class="sub">\(change request\)<\/span> <a [^>]*>Open comment ↗<\/a><div class="md"><p>It is slow\.<\/p>/);
    assert.match(h, /<div class="thread in" data-comment="13"><div class="comment"><span class="sub mono">9<\/span>/);
    // Another submit, with no comment of its own: under a head saying who and what they did.
    assert.match(h, /<div class="thread"><div class="comment"><b>smaug<\/b> <span class="sub">requested changes<\/span><\/div><div class="nested"><div class="nested-file mono">a\.js<\/div><div class="thread in" data-comment="14"><div class="comment"><span class="sub mono">4<\/span><span class="sub">reply to reviewhelper-bot<\/span> <span class="sub">\(nothing to answer\)<\/span>/);
    // Nothing to answer, said so rather than hidden: and not waiting for an answer.
    assert.match(h, /<div class="thread" data-comment="15"><div class="comment"><b>smaug<\/b> <span class="sub">\(nothing to answer\)<\/span> <a [^>]*>Open comment ↗<\/a><div class="md"><p>Thanks!<\/p><\/div><\/div><\/div>/);
  });
  it("10. landing: an accepted patch whose group still waits for review says it's accepted", () => {
    const r = structuredClone(get("r-20261001-mouse-button"));
    const p = Object.values(r.patches).find((x) => x.review?.status === "accepted" && x.item)!;
    r.items[p.item!].state = "waiting for review";
    const row = rowOf(renderRequest(r, ctx, true).value, `patch-${p.id}`);
    assert.match(row, /accepted: <span class="rv accepted" title="[^"]+ accepted">/);
    assert.doesNotMatch(row, /waiting for review/);
  });
  it("10. landing: a patch waiting for review says who it waits for, and an empty interdiff isn't shown", () => {
    const r = structuredClone(get("r-20261001-mouse-button"));
    const p = Object.values(r.patches).find((x) => x.review?.status === "accepted" && x.item)!;
    r.items[p.item!].state = "waiting for review";
    p.review = { ...p.review!, status: "needs-review", reviewers: [{ name: "#dom-core-reviewers", status: "pending" }], comments: [] };
    p.interdiffFile = "empty.diff";
    const row = rowOf(renderRequest(r, { ...ctx, interdiff: () => "" }, true).value, `patch-${p.id}`);
    assert.match(row, /waiting for review: <span class="rv pending" title="#dom-core-reviewers hasn&#39;t reviewed it yet">#dom-core-reviewers<\/span>/);
    p.review.reviewers = [{ name: "#dom-core-reviewers", status: "required" }];
    assert.match(rowOf(renderRequest(r, { ...ctx, interdiff: () => "" }, true).value, `patch-${p.id}`), /<span class="rv required" title="#dom-core-reviewers is a blocking reviewer and hasn&#39;t reviewed it yet">/);
    assert.doesNotMatch(row, /Interdiff/);
  });
  it("a patch changed since you approved it shows what changed since, from the version you approved", () => {
    const r = structuredClone(get("r-20261001-mouse-button"));
    const p = Object.values(r.patches).find((x) => x.item)!;
    const revision = p.revision;
    delete p.revision;
    p.approved = { sha: "a".repeat(40), fingerprint: "f", t: "2026-11-27T13:25:05.615Z" };
    r.jobs["j-since"] = { job: "j-since", kind: "script", name: "stack.ts interdiff", cmd: [], cwd: "/wt", pid: 1, pidStartTime: 1, startedAt: "2026-11-27T14:00:00.000Z", endedAt: "2026-11-27T14:00:01.000Z", exitCode: 0, purpose: { key: "k", what: "approved-interdiff", patch: p.id, sha: p.sha, approved: p.approved.sha } };
    const read = (diff: string) => ({ ...ctx, readData: (rel: string) => (rel === "jobs/j-since/out.log" ? JSON.stringify({ diff, method: "same-parent" }) : undefined) });
    const row = rowOf(renderRequest(r, read("-old\n+new\n"), true).value, `patch-${p.id}`);
    assert.match(row, /title="Against aaaaaaaaaaaa, the version you approved on 2026-11-27 13:25">Interdiff since you approved it<\/h4><pre class="diff"><span class="r">-old<\/span>/);
    assert.doesNotMatch(rowOf(renderRequest(r, read(""), true).value, `patch-${p.id}`), /since you approved it/);
    // Changed again since: that interdiff is of an older version.
    const now = p.sha;
    p.sha = "b".repeat(40);
    assert.doesNotMatch(rowOf(renderRequest(r, read("-old\n+new\n"), true).value, `patch-${p.id}`), /since you approved it/);
    // On Phabricator: its interdiff against the version there is in its review box; neither since you approved it nor
    // between two diffs already there.
    p.sha = now;
    p.revision = revision ?? 101;
    const sent = rowOf(renderRequest(r, read("-old\n+new\n"), true).value, `patch-${p.id}`);
    assert.doesNotMatch(sent, /since you approved it|since the previous diff/);
  });
  it("10. landing: landable patches and the moz-phab command", () => {
    const h = expanded("r-20261001-mouse-button");
    assert.match(h, /<span class="landable">landable<\/span>/);
    // At the bottom on Phabricator (above a landed one, or nothing): landed from its Lando page; above a revision not
    // known to be landable, not.
    assert.match(h, /<a class="lando" href="https:\/\/lando\.moz\.tools\/D326001\/"[^>]*><span class="landable">landable<\/span><\/a>/);
    assert.match(readFileSync(resolve(import.meta.dirname, "../server/style.css"), "utf8"), /\.lando::before \{[^}]*bird_64\.png/);
    const landed = structuredClone(get("r-20261001-mouse-button"));
    landed.patches["p-m1"].review!.parent = 326000;
    assert.match(renderRequest(landed, ctx, true).value, /class="lando"/);
    // Above an abandoned revision: Lando lands it, the abandoned one closed.
    const m2 = landed.patches["p-m2"];
    landed.patches["p-m0"] = { ...structuredClone(m2), id: "p-m0", item: undefined, revision: 325990, review: { ...structuredClone(m2.review!), revision: 325990, status: "abandoned", parent: 326000 } };
    landed.patches["p-m1"].review!.parent = 325990;
    assert.match(renderRequest(landed, ctx, true).value, /class="lando"/);
    const above = structuredClone(get("r-20261001-mouse-button"));
    above.patches["p-m1"].review!.parent = 325999;
    assert.doesNotMatch(renderRequest(above, ctx, true).value, /class="lando"/);
    assert.match(h, /Stack reordered: 1 landable patch moved to the bottom/);
    assert.match(h, /data-key="land:mouse-button"/);
    assert.doesNotMatch(h, /data-key="land:mouse-button">(?:(?!<\/div>)[^])*copyflag/, "⧉ only on what went wrong");
    assert.ok(h.includes(`data-mozphab="${cmd({ request: "r-20261001-mouse-button", key: "land:mouse-button" })}"`), "running it (or copying it) answers the ⚑");
    assert.match(h, /<textarea hidden id="mozphab-reorg-r-20261001-mouse-button-mouse-button">cd \/build\/worktrees\/mouse-button &amp;&amp; git switch ff\/mouse-button &amp;&amp; moz-phab reorg<\/textarea>/);
    assert.match(h, />moz-phab reorg<\/button><button [^>]*data-copy="mozphab-reorg-r-20261001-mouse-button-mouse-button"/);
    // Your moz-phab, from the config (a fork, an alias).
    const mine = renderRequest(source.getRequest("r-20261001-mouse-button")!, { ...ctx, mozPhab: "my-phab" }, true).value;
    assert.match(mine, /git switch ff\/mouse-button &amp;&amp; my-phab reorg<\/textarea>/);
    const focus = renderRequest(source.getRequest("r-20261007-focus")!, { ...ctx, mozPhab: "my-phab" }, true).value;
    assert.match(focus, /&amp;&amp; my-phab submit<\/textarea>/);
  });

  it("10. landing: a patch whose hard dep, in the same item, landed before it is landable", () => {
    const r = structuredClone(get("r-20261001-mouse-button"));
    const p = Object.values(r.patches).find((x) => isLandable(r, x))!;
    r.patches["p-first"] = { ...structuredClone(p), id: "p-first", deps: [], review: { ...p.review!, status: "published" } };
    p.deps = [{ patch: p.id, needs: "p-first", kind: "hard", reason: "uses its actor", source: "reviewer" }];
    assert.notEqual(r.items[p.item!].state, "landed", "the item has a patch still to land");
    assert.equal(isLandable(r, p), true);
  });

  it("10. landing: a patch that needs two landable patches, one of which needs the other, is landable", () => {
    const r = structuredClone(get("r-20261001-mouse-button"));
    const p = Object.values(r.patches).find((x) => isLandable(r, x))!;
    r.patches["p-x"] = { ...structuredClone(p), id: "p-x", revision: 900, deps: [] };
    r.patches["p-y"] = { ...structuredClone(p), id: "p-y", revision: 901, deps: [{ patch: "p-y", needs: "p-x", kind: "hard", reason: "r", source: "agent" }] };
    p.deps = [
      { patch: p.id, needs: "p-y", kind: "hard", reason: "r", source: "agent" },
      { patch: p.id, needs: "p-x", kind: "hard", reason: "r", source: "agent" },
    ];
    assert.equal(isLandable(r, p), true);
  });

  it("10. landing: a patch whose hard dep is a commit outside the request is landable once its base has that commit", () => {
    const r = structuredClone(get("r-20261001-mouse-button"));
    const p = Object.values(r.patches).find((x) => isLandable(r, x))!;
    p.deps = [{ patch: p.id, needs: "Bug 2100535 / D348239 (autoland 10d171625f03)", kind: "hard", reason: "adds the prompt it changes", source: "agent" }];
    assert.equal(isLandable(r, p), false);
    r.config = { ...r.config, baseCommits: ["10d171625f031cfbddcfbee3aa17aa580dfef79f"] };
    assert.equal(isLandable(r, p), true);
  });

  it("10. landing: the reorg command starts above the landed patches still in the branch, which it leaves where they are", () => {
    const r = structuredClone(get("r-20261001-mouse-button"));
    const st = Object.values(r.stacks)[0];
    for (const pid of st.order) r.patches[pid].revision ??= 1;
    r.patches[st.order[0]].review = { ...r.patches[st.order[0]].review!, status: "published" };
    const sha = (pid: string) => r.patches[pid].sha.slice(0, 12);
    // From its parent: moz-phab's start is exclusive.
    assert.match(renderRequest(r, ctx, true).value, new RegExp(`moz-phab reorg ${sha(st.order[1])}\\^ ${sha(st.order.at(-1)!)}</textarea>`));
  });

  it("groups that landed outside a stack are under Landed, after those not in a stack yet", () => {
    const r = structuredClone(get("r-20261001-mouse-button"));
    const [first] = Object.values(r.items);
    r.items["i-gone"] = { ...first, id: "i-gone", state: "landed" };
    r.items["i-new"] = { ...first, id: "i-new", state: "waiting for review" };
    const h = renderRequest(r, ctx, true).value;
    const notYet = h.indexOf("<h3>Not in a stack yet</h3>");
    const landed = h.search(/<h3 class="sec-head"><span class="sec-name"[^>]*>Landed \(/);
    assert.ok(notYet >= 0 && notYet < h.indexOf('data-item="i-new"') && h.indexOf('data-item="i-new"') < landed && landed < h.indexOf('data-item="i-gone"'));
    assert.doesNotMatch(expanded("r-20260930-errorsummary"), /Not in a stack yet/);
    assert.match(expanded("r-20260930-errorsummary"), /<h3 class="sec-head"><span class="sec-name" title="\d+ patch(es)? from \d+ work items?">Landed \(\d+\)<\/span>/);
  });

  it("a landed patch leaves its stack; a stack with no patch left isn't shown, its groups are under Landed", () => {
    const r = structuredClone(get("r-20261001-mouse-button"));
    const before = renderRequest(r, ctx, true).value;
    assert.match(before, />moz-phab submit</);
    // i-m2 landed; p-m1 lands on Phabricator while its group still waits for review.
    r.patches["p-m1"].review!.status = "published";
    const h = renderRequest(r, ctx, true).value;
    assert.doesNotMatch(h, />moz-phab submit</);
    const landed = h.search(/<h3 class="sec-head"><span class="sec-name"[^>]*>Landed \(/);
    assert.ok(landed >= 0 && landed < h.indexOf('id="patch-p-m1"') && landed < h.indexOf('id="patch-p-m2"'));
  });

  it("landed patches are listed as Phabricator lists their stack: by their place in it, its top first", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    const ids = Object.values(r.patches).filter((p) => p.item).map((p) => p.id).slice(0, 3);
    assert.equal(ids.length, 3);
    // On Phabricator: ids[1] at the bottom, then ids[2], then ids[0] on top.
    const revs = [101, 102, 103];
    ids.forEach((id, n) => {
      const p = r.patches[id];
      p.revision = revs[n];
      r.items[p.item!].state = "landed";
      p.review = { revision: revs[n], status: "published", reviewers: [], comments: [], ...(n === 0 ? { parent: 103 } : n === 2 ? { parent: 102 } : {}) };
    });
    for (const st of Object.values(r.stacks)) st.order = st.order.filter((x) => !ids.includes(x));
    const h = renderRequest(r, ctx, true).value;
    const at = ids.map((id) => h.indexOf(`data-patch="${id}"`));
    assert.ok(at.every((x) => x > 0) && at[0] < at[2] && at[2] < at[1], String(at));
  });

  it("a fix of two patches shows its least advanced one's icon: one accepted, the other waiting for review, waits for review", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    const st = Object.values(r.stacks)[0];
    const first = r.patches[st.order[0]];
    const second = { ...structuredClone(first), id: `${first.id}-2`, sha: "f".repeat(40), revision: 902 };
    r.patches[second.id] = second;
    st.order.splice(1, 0, second.id);
    r.items[first.item!].state = "waiting for review";
    first.revision = 901;
    first.review = { revision: 901, status: "accepted", reviewers: [{ name: "smaug", status: "accepted" }], comments: [] };
    second.review = { revision: 902, status: "needs-review", reviewers: [{ name: "smaug", status: "pending" }], comments: [] };
    const row = fixOf(renderRequest(r, ctx, true).value, `fix-${first.item}`);
    assert.match(row, /<span class="st review"/);
  });

  it("a work item moved to another request is with the closed ones, not under Taken over by you", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    const [moved, yours] = Object.values(r.items).filter((i) => i.id !== "i-annotations").slice(0, 2);
    for (const i of [moved, yours]) i.state = "taken over";
    r.movedTo = { [moved.id]: "r-20261116-other" };
    // Out of the stack, as the rewrite once they left leaves them.
    for (const st of Object.values(r.stacks)) st.order = st.order.filter((pid) => ![moved.id, yours.id].includes(r.patches[pid].item ?? ""));
    const h = renderRequest(r, ctx, true).value;
    const taken = h.slice(h.indexOf("<h3>Taken over by you</h3>"), h.indexOf('data-fold="closed-groups"'));
    assert.ok(taken.length > 0 && !taken.includes("r-20261116-other"), "yours only");
    assert.ok(h.slice(h.indexOf('data-fold="closed-groups"')).includes("r-20261116-other"), "the moved one with the closed ones");
  });

  it("the last landed patches come first, even when their parent on Phabricator is still in review", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    const ids = Object.values(r.patches).filter((p) => p.item).map((p) => p.id).slice(0, 3);
    // ids[0] under ids[1], landed first; ids[2] landed later, its parent (D200) not landed.
    ids.forEach((id, n) => {
      const p = r.patches[id];
      p.revision = 101 + n;
      r.items[p.item!].state = "landed";
      p.review = { revision: 101 + n, status: "published", reviewers: [], comments: [], ...(n === 1 ? { parent: 101 } : n === 2 ? { parent: 200 } : {}) };
      r.landedAt[id] = n === 2 ? "2026-10-16T08:00:00.000Z" : "2026-10-12T08:00:00.000Z";
    });
    for (const st of Object.values(r.stacks)) st.order = st.order.filter((x) => !ids.includes(x));
    const h = renderRequest(r, ctx, true).value;
    const at = ids.map((id) => h.indexOf(`data-patch="${id}"`));
    assert.ok(at.every((x) => x > 0) && at[2] < at[1] && at[1] < at[0], String(at));
  });

  it("a group's landed patch is listed with what landed while its other patch is still in review", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    const first = r.patches["p-nimbus"];
    const st = Object.values(r.stacks).find((x) => x.order.includes(first.id))!;
    // A second patch of its group, landed; the first still in review.
    const second = { ...structuredClone(first), id: `${first.id}-2`, revision: 202, review: { revision: 202, status: "published", reviewers: [], comments: [] } };
    r.patches[second.id] = second;
    st.order = [...st.order, second.id];
    const h = renderRequest(r, ctx, true).value;
    const landed = h.slice(h.indexOf('<div class="sec landed-section" data-fold="landed-folded">'));
    assert.ok(h.indexOf('<div class="sec landed-section" data-fold="landed-folded">') > 0 && landed.includes(`data-patch="${second.id}"`), "in the Landed section");
    assert.ok(!landed.includes(`data-patch="${first.id}"`) && h.includes(`data-patch="${first.id}"`), "the other one still in the stack");
  });

  it("landable needs every hard dep landed or landable", () => {
    const h = expanded("r-20261005-newtab");
    const nimbus = h.slice(h.indexOf('data-patch="p-nimbus"'));
    assert.doesNotMatch(nimbus.slice(0, nimbus.indexOf("</summary>")), /landable/);
  });

  it("every request has a Tell the factory box", () => {
    for (const r of source.listRequests()) {
      assert.ok(renderRequest(r, ctx, true).value.includes(cmd({ cmd: "tell-factory", request: r.id })), r.id);
    }
  });
});

describe("a burndown with closed groups, running agents and a dropped patch", () => {
  const ID = "r-20261015-enterprisepolicies";
  const h = expanded(ID);
  const section = (from: string, to: string) => h.slice(h.indexOf(from), h.indexOf(to, h.indexOf(from)));

  it("shows only the config fields that have a value, in words, and nothing when the title already says it all", () => {
    assert.doesNotMatch(h, /data-fold="config"/, "the folder is already in the title");
    assert.doesNotMatch(h, /<b>tests<\/b>|\[\]/);
    const r = structuredClone(get(ID));
    r.config = { folders: [], tests: [], platforms: [], constraints: [] };
    assert.doesNotMatch(renderRequest(r, ctx, true).value, /data-fold="config"/);
  });

  it("lists the patch of a left-as-is group as dropped on the group's row, without a bug number", () => {
    assert.doesNotMatch(h, /Bug 0/);
    assert.doesNotMatch(h, /data-patch=/);
    assert.match(rowOf(h, "item-i-annotations"), /<div>Dropped patch: “Convert scoping skip-if[^”]*” <a href="\/requests\/[^"]+\/patches\/p-runif\/view"/);
    assert.match(rowOf(h, "item-i-annotations"), /<span class="state">closed: Dropped the run-if commit/, "the reason is the group's own line");
    assert.doesNotMatch(h, /<span class="closed">/, "closed groups aren't counted in its progress");
    // Handed over (taken over, moved): counted on its line, not the factory's.
    const r = structuredClone(get(ID));
    r.items["i-annotations"].state = "taken over";
    const head = renderRequest(r, ctx, false).value;
    assert.match(head.slice(0, head.indexOf("</summary>")), /<span class="handed-over" style="flex-grow:1"><\/span><\/span>[^]*<span class="handed-over">1 handed over<\/span>/, "grey, last in its bar");
    assert.doesNotMatch(String(renderStrip([r], ctx)), /handed over/);
    assert.doesNotMatch(h, /<h3>Patches<\/h3>/, "no heading over dropped patches alone");
  });
  it("names tests relative to the request's folder, with the full path in its tooltip and the message under it", () => {
    const row = rowOf(h, "item-i-browser-policy-trackingprotection");
    assert.match(row, /<span class="name" title="browser\/components\/enterprisepolicies\/tests\/browser\/trackingprotection\/browser_policy_trackingprotection\.js\n[^"]*"><a href="https:\/\/tests\.firefox\.dev\/test\.html\?test=[^"]*"[^>]*>trackingprotection\/browser_policy_trackingprotection\.js<\/a><\/span>/);
    assert.match(h, />browser_policy_sitepolicies_jit\.js<\/a><\/span>/);
    assert.match(row, /<div class="rowbody"><h4 class="part">The failure<\/h4><div class="partbody"><div class="failure">leaked 1 window\(s\) until shutdown \[url = about:preferences#etp\]<\/div>/);
  });
  it("a waiting row's icon says what it waits for", () => {
    const r = structuredClone(get(ID));
    const i = Object.values(r.items).find((x) => x.state === "investigating")!;
    i.state = "not started";
    for (const j of Object.values(r.jobs)) if (j.item === i.id) j.endedAt ??= "2026-10-15T08:00:00.000Z";
    assert.match(rowOf(renderRequest(r, ctx, true).value, `item-${i.id}`), /<span class="st wait" title="Not started yet[^"]*">/);
  });
  it("shows running work in the group rows, with the group's cost at the end of its line", () => {
    assert.match(h, /<span class="end"><a class="cost" href="[^"]*%3Fitem%3Di-[^"]*" target="_blank" rel="noopener" title="Agent cost of this item so far: its profile">\$0\.40<\/a><\/span><span class="state"><span class="working">investigating · <span data-since="2026-10-15T08:53:00.000Z">7 min<\/span><\/span><\/span>/);
    assert.match(h, /<span class="state"><span class="working">investigating · <span data-since="2026-10-15T08:54:00.000Z">6 min<\/span><\/span><\/span>/);
    assert.match(h, /<span class="state"><span class="working">building its worktree · <span data-since/);
  });
  it("puts the running groups first, then the others, and folds the closed ones with their full reasons", () => {
    const at = (item: string) => h.indexOf(`data-item="${item}"`);
    const fold = h.indexOf('<details class="fold" data-fold="closed-groups"><summary class="sec-head"><span class="sec-name">Closed (4)');
    assert.match(h, /<span class="sec-name">Closed \(4\)<\/span><span class="sec-cost">\$\d+\.\d\d<\/span><\/summary>/);
    assert.ok(fold > 0);
    assert.ok(at("i-browser-policy-trackingprotection") < fold);
    for (const closed of ["i-annotations", "i-browser-policy-firefoxhome", "i-browser-policy-firefoxhome-2", "i-browser-policy-sitepolicies-jit"]) {
      assert.ok(at(closed) > fold, closed);
    }
    assert.match(rowOf(h, "item-i-annotations"), /<a class="cost" href="[^"]*" target="_blank" rel="noopener" title="Agent cost of this item so far: its profile">\$0\.62<\/a><\/span><span class="state">closed: Dropped the run-if commit per review;[^<]*nothing left to convert and the DEBUG un-skip push showed no failures to fix\.<\/span>/);

    const r = structuredClone(get(ID));
    r.jobs["j-wt-sw2"].endedAt = "2026-10-15T09:00:00.000Z";
    r.items["i-browser-policy-firefoxhome"].state = "handed back";
    const h2 = renderRequest(r, ctx, true).value;
    assert.ok(h2.indexOf('data-item="i-browser-policy-trackingprotection"') < h2.indexOf('data-item="i-browser-policy-sitepolicies-serviceworke-2"'), "not started after running");
    assert.match(h2, /<span class="sec-name">Closed \(4\)<\/span><span class="sec-cost">/);
  });
  it("offers to redo the skip-ifs group with today's skip-ifs, and only that group", () => {
    assert.ok(rowOf(h, "item-i-annotations").includes(cmd({ cmd: "redo-annotations", request: ID })));
    assert.match(rowOf(h, "item-i-annotations"), />Redo with today&#39;s skip-ifs<\/button>/);
    assert.doesNotMatch(rowOf(h, "item-i-browser-policy-firefoxhome"), /redo-annotations/);
    const r = structuredClone(get(ID));
    r.items["i-annotations"].state = "investigating";
    r.jobs["j-redo-run"] = { ...Object.values(r.jobs)[0], job: "j-redo-run", item: "i-annotations", endedAt: undefined };
    assert.doesNotMatch(renderRequest(r, ctx, true).value, /Redo with today/, "not while one of its jobs runs");
  });
  it("doesn't offer to file the bug a report drafted without a patch to attach", () => {
    assert.doesNotMatch(h, /Workers start slowly|enter_bug|tofile/);
  });
  it("lists the file names of a small group", () => {
    assert.match(h, />browser_policy_managedbookmarks\.js<\/a>, <a [^>]*>browser_policy_search_engine\.js<\/a><\/span>/);
  });
  it("lists a group's agents under it, newest first, with the scripts that run or failed, and folds the request's own jobs", () => {
    const row = rowOf(h, "item-i-browser-policy-sitepolicies-serviceworke-2");
    assert.match(row, /<div class="job"><span class="res run"><a href="\/api\/requests\/[^"]+\/jobs\/j-wt-sw2\/log" target="_blank" rel="noopener" title="Its output">build worktree<\/a><\/span>/, "a script opens its log");
    const tp = rowOf(h, "item-i-browser-policy-trackingprotection");
    assert.match(tp, /<span class="res run">investigating<\/span> <span class="sub">Opus · <a href="[^"]*%2Fprofile\?thread=0" target="_blank" rel="noopener" title="Its profile, so far">running/, "a running agent's time opens its profile so far");
    assert.doesNotMatch(tp, /<span class="res ok">(lint message|build worktree)</);
    assert.doesNotMatch(h, /data-fold="jobs"[^]*j-inv-tp/, "a group's jobs aren't the request's");
  });
  it("lists a build that went fine when it made a mach profile, with its profile", () => {
    const r = structuredClone(get(ID));
    r.jobs["j-wt-sw2"] = { ...r.jobs["j-wt-sw2"], endedAt: "2026-10-15T09:00:00.000Z", exitCode: 0, machProfiles: 1 };
    const row = rowOf(renderRequest(r, ctx, true).value, "item-i-browser-policy-sitepolicies-serviceworke-2");
    assert.match(row, />build worktree<\/a>/);
    assert.match(row, />build profile<\/a>/);
    delete r.jobs["j-wt-sw2"].machProfiles;
    assert.doesNotMatch(rowOf(renderRequest(r, ctx, true).value, "item-i-browser-policy-sitepolicies-serviceworke-2"), /build worktree/, "not one that built nothing");
  });
  it("shows under a failed build its error, and links to its mach profiles in the profiler", () => {
    const r = structuredClone(get(ID));
    r.jobs["j-wt-sw2"] = { ...r.jobs["j-wt-sw2"], endedAt: "2026-10-15T09:00:00.000Z", exitCode: 1, error: "built but can't run a mochitest", machProfiles: 1 };
    const row = rowOf(renderRequest(r, ctx, true).value, "item-i-browser-policy-sitepolicies-serviceworke-2");
    const url = encodeURIComponent(`http://factory:4300/api/requests/${ID}/jobs/j-wt-sw2/mach-profile-1`);
    assert.match(row, new RegExp(` · <a href="http://localhost:4242/from-url/${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*>build profile</a>`));
    assert.match(row, /<span class="outcome clamp1" title="built but can&#39;t run a mochitest">built but can&#39;t run a mochitest<\/span>/);
  });

  it("shows each note of the request as its subject in bold, the rest when opened", () => {
    const r = structuredClone(get(ID));
    r.notes = [
      { t: "2026-10-15T08:00:00.000Z", text: "Dry run: try push A not made." },
      { t: "2026-10-15T08:00:00.000Z", text: "Shell in /wt done: a\nb" },
      { t: "2026-10-15T08:00:00.000Z", text: "Superseded by r-x." },
    ];
    const h = renderRequest(r, ctx, true).value;
    assert.match(h, /<details class="fold" data-fold="notes"><summary class="sec-head"><span class="sec-name">Notes \(\d+\)<\/span><\/summary><div class="notes"><details class="note" data-fold="[^"]*"><summary><b>Dry run<\/b> <span class="sub">Oct 15<\/span><\/summary><p>try push A not made\.<\/p><\/details>/);
    assert.match(h, /<b>Shell in \/wt done<\/b> <span class="sub">Oct 15 · 2 points<\/span><\/summary><ul><li>a<\/li><li>b<\/li><\/ul>/);
    assert.match(h, /<div class="note"><b>Superseded by r-x\.<\/b>/);
  });

  it("says a retried failure in words, then where in a table, on a patch's row", () => {
    const r = structuredClone(get("r-20261013-tab-failures"));
    r.items["i-close"].group.message = "Test had failures, will retry";
    r.items["i-close"].group.configs = ["test-linux2404-64/debug-mochitest-plain-standalone", "test-windows11-64-25h2/opt-mochitest-plain-standalone"];
    const row = rowOf(renderRequest(r, ctx, true).value, "patch-p-close");
    assert.match(row, /<div class="failure">Failed, then passed when retried in a fresh browser[^<]*<a [^>]*>[^<]*<\/a><\/div><table class="ptable"><thead><tr><th>Job<\/th><th>Linux<\/th><th>Windows<\/th>/);
  });
  it("lets you tell the author of a ready patch what to change", () => {
    const r = structuredClone(get("r-20261013-tab-failures"));
    r.jobs["j-inv-close"] = { ...r.jobs["j-inv-spinner"], job: "j-inv-close", item: "i-close", endedAt: "2026-10-15T08:00:00.000Z", exitCode: 0, sessionId: "s-close" };
    r.items["i-close"].jobs.push("j-inv-close");
    const row = rowOf(renderRequest(r, ctx, true).value, "patch-p-close");
    assert.ok(row.includes(cmd({ cmd: "comment-fix", request: r.id, patch: "p-close" })), "listed under Your comments with its answer");
    assert.match(row, />Send</);
    // Also while a try push its author asked for waits for your approval: that ⚑ has no box of its own.
    r.pushes["close-ask-1"] = { id: "close-ask-1", purpose: "its reviewer's question", command: ["./mach", "try"] };
    r.pushChanges = {};
    r.needsUser.push({ key: "approve-push:close-ask-1", action: "Approve try push close-ask-1", detail: "", item: "i-close", push: "close-ask-1", since: r.createdAt });
    const asked = rowOf(renderRequest(r, ctx, true).value, "patch-p-close");
    assert.ok(asked.includes(cmd({ cmd: "comment-fix", request: r.id, patch: "p-close" })), "its author still told what to change");
  });

  it("names the test a patch fixes on its second line, linked to its tests.firefox.dev dashboard", () => {
    const h = expanded("r-20261013-tab-failures");
    assert.match(
      rowOf(h, "patch-p-close"),
      /<span class="state">reviewed: waiting for the rest of the stack · fixes <b><a href="https:\/\/tests\.firefox\.dev\/test\.html\?test=browser%2Fbase%2Fcontent%2Ftest%2Ftabs%2Fbrowser_tabCloseSpacer\.js" target="_blank" rel="noopener" title="Its failures on tests\.firefox\.dev">browser\/base\/content\/test\/tabs\/browser_tabCloseSpacer\.js<\/a><\/b><\/span>/,
    );
  });

  it("shows earlier recovery plans as history, without buttons", () => {
    const r = structuredClone(get("r-20261013-tab-failures"));
    r.needsUser = [];
    const h = renderRequest(r, ctx, true).value;
    const at = h.indexOf('data-fold="notes"><summary class="sec-head">');
    assert.ok(at > 0, "folded with the notes, with their count");
    const past = h.slice(at, h.indexOf("</details>", h.indexOf('<details class="note"', at)));
    assert.match(past, /<summary><b>You said: “the browser_tabSpinner agent has been at it for 6 hours”<\/b>/);
    assert.match(past, /<li>Can't do: Read the profile/);
    assert.doesNotMatch(past, /<form|checkbox|Run checked/);
  });

  it("shows on each investigated row the kinds of evidence and the reproduction, with links to its author's files", () => {
    const r = structuredClone(get(ID));
    const i = r.items["i-browser-policy-trackingprotection"];
    i.investigation = { state: "fix verified locally", summary: "s", cause: "the query holds the window", verification: "v", commits: [], landsAfter: [], feedback: [] };
    for (const j of i.jobs) r.jobs[j] = { ...r.jobs[j], endedAt: r.jobs[j].endedAt ?? "2026-10-15T08:59:00.000Z", exitCode: 0 };
    r.jobs["j-inv-tp"].sessionId = "s-tp";
    const trust = () => /<span class="trust">(.*?)<\/span><\/summary>/.exec(rowOf(renderRequest(r, ctx, true).value, `item-${i.id}`))?.[1] ?? "";
    assert.match(trust(), /^<span class="weak">Evidence not reported<\/span> · <span class="weak">Reproduction not reported<\/span> <form/);
    assert.match(trust(), />Ask its author<\/button>/, "its author can still say");
    assert.ok(trust().includes(cmd({ cmd: "continue", request: r.id, item: i.id })));
    i.investigation.evidence = [{ source: "code reading", finding: "f" }];
    i.investigation.reproduction = { reproduced: false, where: "locally", before: "0 of 50" };
    assert.match(trust(), /^Evidence: <span class="weak">code reading only<\/span> · <span class="bad">Not reproduced<\/span>/);
    i.investigation.evidence.push({ source: "profile", finding: "f" });
    i.investigation.reproduction = { reproduced: true, where: "on try", widened: true, before: "5 of 5 runs", after: "0 of 15" };
    i.investigation.files = { evidence: "artifacts/evidence.md", reproduction: "artifacts/reproduction.md", widening: "artifacts/reproduction.diff" };
    const files = `/requests/${r.id}/items/${i.id}/files`;
    const t = trust();
    assert.equal(
      t,
      `<a href="${files}/evidence" target="_blank" rel="noopener" title="artifacts/evidence.md">Evidence</a>: code reading, profile · <a href="${files}/reproduction" target="_blank" rel="noopener" title="artifacts/reproduction.md">Reproduced on try</a>, <a href="${files}/widening" target="_blank" rel="noopener" title="artifacts/reproduction.diff">race widened</a>: <span class="rates" title="5 of 5 runs → with the fix 0 of 15">5 of 5 runs → 0 of 15</span>`,
    );
    assert.doesNotMatch(t, /Ask its author/);
  });
  it("shows a group's cause under The fix, not its verification", () => {
    const r = structuredClone(get(ID));
    const i = r.items["i-browser-policy-trackingprotection"];
    assert.doesNotMatch(rowOf(renderRequest(r, ctx, true).value, `item-${i.id}`), /The fix/, "nothing to show before a cause");
    i.investigation = { state: "fix verified locally", summary: "s", cause: "the query holds the window", verification: "ran it 50 times", commits: [], landsAfter: [], feedback: [] };
    const row = rowOf(renderRequest(r, ctx, true).value, `item-${i.id}`);
    assert.match(row, /<\/h4><div class="partbody"><div class="failure">[^]*<h4 class="part">The fix<\/h4><div class="why cause"><span>Cause:<\/span><div class="md"><p>the query holds the window<\/p><\/div><\/div>/);
    assert.doesNotMatch(row, /ran it 50 times/);
    assert.doesNotMatch(row, /Allow one try push|allow-push/);
  });



  it("shows a patch's review effort and value only when known", () => {
    const h = expanded("r-20261013-tab-failures");
    const patch = rowOf(h, "patch-p-close");
    assert.match(patch, /review effort \d\/5/);
    assert.match(patch, /<div class="failure">[^<]* · [\d.]+ failures\/week · /);
    assert.match(patch, /<h4 class="part">The failure<\/h4>[^]*<h4 class="part">What the factory did<\/h4>/, "in that order");
    const r = structuredClone(get("r-20261013-tab-failures"));
    delete r.patches["p-close"].effort;
    delete r.items["i-close"].group.ratePerWeek;
    const t = renderRequest(r, ctx, true).value;
    assert.doesNotMatch(t, /review effort|failures\/week/);
  });
  it("labels jobs by what they do", () => {
    assert.equal(jobLabel("worktree.ts create --build artifact"), "build worktree");
    assert.equal(jobLabel("lint-text.ts commit"), "lint message");
    assert.equal(jobLabel("failures.ts collect"), "collect failures");
    assert.equal(jobLabel("review-patch"), "critical review");
    assert.equal(jobLabel("draft-reply"), "draft-reply");
  });
});

describe("agent activity", () => {
  const log = readFileSync(resolve(FIXTURES, "../agents/stream-json-tools.jsonl"), "utf8");
  it("reads a run as a conversation: messages, tool calls with their output, in order", () => {
    const turns = conversationOf(log).map((t) => (t.kind === "call" ? `${t.tool}${t.subagent ? " in a subagent" : ""}${t.output === undefined ? "" : `: ${t.output}`}` : `${t.kind}: ${t.text}`));
    // The last line is still being written.
    assert.deepEqual(turns, ["said: I'll start by reading the test.", "Read: ...", "Grep", "Bash", "Agent", "Glob in a subagent", "Edit", "said: The spinner waits on a paint that never comes in headless mode."]);
  });

  it("shows the prompt, what the agent said, its tool calls on one line each, and its report last; no time or cost again", () => {
    const r = get("r-20261013-tab-failures");
    const job = { ...r.jobs["j-inv-spinner"], endedAt: "2026-10-15T08:00:00.000Z" };
    const turns = [...conversationOf(log), { kind: "call" as const, id: "t9", tool: "StructuredOutput", input: {} }];
    const summary = { done: true, report: { status: "fixed", summary: "Waits for the paint.", feedback: [], tests: ["a.js", "b.js"] }, costUsd: 0.5, toolUses: { count: 8, byName: {} } };
    const h = renderActivity(r.id, job, { prompt: "Fix browser_tabSpinner.js.\n", turns, summary, transcript: true }, ctx).value;
    assert.match(h, /^<div class="sub links"><a href="[^"]*\/transcript"[^>]*>Transcript<\/a><\/div>/);
    assert.doesNotMatch(h, /ran |\$0\.50|tool calls ·|StructuredOutput|Feedback/);
    const order = ['class="turn user prompt" data-expand', "I&#39;ll start by reading the test.", "<b>Read</b>", "<b>Edit</b>", 'class="turn agent report"'].map((x) => h.indexOf(x));
    assert.deepEqual([...order].sort((a, b) => a - b), order, "in order");
    assert.ok(!order.includes(-1));
    assert.match(h, /<details class="call" data-more="call-t3"><summary><b>Bash<\/b> <span class="mono">\.\/mach test browser\/base\/content\/test\/tabs\/browser_tabSpinner\.js --repeat 20<\/span>/);
    assert.match(h, /<pre class="in">\.\/mach test [^<]*\necho done<\/pre>/);
    assert.match(h, /<details class="call subagent" data-more="call-t5" title="in a subagent">/);
    assert.match(h, /<div class="turn agent report"><dl><dt>Status<\/dt><dd><div class="rtext"><div class="md"><p>fixed<\/p><\/div><\/div>/);
    // A file it names, opened in md-viewer from its item.
    const named = renderActivity(r.id, job, { turns: [], summary: { done: true, report: { summary: "Drafted in artifacts/bug-draft.md.", feedback: [{ target: "factory", text: "see artifacts/bug-draft.md" }] }, toolUses: { count: 0, byName: {} } }, transcript: false }, ctx).value;
    const href = `/requests/${r.id}/items/${job.item}/file?path=artifacts%2Fbug-draft.md`;
    assert.equal(named.split(`<a href="${href}"`).length - 1, 2, "in its summary and its feedback");
    // A multi-line message with a "- " list: a paragraph, then a list.
    const said = renderActivity(r.id, job, { turns: [{ kind: "said" as const, text: "Two causes:\n- the paint\n- the timer" }], summary: { done: false, toolUses: { count: 0, byName: {} } }, transcript: false }, ctx).value;
    assert.match(said, /<div class="turn agent"><div class="md"><p>Two causes:<\/p><ul><li>the paint<\/li><li>the timer<\/li><\/ul><\/div><\/div>/);
    // A long run of tool calls: the last ones shown, the earlier ones folded.
    const many = Array.from({ length: 6 }, (_, n) => ({ kind: "call" as const, id: `c${n}`, tool: "Read", input: { file_path: `f${n}.js` }, output: "x" }));
    const m = renderActivity(r.id, job, { turns: many, summary: { done: false, toolUses: { count: 6, byName: {} } }, transcript: false }, ctx).value;
    assert.match(m, /<div class="calls"><details class="more" data-more="calls-c0"><summary>3 earlier tool calls<\/summary>(<details class="call" data-more="call-c[012]">[^]*?<\/details>){3}<\/details><details class="call" data-more="call-c3">/);
  });
});

describe("a group's jobs", () => {
  const r = structuredClone(get("r-20261013-tab-failures"));
  const base = r.jobs["j-inv-spinner"];
  const job = (id: string, extra: Partial<typeof base>) => {
    r.jobs[id] = { ...base, job: id, endedAt: "2026-10-15T04:00:00.000Z", exitCode: 0, ...extra };
    r.items["i-spinner"].jobs.push(id);
  };
  r.items["i-spinner"].jobs = [];
  job("j-a1", { costUsd: 1.5, model: "opus", purpose: { key: "author:i-spinner:1", what: "author", item: "i-spinner", reason: "initial" } });
  job("j-r1", { name: "review-patch", costUsd: 0.25, model: "sonnet", sessionId: "rv1", purpose: { key: "review:1", what: "review", item: "i-spinner" } });
  job("j-b1", { kind: "build", name: "worktree.ts create --build artifact", exitCode: 1, costUsd: undefined, model: undefined, sessionId: undefined });
  job("j-b2", { kind: "build", name: "worktree.ts create --build artifact", exitCode: 0, costUsd: undefined, model: undefined, sessionId: undefined });
  job("j-a2", { costUsd: 0.5, model: "opus", purpose: { key: "author:i-spinner:2", what: "author", item: "i-spinner", reason: "continue" } });
  job("j-x", { kind: "script", name: "lint-text.ts commit", exitCode: 2, costUsd: undefined, model: undefined, sessionId: undefined });

  it("shows the running ones and failures that still matter, the others on one line with their cost by model", () => {
    const run = structuredClone(r);
    run.jobs["j-a2"] = { ...run.jobs["j-a2"], endedAt: undefined, exitCode: undefined };
    const row = rowOf(renderRequest(run, ctx, true).value, "item-i-spinner");
    const jobs = row.slice(row.indexOf('<div class="jobs">'));
    assert.ok(jobs.startsWith('<div class="jobs"><details class="job" data-fold="job-j-x"') || jobs.includes('data-fold="job-j-a2"'));
    const fold = jobs.slice(jobs.indexOf('<details class="fold ended"'));
    const before = jobs.slice(0, jobs.indexOf('<details class="fold ended"'));
    assert.match(before, /data-fold="job-j-a2" data-watch="[^"]*" data-live>/, "running");
    assert.match(before, /lint message/, "a failure nothing ran again after");
    assert.doesNotMatch(before, /build worktree|data-fold="job-j-a1"|data-fold="job-j-r1"/);
    assert.match(fold, /^<details class="fold ended" data-fold="jobs-i-spinner"><summary>2 agent runs, 1 other job · <a class="cost" href="[^"]*item%3Di-spinner[^"]*" target="_blank" rel="noopener" title="Opus \$1\.50 · Sonnet \$0\.25 · its profile">\$1\.75<\/a><\/summary>/);
    assert.match(fold, /build worktree/, "the failed build that ran again since is in the fold");
    // Its author running: what you send reaches it after its current command, from the bottom of its panel.
    assert.match(before, /data-fold="job-j-a2"[^]*?<div class="talk">[^]*?title="Its author gets your message after its current command, and goes on with it">Send</);
    // Its cost so far: its session's, less its session's earlier runs.
    const session = run.jobs["j-a2"].sessionId!;
    const earlier = Object.values(run.jobs).filter((j) => j.sessionId === session && j.job !== "j-a2").reduce((n, j) => n + (j.costUsd ?? 0), 0);
    const unpriced = structuredClone(run);
    delete unpriced.jobs["j-a2"].costUsd;
    const priced = rowOf(renderRequest(unpriced, { ...ctx, sessionCost: () => earlier + 2 }, true).value, "item-i-spinner");
    assert.match(priced, /title="Its cost so far, estimated from its transcript: its profile">≈\$2\.00<\/a>/);
    assert.match(priced, /title="Agent cost of this item so far, with an estimate for its running agent: its profile">≈\$/);
    run.agentMessages = [{ msg: "c1", item: "i-spinner", job: "j-a2", session: run.jobs["j-a2"].sessionId!, text: "Also check macOS.", t: "2026-10-15T08:00:00.000Z" }];
    const sent = rowOf(renderRequest(run, ctx, true).value, "item-i-spinner");
    assert.match(sent, /<div class="talk"><ul class="sent"><li><span class="sub">you, <span data-since="2026-10-15T08:00:00.000Z"><\/span> ago:<\/span> Also check macOS\. <span class="sub">· it gets it after its current command<\/span><\/li><\/ul><form/);
  });

  it("lists its patch's moz-phab runs, which went fine, with moz-phab's profile of each", () => {
    const sent = structuredClone(r);
    sent.jobs["j-mp"] = { ...base, job: "j-mp", item: "i-spinner", kind: "script", name: "moz-phab submit --single", endedAt: "2026-10-15T05:00:00.000Z", exitCode: 0, costUsd: undefined, model: undefined, sessionId: undefined, machProfiles: 1, purpose: { key: "mozphab:j-mp", what: "mozphab", stack: "s" } };
    sent.items["i-spinner"].jobs.push("j-mp");
    const row = rowOf(renderRequest(sent, ctx, true).value, "item-i-spinner");
    assert.match(row, /<summary>3 agent runs in 2 sessions, 2 other jobs · /);
    assert.match(row, /moz-phab submit --single<\/a>[^]*?title="moz-phab&#39;s profile of it, in the Firefox Profiler">profile<\/a>/);
  });

  it("counts sessions when agents were resumed, and offers a box to talk to the latest author session's latest run only", () => {
    const row = rowOf(renderRequest(r, ctx, true).value, "item-i-spinner");
    assert.match(row, /<summary>3 agent runs in 2 sessions, 1 other job · /);
    const talk = (id: string) => new RegExp(`data-fold="job-${id}"[^]*?</summary><div class="activity">Loading…</div><div class="talk"><form`).test(row.slice(row.indexOf(`data-fold="job-${id}"`)).split("</details>")[0] + "</details>");
    assert.ok(talk("j-a2") && !talk("j-a1"), "its session's latest run only");
    assert.ok(!talk("j-r1"), "not a reviewer");
    assert.ok(row.includes(cmd({ cmd: "continue", request: r.id, item: "i-spinner" })));
    const closed = structuredClone(r);
    closed.items["i-spinner"].state = "left as-is";
    assert.doesNotMatch(rowOf(renderRequest(closed, ctx, true).value, "item-i-spinner"), /lint message[^]*<details class="fold ended"/, "failures of a closed group are folded");
  });
});

describe("escaping", () => {
  it("escapes every value from the state", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    r.text = "<script>alert(1)</script>";
    r.folder = undefined;
    r.kind = "try-push";
    r.patches["p-sponsored"].title = 'Bug 1 - <img src=x onerror="alert(1)">';
    r.needsUser[0].detail = "</span><script>x</script>";
    const h = renderRequest(r, ctx, true).value;
    assert.doesNotMatch(h, /<script>|<img/);
    assert.match(h, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(h, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  });

  it("only links to https try push URLs, showing the jobs not scheduled yet", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    r.pushes.v2.url = "javascript:alert(1)";
    r.pushes.v2.rev = "abc&x=<y>";
    const pages = [renderRequest(r, ctx, true).value, renderOverview([r], ctx)];
    for (const h of pages) {
      assert.doesNotMatch(h, /javascript:/);
      assert.ok(h.includes('href="https://treeherder.mozilla.org/jobs?repo=try&amp;revision=abc%26x%3D%3Cy%3E&amp;resultStatus=unscheduled%2Ctestfailed%2Cbusted%2Cexception%2Csuccess%2Cretry%2Cusercancel%2Crunning%2Cpending%2Crunnable"'));
    }
  });
});

describe("push status", () => {
  it("counts the requested test tasks when known, else Treeherder's jobs", () => {
    const p = { id: "initial", purpose: "verify", progress: { done: 30, total: 50, failures: 2 } } as unknown as Parameters<typeof pushStatus>[0];
    assert.equal(pushStatus(p), "30/50, 2 failures");
    assert.equal(pushStatus({ ...p, progress: { ...p.progress!, tests: { done: 7, total: 20 } } }), "7/20 test tasks, 2 failures");
  });
});

describe("a made push's row", () => {
  const ID = "r-20261013-dom-indexeddb";
  const job = (id: string, item: string, reason: string, key: string, extra = {}) =>
    ({ job: id, kind: "agent", name: "investigate-and-fix", item, purpose: { key, what: "author", item, reason }, startedAt: "2026-10-15T08:00:00.000Z", ...extra }) as unknown as RequestState["jobs"][string];
  // Tests named relative to the request's folder.
  const made = () => ({ ...structuredClone(get(ID)), folder: "dom/indexedDB/test/unit" });
  const stateOf = (row: string) => /<span class="state">(.*?)<\/span>/.exec(row)?.[1];
  const cell = (test: string, verdict: string, config = "linux") => ({ test: `dom/indexedDB/test/unit/${test}`, config, verdict, evidence: `why ${test}` }) as NonNullable<RequestState["pushes"][string]["analysis"]>[number];

  it("says what the factory did with each test that failed: by what it did, then why, its jobs and command folded", () => {
    const r = made();
    r.pushes.initial.analysis = [cell("test_a.js", "infra"), cell("test_b.js", "infra", "mac"), cell("test_c.js", "pre-existing")];
    const row = rowOf(renderRequest(r, ctx, true).value, "push-initial");
    assert.equal(stateOf(row), "14 failures, 2 groups · 3 tests: 3 ignored");
    assert.deepEqual(decisionsOf(row), [
      "Ignored: infra: the job failed, not a test; a retrigger is a push, ask for it: test_a.js, test_b.js",
      "Ignored: central fails the same way: not this request's to fix: test_c.js",
    ]);
    // Triage's evidence is the row's tooltip.
    assert.match(row, /<tr title="linux\nwhy test_a\.js">/);
    // A job that failed as a whole, which triage names by its manifest or task id: named by its job.
    r.pushes.initial.analysis = [cell("a/mochitest.toml", "infra"), { ...cell("x", "infra"), test: undefined, taskId: "fRPeDsC6TZ" }];
    const jobs = rowOf(renderRequest(r, ctx, true).value, "push-initial");
    assert.deepEqual(decisionsOf(jobs), ["Ignored: infra: the job failed, not a test; a retrigger is a push, ask for it: linux"]);
    assert.match(row, /<details class="fold" data-fold="pushjobs-initial"><summary>Its jobs, commits and command<\/summary><pre class="mono command">/);
  });

  it("says which work item each test that failed went to, when triage didn't look at it", () => {
    const r = made();
    const item = Object.values(r.items).find((i) => i.group.tests.some((t) => t.endsWith("test_quota.js")))!;
    r.pushes.initial.failing = [
      { test: item.group.tests.find((t) => t.endsWith("test_quota.js"))!, configs: ["test-linux/opt-xpcshell", "test-mac/opt-xpcshell"] },
      { test: "dom/indexedDB/test/unit/test_nobody.js", configs: ["test-linux/opt-xpcshell"] },
    ];
    r.pushes.initial.analysis = [cell("test_a.js", "infra")];
    const row = rowOf(renderRequest(r, ctx, true).value, "push-initial");
    assert.equal(stateOf(row), "14 failures, 2 groups · 3 tests: 1 worked on, 1 ignored, 1 not decided");
    assert.deepEqual(decisionsOf(row), [
      "Worked on: its work item has it: test_quota.js (its work item: needs you: Someone else may be fixing test_quota.js)",
      "Ignored: infra: the job failed, not a test; a retrigger is a push, ask for it: test_a.js",
      "Not decided: not triaged: test_nobody.js",
    ]);
    // As try.html shows a test: where it failed.
    assert.match(row, /<td class="chips"><span class="fchip os-linux">Linux<\/span><\/td><td class="chips"><span class="fchip b-opt">opt<\/span><\/td>/);
    // Read since with its messages and reruns: those, and an intermittent one is ignored.
    r.pushes.initial.failing[1] = { ...r.pushes.initial.failing[1], jobs: 1, passed: 1, failures: ["Test timed out"], intermittent: true };
    const again = rowOf(renderRequest(r, ctx, true).value, "push-initial");
    assert.ok(decisionsOf(again).includes("Ignored: passed on rerun: an intermittent failure, not this request's to fix: test_nobody.js passed on rerun"));
    assert.match(again, /<td class="n int" title="Failed in 1 job, passed in 1">1<span class="of">\/2<\/span><\/td><td><span class="st timeout" title="It timed out">TIMEOUT<\/span>/);
    assert.match(again, /<div class="msg mono clamp1"[^>]*>Test timed out<\/div>/);
    // Counted as try.html counts them: a test the harness reran in its job, where it passed, failed no job.
    assert.match(again, /<div class="sub tally">2 tests failed; 1 more failed, then passed when rerun in their job<\/div>/);
  });

  it("names the groups whose authors got its failures", () => {
    const r = made();
    r.jobs["j-a"] = job("j-a", "i-idb-quota", "try", "author:i-idb-quota:try:initial");
    r.jobs["j-b"] = job("j-b", "i-idb-quota", "try", "author:i-idb-quota:try:initial:final");
    r.jobs["j-other"] = job("j-other", "i-idb-upgrade", "try", "author:i-idb-upgrade:try:initial-2");
    assert.equal(stateOf(rowOf(renderRequest(r, ctx, true).value, "push-initial")), "14 failures, 2 groups · sent to the author of test_quota.js");
    r.jobs["j-other"] = job("j-other", "i-idb-upgrade", "try", "author:i-idb-upgrade:try:initial");
    assert.equal(stateOf(rowOf(renderRequest(r, ctx, true).value, "push-initial")), "14 failures, 2 groups · sent to the authors of test_quota.js, test_upgrade.js, test_upgrade_v2.js");
  });

  it("a push its author asked for: what that author made of it", () => {
    const r = made();
    // Named after the run that asked (j-1).
    r.pushes["idb-quota-ask-b461"] = { ...r.pushes.initial, id: "idb-quota-ask-b461" };
    delete (r.pushes as Record<string, unknown>).initial;
    const state = () => stateOf(rowOf(renderRequest(r, ctx, true).value, "push-idb-quota-ask-b461"));
    // Finished, and no run of its author got its results.
    assert.equal(state(), "14 failures, 2 groups");
    r.jobs["j-ask"] = job("j-ask", "i-idb-quota", "asked push", "author:i-idb-quota:asked:j-1");
    assert.equal(state(), "14 failures, 2 groups · its author is reading the results");
    r.jobs["j-ask"] = job("j-ask", "i-idb-quota", "asked push", "author:i-idb-quota:asked:j-1", { endedAt: "2026-10-15T08:30:00.000Z", outcome: "fix verified locally: not its patch" });
    assert.equal(state(), "14 failures, 2 groups · its author: fix verified locally: not its patch");
    // A later push it asked for has its own answer, not this one's.
    r.jobs["j-later"] = job("j-later", "i-idb-quota", "asked push", "author:i-idb-quota:asked:j-2", { endedAt: "2026-10-16T08:30:00.000Z", outcome: "fix verified locally: green" });
    assert.equal(state(), "14 failures, 2 groups · its author: fix verified locally: not its patch");
    // The other tests that failed in it, to their work items.
    const other = Object.values(r.items).find((i) => i.id !== "i-idb-quota")!;
    r.pushes["idb-quota-ask-b461"].failing = [{ test: other.group.tests[0], configs: ["test-linux/opt-xpcshell"] }];
    assert.equal(state(), "14 failures, 2 groups · 1 test: 1 worked on · its author: fix verified locally: not its patch");
    // One you dropped that another request has: that request's.
    other.state = "handed back";
    const elsewhere = { ...r, id: "r-other", title: "Other failures" };
    const row = () => rowOf(renderRequest(r, { ...ctx, testElsewhere: (t) => (t === other.group.tests[0] ? elsewhere : undefined) }, true).value, "push-idb-quota-ask-b461");
    assert.match(decisionsOf(row())[0], /^Ignored: left to Other failures: it has a work item for it: /);
    assert.match(row(), /<tr class="dhead"><td colspan="5">left to <a href="\/requests\/r-other">Other failures<\/a>: it has a work item for it<\/td><\/tr>/);
  });

  it("a green push says only that", () => {
    const r = made();
    r.pushes.initial = { ...r.pushes.initial, result: "green", summary: "green" };
    const row = rowOf(renderRequest(r, ctx, true).value, "push-initial");
    assert.equal(stateOf(row), "green");
    assert.doesNotMatch(row, /What it showed/);
  });
});

describe("failure table", () => {
  it("parses a job name into its OS, build and suite", () => {
    assert.deepEqual(parseConfig("test-linux2404-64-shippable/opt-mochitest-browser-chrome-swr"), { os: "Linux", build: "opt", suite: "browser-chrome-swr" });
    assert.deepEqual(parseConfig("test-linux2404-64-asan/opt-xpcshell"), { os: "Linux", build: "asan", suite: "xpcshell" });
    assert.deepEqual(parseConfig("test-linux1804-64-tsan-qr/opt-mochitest-plain"), { os: "Linux", build: "tsan", suite: "plain" });
    assert.deepEqual(parseConfig("test-windows11-64-25h2/debug-mochitest-browser-chrome-3"), { os: "Windows", build: "debug", suite: "browser-chrome" }, "chunks are one job");
    assert.deepEqual(parseConfig("test-linux2404-64-ccov/opt-xpcshell"), { os: "Linux", build: "ccov", suite: "xpcshell" });
    assert.deepEqual(parseConfig("test-windows11-64-24h2/debug-mochitest-devtools-chrome"), { os: "Windows", build: "debug", suite: "devtools-chrome" });
    assert.deepEqual(parseConfig("test-macosx1500-aarch64-shippable/opt-xpcshell"), { os: "macOS", build: "opt", suite: "xpcshell" });
    assert.deepEqual(parseConfig("test-android-em-7.0-x86_64-qr/debug-geckoview-junit"), { os: "Android", build: "debug", suite: "geckoview-junit" });
    assert.deepEqual(parseConfig("linux/opt-xpcshell"), { os: "Linux", build: "opt", suite: "xpcshell" }, "test- is optional");
    assert.equal(parseConfig("linux64/debug"), undefined, "no suite");
    assert.equal(parseConfig("source-test-foo/opt-x"), undefined, "unknown OS");
    assert.equal(parseConfig("xpcshell"), undefined);
  });

  it("lays configs out as job × OS, builds in order opt, debug, asan, tsan, ccov, and lists the others under it", () => {
    const t = configTable([
      "test-linux2404-64-ccov/opt-xpcshell",
      "test-windows11-64-24h2/debug-xpcshell",
      "test-linux2404-64-tsan/opt-xpcshell",
      "test-linux2404-64-asan/opt-xpcshell",
      "test-linux2404-64/debug-xpcshell",
      "test-linux2404-64-shippable/opt-xpcshell",
      "test-linux2404-64-shippable-qr/opt-xpcshell",
      "linux64/debug",
    ]).value;
    assert.match(t, /^<table class="ptable"><thead><tr><th>Job<\/th><th>Linux<\/th><th>Windows<\/th><\/tr><\/thead>/, "only the OSes it failed on, in a fixed order");
    assert.deepEqual([...t.matchAll(/<td class="mono">([^<]*)<\/td>/g)].map((m) => m[1]), ["opt xpcshell", "debug xpcshell", "asan xpcshell", "tsan xpcshell", "ccov xpcshell"]);
    assert.match(t, /<tr><td class="mono">opt xpcshell<\/td><td><span class="failbadge" title="test-linux2404-64-shippable\/opt-xpcshell\ntest-linux2404-64-shippable-qr\/opt-xpcshell">FAIL<\/span><\/td><td class="none">—<\/td><\/tr>/);
    assert.match(t, /<tr><td class="mono">debug xpcshell<\/td><td><span class="failbadge" title="test-linux2404-64\/debug-xpcshell">FAIL<\/span><\/td><td><span class="failbadge" title="test-windows11-64-24h2\/debug-xpcshell">FAIL<\/span><\/td><\/tr>/);
    assert.match(t, /<\/table><div class="sub">linux64\/debug<\/div>$/);
    assert.equal(configTable(["linux64/debug", "windows11-64/opt"]).value, '<div class="sub">linux64/debug, windows11-64/opt</div>', "no table when nothing parses");
  });
});

describe("linkify", () => {
  it("links bug numbers, revisions and the given tests by path or name", () => {
    const out = linkify("Bug 2077160 - Fix browser_tab_preview.js: D334614 in review, see bug 123456.", ["a/b/browser_tab_preview.js"]).value;
    assert.match(out, /<a href="https:\/\/bugzilla.mozilla.org\/show_bug.cgi\?id=2077160"[^>]*>Bug 2077160<\/a>/);
    assert.match(out, /<a href="https:\/\/tests.firefox.dev\/test.html\?test=a%2Fb%2Fbrowser_tab_preview.js"[^>]*>browser_tab_preview.js<\/a>/);
    assert.match(out, /<a href="https:\/\/phabricator.services.mozilla.com\/D334614"[^>]*>D334614<\/a>/);
    assert.match(out, /id=123456"[^>]*>bug 123456<\/a>\.$/);
  });
});

describe("a blocked group's patch in the stack", () => {
  it("asks its question, with its buttons, on the patch's row", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    const item = r.patches["p-panel"].item!;
    r.items[item].state = "blocked";
    r.jobs["j-rev"] = { job: "j-rev", item, kind: "agent", name: "review-patch", cmd: [], cwd: "/wt", pid: 1, pidStartTime: 1, startedAt: "2026-10-28T10:00:00.000Z", endedAt: "2026-10-28T10:01:00.000Z", exitCode: 0 };
    r.needsUser.push({ key: "failed:j-rev", action: "No ok after 3 critical review rounds", detail: "a must-fix", job: "j-rev", item, since: "2026-10-28T10:01:00.000Z" });
    const row = rowOf(renderRequest(r, ctx, true).value, "patch-p-panel");
    assert.ok(row.includes(cmd({ cmd: "accept-review", item, request: r.id })));
  });
});

describe("your comments", () => {
  it("each on its patch, with the answer of the run it started", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    r.patches["p-panel"].yourComments = [{ text: "why no skip-if?", key: "author:x:comment:c-1", t: "2026-10-28T10:00:00.000Z", id: "c-1", sha: "a".repeat(40) }];
    r.jobs["j-c"] = { job: "j-c", kind: "agent", name: "investigate-and-fix", cmd: [], cwd: "/wt", pid: 1, pidStartTime: 1, startedAt: "2026-10-28T10:00:01.000Z", endedAt: "2026-10-28T10:05:00.000Z", exitCode: 0, outcome: "fix verified locally: No skip-if: browser.toml has...", said: "No skip-if: browser.toml has none for it.", purpose: { key: "author:x:comment:c-1", what: "author" } };
    const row = rowOf(renderRequest(r, ctx, true).value, "patch-p-panel");
    assert.match(row, /<h4 class="part">Your comments<\/h4><div class="yourcomment"><div class="comment-text"><div class="md"><p>why no skip-if\?<\/p><\/div><\/div><div class="answer"><b>Its answer<\/b><div class="md"><p>No skip-if: browser.toml has none for it\.<\/p>/, "the answer in full");
  });
});

describe("hand-off", () => {
  it("the groups you took over, with their patches, and the prompt for your session to copy", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    const item = r.patches["p-panel"].item!;
    r.items[item].state = "taken over";
    r.handOffs = [{ job: "j-h", items: [item], text: "Take over `foo`.", t: "2026-10-26T10:00:00.000Z" }];
    const out = renderRequest(r, ctx, true).value;
    const section = out.slice(out.indexOf("<h3>Taken over by you</h3>"));
    assert.match(section, /<textarea hidden id="hand-off-j-h">Take over `foo`\.<\/textarea><button type="button" class="btn small primary" data-copy="hand-off-j-h">Copy the prompt for your session<\/button>/);
    assert.match(section, /<summary>the prompt<\/summary><div class="testplan"><div class="md"><p>Take over <code>foo<\/code>\.<\/p>/);
    assert.ok(section.includes('id="patch-p-panel"'), "its patch, under the section");
  });
});

describe("test plan", () => {
  it("comes after the failure, formatted, to copy, set on the revision with a click, or revise", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    r.patches["p-panel"].testPlan = "- Widened the race in `foo()`: 6/6, 0/20 with the fix.";
    let row = rowOf(renderRequest(r, ctx, true).value, "patch-p-panel");
    assert.ok(row.indexOf('<h4 class="part">Test plan</h4>') < row.indexOf('<div class="shared">') && row.indexOf('<div class="shared">') < row.indexOf('<h4 class="part">The failure</h4>'), "the patch's, before its item's failure");
    assert.match(row, /<div class="testplan"><div class="md"><ul><li>Widened the race in <code>foo\(\)<\/code>: 6\/6, 0\/20 with the fix\.<\/li><\/ul><\/div><form class="cmd revise joined"/);
    assert.match(row, /<textarea hidden id="test-plan-p-panel">- Widened the race in `foo\(\)`: 6\/6, 0\/20 with the fix\.<\/textarea>/);
    assert.match(row, /<form class="cmd revise joined"[^]*?<button type="button" class="btn small" data-copy="test-plan-p-panel">Copy<\/button><textarea name="text"/, "Copy left of the box to revise it");
    assert.ok(row.includes(cmd({ cmd: "set-test-plan", request: r.id, patch: "p-panel", text: r.patches["p-panel"].testPlan })));
    assert.match(row, /Set as D327083(&#39;|')s test plan/);
    assert.ok(row.includes(cmd({ cmd: "revise-test-plan", request: r.id, patch: "p-panel" })));
    // Being set: no button to click again until Phabricator has it.
    const setting = structuredClone(r);
    setting.jobs["j-set"] = { id: "j-set", kind: "script", name: "phab.ts set-test-plan", startedAt: r.createdAt, purpose: { key: "set-test-plan:p-panel:c-1", what: "set-test-plan", patch: "p-panel" } } as never;
    const busy = rowOf(renderRequest(setting, ctx, true).value, "patch-p-panel");
    assert.doesNotMatch(busy, /set-test-plan/);
    assert.match(busy, /setting it on D327083/);
    r.patches["p-panel"].testPlanSent = { revision: 327083, text: r.patches["p-panel"].testPlan, t: "2026-10-16T08:00:00.000Z" };
    row = rowOf(renderRequest(r, ctx, true).value, "patch-p-panel");
    assert.match(row, /on D327083 since Oct 16<\/span>/);
    assert.doesNotMatch(row, /set-test-plan/, "already there");
    r.patches["p-panel"].testPlan = "newer";
    delete r.patches["p-panel"].revision;
    row = rowOf(renderRequest(r, ctx, true).value, "patch-p-panel");
    assert.match(row, /since Oct 16, not this version/);
    assert.doesNotMatch(row, /set-test-plan/, "no revision to set it on");
    // Another version than the revision's: shown as its changes from that one.
    r.patches["p-panel"].testPlanSent = { revision: 327083, text: "- Seen on central.\n- Before: failed.", t: "2026-10-16T08:00:00.000Z" };
    r.patches["p-panel"].testPlan = "- Seen on central.\n- Reproduced on try.";
    row = rowOf(renderRequest(r, ctx, true).value, "patch-p-panel");
    assert.match(row, /<li>Seen on central\.<\/li>[^]*<div class="tp-del"[^>]*>[^]*Before: failed\.[^]*<div class="tp-add"[^>]*>[^]*Reproduced on try\./);
  });
});

describe("the stack's test plans panel", () => {
  const panel = (r: RequestState) => /<details class="tp-panel"[^]*?<\/form><\/div><\/div><\/details>/.exec(renderRequest(r, ctx, true).value)?.[0] ?? "";
  it("lists each plan with a checkbox you check once you accepted it, what its revision needs, a box to revise it, and one Send for the checked ones", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    assert.equal(panel(r), "", "no plan, no panel");
    r.patches["p-panel"].testPlan = "- Widened the race: 0/20 with the fix.";
    let h = panel(r);
    assert.match(h, /<summary class="btn small"[^>]*>Test plans<\/summary>/);
    assert.ok(h.includes(`<input type="checkbox" name="command" form="tp-send-${r.id}-${stackOfPatch(r, "p-panel")!.id}" value="${escapeHtml(JSON.stringify({ cmd: "set-test-plan", request: r.id, patch: "p-panel", text: r.patches["p-panel"].testPlan }))}" title="Accepted: Send sets it on D327083">`), "unchecked until you accept it");
    assert.match(h, /<span class="tp-todo">To set on D327083<\/span>/);
    assert.ok(h.includes(cmd({ cmd: "revise-test-plan", request: r.id, patch: "p-panel" })));
    assert.match(h, /<textarea class="oneline" name="text" required rows="1"/);
    assert.match(h, /<button class="btn primary" data-tp-send disabled>Send 0 test plans<\/button>/);
    // Its revision has it: not checked, nothing to send.
    r.patches["p-panel"].testPlanSent = { revision: 327083, text: r.patches["p-panel"].testPlan, t: "2026-10-16T08:00:00.000Z" };
    h = panel(r);
    assert.match(h, /value="[^"]*" disabled title="D327083 has it">/);
    assert.match(h, /data-tp-send disabled>Send 0 test plans</);
    // Its agent revising it: that agent's line, which opens on what it does, in place of the box.
    r.jobs["j-tp"] = { job: "j-tp", kind: "agent", name: "write-test-plan", startedAt: r.createdAt, purpose: { key: "test-plan:p-panel:v:revise:c", what: "test-plan", patch: "p-panel" } } as never;
    h = panel(r);
    assert.match(h, /<details class="job" data-fold="job-j-tp" data-watch="[^"]*j-tp\/activity" data-live>/);
    assert.doesNotMatch(h, /revise-test-plan/);
  });
});

describe("lineDiff", () => {
  it("keeps the common lines, removed ones before added ones", () => {
    assert.deepEqual(lineDiff("a\nb\nc", "a\nx\nc\nd"), [{ op: "=", lines: ["a"] }, { op: "-", lines: ["b"] }, { op: "+", lines: ["x"] }, { op: "=", lines: ["c"] }, { op: "+", lines: ["d"] }]);
  });
});

describe("a push after an earlier one of the stack", () => {
  it("one its author asks for shows what changed in its patches since the latest push that had them, while it waits for you", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    const item = r.patches["p-panel"].item!;
    r.pushes.prev = { id: "prev", purpose: "verify", command: [], number: 1, rev: "abc", url: "https://treeherder.mozilla.org/jobs?repo=try&revision=abc", result: "failures", summary: "20 failed" };
    r.pushes.asked = { id: "asked", purpose: "what its author asked for", command: [] };
    r.needsUser.push({ key: "approve-push:asked", action: "Approve", detail: "", item, push: "asked", since: r.createdAt });
    // The stack's own changes since that same push come first: not this push's.
    r.pushChanges = { root: { since: "prev", changes: [{ patch: "p-glean", status: "changed", old: "c", new: "e" }], removed: [] }, [`asked:${item}`]: { since: "prev", changes: [{ patch: "p-panel", status: "changed", old: "a", new: "b", interdiffFile: "x.diff" }, { patch: "p-nimbus", status: "new", new: "n" }], removed: [] } };
    const row = rowOf(renderRequest(r, { ...ctx, readData: (f) => (f === "x.diff" ? "-old\n+new\n" : undefined), commitDiff: (sha) => (sha === "n" ? "+a\n+b\n" : undefined) }, true).value, "push-asked");
    assert.match(row, /<summary><b>new<\/b> <span class="diffcount" title="Its diff"><span class="a">\+2<\/span> <span class="r">−0<\/span><\/span>: <a href="#patch-p-nimbus">[^]*<span class="a">\+a<\/span>/, "a new one's whole diff, first");
    assert.match(row, /Changed since push .*20 failed/);
    assert.match(row, /<summary><b>changed<\/b> <span class="diffcount" title="Its interdiff"><span class="a">\+1<\/span> <span class="r">−1<\/span><\/span>: <a href="#patch-p-panel">/, "its interdiff opens from it, with its line counts");
    assert.doesNotMatch(row, /patch-p-glean/);
  });

  it("shows that push's regressions with what claims to fix each, then what changed since, with interdiffs", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    r.pushes.prev = { id: "prev", purpose: "verify", command: [], number: 1, rev: "abc", url: "https://treeherder.mozilla.org/jobs?repo=try&revision=abc", result: "failures", summary: "20 failed" };
    r.pushes.next = {
      id: "next",
      title: "Verify again",
      purpose: "verify again, across browser-chrome",
      command: [],
      since: "prev",
      regressions: [
        { failure: "`window.promiseDocumentFlushed is not a function` in toolkit/content/tests/chrome", status: "fixed", fixedBy: "p-panel", how: "guards the call in chrome windows" },
        { failure: "timeout in test_x.html", status: "not fixed", causedBy: "p-nimbus", how: "nothing changed for it" },
        { failure: "1x1 window in test_windowminmaxsize.xhtml", status: "patch removed", how: "its author dropped the patch" },
        { failure: "timeout in browser_nimbus.js on linux", status: "pre-existing", causedBy: "p-nimbus", how: "central shows it at 2%" },
      ],
    };
    r.pushChanges = { root: { since: "prev", changes: [{ patch: "p-panel", status: "changed", old: "a", new: "b", interdiffFile: "x.diff" }, { patch: "p-glean", status: "same", old: "c", new: "c" }], removed: [{ sha: "d", title: "DEBUG - log" }] } };
    const row = rowOf(renderRequest(r, { ...ctx, readData: (f) => (f === "x.diff" ? "-old\n+new\n" : undefined) }, true).value, "push-next");
    assert.match(row, /The regressions of push 1/);
    assert.match(row, /<code>window\.promiseDocumentFlushed is not a function<\/code>/);
    assert.match(row, /fixed by <a href="#patch-p-panel">[^<]*<\/a>: guards the call in chrome windows/);
    assert.ok(row.indexOf("not fixed yet") < row.indexOf("fixed since"), "what nothing fixes first");
    assert.match(row, /gone with the patch that caused it <span class="count">1<\/span><\/h5><ul class="regressions"><li>[^]*1x1 window/);
    // Its author is told from right there.
    assert.ok(row.includes(cmd({ cmd: "continue", request: r.id, item: r.patches["p-nimbus"].item })));
    assert.match(row, /<button class="btn small">Tell its author<\/button>/);
    assert.match(row, /not fixed yet <span class="count">1<\/span>: this push won't fix them<\/h5><ul class="regressions"><li>[^]*timeout in test_x\.html[^]*nothing changed for it/);
    // One central has too: not the stack's, still its work item's to fix, and no "broken by".
    assert.match(row, /not from the stack: central fails the same way <span class="count">1<\/span><\/h5><ul class="regressions"><li>[^]*?timeout in browser_nimbus\.js on linux<\/p><\/div><\/div><div[^>]*>central shows it at 2%<\/div><div class="next">→ <a href="#[^"]*">[^<]+<\/a><\/div>/);
    assert.doesNotMatch(row, /broken by [^·]*· central shows it/);
    assert.match(row, /Changed since push .*20 failed/);
    assert.match(row, /<b>changed<\/b> <span class="diffcount"[^]*?<\/span><\/span>: <a href="#patch-p-panel">/);
    assert.doesNotMatch(row, /What it showed/, "nothing before it's made");
    assert.match(row, /<div class="rowbody"><div class="purpose">verify again, across browser-chrome<\/div>/, "its goal, once approved");
    assert.doesNotMatch(row, /href="#patch-p-glean"/, "unchanged patches aren't listed");
    assert.match(row, /<b>gone<\/b>: DEBUG - log/);

    // A push planned before, waiting for you: the stack's changes since its last push all the same.
    r.pushes.older = { id: "older", purpose: "planned before", command: [] };
    r.jobs["j-dry-older"] = { job: "j-dry-older", kind: "script", name: "try.ts dry-run", purpose: { key: "dry-run:older", what: "dry-run", push: "older", stack: "root" }, startedAt: "2026-10-15T08:00:00.000Z" } as unknown as RequestState["jobs"][string];
    r.needsUser.push({ key: "approve-push:older", action: "a", detail: "d", push: "older", since: "2026-10-15T08:00:00.000Z" });
    const waiting = rowOf(renderRequest(r, { ...ctx, readData: () => "-old\n+new\n" }, true).value, "push-older");
    assert.match(waiting, /Changed since push .*<b>changed<\/b> <span class="diffcount".*?<\/span><\/span>: <a href="#patch-p-panel">/s);
    assert.doesNotMatch(waiting, /The regressions of push/);
  });
});

describe("approving a push", () => {
  it("says in Push anyway's tooltip which failures of the previous push nothing fixes", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    r.pushes.prev = { id: "prev", purpose: "verify", command: [], number: 1 };
    const next = { id: "next", purpose: "again", command: [], since: "prev", regressions: [{ failure: "timeout in test_x.html", status: "not fixed" as const, causedBy: "p-nimbus", how: "nothing" }, { failure: "fixed one", status: "fixed" as const, fixedBy: "p-panel", how: "h" }] };
    const h = approvePushControls(r, [next]).value;
    assert.match(h, /title="nothing fixes yet what push 1 showed:\n• timeout in test_x\.html \(from p-nimbus\)">Push anyway</);
    assert.doesNotMatch(h, /fixed one/);
    next.regressions[0].status = "fixed" as never;
    assert.match(approvePushControls(r, [next]).value, /<button class="btn small primary">Approve</);
  });
});

describe("a push's failures as triaged", () => {
  it("one row per test with its configs, under what was done with it: those blamed on a patch name it", () => {
    const r = structuredClone(get("r-20261005-newtab"));
    const sha = r.patches["p-panel"].sha;
    const cells = [
      ...Array.from({ length: 7 }, (_, i) => ({ test: `t/test_${i}.js`, config: "linux", verdict: "pre-existing", evidence: "on central too" })),
      { test: "t/test_b.js", config: "linux", verdict: "broken by patch", patch: sha.slice(0, 12), evidence: "TypeError" },
      { test: "t/test_b.js", config: "mac", verdict: "broken by patch", patch: sha.slice(0, 12), evidence: "TypeError" },
      // Named otherwise by a later triage: the same test, by file name with a note, the patch by id, two configs.
      { test: "test_b.js (missing from the result table)", config: "test-mac; windows", verdict: "broken by patch", patch: "p-panel", evidence: "TypeError again" },
      // No patch to blame: what came of it.
      { test: "t/test_new.js", config: "linux", verdict: "still failing", evidence: "2nd run only" },
      { test: "t/test_none.js", config: "linux", verdict: "still failing", evidence: "2nd run only" },
    ] as NonNullable<RequestState["pushes"][string]["analysis"]>;
    const first = Object.values(r.items)[0];
    r.items["i-new"] = { ...structuredClone(first), id: "i-new", state: "left as-is", group: { ...first.group, tests: ["t/test_new.js"] } };
    r.pushes.x = { id: "x", purpose: "verify", command: [], rev: "abc", url: "u", result: "failures", summary: "9 failed", analysis: cells };
    // A push of the stack: its tests of other folders are its too (a patch may break them).
    r.pushChanges = {};
    r.jobs["j-dry-x"] = { job: "j-dry-x", kind: "script", name: "try.ts dry-run", purpose: { key: "dry-run:x", what: "dry-run", push: "x", stack: "root" }, startedAt: r.createdAt } as unknown as RequestState["jobs"][string];
    const row = rowOf(renderRequest(r, ctx, true).value, "push-x");
    const panel = r.patches["p-panel"].title.replace(/^Bug \d+ - /, "");
    assert.deepEqual(decisionsOf(row), [
      `Worked on: blamed on ${panel} · not sent to its author: they changed the patch since this push, and its next push tells: t/test_b.js`,
      "Ignored: not from the stack: central fails the same way, outside browser/extensions/newtab/test/browser: not this request's to fix: t/test_0.js, t/test_1.js, t/test_2.js, t/test_3.js, t/test_4.js, t/test_5.js, t/test_6.js",
      "Ignored: closed by the author of its work item: t/test_new.js (its work item: closed)",
      "Not decided: no work item for it yet: t/test_none.js",
    ]);
    // One row for a test, whatever triage named it: its configs together.
    assert.match(row, /<tr title="linux, mac, windows\nTypeError again">/);
    assert.match(row, />Leave as a follow-up<\/button>/);
    // A heading of several says how many first.
    assert.match(row, /<tr class="dhead"><td colspan="5">7 not from the stack: /);
  });
});

describe("a push of the stack", () => {
  it("says which of its fixes held, which failed, and what was done with each other test that failed", () => {
    const r = { ...structuredClone(get("r-20261005-newtab")), kind: "burndown" as const, folder: "browser/extensions/newtab/test/browser" };
    const f = (t: string) => `browser/extensions/newtab/test/browser/${t}`;
    const dry = (push: string) =>
      ({ job: `j-dry-${push}`, kind: "script", name: "try.ts dry-run", exitCode: 0, purpose: { key: `dry-run:${push}`, what: "dry-run", push, stack: "root" }, startedAt: "2026-10-15T08:00:00.000Z" }) as unknown as RequestState["jobs"][string];
    r.pushChanges = {};
    r.jobs["j-dry-x"] = dry("x");
    r.jobs["j-dry-y"] = dry("y");
    const commits: Record<string, string[]> = { x: ["p-panel", "p-sponsored", "p-glean"].map((id) => r.patches[id].sha.slice(0, 12)), y: [r.patches["p-nimbus"].sha.slice(0, 12)] };
    const cells = [
      { test: f("browser_panel_list.js"), config: "linux", verdict: "still failing", evidence: "panel still flickers" },
      { test: f("browser_nimbus.js"), config: "mac", verdict: "still failing", evidence: "nimbus timeout" },
      { test: f("browser_other.js"), config: "linux", verdict: "pre-existing", evidence: "on central too" },
      { test: "toolkit/x/browser_far.js", config: "linux", verdict: "pre-existing", evidence: "on central too" },
      { taskId: "T9", verdict: "infra", evidence: "worker lost" },
    ] as NonNullable<RequestState["pushes"][string]["analysis"]>;
    r.pushes.x = { id: "x", purpose: "verify", command: [], rev: "abc", url: "u", result: "failures", summary: "5 failed", analysis: cells };
    r.pushes.y = { id: "y", purpose: "verify nimbus", command: [] };
    r.needsUser.push({ key: "approve-push:y", action: "a", detail: "d", push: "y", since: "2026-10-15T08:00:00.000Z" });
    const row = rowOf(renderRequest(r, { ...ctx, pushCommits: (_r, p) => commits[p.id] }, true).value, "push-x");
    assert.match(/<span class="state">(.*?)<\/span>/.exec(row)![1], / · 2 fixes held, 1 fix failed · 5 tests: 2 worked on, 2 ignored, 1 not decided$/);
    // A line each: its tests, then its fix.
    assert.match(row, /<h5 class="verdict">Fixes that held, their tests didn't fail <span class="count">2 fixes<\/span><\/h5><ul class="held"><li class="clamp1">browser_topsites_sponsored\.js · <a href="#patch-p-sponsored">[^]*?<\/li><li class="clamp1">browser_trainhop\.js · <a href="#patch-p-glean">/);
    const panel = r.patches["p-panel"].title.replace(/^Bug \d+ - /, "");
    assert.deepEqual(decisionsOf(row), [
      `Worked on: its fix in this push failed: ${panel} · waiting for review: browser_panel_list.js`,
      "Worked on: a fix made since: browser_nimbus.js (its work item, in planned push (waiting for your approval))",
      "Ignored: not from the stack: central fails the same way, outside browser/extensions/newtab/test/browser: not this request's to fix: toolkit/x/browser_far.js",
      "Ignored: infra: the job failed, not a test; a retrigger is a push, ask for it: T9",
      // Of its folder: the burndown's to fix, though central fails it too.
      "Not decided: no work item for it yet: browser_other.js",
    ]);
    assert.match(row, /in <a href="#push-y">planned push<\/a> \(waiting for your approval\)/);
  });
});

describe("request order", () => {
  it("is stable: active newest first, whatever their latest activity or flags", () => {
    const a = { ...structuredClone(get("r-20261005-newtab")), id: "r-a", createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-23T00:00:00.000Z" };
    const b = { ...structuredClone(get("r-20261005-newtab")), id: "r-b", createdAt: "2026-10-02T00:00:00.000Z", updatedAt: "2026-10-03T00:00:00.000Z", needsUser: [] };
    const h = renderOverview([a, b], ctx);
    assert.ok(h.indexOf('data-request="r-b"') < h.indexOf('data-request="r-a"'));
  });
});

describe("interdiff", () => {
  it("shows the lines that changed only with the base pale, without their ~", () => {
    const out = diff(" ctx\n~+upstream\n+mine\n~-gone").value;
    assert.match(out, /<span class="a rebase" title="Changed by the new base, not by the patch">\+upstream<\/span>/);
    assert.match(out, /<span class="a">\+mine<\/span>/);
    assert.match(out, /<span class="r rebase"[^>]*>-gone<\/span>/);
  });
});

describe("moz-phab", () => {
  it("the moz-phab submit command starts after a stack's base of the request's own (central with commits autoland has)", () => {
  const st = { id: "root", folder: "a", branch: "r-root", worktree: "/wt/r-root", order: [] } as unknown as StackView;
  const r = { patches: {}, items: {} } as unknown as RequestState;
  assert.equal(mozPhabCommand(r, { ...st, base: "origin/main" }), "cd /wt/r-root && git switch r-root && moz-phab submit");
  assert.equal(mozPhabCommand(r, { ...st, base: "r-base" }), "cd /wt/r-root && git switch r-root && moz-phab submit r-base");
});
  it("the moz-phab submit command starts above the landed patches still at the bottom of the stack's branch", () => {
    const st = { id: "root", folder: "a", branch: "r-root", worktree: "/wt/r-root", base: "r-base", order: ["p-landed", "p-open", "p-top"] } as unknown as StackView;
    const patch = (id: string, sha: string, status?: string) => ({ id, sha, ...(status ? { review: { status, reviewers: [] } } : {}) });
    const r = { patches: { "p-landed": patch("p-landed", "a".repeat(40), "published"), "p-open": patch("p-open", "b".repeat(40), "accepted"), "p-top": patch("p-top", "c".repeat(40)) }, items: {} } as unknown as RequestState;
    assert.equal(mozPhabCommand(r, st), `cd /wt/r-root && git switch r-root && moz-phab submit ${"b".repeat(12)}^`);
    assert.equal(mozPhabCommand(r, st, "moz-phab", "c".repeat(40)), `cd /wt/r-root && git switch r-root && moz-phab submit --single ${"c".repeat(12)}`);
  });
});

describe("not in the stack yet", () => {
  it("says which item the reviewed fixes wait for before they join the stack", () => {
    const item = (id: string, state: string) => ({ id, state, group: { tests: [`a/${id}.js`] } });
    const items = { x: item("x", "reviewed"), y: item("y", "reviewed"), z: item("z", "fix verified locally") };
    const r = { items } as unknown as RequestState;
    assert.equal(notStackedHead(r, [items.x, items.y] as never), "Not in the stack yet: their 2 fixes join it once z.js is done too");
    assert.equal(notStackedHead({ items: { x: items.x } } as unknown as RequestState, [items.x] as never), "Not in a stack yet");
  });

  it("says what the next try push waits for while the stack changes", () => {
    const r = {
      step: "verify on try",
      items: { x: { id: "x", state: "in critical review", group: { tests: ["a/test_x.js"] } }, y: { id: "y", state: "investigating", group: { tests: ["a/test_y.js"] } } },
      jobs: { j: { job: "j", name: "review-patch", item: "x", kind: "agent" } },
    } as unknown as RequestState;
    assert.match(String(nextPushLine(r)), /once the stack is ready: waiting for critical review of test_x\.js, test_y\.js \(investigating\)\./);
  });
});

describe("findings and work items that aren't test failures", () => {
  it("a running agent that isn't an item's author (one planning the request) has a box for a hint", () => {
    const r = structuredClone(get("r-20261015-downloads-stuck"));
    r.jobs["j-plan"] = { job: "j-plan", kind: "agent", name: "recover", sessionId: "s-plan", purpose: { key: "recover:x", what: "recover" }, startedAt: r.createdAt } as unknown as RequestState["jobs"][string];
    const h = renderRequest(r, ctx, true).value;
    assert.ok(h.includes(cmd({ cmd: "tell-agent", request: r.id, job: "j-plan" })));
    r.agentMessages = [{ msg: "c-1", job: "j-plan", session: "s-plan", text: "look at bug 123 first", t: r.createdAt }];
    assert.match(renderRequest(r, ctx, true).value, /look at bug 123 first <span class="sub">· it gets it after its current command/);
  });

  it("lists what its authors found outside its scope, with a button making a request of those not sent yet", () => {
    const r = structuredClone(get("r-20261015-downloads-stuck"));
    const [item] = Object.keys(r.items);
    r.findings = { [item]: { job: "j-x", list: [{ title: "The harness kills the next test", text: "See `remotexpcshelltests.py`." }, { title: "pidof misses renamed processes", text: "Task abc." }] } };
    r.findingsSent = { "j-x:1": "r-20261201-findings" };
    const h = renderRequest(r, ctx, true).value;
    const section = h.slice(h.indexOf('data-fold="findings-folded"'));
    assert.match(section, /Issues found outside its scope[\s\S]*they aren't what this request asked for/);
    assert.match(rowOf(section, "finding-j-x:0"), /<span class="name"[^>]*>The harness kills the next test<\/span>/, "a row, as a work item's");
    assert.match(rowOf(section, "finding-j-x:0"), /<span class="state">from <a href="#item-/, "where it comes from, on its second line");
    assert.match(section, /sent to <a href="\/requests\/r-20261201-findings">r-20261201-findings<\/a>/);
    assert.ok(section.includes(cmd({ cmd: "plan-findings", request: r.id })));
    assert.match(section, />Make a request to fix it</, "one not sent yet");
    assert.ok(section.includes(cmd({ cmd: "fix-finding", key: "j-x:0", request: r.id })), "the one not sent yet can be a work item here");
    assert.ok(!section.includes(cmd({ cmd: "fix-finding", key: "j-x:1", request: r.id })));
    assert.ok(section.includes(cmd({ cmd: "drop-finding", key: "j-x:0", request: r.id })), "and dropped");
    // Or filed, as a bug to file is: Bugzilla's form prefilled, the bug you file found when you come back; only once its
    // author said which component.
    assert.ok(!rowOf(section, "finding-j-x:0").includes("File a bug ↗"), "no component: nothing to file it in");
    r.findings[item].list[0] = { ...r.findings[item].list[0], product: "Testing", component: "XPCShell Harness", bugType: "defect" };
    const named = rowOf(renderRequest(r, ctx, true).value, "finding-j-x:0");
    const link = /<a class="btn small" href="([^"]+)" data-bug-draft="([^"]+)"[^>]*>File a bug ↗<\/a>/.exec(named);
    assert.ok(link, "a File a bug button");
    const params = new URL(link[1].replaceAll("&amp;", "&")).searchParams;
    assert.deepEqual([params.get("short_desc"), params.get("product"), params.get("component"), params.get("bug_type"), params.get("assigned_to")], ["The harness kills the next test", "Testing", "XPCShell Harness", "defect", null], "its type, not yours");
    assert.deepEqual(JSON.parse(link[2].replaceAll("&quot;", '"')), { request: r.id, patch: "finding:j-x:0", summary: "The harness kills the next test", title: "The harness kills the next test" });
    assert.match(named, /<button class="btn small"[^>]*>Fix it<\/button>/);
    r.findingsFiled = { "j-x:0": 2000555 };
    const filed = rowOf(renderRequest(r, ctx, true).value, "finding-j-x:0");
    assert.match(filed, /on <a href="https:\/\/bugzilla\.mozilla\.org\/show_bug\.cgi\?id=2000555"[^>]*>Bug 2000555<\/a>/);
    assert.ok(!filed.includes("File a bug ↗"));
    delete r.findingsFiled;
    assert.match(filed, /<span class="st handedover"/, "gone to a bug: ✈");
    assert.match(rowOf(section, "finding-j-x:1"), /<span class="st handedover"/, "gone to another request: ✈");
    // Dropped: in its place with a ✕, not counted, not sent.
    r.findingsDropped = ["j-x:0"];
    const d = renderRequest(r, ctx, true).value;
    const after = d.slice(d.indexOf('data-fold="findings-folded"'));
    assert.match(after, /Issues found outside its scope \(1\)/);
    assert.match(rowOf(after, "finding-j-x:0"), /<span class="st dropped"/);
    // Those up to you first, the most recent first.
    r.findings["i-later"] = { job: "j-y", list: [{ title: "Later", text: "l" }] };
    r.findings["i-earlier"] = { job: "j-w", list: [{ title: "Earlier", text: "e" }] };
    const order = [...renderRequest(r, ctx, true).value.matchAll(/id="finding-([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(order, ["j-y:0", "j-w:0", "j-x:0", "j-x:1"]);
    delete r.findings["i-later"];
    delete r.findings["i-earlier"];
    assert.ok(!after.includes(cmd({ cmd: "plan-findings", request: r.id })));
    // Fixed here: a work item of this request, no longer listed here.
    r.findingsSent = { "j-x:0": r.id, "j-x:1": r.id };
    delete r.findingsDropped;
    assert.ok(!renderRequest(r, ctx, true).value.includes('data-fold="findings-folded"'), "nothing left to list");
  });

  it("shows a work item's task where a test failure's message would be", () => {
    const r = structuredClone(get("r-20261015-downloads-stuck"));
    const id = "i-fetch";
    r.items[id].group = { message: "xpcshell: kill the right process", tests: [], configs: [], task: "Kill the timed-out test's own process." };
    r.title = "xpcshell fixes";
    r.text = "Fix these harness issues.\n\n## The kill\n\nKill the right process.";
    const h = renderRequest(r, ctx, true).value;
    const row = rowOf(h, `item-${id}`);
    assert.match(row, /<span class="name"[^>]*>xpcshell: kill the right process</, "named by its title");
    assert.match(h, /<span class="rprompt" title="[^"]*">Fix these harness issues\.<\/span>/, "the text's first line");
    assert.match(h, /<summary>Its text in full<\/summary><div class="testplan">[\s\S]*<b>The kill<\/b>/, "all of it, as markdown");
    assert.doesNotMatch(row, /tests\.firefox\.dev/);
  });

  it("links the bug and the tests a work item's title names", () => {
    const r = structuredClone(get("r-20261015-downloads-stuck"));
    const id = "i-fetch";
    r.items[id].group = { message: "browser_dbg-reloading.js intermittent (bug 2097040)", tests: ["devtools/client/debugger/test/mochitest/browser_dbg-reloading.js"], configs: [], task: "Find the race." };
    const row = rowOf(renderRequest(r, ctx, true).value, `item-${id}`);
    assert.ok(row.includes('<a href="https://tests.firefox.dev/test.html?test=devtools%2Fclient%2Fdebugger%2Ftest%2Fmochitest%2Fbrowser_dbg-reloading.js" target="_blank" rel="noopener">browser_dbg-reloading.js</a> intermittent ('), row);
    assert.ok(row.includes('<a href="https://bugzilla.mozilla.org/show_bug.cgi?id=2097040" target="_blank" rel="noopener">bug 2097040</a>)'));
  });
});

describe("a request's text", () => {
  it("links its URLs, bugs, revisions, folders (to their tests' dashboard) and tests, not paths on this machine", () => {
    const h = linkRequestText("Burn down toolkit/components/extensions/test/: the push https://treeherder.mozilla.org/jobs?repo=try&revision=6a9614 (bug 2096522, D12345) also fails dom/base/test/browser_x.js; notes in /build/x/y.md.").value;
    assert.ok(h.includes('<a href="https://tests.firefox.dev/tests.html?path=toolkit%2Fcomponents%2Fextensions%2Ftest" target="_blank" rel="noopener">toolkit/components/extensions/test/</a>:'));
    assert.ok(h.includes('<a href="https://treeherder.mozilla.org/jobs?repo=try&amp;revision=6a9614" target="_blank" rel="noopener">https://treeherder.mozilla.org/jobs?repo=try&amp;revision=6a9614</a> ('));
    assert.ok(h.includes(">bug 2096522</a>") && h.includes(">D12345</a>"));
    assert.ok(h.includes('<a href="https://tests.firefox.dev/test.html?test=dom%2Fbase%2Ftest%2Fbrowser_x.js" target="_blank" rel="noopener">dom/base/test/browser_x.js</a>;'));
    assert.ok(h.includes("notes in /build/x/y.md."), "an absolute path stays text");
    const more = linkRequestText("At revision 6a9614393e31133e9307c85f516f6a66c441f6a6, see taskcluster/kinds/test/xpcshell.yml; commit 1391feb7578e.").value;
    assert.ok(more.includes('<a href="https://treeherder.mozilla.org/jobs?repo=try&amp;revision=6a9614393e31133e9307c85f516f6a66c441f6a6"'), "a push's revision");
    assert.ok(more.includes("see taskcluster/kinds/test/xpcshell.yml; commit 1391feb7578e."), "no test, no push");
  });

  it("its details: a list of sentences a line each, linked, and the push it starts from on Treeherder", () => {
    const r = structuredClone(get("r-20261015-downloads-stuck"));
    r.config = { constraints: ["Only fix tests under dom/base/test/.", "Bug 2096673 explains chaos mode timeouts."], platforms: ["linux", "windows"], signalPush: "6a9614393e31133e9307c85f516f6a66c441f6a6" };
    const h = renderRequest(r, ctx, true).value;
    assert.match(h, /<b>constraints<\/b>: <ul><li>Only fix tests under <a href="https:\/\/tests\.firefox\.dev\/tests\.html\?path=dom%2Fbase%2Ftest"[^>]*>dom\/base\/test\/<\/a>\.<\/li><li><a href="https:\/\/bugzilla[^"]*2096673"/);
    assert.match(h, /<b>platforms<\/b>: linux, windows</);
    assert.match(h, /<b>signalPush<\/b>: <a href="https:\/\/treeherder\.mozilla\.org\/jobs\?repo=try&amp;revision=6a9614393e31133e9307c85f516f6a66c441f6a6"/);
  });
});
