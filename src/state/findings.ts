// A patch's critical review findings, for its stack-viewer annotations and for what you answer to them there: those of
// the latest review of the patch (review-patch) and of the latest review of its stack (review-stack) that names it.
import type { JobId, JobView, PatchView, RequestState, ReviewPatchReport, ReviewStackReport } from "../types.ts";

export interface Finding {
  id: string; // f-<job>-<index in its report>
  job: JobId;
  of: "patch" | "stack"; // which review
  severity: "must-fix" | "nit";
  file?: string;
  line?: number;
  text: string;
  sha?: string; // the commit reviewed (its first 12 characters), when the review says
  t: string; // when the review ran
  addressed: boolean; // an author run took it up since
}

// The jobs a patch's findings are read from, found in one pass over a request's jobs (thousands) for all its patches.
interface ReviewJobs {
  authorRuns: Map<string, JobView[]>; // by item
  patchReviews: Map<string, JobView>; // the latest that ended well, by patch
  stackReviews: Map<string, JobView>; // the same, by stack
  newReviews: JobView[]; // reviews of new patches that ended well
}
const indexes = new WeakMap<RequestState["jobs"], ReviewJobs>();
function reviewJobs(r: RequestState): ReviewJobs {
  let x = indexes.get(r.jobs);
  if (!x) {
    x = { authorRuns: new Map(), patchReviews: new Map(), stackReviews: new Map(), newReviews: [] };
    for (const j of Object.values(r.jobs)) {
      if (j.item !== undefined && j.purpose?.key.startsWith("author:")) x.authorRuns.set(j.item, [...(x.authorRuns.get(j.item) ?? []), j]);
      if (j.exitCode !== 0 || j.endedAt === undefined) continue;
      if (j.name === "review-patch" && j.purpose?.patch !== undefined) x.patchReviews.set(j.purpose.patch, j);
      else if (j.name === "review-stack" && j.purpose?.stack !== undefined) x.stackReviews.set(j.purpose.stack, j);
      else if (j.name === "review-new-patches") x.newReviews.push(j);
    }
    indexes.set(r.jobs, x);
  }
  return x;
}

export function patchFindings(r: RequestState, p: PatchView, report: (job: JobId) => unknown): Finding[] {
  const jobs = reviewJobs(r);
  const authorRuns = p.item === undefined ? [] : (jobs.authorRuns.get(p.item) ?? []);
  const out: Finding[] = [];
  const review = jobs.patchReviews.get(p.id);
  const patchReport = review && (report(review.job) as ReviewPatchReport | undefined);
  if (review && patchReport) {
    // As the request page's: any author run after the review took its findings up (the planner sends them).
    const addressed = authorRuns.some((j) => j.startedAt > review.startedAt);
    patchReport.findings.forEach((f, i) =>
      out.push({ id: `f-${review.job}-${i}`, job: review.job, of: "patch", severity: f.severity, ...(f.file ? { file: f.file } : {}), ...(f.line ? { line: f.line } : {}), text: f.text, ...(review.purpose?.sha ? { sha: review.purpose.sha } : {}), t: review.startedAt, addressed }),
    );
  }
  const stack = Object.values(r.stacks).find((s) => s.order.includes(p.id));
  const shas = r.patchShas[p.id] ?? [p.sha];
  const names = (f: { patch: string }) => shas.some((x) => x.startsWith(f.patch.slice(0, 12)));
  // The stack's latest review, and the latest review of new patches, before they went on it, that names this one.
  const stackReview = stack && jobs.stackReviews.get(stack.id);
  const newReview = jobs.newReviews.findLast((j) => ((report(j.job) as ReviewStackReport | undefined)?.findings ?? []).some(names));
  for (const rv of [newReview, stackReview]) {
    const rep = rv && (report(rv.job) as ReviewStackReport | undefined);
    if (!rv || !rep) continue;
    // Only its must-fix findings go to the authors, each in a run of its own.
    const addressed = authorRuns.some((j) => j.purpose!.key.endsWith(`:stack-review:${rv.job}`));
    rep.findings.forEach((f, i) => {
      const sha = shas.find((x) => x.startsWith(f.patch.slice(0, 12)));
      if (sha) out.push({ id: `f-${rv.job}-${i}`, job: rv.job, of: "stack", severity: f.severity, text: f.text, sha, t: rv.startedAt, addressed: addressed && f.severity === "must-fix" });
    });
  }
  return out;
}
