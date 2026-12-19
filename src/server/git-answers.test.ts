import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { GitAnswers, namesShasOnly, type Question } from "./git-answers.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);

describe("GitAnswers", () => {
  it("answers what a build asks without blocking, round after round, then from disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "git-answers-"));
    try {
      const asked = { sync: [] as string[], async: [] as string[] };
      const q = (key: string, answer: string): Question => ({
        key,
        kept: true,
        sync: () => (asked.sync.push(key), answer),
        async: async () => (asked.async.push(key), answer),
      });
      const answers = new GitAnswers(dir);
      // The second question depends on the first's answer.
      const build = (a: GitAnswers) => {
        const first = a.ask(q("first", "second"));
        return first === undefined ? undefined : `${first}:${a.ask(q(first, "done"))}`;
      };
      assert.equal(await answers.ready(() => build(answers)), "second:done");
      assert.deepEqual(asked, { sync: [], async: ["first", "second"] });
      assert.equal(build(new GitAnswers(dir)), "second:done", "kept on disk");
      assert.deepEqual(asked.sync, []);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("asks a question outside a build at once, and keeps no failure on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "git-answers-"));
    try {
      let n = 0;
      const failing: Question = { key: "x", kept: true, sync: () => (n++, undefined), async: async () => undefined };
      assert.equal(new GitAnswers(dir).ask(failing), undefined);
      assert.equal(new GitAnswers(dir).ask(failing), undefined);
      assert.equal(n, 2);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("namesShasOnly", () => {
  it("is true of arguments naming commits by full sha only", () => {
    assert.equal(namesShasOnly(["diff", "-U0", "--no-color", A, B, "--", "a/b.js"]), true);
    assert.equal(namesShasOnly(["diff", "--name-only", `${A}^`, A]), true);
    assert.equal(namesShasOnly(["show", `${A}:dir/file.js`]), true);
    assert.equal(namesShasOnly(["log", "-1", "--format=%B", "HEAD"]), false);
    assert.equal(namesShasOnly(["log", "-1", "--format=%B", A.slice(0, 12)]), false);
  });
});
