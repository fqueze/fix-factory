import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { appendEvent, type EventInput } from "../state/events.ts";
import { run } from "./ui.ts";

let dir: string;
let stateDir: string;
let cacheDir: string;

const T0 = "2026-12-01T10:00:00.000Z";
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const ev = (e: EventInput, min: number) => appendEvent(stateDir, { ...e, t: at(min) } as EventInput);
const job = (request: string, id: string, name: string, min: number, item?: string, purpose?: object) =>
  ev({ request, type: "job-started", job: id, ...(item ? { item } : {}), kind: name.includes(".ts") ? "script" : "agent", name, pid: 1, pidStartTime: 1, cmd: ["x"], cwd: "/w", codeVersion: "c", purpose: { key: `${name}:${item ?? ""}`, what: name, ...purpose } } as EventInput, min);
const end = (request: string, id: string, min: number, exitCode = 0, error?: string) => ev({ request, type: "job-finished", job: id, exitCode, durationMs: 1, ...(error ? { error } : {}) } as EventInput, min);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ff-ui-test-"));
  stateDir = join(dir, "state");
  cacheDir = join(dir, "cache");
  mkdirSync(join(stateDir, "requests"), { recursive: true });
  writeFileSync(join(stateDir, "frozen.json"), JSON.stringify({ now: at(120) }));
  // A request with two items: one waiting for the user, one whose author failed then ran again.
  const r = "r-20261201-fix-foo";
  ev({ request: r, type: "request-created", kind: "burndown", text: "Fix the foo tests", title: "Fix foo", folder: "toolkit/foo" }, 0);
  ev({ request: r, type: "step", step: "investigate and fix" }, 1);
  for (const [n, test] of [
    [1, "toolkit/foo/test/browser_a.js"],
    [2, "toolkit/foo/test/browser_b.js"],
  ] as const) {
    ev({ request: r, type: "item-created", item: `i-foo-${n}`, folder: "toolkit/foo/test", group: { message: `fails ${n}`, tests: [test], configs: ["linux"] } }, 2);
  }
  job(r, "j-a1", "investigate-and-fix", 3, "i-foo-1");
  end(r, "j-a1", 4, 1, "no result line");
  job(r, "j-a2", "investigate-and-fix", 5, "i-foo-1");
  end(r, "j-a2", 6);
  ev({ request: r, type: "agent-report", job: "j-a2", item: "i-foo-1", prompt: "investigate-and-fix", report: { state: "blocked", summary: "needs a decision", question: "Skip it?" } }, 6);
  ev({ request: r, type: "item-state", item: "i-foo-1", state: "blocked" }, 6);
  ev({ request: r, type: "needs-user", key: "question:i-foo-1", action: "Answer its question", detail: "Skip it?", item: "i-foo-1" }, 6);
  job(r, "j-b1", "worktree.ts create", 7, "i-foo-2");
  end(r, "j-b1", 8, 1, "branch already exists");
  ev({ request: r, type: "item-state", item: "i-foo-2", state: "investigating" }, 8);
  ev({ request: r, type: "patch", patch: "p-foo-2", item: "i-foo-2", sha: "a".repeat(40), worktree: "/w", title: "Bug 1234567 - Fix browser_b.js, r=me.", bug: 1234567 } as EventInput, 9);
  mkdirSync(join(stateDir, "requests", r, "items", "i-foo-1", "notes"), { recursive: true });
  writeFileSync(join(stateDir, "requests", r, "items", "i-foo-1", "notes", "evidence.md"), "# Evidence\nline 2\nline 3\n");
  // Another request, done, with the same test.
  const d = "r-20261120-older";
  ev({ request: d, type: "request-created", kind: "burndown", text: "Older", title: "Older work", folder: "toolkit" }, 0);
  ev({ request: d, type: "item-created", item: "i-old-a", folder: "toolkit/foo/test", group: { message: "old", tests: ["toolkit/foo/test/browser_a.js"], configs: [] } }, 1);
  ev({ request: d, type: "item-state", item: "i-old-a", state: "landed" }, 2);
  ev({ request: d, type: "step", step: "done" }, 3);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function ui(...args: string[]): Promise<{ out: string; err: string; code: number }> {
  let out = "";
  let err = "";
  const code = await run([...args, "--state", stateDir], { out: (s) => (out += s + "\n"), err: (s) => (err += s + "\n"), env: { CLAUDECODE: "1", XDG_CACHE_HOME: cacheDir } });
  return { out, err, code };
}

test("the overview has a line per request, with what needs you", async () => {
  const { out, code } = await ui();
  assert.equal(code, 0);
  assert.match(out, /^1 active \(1 need you\), 0 queued, 1 finished/);
  // The other item stalled after its job failed: it needs you too.
  assert.match(out, /^ {2}r-20261201-fix-foo ⚑ · needs you 2 · Fix foo$/m);
  assert.match(out, /finished:\n {2}r-20261120-older · landed 1 · Older work/);
});

test("a request lists its ⚑s and its items, by a part of its id", async () => {
  const { out, err } = await ui("fix-foo");
  assert.match(err, /request “fix-foo” is r-20261201-fix-foo/);
  assert.match(out, /⚑ question:i-foo-1 \(2h, i-foo-1\): Answer its question · Skip it\?/);
  assert.match(out, /^ {2}i-foo-1 \[needs you\] needs you: Answer its question$/m);
  assert.match(out, /^ {2}i-foo-2 \[needs you\] stalled after build worktree failed · p-foo-2$/m);
});

test("an item's detail: its last report, its ⚑, its patches and jobs; --json gives the model", async () => {
  const { out } = await ui("fix-foo", "browser_b");
  assert.match(out, /p-foo-2 bug 1234567 aaaaaaaaaaaa/);
  assert.match(out, /j-b1 build worktree \[failed\].*branch already exists/);
  const one = JSON.parse((await ui("r-20261201-fix-foo", "i-foo-1", "--json")).out);
  assert.equal(one.report.summary, "needs a decision");
  assert.equal(one.flagList[0].key, "question:i-foo-1");
  assert.deepEqual(
    one.jobs.map((j: { job: string; status: string }) => [j.job, j.status]),
    [
      ["j-a1", "failed"],
      ["j-a2", "ok"],
    ],
  );
});

test("errors: a failure its job's later run replaced isn't one, unless --all", async () => {
  const { out } = await ui("errors");
  assert.match(out, /^1 errors \(1 failed jobs\); 1 more failed jobs ran again since/);
  assert.match(out, /j-b1 build worktree i-foo-2 \[failed\]/);
  assert.doesNotMatch(out, /j-a1/);
  assert.match((await ui("errors", "--all")).out, /j-a1 investigate i-foo-1 \[failed, ran again\]/);
});

test("history, files and show", async () => {
  const h = (await ui("history", "fix-foo", "i-foo-1")).out;
  assert.match(h, /investigate j-a1 failed \(exit 1\): no result line/);
  assert.match(h, /report of j-a2: blocked: needs a decision/);
  assert.match(h, /⚑ Answer its question: Skip it\?/);
  assert.match((await ui("files", "fix-foo", "i-foo-1")).out, /^notes\/evidence\.md 25 B$/m);
  assert.equal((await ui("show", "fix-foo", "i-foo-1", "notes/evidence.md", "--lines", "2")).out, "# Evidence\nline 2\n… 1 more lines (--from 3)\n");
  assert.equal((await ui("show", "../outside")).code, 2);
});

test("search finds the same test in other requests, and bugs", async () => {
  const { out } = await ui("search", "browser_a.js");
  assert.match(out, /^2 matches in 2 requests \(1 in open ones\)/);
  assert.match(out, /r-20261120-older \(done\) i-old-a \[landed\]/);
  assert.match((await ui("search", "1234567")).out, /i-foo-2 \[needs you\] p-foo-2: bug 1234567/);
});

test("ids: none is exit 2, several is exit 1 with the candidates", async () => {
  assert.equal((await ui("nothing-like-it")).code, 2);
  const many = await ui("r-2026");
  assert.equal(many.code, 1);
  assert.match(many.err, /matches 2 requests: /);
});

test("folded states are cached, and folded again once their events change", async () => {
  await ui();
  const cached = readdirSync(join(cacheDir, "fix-factory", "ui"));
  assert.equal(cached.length, 1);
  ev({ request: "r-20261201-fix-foo", type: "user-done", key: "question:i-foo-1" }, 30);
  assert.match((await ui()).out, /r-20261201-fix-foo · /);
  assert.ok(existsSync(join(cacheDir, "fix-factory", "ui", cached[0], "r-20261201-fix-foo.json")));
});

test("help, guide and schemas", async () => {
  assert.match((await ui("--help")).out, /Commands:\n {2}list/);
  assert.match((await ui("errors", "--help")).out, /^ui\.ts errors \[request\] \[item\] \[--all\]/);
  assert.match((await ui("guide")).out, /TRAPS/);
  assert.match((await ui("schemas")).out, /RequestSummary/);
});
