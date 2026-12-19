// Runs short commands from a small helper process rather than from this one. Starting a process from the server
// takes it 4 ms of its own time (copying a large process's memory map), during which it serves nothing: a page
// asking git a few hundred questions would cost it seconds. The helper, small, starts them in a fraction of that, a
// few at a time, and answers as each ends; the server only sends and reads messages.
import { fork, type ChildProcess } from "node:child_process";
import { exec, type ExecResult } from "./exec.ts";

interface Ask {
  id: number;
  cmd: string[];
  opts: { cwd?: string; input?: string };
}

export class Spawner {
  private child: ChildProcess | undefined;
  private next = 1;
  private waiting = new Map<number, { ok: (r: ExecResult) => void; fail: (e: Error) => void }>();

  private helper(): ChildProcess {
    if (this.child) return this.child;
    const child = fork(import.meta.filename, ["--helper"], { execArgv: [], serialization: "advanced", stdio: ["ignore", "ignore", "inherit", "ipc"] });
    child.on("message", (m: { id: number; result?: ExecResult; error?: string }) => {
      const w = this.waiting.get(m.id);
      if (!w) return;
      this.waiting.delete(m.id);
      if (m.result) w.ok(m.result);
      else w.fail(new Error(m.error));
    });
    child.on("exit", () => {
      if (this.child === child) this.child = undefined;
      for (const w of this.waiting.values()) w.fail(new Error("the helper process ended"));
      this.waiting.clear();
    });
    // Idle, it doesn't keep the server running.
    child.unref();
    child.channel?.unref();
    this.child = child;
    return child;
  }

  exec(cmd: string[], opts: { cwd?: string; input?: string } = {}): Promise<ExecResult> {
    const id = this.next++;
    const child = this.helper();
    return new Promise((ok, fail) => {
      this.waiting.set(id, { ok, fail });
      child.channel?.ref();
      child.send({ id, cmd, opts } satisfies Ask);
    }).finally(() => {
      if (!this.waiting.size) this.child?.channel?.unref();
    }) as Promise<ExecResult>;
  }

  stop(): void {
    this.child?.kill();
  }
}

// The helper: runs what it's sent, a few at a time.
const AT_ONCE = 8;
if (import.meta.main && process.argv[2] === "--helper") {
  const queue: Ask[] = [];
  let running = 0;
  const pump = () => {
    while (running < AT_ONCE && queue.length) {
      const a = queue.shift()!;
      running++;
      exec(a.cmd, a.opts)
        .then(
          (result) => process.send!({ id: a.id, result }),
          (e: unknown) => process.send!({ id: a.id, error: e instanceof Error ? e.message : String(e) }),
        )
        .finally(() => {
          running--;
          pump();
        });
    }
  };
  process.on("message", (a: Ask) => {
    queue.push(a);
    pump();
  });
  process.on("disconnect", () => process.exit(0));
}
