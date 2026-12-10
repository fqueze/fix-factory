import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, it, test } from "node:test";
import { codeFingerprint, pollCode, watchTree } from "./supervise.ts";

describe("watchTree", () => {
  let base: string;
  let dir: string;
  let changes = 0;
  let close: () => void;
  // Waits for the events of the last step to settle, does the next one, and waits for its notification.
  async function sees(step: () => void): Promise<void> {
    await sleep(100);
    changes = 0;
    step();
    for (let i = 0; i < 200 && !changes; i++) await sleep(10);
    assert.ok(changes > 0, "no change notification");
  }

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "supervise-"));
    dir = join(base, "src");
    mkdirSync(join(dir, "a"), { recursive: true });
    writeFileSync(join(dir, "a", "x.ts"), "1");
    close = watchTree(
      dir,
      () => changes++,
      (e) => assert.fail(e),
    );
  });
  afterEach(() => {
    close();
    rmSync(base, { recursive: true });
  });

  it("sees each edit of a file replaced by a rename, in a subdirectory", async () => {
    // Written outside the tree, so only the rename-over is seen.
    for (const text of ["2", "3"]) {
      await sees(() => {
        writeFileSync(join(base, "tmp"), text);
        renameSync(join(base, "tmp"), join(dir, "a", "x.ts"));
      });
    }
  });

  it("watches new subdirectories", async () => {
    await sees(() => mkdirSync(join(dir, "b")));
    await sees(() => writeFileSync(join(dir, "b", "y.ts"), "1"));
  });
});

test("codeFingerprint: the same code, the same fingerprint; any change under src/, another", () => {
  const root = mkdtempSync(join(tmpdir(), "fp-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "package.json"), "{}\n");
  const first = codeFingerprint(root);
  assert.equal(codeFingerprint(root), first);
  writeFileSync(join(root, "src", "a.ts"), "export const a = 2;\n");
  assert.notEqual(codeFingerprint(root), first);
});

test("pollCode: one notice per change of the code's content, none while it stays the same", async () => {
  const root = mkdtempSync(join(tmpdir(), "poll-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.ts"), "1");
  let acted = codeFingerprint(root);
  let notices = 0;
  const stop = pollCode(
    root,
    () => acted,
    () => {
      acted = codeFingerprint(root);
      notices++;
    },
    20,
  );
  try {
    await sleep(100);
    assert.equal(notices, 0);
    writeFileSync(join(root, "src", "a.ts"), "2");
    for (let i = 0; i < 200 && !notices; i++) await sleep(10);
    assert.equal(notices, 1);
    await sleep(100);
    assert.equal(notices, 1);
  } finally {
    stop();
    rmSync(root, { recursive: true });
  }
});

describe("a restart that can't read the code", { skip: process.getuid?.() === 0 ? "root reads files whatever their mode" : false }, () => {
  async function waitFor(condition: () => boolean): Promise<void> {
    for (let i = 0; i < 1000 && !condition(); i++) await sleep(20);
    assert.ok(condition(), "timed out");
  }

  it("logs the error, keeps the supervisor running, and restarts once the code is readable again", async () => {
    const root = mkdtempSync(join(tmpdir(), "restart-"));
    const data = join(root, "src", "data.ts");
    const other = join(root, "src", "other.ts");
    const supervisor = (() => {
      mkdirSync(join(root, "src", "tools"), { recursive: true });
      copyFileSync(join(import.meta.dirname, "supervise.ts"), join(root, "src", "tools", "supervise.ts"));
      writeFileSync(join(root, "src", "child.ts"), 'console.error("child up");\nsetInterval(() => {}, 1000);\n');
      writeFileSync(data, "1");
      writeFileSync(other, "1");
      return spawn(process.execPath, [join(root, "src", "tools", "supervise.ts"), "src/child.ts"], { cwd: root });
    })();
    let stderr = "";
    supervisor.stderr.on("data", (text) => (stderr += text));
    try {
      await waitFor(() => stderr.includes("child up"));
      chmodSync(data, 0);
      writeFileSync(other, "2");
      await waitFor(() => stderr.includes("restart failed"));
      assert.equal(supervisor.exitCode, null, `the supervisor stopped: ${stderr}`);
      chmodSync(data, 0o644);
      writeFileSync(other, "3");
      await waitFor(() => stderr.includes("restarted src/child.ts"));
    } finally {
      supervisor.kill("SIGTERM");
      await sleep(200);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
