// A request's base: central with commits it needs that central doesn't have yet (a patch landed on autoland only,
// whose lines its fixes change), cherry-picked without a checkout (git merge-tree), as a branch of the repository.
// One central has since is left out, whether its cherry-pick would change nothing or conflict with what landed after it.
import { commitTree, git, gitTry, readCommit, revParse } from "./git.ts";

export interface BaseResult {
  branch: string;
  onto: string; // the base ref's commit
  shas: string[]; // the commits picked, in order (those central has left out)
  head: string;
}

export async function makeBase(cwd: string, onto: string, branch: string, shas: string[]): Promise<BaseResult> {
  const start = await revParse(cwd, onto);
  let head = start;
  const picked: string[] = [];
  for (const sha of shas) {
    // Landed there since (an autoland commit merged to central): nothing to pick, and picking it again on the code
    // landed after it would conflict.
    if ((await gitTry(cwd, ["merge-base", "--is-ancestor", sha, start])).code === 0) continue;
    const c = await readCommit(cwd, sha);
    const r = await gitTry(cwd, ["merge-tree", "--write-tree", "--merge-base", `${sha}^`, head, sha]);
    if (r.code !== 0) throw new Error(`${sha.slice(0, 12)} doesn't apply on ${onto}: ${r.stdout.split("\n").slice(1).join(" ").trim().slice(0, 500)}`);
    const tree = r.stdout.split("\n")[0].trim();
    if (tree === (await git(cwd, ["rev-parse", `${head}^{tree}`])).trim()) continue;
    head = await commitTree(cwd, tree, head, c.message, c.author);
    picked.push(head);
  }
  await git(cwd, ["update-ref", branch.startsWith("refs/") ? branch : `refs/heads/${branch}`, head]);
  return { branch, onto: start, shas: picked, head };
}
