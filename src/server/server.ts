import { execFile, spawnSync } from "node:child_process";
import { freeDiskGB as diskFree } from "../lib/disk.ts";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { homedir } from "node:os";
import { gzipSync } from "node:zlib";
import { isAbsolute, join, relative, resolve } from "node:path";
import { findTranscript, parseStreamJson } from "../agents/run.ts";
import { toolsBin, viewerCommand } from "../cli/tools.ts";
import { jobDir } from "../state/jobs.ts";
import type { FactoryConfig, JobView, PatchView, PushView, RequestState } from "../types.ts";
import { HostCheck } from "./host-check.ts";
import { commandsFromForm, validateCommand } from "./commands.ts";
import { buildActivity, conversationOf, type Activity } from "../view/model/activity.ts";
import { enterBugUrl, renderScope } from "../view/model/common.ts";
import { AGENT_PATH } from "../view/html/links.ts";
import { buildFeedback, readFeedback } from "../view/model/feedback.ts";
import { buildStrip, onTry } from "../view/model/overview.ts";
import { buildRequestProfile } from "./request-profile.ts";
import type { NetEntry } from "../lib/netlog.ts";
import { buildPatchView, buildPushView, buildStackReview, isRevName, type ReviewCommit, type Served } from "./stack-review.ts";
import { commitAnnotation, gitIn, type AnnotationIo } from "./review-annotations.ts";
import { reviewApi, reviewPages, type ReviewPages } from "./review-pages.ts";
import { fingerprintLater, fingerprintNow } from "../lib/fingerprint.ts";
import { GitAnswers, namesShasOnly } from "./git-answers.ts";
import { Spawner } from "../lib/spawner.ts";
import type { Fingerprint } from "../state/approval.ts";
import { filedBugs, matchFiledBugs, settledKeys, type FiledBug, type PendingDraft } from "./bug-match.ts";
import { AGENT_FILES, agentFileModel, agentFilePath, itemFilePath, type AgentFile } from "./agent-files.ts";
import { currentModule, reviewLibFile } from "./review-lib.ts";
import { buildPushTasks } from "../view/model/tasks.ts";
import { defaultDeps, fetchJobs, fetchPush, type DryRunResult, type TreeherderJob } from "../cli/try.ts";
import { dryRunJobs, type TryJob } from "../cli/task-set.ts";
import { pageCommandId, type CommandInput } from "../state/commands.ts";
import type { CommandSink, StateSource } from "./state-source.ts";
import { runDir, runExit, sendInput, startRun } from "../cli/mozphab.ts";
import { mozPhabCommand, mozPhabReorgCommand, reorgStack } from "../view/model/flags.ts";
import type { ModelEnv } from "../view/model/env.ts";
import { buildRequestModel, modelVersion, type RequestModel } from "../view/model/request.ts";
import { patchExtras } from "../view/model/bodies.ts";
import { pushExtras } from "../view/model/pushes.ts";
import { overviewOrder } from "../view/model/summary.ts";
import { jsonDiff } from "../view/html/json-diff.ts";

export interface ServerOptions {
  config: Pick<FactoryConfig, "port" | "profilerOrigin" | "profilerPort" | "stackViewerCommand" | "mozPhabCommand" | "stateDir" | "maxAgents" | "maxWorktrees" | "maxBuilds" | "allowedHosts" | "bugzillaEmail" | "worktreesDir" | "firefoxRepo"> & Partial<Pick<FactoryConfig, "baseRef" | "claudeCommand">>;
  state: StateSource;
  sink: CommandSink;
  now?: () => number;
  machineName?: string; // os.hostname() by default
  homeDir?: string; // where agent transcripts are, under .claude/projects; os.homedir() by default
  claudeProfiler?: string | null; // its main module, null when not installed; the factory's own by default
  mozbuildStateDir?: string; // where mach caches try task sets; $MOZBUILD_STATE_PATH or ~/.mozbuild by default
  fetch?: typeof fetch; // for Bugzilla, the bugs you filed; the global fetch by default
  treeherderJobs?: (rev: string) => Promise<TreeherderJob[]>; // a try push's runs; read from Treeherder by default
  shell?: string; // the shell moz-phab runs in, interactive ($SHELL by default)
}

// The part of claude-profiler's library API the agent profile uses (see docs/research/tools.md).
interface Profiler {
  readJsonlFile(path: string): unknown[];
  createFirefoxProfile(entries: unknown[]): unknown;
  sessionCost?(entries: unknown[]): number; // in versions since f0a2267
}

// The factory's claude-profiler (tools.ts update): its command is a link to its main module. Missing until the
// first update.
// A job's network requests (net.jsonl, written by its script): none when it made none.
function netEntries(stateDir: string, job: string): NetEntry[] {
  const file = join(jobDir(stateDir, job), "net.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as NetEntry);
}

function findClaudeProfiler(stateDir: string): string | null {
  try {
    return realpathSync(join(toolsBin(stateDir), "claude-profiler"));
  } catch {
    return null;
  }
}

export type FactoryServer = Server & { sseClientCount(): number };

const HEARTBEAT_MS = 30_000;

const STATIC: Record<string, { file: string; type: string }> = {
  "/client.js": { file: "client.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
  "/bug-watch.js": { file: "bug-watch.js", type: "text/javascript; charset=utf-8" },
  "/send.js": { file: "send.js", type: "text/javascript; charset=utf-8" },
};

// A module of src/view/, as the browser runs it: read again when it changed (the factory runs its working tree).
const viewModules = new Map<string, { mtimeMs: number; text: string }>();
function viewModule(rel: string): string {
  const file = join(import.meta.dirname, "..", "view", rel);
  let mtimeMs: number;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    throw new HttpError(404, "no such module");
  }
  const kept = viewModules.get(rel);
  if (kept?.mtimeMs === mtimeMs) return kept.text;
  const text = stripTypeScriptTypes(readFileSync(file, "utf8"));
  viewModules.set(rel, { mtimeMs, text });
  return text;
}

const MAX_BODY = 1 << 20;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createFactoryServer(opts: ServerOptions): FactoryServer {
  const now = opts.now ?? Date.now;
  const homeDir = opts.homeDir ?? homedir();
  const hosts = new HostCheck(opts.config.allowedHosts ?? [], opts.machineName);
  void hosts.addFqdn(opts.machineName);
  const bootId = String(now());
  // client.js reloads a page served by an earlier run of the server once it hears this one's id.
  const stackViewer = opts.config.stackViewerCommand ?? viewerCommand(opts.config.stateDir, "stack-viewer");
  const shell = () => readFileSync(join(import.meta.dirname, "shell.html"), "utf8").replace("<body>", `<body data-boot="${bootId}">`);
  // The jobs of dry runs that didn't record them, by dry run job: reading a task set takes a while.
  const pushJobs = new Map<string, TryJob[] | undefined>();
  const pushCommits = new Map<string, { sha: string; subject: string }[]>();
  // A made push's runs on Treeherder, read when its jobs are shown: again after 30 s while it runs, never once it ended.
  const pushRuns = new Map<string, { at: number; final: boolean; runs: Promise<TreeherderJob[]> }>();
  const readRuns =
    opts.treeherderJobs ??
    (async (rev: string) => {
      const deps = defaultDeps();
      const push = await fetchPush(deps, rev);
      return push ? fetchJobs(deps, push.id) : [];
    });
  const runsOf = async (p: PushView): Promise<TreeherderJob[] | undefined> => {
    const cached = pushRuns.get(p.rev!);
    const now = Date.now();
    if (!cached || (!cached.final && now - cached.at > 30_000)) pushRuns.set(p.rev!, { at: now, final: p.result !== undefined, runs: readRuns(p.rev!) });
    try {
      return await pushRuns.get(p.rev!)!.runs;
    } catch {
      // Unreadable now: the jobs show uncoloured, and the next look reads them again.
      pushRuns.delete(p.rev!);
      return undefined;
    }
  };
  // The latest dry run of a push says what it would run and carry.
  function pushDryRun(requestId: string, pushId: string) {
    const request = getRequest(decodeURIComponent(requestId));
    const push = request.pushes[decodeURIComponent(pushId)];
    const dry = push && Object.values(request.jobs).findLast((j) => j.purpose?.push === push.id && j.name.startsWith("try.ts dry-run") && j.exitCode === 0);
    const out = dry && join(opts.config.stateDir, "jobs", dry.job, "out.log");
    if (!dry || !out || !existsSync(out)) {
      throw new HttpError(404, "no dry run for this push");
    }
    return { dry, d: JSON.parse(readFileSync(out, "utf8")) as DryRunResult };
  }
  const mozbuild = opts.mozbuildStateDir ?? process.env.MOZBUILD_STATE_PATH ?? join(homedir(), ".mozbuild");
  const runDirOf = (id: string) => {
    try {
      const dir = runDir(opts.config.stateDir, id);
      if (existsSync(join(dir, "run.json"))) return dir;
    } catch {}
    throw new HttpError(404, `no such moz-phab run: ${id}`);
  };
  const sseClients = new Set<ServerResponse>();
  const broadcast = (data: string) => {
    for (const res of sseClients) {
      res.write(data);
    }
  };
  // A request's model, kept for its folded state: built again once it changed. Its version goes to the pages (a model
  // event) as soon as the change is folded, with what changed since the version they were last told (a diff they apply
  // to the model they hold, or to the request's line in the overview).
  const models = new WeakMap<RequestState, { model: RequestModel; version: string }>();
  function modelOf(r: RequestState): { model: RequestModel; version: string } {
    let m = models.get(r);
    if (!m) {
      const model = buildRequestModel(r, modelEnv());
      models.set(r, (m = { model, version: modelVersion(model) }));
    }
    return m;
  }
  const told = new Map<string, { model: RequestModel; version: string }>();
  // Changes folded in the same turn of the event loop (several requests' lines read at once) make one model each.
  const toTell = new Set<string>();
  function tellModel(id: string): void {
    if (!sseClients.size) return;
    if (!toTell.size) setImmediate(tellModels);
    toTell.add(id);
  }
  function tellModels(): void {
    for (const id of toTell) {
      const r = opts.state.getRequest(id);
      if (!r) continue;
      const now = modelOf(r);
      const before = told.get(id);
      if (before?.version === now.version) continue;
      told.set(id, now);
      const diff = before ? { from: before.version, diff: jsonDiff(before.model, now.model) } : {};
      broadcast(`event: model\ndata: ${JSON.stringify({ request: id, version: now.version, ...diff })}\n\n`);
    }
    toTell.clear();
  }
  const unsubscribe = opts.state.subscribe((id) => {
    broadcast(`event: changed\ndata: ${JSON.stringify(id)}\n\n`);
    tellModel(id);
    prepareLater(id);
  });
  // Keeps idle connections from being dropped by proxies, finds dead clients, and lets pages notice a dead
  // connection (a laptop waking up): an event they see, not a comment.
  const heartbeat = setInterval(() => broadcast("event: ping\ndata: \n\n"), HEARTBEAT_MS);
  heartbeat.unref();

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) {
        process.stderr.write(`${req.method} ${req.url}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
      }
      if (!res.headersSent) {
        send(res, status, wantsJson(req) ? "application/json" : "text/plain; charset=utf-8", wantsJson(req) ? JSON.stringify({ error: errorMessage(e) }) : errorMessage(e));
      } else {
        res.end();
      }
    });
  });
  // An open event stream would keep close() waiting forever.
  const close = server.close.bind(server);
  const factoryServer = Object.assign(server, {
    sseClientCount: () => sseClients.size,
    close(callback?: (err?: Error) => void) {
      unsubscribe();
      closed = true;
      spawner.stop();
      clearInterval(heartbeat);
      toTell.clear();
      for (const res of sseClients) {
        res.end();
      }
      sseClients.clear();
      return close(callback);
    },
  });

  // Worktrees share the main checkout's objects: a removed worktree's commits are still there. Commits never change.
  // Read after the render that asked, all of them in one git run that doesn't hold up the pages (a restart has none
  // yet, and a page has hundreds of patches): their rows show them from the next render on.
  const diffStats = new Map<string, { added: number; removed: number } | undefined>();
  const statsWanted = new Set<string>();
  function diffStat(p: PatchView): { added: number; removed: number } | undefined {
    if (!diffStats.has(p.sha) && !statsWanted.has(p.sha)) {
      if (!statsWanted.size) setImmediate(readDiffStats);
      statsWanted.add(p.sha);
    }
    return diffStats.get(p.sha);
  }
  function readDiffStats(): void {
    const shas = [...statsWanted];
    const done = (stats: Map<string, { added: number; removed: number } | undefined>) => {
      for (const sha of shas) {
        // One asked for by a short sha: found under its own.
        diffStats.set(sha, stats.get(sha) ?? [...stats].find(([k]) => k.startsWith(sha))?.[1]);
        statsWanted.delete(sha);
      }
      // Models show them: those of the requests with these patches are built again.
      const read = new Set(shas);
      for (const r of opts.state.listRequests()) {
        if (!Object.values(r.patches).some((p) => read.has(p.sha))) continue;
        models.delete(r);
        tellModel(r.id);
      }
    };
    execFile("git", ["show", "--numstat", "--format=%H", ...shas], { cwd: opts.config.firefoxRepo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
      // One commit gone (its sha mistyped in a report) fails them all: each alone then.
      if (error && shas.length > 1) {
        let left = shas.length;
        const each = new Map<string, { added: number; removed: number } | undefined>();
        for (const sha of shas) {
          execFile("git", ["show", "--numstat", "--format=%H", sha], { cwd: opts.config.firefoxRepo, encoding: "utf8" }, (e, out) => {
            if (!e) for (const [k, v] of numstats(out)) each.set(k, v);
            if (--left === 0) done(each);
          });
        }
        return;
      }
      done(error ? new Map() : numstats(stdout));
    });
  }
  // "<sha>", a blank line, then a row per file: added, removed (binary files count "-").
  function numstats(out: string): Map<string, { added: number; removed: number }> {
    const stats = new Map<string, { added: number; removed: number }>();
    let cur: { added: number; removed: number } | undefined;
    for (const line of out.split("\n")) {
      if (/^[0-9a-f]{40}$/.test(line)) stats.set(line, (cur = { added: 0, removed: 0 }));
      else if (cur && line) {
        const [a, d] = line.split("\t").map(Number);
        cur.added += a || 0;
        cur.removed += d || 0;
      }
    }
    return stats;
  }

  // A commit's diff never changes: kept, up to a bound. Each fold opened renders the request's waiting pushes, whose new
  // patches' diffs took git seconds a time.
  const diffs = new Map<string, string | undefined>();
  function commitDiff(sha: string): string | undefined {
    if (!diffs.has(sha)) {
      const out = spawnSync("git", ["show", "--format=", sha], { cwd: opts.config.firefoxRepo, encoding: "utf8", maxBuffer: 64 << 20 });
      diffs.set(sha, out.status === 0 ? out.stdout : undefined);
      if (diffs.size > 500) diffs.delete(diffs.keys().next().value!);
    }
    return diffs.get(sha);
  }

  // A commit's subject (a DEBUG commit's, which the state has only by its sha): worktrees share the repository's objects.
  const titles = new Map<string, string | undefined>();
  function commitTitle(sha: string): string | undefined {
    if (!titles.has(sha)) {
      const out = spawnSync("git", ["log", "-1", "--format=%s", sha], { cwd: opts.config.firefoxRepo, encoding: "utf8" });
      titles.set(sha, out.status === 0 ? out.stdout.trim() || undefined : undefined);
    }
    return titles.get(sha);
  }

  // The Treeherder link mach try prints once Lando took the push (its landoCommitID), from the push job's logs.
  function landoUrl(job: JobView): string | undefined {
    for (const log of ["err.log", "out.log"]) {
      try {
        const m = /https:\/\/treeherder\.mozilla\.org\/jobs\?repo=try&landoInstance=[\w-]+&landoCommitID=\d+/.exec(readFileSync(join(jobDir(opts.config.stateDir, job.job), log), "utf8"));
        if (m) return m[0];
      } catch {
        // not written yet
      }
    }
    return undefined;
  }

  // What git says of commits, which never changes: kept, on disk too (git-answers.ts).
  const answers = new GitAnswers(join(opts.config.stateDir, "cache", "review"));
  setTimeout(() => answers.prune(), 60_000).unref();
  setInterval(() => answers.prune(), 86_400_000).unref();
  const repo = opts.config.firefoxRepo;
  const spawner = new Spawner();
  // A patch you approved is still approved once rebased: same fingerprint.
  const fingerprint: Fingerprint = (sha) =>
    /^[0-9a-f]{7,40}$/.test(sha)
      ? answers.ask({ key: `fingerprint\0${sha}`, kept: sha.length === 40, sync: () => fingerprintNow(repo, sha), async: () => fingerprintLater(repo, sha, (cmd, o) => spawner.exec(cmd, o)) })
      : undefined;
  // What annotations ask git: diffs and messages between shas, a sha's files.
  const gitNow = gitIn(repo);
  const git: AnnotationIo["git"] = (args) =>
    answers.ask({
      key: `git\0${args.join("\0")}`,
      kept: namesShasOnly(args),
      sync: () => gitNow(args),
      async: () => spawner.exec(["git", ...args], { cwd: repo }).then((r) => (r.code === 0 ? r.stdout : undefined)),
    });

  // What the review pages show, read with md-viewer's API when the stack-viewer has one (review-pages.ts).
  const pagesByRev = new Map<string, ReviewPages>();
  async function served(r: RequestState): Promise<Served | undefined> {
    const found = await reviewApi(stackViewer);
    if (!found) return undefined;
    if (!pagesByRev.has(found.rev)) pagesByRev.set(found.rev, reviewPages(found.api, found.rev, answers));
    return {
      pages: pagesByRev.get(found.rev)!,
      rev: found.rev,
      pageUrl: (sha, patch, annotated) => `/requests/${encodeURIComponent(r.id)}/review/${sha}?${new URLSearchParams({ ...(annotated ? { a: "1" } : {}), ...(patch ? { patch } : {}) })}`,
    };
  }

  // Jobs' reports, read once each: a job writes its report as it ends. By request and job.
  const reports = new Map<string, unknown>();
  // What a review page's annotations are made from.
  function annotationIo(r: RequestState): AnnotationIo {
    return {
      git,
      fingerprint,
      ready: (build) => answers.ready(build),
      report: (job) => {
        const k = `${r.id}/${job}`;
        if (!reports.has(k)) {
          const text = readData(`requests/${r.id}/reports/${job}.json`);
          if (text === undefined) return undefined;
          reports.set(k, JSON.parse(text));
          if (reports.size > 5000) reports.delete(reports.keys().next().value!);
        }
        return reports.get(k);
      },
      bugUrl: (d) => enterBugUrl(d, opts.config),
    };
  }

  // Each open request's stacks, their review pages read ahead (git's answers, the commits' sources and files'
  // versions) once the stack changed, one at a time, for a page asked for later to come at once. By stack, what it
  // was read for: its patches' shas and base.
  const prepared = new Map<string, string>();
  const toPrepare = new Set<string>(); // request ids
  let preparing = false;
  let closed = false;
  function prepareLater(id: string): void {
    if (closed) return;
    toPrepare.add(id);
    if (!preparing) void prepareNext();
  }
  async function prepareNext(): Promise<void> {
    preparing = true;
    // Changes come in bursts: read once they settled.
    await new Promise((ok) => setTimeout(ok, 2000).unref());
    while (toPrepare.size && !closed) {
      const id = toPrepare.values().next().value!;
      toPrepare.delete(id);
      const r = opts.state.getRequest(id);
      if (!r || r.step === "done") continue;
      for (const stack of Object.values(r.stacks)) {
        const key = `${r.id}/${stack.id}`;
        const what = JSON.stringify([stack.base, stack.branch, stack.order.map((p) => r.patches[p]?.sha)]);
        if (!stack.order.length || prepared.get(key) === what) continue;
        prepared.set(key, what);
        try {
          const s = await served(r);
          if (!s) return void (preparing = false);
          const page = await buildStackReview({ repo, request: r, stack, annotations: annotationIo(r), served: s });
          await s.pages.prepare({ dir: repo, range: page.title });
        } catch {
          // Shown, with what went wrong, when the page is asked for.
        }
      }
    }
    preparing = false;
  }
  for (const r of opts.state.listRequests()) prepareLater(r.id);

  // A push's commits, by its dry run's job: its output doesn't change once written.
  const dryRunCommits = new Map<string, string[]>();
  // Each push's last successful dry run, found in one pass over the jobs per folded state: a page asks for
  // the commits of every later push for each of its tests, and a request has thousands of jobs.
  const lastDryRuns = new WeakMap<RequestState, Map<string, RequestState["jobs"][string]>>();
  function pushCommitsOf(r: RequestState, p: PushView): string[] | undefined {
    let byPush = lastDryRuns.get(r);
    if (!byPush) {
      byPush = new Map();
      for (const j of Object.values(r.jobs)) {
        if (j.purpose?.push !== undefined && j.name.startsWith("try.ts dry-run") && j.exitCode === 0) byPush.set(j.purpose.push, j);
      }
      lastDryRuns.set(r, byPush);
    }
    const dry = byPush.get(p.id);
    if (!dry) return undefined;
    if (!dryRunCommits.has(dry.job)) {
      const out = join(opts.config.stateDir, "jobs", dry.job, "out.log");
      if (!existsSync(out)) return undefined;
      dryRunCommits.set(dry.job, (JSON.parse(readFileSync(out, "utf8")) as DryRunResult).commits ?? []);
    }
    return dryRunCommits.get(dry.job);
  }

  function readData(path: string): string | undefined {
    try {
      const root = realpathSync(opts.config.stateDir);
      const file = realpathSync(resolve(root, path));
      const rel = relative(root, file);
      // Inside stateDir only, symlinks included.
      if (rel.startsWith("..") || isAbsolute(rel)) {
        return undefined;
      }
      return readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
  }

  // The agent's out.log (stream-json) and prompt.md as a conversation, with links to its transcript and profile.
  function activity(job: JobView): Activity | undefined {
    const dir = jobDir(opts.config.stateDir, job.job);
    let log: string;
    try {
      log = readFileSync(join(dir, "out.log"), "utf8");
    } catch {
      return undefined; // not started writing yet
    }
    const transcript = transcriptOf(job) !== undefined;
    return {
      prompt: existsSync(join(dir, "prompt.md")) ? readFileSync(join(dir, "prompt.md"), "utf8") : undefined,
      turns: conversationOf(log),
      summary: parseStreamJson(log),
      transcript,
    };
  }

  // Inside ~/.claude/projects only: the cwd and session id come from the state.
  function transcriptOf(job: JobView): string | undefined {
    if (job.sessionId === undefined) {
      return undefined;
    }
    try {
      const root = realpathSync(join(homeDir, ".claude", "projects"));
      const found = findTranscript(homeDir, job.cwd, job.sessionId);
      if (!found) return undefined;
      const file = realpathSync(found);
      const rel = relative(root, file);
      return rel.startsWith("..") || isAbsolute(rel) ? undefined : file;
    } catch {
      return undefined;
    }
  }

  let profiler: Profiler | null | undefined;
  // Loaded again once tools.ts update installed another version of it.
  let profilerMain: string | null | undefined;
  function loadProfiler(): Profiler | null {
    const main = opts.claudeProfiler === undefined ? findClaudeProfiler(opts.config.stateDir) : opts.claudeProfiler;
    if (profiler === undefined || main !== profilerMain) {
      profilerMain = main;
      profiler = main === null ? null : (createRequire(main)(main) as Profiler);
    }
    return profiler;
  }

  // A running agent's session cost so far, read again when its transcript grew.
  const costs = new Map<string, { size: number; usd: number }>();
  function sessionCost(job: JobView): number | undefined {
    const file = transcriptOf(job);
    const profiler = loadProfiler();
    if (!file || !profiler?.sessionCost) return undefined;
    const size = statSync(file).size;
    const known = costs.get(file);
    if (known && known.size === size) return known.usd;
    const usd = profiler.sessionCost(profiler.readJsonlFile(file));
    costs.set(file, { size, usd });
    return usd;
  }

  // Free space where the worktrees go: the factory stops creating them below MIN_FREE_GB.
  function freeDiskGB(): number | undefined {
    return existsSync(opts.config.worktreesDir) ? diskFree(opts.config.worktreesDir) : undefined;
  }

  // The factory's profiler front end, on the host the page was opened with: plain http like the page, so it
  // can fetch the profiles from any machine (profiler.firefox.com couldn't, over https).
  function profilerOrigin(req: IncomingMessage): string {
    const host = new URL(`http://${req.headers.host ?? "localhost"}`).hostname;
    return opts.config.profilerOrigin ?? `http://${host}:${opts.config.profilerPort ?? opts.config.port + 1}`;
  }
  const allowedOrigin = profilerOrigin;

  // What models read besides a request's state.
  function modelEnv(): ModelEnv {
    // Those running, of every request's jobs (tens of thousands): one pass.
    let runningBuilds = 0;
    let runningAgents = 0;
    for (const r of opts.state.listRequests()) {
      for (const id in r.jobs) {
        const j = r.jobs[id];
        if (j.endedAt !== undefined) continue;
        if (j.kind === "build") runningBuilds++;
        else if (j.kind === "agent") runningAgents++;
      }
    }
    return {
      maxAgents: opts.config.maxAgents,
      maxWorktrees: opts.config.maxWorktrees,
      maxBuilds: opts.config.maxBuilds,
      runningBuilds,
      runningAgents,
      planning: opts.state.planning?.(),
      bugzillaEmail: opts.config.bugzillaEmail,
      mozPhab: opts.config.mozPhabCommand,
      ...(opts.config.claudeCommand && opts.config.baseRef ? { terminal: { firefoxRepo: opts.config.firefoxRepo, worktreesDir: opts.config.worktreesDir, baseRef: opts.config.baseRef, claude: opts.config.claudeCommand.join(" ") } } : {}),
      pushCommits: pushCommitsOf,
      // As the planner's: an open request whose work item for it you didn't drop.
      testElsewhere: (test, request) =>
        opts.state.listRequests().find((x) => x.id !== request && x.step !== "done" && x.kind !== "unrouted" && Object.values(x.items).some((i) => i.state !== "handed back" && i.group.tests.includes(test))),
      commitTitle,
      sessionCost,
      diffStat,
      fingerprint,
      landoUrl,
      readData,
      freeDiskGB: freeDiskGB(),
      // slots/ holds the trees items' worktrees link to, objdirs/ their builds (worktree.ts): not worktrees themselves.
      worktrees: existsSync(opts.config.worktreesDir) ? readdirSync(opts.config.worktreesDir).filter((n) => n !== "slots" && n !== "objdirs") : undefined,
    };
  }

  function getRequest(id: string) {
    const r = opts.state.getRequest(id);
    if (!r) {
      throw new HttpError(404, `unknown request: ${id}`);
    }
    return r;
  }

  // The review pages and agent files, under a request: a stack's review, a commit's page, a patch's, a push's, an item's
  // DEBUG commits, an item's file by name or by path. Their data is at the same path under /api.

  // What a review page's path names; 404 when it doesn't exist.
  function reviewTarget(m: RegExpMatchArray, url: URL) {
    const request = getRequest(decodeURIComponent(m[1]));
    const [stackId, sha, patchId, pushId, itemId] = [m[2], m[3], m[4], m[5], m[6]].map((x) => (x === undefined ? undefined : decodeURIComponent(x)));
    const stack = stackId === undefined ? undefined : request.stacks[stackId];
    if (stackId !== undefined && !stack) throw new HttpError(404, `unknown stack: ${stackId}`);
    const patch = patchId === undefined ? undefined : request.patches[patchId];
    if (patchId !== undefined && !patch) throw new HttpError(404, "unknown patch");
    if (pushId !== undefined && !request.pushes[pushId]) throw new HttpError(404, "no such push");
    const item = itemId === undefined ? undefined : request.items[itemId];
    if (itemId !== undefined && !item) throw new HttpError(404, "no such item");
    // An agent's file of an item: by its name (evidence, reproduction, widening), or by its path (query path).
    const name = m[8];
    const rel = url.searchParams.get("path") ?? "";
    const file = !item || (m[7] !== "file" && name === undefined) ? undefined : name !== undefined ? (AGENT_FILES.includes(name as AgentFile) ? agentFilePath(request, item, name as AgentFile, opts.config) : undefined) : AGENT_PATH.test(rel) ? itemFilePath(request, item, rel, opts.config) : undefined;
    if (item && (m[7] === "file" || name !== undefined) && !file) throw new HttpError(404, "no such file");
    return { request, stack, sha, patch, pushId, item, what: m[7], file, fileName: name ?? rel };
  }

  // md-viewer's API, which reads what the review pages show: 502 without one.
  async function servedOrFail(r: RequestState): Promise<Served> {
    const s = await served(r);
    if (!s) throw new HttpError(502, "this stack-viewer has no md-viewer API (lib/api.js) to read the review pages' data with");
    return s;
  }

  // A review page's data (stack-review.ts, agent-files.ts).
  async function reviewData(m: RegExpMatchArray, url: URL): Promise<unknown> {
    const t = reviewTarget(m, url);
    const { request } = t;
    const viewer = <T>(p: Promise<T>) =>
      p.catch((e: unknown) => {
        throw e instanceof HttpError ? e : new HttpError(502, errorMessage(e));
      });
    if (t.stack) {
      const base = url.searchParams.get("base") ?? undefined;
      if (base !== undefined && !isRevName(base)) throw new HttpError(400, `not a revision name: ${base}`);
      const s = await servedOrFail(request);
      return viewer(buildStackReview({ repo: opts.config.firefoxRepo, request, stack: t.stack, base, annotations: annotationIo(request), served: s }));
    }
    if (t.sha) {
      // One commit, for a review page's frame: with its patch's annotation as it is now.
      const patchId = url.searchParams.get("patch");
      const patch = patchId === null ? undefined : request.patches[patchId];
      if (patchId !== null && !patch) throw new HttpError(404, "unknown patch");
      const s = await servedOrFail(request);
      const annotated = url.searchParams.get("a") === "1";
      const sha = t.sha;
      const commit = await viewer(s.pages.commit({ dir: opts.config.firefoxRepo, sha }));
      const io = annotationIo(request);
      const annotation = annotated && patch ? await answers.ready(() => renderScope(() => commitAnnotation(request, patch, sha, io))) : null;
      return { ...commit, annotated, annotation, sendBar: annotated && patch !== undefined, assetRev: s.rev } satisfies ReviewCommit;
    }
    if (t.patch) {
      const s = await servedOrFail(request);
      return viewer(buildPatchView({ repo: opts.config.firefoxRepo, request, patch: t.patch, annotations: annotationIo(request), served: s }));
    }
    if (t.pushId !== undefined) {
      const { d } = pushDryRun(m[1], encodeURIComponent(t.pushId));
      if (d.commits.length === 0) throw new HttpError(404, "this push carries no commits");
      return viewer(buildPushView({ repo: opts.config.firefoxRepo, commits: d.commits, served: await servedOrFail(request) }));
    }
    const item = t.item!;
    if (t.what === "debug") {
      // An item's commits as its author's latest report has them: DEBUG ones waiting to go to try on top of the stack,
      // or a fix not imported yet (it waits for your answer).
      const commits = (item.lastReport?.report as { commits?: string[] } | undefined)?.commits ?? [];
      if (commits.length === 0) throw new HttpError(404, "no DEBUG commits");
      return viewer(buildPushView({ repo: opts.config.firefoxRepo, commits: [...commits].reverse(), served: await servedOrFail(request) }));
    }
    const s = await servedOrFail(request);
    return agentFileModel({ path: t.file!, title: `${t.fileName}: ${item.group.tests.join(", ")}`, home: homeDir, assetRev: s.rev });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";
    let m: RegExpMatchArray | null;

    if (!hosts.allows(req.headers.host)) {
      throw new HttpError(421, `unknown host ${req.headers.host ?? ""}: add it to allowedHosts in factory.config.json`);
    }

    if (method === "OPTIONS" && path.startsWith("/api/requests/")) {
      res.writeHead(204, { "Access-Control-Allow-Origin": allowedOrigin(req), "Access-Control-Allow-Headers": "*", "Access-Control-Max-Age": "86400" });
      res.end();
      return;
    }

    if (method === "POST") {
      if (path === "/api/bugs/filed") return postFiledBugs(req, res);
      if (path === "/api/mozphab") return postMozPhab(req, res);
      if ((m = path.match(/^\/api\/mozphab\/([^/]+)\/input$/))) return postMozPhabInput(req, res, decodeURIComponent(m[1]));
      if (path !== "/api/commands") {
        throw new HttpError(404, "not found");
      }
      // Only from the factory's own pages: not from an agent's file (a sandbox's origin is "null") or another site.
      const origin = req.headers.origin;
      if (origin !== undefined && !(URL.canParse(origin) && new URL(origin).host === req.headers.host)) {
        throw new HttpError(403, "commands come from the factory's pages only");
      }
      return postCommands(req, res);
    }
    if (method !== "GET" && method !== "HEAD") {
      throw new HttpError(405, "method not allowed");
    }

    // The page: a shell its script fills from the data below (src/view/html/page.ts).
    if (path === "/" || path === "/feedback") {
      return send(res, 200, "text/html; charset=utf-8", shell());
    }
    if ((m = path.match(/^\/requests\/([^/]+)$/))) {
      getRequest(decodeURIComponent(m[1]));
      return send(res, 200, "text/html; charset=utf-8", shell());
    }
    // The requests' summaries, in the overview's order, each with its model's version.
    if (path === "/api/requests") {
      const all = opts.state.listRequests();
      const requests = Object.fromEntries(all.map((r) => [r.id, { version: modelOf(r).version, summary: modelOf(r).model.summary }]));
      return send(res, 200, "application/json", JSON.stringify({ profilerOrigin: profilerOrigin(req), order: overviewOrder(all), requests, strip: buildStrip(all, modelEnv()), onTry: onTry(all, landoUrl) }));
    }
    if ((m = path.match(/^\/api\/requests\/([^/]+)\/model$/))) {
      const r = getRequest(decodeURIComponent(m[1]));
      const { model, version } = modelOf(r);
      // Its made pushes' runs, read now from Treeherder: in hand once you open one to see its jobs.
      for (const p of Object.values(r.pushes)) if (p.rev && model.pushes[p.id]?.tasks) void runsOf(p);
      return send(res, 200, "application/json", JSON.stringify({ version, profilerOrigin: profilerOrigin(req), model }));
    }
    // What a patch's row reads when it opens: its interdiffs, its critical review's findings.
    if ((m = path.match(/^\/api\/requests\/([^/]+)\/patches\/([^/]+)\/extras$/))) {
      const r = getRequest(decodeURIComponent(m[1]));
      const body = modelOf(r).model.bodies.patches[decodeURIComponent(m[2])];
      if (!body) throw new HttpError(404, "no such patch");
      return send(res, 200, "application/json", JSON.stringify(patchExtras(r, body, readData)));
    }
    // What a try push's row reads when it opens: the diffs of what changed since its previous push.
    if ((m = path.match(/^\/api\/requests\/([^/]+)\/pushes\/([^/]+)\/extras$/))) {
      const r = getRequest(decodeURIComponent(m[1]));
      const body = modelOf(r).model.pushes[decodeURIComponent(m[2])];
      if (!body) throw new HttpError(404, "no such push");
      return send(res, 200, "application/json", JSON.stringify(pushExtras(r, body, { ...modelEnv(), commitDiff })));
    }
    // The page's modules, their types stripped: no build step.
    if ((m = path.match(/^\/view\/html\/([\w-]+)\.ts$/))) {
      return send(res, 200, "text/javascript; charset=utf-8", viewModule(`html/${m[1]}.ts`));
    }
    // The agents' feedback for one of its targets.
    if (path === "/api/feedback") {
      const target = url.searchParams.get("target") ?? "factory";
      const byTarget = readFeedback(opts.config.stateDir);
      if (!(target in byTarget)) {
        throw new HttpError(404, "unknown feedback target");
      }
      return send(res, 200, "application/json", JSON.stringify(buildFeedback(byTarget, opts.state.listRequests(), target as keyof typeof byTarget)));
    }
    // What the page shows as sent: clicked, not run yet.
    if (path === "/api/pending") {
      return send(res, 200, "application/json", JSON.stringify(opts.sink.pending?.() ?? []));
    }
    if (path === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      // Reconnection delay for EventSource, e.g. while the server restarts.
      res.write("retry: 2000\n\n");
      // A page connected to an earlier run of the server reloads: its script, style or markup may have changed.
      res.write(`event: hello\ndata: ${JSON.stringify(bootId)}\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    // A moz-phab run's output, from its start, then as it comes, then its exit code.
    if ((m = path.match(/^\/api\/mozphab\/([^/]+)\/events$/))) {
      const dir = runDirOf(decodeURIComponent(m[1]));
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      const decoder = new StringDecoder("utf8");
      const buf = Buffer.alloc(1 << 16);
      let offset = 0;
      const tick = () => {
        // Its exit first: what it wrote before ending is all in its output by then.
        const exit = runExit(dir);
        if (existsSync(join(dir, "out"))) {
          const fd = openSync(join(dir, "out"), "r");
          let text = "";
          for (let n; (n = readSync(fd, buf, 0, buf.length, offset)) > 0; offset += n) text += decoder.write(buf.subarray(0, n));
          closeSync(fd);
          if (text) res.write(`data: ${JSON.stringify({ out: text })}\n\n`);
        }
        if (exit === undefined) return;
        res.write(`data: ${JSON.stringify({ exit })}\n\n`);
        clearInterval(timer);
        res.end();
      };
      const timer = setInterval(tick, 100);
      req.on("close", () => clearInterval(timer));
      tick();
      return;
    }
    if ((m = path.match(/^\/api\/requests\/([^/]+)\/profile$/))) {
      const id = decodeURIComponent(m[1]);
      const r = getRequest(id);
      const item = url.searchParams.get("item") ?? undefined;
      const body = Buffer.from(JSON.stringify(buildRequestProfile(r, opts.state.getEvents?.(id) ?? [], now(), item, (job) => netEntries(opts.config.stateDir, job))), "utf8");
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": body.length,
        "Access-Control-Allow-Origin": allowedOrigin(req),
      });
      res.end(method === "HEAD" ? undefined : body);
      return;
    }
    if ((m = path.match(/^\/api\/requests\/([^/]+)\/jobs\/([^/]+)\/(activity|transcript|profile|log|mach-profile-\d+)$/))) {
      const r = getRequest(decodeURIComponent(m[1]));
      const id = decodeURIComponent(m[2]);
      if (!Object.hasOwn(r.jobs, id)) {
        throw new HttpError(404, `unknown job: ${id}`);
      }
      const job = r.jobs[id];
      const dir = join(opts.config.stateDir, "jobs", id);
      if (m[3] === "log") {
        const part = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
        return send(res, 200, "text/plain; charset=utf-8", `${job.error ? `${job.error}\n\n` : ""}== stderr ==\n${part("err.log")}\n== stdout ==\n${part("out.log")}`);
      }
      if (m[3].startsWith("mach-profile-")) {
        const file = join(dir, `${m[3]}.json`);
        if (!existsSync(file)) {
          throw new HttpError(404, `no ${m[3]} for ${id}`);
        }
        const body = readFileSync(file);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length, "Access-Control-Allow-Origin": allowedOrigin(req) });
        res.end(method === "HEAD" ? undefined : body);
        return;
      }
      if (m[3] === "activity") {
        return send(res, 200, "application/json", JSON.stringify(buildActivity(job, activity(job))));
      }
      const transcript = transcriptOf(job);
      if (transcript === undefined) {
        throw new HttpError(404, `no transcript for ${id}`);
      }
      if (m[3] === "transcript") {
        return send(res, 200, "text/plain; charset=utf-8", readFileSync(transcript));
      }
      const profiler = loadProfiler();
      if (!profiler) {
        throw new HttpError(404, "claude-profiler isn't installed");
      }
      const body = Buffer.from(JSON.stringify(profiler.createFirefoxProfile(profiler.readJsonlFile(transcript))), "utf8");
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length, "Access-Control-Allow-Origin": allowedOrigin(req) });
      res.end(method === "HEAD" ? undefined : body);
      return;
    }
    // Stack ids are only unique within their request.
    // A review page's assets, the same for as long as its md-viewer is.
    if ((m = path.match(/^\/review-assets\/([0-9a-f]+)\/((?:hljs\/)?[\w-]+\.(css|js))$/))) {
      const found = await reviewApi(stackViewer);
      if (!found || found.rev !== m[1]) throw new HttpError(404, "no such asset");
      let text: string;
      try {
        text = await found.api.assetText(m[2]);
      } catch {
        throw new HttpError(404, "no such asset");
      }
      const buf = Buffer.from(text, "utf8");
      res.writeHead(200, { "Content-Type": m[3] === "css" ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8", "Content-Length": buf.length, "Cache-Control": "public, max-age=31536000, immutable" });
      return void res.end(req.method === "HEAD" ? undefined : buf);
    }
    // md-viewer's renderers, for the review pages and agent files (review-lib.ts): a version's, which never changes,
    // and the current version's entry points.
    if ((m = path.match(/^\/review-lib\/([0-9a-f]+)\/(.+)$/))) {
      const found = await reviewApi(stackViewer);
      const file = found?.rev === m[1] ? reviewLibFile(found.dir, found.rev, m[2]) : undefined;
      if (!file) throw new HttpError(404, "no such file");
      // Read raw (?raw): as md-viewer reads it (highlight.js's scripts, its assets), not as a module.
      const text = url.searchParams.has("raw") ? readFileSync(join(realpathSync(found!.dir), m[2]), "utf8") : file.text;
      const buf = Buffer.from(text, "utf8");
      res.writeHead(200, { "Content-Type": file.type, "Content-Length": buf.length, "Cache-Control": "public, max-age=31536000, immutable" });
      return void res.end(req.method === "HEAD" ? undefined : buf);
    }
    if ((m = path.match(/^\/review-lib\/lib\/([\w-]+\.js)$/))) {
      const found = await reviewApi(stackViewer);
      const text = found && currentModule(found.dir, found.rev, m[1]);
      if (!text) throw new HttpError(404, "no such module");
      return send(res, 200, "text/javascript; charset=utf-8", text);
    }
    // The review pages and agent files: a shell whose script (src/view/html/review-page.ts) renders their data, below.
    if ((m = path.match(/^\/requests\/([^/]+)\/(?:stacks\/([^/]+)\/review|review\/([0-9a-f]{40})|patches\/([^/]+)\/view|pushes\/([^/]+)\/view|items\/([^/]+)\/(debug|file|files\/([a-z]+)))$/))) {
      reviewTarget(m, url);
      return send(res, 200, "text/html; charset=utf-8", readFileSync(join(import.meta.dirname, "review.html")));
    }
    if ((m = path.match(/^\/api\/requests\/([^/]+)\/(?:stacks\/([^/]+)\/review|review\/([0-9a-f]{40})|patches\/([^/]+)\/view|pushes\/([^/]+)\/view|items\/([^/]+)\/(debug|file|files\/([a-z]+)))$/))) {
      return send(res, 200, "application/json", JSON.stringify(await reviewData(m, url)));
    }
    if ((m = path.match(/^\/api\/requests\/([^/]+)\/pushes\/([^/]+)\/tasks$/))) {
      const { dry, d } = pushDryRun(m[1], m[2]);
      // Dry runs from before jobs were recorded: from the worktree's task set now, once.
      if (!d.jobs) {
        if (!pushJobs.has(dry.job)) {
          pushJobs.set(dry.job, dryRunJobs(dry.cwd, d.command.slice(2), d.tryTaskConfig, opts.mozbuildStateDir));
        }
        d.jobs = pushJobs.get(dry.job);
      }
      // What it would push, newest first: read from the worktree, which still has the commits.
      if (!pushCommits.has(dry.job)) {
        const log = d.commits.length ? spawnSync("git", ["log", "--no-walk=unsorted", "--format=%H%x09%s", ...d.commits], { cwd: dry.cwd, encoding: "utf8" }) : undefined;
        pushCommits.set(dry.job, log?.status === 0 ? log.stdout.split("\n").filter(Boolean).map((l) => ({ sha: l.slice(0, 40), subject: l.slice(41) })) : d.commits.map((sha) => ({ sha, subject: "" })));
      }
      const push = getRequest(decodeURIComponent(m[1])).pushes[decodeURIComponent(m[2])];
      const runs = push.rev ? await runsOf(push) : undefined;
      return send(res, 200, "application/json", JSON.stringify(buildPushTasks(d, pushCommits.get(dry.job)!, push.rev && runs ? { rev: push.rev, runs } : undefined)));
    }
    const file = STATIC[path];
    if (file) {
      return send(res, 200, file.type, readFileSync(join(import.meta.dirname, file.file)));
    }
    throw new HttpError(404, "not found");
  }

  async function postCommands(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Commands include shell commands, so another site's page must not be able to
    // post a form here.
    const origin = req.headers.origin;
    if (req.headers["sec-fetch-site"] === "cross-site" || (origin !== undefined && hostOf(origin) !== req.headers.host?.toLowerCase())) {
      throw new HttpError(403, "cross-origin command refused");
    }
    const body = await readBody(req);
    const type = (req.headers["content-type"] ?? "").split(";")[0].trim();
    let inputs: unknown[];
    let back = "/";
    if (type === "application/json") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        throw new HttpError(400, "invalid JSON");
      }
      inputs = Array.isArray(parsed) ? parsed : [parsed];
    } else if (type === "application/x-www-form-urlencoded") {
      const form = new URLSearchParams(body);
      inputs = commandsFromForm(form);
      const b = form.get("back");
      // Only local paths, so the redirect can't send you elsewhere.
      if (b && b.startsWith("/") && !b.startsWith("//")) {
        back = b;
      }
    } else {
      throw new HttpError(415, "send application/json or a form");
    }
    if (!inputs.length) {
      throw new HttpError(400, "no command");
    }
    // All or nothing: a recovery plan's checked commands go in together.
    const commands: CommandInput[] = [];
    for (const input of inputs) {
      const v = validateCommand(input, (id) => opts.state.getRequest(id));
      if (!v.ok) {
        throw new HttpError(400, v.error);
      }
      commands.push(v.command);
    }
    // A page's send carries a key (send.js): sent again because its answer was lost, it is answered as it was the
    // first time, without appending it twice.
    const key = req.headers["x-send-key"];
    if (key !== undefined && (typeof key !== "string" || !/^[0-9a-f]{16}$/.test(key))) {
      throw new HttpError(400, "X-Send-Key must be 16 hex digits");
    }
    if (key === undefined || !opts.sink.sent(key)) {
      const t = new Date(now()).toISOString();
      commands.forEach((c, i) => opts.sink.append(key === undefined ? c : { ...c, t, id: pageCommandId(t, key, i + 1) }));
    }
    if (wantsJson(req)) {
      send(res, 200, "application/json", JSON.stringify({ ok: true, appended: commands.length }));
    } else {
      res.writeHead(303, { Location: back });
      res.end();
    }
  }

  function appendCommand(input: unknown): void {
    const v = validateCommand(input, (id) => opts.state.getRequest(id));
    if (!v.ok) throw new HttpError(400, v.error);
    opts.sink.append(v.command);
  }

  function sameOrigin(req: IncomingMessage): void {
    const origin = req.headers.origin;
    if (req.headers["sec-fetch-site"] === "cross-site" || (origin !== undefined && hostOf(origin) !== req.headers.host?.toLowerCase())) {
      throw new HttpError(403, "cross-origin request refused");
    }
  }

  function jsonBody<T>(text: string): T {
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new HttpError(400, "invalid JSON");
    }
  }

  // Runs a stack's moz-phab command, the one its button shows (worked out here again: the page says which, not what
  // to run). Running it tells the factory what copying it does, once it went through (mozphab-ran): a run you cancel, or
  // that fails, sent nothing.
  async function postMozPhab(req: IncomingMessage, res: ServerResponse): Promise<void> {
    sameOrigin(req);
    const b = jsonBody<{ request: string; stack?: string; single?: string; upTo?: string; key?: string }>(await readBody(req));
    const r = getRequest(b.request);
    const mozPhab = opts.config.mozPhabCommand;
    let command: string;
    let name: string;
    let cwd: string;
    let stackId: string;
    let item: string | undefined;
    if (b.key !== undefined) {
      const stack = reorgStack(r, b.key);
      if (!stack) throw new HttpError(400, `${b.key} isn't a land flag of a stack`);
      command = mozPhabReorgCommand(r, stack, mozPhab);
      name = "moz-phab reorg";
      cwd = stack.worktree;
      stackId = stack.id;
    } else {
      const stack = b.stack === undefined ? undefined : r.stacks[b.stack];
      if (!stack) throw new HttpError(400, `unknown stack: ${b.stack}`);
      const single = b.single === undefined ? undefined : stack.order.map((p) => r.patches[p]).find((p) => p?.sha === b.single);
      if (b.single !== undefined && !single) throw new HttpError(400, `${b.single} isn't a patch of ${stack.id}`);
      const upTo = b.upTo === undefined ? undefined : stack.order.map((p) => r.patches[p]).find((p) => p?.sha === b.upTo);
      if (b.upTo !== undefined && !upTo) throw new HttpError(400, `${b.upTo} isn't a patch of ${stack.id}`);
      item = single?.item;
      command = mozPhabCommand(r, stack, mozPhab, b.single, b.upTo);
      name = b.single ? "moz-phab submit --single" : b.upTo ? "moz-phab submit up to a patch" : "moz-phab submit";
      cwd = stack.worktree;
      stackId = stack.id;
      // Until it ends, moz-phab may rewrite the branch: the factory leaves it alone. What it sends is recorded once it
      // went through (mozphab-ran).
      appendCommand({ cmd: "copied-submit", request: r.id, stack: stack.id, ...(single ? { single: single.sha } : {}), ...(upTo ? { upTo: upTo.sha } : {}), running: true });
    }
    const id = startRun(opts.config.stateDir, { request: r.id, stack: stackId, ...(item ? { item } : {}), ...(b.single ? { single: b.single } : {}), ...(b.upTo ? { upTo: b.upTo } : {}), ...(b.key ? { key: b.key } : {}), name, command, cwd, mozbuild }, opts.shell);
    send(res, 200, "application/json", JSON.stringify({ id, command }));
  }

  async function postMozPhabInput(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    sameOrigin(req);
    const { key } = jsonBody<{ key: string }>(await readBody(req));
    if (key !== "yes" && key !== "interrupt") throw new HttpError(400, "send yes or interrupt");
    if (!sendInput(runDirOf(id), key)) throw new HttpError(409, "that moz-phab run has ended");
    send(res, 200, "application/json", JSON.stringify({ ok: true }));
  }

  // The bugs you filed from the links you followed (bug-watch.js asks when you come back to a page): one Bugzilla
  // search, shared by every page asking within 15 s, so tabs coming back together make one.
  let lastSearch: { since: string; at: number; bugs: Promise<FiledBug[]> } | undefined;
  async function postFiledBugs(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = req.headers.origin;
    if (req.headers["sec-fetch-site"] === "cross-site" || (origin !== undefined && hostOf(origin) !== req.headers.host?.toLowerCase())) {
      throw new HttpError(403, "cross-origin request refused");
    }
    let pending: PendingDraft[];
    try {
      pending = (JSON.parse(await readBody(req)) as { pending: PendingDraft[] }).pending;
    } catch {
      throw new HttpError(400, "invalid JSON");
    }
    const field = (v: unknown) => typeof v === "string" && v !== "";
    if (!Array.isArray(pending) || !pending.every((p) => p && field(p.key) && field(p.request) && field(p.patch) && typeof p.summary === "string" && typeof p.title === "string" && field(p.t) && !Number.isNaN(Date.parse(p.t)))) {
      throw new HttpError(400, "pending must be a list of {key, request, patch, summary, title, t}");
    }
    const getRequest = (id: string) => opts.state.getRequest(id);
    const settled = settledKeys(pending, getRequest, now());
    const live = pending.filter((p) => !settled.includes(p.key));
    const email = opts.config.bugzillaEmail;
    if (!live.length || !email) {
      return send(res, 200, "application/json", JSON.stringify({ matches: [], settled }));
    }
    const since = new Date(Math.min(...live.map((p) => Date.parse(p.t))) - 5 * 60_000).toISOString();
    if (!lastSearch || lastSearch.since > since || now() - lastSearch.at > 15_000) {
      lastSearch = { since, at: now(), bugs: filedBugs(email, since, opts.fetch) };
      lastSearch.bugs.then(
        (bugs) => process.stderr.write(`bugs filed since ${since}: ${bugs.map((b) => b.id).join(", ") || "none"}\n`),
        () => (lastSearch = undefined),
      );
    }
    let bugs: FiledBug[];
    try {
      bugs = await lastSearch.bugs;
    } catch (e) {
      throw new HttpError(502, errorMessage(e));
    }
    send(res, 200, "application/json", JSON.stringify({ matches: matchFiledBugs(live, bugs, getRequest), settled }));
  }

  return factoryServer;
}

function wantsJson(req: IncomingMessage): boolean {
  return (req.headers.accept ?? "").includes("application/json") || (req.headers["content-type"] ?? "").startsWith("application/json");
}

function hostOf(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null; // "null", from sandboxed or opaque origins
  }
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function send(res: ServerResponse, status: number, type: string, body: string | Buffer): void {
  let buf = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  const headers: Record<string, string | number> = { "Content-Type": type, "Cache-Control": "no-store" };
  if (buf.length > GZIP_FROM_BYTES) {
    headers.Vary = "Accept-Encoding";
    if (!fromThisMachine(res.req) && /\bgzip\b/.test(res.req.headers["accept-encoding"] ?? "")) {
      buf = gzipSync(buf, { level: 5 });
      headers["Content-Encoding"] = "gzip";
    }
  }
  headers["Content-Length"] = buf.length;
  res.writeHead(status, headers);
  res.end(res.req.method === "HEAD" ? undefined : buf);
}

// A page opened from another machine (over tailscale, from a train) comes gzipped: the factory's page is megabytes of
// HTML, an eighth of that once gzipped. From this machine, zipping it would only cost time.
const GZIP_FROM_BYTES = 1024;
function fromThisMachine(req: IncomingMessage): boolean {
  const a = req.socket.remoteAddress ?? "";
  return a === "::1" || a.startsWith("127.") || a.startsWith("::ffff:127.");
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, "body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
