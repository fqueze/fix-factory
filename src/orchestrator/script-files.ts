// The factory's files a script job runs: its script (src/cli/<tool>) and the factory files it imports, transitively.
// A script that failed twice runs once more when one of them changed since (next.ts): a fix to what it runs, not to
// the rest of the factory.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

// A relative import that runs code: not `import type` / `export type`, which only the typecheck reads.
const IMPORT = /(?:^|\n)\s*(?:import|export)\s+(?!type\s)[^;]*?from\s+["'](\.{1,2}\/[^"']+)["']|import\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g;

export function scriptFiles(script: string): string[] {
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file) || !existsSync(file)) return;
    seen.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(IMPORT)) visit(resolve(dirname(file), m[1] ?? m[2]));
  };
  visit(script);
  return [...seen];
}

// Whether a file of the script changed after `since` (ms).
export function scriptChangedSince(script: string, since: number): boolean {
  return scriptFiles(script).some((f) => statSync(f).mtimeMs > since);
}
