// The Markdown files and widening patch an author writes next to its fix (artifacts/evidence.md,
// artifacts/reproduction.md, artifacts/reproduction.diff), as data the page renders with md-viewer's renderers
// (src/view/html/review.ts).
import { readFileSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { itemDir, keptCopy } from "../lib/kept.ts";
import type { InvestigateReport, ItemView, RequestState } from "../types.ts";

export type AgentFile = keyof NonNullable<InvestigateReport["files"]>;
export const AGENT_FILES: AgentFile[] = ["evidence", "reproduction", "widening"];

// The file in the item's folder, where its author's notes are copied when it ends; else in the worktree of its
// latest investigation, else that worktree's kept copy (it's gone, or a later job made it again without the file), for
// notes from before item folders. Never outside them, even through a symlink.
export function agentFilePath(r: RequestState, i: ItemView, which: AgentFile, dirs: { stateDir: string; worktreesDir: string }): string | undefined {
  const rel = i.investigation?.files?.[which];
  return rel ? itemFilePath(r, i, rel, dirs) : undefined;
}

// Any file of an item's, by its path there (notes/…, artifacts/…), as an agent names it in what it says.
export function itemFilePath(r: RequestState, i: ItemView, rel: string, dirs: { stateDir: string; worktreesDir: string }): string | undefined {
  const author = i.jobs.map((j) => r.jobs[j]).findLast((j) => j.name === "investigate-and-fix");
  return within(itemDir(dirs.stateDir, r.id, i.id), rel) ?? (author && (within(author.cwd, rel) ?? within(keptCopy(dirs, author.cwd), rel)));
}

function within(dir: string, rel: string): string | undefined {
  try {
    const root = realpathSync(dir);
    const path = realpathSync(resolve(root, rel));
    return path.startsWith(root + sep) ? path : undefined;
  } catch {
    return undefined; // missing
  }
}

// What an agent file's page shows: a patch (.diff, .patch) as diff-viewer shows it, anything else as md-viewer's
// standalone page. The page renders it in a sandboxed frame: the file can hold the agent's raw HTML.
export interface AgentFileModel {
  kind: "diff" | "markdown";
  title: string; // a patch's
  file: string; // where it is
  home: string; // the server's home directory, which md-viewer's header shows as ~
  text: string;
  assetRev: string; // md-viewer's version: its assets are at /review-assets/<rev>/
}

export function agentFileModel(o: { path: string; title: string; home: string; assetRev: string }): AgentFileModel {
  return { kind: /\.(diff|patch)$/.test(o.path) ? "diff" : "markdown", title: o.title, file: o.path, home: o.home, text: readFileSync(o.path, "utf8"), assetRev: o.assetRev };
}
