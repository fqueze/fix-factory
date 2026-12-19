// node src/orchestrator/main.ts [--dry-run]
//
// The loop of docs/ORCHESTRATOR.md. A tick runs on any change to commands.jsonl or the jobs
// directory, and at least every 30 s: execute new commands, record finished jobs (try.ts watch
// lines as they arrive), then start what next() asks for, within the caps, review comments first.
// Everything it knows comes from the state files, so it can be restarted at any time.
//
// --dry-run (or "dryRun" in the config): starts no agents, and passes --dry-run to every CLI,
// which then refuses try pushes and Phabricator or Bugzilla writes.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { toolsBin } from "../cli/tools.ts";
import { loadConfig } from "../config.ts";
import { delivered, sendToInbox } from "../agents/inbox.ts";
import { agentCommandProblem } from "../lib/agent-command.ts";
import { freeDiskGB, MIN_FREE_GB, WORKTREE_GB } from "../lib/disk.ts";
import { execOk } from "../lib/exec.ts";
import { fingerprinter } from "../lib/fingerprint.ts";
import type { Fingerprint } from "../state/approval.ts";
import { processNewCommands, readCommands } from "../state/commands.ts";
import { writeFileAtomic } from "../state/jsonl.ts";
import { planningPassPath, type PlanningPass } from "../state/planning-pass.ts";
import { eventsPath, listRequests, readEvents, readEventsFrom } from "../state/events.ts";
import { folder } from "../state/fold.ts";
import { cancelJob, jobDir, jobStatus, reconcile, type ExitInfo } from "../state/jobs.ts";
import type { Command, FactoryConfig, JobId, JobView, RequestId, RequestState } from "../types.ts";
import { expiredTasks } from "./cache.ts";
import { commandEffects } from "./commands.ts";
import { appendEventSafe } from "./event-data.ts";
import { handleWatchLines } from "./handlers.ts";
import { compiledRoom, pickEvictions, poolRoom } from "./pool.ts";
import { CANCELLED, itemWorktrees, LOST_TOGETHER, next, requestSummary, type Action, type Ctx, type WorktreeBuild } from "./next.ts";
import { artifactsDir, DEFAULT_PRIORITY, reportPath, shortHash, type JobPlan } from "./plan.ts";
import { commitExists, defaultCliCommand, finishJob, jsonLines, readOut, readReport, startPlan, type RunnerDeps } from "./runner.ts";
import { viewBuilder, type JobRecord, type View } from "./view.ts";
import { scriptChangedSince } from "./script-files.ts";

export const TICK_MS = 30_000;
// Claude Code rewrites ~/.claude.json as it starts, without a lock: agents starting together corrupted it (and lost
// your login). One agent starts at a time, this far apart; the others start at the next ticks.
export const AGENT_START_GAP_MS = 2_000;
export const PRESENCE_MS = 30 * 60_000;
const MAX_PLANNING_ROUNDS = 20;

export interface OrchestratorOptions {
  config: FactoryConfig;
  configPath: string;
  codeVersion: string;
  factoryRoot?: string;
  cliCommand?: (tool: string) => string[];
  commitExists?: (cwd: string, sha: string) => boolean;
  pathExists?: (cwd: string, path: string) => boolean;
  now?: () => number;
  dryRun?: boolean;
}

interface Loaded {
  s: RequestState;
  view: View;
}

// A request's fold, and what each tick asks of it, kept until its events change.
interface Fold {
  offset: number;
  fold: ReturnType<typeof folder>;
  views: ReturnType<typeof viewBuilder>;
  loaded?: Loaded;
  running: Set<JobId>; // its jobs started and not finished, as their events say
  worktrees?: { offset: number; list: ReturnType<typeof itemWorktrees> };
  undelivered?: { offset: number; list: RequestState["agentMessages"] };
}

export class Orchestrator {
  private readonly config: FactoryConfig;
  private readonly deps: RunnerDeps;
  private readonly now: () => number;
  private readonly fingerprint: Fingerprint;
  private readonly dryRun: boolean;
  private readonly watchOffsets = new Map<JobId, number>();
  private presenceTimes: number[] = [];
  private readonly folds = new Map<RequestId, Fold>();
  private readonly deferred: { request: RequestId; plan: JobPlan }[] = []; // commands' jobs waiting for their worktree
  private readonly planErrors = new Set<string>(); // failed:plan:<hash> keys raised by this process // visible=true presence commands, in order
  private ticking: Promise<void> | undefined;
  private again = false;
  // Planning every request (the periodic tick, your presence), not only those whose events changed (planOffsets) or
  // whose jobs were held: the planner's rules that depend on time or on you.
  private full = true;
  private readonly planOffsets = new Map<RequestId, number>();
  private heldRequests = new Set<RequestId>();
  private lastAgentStart = -Infinity;
  private startTimer: NodeJS.Timeout | undefined;
  // This planning pass's places in the worktree pool (config.worktreePool), and the idle worktrees picked to make room.
  private pool: { claim: (key: string, build?: WorktreeBuild) => boolean } | undefined;
  private evicting = new Set<string>();
  private watchers: FSWatcher[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(opts: OrchestratorOptions) {
    this.config = opts.config;
    this.now = opts.now ?? Date.now;
    this.fingerprint = fingerprinter(opts.config.firefoxRepo);
    this.dryRun = opts.dryRun ?? opts.config.dryRun;
    const factoryRoot = opts.factoryRoot ?? resolve(import.meta.dirname, "..", "..");
    this.deps = {
      config: opts.config,
      configPath: opts.configPath,
      factoryRoot,
      codeVersion: opts.codeVersion,
      cliCommand: opts.cliCommand ?? defaultCliCommand(factoryRoot),
      commitExists: opts.commitExists ?? commitExists,
      pathExists: opts.pathExists ?? ((cwd, path) => existsSync(join(cwd, path))),
    };
  }

  // Each request's fold goes on from where it stopped: only the lines appended since are read (reading them all
  // took seconds a round). Its state is the same object until they change it.
  private load(id: RequestId): Loaded {
    let f = this.folds.get(id);
    // Shorter than what was read: rewritten (a test's lost event), read again from the start.
    const size = statSync(eventsPath(this.config.stateDir, id)).size;
    if (f && size < f.offset) f = undefined;
    if (f?.loaded && size === f.offset) return f.loaded;
    const { events, offset } = readEventsFrom(this.config.stateDir, id, f?.offset ?? 0);
    if (f?.loaded && events.length === 0) return f.loaded;
    if (!f) {
      if (events.length === 0) throw new Error(`${id} has no events`);
      f = { offset: 0, fold: folder(events[0]), views: viewBuilder(), running: new Set() };
      this.folds.set(id, f);
    }
    f.fold.apply(events);
    f.views.apply(events);
    for (const e of events) {
      if (e.type === "job-started") f.running.add(e.job);
      else if (e.type === "job-finished") f.running.delete(e.job);
    }
    f.offset = offset;
    f.loaded = { s: f.fold.state(), view: f.views.view };
    return f.loaded;
  }

  // Its jobs still running: kept from its events, not found again among all its jobs (thousands) at each tick.
  private running(id: RequestId): JobView[] {
    const { s } = this.load(id);
    return [...this.folds.get(id)!.running].map((job) => s.jobs[job]).filter((j) => j.endedAt === undefined);
  }

  private allRunning(): { request: RequestId; job: JobView }[] {
    return this.requests().flatMap((request) => this.running(request).map((job) => ({ request, job })));
  }

  // Its items' worktrees, found again only once its events changed.
  private worktreesOf(id: RequestId): ReturnType<typeof itemWorktrees> {
    const { s, view } = this.load(id);
    const f = this.folds.get(id)!;
    if (f.worktrees?.offset !== f.offset) f.worktrees = { offset: f.offset, list: itemWorktrees(s, view, this.config.worktreesDir) };
    return f.worktrees.list;
  }

  // The pool's room this pass: worktreePool minus the items' worktrees there or being made, within what the disk has
  // room for. Each item worktree to make claims a place; the ones refused are this pass's demand.
  private openPool(): Map<string, WorktreeBuild> {
    const size = this.config.worktreePool ?? 2 * this.config.maxAgents;
    const present = this.requests().flatMap((id) => {
      const { s } = this.load(id);
      // One removed outside the factory (by hand) is no longer there; those you took over are yours, not the pool's.
      return this.worktreesOf(id).filter((w) => (!w.made || existsSync(join(this.config.worktreesDir, w.name))) && s.items[w.item]?.state !== "taken over");
    });
    for (const name of [...this.evicting]) if (!present.some((w) => w.name === name)) this.evicting.delete(name);
    const disk = Math.floor((freeDiskGB(this.config.worktreesDir) - MIN_FREE_GB) / WORKTREE_GB);
    const room = poolRoom(size, present.length, disk);
    const claimed = new Map<string, WorktreeBuild>();
    const demand = new Map<string, WorktreeBuild>();
    this.pool = {
      claim: (key, build = "artifact") => {
        if (claimed.has(key)) return true;
        if (claimed.size < room && compiledRoom(build, present, [...claimed.values()])) {
          claimed.set(key, build);
          return true;
        }
        // A compiled build's tree waits for one of its kind to be freed: only those are picked for it.
        demand.set(key, build);
        return false;
      },
    };
    this.poolPresent = present;
    return demand;
  }

  // As many idle worktrees as items wait for one, those unused the longest, are picked; their requests remove them
  // (pruneWorktrees) at the next pass. A pool over its size (made smaller) is brought back to it at once: else the
  // removals come one at a time, a pass apart, and the items wait for all of them.
  private closePool(demand: Map<string, WorktreeBuild>): void {
    if (!demand.size) return;
    const over = Math.max(0, this.poolPresent.length - (this.config.worktreePool ?? 2 * this.config.maxAgents));
    const more = pickEvictions(this.poolPresent, this.evicting, [...demand.values(), ...Array<WorktreeBuild>(over).fill("artifact")]);
    for (const name of more) this.evicting.add(name);
    if (more.length) this.again = true;
  }
  private poolPresent: ReturnType<typeof itemWorktrees> = [];

  // Once an hour, the cached logs no request needs any more go (cache.ts).
  private lastCachePrune = -Infinity;
  private pruneCache(): void {
    if (this.now() - this.lastCachePrune < 3_600_000) return;
    this.lastCachePrune = this.now();
    const dir = artifactsDir(this.config);
    if (!existsSync(dir)) return;
    const present = readdirSync(dir).map((task) => ({ task, madeAt: statSync(join(dir, task)).mtimeMs }));
    const requests = this.requests().map((id) => this.load(id).s);
    for (const task of expiredTasks(requests, present, this.now())) rmSync(join(dir, task), { recursive: true, force: true });
  }

  private requests(): RequestId[] {
    return listRequests(this.config.stateDir);
  }

  // Present: a visible page sent a presence command in the last 30 min. The streak starts at the
  // first of a run of presence commands less than 30 min apart.
  presence(): { present: boolean; since?: number } {
    const times = this.presenceTimes;
    const last = times.at(-1);
    if (last === undefined || this.now() - last > PRESENCE_MS) return { present: false };
    let i = times.length - 1;
    while (i > 0 && times[i] - times[i - 1] <= PRESENCE_MS) i--;
    return { present: true, since: times[i] };
  }

  private notePresence(c: Command): void {
    if (c.cmd !== "presence") return;
    if (c.visible) this.presenceTimes.push(Date.parse(c.t));
    this.full = true;
  }

  // A finished job's output and report never change: read once, not at every planning pass.
  private readonly endedFiles = { out: new Map<JobId, unknown>(), report: new Map<JobId, unknown>() };
  private ended<T>(s: RequestState, job: JobId, what: "out" | "report", read: () => T): T {
    if (s.jobs[job]?.endedAt === undefined) return read();
    const files = this.endedFiles[what];
    if (files.has(job)) return files.get(job) as T;
    const value = read();
    // Nothing yet (written after its end, by hand or a repair): read again next time.
    if (value !== undefined && value !== "") files.set(job, value);
    return value;
  }

  private ctx(s: RequestState, view: View): Ctx {
    // The other requests' items by test, read once per next(): it asks for test after test.
    let byTest: Map<string, { r: RequestState; item: RequestState["items"][string] }[]> | undefined;
    return {
      config: this.config,
      now: this.now(),
      presence: this.presence(),
      view,
      output: (job) => this.ended(s, job, "out", () => readOut(this.config, job)),
      plan: (job) => readPlan(this.config.stateDir, job),
      report: (job) => this.ended(s, job, "report", () => readReport(this.config, s.id, job)),
      scriptChanged: (job, since) => {
        const cli = readPlan(this.config.stateDir, job)?.cli;
        return cli !== undefined && cli.tool.endsWith(".ts") && scriptChangedSince(join(this.deps.factoryRoot, "src", "cli", cli.tool), since);
      },
      freeDiskGB: freeDiskGB(this.config.worktreesDir),
      ...(this.pool ? { claimWorktree: (key: string, build?: WorktreeBuild) => this.pool!.claim(`${s.id} ${key}`, build), evicting: this.evicting } : {}),
      fingerprint: this.fingerprint,
      activeRequests: () =>
        this.requests()
          .map((id) => this.load(id).s)
          .filter((r) => r.step !== "done" && r.kind !== "unrouted")
          .map((r) => ({ id: r.id, summary: requestSummary(r) })),
      // A test you handed back in the request this one was split from (or split off) stays handed back here.
      testElsewhere: (test, request) => {
        const self = this.load(request).s;
        const related = (r: RequestState) => r.id === self.splitFrom || r.splitFrom === request;
        if (!byTest) {
          byTest = new Map();
          for (const r of this.requests().map((id) => this.load(id).s)) {
            if (r.step === "done" || r.kind === "unrouted") continue;
            for (const item of Object.values(r.items)) for (const t of new Set(item.group.tests)) byTest.set(t, [...(byTest.get(t) ?? []), { r, item }]);
          }
        }
        return byTest.get(test)?.find(({ r, item }) => r.id !== request && (item.state !== "handed back" || related(r)))?.r.id;
      },
    };
  }

  // Startup: re-attach to running jobs, cancel orphaned ones (their step restarts through next()'s
  // retry), and count lost ones as failures.
  async startup(): Promise<void> {
    mkdirSync(join(this.config.stateDir, "jobs"), { recursive: true });
    for (const c of readCommands(this.config.stateDir, 0).commands) this.notePresence(c);
    const lost: [RequestId, JobId][] = [];
    for (const id of this.requests()) {
      for (const { job, status } of reconcile(this.config.stateDir, this.running(id))) {
        if (status.state === "orphaned") {
          await cancelJob(this.config.stateDir, job);
          this.fail(id, job, "orphaned at restart: cancelled, the step starts again");
        } else if (status.state === "lost") {
          lost.push([id, job]);
        } else if (status.state === "running" && readCancel(this.config.stateDir, job)) {
          // Being stopped when the factory went down: stopped again.
          this.cancel(job, readCancel(this.config.stateDir, job)!);
        }
      }
    }
    // Several gone at once: killed together while the factory was down, not by what they did.
    const error = lost.length >= 3 ? `${LOST_TOGETHER} (${lost.length}): no process and no exit.json` : "lost: no process and no exit.json";
    for (const [id, job] of lost) this.fail(id, job, error);
  }

  private fail(request: RequestId, job: JobId, error: string): void {
    const { s, view } = this.load(request);
    const rec = view.jobs.find((j) => j.job === job)!;
    finishJob(this.deps, s, view, rec, { exitCode: -1, endedAt: new Date(this.now()).toISOString(), error });
  }

  tick(full = false): Promise<void> {
    if (full) this.full = true;
    if (this.ticking) {
      this.again = true;
      return this.ticking;
    }
    this.ticking = (async () => {
      do {
        this.again = false;
        await processNewCommands(this.config.stateDir, (c) => this.execute(c));
        await this.collect();
        this.plan();
      } while (this.again);
      this.pruneCache();
    })().finally(() => {
      this.ticking = undefined;
    });
    return this.ticking;
  }

  // -------------------------------------------------------------------------
  // Commands

  // A command that fails is recorded as failed, so the cursor moves on and the loop goes on.
  private async execute(c: Command): Promise<void> {
    try {
      await this.executeCommand(c);
    } catch (e) {
      const detail = `failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500);
      process.stderr.write(`command ${c.id} (${c.cmd}) ${detail}\n`);
      if (c.request !== undefined && this.requests().includes(c.request)) {
        appendEventSafe(this.config.stateDir, { type: "command-executed", request: c.request, command: c.id, cmd: c.cmd, ok: false, detail });
      }
    }
  }

  private async executeCommand(c: Command): Promise<void> {
    if (c.cmd === "presence") {
      this.notePresence(c);
      return;
    }
    const request = c.request;
    const global = c.cmd === "tell-factory" && request === undefined;
    const all = global ? this.requests().map((id) => this.load(id).s) : [];
    if (all.some((s) => s.fromCommand === c.id)) return; // already executed
    const loaded = request !== undefined && this.requests().includes(request) ? this.load(request) : undefined;
    if (loaded?.view.executed.has(c.id)) return;
    const effects = commandEffects(c, {
      unroutable: all.filter((s) => s.kind === "unrouted" && s.step !== "done" && s.needsUser.some((n) => n.key.startsWith("failed:"))),
      config: this.config,
      state: loaded?.s,
      view: loaded?.view,
      exists: (id) => existsSync(join(this.config.stateDir, "requests", id)),
      fingerprint: this.fingerprint,
      // A report the review-send answers may be gone (a job from before reports were kept).
      report: (job) => (existsSync(reportPath(this.config, request!, job)) ? readReport(this.config, request!, job) : undefined),
      events: (id) => readEvents(this.config.stateDir, id),
      other: (id) => (existsSync(join(this.config.stateDir, "requests", id)) ? this.load(id).s : undefined),
      plan: (job) => readPlan(this.config.stateDir, job),
    });
    // The click is recorded as done once its job has started: the page never shows it done with nothing running (a
    // button back for a moment).
    const executed = effects.filter((e) => e.type === "event" && e.event.type === "command-executed");
    for (const e of [...effects.filter((e) => !executed.includes(e)), ...executed]) {
      switch (e.type) {
        case "event":
          appendEventSafe(this.config.stateDir, e.event.type === "request-created" ? { ...e.event, t: c.t } : e.event);
          break;
        // A retry waits like any job for its worktree to be free; a job outside worktrees starts now.
        case "start":
          // An agent waits its turn too (AGENT_START_GAP_MS): eighteen retries clicked together started together.
          if (inWorktree(this.config, e.plan) || e.plan.kind === "agent") this.deferred.push({ request: e.request ?? loaded!.s.id, plan: e.plan });
          else this.start(e.request ?? loaded!.s.id, e.plan);
          break;
        case "cancel":
          this.cancel(e.job, { error: CANCELLED });
          break;
        case "start-now":
          this.plan(e.request);
          break;
        case "allow-push":
          mkdirSync(join(this.config.stateDir, "allow-push"), { recursive: true });
          writeFileSync(join(this.config.stateDir, "allow-push", e.sessionId), new Date(this.now()).toISOString() + "\n");
          break;
        case "inbox":
          sendToInbox(this.config.stateDir, e.session, e.message);
          break;
        case "copy-report": {
          // Only agents that succeeded have one.
          const from = reportPath(this.config, e.from, e.job);
          if (existsSync(from)) {
            mkdirSync(dirname(reportPath(this.config, e.to, e.job)), { recursive: true });
            copyFileSync(from, reportPath(this.config, e.to, e.job));
          }
          break;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Finished jobs

  // The try watches running: their out.log's lines are a push's progress.
  private tryWatches = new Set<JobId>();

  private async collect(): Promise<void> {
    this.tryWatches = new Set(this.allRunning().filter(({ job }) => job.kind === "try-watch").map(({ job }) => job.job));
    for (const id of this.requests()) {
      // Your messages its agents got since (inbox.ts): before their runs' ends, which resume them with the others.
      for (const m of this.undelivered(id)) {
        const at = delivered(this.config.stateDir, m.session).get(m.msg);
        if (at) appendEventSafe(this.config.stateDir, { type: "agent-message-delivered", request: id, msg: m.msg, at });
      }
      const running = this.running(id);
      for (const j of running) {
        const status = jobStatus(this.config.stateDir, j.job, j);
        const { s, view } = this.load(id);
        const rec = view.jobs.find((r) => r.job === j.job)!;
        if (rec.kind === "try-watch" && status.state !== "orphaned") this.readWatch(s, view, rec);
        if (status.state === "finished") {
          this.watchOffsets.delete(j.job);
          const fresh = this.load(id);
          const cancelled = readCancel(this.config.stateDir, j.job);
          try {
            finishJob(this.deps, fresh.s, fresh.view, rec, cancelled ? { exitCode: cancelled.exitCode ?? status.exitCode, endedAt: status.endedAt, error: cancelled.error } : (status satisfies ExitInfo));
          } catch (e) {
            // This job fails; the loop and the other jobs go on.
            appendEventSafe(this.config.stateDir, { type: "job-finished", request: id, job: j.job, exitCode: status.exitCode, durationMs: 0, error: `recording the job failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 1500) });
          }
        } else if (status.state === "lost") {
          this.fail(id, j.job, readCancel(this.config.stateDir, j.job)?.error ?? "lost: no process and no exit.json");
        } else if (status.state === "orphaned") {
          this.cancel(j.job, readCancel(this.config.stateDir, j.job) ?? { error: "orphaned: cancelled, the step starts again", exitCode: -1 });
        }
      }
    }
  }

  // Stops a job without waiting for it (SIGTERM, SIGKILL 5 s later if it's still there): its end is recorded once its
  // process is gone, by collect, with the error given (cancel.json, which a restart reads too).
  private readonly cancelling = new Set<JobId>();
  private cancel(job: JobId, how: Cancel): void {
    writeFileAtomic(cancelPath(this.config.stateDir, job), JSON.stringify(how) + "\n");
    if (this.cancelling.has(job)) return;
    this.cancelling.add(job);
    void cancelJob(this.config.stateDir, job)
      .catch((e: unknown) => process.stderr.write(`cancelling ${job} failed: ${e instanceof Error ? e.stack : String(e)}\n`))
      .finally(() => {
        this.cancelling.delete(job);
        void this.tick();
      });
  }

  private undelivered(id: RequestId): RequestState["agentMessages"] {
    const { s } = this.load(id);
    const f = this.folds.get(id)!;
    if (f.undelivered?.offset !== f.offset) f.undelivered = { offset: f.offset, list: s.agentMessages.filter((x) => x.delivered === undefined) };
    return f.undelivered.list;
  }

  private readWatch(s: RequestState, view: View, rec: JobRecord): void {
    const text = readOut(this.config, rec.job);
    const { lines, next: offset } = jsonLines(text, this.watchOffsets.get(rec.job) ?? 0);
    this.watchOffsets.set(rec.job, offset);
    if (lines.length === 0) return;
    for (const e of handleWatchLines(s, view, rec.purpose.push!, lines)) appendEventSafe(this.config.stateDir, e);
  }

  // -------------------------------------------------------------------------
  // Planning

  private start(request: RequestId, plan: JobPlan): void {
    // A dry run starts no agent, and no raw command: those can't be given --dry-run.
    if (this.dryRun && (plan.agent || plan.cmd)) {
      const text = `Dry run: ${plan.name} not started (${plan.purpose.key}).`;
      if (!this.load(request).s.notes.some((n) => n.text === text)) appendEventSafe(this.config.stateDir, { type: "note", request, text });
      return;
    }
    const job = startPlan(this.deps, request, this.dryRun ? withDryRun(plan) : plan);
    if (plan.kind === "try-watch") this.tryWatches.add(job);
  }

  private planningFailed(request: RequestId, e: unknown): void {
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 500);
    process.stderr.write(`planning ${request} failed: ${e instanceof Error ? e.stack : message}\n`);
    const key = `failed:plan:${shortHash([message])}`;
    if (this.planErrors.has(key)) return;
    this.planErrors.add(key);
    appendEventSafe(this.config.stateDir, { type: "note", request, text: `The orchestrator can't plan this request: ${message}` });
    appendEventSafe(this.config.stateDir, { type: "needs-user", request, key, action: "The orchestrator can't plan this request", detail: message });
  }

  // Runs next() for every request (or one, for start-now, which also skips the caps) until it
  // stops writing events, then starts its jobs within the caps.
  plan(only?: RequestId): void {
    const demand = this.openPool();
    // Each request's starts from its latest round: a round plans again only the requests the one before wrote to.
    const startsOf = new Map<RequestId, { request: RequestId; plan: JobPlan }[]>();
    // When the round that saw every request's events as they are began: an event after it, planning hasn't seen yet.
    let seenAt = this.now();
    // Those whose events changed since they were last planned, or whose jobs were held; all of them on a full pass.
    const full = this.full;
    this.full = false;
    const changed = (id: RequestId) => {
      this.load(id);
      return this.folds.get(id)?.offset !== this.planOffsets.get(id);
    };
    const known = new Set(this.requests());
    let todo = only ? [only] : [...known].filter((id) => full || this.heldRequests.has(id) || changed(id));
    for (let round = 0; round < MAX_PLANNING_ROUNDS && todo.length; round++) {
      seenAt = this.now();
      const wroteTo = new Set<RequestId>();
      for (const id of todo) {
        const starts: { request: RequestId; plan: JobPlan }[] = [];
        startsOf.set(id, starts);
        try {
          const { s, view } = this.load(id);
          const actions: Action[] = next(s, this.ctx(s, view));
          // It plans again: its earlier "can't plan" ⚑ is over.
          for (const n of s.needsUser.filter((x) => x.key.startsWith("failed:plan:"))) {
            appendEventSafe(this.config.stateDir, { type: "user-done", request: id, key: n.key, byFactory: true });
            this.planErrors.delete(n.key);
          }
          let wrote = false;
          for (const a of actions) {
            if (a.type === "event") {
              appendEventSafe(this.config.stateDir, a.event);
              wrote = true;
              if (a.event.request !== id) wroteTo.add(a.event.request);
            } else {
              starts.push({ request: id, plan: a.plan });
            }
          }
          if (wrote) wroteTo.add(id);
          else this.planOffsets.set(id, this.folds.get(id)!.offset);
        } catch (e) {
          // One request's trouble doesn't stop the others; it shows on its page, once per error.
          this.planningFailed(id, e);
        }
      }
      // And those made meanwhile (a request planning made: a split, a routed text), and, after a round that wrote, text
      // still to route: route-request is given the other requests as they are. Not the others: one event re-planned
      // every request, two seconds a tick.
      const routing = wroteTo.size ? [...startsOf.keys()].filter((id) => !wroteTo.has(id) && this.load(id).s.kind === "unrouted") : [];
      const made = this.requests().filter((id) => !known.has(id));
      for (const id of made) known.add(id);
      todo = only ? [...wroteTo].filter((id) => id === only) : [...new Set([...wroteTo, ...routing, ...made])];
    }
    let starts = [...startsOf.values()].flat();
    this.closePool(demand);
    // Commands' jobs (a retry…) first; they skip the caps but not the worktree lock. The retry reopened its key,
    // so next() plans it too: the retry's job (an agent resumed where it stopped) is the one that runs.
    const retried = new Set(this.deferred.map((d) => `${d.request} ${d.plan.purpose.key}`));
    starts = starts.filter((st) => !retried.has(`${st.request} ${st.plan.purpose.key}`));
    const lock = this.startDeferred(only);
    const running = this.allRunning();
    let agents = running.filter(({ job }) => job.kind === "agent").length;
    let builds = running.filter(({ job }) => job.kind === "build").length;
    starts = fairOrder(starts, running.filter(({ job }) => job.kind === "agent").map(({ request }) => request));
    // The jobs planned but not started this pass, and why: the page tells those from an item nothing will start for.
    const held: PlanningPass["held"] = this.deferred.map((d) => ({ request: d.request, item: d.plan.item, key: d.plan.purpose.key, why: "worktree busy" }));
    const hold = (request: RequestId, plan: JobPlan, why: PlanningPass["held"][number]["why"]) => held.push({ request, item: plan.item, key: plan.purpose.key, why });
    for (const { request, plan } of starts) {
      if (!only && plan.kind === "agent" && agents >= this.config.maxAgents) {
        hold(request, plan, "agent cap");
        continue;
      }
      if (!only && plan.kind === "build" && builds >= this.config.maxBuilds) {
        // Only a new item's: the state of one under way is what the planner goes on from (an item waiting for a try
        // repro whose worktree's rebuild was held became "waiting for a build slot", and nothing planned it again).
        if (plan.item && this.load(request).s.items[plan.item].state === "not started") {
          appendEventSafe(this.config.stateDir, { type: "item-state", request, item: plan.item, state: "waiting for a build slot" });
        }
        hold(request, plan, "build cap");
        continue;
      }
      if (plan.kind === "agent" && !this.agentMayStart()) {
        hold(request, plan, "agent start gap");
        continue;
      }
      if (!lock(plan)) {
        hold(request, plan, "worktree busy");
        continue;
      }
      if (plan.kind === "agent") {
        agents++;
        this.lastAgentStart = this.now();
      }
      if (plan.kind === "build") builds++;
      this.start(request, plan);
    }
    if (!only) {
      this.heldRequests = new Set(held.map((h) => h.request));
      writeFileAtomic(planningPassPath(this.config.stateDir), JSON.stringify({ seenAt: new Date(seenAt).toISOString(), held } satisfies PlanningPass) + "\n");
    }
  }

  // Whether an agent may start now (AGENT_START_GAP_MS since the last one started); if not, a tick comes once it may.
  private agentMayStart(): boolean {
    const wait = this.lastAgentStart + (this.config.agentStartGapMs ?? AGENT_START_GAP_MS) - this.now();
    if (wait <= 0) return true;
    this.startTimer ??= setTimeout(() => {
      this.startTimer = undefined;
      void this.tick();
    }, wait);
    return false;
  }

  // Commands' jobs whose worktree is free; the lock, with them in it, for the jobs started after them.
  private startDeferred(only?: RequestId): (plan: JobPlan) => boolean {
    const lock = worktreeLock(this.config, this.allRunning().map(({ job }) => job));
    for (const d of this.deferred.filter((d) => !only || d.request === only)) {
      if (d.plan.kind === "agent" && !this.agentMayStart()) continue;
      if (!lock(d.plan)) continue;
      if (d.plan.kind === "agent") this.lastAgentStart = this.now();
      this.deferred.splice(this.deferred.indexOf(d), 1);
      this.start(d.request, d.plan);
    }
    return lock;
  }

  // -------------------------------------------------------------------------
  // The process

  run(): void {
    const kick = () => {
      this.tick().catch((e: unknown) => process.stderr.write(`tick failed: ${e instanceof Error ? e.stack : String(e)}\n`));
    };
    this.watchers.push(watch(this.config.stateDir, (_t, name) => name === "commands.jsonl" && kick()));
    // A job's end, and a try watch's progress lines; not an agent's output, which streams all along: a pass at each of
    // its lines kept the loop planning without a break, and your clicks waited for it.
    this.watchers.push(watch(join(this.config.stateDir, "jobs"), { recursive: true }, (_t, name) => (name?.endsWith("exit.json") || (name?.endsWith("out.log") && this.tryWatches.has(dirname(name)))) && kick()));
    // An agent that got your message: the page says so.
    mkdirSync(join(this.config.stateDir, "inbox"), { recursive: true });
    this.watchers.push(watch(join(this.config.stateDir, "inbox"), (_t, name) => name?.endsWith(".delivered") && kick()));
    this.timer = setInterval(() => this.tick(true).catch((e: unknown) => process.stderr.write(`tick failed: ${e instanceof Error ? e.stack : String(e)}\n`)), TICK_MS);
    kick();
  }

  stop(): void {
    for (const w of this.watchers) w.close();
    this.watchers = [];
    clearInterval(this.timer);
    clearTimeout(this.startTimer);
  }
}

// One job at a time changes or reads a worktree's checkout (a push detaches it at the approved commits): the
// returned function takes a plan's worktree, or says it's busy and the plan waits for a later tick. Authors work
// in their own worktrees.
// A script or build in a worktree: one at a time there. Of agents, only resolve-conflict holds it: it works on the
// cherry-pick a script left in progress, which any other script there would refuse.
type Locking = { kind: JobPlan["kind"]; cwd: string; purpose?: { what: string } };

function inWorktree(config: FactoryConfig, j: Locking): boolean {
  return (j.kind !== "agent" || j.purpose?.what === "resolve") && j.cwd.startsWith(join(config.worktreesDir, "/"));
}

export function worktreeLock(config: FactoryConfig, running: Locking[]): (plan: Locking) => boolean {
  const busy = new Set(running.filter((j) => inWorktree(config, j)).map((j) => j.cwd));
  return (plan) => {
    if (!inWorktree(config, plan)) return true;
    if (busy.has(plan.cwd)) return false;
    busy.add(plan.cwd);
    return true;
  };
}

// The CLIs that go through runCli take --dry-run, before any "--" (after it, try.ts passes
// everything to mach try). lint-text.ts has no side effect and no such flag.
export function withDryRun(plan: JobPlan): JobPlan {
  if (!plan.cli || !plan.cli.tool.endsWith(".ts") || plan.cli.tool === "lint-text.ts") return plan;
  const args = [...plan.cli.args];
  const end = args.indexOf("--");
  args.splice(end === -1 ? args.length : end, 0, "--dry-run");
  return { ...plan, cli: { ...plan.cli, args } };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { "dry-run": { type: "boolean" } } });
  const configPath = resolve(process.env.FACTORY_CONFIG ?? "factory.config.json");
  const config = loadConfig(configPath);
  // Not started without the command every agent runs with: each would fail.
  const problem = agentCommandProblem(config.claudeCommand, [config.firefoxRepo, config.worktreesDir, config.stateDir]);
  if (problem) {
    process.stderr.write(`${problem}\n`);
    process.exit(1);
  }
  // The factory's own tools (tools.ts update) for its scripts too: failures.ts runs fx-tests.
  process.env.PATH = `${toolsBin(config.stateDir)}${delimiter}${process.env.PATH ?? ""}`;
  const factoryRoot = resolve(import.meta.dirname, "..", "..");
  const codeVersion = (await execOk(["git", "rev-parse", "HEAD"], { cwd: factoryRoot })).trim();
  const o = new Orchestrator({ config, configPath, codeVersion, factoryRoot, dryRun: values["dry-run"] ?? config.dryRun });
  await o.startup();
  o.run();
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      o.stop();
      process.exit(0);
    });
  }
}

// A job stopped on purpose: the error its end is recorded with, and its exit code when not its process's.
interface Cancel {
  error: string;
  exitCode?: number;
}
const cancelPath = (stateDir: string, job: JobId) => join(jobDir(stateDir, job), "cancel.json");
function readCancel(stateDir: string, job: JobId): Cancel | undefined {
  return existsSync(cancelPath(stateDir, job)) ? (JSON.parse(readFileSync(cancelPath(stateDir, job), "utf8")) as Cancel) : undefined;
}

// What a job was started with, its input files included.
function readPlan(stateDir: string, job: JobId): JobPlan | undefined {
  const path = join(jobDir(stateDir, job), "plan.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as JobPlan) : undefined;
}

// By priority; among agents of the same priority, the request with the fewest agents running (counting those it starts
// before) goes first, so a request with many items doesn't take every slot that frees up.
export function fairOrder<T extends { request: RequestId; plan: JobPlan }>(starts: T[], runningAgents: RequestId[]): T[] {
  const count = new Map<RequestId, number>();
  for (const r of runningAgents) count.set(r, (count.get(r) ?? 0) + 1);
  const left = [...starts];
  const out: T[] = [];
  while (left.length) {
    let best = 0;
    for (let i = 1; i < left.length; i++) {
      const a = left[i], b = left[best];
      const pa = a.plan.priority ?? DEFAULT_PRIORITY, pb = b.plan.priority ?? DEFAULT_PRIORITY;
      if (pa !== pb ? pa < pb : a.plan.kind === "agent" && b.plan.kind === "agent" && (count.get(a.request) ?? 0) < (count.get(b.request) ?? 0)) best = i;
    }
    const [next] = left.splice(best, 1);
    if (next.plan.kind === "agent") count.set(next.request, (count.get(next.request) ?? 0) + 1);
    out.push(next);
  }
  return out;
}
