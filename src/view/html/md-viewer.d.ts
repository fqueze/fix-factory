// md-viewer's modules as the review pages import them (src/server/review.html maps md-viewer/ to /review-lib/lib/):
// what src/view/html/review.ts uses of them.
declare module "md-viewer/api.js" {
  export function buildStackShell(commits: unknown[], opts: { title: string; where: string; annotations: unknown; pageUrl: (i: number) => string; assetUrl: (name: string) => string }): Promise<string>;
  export function buildCommitPage(patch: { sha: string; label: string; source: string; versions?: unknown }, opts: { annotation: unknown; annotated: boolean; assetUrl: (name: string) => string }): Promise<string>;
  export function assetText(name: string): Promise<string>;
}
declare module "md-viewer/render.js" {
  export function renderMarkdown(source: string, opts: { baseDir: string; linkMode: string; commits: null; docs: null }): { html: string; title?: string | null };
}
declare module "md-viewer/diff-page.js" {
  export function buildDiffPage(source: string, opts: { title: string }): Promise<string>;
}
