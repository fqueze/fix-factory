import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { arcToken, makeConduit, switchingFetch, parseFileInfoReviewers, parseRevision, poll, reviewerStatus, reviewersCommand, setTestPlan, unknownReviewers, userAgent, type Conduit } from "./phab.ts";

const fixtures = new URL("../../test/fixtures/phab/", import.meta.url);

function recordedConduit(): Conduit {
  const calls = JSON.parse(readFileSync(new URL("poll-conduit.json", fixtures), "utf8")) as { method: string; params: unknown; result: unknown }[];
  return async (method, params) => {
    const call = calls.find((c) => c.method === method && isDeepStrictEqual(c.params, params));
    if (!call) throw new Error(`no fixture for ${method} ${JSON.stringify(params)}`);
    return call.result;
  };
}

// The recorded calls, for a search of only some of the revisions: the recorded search of both (phids), filtered.
function subsetConduit(phids: string[]): Conduit {
  const recorded = recordedConduit();
  return async (method, params) => {
    const p = params as { sourcePHIDs?: string[]; constraints?: { revisionPHIDs?: string[] } };
    if (method === "edge.search" && p.sourcePHIDs?.length === 1) {
      const all = (await recorded(method, { ...p, sourcePHIDs: phids })) as { data: { sourcePHID: string }[] };
      return { ...all, data: all.data.filter((e) => p.sourcePHIDs!.includes(e.sourcePHID)) };
    }
    if (method === "differential.diff.search" && p.constraints?.revisionPHIDs?.length === 1) {
      const all = (await recorded(method, { ...p, constraints: { ...p.constraints, revisionPHIDs: phids } })) as { data: { fields: { revisionPHID: string } }[] };
      return { ...all, data: all.data.filter((d) => p.constraints!.revisionPHIDs!.includes(d.fields.revisionPHID)) };
    }
    if ((method === "user.search" || method === "project.search") && (params as { constraints?: { phids?: string[] } }).constraints?.phids) {
      const want = (params as { constraints: { phids: string[] } }).constraints.phids;
      const calls = JSON.parse(readFileSync(new URL("poll-conduit.json", fixtures), "utf8")) as { method: string; params: { constraints?: { phids?: string[] } }; result: { data: { phid: string }[] } }[];
      const all = calls.find((c) => c.method === method && want.every((x) => c.params.constraints?.phids?.includes(x)))!.result;
      return { ...all, data: all.data.filter((x) => want.includes(x.phid)) };
    }
    if (method === "differential.revision.search" && (params as { constraints?: { phids?: string[] } }).constraints?.phids) {
      const want = (params as { constraints: { phids: string[] } }).constraints.phids;
      const both = (await recorded(method, { constraints: { ids: [333041, 329684] }, attachments: { reviewers: true } })) as { data: { phid: string }[] };
      return { ...both, data: both.data.filter((r) => want.includes(r.phid)) };
    }
    if (method === "differential.revision.search" && (params as { constraints: { ids: number[] } }).constraints.ids.length === 1) {
      const ids = (params as { constraints: { ids: number[] } }).constraints.ids;
      const both = (await recorded(method, { ...params, constraints: { ids: [333041, 329684] } })) as { data: { id: number }[] };
      return { ...both, data: both.data.filter((r) => ids.includes(r.id)) };
    }
    return recorded(method, params);
  };
}

test("poll: a revision Phabricator hasn't modified since the previous poll keeps its result, unread", async () => {
  const first = await poll([333041, 329684], recordedConduit());
  const methods: string[] = [];
  const recorded = recordedConduit();
  const subset = subsetConduit(first.map((r) => r.phid));
  const counting: Conduit = (method, params) => (methods.push(method), subset(method, params));
  // Nothing modified: one call.
  assert.deepEqual(await poll([333041, 329684], counting, first), first);
  assert.deepEqual(methods, ["differential.revision.search"]);
  // One modified since: only its transactions are read again, its parent still named.
  methods.length = 0;
  const again = await poll([333041, 329684], counting, [{ ...first[0], modified: 1 }, first[1]]);
  assert.deepEqual(again, first);
  assert.equal(methods.filter((m) => m === "transaction.search").length, 1);
});

test("poll: a parent the poll doesn't read (landed days ago) is still named, its id read from Phabricator", async () => {
  const phids = (await poll([333041, 329684], recordedConduit())).map((r) => r.phid);
  const methods: string[] = [];
  const subset = subsetConduit(phids);
  const [d333041] = await poll([333041], (method, params) => (methods.push(method), subset(method, params)));
  assert.equal(d333041.parent, 329684);
  assert.equal(methods.filter((m) => m === "differential.revision.search").length, 2);
});

test("poll: reviewers, inline comments, suggested edits, replies", async () => {
  const [d333041, d329684] = await poll([333041, 329684], recordedConduit());
  assert.equal(d333041.status, "published");
  // Under it in its stack on Phabricator.
  assert.equal(d333041.parent, 329684);
  assert.equal(d329684.parent, undefined);
  assert.deepEqual(d333041.reviewers, [
    { name: "ahal", status: "pending" },
    { name: "jcristau", status: "accepted" },
  ]);
  assert.equal(d333041.comments.filter((c) => c.file).length, 2);
  // General comments too, on no line.
  assert.ok(d333041.comments.some((c) => !c.file && c.line === undefined && c.text.length > 0));
  assert.deepEqual(d333041.diff, { id: 1404076, commit: "4bfc772b4e156746e430284c9f263f522b175c26", created: new Date(1791879808 * 1000).toISOString() });
  assert.deepEqual(d333041.comments.find((c) => c.id === 1767043), {
    id: 1767043,
    author: "jcristau",
    file: "testing/mochitest/runtests.py",
    line: 365,
    length: 1,
    text: "same for the xpcshell hunk",
    group: "gtthw3eoalijloj43kp2ojmpxclh3wil",
    at: "2026-10-13T07:23:22.000Z",
    done: true,
    suggestion: '            message.setdefault("extra", {})["will_retry"] = True\n',
  });

  assert.equal(d329684.status, "needs-revision");
  assert.deepEqual(d329684.reviewers, [
    { name: "#layout-reviewers", status: "blocking" },
    { name: "#firefox-animation-reviewers", status: "required" },
    { name: "emilio", status: "blocking" },
  ]);
  const reply = d329684.comments.find((c) => c.id === 1763636);
  assert.equal(reply?.replyTo, 1763590);
  assert.equal(reply?.author, "dshin");
  assert.ok(d329684.comments.every((c) => c.suggestion === undefined && !c.done));
});

test("poll: the calls after the search are made at once, with the same result", async () => {
  const recorded = recordedConduit();
  let inFlight = 0;
  let most = 0;
  const slow: Conduit = async (method, params) => {
    most = Math.max(most, ++inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    return recorded(method, params);
  };
  assert.deepEqual(await poll([333041, 329684], slow), await poll([333041, 329684], recordedConduit()));
  assert.ok(most >= 3, `at most ${most} at once`);
});

test("poll: unknown revision", async () => {
  const conduit: Conduit = async () => ({ data: [], cursor: { after: null } });
  await assert.rejects(poll([1], conduit), /not found: D1/);
});

test("makeConduit: request shape and errors", async () => {
  let seen: { url: string; body: URLSearchParams } | undefined;
  const fakeFetch = (async (url: string, init: RequestInit) => {
    seen = { url, body: init.body as URLSearchParams };
    return new Response(JSON.stringify({ result: null, error_code: "ERR-CONDUIT-CORE", error_info: "nope" }));
  }) as typeof fetch;
  let tokenReads = 0;
  const conduit = makeConduit(fakeFetch, () => (tokenReads++, "api-secret"));
  await assert.rejects(conduit("user.whoami", { a: 1 }), /user\.whoami: ERR-CONDUIT-CORE: nope/);
  await assert.rejects(conduit("user.whoami", { a: 1 }));
  assert.equal(tokenReads, 1);
  assert.equal(seen?.url, "https://phabricator.services.mozilla.com/api/user.whoami");
  assert.deepEqual(JSON.parse(seen!.body.get("params")!), { a: 1, __conduit__: { token: "api-secret" } });
});

test("arcToken: clear error without a token for the host", () => {
  const dir = mkdtempSync(join(tmpdir(), "arcrc-test-"));
  try {
    const arcrc = join(dir, ".arcrc");
    writeFileSync(arcrc, JSON.stringify({ hosts: { "https://phabricator.services.mozilla.com/api/": { token: "api-x" } } }));
    assert.equal(arcToken(arcrc), "api-x");
    writeFileSync(arcrc, JSON.stringify({ hosts: {} }));
    assert.throws(() => arcToken(arcrc), /no token for https:\/\/phabricator\.services\.mozilla\.com\/api\/ in .*\.arcrc/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reviewerStatus", () => {
  assert.equal(reviewerStatus("accepted"), "accepted");
  assert.equal(reviewerStatus("accepted", true), "accepted-prior");
  assert.equal(reviewerStatus("rejected"), "blocking");
  // Requested changes on an older diff: the author updated it since.
  assert.equal(reviewerStatus("rejected", true), "rejected-prior");
  assert.equal(reviewerStatus("blocking"), "required");
  assert.equal(reviewerStatus("added"), "pending");
  assert.equal(reviewerStatus("resigned"), "resigned");
});

test("parseRevision", () => {
  assert.equal(parseRevision("D123"), 123);
  assert.equal(parseRevision("456"), 456);
  assert.equal(parseRevision("https://phabricator.services.mozilla.com/D789"), 789);
  assert.throws(() => parseRevision("abc"));
});

test("reviewers: mach file-info reviewers --format json", () => {
  assert.deepEqual(reviewersCommand(["a.js"]), ["./mach", "file-info", "reviewers", "--format", "json", "a.js"]);
  const r = parseFileInfoReviewers(readFileSync(new URL("file-info-reviewers.json", fixtures), "utf8"));
  assert.equal(r.files.length, 2);
  assert.deepEqual(r.suggestions, [
    { name: "#places-reviewers", source: "mots", modules: ["Bookmarks & History"] },
    { name: "#sessionstore-reviewers", source: "mots", modules: ["Session Restore"] },
    { name: "#sessionstore-reviewers", source: "herald", blocking: false },
    { name: "#sessionstore-reviewers-rotation", source: "herald", blocking: true },
  ]);
  const recent = parseFileInfoReviewers(
    JSON.stringify({ files: ["x"], recent_groups: [{ name: "dom-core", count: 3 }], recent_individuals: [{ name: "smaug", count: 2 }] }),
  );
  assert.deepEqual(recent.suggestions, [
    { name: "#dom-core", source: "recent", count: 3 },
    { name: "smaug", source: "recent", count: 2 },
  ]);
});

test("unknownReviewers: names Phabricator doesn't know, groups by slug, blocking ! ignored", async () => {
  const asked: unknown[] = [];
  const conduit: Conduit = async (method, params) => {
    asked.push([method, params]);
    const data = method === "user.search" ? [{ fields: { username: "mkaply" } }] : [{ fields: { slug: "xpcshell-reviewers" } }];
    return { data, cursor: { after: null } };
  };
  assert.deepEqual(await unknownReviewers(["mkaply!", "nobody", "#xpcshell-reviewers", "#testing-reviewers"], conduit), ["nobody", "#testing-reviewers"]);
  assert.deepEqual(asked, [
    ["user.search", { constraints: { usernames: ["mkaply", "nobody"] } }],
    ["project.search", { constraints: { slugs: ["xpcshell-reviewers", "testing-reviewers"] } }],
  ]);
});

test("setTestPlan edits the revision's Test Plan field", async () => {
  const calls: [string, Record<string, unknown>][] = [];
  const conduit: Conduit = async (method, params) => (calls.push([method, params]), { object: { id: 5 } });
  assert.deepEqual(await setTestPlan(335332, "- Green on try.", conduit), { revision: 335332, testPlan: "- Green on try." });
  assert.deepEqual(calls, [["differential.revision.edit", { objectIdentifier: "D335332", transactions: [{ type: "testPlan", value: "- Green on try." }] }]]);
});

test("setTestPlan gets a tag past Phabricator's firewall, which refuses <script> in any request", async () => {
  const calls: [string, Record<string, unknown>][] = [];
  const conduit: Conduit = async (method, params) => (calls.push([method, params]), { object: { id: 5 } });
  assert.deepEqual(await setTestPlan(1, "delaying the module `<script>` by 500ms, a < b", conduit), { revision: 1, testPlan: "delaying the module `<script>` by 500ms, a < b" });
  assert.equal((calls[0][1].transactions as { value: string }[])[0].value, "delaying the module `<\u200bscript>` by 500ms, a < b");
});

test("setTestPlan refused by Phabricator's firewall (a shell command in backticks) sends it again, each code span opening with a zero-width space", async () => {
  const values: string[] = [];
  const conduit: Conduit = async (_method, params) => {
    const v = (params.transactions as { value: string }[])[0].value;
    values.push(v);
    if (/`taskset/.test(v)) throw new Error("differential.revision.edit: HTTP 406");
    return { object: { id: 5 } };
  };
  await setTestPlan(1, "- Pinned with `taskset -c 0,1`, then `--verify`.", conduit);
  assert.deepEqual(values, ["- Pinned with `taskset -c 0,1`, then `--verify`.", "- Pinned with `\u200btaskset -c 0,1`, then `\u200b--verify`."]);
});

test("setTestPlan drops the backticks of a link's text, which Phabricator shows rather than renders", async () => {
  const calls: [string, Record<string, unknown>][] = [];
  const conduit: Conduit = async (method, params) => (calls.push([method, params]), { object: { id: 5 } });
  await setTestPlan(1, "- Seen in a [`mochitest-plain-repeat` job](https://x/t) with `--repeat 9`.", conduit);
  assert.equal((calls[0][1].transactions as { value: string }[])[0].value, "- Seen in a [mochitest-plain-repeat job](https://x/t) with `--repeat 9`.");
});

test("a call refused (429) through one client goes through the other, which later calls use first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "phab-client-"));
  const file = join(dir, "phab-client");
  const calls: string[] = [];
  let blocked = "curl";
  const client = (name: string) => (async () => (calls.push(name), new Response("{}", { status: name === blocked ? 429 : 200 }))) as unknown as typeof fetch;
  const f = switchingFetch({ curl: client("curl"), node: client("node") }, file);
  assert.equal((await f("u", { body: "b" })).status, 200);
  assert.deepEqual(calls, ["curl", "node"]);
  assert.equal((await f("u", { body: "b" })).status, 200);
  assert.deepEqual(calls, ["curl", "node", "node"], "node first now");
  blocked = "node";
  await f("u", { body: "b" });
  assert.deepEqual(calls.slice(3), ["node", "curl"], "and back");
  // Both refusing: the 429 stands, nothing switched.
  blocked = "both";
  const both = switchingFetch({ curl: (async () => new Response("", { status: 429 })) as unknown as typeof fetch, node: (async () => new Response("", { status: 429 })) as unknown as typeof fetch }, file);
  assert.equal((await both("u", { body: "b" })).status, 429);
  assert.equal(readFileSync(file, "utf8").trim(), "curl");
  rmSync(dir, { recursive: true });
});

test("calls Phabricator as the factory, versioned by its latest commit's time, which its CDN doesn't refuse as a bare name/version", () => {
  assert.equal(userAgent(() => "20261124081627"), "fix-factory/20261124081627 (Firefox test-fix automation)");
  assert.match(userAgent(), /^fix-factory\/\d{14} \(Firefox test-fix automation\)$/);
});

test("poll: an inline comment ticked Done on the diff Phabricator has now still waits: nobody answered it with a new diff", async () => {
  const recorded = recordedConduit();
  // Its reviewer ticked Done on it as they accepted ("r=me but see comment"): on the latest diff, 1404076.
  const onLatest: Conduit = async (method, params) => {
    const out = (await recorded(method, params)) as { data: { type?: string; comments?: { id: number }[]; fields?: { diff?: { id: number } } }[] };
    if (method !== "transaction.search") return out;
    return { ...out, data: out.data.map((t) => (t.type === "inline" && t.comments?.some((c) => c.id === 1767043) ? { ...t, fields: { ...t.fields, diff: { ...t.fields?.diff, id: 1404076 } } } : t)) };
  };
  const [d333041] = await poll([333041, 329684], onLatest);
  assert.equal(d333041.comments.find((c) => c.id === 1767043)?.done, false);
});

test("poll: a comment and the inline comments of one submit share its transaction group and time", async () => {
  const [d333041] = await poll([333041, 329684], recordedConduit());
  const submit = d333041.comments.filter((c) => c.group === "gtthw3eoalijloj43kp2ojmpxclh3wil");
  // Two inline comments and the comment saying so.
  assert.deepEqual(submit.map((c) => c.id).sort(), [1767043, 1767046, 1767050]);
  assert.ok(submit.every((c) => c.at === "2026-10-13T07:23:22.000Z"));
});

test("poll: a comment by an application (Herald) is by its name", async () => {
  const recorded = recordedConduit();
  const byHerald: Conduit = async (method, params) => {
    const out = (await recorded(method, params)) as { data: { comments?: { id: number; authorPHID: string }[] }[] };
    if (method !== "transaction.search") return out;
    return { ...out, data: out.data.map((t) => ({ ...t, comments: t.comments?.map((c) => (c.id === 1767070 ? { ...c, authorPHID: "PHID-APPS-PhabricatorHeraldApplication" } : c)) })) };
  };
  const [d333041] = await poll([333041, 329684], byHerald);
  assert.equal(d333041.comments.find((c) => c.id === 1767070)?.author, "Herald");
  assert.equal(d333041.comments.find((c) => c.id === 1767070)?.app, true);
});

test("poll: a comment says what its submit did to the revision", async () => {
  const [d333041, d329684] = await poll([333041, 329684], recordedConduit());
  assert.equal(d329684.comments.find((c) => c.id === 1769390)?.submit, "request-changes");
  // Its accept was a submit of its own.
  assert.equal(d333041.comments.find((c) => c.id === 1767050)?.submit, undefined);
});
