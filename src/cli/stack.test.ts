import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assemble, check, detectDeps, importStack, interdiff, rewrite, since } from "./stack.ts";
import { currentBranch, git, gitTry } from "./stack/git.ts";
import { makeBase } from "./stack/base.ts";
import { subtract } from "./stack/subtract.ts";
import { lines, makeRepo, type TestRepo } from "./stack/testutil.ts";

const D = "Differential Revision: https://phabricator.services.mozilla.com/D";

// main: a.txt (20 lines), b.txt. Branch "work" on top:
//   A: a.txt line 2, B: a.txt line 2 again (needs A), C: b.txt, E: a.txt line 3 again after B (needs B).
async function fixture(): Promise<{ repo: TestRepo; base: string; A: string; B: string; C: string; E: string }> {
  const repo = await makeRepo();
  const base = await repo.commit({ "a.txt": lines(20), "b.txt": lines(5) }, "base");
  await repo.git(["checkout", "-q", "-b", "work"]);
  const A = await repo.commit({ "a.txt": lines(20, { 2: "A" }) }, `Bug XXXXXXX - Change line 2, r=alice.\n\n${D}101`);
  const B = await repo.commit({ "a.txt": lines(20, { 2: "B" }) }, "Bug 222 - Change line 2 again, r=bob,#group.");
  const C = await repo.commit({ "b.txt": lines(5, { 1: "C" }), "dir/test/test_c.js": "x\n" }, "Bug 333 - Change b, r=carol.");
  const E = await repo.commit({ "a.txt": lines(20, { 2: "B", 3: "E" }) }, "Bug 444 - Change line 3, r=dave.");
  return { repo, base, A, B, C, E };
}

test("import lists commits oldest first with parsed metadata", async (t) => {
  const { repo, A, C } = await fixture();
  t.after(() => repo.cleanup());
  const out = await importStack(repo.dir, "main..work");
  assert.equal(out.length, 4);
  const { patchId, ...first } = out[0];
  assert.match(patchId!, /^[0-9a-f]{40}$/);
  assert.deepEqual(first, {
    sha: A,
    title: "Bug XXXXXXX - Change line 2, r=alice.",
    bug: null,
    reviewers: ["alice"],
    revision: 101,
    files: ["a.txt"],
    insertions: 1,
    deletions: 1,
    testOnly: false,
  });
  assert.equal(out[1].bug, 222);
  assert.deepEqual(out[1].reviewers, ["bob", "#group"]);
  assert.equal(out[2].sha, C);
  assert.deepEqual(out[2].files, ["b.txt", "dir/test/test_c.js"]);
  assert.equal(out[2].insertions, 2);
  // Reworded, a commit keeps its patch-id.
  const tree = (await git(repo.dir, ["rev-parse", `${A}^{tree}`])).trim();
  const reworded = (await git(repo.dir, ["commit-tree", tree, "-p", `${A}^`, "-m", "Bug 1 - Change line 2, r=bob."])).trim();
  assert.equal((await importStack(repo.dir, `${A}^..${reworded}`))[0].patchId, patchId);
});

test("assemble creates and extends a branch, HEAD attached", async (t) => {
  const { repo, base, A, B, C } = await fixture();
  t.after(() => repo.cleanup());
  await repo.git(["checkout", "-q", "--detach", base]);
  const r1 = await assemble(repo.dir, { branch: "stack", base: "main", shas: [C, A] });
  assert.equal(r1.conflict, undefined);
  assert.equal(await currentBranch(repo.dir), "stack");
  assert.equal(r1.commits.length, 2);
  assert.notEqual(r1.commits[0].newSha, C); // C was rebased onto main
  assert.equal((await repo.git(["log", "--format=%s", "main..stack"])).trim().split("\n").length, 2);
  const r2 = await assemble(repo.dir, { branch: "stack", shas: [B] });
  assert.equal(r2.conflict, undefined);
  assert.equal((await repo.git(["show", "stack:a.txt"])).split("\n")[1], "B");
  assert.equal((await repo.git(["log", "--format=%an", "-1", "stack"])).trim(), "Test");
});

test("assemble skips commits already in the branch", async (t) => {
  const { repo, A } = await fixture();
  t.after(() => repo.cleanup());
  const r = await assemble(repo.dir, { branch: "work", shas: [A] });
  assert.deepEqual(r.skipped, [A]);
  assert.deepEqual(r.commits, []);
});

test("assemble conflict: aborted by default, left in progress with --leave-conflict", async (t) => {
  const { repo, base, B, C } = await fixture();
  t.after(() => repo.cleanup());
  await repo.git(["checkout", "-q", "--detach", base]);
  const r1 = await assemble(repo.dir, { branch: "stack", base: "main", shas: [C, B] });
  assert.deepEqual(r1.conflict, { sha: B, files: ["a.txt"] });
  assert.equal(r1.conflictLeft, false);
  assert.equal((await gitTry(repo.dir, ["rev-parse", "--verify", "--quiet", "refs/heads/stack"])).code, 1);
  assert.equal(await currentBranch(repo.dir), null); // untouched: still where it was

  const r2 = await assemble(repo.dir, { branch: "stack", base: "main", shas: [C, B], leaveConflict: true });
  assert.deepEqual(r2.conflict, { sha: B, files: ["a.txt"] });
  assert.equal(r2.conflictLeft, true);
  assert.equal(await currentBranch(repo.dir), "stack");
  assert.equal((await gitTry(repo.dir, ["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"])).code, 0);
  await assert.rejects(assemble(repo.dir, { branch: "stack", shas: [B] }), /cherry-pick is in progress/);
});

test("deps finds direct hard deps only, and no deps for independent commits", async (t) => {
  const { repo, A, B, C, E } = await fixture();
  t.after(() => repo.cleanup());
  const deps = await detectDeps(repo.dir, "main");
  const pairs = deps.map((d) => [d.patch, d.needs, d.kind]);
  assert.deepEqual(pairs, [
    [B, A, "hard"],
    [E, B, "hard"],
  ]);
  assert.ok(deps.every((d) => d.source === "textual"));
  assert.match(deps[0].reason, /doesn't apply without .*Change line 2.*conflicts in a\.txt/);
  assert.ok(!pairs.some(([p]) => p === C));
  assert.equal(await currentBranch(repo.dir), "work");
});

test("deps: removing a manifest block needs the patch that edited it; far edits are independent", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  await repo.commit({ "m.toml": "[a]\nskip-if = x\n[b]\n\n\n\n\n[c]\n" }, "base");
  await repo.git(["checkout", "-q", "-b", "work"]);
  const P = await repo.commit({ "m.toml": "[a]\nskip-if = x\nfail-if = y\n[b]\n\n\n\n\n[c]\n" }, "P");
  const Q = await repo.commit({ "m.toml": "[b]\n\n\n\n\n[c]\n" }, "Q");
  await repo.commit({ "m.toml": "[b]\n\n\n\n\n[c]\nskip-if = z\n" }, "R");
  const deps = await detectDeps(repo.dir, "main");
  assert.deepEqual(deps.map((d) => [d.patch, d.needs, d.kind]), [[Q, P, "hard"]]);
});

test("rewrite reorders, edits messages, keeps trailers and reports changed diffs", async (t) => {
  const { repo, base, A, B, C, E } = await fixture();
  t.after(() => repo.cleanup());
  const r = await rewrite(repo.dir, { base: "main", order: [C, A, B, E], edits: { [A]: { bug: 555 } } });
  assert.equal(r.conflict, undefined);
  assert.equal(await currentBranch(repo.dir), "work");
  assert.equal(r.shas.length, 4);
  assert.deepEqual(Object.keys(r.mapping), [C, A, B, E]);
  const msgA = await repo.git(["log", "-1", "--format=%B", r.mapping[A]]);
  assert.equal(msgA.trim(), `Bug 555 - Change line 2, r=alice.\n\n${D}101`);
  assert.deepEqual(r.messageChangedRevisions, [101]);
  assert.deepEqual(r.diffChanged, []); // nothing moved within diff context of another patch
  assert.deepEqual(r.changedRevisions, []);
  assert.equal((await repo.git(["rev-parse", "work"])).trim(), r.head);
  assert.equal((await repo.git(["rev-parse", r.backup!])).trim(), E);
  assert.equal((await repo.git(["rev-parse", `${r.shas[0]}^`])).trim(), base);
});

test("rewrite reuses unchanged commits and reports context changes as diff changes", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  await repo.commit({ "a.txt": lines(20) }, "base");
  await repo.git(["checkout", "-q", "-b", "work"]);
  const X = await repo.commit({ "a.txt": lines(20, { 5: "X" }) }, `Bug 1 - X, r=a.\n\n${D}1`);
  const Y = await repo.commit({ "a.txt": lines(20, { 5: "X", 8: "Y" }) }, `Bug 2 - Y, r=a.\n\n${D}2`);
  const same = await rewrite(repo.dir, { base: "main", order: [X, Y] });
  assert.deepEqual(same.shas, [X, Y]);
  assert.equal(same.backup, undefined);
  assert.deepEqual(same.parentChangedRevisions, []);
  const r = await rewrite(repo.dir, { base: "main", order: [Y, X] });
  // Y's context had X's line; X's context now has Y's.
  assert.deepEqual(r.diffChanged, [Y, X]);
  assert.deepEqual(r.changedRevisions, [2, 1]);
  assert.deepEqual(r.parentChangedRevisions, [2, 1]);
  assert.equal(await repo.git(["show", "work:a.txt"]), lines(20, { 5: "X", 8: "Y" }));
});

test("rewrite --keep-base edits messages on the commit the branch forked from, not on base's moved tip", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  const fork = await repo.commit({ "a.txt": lines(20) }, "base");
  await repo.git(["checkout", "-q", "-b", "work"]);
  const X = await repo.commit({ "a.txt": lines(20, { 5: "X" }) }, "Bug XXXXXXX - X, r=a.");
  // main moves on with a change X conflicts with.
  await repo.git(["checkout", "-q", "main"]);
  await repo.commit({ "a.txt": lines(20, { 5: "M" }) }, "Bug 9 - M, r=a.");
  await repo.git(["checkout", "-q", "work"]);
  const r = await rewrite(repo.dir, { base: "main", keepBase: true, order: [X], edits: { [X]: { bug: 123 } } });
  assert.equal(r.conflict, undefined);
  assert.equal((await repo.git(["log", "-1", "--format=%s", "work"])).trim(), "Bug 123 - X, r=a.");
  assert.equal((await repo.git(["rev-parse", "work~1"])).trim(), fork);
});

test("rewrite leaves out a landed commit whose revision main has, though landing reformatted it", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  await repo.commit({ "a.txt": lines(20) }, "base");
  await repo.git(["checkout", "-q", "-b", "work"]);
  const X = await repo.commit({ "a.txt": lines(20, { 5: "X" }) }, `Bug 1 - X, r=a.\n\n${D}1`);
  const Y = await repo.commit({ "b.txt": "y\n" }, `Bug 2 - Y, r=a.\n\n${D}2`);
  // X lands, reformatted on the way.
  await repo.git(["checkout", "-q", "main"]);
  await repo.commit({ "a.txt": lines(20, { 5: "X " }) }, `Bug 1 - X, r=a.\n\n${D}1`);
  await repo.git(["checkout", "-q", "work"]);
  assert.ok((await rewrite(repo.dir, { base: "main", order: [X, Y] })).conflict, "picked again, it conflicts");
  const r = await rewrite(repo.dir, { base: "main", order: [X, Y], landed: [X] });
  assert.equal(r.conflict, undefined);
  assert.deepEqual(r.empty, [X]);
  assert.equal(r.shas.length, 1);
  assert.equal(await repo.git(["show", "work:a.txt"]), lines(20, { 5: "X " }));
  // Not landed, as the planner has it: picked as before.
  assert.ok((await rewrite(repo.dir, { base: "main", order: [X, Y] })).conflict);
  // The branch left on main itself (a conflict left in progress, then aborted): X is still found landed.
  await repo.git(["reset", "-q", "--hard", "main"]);
  assert.deepEqual((await rewrite(repo.dir, { base: "main", order: [X, Y], landed: [X] })).empty, [X]);
});

test("rewrite conflict: branch untouched by default, cherry-pick left with the edited message", async (t) => {
  const { repo, A, B } = await fixture();
  t.after(() => repo.cleanup());
  const head = (await repo.git(["rev-parse", "work"])).trim();
  const r1 = await rewrite(repo.dir, { base: "main", order: [B, A] });
  assert.deepEqual(r1.conflict, { sha: B, files: ["a.txt"] });
  assert.equal(r1.conflictLeft, false);
  assert.equal(r1.backup, undefined);
  assert.equal((await repo.git(["rev-parse", "work"])).trim(), head);

  const r2 = await rewrite(repo.dir, { base: "main", order: [B, A], edits: { [B]: { message: "Bug 222 - Edited, r=bob." } }, leaveConflict: true });
  assert.equal(r2.conflictLeft, true);
  assert.deepEqual(r2.remaining, [A]);
  assert.equal(await currentBranch(repo.dir), "work");
  assert.equal((await repo.git(["rev-parse", "work"])).trim(), (await repo.git(["rev-parse", "main"])).trim());
  const mergeMsg = join(repo.dir, (await repo.git(["rev-parse", "--git-path", "MERGE_MSG"])).trim());
  assert.match(readFileSync(mergeMsg, "utf8"), /^Bug 222 - Edited, r=bob\./);
});

test("rewrite picks a conflicting commit's earlier resolution instead, with its own message, and resolves nothing again", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  await repo.commit({ "a.txt": lines(20) }, "base");
  await repo.git(["checkout", "-q", "-b", "work"]);
  const X = await repo.commit({ "a.txt": lines(20, { 5: "x" }) }, "Bug 1 - X, r=a.");
  await repo.git(["checkout", "-q", "main"]);
  await repo.commit({ "a.txt": lines(20, { 5: "m" }) }, "upstream");
  // How a resolve-conflict resolved it, on main.
  const R = await repo.commit({ "a.txt": lines(20, { 5: "m x" }) }, "Bug 1 - X, r=a.");
  await repo.git(["reset", "-q", "--hard", "HEAD~1"]);
  await repo.git(["checkout", "-q", "work"]);
  assert.deepEqual((await rewrite(repo.dir, { base: "main", order: [X] })).conflict, { sha: X, files: ["a.txt"] });
  const r = await rewrite(repo.dir, { base: "main", order: [X], edits: { [X]: { message: "Bug 1 - X, kept, r=a.", resolved: R } } });
  assert.equal(r.conflict, undefined);
  assert.match(await repo.git(["show", "work:a.txt"]), /^m x$/m);
  assert.match(await repo.git(["log", "-1", "--format=%s", "work"]), /^Bug 1 - X, kept, r=a\./);
  // The stack's commit of it, picked first: rebuilt again, the branch keeps it as it is.
  const stacked = (await repo.git(["rev-parse", "work"])).trim();
  const again = await rewrite(repo.dir, { base: "main", order: [X], edits: { [X]: { message: "Bug 1 - X, kept, r=a.", current: stacked } } });
  assert.equal(again.conflict, undefined);
  assert.equal((await repo.git(["rev-parse", "work"])).trim(), stacked, "its sha too: an approval of it stands");
});

test("rewrite applies a suggested-edit diff and refuses a dirty worktree", async (t) => {
  const { repo, C, A } = await fixture();
  t.after(() => repo.cleanup());
  const diff = "--- a/b.txt\n+++ b/b.txt\n@@ -1,2 +1,2 @@\n-C\n+C2\n 2\n";
  const r = await rewrite(repo.dir, { base: "main", order: [C], edits: { [C]: { diff } } });
  assert.deepEqual(r.dropped.length, 3);
  assert.equal((await repo.git(["show", "work:b.txt"])).split("\n")[0], "C2");
  assert.deepEqual(r.diffChanged, [C]);
  writeFileSync(join(repo.dir, "b.txt"), "dirty\n");
  await assert.rejects(rewrite(repo.dir, { base: "main", order: [A] }), /uncommitted changes/);
});

test("rewrite refuses duplicate shas, and leaving a conflict whose commit has a diff edit", async (t) => {
  const { repo, A, B } = await fixture();
  t.after(() => repo.cleanup());
  await assert.rejects(rewrite(repo.dir, { base: "main", order: [A, A.slice(0, 10)] }), /listed twice/);
  const head = (await repo.git(["rev-parse", "work"])).trim();
  const diff = "--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n 1\n-B\n+B2\n";
  await assert.rejects(rewrite(repo.dir, { base: "main", order: [B, A], edits: { [B]: { diff } }, leaveConflict: true }), /diff edit/);
  assert.equal((await repo.git(["rev-parse", "work"])).trim(), head);
  assert.equal((await gitTry(repo.dir, ["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"])).code, 1);
});

test("rewrite keeps the author when it differs from the committer", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  await repo.commit({ "a.txt": "a\n", "b.txt": "b\n" }, "base");
  await repo.git(["checkout", "-q", "-b", "work"]);
  const X = await repo.commit({ "a.txt": "x\n" }, "Bug 1 - X, r=a.", "Alice <alice@example.com>");
  const Y = await repo.commit({ "b.txt": "y\n" }, "Bug 2 - Y, r=a.");
  const before = (await repo.git(["log", "-1", "--format=%an|%ae|%ad", X])).trim();
  const r = await rewrite(repo.dir, { base: "main", order: [Y, X] });
  assert.equal((await repo.git(["log", "-1", "--format=%an|%ae|%ad", r.mapping[X]])).trim(), before);
  assert.equal((await repo.git(["log", "-1", "--format=%cn", r.mapping[X]])).trim(), "Test");
});

test("empty picks make no commit: already in the branch under another sha, or landed", async (t) => {
  const { repo, A, C } = await fixture();
  t.after(() => repo.cleanup());
  // A copy of C on another branch: assembling it onto work changes nothing.
  await repo.git(["checkout", "-q", "-b", "copy", "main"]);
  const C2 = await repo.commit({ "b.txt": lines(5, { 1: "C" }), "dir/test/test_c.js": "x\n" }, `Bug 7 - Copy of C, r=carol.\n\n${D}7`);
  await repo.git(["checkout", "-q", "work"]);
  const head = (await repo.git(["rev-parse", "work"])).trim();
  const r1 = await assemble(repo.dir, { branch: "work", shas: [C2] });
  assert.deepEqual(r1.empty, [C2]);
  assert.deepEqual(r1.commits, []);
  assert.equal((await repo.git(["rev-parse", "work"])).trim(), head);
  // C landed on main: rebuilding on main leaves it out.
  await repo.git(["checkout", "-q", "main"]);
  await repo.git(["merge", "-q", "--ff-only", C2]);
  await repo.git(["checkout", "-q", "work"]);
  const r2 = await rewrite(repo.dir, { base: "main", order: [A, C] });
  assert.deepEqual(r2.empty, [C]);
  assert.deepEqual(Object.keys(r2.mapping), [A]);
  assert.equal((await repo.git(["rev-list", "--count", "main..work"])).trim(), "1");
});

test("rename and binary conflicts are reported with their files", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  const bin = (n: number) => Buffer.from([0, 1, 2, n, 0, 255]);
  await repo.commit({ "f.txt": lines(10), "img.bin": bin(1) }, "base");
  await repo.git(["checkout", "-q", "-b", "work"]);
  await repo.commit({ "img.bin": bin(2) }, "B1");
  const B2 = await repo.commit({ "img.bin": bin(3) }, "B2");
  const R = await repo.commit({ "f.txt": null, "g.txt": lines(10, { 1: "R" }) }, "R");
  const r1 = await rewrite(repo.dir, { base: "main", order: [B2] });
  assert.deepEqual(r1.conflict, { sha: B2, files: ["img.bin"] });
  // f.txt deleted on the target branch: R's rename conflicts.
  await repo.git(["checkout", "-q", "-b", "other", "main"]);
  await repo.commit({ "f.txt": null }, "delete f");
  const r2 = await assemble(repo.dir, { branch: "other", shas: [R] });
  assert.equal(r2.conflict?.sha, R);
  assert.ok(r2.conflict!.files.length > 0 && r2.conflict!.files.every((f) => f === "f.txt" || f === "g.txt"), JSON.stringify(r2.conflict));
});

test("interdiff ignores what the base contributed", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  const base = await repo.commit({ "a.txt": lines(20) }, "base");
  const old = await repo.commit({ "a.txt": lines(20, { 2: "old" }) }, "old");
  await repo.git(["checkout", "-q", "--detach", base]);
  await repo.commit({ "a.txt": lines(20, { 18: "upstream" }) }, "upstream");
  const neu = await repo.commit({ "a.txt": lines(20, { 2: "new", 18: "upstream" }) }, "new");
  const r = await interdiff(repo.dir, old, neu);
  assert.equal(r.method, "old-rebased");
  assert.match(r.diff, /^-old$/m);
  assert.match(r.diff, /^\+new$/m);
  assert.doesNotMatch(r.diff, /^\+upstream$/m);
});

test("interdiff of a rebase a three-way merge makes, but over a change to the old diff's context lines, says Phabricator's version no longer applies", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  const base = await repo.commit({ "a.txt": lines(20) }, "base");
  const old = await repo.commit({ "a.txt": lines(20, { 8: "fix" }) }, "old");
  await repo.git(["checkout", "-q", "--detach", base]);
  // Two lines above the patch's: in its context, not next to its change.
  await repo.commit({ "a.txt": lines(20, { 6: "upstream" }) }, "upstream");
  const neu = await repo.commit({ "a.txt": lines(20, { 6: "upstream", 8: "fix" }) }, "new");
  assert.equal((await interdiff(repo.dir, old, neu)).method, "old-rebased", "the same code");
  const r = await interdiff(repo.dir, old, neu, { asSent: true });
  assert.equal(r.method, "context-changed");
  assert.match(r.diff, /^# the old version's diff no longer applies/m);
});

test("interdiff of a rebase over a conflicting upstream change shows how the conflict was resolved, what changed only with the base marked with ~, hunks of only that left out", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  const base = await repo.commit({ "a.txt": lines(20) }, "base");
  const old = await repo.commit({ "a.txt": lines(20, { 2: "old" }) }, "Bug 1 - A, r=x.");
  await repo.git(["checkout", "-q", "--detach", base]);
  await repo.commit({ "a.txt": lines(20, { 2: "upstream", 18: "elsewhere" }) }, "upstream");
  const neu = await repo.commit({ "a.txt": lines(20, { 2: "resolved", 18: "elsewhere" }) }, "Bug 1 - A, r=x.");
  const r = await interdiff(repo.dir, old, neu);
  assert.equal(r.method, "conflicts-resolved");
  assert.match(r.diff, /^# a\.txt conflicted with the new base, changed there by [0-9a-f]+ upstream:/);
  assert.match(r.diff, /^-old$\n^\+resolved$/m);
  assert.doesNotMatch(r.diff, /<<<<<<<|=======|>>>>>>>/);
  assert.doesNotMatch(r.diff, /elsewhere/);
});

test("interdiff of a rebase that conflicts only because the base added a line where the patch adds one says the change is the same, but Phabricator's diff no longer applies", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  const base = await repo.commit({ "a.txt": lines(20) }, "base");
  const old = await repo.commit({ "a.txt": lines(20, { 10: "10\nmine" }) }, "Bug 1 - A, r=x.");
  await repo.git(["checkout", "-q", "--detach", base]);
  await repo.commit({ "a.txt": lines(20, { 10: "10\nupstream" }) }, "upstream");
  const neu = await repo.commit({ "a.txt": lines(20, { 10: "10\nupstream\nmine" }) }, "Bug 1 - A, r=x.");
  const r = await interdiff(repo.dir, old, neu, { asSent: true });
  assert.equal(r.method, "context-changed");
  assert.match(r.diff, /^# the same change, but the new base changed lines next to it by [0-9a-f]+ upstream, so the old version's diff no longer applies/);
  assert.match(r.diff, /^~\+upstream$/m, "what the base changed there, pale");
  const unsent = await interdiff(repo.dir, old, neu);
  assert.match(unsent.diff, /^# the same change, but the new base changed lines next to it by [0-9a-f]+ upstream: the patch itself didn't change$/m, "not sent: no Phabricator diff to apply");
});

test("interdiff of a conflicted file marks with ~ upstream's lines next to the patch's, not the patch's own", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  const base = await repo.commit({ "a.txt": lines(20) }, "base");
  const old = await repo.commit({ "a.txt": lines(20, { 10: "10\nmine" }) }, "Bug 1 - A, r=x.");
  await repo.git(["checkout", "-q", "--detach", base]);
  await repo.commit({ "a.txt": lines(20, { 10: "10\nupstream", 18: "elsewhere" }) }, "upstream");
  const neu = await repo.commit({ "a.txt": lines(20, { 10: "10\nupstream\nmine, again", 18: "elsewhere" }) }, "Bug 1 - A, r=x.");
  const r = await interdiff(repo.dir, old, neu);
  assert.equal(r.method, "conflicts-resolved");
  assert.match(r.diff, /^~\+upstream$/m, "upstream's line, next to the conflict");
  assert.match(r.diff, /^-mine$/m);
  assert.match(r.diff, /^\+mine, again$/m);
  assert.doesNotMatch(r.diff, /elsewhere/, "a hunk of upstream's changes only");
});

test("interdiff starts with the commit message's changes, as a COMMIT_MSG file, its Differential Revision line aside", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  await repo.commit({ "a.txt": lines(5) }, "base");
  const old = await repo.commit({ "a.txt": lines(5, { 1: "x" }) }, "Bug 1 - A, r=x.\n\nSays it badly.\n\nDifferential Revision: https://phabricator.services.mozilla.com/D1");
  const neu = await repo.commit({ "a.txt": lines(5, { 1: "x", 3: "y" }) }, "Bug 1 - A, r=x.\n\nSays it well.");
  const r = await interdiff(repo.dir, old, neu);
  assert.match(r.diff, /^diff --git a\/COMMIT_MSG b\/COMMIT_MSG\n--- a\/COMMIT_MSG\n\+\+\+ b\/COMMIT_MSG\n@@[^\n]*\n Bug 1 - A, r=x\.\n \n-Says it badly\.\n\+Says it well\.\ndiff --git a\/a\.txt b\/a\.txt\n/);
  assert.doesNotMatch(r.diff, /Differential Revision/);
  assert.equal((await interdiff(repo.dir, old, old)).diff, "", "the same commit: nothing");
});

test("since matches an earlier push's commits with the patches: same, changed (with its interdiff), new, removed", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  const base = await repo.commit({ "a.txt": lines(20), "b.txt": lines(5) }, "base");
  // The earlier push: cherry-picks of the authors' commits, plus a DEBUG commit.
  const a1 = await repo.commit({ "a.txt": lines(20, { 2: "fix a" }) }, "Bug 1 - A, r=x.");
  const b1 = await repo.commit({ "b.txt": lines(5, { 1: "fix b" }) }, "Bug 2 - B, r=x.");
  const dbg = await repo.commit({ "b.txt": lines(5, { 1: "fix b", 4: "log" }) }, "Bug 2 - DEBUG - log, r=x.");
  // Now: A rebased onto an upstream change next to it (other context lines, other patch-id), unchanged; B fixed
  // further; C new.
  await repo.git(["checkout", "-q", "--detach", base]);
  await repo.commit({ "a.txt": lines(20, { 4: "upstream" }) }, "upstream");
  const a2 = await repo.commit({ "a.txt": lines(20, { 2: "fix a", 4: "upstream" }) }, "Bug 1 - A, r=x.");
  const b2 = await repo.commit({ "b.txt": lines(5, { 1: "fix b better" }) }, "Bug 2 - B, r=x.");
  const c = await repo.commit({ "c.txt": "c\n" }, "Bug 3 - C, r=x.");
  const r = await since(repo.dir, { old: [dbg, b1, a1], patches: [{ id: "p-a", title: "Bug 1 - A, r=x.", shas: [a2] }, { id: "p-b", title: "Bug 2 - B, r=x.", shas: [b2] }, { id: "p-c", title: "Bug 3 - C, r=x.", shas: [c] }] });
  assert.deepEqual(
    r.changes.map((x) => [x.patch, x.status, x.old]),
    [["p-a", "same", a1], ["p-b", "changed", b1], ["p-c", "new", undefined]],
  );
  assert.match(r.changes[1].interdiff!.diff, /^-fix b$/m);
  assert.match(r.changes[1].interdiff!.diff, /^\+fix b better$/m);
  assert.deepEqual(r.removed, [{ sha: dbg, title: "Bug 2 - DEBUG - log, r=x." }]);
  // The DEBUG commit on top again (rebuilt on the new stack): not gone.
  const dbg2 = await repo.commit({ "b.txt": lines(5, { 1: "fix b better", 4: "log" }) }, "Bug 2 - DEBUG - log, r=x.");
  const again = await since(repo.dir, { old: [dbg, b1, a1], patches: [{ id: "p-b", title: "Bug 2 - B, r=x.", shas: [b2] }], kept: [dbg2] });
  assert.deepEqual(again.removed, [{ sha: a1, title: "Bug 1 - A, r=x." }]);
});

test("subtract takes out of a commit the removals another commit makes too, keeping the rest on the same parent", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  const manifest = '["a.js"]\nskip-if = [\n  "os == \'mac\'", # Bug 1\n]\n\n["b.js"]\nskip-if = [\n  "os == \'win\'", # Bug 2\n]\n\n["c.js"]\n';
  const base = await repo.commit({ "browser.toml": manifest, "x.js": "x\n" }, "base");
  // The skip-ifs removal (both skips), and a fix that removes a.js's skip itself.
  const removal = await repo.commit({ "browser.toml": '["a.js"]\n\n["b.js"]\n\n["c.js"]\n' }, "Bug 9 - Remove skip-if annotations, r=x.");
  await repo.git(["checkout", "-q", "--detach", base]);
  const fix = await repo.commit({ "browser.toml": manifest.replace(/skip-if = \[\n  "os == 'mac'", # Bug 1\n\]\n/, ""), "x.js": "fixed\n" }, "Bug 1 - Fix a, r=x.");
  const r = await subtract(repo.dir, removal, [fix]);
  assert.deepEqual(r.dropped, [{ file: "browser.toml", lines: ["skip-if = [", '  "os == \'mac\'", # Bug 1', "]"] }]);
  assert.equal((await git(repo.dir, ["rev-parse", `${r.sha}^`])).trim(), base, "on the same parent");
  assert.equal((await git(repo.dir, ["log", "-1", "--format=%s", r.sha!])).trim(), "Bug 9 - Remove skip-if annotations, r=x.");
  assert.equal(await git(repo.dir, ["show", `${r.sha}:browser.toml`]), '["a.js"]\nskip-if = [\n  "os == \'mac\'", # Bug 1\n]\n\n["b.js"]\n\n["c.js"]\n', "b.js's skip still goes");
  assert.deepEqual(await subtract(repo.dir, removal, []), { sha: removal, dropped: [] }, "nothing in common: itself");
  await repo.git(["checkout", "-q", "--detach", base]);
  const both = await repo.commit({ "browser.toml": '["a.js"]\n\n["b.js"]\n\n["c.js"]\n' }, "Bug 1 - Fix a and b, r=x.");
  assert.equal((await subtract(repo.dir, removal, [both])).sha, null, "nothing left");
});

test("check reports every pre-submit problem", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  await repo.commit({ "a.txt": "0\n" }, "base");
  await repo.git(["checkout", "-q", "-b", "work"]);
  const good = await repo.commit({ "a.txt": "1\n" }, `Bug 123 - Good, r=a.\n\n${D}9`);
  const noTrailer = await repo.commit({ "a.txt": "2\n" }, "Bug 999 - Private bug, r=a,#b.");
  const wip = await repo.commit({ "a.txt": "3\n" }, "WIP - not done");
  const debug = await repo.commit({ "a.txt": "3b\n" }, "Bug 123 - DEBUG - log more, r=a.");
  const placeholder = await repo.commit({ "a.txt": "4\n" }, "Bug XXXXXXX - Placeholder, r=a.");
  const badFormat = await repo.commit({ "a.txt": "5\n" }, "Bug 123 - No reviewer");
  const urls: string[] = [];
  const fakeFetch = (async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify({ bugs: [{ id: 123 }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const green = [{ push: "p1", complete: true, result: "green" }];
  const r = await check(repo.dir, "main", { fetch: fakeFetch, revisions: { [good]: 9, [noTrailer]: 10 }, tryPushes: green });
  assert.equal(r.ok, false);
  const got = r.failures.map((f) => [f.rule, f.sha]);
  assert.deepEqual(got, [
    ["missing-trailer", noTrailer],
    ["wip", wip],
    ["title-format", wip],
    ["wip", debug],
    ["placeholder", placeholder],
    ["title-format", placeholder],
    ["title-format", badFormat],
    ["bug-not-public", noTrailer],
  ]);
  assert.deepEqual(urls, ["https://bugzilla.mozilla.org/rest/bug?id=123,999&include_fields=id"]);

  await repo.git(["reset", "-q", "--hard", good]);
  const ok = await check(repo.dir, "main", { fetch: fakeFetch, revisions: { [good]: 9 }, tryPushes: green });
  assert.deepEqual(ok, { ok: true, failures: [] });
  const tryFailures = async (tryPushes?: { push: string; complete: boolean; result?: string }[]) =>
    (await check(repo.dir, "main", { fetch: fakeFetch, tryPushes })).failures.map((f) => [f.rule, f.message]);
  assert.deepEqual(await tryFailures(undefined), [["try", "no try push for this stack"]]);
  assert.deepEqual(await tryFailures([...green, { push: "p2", complete: false }, { push: "p3", complete: true, result: "failures" }]), [
    ["try", "try push p2 isn't complete"],
    ["try", "try push p3 isn't green (failures)"],
  ]);
  await repo.git(["checkout", "-q", "--detach"]);
  const detached = await check(repo.dir, "main", { fetch: fakeFetch, tryPushes: green });
  assert.deepEqual(detached.failures.map((f) => f.rule), ["detached-head"]);
});

test("CLI: one JSON document on stdout, error JSON with exit 2 on usage errors", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  const input = join(repo.dir, "order.json");
  writeFileSync(input, JSON.stringify({ patches: [{ id: "a", effort: 2 }, { id: "b", effort: 1 }], deps: [] }));
  const cli = join(import.meta.dirname, "stack.ts");
  const out = execFileSync(process.execPath, [cli, "order", input], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(out), { order: ["b", "a"], flippedSoftDeps: [], landable: [] });
  let failed: { status: number; stdout: string } | undefined;
  try {
    execFileSync(process.execPath, [cli, "deps"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (e) {
    failed = e as { status: number; stdout: string };
  }
  assert.equal(failed?.status, 2);
  assert.deepEqual(JSON.parse(failed!.stdout), { error: "--cwd is required" });
});

test("rewrite refuses an order that would lose the revision the branch's commit for it has since got", async (t) => {
  const { repo, A, B, C, E } = await fixture();
  t.after(() => repo.cleanup());
  // moz-phab submit gives C its revision after the factory read the branch.
  const submitted = await rewrite(repo.dir, { base: "main", order: [A, B, C, E], edits: { [C]: { revision: `${D.split(": ")[1]}303` } } });
  await assert.rejects(rewrite(repo.dir, { base: "main", order: [A, B, C, E], edits: { [B]: { bug: 999 } } }), /changed since the factory read it: .*D303/);
  assert.equal((await repo.git(["rev-parse", "work"])).trim(), submitted.head);
  // Carrying the revision over is fine.
  const r = await rewrite(repo.dir, { base: "main", order: [A, B, C, E], edits: { [C]: { revision: `${D.split(": ")[1]}303` } } });
  assert.equal(r.conflict, undefined);
});

test("base: central with a commit only autoland has, cherry-picked without a checkout; one central has since is left out", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  const central = await repo.commit({ "a.txt": lines(20) }, "central");
  const autoland = await repo.commit({ "a.txt": lines(20, { 2: "skip-if" }) }, "Bug 1 - add a skip-if");
  await repo.git(["checkout", "-q", "--detach", central]);
  const later = await repo.commit({ "b.txt": "b\n" }, "later central");
  const head = (await git(repo.dir, ["rev-parse", "HEAD"])).trim();
  const r = await makeBase(repo.dir, later, "r-base", [autoland]);
  assert.equal(r.shas.length, 1);
  assert.match(await git(repo.dir, ["show", "r-base:a.txt"]), /^skip-if$/m);
  assert.equal((await git(repo.dir, ["rev-parse", "r-base^"])).trim(), later);
  assert.equal((await git(repo.dir, ["rev-parse", "HEAD"])).trim(), head, "no checkout");
  const again = await makeBase(repo.dir, "r-base", "r-base2", [autoland]);
  assert.deepEqual(again.shas, []);
});

test("base: a commit central has since, with lines changed again after it, is left out rather than conflicting", async (t) => {
  const repo = await makeRepo();
  t.after(() => repo.cleanup());
  await repo.commit({ "a.txt": lines(20) }, "central");
  const autoland = await repo.commit({ "a.txt": lines(20, { 2: "threads" }) }, "Bug 1 - compress with threads");
  // Merged to central, then a patch on the same line.
  const later = await repo.commit({ "a.txt": lines(20, { 2: "in parallel" }) }, "Bug 2 - compress in parallel");
  const r = await makeBase(repo.dir, later, "r-base", [autoland]);
  assert.deepEqual([r.shas, r.head], [[], later]);
});
