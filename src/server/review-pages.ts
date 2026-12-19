// What the review pages show, read with md-viewer's API (its lib/api.js, next to the stack-viewer the factory runs):
// the stack's commits, summed up from their sources, and each commit's source and files' versions when its page asks.
// The page renders them in the browser with md-viewer's own renderers (src/view/html/review.ts, served by
// review-lib.ts).
//
// What a sha names never changes, so its source and its files' versions are kept, up to a bound.
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

interface Patch {
  sha: string;
  label: string;
  source: string;
}

interface Stack {
  root: string;
  list(revset: string): Promise<{ sha: string; label: string }[]>;
}

// md-viewer's lib/api.js, as far as the factory uses it.
export interface ReviewApi {
  findStackRepository(dir: string): { root: string; kind: string } | null;
  openStack(found: { root: string; kind: string }): Promise<Stack>;
  readStack(stack: Stack, commits: { sha: string; label: string }[]): Promise<Patch[]>;
  readFileVersions(stack: Stack, patches: Patch[]): Promise<Record<string, unknown>[]>;
  commitSummary(patch: Patch): unknown;
  assetText(name: string): Promise<string>;
}

// The API next to the stack-viewer a command runs (tools/bin/stack-viewer links md-viewer-at/<rev>/stack-viewer.js),
// with a name for its version that changes with it and its directory; none for a command that isn't one file, or a
// viewer without it.
const apis = new Map<string, Promise<{ api: ReviewApi; rev: string; dir: string } | undefined>>();

export function reviewApi(command: string[]): Promise<{ api: ReviewApi; rev: string; dir: string } | undefined> {
  if (command.length !== 1 || !existsSync(command[0])) return Promise.resolve(undefined);
  const dir = dirname(realpathSync(command[0]));
  const file = join(dir, "lib", "api.js");
  if (!apis.has(file)) {
    const rev = createHash("sha256").update(`${dir}:${basename(dir)}`).digest("hex").slice(0, 12);
    apis.set(file, existsSync(file) ? import(pathToFileURL(file).href).then((api: ReviewApi) => ({ api, rev, dir })) : Promise.resolve(undefined));
  }
  return apis.get(file)!;
}

// A map that forgets its oldest entries past `max`.
function bounded<V>(max: number) {
  const map = new Map<string, V>();
  return {
    get: (k: string) => map.get(k),
    has: (k: string) => map.has(k),
    set(k: string, v: V) {
      map.delete(k);
      map.set(k, v);
      while (map.size > max) map.delete(map.keys().next().value!);
    },
  };
}

export function reviewPages(api: ReviewApi) {
  const sources = bounded<Patch>(2000);
  const versions = bounded<Record<string, unknown>>(300);
  const stacks = new Map<string, Promise<Stack>>();

  function stackIn(dir: string): Promise<Stack> {
    if (!stacks.has(dir)) {
      const found = api.findStackRepository(dir);
      if (!found) return Promise.reject(new Error(`${dir} is not in a git repository`));
      const opened = api.openStack(found);
      // A worktree removed since: opened again next time.
      opened.catch(() => stacks.delete(dir));
      stacks.set(dir, opened);
    }
    return stacks.get(dir)!;
  }

  async function read(stack: Stack, commits: { sha: string; label: string }[]): Promise<Patch[]> {
    const missing = commits.filter((c) => !sources.has(c.sha));
    if (missing.length) for (const p of await api.readStack(stack, missing)) sources.set(p.sha, p);
    return commits.map((c) => ({ ...sources.get(c.sha)!, label: c.label }));
  }

  return {
    // The commits of `range` in `dir`, oldest first, as the stack page's list shows them (md-viewer's commitSummary),
    // and the repository's root.
    async stack(o: { dir: string; range: string }): Promise<{ where: string; commits: unknown[]; shas: string[] }> {
      const stack = await stackIn(o.dir);
      const patches = await read(stack, await stack.list(o.range));
      return { where: stack.root, commits: patches.map((p) => api.commitSummary(p)), shas: patches.map((p) => p.sha) };
    },
    // One commit's source and the versions of the files it changes.
    async commit(o: { dir: string; sha: string }): Promise<{ sha: string; label: string; source: string; versions: Record<string, unknown> }> {
      const stack = await stackIn(o.dir);
      const [patch] = await read(stack, [{ sha: o.sha, label: o.sha.slice(0, 12) }]);
      if (!versions.has(o.sha)) versions.set(o.sha, (await api.readFileVersions(stack, [patch]))[0]);
      return { sha: patch.sha, label: patch.label, source: patch.source, versions: versions.get(o.sha)! };
    },
  };
}

export type ReviewPages = ReturnType<typeof reviewPages>;
