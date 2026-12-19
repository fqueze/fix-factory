// Diffs as the page shows them: their lines colored, a long one clipped under its files' stat.
import { html, type Html } from "./html.ts";

// The lines a diff adds and removes (not those that changed only with the base).
export function lineCounts(lines: string[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (/^(\+\+\+|---) /.test(line)) continue;
    if (line[0] === "+") added++;
    else if (line[0] === "-") removed++;
  }
  return { added, removed };
}

// Each file a diff changes, with its lines added and removed (not those that changed only with the base), then their total.
function diffStat(lines: string[]): Html {
  const files: { name: string; added: number; removed: number }[] = [];
  for (const line of lines) {
    const file = /^diff --git a\/.* b\/(.*)$/.exec(line);
    if (file) files.push({ name: file[1], added: 0, removed: 0 });
    else if (files.length && /^[+-]/.test(line) && !/^(\+\+\+|---) /.test(line)) files.at(-1)![line[0] === "+" ? "added" : "removed"]++;
  }
  const row = (name: string, added: number, removed: number) => html`<td>${name}</td><td class="a">${added ? `+${added}` : null}</td><td class="r">${removed ? `−${removed}` : null}</td>`;
  const sum = (k: "added" | "removed") => files.reduce((n, f) => n + f[k], 0);
  // Under several files, their total.
  return html`<table class="diffstat">${files.map((f) => html`<tr>${row(f.name, f.added, f.removed)}</tr>`)}${files.length > 1 ? html`<tr class="total">${row(`${files.length} files changed`, sum("added"), sum("removed"))}</tr>` : null}</table>`;
}

// Past CLIP_LINES lines, with a fold key (unique in its request): its start, faded out, then a button that shows it
// all, so what comes after a long one (replies to draft) stays a scroll away.
const CLIP_LINES = 25;
export function diff(text: string, fold?: string): Html {
  const lines = text.split("\n");
  const pre = html`<pre class="diff">${lines.map((line, i) => {
    const nl = i === 0 ? "" : "\n";
    // An interdiff's line that changed only with the base (stack.ts interdiff): pale, as on Phabricator.
    if (/^~[+-]/.test(line)) {
      return html`${nl}<span class="${line[1] === "+" ? "a" : "r"} rebase" title="Changed by the new base, not by the patch">${line.slice(1)}</span>`;
    }
    if (line.startsWith("@@")) {
      return html`${nl}<span class="h">${line}</span>`;
    }
    if (line.startsWith("+")) {
      return html`${nl}<span class="a">${line}</span>`;
    }
    if (line.startsWith("-")) {
      return html`${nl}<span class="r">${line}</span>`;
    }
    return html`${nl}${line}`;
  })}</pre>`;
  if (fold === undefined || lines.length <= CLIP_LINES + 10) return pre;
  return html`<div class="clip" data-fold="${fold}">${diffStat(lines)}${pre}<button type="button" class="btn small clip-toggle"><span class="more">Show all ${lines.length} lines</span><span class="less">Show less</span></button></div>`;
}
