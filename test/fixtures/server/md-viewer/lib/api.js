// Stands in for md-viewer's lib/api.js in tests: a stack's commits are two made-up ones, whatever the range, unless the
// range contains "fail"; each one's source says its sha and the range it was listed in.
import path from 'node:path';
import { parse } from 'esm-pkg';
import cjs from 'cjs-pkg';
export { path, parse, cjs };

export function findStackRepository(dir) {
  return { root: dir, kind: 'git' };
}
export async function openStack(found) {
  return {
    root: found.root,
    async list(range) {
      if (range.includes('fail')) throw new Error('fatal: bad revision');
      return ['a', 'b'].map((c) => ({ sha: c.repeat(40), label: c.repeat(12), range }));
    },
  };
}
export async function readStack(_stack, commits) {
  return commits.map((c) => ({ sha: c.sha, label: c.label, source: `commit ${c.sha}\n` }));
}
export async function readFileVersions(_stack, patches) {
  return patches.map(() => ({}));
}
export function commitSummary(patch) {
  return { sha: patch.sha, label: patch.label };
}
export async function assetText(name) {
  return `/* ${name} */`;
}
