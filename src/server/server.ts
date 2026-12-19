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
import { conversationOf, renderActivity, type Activity } from "./pages/activity.ts";
import { AGENT_PATH, enterBugUrl, type RenderContext } from "./pages/common.ts";
import { readFeedback, renderFeedback } from "./pages/feedback.ts";
import { renderMain, renderOnTry, renderOverview, renderStrip } from "./pages/overview.ts";
import { renderRequest } from "./pages/request.ts";
import { buildRequestProfile } from "./request-profile.ts";
import type { NetEntry } from "../lib/netlog.ts";
import { buildPatchView, buildPushView, buildStackReview, isRevName, sendFromReviewBar, takesAnnotations, type Served } from "./stack-review.ts";
import { commitAnnotation, gitIn, type AnnotationIo } from "./review-annotations.ts";
import { reviewApi, reviewPages, type ReviewPages } from "./review-pages.ts";
import { fingerprinter } from "../lib/fingerprint.ts";
import { filedBugs, matchFiledBugs, settledKeys, type FiledBug, type PendingDraft } from "./bug-match.ts";
import { AGENT_FILE_CSP, AGENT_FILES, agentFilePath, itemFilePath, renderAgentFile, type AgentFile } from "./agent-files.ts";
import { pushTasks } from "./pages/tasks.ts";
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

export interface ServerOptions {
  config: Pick<FactoryConfig, "port" | "profilerOrigin" | "profilerPort" | "stackViewerCommand" | "mozPhabCommand" | "mdViewerCommand" | "diffViewerCommand" | "stateDir" | "maxAgents" | "maxWorktrees" | "maxBuilds" | "allowedHosts" | "bugzillaEmail" | "worktreesDir" | "firefoxRepo"> & Partial<Pick<FactoryConfig, "baseRef" | "claudeCommand">>;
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
  const page = (text: string) => text.replace("<body>", `<body data-boot="${bootId}">`);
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
  // event) when it differs from the one they were last told, a fraction of a second after a burst of changes.
  const models = new WeakMap<RequestState, { model: RequestModel; version: string }>();
  function modelOf(r: RequestState): { model: RequestModel; version: string } {
    let m = models.get(r);
    if (!m) {
      const model = buildRequestModel(r, modelEnv());
      models.set(r, (m = { model, version: modelVersion(model) }));
    }
    return m;
  }
  const told = new Map<string, string>();
  const modelTimers = new Map<string, NodeJS.Timeout>();
  function tellModel(id: string): void {
    if (modelTimers.has(id) || !sseClients.size) return;
    modelTimers.set(
      id,
      setTimeout(() => {
        modelTimers.delete(id);
        const r = opts.state.getRequest(id);
        if (!r) return;
        const { version } = modelOf(r);
        if (told.get(id) === version) return;
        told.set(id, version);
        broadcast(`event: model\ndata: ${JSON.stringify({ request: id, version })}\n\n`);
      }, 300),
    );
  }
  const unsubscribe = opts.state.subscribe((id) => {
    broadcast(`event: changed\ndata: ${JSON.stringify(id)}\n\n`);
    tellModel(id);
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
      clearInterval(heartbeat);
      for (const t of modelTimers.values()) clearTimeout(t);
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

  // A patch you approved is still approved once rebased: same fingerprint.
  const fingerprint = fingerprinter(opts.config.firefoxRepo);
  // What annotations ask git (diffs and messages between shas, a sha's files) never changes: kept, up to a bound.
  const gitOnce = gitIn(opts.config.firefoxRepo);
  const gitKept = new Map<string, string | undefined>();
  const git: AnnotationIo["git"] = (args) => {
    const k = args.join("\0");
    if (!gitKept.has(k)) {
      gitKept.set(k, gitOnce(args));
      if (gitKept.size > 20_000) gitKept.delete(gitKept.keys().next().value!);
    }
    return gitKept.get(k);
  };

  // The review pages, served from md-viewer's API when the stack-viewer has one (review-pages.ts).
  const pagesByRev = new Map<string, ReviewPages>();
  async function served(r: RequestState): Promise<Served | undefined> {
    const found = await reviewApi(stackViewer);
    if (!found) return undefined;
    if (!pagesByRev.has(found.rev)) pagesByRev.set(found.rev, reviewPages(found.api));
    const pages = pagesByRev.get(found.rev)!;
    return {
      pages,
      pageUrl: (sha, patch, annotated) => `/requests/${encodeURIComponent(r.id)}/review/${sha}?${new URLSearchParams({ ...(annotated ? { a: "1" } : {}), ...(patch ? { patch } : {}) })}`,
      assetUrl: (name) => `/review-assets/${found.rev}/${name}`,
    };
  }

  // What a review page's annotations are made from, when its stack-viewer takes them.
  async function annotationIo(r: RequestState, req: IncomingMessage): Promise<AnnotationIo | undefined> {
    if (!(await takesAnnotations(stackViewer))) return undefined;
    const c = ctx(req);
    return {
      git,
      fingerprint,
      report: (job) => {
        const text = readData(`requests/${r.id}/reports/${job}.json`);
        return text === undefined ? undefined : JSON.parse(text);
      },
      bugUrl: (d) => enterBugUrl(d, c),
    };
  }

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

  function readInterdiff(p: PatchView): string | undefined {
    return p.interdiffFile === undefined ? undefined : readData(p.interdiffFile);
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
  function activity(request: string, job: JobView, req: IncomingMessage): Activity | undefined {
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

  // What the page had open ("r <request>" and "<request> <fold>", comma-separated): for a fragment, what its tab
  // sends (X-Opened); for a page, the cookie client.js keeps, which every tab writes.
  function openedOf(req: IncomingMessage): { requests: string[]; folds: Map<string, Set<string>> } {
    const header = req.headers["x-opened"];
    const cookie = /(?:^|;\s*)opened=([^;]*)/.exec(req.headers.cookie ?? "")?.[1];
    const text = typeof header === "string" ? header : cookie ? decodeURIComponent(cookie) : "";
    const keys = text.split(",").filter(Boolean).map(decodeURIComponent);
    const folds = new Map<string, Set<string>>();
    for (const k of keys.filter((x) => !x.startsWith("r "))) {
      const [request, ...fold] = k.split(" ");
      folds.set(request, (folds.get(request) ?? new Set()).add(fold.join(" ")));
    }
    return { requests: keys.filter((x) => x.startsWith("r ")).map((x) => x.slice(2)), folds };
  }

  // What models read besides a request's state.
  function modelEnv(): ModelEnv {
    const { maxAgents, maxWorktrees, maxBuilds, runningBuilds, runningAgents, planning, freeDiskGB, fingerprint, sessionCost, readData, commitTitle, pushCommits, testElsewhere, landoUrl, bugzillaEmail, mozPhab, terminal, diffStat, worktrees } = ctx(undefined);
    return { maxAgents, maxWorktrees, maxBuilds, runningBuilds, runningAgents, planning, freeDiskGB, fingerprint, sessionCost, readData, commitTitle, pushCommits, testElsewhere, landoUrl, bugzillaEmail, mozPhab, terminal, diffStat, worktrees };
  }

  function ctx(req: IncomingMessage | undefined, open?: string[]): RenderContext {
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
      profilerOrigin: req ? profilerOrigin(req) : "",
      // The profiler front end fetches the profile from the browser, so it needs the
      // address the browser used, not the interface the server listens on.
      baseUrl: `http://${req?.headers.host ?? `localhost:${opts.config.port}`}`,
      now: now(),
      maxAgents: opts.config.maxAgents,
      maxWorktrees: opts.config.maxWorktrees,
      maxBuilds: opts.config.maxBuilds,
      runningBuilds,
      runningAgents,
      planning: opts.state.planning?.(),
      open,
      bugzillaEmail: opts.config.bugzillaEmail,
      mozPhab: opts.config.mozPhabCommand,
      ...(opts.config.claudeCommand && opts.config.baseRef ? { terminal: { firefoxRepo: opts.config.firefoxRepo, worktreesDir: opts.config.worktreesDir, baseRef: opts.config.baseRef, claude: opts.config.claudeCommand.join(" ") } } : {}),
      interdiff: readInterdiff,
      pushCommits: pushCommitsOf,
      // As the planner's: an open request whose work item for it you didn't drop.
      testElsewhere: (test, request) =>
        opts.state.listRequests().find((x) => x.id !== request && x.step !== "done" && x.kind !== "unrouted" && Object.values(x.items).some((i) => i.state !== "handed back" && i.group.tests.includes(test))),
      commitTitle,
      activity: (request, job) => renderActivity(request, job, activity(request, job, req!), ctx(req)),
      sessionCost,
      diffStat,
      commitDiff,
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

    if (path === "/") {
      const opened = openedOf(req);
      return send(res, 200, "text/html; charset=utf-8", page(renderOverview(opts.state.listRequests(), { ...ctx(req, opened.requests), openFolds: opened.folds })));
    }
    if ((m = path.match(/^\/requests\/([^/]+)$/))) {
      const id = decodeURIComponent(m[1]);
      getRequest(id);
      const opened = openedOf(req);
      return send(res, 200, "text/html; charset=utf-8", page(renderOverview(opts.state.listRequests(), { ...ctx(req, [id, ...opened.requests]), openFolds: opened.folds })));
    }
    if ((m = path.match(/^\/fragments\/requests\/([^/]+)$/))) {
      const id = decodeURIComponent(m[1]);
      const r = getRequest(id);
      return send(res, 200, "text/html; charset=utf-8", renderRequest(r, { ...ctx(req), openFolds: openedOf(req).folds }, url.searchParams.get("open") === "1").value);
    }
    // A fold's contents, when it opens: the request rendered with it alone marked.
    if ((m = path.match(/^\/fragments\/requests\/([^/]+)\/folds\/([^/]+)$/))) {
      const r = getRequest(decodeURIComponent(m[1]));
      const fold = decodeURIComponent(m[2]);
      const within = url.searchParams.has("within") ? new Set(url.searchParams.getAll("within")) : undefined;
      const render = (within?: Set<string>) => /<!--fold-->([^]*?)<!--\/fold-->/.exec(renderRequest(r, { ...ctx(req), openFolds: openedOf(req).folds, onlyFold: fold, ...(within ? { onlyFoldWithin: within } : {}) }, true).value);
      // A page whose script predates sections in "within" names none: the whole request then.
      const cut = render(within) ?? (within ? render() : null);
      if (!cut) throw new HttpError(404, "no such fold");
      return send(res, 200, "text/html; charset=utf-8", cut[1]);
    }
    // The requests' summaries, in the overview's order, each with its model's version.
    if (path === "/api/requests") {
      const all = opts.state.listRequests();
      const requests = Object.fromEntries(all.map((r) => [r.id, { version: modelOf(r).version, summary: modelOf(r).model.summary }]));
      return send(res, 200, "application/json", JSON.stringify({ profilerOrigin: profilerOrigin(req), order: overviewOrder(all), requests }));
    }
    if ((m = path.match(/^\/api\/requests\/([^/]+)\/model$/))) {
      const { model, version } = modelOf(getRequest(decodeURIComponent(m[1])));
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
    if (path === "/fragments/main") {
      return send(res, 200, "text/html; charset=utf-8", renderMain(opts.state.listRequests(), { ...ctx(req, url.searchParams.getAll("open")), openFolds: openedOf(req).folds }).value);
    }
    if (path === "/feedback") {
      const target = url.searchParams.get("target") ?? "factory";
      const byTarget = readFeedback(opts.config.stateDir);
      if (!(target in byTarget)) {
        throw new HttpError(404, "unknown feedback target");
      }
      return send(res, 200, "text/html; charset=utf-8", renderFeedback(byTarget, opts.state.listRequests(), target as keyof typeof byTarget));
    }
    if (path === "/fragments/strip") {
      return send(res, 200, "text/html; charset=utf-8", renderStrip(opts.state.listRequests(), ctx(req)).value);
    }
    // What the page shows as sent: clicked, not run yet.
    if (path === "/api/pending") {
      return send(res, 200, "application/json", JSON.stringify(opts.sink.pending?.() ?? []));
    }
    if (path === "/fragments/on-try") {
      return send(res, 200, "text/html; charset=utf-8", renderOnTry(opts.state.listRequests(), landoUrl).value);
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
        return send(res, 200, "text/html; charset=utf-8", renderActivity(r.id, job, activity(r.id, job, req), ctx(req)).value);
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
    // One commit's page, for a review page's frame: with its patch's annotation as it is now.
    if ((m = path.match(/^\/requests\/([^/]+)\/review\/([0-9a-f]{40})$/))) {
      const request = getRequest(decodeURIComponent(m[1]));
      const patchId = url.searchParams.get("patch");
      const patch = patchId === null ? undefined : request.patches[patchId];
      if (patchId !== null && !patch) throw new HttpError(404, "unknown patch");
      const s = await served(request);
      if (!s) throw new HttpError(404, "this stack-viewer has no API to serve pages from");
      const annotated = url.searchParams.get("a") === "1";
      const io = annotated && patch ? await annotationIo(request, req) : undefined;
      let page: string;
      try {
        page = await s.pages.page({ dir: opts.config.firefoxRepo, sha: m[2], annotated, annotation: io && patch ? commitAnnotation(request, patch, m[2], io) : null, assetUrl: s.assetUrl });
      } catch (e) {
        throw new HttpError(502, errorMessage(e));
      }
      return send(res, 200, "text/html; charset=utf-8", io ? sendFromReviewBar(page) : page);
    }
    if ((m = path.match(/^\/requests\/([^/]+)\/stacks\/([^/]+)\/review$/))) {
      const request = getRequest(decodeURIComponent(m[1]));
      const id = decodeURIComponent(m[2]);
      const stack = request.stacks[id];
      if (!stack) {
        throw new HttpError(404, `unknown stack: ${id}`);
      }
      const found = { request, stack };
      const base = url.searchParams.get("base") ?? undefined;
      if (base !== undefined && !isRevName(base)) {
        throw new HttpError(400, `not a revision name: ${base}`);
      }
      let page: string;
      try {
        page = await buildStackReview({
          repo: opts.config.firefoxRepo,
          command: stackViewer,
          request: found.request,
          stack: found.stack,
          base,
          annotations: await annotationIo(found.request, req),
          served: await served(found.request),
        });
      } catch (e) {
        throw new HttpError(502, errorMessage(e));
      }
      return send(res, 200, "text/html; charset=utf-8", page);
    }
    if ((m = path.match(/^\/requests\/([^/]+)\/patches\/([^/]+)\/view$/))) {
      const request = opts.state.getRequest(decodeURIComponent(m[1]));
      const patch = request?.patches[decodeURIComponent(m[2])];
      if (!request || !patch) {
        throw new HttpError(404, "unknown patch");
      }
      let page: string;
      try {
        page = await buildPatchView({ repo: opts.config.firefoxRepo, command: stackViewer, request, patch, annotations: await annotationIo(request, req), served: await served(request) });
      } catch (e) {
        throw new HttpError(502, errorMessage(e));
      }
      return send(res, 200, "text/html; charset=utf-8", page);
    }
    // A group's commits as its author's latest report has them: DEBUG ones waiting to go to try on top of the stack, or a
    // fix not imported yet (it waits for your answer).
    if ((m = path.match(/^\/requests\/([^/]+)\/items\/([^/]+)\/debug$/))) {
      const request = opts.state.getRequest(decodeURIComponent(m[1]));
      const item = request?.items[decodeURIComponent(m[2])];
      const last = item?.lastReport;
      const commits = (last?.report as { commits?: string[] } | undefined)?.commits ?? [];
      if (!request || !last || commits.length === 0) {
        throw new HttpError(404, "no DEBUG commits");
      }
      let page: string;
      try {
        page = await buildPushView({ repo: opts.config.firefoxRepo, command: stackViewer, cwd: request.jobs[last.job].cwd, commits: [...commits].reverse(), served: await served(request) });
      } catch (e) {
        throw new HttpError(502, errorMessage(e));
      }
      return send(res, 200, "text/html; charset=utf-8", page);
    }
    if ((m = path.match(/^\/requests\/([^/]+)\/pushes\/([^/]+)\/view$/))) {
      const { dry, d } = pushDryRun(m[1], m[2]);
      if (d.commits.length === 0) {
        throw new HttpError(404, "this push carries no commits");
      }
      let page: string;
      try {
        page = await buildPushView({ repo: opts.config.firefoxRepo, command: stackViewer, cwd: dry.cwd, commits: d.commits, served: await served(getRequest(decodeURIComponent(m[1]))) });
      } catch (e) {
        throw new HttpError(502, errorMessage(e));
      }
      return send(res, 200, "text/html; charset=utf-8", page);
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
      return send(res, 200, "text/html; charset=utf-8", pushTasks(d, pushCommits.get(dry.job)!, push.rev && runs ? { rev: push.rev, runs } : undefined).value);
    }
    if ((m = path.match(/^\/requests\/([^/]+)\/items\/([^/]+)\/file$/))) {
      const request = opts.state.getRequest(decodeURIComponent(m[1]));
      const item = request?.items[decodeURIComponent(m[2])];
      const rel = url.searchParams.get("path") ?? "";
      const file = request && item && AGENT_PATH.test(rel) ? itemFilePath(request, item, rel, opts.config) : undefined;
      if (!request || !item || !file) {
        throw new HttpError(404, "no such file");
      }
      let page: string;
      try {
        page = await renderAgentFile({
          mdViewer: opts.config.mdViewerCommand ?? viewerCommand(opts.config.stateDir, "md-viewer"),
          diffViewer: opts.config.diffViewerCommand ?? viewerCommand(opts.config.stateDir, "diff-viewer"),
          path: file,
          title: `${rel}: ${item.group.tests.join(", ")}`,
        });
      } catch (e) {
        throw new HttpError(502, errorMessage(e));
      }
      res.setHeader("Content-Security-Policy", AGENT_FILE_CSP);
      return send(res, 200, "text/html; charset=utf-8", page);
    }
    if ((m = path.match(/^\/requests\/([^/]+)\/items\/([^/]+)\/files\/([a-z]+)$/))) {
      const request = opts.state.getRequest(decodeURIComponent(m[1]));
      const item = request?.items[decodeURIComponent(m[2])];
      const which = m[3] as AgentFile;
      const file = request && item && AGENT_FILES.includes(which) ? agentFilePath(request, item, which, opts.config) : undefined;
      if (!request || !item || !file) {
        throw new HttpError(404, "no such file");
      }
      let page: string;
      try {
        page = await renderAgentFile({
          mdViewer: opts.config.mdViewerCommand ?? viewerCommand(opts.config.stateDir, "md-viewer"),
          diffViewer: opts.config.diffViewerCommand ?? viewerCommand(opts.config.stateDir, "diff-viewer"),
          path: file,
          title: `${which}: ${item.group.tests.join(", ")}`,
        });
      } catch (e) {
        throw new HttpError(502, errorMessage(e));
      }
      res.setHeader("Content-Security-Policy", AGENT_FILE_CSP);
      return send(res, 200, "text/html; charset=utf-8", page);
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
