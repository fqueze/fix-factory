import {
  assertClean,
  checkoutBranch,
  currentBranch,
  git,
  gitTry,
  leaveCherryPickInProgress,
  normalizedDiff,
  pick,
  readCommit,
  revList,
  revParse,
  title,
  type CommitObject,
} from "./git.ts";
import { editMessage, parseRevision, type MessageEdit } from "./message.ts";
import { patchId } from "./since.ts";
import { BRANCH_MOVED } from "../../state/flags.ts";

export interface Conflict {
  sha: string;
  files: string[];
}

interface ChainItem {
  commit: CommitObject;
  message?: string;
  diff?: string;
  current?: CommitObject; // the stack's commit of it now, picked first
  resolved?: CommitObject; // its conflict's earlier resolution
}

interface ChainResult {
  head: string;
  mapping: { sha: string; newSha: string; title: string }[]; // title: the new commit's
  empty: string[]; // original shas whose change was already there; left out of the chain
  conflict?: { index: number; files: string[] };
}

async function buildChain(cwd: string, start: string, items: ChainItem[]): Promise<ChainResult> {
  let head = start;
  const mapping: ChainResult["mapping"] = [];
  const empty: string[] = [];
  for (const [index, item] of items.entries()) {
    const r = await pick(cwd, head, item.commit, { message: item.message, diff: item.diff, ...(item.current ? { current: item.current } : {}), ...(item.resolved ? { resolved: item.resolved } : {}) });
    if (!r.ok) {
      return { head, mapping, empty, conflict: { index, files: r.files } };
    }
    if (r.empty) {
      empty.push(item.commit.sha);
      continue;
    }
    mapping.push({ sha: item.commit.sha, newSha: r.sha, title: title(item.message ?? item.commit.message) });
    head = r.sha;
  }
  return { head, mapping, empty };
}

async function branchExists(cwd: string, branch: string): Promise<boolean> {
  return (await gitTry(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
}

export interface AssembleResult {
  branch: string;
  head?: string; // the branch tip after the operation; absent when the branch doesn't exist
  commits: { sha: string; newSha: string; title: string }[]; // picked commits, in order
  skipped: string[]; // already in the branch (same sha)
  empty: string[]; // already in the branch under another sha, or landed: not picked
  conflict?: Conflict;
  conflictLeft?: boolean; // true: the cherry-pick is in progress in the worktree, HEAD on the branch
  remaining?: string[]; // commits after the conflicting one, not applied
}

// Creates `branch` at `base` (or extends it if it exists) by cherry-picking `shas` in order, and checks
// it out in `cwd`. On conflict, the branch is left untouched unless `leaveConflict`, in which case it
// gets the commits before the conflict and the conflicting cherry-pick is left in progress.
export async function assemble(cwd: string, opts: { branch: string; base?: string; shas: string[]; leaveConflict?: boolean }): Promise<AssembleResult> {
  await assertClean(cwd);
  const exists = await branchExists(cwd, opts.branch);
  if (!exists && !opts.base) {
    throw new Error(`branch ${opts.branch} doesn't exist; --base is needed to create it`);
  }
  const start = await revParse(cwd, exists ? opts.branch : opts.base!);
  const items: ChainItem[] = [];
  const skipped: string[] = [];
  for (const s of opts.shas) {
    const commit = await readCommit(cwd, s);
    if ((await gitTry(cwd, ["merge-base", "--is-ancestor", commit.sha, start])).code === 0) {
      skipped.push(commit.sha);
    } else {
      items.push({ commit });
    }
  }
  const chain = await buildChain(cwd, start, items);
  const result: AssembleResult = { branch: opts.branch, head: chain.head, commits: chain.mapping, skipped, empty: chain.empty };
  if (chain.conflict) {
    const sha = items[chain.conflict.index].commit.sha;
    result.remaining = items.slice(chain.conflict.index + 1).map((i) => i.commit.sha);
    if (opts.leaveConflict) {
      await checkoutBranch(cwd, opts.branch, chain.head);
      result.conflict = { sha, files: await leaveCherryPickInProgress(cwd, sha) };
      result.conflictLeft = true;
    } else {
      if (exists) result.head = start;
      else delete result.head;
      result.commits = [];
      result.empty = [];
      result.conflict = { sha, files: chain.conflict.files };
      result.conflictLeft = false;
    }
    return result;
  }
  await checkoutBranch(cwd, opts.branch, chain.head);
  return result;
}

export interface RewriteResult {
  branch: string;
  head: string;
  backup?: string; // ref pointing at the branch as it was before; absent when the branch wasn't touched
  shas: string[]; // new shas, in order (up to the conflict, if any)
  mapping: Record<string, string>; // old sha → new sha
  titles: Record<string, string>; // new sha → its title
  dropped: string[]; // commits of base..branch that weren't in the order
  empty: string[];
  diffChanged: string[]; // old shas whose diff (context included) changed
  changedRevisions: number[]; // D-numbers of those
  messageChangedRevisions: number[]; // D-numbers whose commit message changed
  parentChangedRevisions: number[]; // D-numbers whose parent revision changed (stale on Phabricator)
  conflict?: Conflict;
  conflictLeft?: boolean;
  remaining?: string[];
}

// The branch moved since `order` was read (moz-phab submit gave its commits their revisions): a commit it would drop
// whose change is still in the order, under a commit without that revision, means rebuilding would lose the revision.
async function refuseLosingRevisions(cwd: string, dropped: string[], items: ChainItem[]): Promise<void> {
  const withRevision: { sha: string; revision: number }[] = [];
  for (const sha of dropped) {
    const revision = parseRevision((await readCommit(cwd, sha)).message);
    if (revision !== undefined) withRevision.push({ sha, revision });
  }
  if (withRevision.length === 0) return;
  const lacking = new Map<string, string>();
  for (const i of items) {
    if (parseRevision(i.message ?? i.commit.message) === undefined) lacking.set(await patchId(cwd, i.commit.sha), i.commit.sha);
  }
  for (const d of withRevision) {
    const same = lacking.get(await patchId(cwd, d.sha));
    if (same) throw new Error(`${BRANCH_MOVED}: it has ${d.sha.slice(0, 12)} (D${d.revision}), which the order has as ${same.slice(0, 12)} without its revision`);
  }
}

// Rebuilds the branch checked out in `cwd` (or `branch`) on `base`, in `order`, applying `edits`
// (keyed by sha). Commits whose parent and message don't change keep their sha. A conflict is
// handled like assemble's; after resolving a left conflict and running `git cherry-pick --continue`,
// run rewrite again with the branch's commits plus `remaining`: the unchanged prefix is reused.
export async function rewrite(
  cwd: string,
  opts: { base: string; order: string[]; edits?: Record<string, MessageEdit>; branch?: string; leaveConflict?: boolean; landed?: string[]; keepBase?: boolean },
): Promise<RewriteResult> {
  await assertClean(cwd);
  const branch = opts.branch ?? (await currentBranch(cwd));
  if (!branch) {
    throw new Error(`HEAD is detached in ${cwd}; pass --branch`);
  }
  const oldHead = await revParse(cwd, branch);
  // keepBase: on the commit the branch forked from, not base's tip: a message edit doesn't rebase the stack.
  const base = opts.keepBase ? (await git(cwd, ["merge-base", opts.base, oldHead])).trim() : await revParse(cwd, opts.base);
  const before = await revList(cwd, [`${base}..${oldHead}`]);
  const edits = new Map<string, MessageEdit>();
  for (const [ref, edit] of Object.entries(opts.edits ?? {})) {
    edits.set(await revParse(cwd, ref), edit);
  }
  const items: ChainItem[] = [];
  for (const ref of opts.order) {
    const commit = await readCommit(cwd, ref);
    if (items.some((i) => i.commit.sha === commit.sha)) throw new Error(`${commit.sha} is listed twice in the order`);
    const edit = edits.get(commit.sha);
    // The stack's commit, or a resolution an earlier rebuild had: gone (pruned), the author's commit is picked.
    const read = (sha: string | undefined) => (sha ? readCommit(cwd, sha).catch(() => undefined) : Promise.resolve(undefined));
    const [current, resolved] = [await read(edit?.current), await read(edit?.resolved)];
    items.push({ commit, message: edit ? editMessage(commit.message, edit) : undefined, diff: edit?.diff, ...(current ? { current } : {}), ...(resolved ? { resolved } : {}) });
  }
  for (const sha of edits.keys()) {
    if (!items.some((i) => i.commit.sha === sha)) throw new Error(`edit for ${sha}, which isn't in the order`);
  }
  const dropped = before.filter((sha) => !items.some((i) => i.commit.sha === sha));
  await refuseLosingRevisions(cwd, dropped, items);
  // A landed commit whose revision base got since that commit forked from it is there, as it landed (Lando may have
  // reformatted it): left out like an empty one, rather than picked again, which could conflict.
  const landedThere: string[] = [];
  const landed = await Promise.all((opts.landed ?? []).map((ref) => revParse(cwd, ref)));
  for (const i of items.filter((x) => landed.includes(x.commit.sha))) {
    const revision = parseRevision(i.commit.message);
    if (revision === undefined) continue;
    const fork = (await git(cwd, ["merge-base", i.commit.sha, base])).trim();
    const log = await git(cwd, ["log", "--format=%B", `${fork}..${base}`]);
    if ([...log.matchAll(/^Differential Revision: \S+\/D(\d+)\s*$/gm)].some((m) => Number(m[1]) === revision)) landedThere.push(i.commit.sha);
  }
  items.splice(0, items.length, ...items.filter((x) => !landedThere.includes(x.commit.sha)));
  const chain = await buildChain(cwd, base, items);
  chain.empty.unshift(...landedThere);
  if (chain.conflict && opts.leaveConflict && items[chain.conflict.index].diff) {
    throw new Error(
      `${items[chain.conflict.index].commit.sha} conflicts and has a diff edit, which a cherry-pick left in progress can't carry; rewrite without --leave-conflict or without that edit`,
    );
  }
  if (chain.conflict && !opts.leaveConflict) {
    return {
      branch,
      head: oldHead,
      shas: [],
      mapping: {},
      titles: {},
      dropped,
      empty: [],
      diffChanged: [],
      changedRevisions: [],
      messageChangedRevisions: [],
      parentChangedRevisions: [],
      conflict: { sha: items[chain.conflict.index].commit.sha, files: chain.conflict.files },
      conflictLeft: false,
      remaining: items.slice(chain.conflict.index + 1).map((i) => i.commit.sha),
    };
  }

  let backup: string | undefined;
  if (chain.head !== oldHead) {
    backup = `refs/fix-factory/backup/${branch}/${Date.now()}`;
    await git(cwd, ["update-ref", backup, oldHead]);
  }
  const result: RewriteResult = {
    branch,
    head: chain.head,
    ...(backup ? { backup } : {}),
    shas: chain.mapping.map((m) => m.newSha),
    mapping: Object.fromEntries(chain.mapping.map((m) => [m.sha, m.newSha])),
    titles: Object.fromEntries(chain.mapping.map((m) => [m.newSha, m.title])),
    dropped,
    empty: chain.empty,
    diffChanged: [],
    changedRevisions: [],
    messageChangedRevisions: [],
    parentChangedRevisions: [],
  };
  const revisionOf = async (sha: string) => (before.includes(sha) ? parseRevision((await readCommit(cwd, sha)).message) : undefined);
  let previousRevision: number | undefined;
  for (const m of chain.mapping) {
    const item = items.find((i) => i.commit.sha === m.sha)!;
    const revision = parseRevision(item.commit.message);
    if (revision !== undefined && (await revisionOf(item.commit.parents[0])) !== previousRevision) {
      result.parentChangedRevisions.push(revision);
    }
    previousRevision = revision;
    if (m.sha === m.newSha) continue;
    if ((await normalizedDiff(cwd, m.sha)) !== (await normalizedDiff(cwd, m.newSha))) {
      result.diffChanged.push(m.sha);
      if (revision !== undefined) result.changedRevisions.push(revision);
    }
    if (item.message !== undefined && item.message !== item.commit.message && revision !== undefined) {
      result.messageChangedRevisions.push(revision);
    }
  }

  if (chain.conflict) {
    const item = items[chain.conflict.index];
    result.remaining = items.slice(chain.conflict.index + 1).map((i) => i.commit.sha);
    await checkoutBranch(cwd, branch, chain.head);
    result.conflict = { sha: item.commit.sha, files: await leaveCherryPickInProgress(cwd, item.commit.sha, item.message) };
    result.conflictLeft = true;
    return result;
  }
  await checkoutBranch(cwd, branch, chain.head);
  return result;
}
