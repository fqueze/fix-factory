import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scriptChangedSince, scriptFiles } from "./script-files.ts";

test("a script's files: it and what it imports, transitively, not its type-only imports", () => {
  const dir = mkdtempSync(join(tmpdir(), "script-files-"));
  mkdirSync(join(dir, "cli", "stack"), { recursive: true });
  writeFileSync(join(dir, "cli", "stack.ts"), 'import { a } from "./stack/base.ts";\nimport type { T } from "../types.ts";\nexport { b } from "../lib.ts";\n');
  writeFileSync(join(dir, "cli", "stack", "base.ts"), 'import { exec } from "../../lib.ts";\nexport const a = 1;\n');
  writeFileSync(join(dir, "lib.ts"), "export const b = 2;\n");
  writeFileSync(join(dir, "types.ts"), "export type T = number;\n");
  assert.deepEqual(scriptFiles(join(dir, "cli", "stack.ts")).map((f) => f.slice(dir.length + 1)).sort(), ["cli/stack.ts", "cli/stack/base.ts", "lib.ts"]);
  const old = new Date(Date.now() - 3_600_000);
  for (const f of ["cli/stack.ts", "cli/stack/base.ts", "lib.ts", "types.ts"]) utimesSync(join(dir, f), old, old);
  const since = Date.now() - 60_000;
  writeFileSync(join(dir, "types.ts"), "export type T = string;\n");
  assert.equal(scriptChangedSince(join(dir, "cli", "stack.ts"), since), false, "a type it only names");
  writeFileSync(join(dir, "cli", "stack", "base.ts"), 'import { exec } from "../../lib.ts";\nexport const a = 3;\n');
  assert.equal(scriptChangedSince(join(dir, "cli", "stack.ts"), since), true, "a file it runs");
});
