import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitAnswers } from "./git-answers.ts";
import { reviewPages, type ReviewApi } from "./review-pages.ts";

// md-viewer's API, counting what it is asked to read and build.
function fakeApi() {
  const calls = { read: [] as string[][], versions: 0 };
  const api: ReviewApi = {
    findStackRepository: (dir) => ({ root: dir, kind: "git" }),
    openStack: async (found) => ({ root: found.root, list: async () => [{ sha: "a".repeat(40), label: "aaaa" }, { sha: "b".repeat(40), label: "bbbb" }] }),
    readStack: async (_stack, commits) => {
      calls.read.push(commits.map((c) => c.sha[0]));
      return commits.map((c) => ({ ...c, source: `source of ${c.sha[0]}` }));
    },
    readFileVersions: async (_stack, patches) => {
      calls.versions++;
      return patches.map(() => ({}));
    },
    commitSummary: (p) => ({ sha: p.sha }),
    assetText: async (name) => name,
  };
  return { api, calls };
}

describe("reviewPages", () => {
  it("sums up a stack's commits from their sources, each read once", async () => {
    const { api, calls } = fakeApi();
    const pages = reviewPages(api, "rev");
    const stack = () => pages.stack({ dir: "/repo", range: "x..y" });
    assert.deepEqual(await stack(), { where: "/repo", commits: [{ sha: "a".repeat(40) }, { sha: "b".repeat(40) }], shas: ["a".repeat(40), "b".repeat(40)] });
    await stack();
    assert.deepEqual(calls.read, [["a", "b"]], "a sha's source is read once");
  });

  it("reads a commit's source and its files' versions once", async () => {
    const { api, calls } = fakeApi();
    const pages = reviewPages(api, "rev");
    const commit = () => pages.commit({ dir: "/repo", sha: "a".repeat(40) });
    assert.deepEqual(await commit(), { sha: "a".repeat(40), label: "a".repeat(12), source: "source of a", versions: {} });
    await commit();
    assert.deepEqual([calls.read, calls.versions], [[["a"]], 1]);
  });

  it("keeps sources and versions on disk, for the next server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "review-pages-"));
    try {
      const first = fakeApi();
      await reviewPages(first.api, "rev", new GitAnswers(dir)).prepare({ dir: "/repo", range: "x..y" });
      assert.deepEqual([first.calls.read, first.calls.versions], [[["a", "b"]], 1], "read ahead at once");
      const next = fakeApi();
      const pages = reviewPages(next.api, "rev", new GitAnswers(dir));
      await pages.stack({ dir: "/repo", range: "x..y" });
      assert.deepEqual(await pages.commit({ dir: "/repo", sha: "b".repeat(40) }), { sha: "b".repeat(40), label: "b".repeat(12), source: "source of b", versions: {} });
      assert.deepEqual([next.calls.read, next.calls.versions], [[], 0]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
