import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyDiffToTree, git, gitTry, mergeTree, readCommit } from "./git.ts";

export interface InterdiffResult {
  diff: string; // unified diff from the old version of the patch to the new one
  // "same-parent": both had the same parent; "old-rebased": old was rebased onto new's parent;
  // "new-rebased": the reverse; "conflicts-resolved": old rebased onto new's parent, its side winning each conflict;
  // "context-changed": old rebased onto new's parent, which a three-way merge does but its diff doesn't apply to as it
  // is (a line of its context changed): Lando, applying what Phabricator has, would fail.
  method: "same-parent" | "old-rebased" | "new-rebased" | "conflicts-resolved" | "context-changed";
}

// git diff --no-index of two texts, shown as a diff of the file `name`.
async function textDiff(a: string, b: string, name: string, args: string[] = []): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "interdiff-"));
  try {
    writeFileSync(join(dir, "a"), a);
    writeFileSync(join(dir, "b"), b);
    const r = await gitTry(dir, ["diff", "--no-index", "--no-color", "--no-ext-diff", ...args, "a", "b"]);
    if (r.stdout === "") return "";
    return `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n${r.stdout.slice(r.stdout.indexOf("\n@@") + 1)}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Its commit message, when it changed, first, as a file COMMIT_MSG: resubmitting sends it too. Without the Differential
// Revision line, which only one of them may have.
async function messageDiff(oldMessage: string, newMessage: string): Promise<string> {
  const bare = (m: string) => m.replace(/^Differential Revision: \S+\n?/m, "").trimEnd() + "\n";
  return bare(oldMessage) === bare(newMessage) ? "" : textDiff(bare(oldMessage), bare(newMessage), "COMMIT_MSG");
}

// What a version of the patch does to a file: the lines it adds (their numbers in its result), the texts it removes.
async function patchLines(cwd: string, c: Awaited<ReturnType<typeof readCommit>>, file: string): Promise<{ added: Set<number>; removed: Set<string> }> {
  const added = new Set<number>();
  const removed = new Set<string>();
  let n = 0;
  for (const line of (await git(cwd, ["diff", "--no-color", "--no-ext-diff", "-U0", c.parents[0], c.sha, "--", file])).split("\n")) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
    if (h) n = Number(h[1]);
    else if (n && line.startsWith("+")) added.add(n++);
    // A blank line it removes would make any other the patch's.
    else if (n && line.startsWith("-") && line.slice(1).trim()) removed.add(line.slice(1));
  }
  return { added, removed };
}

// A conflicted file, as Phabricator shows it: its old version against its new one, each changed line not the patch's
// (neither version adds it, nor removes it) marked with a leading ~, as changed only by the base; hunks of nothing
// else left out.
async function conflictedFile(cwd: string, oldC: Awaited<ReturnType<typeof readCommit>>, newC: Awaited<ReturnType<typeof readCommit>>, file: string): Promise<string> {
  const [oldP, newP] = [await patchLines(cwd, oldC, file), await patchLines(cwd, newC, file)];
  const text = await git(cwd, ["diff", "--no-color", "--no-ext-diff", "-w", oldC.sha, newC.sha, "--", file]);
  const start = text.search(/^@@/m);
  if (start < 0) return text;
  const hunks: string[] = [];
  for (const hunk of text.slice(start).split(/^(?=@@)/m)) {
    const [header, ...lines] = hunk.replace(/\n$/, "").split("\n");
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(header)!;
    let [o, n] = [Number(m[1]), Number(m[2])];
    let own = false;
    const out = lines.map((l) => {
      if (l.startsWith("+")) {
        const mine = newP.added.has(n++) || oldP.removed.has(l.slice(1));
        own ||= mine;
        return mine ? l : `~${l}`;
      }
      if (l.startsWith("-")) {
        const mine = oldP.added.has(o++) || newP.removed.has(l.slice(1));
        own ||= mine;
        return mine ? l : `~${l}`;
      }
      if (!l.startsWith("\\")) [o, n] = [o + 1, n + 1];
      return l;
    });
    if (own) hunks.push([header, ...out].join("\n") + "\n");
  }
  return hunks.length ? text.slice(0, start) + hunks.join("") : "";
}

// The base's own changes to a file next to (within 3 lines of) what the old version changes there: its hunks, every
// changed line marked ~, under the file's header.
// lines: the new base's line ranges of those hunks' changes.
async function baseChangesNear(cwd: string, oldC: Awaited<ReturnType<typeof readCommit>>, newC: Awaited<ReturnType<typeof readCommit>>, file: string): Promise<{ text: string; lines: (readonly [number, number])[] }> {
  const ranges = (text: string) => [...text.matchAll(/^@@ -(\d+)(?:,(\d+))? /gm)].map((m) => [Number(m[1]), Number(m[1]) + Number(m[2] ?? "1")] as const);
  const mine = ranges(await git(cwd, ["diff", "--no-color", "--no-ext-diff", "-U0", oldC.parents[0], oldC.sha, "--", file]));
  const text = await git(cwd, ["diff", "--no-color", "--no-ext-diff", "-U1", oldC.parents[0], newC.parents[0], "--", file]);
  const start = text.search(/^@@/m);
  if (start < 0) return { text: "", lines: [] };
  const near = text
    .slice(start)
    .split(/^(?=@@)/m)
    .filter((h) => ranges(h).some(([a, b]) => mine.some(([c, d]) => a <= d + 3 && c <= b + 3)));
  const lines = near.flatMap((h) => [...h.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? /gm)].map((m) => [Number(m[1]), Number(m[1]) + Number(m[2] ?? "1")] as const));
  const hunks = near.map((h) => h.replace(/^([+-])/gm, "~$1"));
  return { text: hunks.length ? `--- a/${file}\n+++ b/${file}\n${hunks.join("")}` : "", lines };
}

// What changed in a patch between two versions, ignoring what the base contributed.
// asSent: the old version is what Phabricator has, which Lando applies as it is.
export async function interdiff(cwd: string, oldRef: string, newRef: string, opts: { asSent?: boolean } = {}): Promise<InterdiffResult> {
  const [oldC, newC] = [await readCommit(cwd, oldRef), await readCommit(cwd, newRef)];
  const r = await codeInterdiff(cwd, oldC, newC, opts.asSent ?? false);
  return { ...r, diff: (await messageDiff(oldC.message, newC.message)) + r.diff };
}

async function codeInterdiff(cwd: string, oldC: Awaited<ReturnType<typeof readCommit>>, newC: Awaited<ReturnType<typeof readCommit>>, asSent: boolean): Promise<InterdiffResult> {
  const diff = (a: string, b: string) => git(cwd, ["diff", "--no-color", "--no-ext-diff", a, b]);
  if (oldC.parents[0] === newC.parents[0]) {
    return { diff: await diff(oldC.sha, newC.sha), method: "same-parent" };
  }
  const oldOnNew = await mergeTree(cwd, oldC.parents[0], newC.parents[0], oldC.sha);
  if (oldOnNew.ok) {
    const code = await diff(oldOnNew.tree, newC.tree);
    if (!asSent) return { diff: code, method: "old-rebased" };
    // Applied as it is, or already there (the new version on top of the old one).
    const oldDiff = await git(cwd, ["diff", "--no-color", "--no-ext-diff", "--binary", oldC.parents[0], oldC.sha]);
    const tries = (flags: string[]) => applyDiffToTree(cwd, newC.parents[0], oldDiff, flags).then(() => true, () => false);
    const applies = (await tries([])) || (await tries(["-R"]));
    if (applies) return { diff: code, method: "old-rebased" };
    return { diff: `# the old version's diff no longer applies as it is to the new base (lines of its context changed there): Lando would fail to apply what Phabricator has\n${code}`, method: "context-changed" };
  }
  const newOnOld = await mergeTree(cwd, newC.parents[0], oldC.parents[0], newC.sha);
  if (newOnOld.ok) {
    return { diff: await diff(oldC.tree, newOnOld.tree), method: "new-rebased" };
  }
  // Today's base conflicting with the old version. The files that merged: the old version applied onto the new base
  // against the new one. Those that conflicted: as Phabricator shows them, what changed only with the base marked.
  const forced = (await git(cwd, ["merge-tree", "--write-tree", "--no-messages", "-X", "theirs", `--merge-base=${oldC.parents[0]}`, newC.parents[0], oldC.sha])).split("\n")[0].trim();
  const merged = await git(cwd, ["diff", "--no-color", "--no-ext-diff", forced, newC.tree, "--", ".", ...oldOnNew.files.map((f) => `:(exclude,literal)${f}`)]);
  // The base's commits that changed those files: where its lines changed under it (a call it edits given an argument).
  const by = (await git(cwd, ["log", "--no-merges", "--format=%h %s", `${oldC.parents[0]}..${newC.parents[0]}`, "--", ...oldOnNew.files])).trim().split("\n").filter(Boolean);
  const changedBy = by.length ? ` by ${by.slice(0, 3).join("; ")}${by.length > 3 ? ` and ${by.length - 3} more` : ""}` : "";
  let conflicted = "";
  for (const f of oldOnNew.files) conflicted += await conflictedFile(cwd, oldC, newC, f);
  // Only lines next to its change changed on the base (both added a line at one place, say): the same change, which
  // Phabricator's diff can't apply to anymore. What the base changed there, pale (~), and by which commits.
  if (!conflicted.trim() && !merged.trim()) {
    let near = "";
    const nearBy = new Set<string>();
    for (const f of oldOnNew.files) {
      const n = await baseChangesNear(cwd, oldC, newC, f);
      near += n.text;
      // The commits that made those lines what they are.
      for (const [a, b] of n.lines) {
        const log = await git(cwd, ["log", "--no-merges", "--no-patch", "--format=%h %s", `-L${a},${Math.max(a, b - 1)}:${f}`, `${oldC.parents[0]}..${newC.parents[0]}`]);
        for (const l of log.split("\n").filter((x) => /^[0-9a-f]{7,} /.test(x))) nearBy.add(l);
      }
    }
    const by2 = nearBy.size ? ` by ${[...nearBy].slice(0, 3).join("; ")}` : changedBy;
    // Only what Phabricator has is applied as it is: another old version is just the same change.
    const why = asSent ? `, so the old version's diff no longer applies: Lando would fail to apply what Phabricator has` : `: the patch itself didn't change`;
    return { diff: `# the same change, but the new base changed lines next to it${by2}${why}\n${near}`, method: "context-changed" };
  }
  return { diff: `# ${oldOnNew.files.join(", ")} conflicted with the new base, changed there${changedBy}: the old version against the new one, ignoring whitespace; a line starting with ~ changed only with the base, and a line the patch changes that the base changed too shows both changes\n${conflicted}${merged}`, method: "conflicts-resolved" };
}
