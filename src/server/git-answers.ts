// What git says of commits never changes (a diff between two shas, a sha's file, message or fingerprint): the review
// pages' answers, kept in memory and on disk (<stateDir>/cache/review/, by a hash of the question), so that a restarted
// server doesn't ask again. Kept on disk: answers about full shas only, not those that failed; forgotten after 30 days
// unread.
//
// The annotations ask their questions synchronously, one after another. `ready(build)` runs `build` with the
// questions not answered yet left unanswered (undefined) and noted, asks them all at once without blocking the
// server, and runs it again, until it asks nothing new: a page's first build costs the server a few hundred
// processes run side by side rather than seconds of its time.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Question {
  key: string;
  kept: boolean; // its answer can go on disk: it names commits by their full shas
  sync: () => string | undefined;
  async: () => Promise<string | undefined>;
}

const MAX_MEMORY = 20_000;
const KEEP_DAYS = 30;
const AT_ONCE = 16;

export class GitAnswers {
  private memory = new Map<string, string | undefined>();
  private noted: Map<string, Question> | undefined;
  private asking = new Map<string, Promise<void>>();
  private readonly dir: string | undefined;

  constructor(dir?: string) {
    this.dir = dir;
  }

  private file(key: string): string {
    const h = createHash("sha256").update(key).digest("hex");
    return join(this.dir!, h.slice(0, 2), h.slice(2));
  }

  private remember(key: string, answer: string | undefined): void {
    this.memory.delete(key);
    this.memory.set(key, answer);
    if (this.memory.size > MAX_MEMORY) this.memory.delete(this.memory.keys().next().value!);
  }

  private stored(q: Question, answer: string | undefined): void {
    this.remember(q.key, answer);
    if (!this.dir || !q.kept || answer === undefined) return;
    const file = this.file(q.key);
    try {
      mkdirSync(join(file, ".."), { recursive: true });
      // Whole or not at all, for a server stopped while writing.
      writeFileSync(`${file}.tmp`, answer);
      renameSync(`${file}.tmp`, file);
    } catch {
      // A full disk: asked again next time.
    }
  }

  // Its answer, when known (in memory, else on disk); undefined and `false` when not.
  private known(q: Question): { answer: string | undefined } | false {
    if (this.memory.has(q.key)) return { answer: this.memory.get(q.key) };
    if (!this.dir || !q.kept) return false;
    const file = this.file(q.key);
    try {
      const answer = readFileSync(file, "utf8");
      const now = new Date();
      utimesSync(file, now, now);
      this.remember(q.key, answer);
      return { answer };
    } catch {
      return false;
    }
  }

  // What was kept under `key` (by keep), if anything: for answers asked otherwise than one at a time.
  peek(key: string): string | undefined {
    const known = this.known({ key, kept: true, sync: () => undefined, async: async () => undefined });
    return known ? known.answer : undefined;
  }

  keep(key: string, answer: string): void {
    this.stored({ key, kept: true, sync: () => undefined, async: async () => undefined }, answer);
  }

  // The answer: known, else asked now (blocking), except within `ready`, which asks it later.
  ask(q: Question): string | undefined {
    const known = this.known(q);
    if (known) return known.answer;
    if (this.noted) {
      this.noted.set(q.key, q);
      return undefined;
    }
    const answer = q.sync();
    this.stored(q, answer);
    return answer;
  }

  // `build`'s result once every question it asks has its answer, asked asynchronously, a few at a time.
  async ready<T>(build: () => T): Promise<T> {
    // Each round asks what the answers before it led to; a page can't need more than a few.
    for (let round = 0; ; round++) {
      if (round === 10) return build();
      const noted = new Map<string, Question>();
      this.noted = noted;
      let out: T;
      try {
        out = build();
      } finally {
        this.noted = undefined;
      }
      if (!noted.size) return out;
      const todo = [...noted.values()];
      await Promise.all(
        Array.from({ length: Math.min(AT_ONCE, todo.length) }, async () => {
          for (let q = todo.pop(); q; q = todo.pop()) await this.asked(q);
        }),
      );
    }
  }

  // Asked once at a time, however many pages want it.
  private asked(q: Question): Promise<void> {
    let p = this.asking.get(q.key);
    if (!p) {
      p = q
        .async()
        .catch(() => undefined)
        .then((answer) => this.stored(q, answer))
        .finally(() => this.asking.delete(q.key));
      this.asking.set(q.key, p);
    }
    return p;
  }

  // Forgets the answers on disk not read for KEEP_DAYS.
  prune(now = Date.now()): void {
    if (!this.dir) return;
    let subdirs: string[];
    try {
      subdirs = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const sub of subdirs) {
      const d = join(this.dir, sub);
      try {
        for (const name of readdirSync(d)) {
          const f = join(d, name);
          if (now - statSync(f).mtimeMs > KEEP_DAYS * 86_400_000) rmSync(f, { force: true });
        }
      } catch {
        // gone meanwhile
      }
    }
  }
}

// Whether git arguments name commits by full sha only (before `--`, every argument but the command and options is
// one, possibly `^` or `:path`): their output never changes.
export function namesShasOnly(args: string[]): boolean {
  const end = args.indexOf("--");
  return args
    .slice(1, end === -1 ? undefined : end)
    .filter((a) => !a.startsWith("-"))
    .every((a) => /^[0-9a-f]{40}\^?(:.+)?$/.test(a));
}
