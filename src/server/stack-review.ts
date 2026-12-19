import { exec } from "../lib/exec.ts";
import { makeBase } from "../cli/stack/base.ts";
import type { PatchId, PatchView, RequestState, StackView } from "../types.ts";
import { annotationsReady, type Annotations, type AnnotationIo } from "./review-annotations.ts";
import { sameBugDraft } from "../state/meta-bug.ts";
import { requestName, shortTitle } from "../view/model/common.ts";
import type { ReviewPages } from "./review-pages.ts";

// md-viewer's API (review-pages.ts) and where the commits' pages are: the patch each sha is, when known, gives its
// annotation.
export interface Served {
  pages: ReviewPages;
  rev: string; // md-viewer's version: its assets are at /review-assets/<rev>/
  pageUrl: (sha: string, patch: PatchId | undefined, annotated: boolean) => string;
}

// What a review page shows (GET /api/requests/<id>/stacks/<stack>/review and the patch, push and DEBUG views): the
// range's commits as md-viewer's list has them, where each one's page is, the annotations, and what the factory's
// part of the page sends. The page renders it with md-viewer's buildStackShell (src/view/html/review.ts).
export interface ReviewStack {
  title: string; // the range
  where: string; // the repository
  commits: unknown[]; // md-viewer's commitSummary of each, oldest first
  pages: string[]; // each one's page
  assetRev: string;
  annotations: Annotations | null;
  // Where comments go: the stack's or the patch's; none on a push's view.
  send?: { request: string; stack?: string; patch?: string; shas: Record<string, PatchId>; annotations?: Annotations; bugDrafts?: Record<PatchId, { summary: string; title: string; patches: PatchId[] }> };
}

// One commit's page (GET /api/requests/<id>/review/<sha>): its source and files' versions, its annotation, and whether
// md-viewer's floating Copy review is the factory's Send (annotated, with its annotation).
export interface ReviewCommit {
  sha: string;
  label: string;
  source: string;
  versions: Record<string, unknown>;
  annotated: boolean;
  annotation: unknown;
  sendBar: boolean;
  assetRev: string;
}

// `listed`: the range's commits, when already asked for.
async function stackModel(o: { served: Served; dir: string; range: string; annotations?: Annotations; shas: Record<string, PatchId>; listed?: ReturnType<ReviewPages["stack"]> }): Promise<ReviewStack> {
  const { where, commits, shas } = await (o.listed ?? o.served.pages.stack({ dir: o.dir, range: o.range }));
  return {
    title: o.range,
    where,
    commits,
    pages: shas.map((sha) => o.served.pageUrl(sha, o.shas[sha], o.annotations !== undefined)),
    assetRev: o.served.rev,
    annotations: o.annotations ?? null,
  };
}

// The first patch, oldest first, left for you to review: what the page opens on.
function firstToReview(annotations: Annotations, oldestFirst: string[]): string | undefined {
  return oldestFirst.find((sha) => {
    const status = annotations.commits[sha]?.status;
    return status !== undefined && status.kind !== "approved";
  });
}

// A git revision name that can't be taken for an option: a sha, a branch, HEAD~2, sha^.
export function isRevName(rev: string): boolean {
  return /^[A-Za-z0-9_][\w./^~@{}-]*$/.test(rev) && !rev.includes("..") && rev.length <= 200;
}

// The stack's review page, with what sends its comments to the factory. The base is `base`, else the stack's, else
// the parent of its first patch.
export async function buildStackReview(opts: { repo: string; request: RequestState; stack: StackView; base?: string; annotations: AnnotationIo; served: Served }): Promise<ReviewStack> {
  const { request, stack } = opts;
  const first = request.patches[stack.order[0]];
  const base = opts.base ?? stack.base ?? (first ? `${first.sha}^` : undefined);
  if (!base) {
    throw new Error(`stack ${stack.id} has no patches`);
  }
  for (const rev of [base, stack.branch]) {
    if (!isRevName(rev)) {
      throw new Error(`not a revision name: ${rev}`);
    }
  }
  // The page shows the branch as git has it, which can be ahead of the factory (moz-phab submit gave its commits
  // their revisions, not read yet): a commit the factory doesn't know by its sha is its patch of the same title.
  let shas: Record<string, PatchId> = Object.fromEntries(stack.order.map((id) => [request.patches[id].sha, id]));
  let range = `${base}..${stack.branch}`;
  const log = await exec(["git", "-C", stack.worktree, "log", "--format=%H%x09%s", range]);
  // Behind its patches (a stack waiting for an item to settle keeps the copies it took): their latest commits, the
  // ones you approve and that join it, picked onto its base without a checkout, as a ref of the factory's.
  const onBranch = new Set(log.code === 0 ? log.stdout.split("\n").map((l) => l.split("\t")[0]) : []);
  const behind = stack.order.some((id) => !onBranch.has(request.patches[id].sha) && !request.patches[id].revision);
  if (behind && log.code === 0) {
    try {
      const preview = await makeBase(opts.repo, base, `refs/fix-factory/preview/${request.id}/${stack.id}`, stack.order.map((id) => request.patches[id].sha));
      if (preview.shas.length === stack.order.length) {
        shas = Object.fromEntries(preview.shas.map((sha, i) => [sha, stack.order[i]]));
        range = `${preview.onto}..${preview.head}`;
      }
    } catch {
      // A patch that doesn't apply on the base: the branch as it is.
    }
  }
  const shownLog = range === `${base}..${stack.branch}` ? log : await exec(["git", "-C", opts.repo, "log", "--format=%H%x09%s", range]);
  const shown = shownLog.code === 0 ? shownLog.stdout.split("\n").filter(Boolean).map((line) => line.split("\t")) : [];
  for (const [sha, title] of shown) {
    const same = stack.order.filter((id) => request.patches[id].title === title);
    if (!shas[sha] && same.length === 1) shas[sha] = same[0];
  }
  // Annotated: the commits the page shows (those the log read), else the factory's.
  const onPage = shown.length ? Object.fromEntries(shown.filter(([sha]) => shas[sha]).map(([sha]) => [sha, shas[sha]])) : shas;
  // The request's name, and the stack's folder when it has several.
  const title = Object.keys(request.stacks).length > 1 && stack.folder ? `${requestName(request)} — ${stack.folder}` : requestName(request);
  // From the repository, which has every worktree's commits and branches; read while the annotations are made.
  const listed = opts.served.pages.stack({ dir: opts.repo, range });
  listed.catch(() => {});
  const annotations = await annotationsReady(request, onPage, opts.annotations, title);
  const open = firstToReview(annotations, shown.map(([sha]) => sha).reverse());
  if (open) annotations.open = open;
  const page = await stackModel({ served: opts.served, dir: opts.repo, range, annotations, shas, listed });
  return { ...page, send: { request: request.id, stack: stack.id, shas, annotations, bugDrafts: bugDraftsOf(request, Object.values(shas)) } };
}

// One patch (a commit in its author's worktree); comments go back to its author.
export async function buildPatchView(opts: { repo: string; request: RequestState; patch: PatchView; annotations: AnnotationIo; served: Served }): Promise<ReviewStack> {
  const { request, patch } = opts;
  if (!isRevName(patch.sha)) {
    throw new Error(`not a revision name: ${patch.sha}`);
  }
  const shas = { [patch.sha]: patch.id };
  const annotations = await annotationsReady(request, shas, opts.annotations, `${shortTitle(patch)} — ${requestName(request)}`);
  const page = await stackModel({ served: opts.served, dir: opts.repo, range: `${patch.sha}^..${patch.sha}`, annotations, shas });
  return { ...page, send: { request: request.id, patch: patch.id, shas, annotations, bugDrafts: bugDraftsOf(request, [patch.id]) } };
}

// What a try push would carry (the dry run's commits, newest first, in the worktree it pushes from), read-only.
export async function buildPushView(opts: { repo: string; commits: string[]; served: Served }): Promise<ReviewStack> {
  const newest = opts.commits[0];
  const oldest = opts.commits.at(-1)!;
  for (const rev of [newest, oldest]) {
    if (!isRevName(rev)) {
      throw new Error(`not a revision name: ${rev}`);
    }
  }
  return stackModel({ served: opts.served, dir: opts.repo, range: `${oldest}^..${newest}`, shas: {} });
}

// The bugs to file of a page's patches (the first of those sharing a draft), by patch: what bug-watch.js looks for.
// The bugs to file, by the first patch sharing each draft, with the patches sharing it.
function bugDraftsOf(request: RequestState, patches: PatchId[]): Record<PatchId, { summary: string; title: string; patches: PatchId[] }> {
  return Object.fromEntries(
    [...new Set(patches)]
      .map((id) => request.patches[id])
      .filter((p) => (p.bug === null || p.bug === 0) && p.bugDraft && sameBugDraft(request, p.id)[0].id === p.id)
      .map((p) => [p.id, { summary: p.bugDraft!.summary, title: shortTitle(p), patches: sameBugDraft(request, p.id).map((x) => x.id) }]),
  );
}
