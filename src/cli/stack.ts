// stack.ts: every git operation on a patch stack. Never interactive rebase, never `git push`, never
// a detached HEAD at the end; always `git -C <cwd>`. Cherry-picks are computed in memory (git
// merge-tree + commit-tree, see stack/git.ts); worktrees are only updated with the final result.
//
// node src/cli/stack.ts <subcommand> --cwd <stack worktree> ...  (--cwd is required by the git subcommands)
//
// import <revset>
//   → ImportedCommit[] (oldest first): {sha, title, bug: number | null, reviewers: string[],
//     revision?: number, files: string[], insertions, deletions, testOnly}. testOnly heuristic: see
//     isTestFile in stack/message.ts.
// assemble --branch <name> [--base <ref>] [--leave-conflict] <sha...>
//   Creates the branch at base (or extends it), cherry-picks the shas in order, checks it out.
//   → {branch, head, commits: [{sha, newSha}], skipped, empty, conflict?: {sha, files},
//      conflictLeft?, remaining?}. Without --leave-conflict a conflict leaves the branch untouched.
// deps --base <ref>
//   → Dep[] (source "textual") for base..HEAD; patch ids are the commit shas.
// order <input.json | -> [--cwd <repo> --base <ref>]
//   input: {patches: [{id, effort?, value?, testOnly?, accepted?, commentsAddressed?, landed?}],
//           deps: Dep[], previous?: PatchId[]}
//   → {order: PatchId[], flippedSoftDeps: Dep[], landable: PatchId[], metDeps?}. Rules in stack/order.ts. With --base:
//   a hard dep on a commit outside the stack (its sha in the text) that base has is met, listed in metDeps.
// rewrite --base <ref> --order <sha>[,<sha>...] [<sha>...] [--edits <edits.json>] [--branch <name>] [--leave-conflict] [--fetch]
//         [--landed <sha>[,<sha>...]]
//   --fetch: a remote-tracking base (origin/main) is fetched first.
//   --keep-base: rebuilt on the commit the branch forked from base, not on base's tip (message edits).
//   --landed: commits that landed; one whose revision base got since the branch was built is left out, in `empty`.
//   edits: {"<sha>": {bug?: number, message?: string, diff?: string}}
//   → {branch, head, backup?, shas, mapping: {old: new}, dropped, empty, diffChanged: [old sha],
//      changedRevisions, messageChangedRevisions, parentChangedRevisions: number[], conflict?,
//      conflictLeft?, remaining?}. Changes already there (landed, or in the stack under another sha)
//      make no commit and are listed in `empty`.
// interdiff <old-sha> <new-sha> [--as-sent]
//   --as-sent: old is what Phabricator has; a rebase whose old diff no longer applies as it is is a change (Lando would fail).
//   → {diff, method: "same-parent" | "old-rebased" | "new-rebased" | "conflicts-resolved"}
// patch-id <sha>
//   → {patchId}: git patch-id --stable of that commit (its code, whatever its message).
// since <input.json>
//   input: {old: [sha...] (an earlier push's commits), patches: [{id, title, shas: [current, earlier...]}]}
//   → {changes: [{patch, status: "same" | "changed" | "new", old?, new, interdiff?}], removed: [{sha, title}]}:
//     each patch matched with the earlier commit by patch-id, else title; changed ones with their interdiff.
// base --onto <ref> --branch <name> <sha...>
//   → {branch, onto, shas, head}: <ref> with those commits cherry-picked (git merge-tree, no checkout), as branch <name>;
//     one <ref> has already is left out. A commit that doesn't apply fails.
// only-on --base <ref> --onto <ref> <sha...>
//   → {shas: [full sha]}: those of the commits that --onto has and --base doesn't (one landed on autoland only), each
//     after those it's built on; a sha the repository doesn't know is left out.
// touching --base <ref> --onto <ref> [--revisions <n,n…>] <sha...>
//   → {shas: [full sha]}: the commits --onto has and --base doesn't (landed on autoland only) that change files those
//     commits change and --onto has otherwise than --base (not a commit and its backout), oldest first, but those of the
//     revisions given (the request's own); --onto fetched first.
// subtract <sha> <other-sha...>
//   → {sha: string | null, dropped: [{file, lines}]}: the commit, on the same parent with the same message, without each
//     hunk that only removes lines another of those commits removes too (null: nothing left; itself when none).
// check --base <ref> --try <pushes.json> [--revisions <sha-to-D-number.json>] [--bugzilla-url <url>]
//   pushes: [{push, complete, result}] for the stack; fails unless non-empty, all complete and "green".
//   → {ok, failures: [{rule, message, sha?, title?}]}. Reads Bugzilla anonymously, never writes.
// summary <input.json | ->
//   input: {folder?, patches: [{id, title, bug, revision?, effort?, value?, repro?}], order?}
//   → {markdown, metaComment}

import { readFileSync } from "node:fs";
import { UsageError, runCli, type Subcommand } from "../lib/cli.ts";
import { exec } from "../lib/exec.ts";
import type { Dep } from "../types.ts";
import { assemble, rewrite } from "./stack/build.ts";
import { fetchRemoteBase } from "./worktree.ts";
import { check } from "./stack/check.ts";
import { detectDeps } from "./stack/deps.ts";
import { importStack } from "./stack/import.ts";
import { interdiff } from "./stack/interdiff.ts";
import { orderPatches, type OrderInput } from "./stack/order.ts";
import { patchId, since, type SinceInput } from "./stack/since.ts";
import { subtract } from "./stack/subtract.ts";
import { makeBase } from "./stack/base.ts";
import { summary, type SummaryInput } from "./stack/summary.ts";

export { assemble, rewrite } from "./stack/build.ts";
export { check } from "./stack/check.ts";
export { detectDeps } from "./stack/deps.ts";
export { importStack } from "./stack/import.ts";
export { interdiff } from "./stack/interdiff.ts";
export { orderPatches } from "./stack/order.ts";
export { since } from "./stack/since.ts";
export { summary } from "./stack/summary.ts";

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path === "-" ? 0 : path, "utf8")) as T;
}

function str(values: Record<string, unknown>, name: string): string {
  const v = values[name];
  if (typeof v !== "string" || !v) throw new UsageError(`--${name} is required`);
  return v;
}

const cwdOf = (values: Record<string, unknown>) => str(values, "cwd");

function onePositional(positionals: string[], what: string): string {
  if (positionals.length !== 1) throw new UsageError(`expected ${what}`);
  return positionals[0];
}

const subcommands: Record<string, Subcommand> = {
  import: async (pos, values) => importStack(cwdOf(values), onePositional(pos, "a revset")),
  assemble: async (pos, values) => {
    if (pos.length === 0) throw new UsageError("expected commits to cherry-pick");
    return assemble(cwdOf(values), {
      branch: str(values, "branch"),
      base: typeof values.base === "string" ? values.base : undefined,
      shas: pos,
      leaveConflict: !!values["leave-conflict"],
    });
  },
  deps: async (_pos, values) => detectDeps(cwdOf(values), str(values, "base")),
  order: async (pos, values) => {
    const input = readJson<OrderInput>(onePositional(pos, "an input file"));
    if (typeof values.base !== "string") return orderPatches(input);
    // A hard dep on a commit outside the stack (free text naming its sha) is met once the base has that commit.
    const ids = new Set(input.patches.map((p) => p.id));
    const metDeps: Dep[] = [];
    for (const d of input.deps.filter((d) => d.kind === "hard" && !ids.has(d.needs))) {
      for (const sha of d.needs.match(/\b[0-9a-f]{7,40}\b/g) ?? []) {
        if ((await exec(["git", "merge-base", "--is-ancestor", sha, values.base], { cwd: cwdOf(values) })).code === 0) {
          metDeps.push(d);
          break;
        }
      }
    }
    return { ...orderPatches({ ...input, deps: input.deps.filter((d) => !metDeps.includes(d)) }), metDeps };
  },
  rewrite: async (pos, values) => {
    const order = [...str(values, "order").split(","), ...pos].filter(Boolean);
    if (values.fetch) await fetchRemoteBase(cwdOf(values), str(values, "base"));
    return rewrite(cwdOf(values), {
      base: str(values, "base"),
      order,
      edits: typeof values.edits === "string" ? readJson(values.edits) : undefined,
      branch: typeof values.branch === "string" ? values.branch : undefined,
      leaveConflict: !!values["leave-conflict"],
      landed: typeof values.landed === "string" ? values.landed.split(",").filter(Boolean) : undefined,
      keepBase: !!values["keep-base"],
    });
  },
  interdiff: async (pos, values) => {
    if (pos.length !== 2) throw new UsageError("expected <old-sha> <new-sha>");
    return interdiff(cwdOf(values), pos[0], pos[1], { asSent: !!values["as-sent"] });
  },
  "patch-id": async (pos, values) => ({ patchId: await patchId(cwdOf(values), onePositional(pos, "a commit")) }),
  since: async (pos, values) => since(cwdOf(values), readJson<SinceInput>(onePositional(pos, "an input file"))),
  base: async (pos, values) => {
    if (typeof values.onto !== "string" || typeof values.branch !== "string" || pos.length < 1) throw new UsageError("expected --onto <ref> --branch <name> <sha...>");
    return makeBase(cwdOf(values), values.onto, values.branch, pos);
  },
  "only-on": async (pos, values) => {
    if (typeof values.base !== "string" || typeof values.onto !== "string" || pos.length < 1) throw new UsageError("expected --base <ref> --onto <ref> <sha...>");
    const cwd = cwdOf(values);
    const has = async (sha: string, ref: string) => (await exec(["git", "merge-base", "--is-ancestor", sha, ref], { cwd })).code === 0;
    const shas: string[] = [];
    for (const sha of pos) {
      const full = await exec(["git", "rev-parse", "--verify", "--quiet", `${sha}^{commit}`], { cwd });
      if (full.code !== 0) continue;
      const id = full.stdout.trim();
      if (!shas.includes(id) && (await has(id, values.onto)) && !(await has(id, values.base))) shas.push(id);
    }
    // Each after those it's built on: the order they cherry-pick in.
    const ordered: string[] = [];
    for (const sha of shas) {
      let at = ordered.length;
      for (let i = 0; i < ordered.length; i++) if (await has(sha, ordered[i])) at = Math.min(at, i);
      ordered.splice(at, 0, sha);
    }
    return { shas: ordered };
  },
  touching: async (pos, values) => {
    if (typeof values.base !== "string" || typeof values.onto !== "string" || pos.length < 1) throw new UsageError("expected --base <ref> --onto <ref> [--revisions <n,n…>] <sha...>");
    const cwd = cwdOf(values);
    await fetchRemoteBase(cwd, values.onto);
    const files = new Set<string>();
    for (const sha of pos) for (const f of (await exec(["git", "diff-tree", "--no-commit-id", "--name-only", "-r", "--no-renames", sha], { cwd })).stdout.split("\n")) if (f) files.add(f);
    // Those autoland left as central has them (a commit and its backout): nothing there to build on.
    const changed = (await exec(["git", "diff", "--name-only", "--no-renames", `${values.base}...${values.onto}`, "--", ...files], { cwd })).stdout.split("\n").filter(Boolean);
    if (!changed.length) return { shas: [] };
    const own = new Set(typeof values.revisions === "string" ? values.revisions.split(",").filter(Boolean) : []);
    const log = (await exec(["git", "log", "--reverse", "--format=%H%x00%B%x01", `${values.base}..${values.onto}`, "--", ...changed], { cwd })).stdout;
    const shas = log
      .split("\x01")
      .map((c) => c.trim().split("\0"))
      .filter(([sha, body]) => sha && !own.has(/Differential Revision: \S*\/D(\d+)/.exec(body ?? "")?.[1] ?? ""))
      .map(([sha]) => sha);
    return { shas };
  },
  subtract: async (pos, values) => {
    if (pos.length < 1) throw new UsageError("expected <sha> <other-sha...>");
    return subtract(cwdOf(values), pos[0], pos.slice(1));
  },
  check: async (_pos, values) =>
    check(cwdOf(values), str(values, "base"), {
      revisions: typeof values.revisions === "string" ? readJson(values.revisions) : undefined,
      tryPushes: typeof values.try === "string" ? readJson(values.try) : undefined,
      bugzillaUrl: typeof values["bugzilla-url"] === "string" ? values["bugzilla-url"] : undefined,
    }),
  summary: async (pos) => summary(readJson<SummaryInput>(onePositional(pos, "an input file"))),
};

if (import.meta.main) {
  await runCli(subcommands, {
    cwd: { type: "string" },
    branch: { type: "string" },
    base: { type: "string" },
    onto: { type: "string" },
    order: { type: "string" },
    edits: { type: "string" },
    revisions: { type: "string" },
    try: { type: "string" },
    "bugzilla-url": { type: "string" },
    "leave-conflict": { type: "boolean" },
    "as-sent": { type: "boolean" },
    fetch: { type: "boolean" },
    "keep-base": { type: "boolean" },
    landed: { type: "string" },
  });
}
