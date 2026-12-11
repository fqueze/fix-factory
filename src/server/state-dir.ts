// The real StateSource and CommandSink: requests/<id>/events.jsonl folded and tailed,
// and commands.jsonl appended to.
import { existsSync, statSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { appendCommand, commandsPath, loadCursor, pageKeyOf, readCommands, type CommandInput } from "../state/commands.ts";
import { listRequests, readEventsFrom, tailEvents } from "../state/events.ts";
import { foldEvents } from "../state/fold.ts";
import { checkId, readJsonLinesFrom } from "../state/jsonl.ts";
import { planningPassPath, readPlanningPass, type PlanningPass } from "../state/planning-pass.ts";
import type { Event, RequestId, RequestState } from "../types.ts";
import type { CommandSink, StateSource } from "./state-source.ts";

interface Tracked {
  events: Event[];
  // Undefined until the first complete event: foldEvents needs one.
  state?: RequestState;
  stop: () => void;
}

// Each change re-folds the request from scratch: folding 10,000 events takes a few
// milliseconds (see state-dir.test.ts), and fold.ts stays the only place that knows
// how events combine.
export class StateDirSource implements StateSource {
  readonly stateDir: string;
  private readonly pollMs: number;
  private readonly requests = new Map<RequestId, Tracked>();
  private readonly listeners = new Set<(id: RequestId) => void>();
  private timer?: NodeJS.Timeout;
  private watcher?: FSWatcher;

  constructor(stateDir: string, opts: { pollMs?: number } = {}) {
    this.stateDir = stateDir;
    this.pollMs = opts.pollMs ?? 1000;
  }

  // Reads every request synchronously, so the first page is complete, then follows changes.
  start(): void {
    this.scan();
    // fs.watch for quick pickup of new requests; polling for when requests/ doesn't
    // exist yet, or the filesystem doesn't report changes.
    this.timer = setInterval(() => {
      this.ensureWatcher();
      this.scan();
      this.readPlanning();
    }, this.pollMs);
    this.readPlanning();
    this.ensureWatcher();
  }

  close(): void {
    clearInterval(this.timer);
    this.watcher?.close();
    this.watcher = undefined;
    for (const r of this.requests.values()) {
      r.stop();
    }
    this.requests.clear();
  }

  listRequests(): RequestState[] {
    const out: RequestState[] = [];
    for (const r of this.requests.values()) {
      if (r.state) out.push(r.state);
    }
    return out;
  }

  planning(): PlanningPass | undefined {
    return this.pass;
  }
  private pass?: PlanningPass;
  private passMtime = 0;

  // A new pass changes a request's page only where an item's next job is held back, or where it saw the request's
  // latest event: those requests are told, the others aren't (a pass runs at every job's output).
  private readPlanning(): void {
    const path = planningPassPath(this.stateDir);
    const mtime = existsSync(path) ? statSync(path).mtimeMs : 0;
    if (mtime === this.passMtime) return;
    this.passMtime = mtime;
    let pass: PlanningPass | undefined;
    try {
      pass = readPlanningPass(this.stateDir);
    } catch {
      return; // replaced as it was read: the next poll reads it
    }
    const sign = (p: PlanningPass | undefined, r: RequestState) =>
      `${p !== undefined && r.updatedAt <= p.seenAt} ${(p?.held ?? []).filter((h) => h.request === r.id).map((h) => `${h.item} ${h.why}`).join()}`;
    const before = this.pass;
    this.pass = pass;
    for (const r of this.listRequests()) if (sign(before, r) !== sign(pass, r)) this.notify(r.id);
  }

  getRequest(id: RequestId): RequestState | undefined {
    return this.requests.get(id)?.state;
  }

  getEvents(id: RequestId): Event[] {
    return this.requests.get(id)?.events ?? [];
  }

  subscribe(onChange: (id: RequestId) => void): () => void {
    this.listeners.add(onChange);
    return () => {
      this.listeners.delete(onChange);
    };
  }

  private ensureWatcher(): void {
    const dir = join(this.stateDir, "requests");
    if (this.watcher || !existsSync(dir)) return;
    try {
      this.watcher = watch(dir, () => this.scan());
    } catch {
      // Out of inotify watches, or requests/ just removed: the poll covers it.
      return;
    }
    this.watcher.on("error", () => {
      this.watcher?.close();
      this.watcher = undefined;
    });
  }

  private scan(): void {
    const present = new Set(listRequests(this.stateDir).filter(isValidId));
    for (const id of present) {
      if (!this.requests.has(id)) this.track(id);
    }
    for (const [id, tracked] of this.requests) {
      if (present.has(id)) continue;
      tracked.stop();
      this.requests.delete(id);
      this.notify(id);
    }
  }

  // Every request stays watched and in memory, finished ones included: deliberate at
  // this scale (hundreds of requests, thousands of events each).
  private track(id: RequestId): void {
    const { events, offset } = readEventsFrom(this.stateDir, id, 0);
    const tracked: Tracked = { events, stop: () => {} };
    this.requests.set(id, tracked);
    this.refold(id, tracked);
    tracked.stop = tailEvents(
      this.stateDir,
      id,
      offset,
      (more) => {
        tracked.events.push(...more);
        this.refold(id, tracked);
      },
      {
        pollMs: this.pollMs,
        onRewrite: (all) => {
          tracked.events = all;
          this.refold(id, tracked);
        },
      },
    );
  }

  private refold(id: RequestId, tracked: Tracked): void {
    if (tracked.events.length === 0) return;
    tracked.state = foldEvents(tracked.events);
    this.notify(id);
  }

  private notify(id: RequestId): void {
    for (const l of this.listeners) {
      l(id);
    }
  }
}

// A directory made by hand under requests/ mustn't take the server down.
function isValidId(id: string): boolean {
  try {
    checkId(id, "request id");
    return true;
  } catch {
    return false;
  }
}

export class StateDirCommandSink implements CommandSink {
  readonly stateDir: string;
  constructor(stateDir: string) {
    this.stateDir = stateDir;
  }
  append(command: CommandInput): void {
    appendCommand(this.stateDir, command);
  }
  // The keys in commands.jsonl, read on from where the last call stopped: the file is the record, so a send that
  // reached the server before it restarted is found too.
  private keys = new Set<string>();
  private keysOffset = 0;
  sent(key: string): boolean {
    const { lines, offset } = readJsonLinesFrom(commandsPath(this.stateDir), this.keysOffset);
    for (const l of lines) {
      const k = pageKeyOf((l.value as { id?: unknown }).id);
      if (k) this.keys.add(k);
    }
    this.keysOffset = offset;
    return this.keys.has(key);
  }
  pending(): object[] {
    return readCommands(this.stateDir, loadCursor(this.stateDir))
      .commands.filter((c) => c.cmd !== "presence")
      .map(({ id: _id, v: _v, t: _t, ...rest }) => rest);
  }
}
