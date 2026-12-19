// Where the factory's requests stand, for Claude (and you) in a terminal: the page's models as compact text, or --json.
// Reads the state directory itself: works with the server down. `node src/cli/ui.ts guide` first; docs/CLI.md.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { renderScope } from "../server/pages/common.ts";
import type { RequestState } from "../types.ts";
import { buildErrors } from "../view/model/errors.ts";
import { buildItemHistory } from "../view/model/history.ts";
import { buildItemDetail, buildRequestDetail, jobEntry } from "../view/model/items.ts";
import { search } from "../view/model/search.ts";
import { buildSummary, overviewOrder } from "../view/model/summary.ts";
import { buildTestPlans, liveStacks } from "../view/model/test-plans.ts";
import { itemFiles, jobLog } from "./ui/files.ts";
import { COMMANDS, commandHelp, GUIDE, mainHelp, SCHEMAS } from "./ui/guide.ts";
import { StateReader, type UiConfig } from "./ui/load.ts";
import { errorsText, filesText, historyText, itemText, jobLine, overviewText, requestText, searchText, testPlansText } from "./ui/text.ts";

export class UiError extends Error {
  readonly code: 1 | 2;
  constructor(code: 1 | 2, message: string) {
    super(message);
    this.code = code;
  }
}
const usage = (m: string) => new UiError(1, m);
const notFound = (m: string) => new UiError(2, m);

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void; // what changes the answer's meaning (what an id resolved to), and progress
  env: NodeJS.ProcessEnv;
}

const OPTIONS = {
  json: { type: "boolean" },
  all: { type: "boolean" },
  limit: { type: "string" },
  lines: { type: "string" },
  from: { type: "string" },
  state: { type: "string" },
  config: { type: "string" },
  "no-cache": { type: "boolean" },
  quiet: { type: "boolean" },
  progress: { type: "boolean" },
  diffs: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

// A coding agent's own environment variables: progress on stderr is noise to it.
export function isAgentCaller(env: NodeJS.ProcessEnv): boolean {
  return ["CLAUDECODE", "CODEX_SANDBOX", "GEMINI_CLI", "OPENCODE"].some((k) => env[k] !== undefined && env[k] !== "" && env[k] !== "0");
}

function loadUiConfig(values: { state?: string; config?: string }, env: NodeJS.ProcessEnv): UiConfig {
  const path = values.config ?? env.FACTORY_CONFIG ?? resolve(import.meta.dirname, "..", "..", "factory.config.json");
  const config = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as UiConfig) : undefined;
  const stateDir = values.state ?? config?.stateDir;
  if (!stateDir) throw usage(`no state directory: --state <dir>, or a config (${path} doesn't exist)`);
  if (!existsSync(join(stateDir, "requests"))) throw notFound(`${stateDir} has no requests/: not a factory state directory`);
  return { ...config, stateDir };
}

const num = (v: string | undefined, dflt: number, name: string) => {
  if (v === undefined) return dflt;
  if (!/^\d+$/.test(v)) throw usage(`--${name} takes a number, not ${JSON.stringify(v)}`);
  return Number(v);
};

// An id, or a unique part of one; told on stderr when it was a part.
function resolveId(kind: string, given: string, ids: string[], io: Io, also?: (id: string) => string[]): string {
  if (ids.includes(given)) return given;
  const g = given.toLowerCase();
  let matches = ids.filter((id) => id.toLowerCase().includes(g));
  if (!matches.length && also) matches = ids.filter((id) => also(id).some((x) => x.toLowerCase().includes(g)));
  if (matches.length === 1) {
    io.err(`${kind} “${given}” is ${matches[0]}`);
    return matches[0];
  }
  if (!matches.length) throw notFound(`no ${kind} matches “${given}”`);
  throw usage(`“${given}” matches ${matches.length} ${kind}s: ${matches.slice(0, 10).join(" ")}${matches.length > 10 ? " …" : ""}`);
}

export async function run(args: string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args, options: OPTIONS, allowPositionals: true });
  } catch (e) {
    io.err(`${(e as Error).message}\n\n${mainHelp()}`);
    return 1;
  }
  const { values, positionals } = parsed;
  const [first, ...rest] = positionals;
  const command = first === undefined ? "list" : first in COMMANDS ? first : rest.length ? "item" : "request";
  const pos = first !== undefined && first in COMMANDS ? rest : positionals;
  if (values.help) {
    io.out(first === undefined ? mainHelp() : commandHelp(command));
    return 0;
  }
  if (command === "guide") return io.out(GUIDE.trimEnd()), 0;
  if (command === "schemas") return io.out(SCHEMAS.trimEnd()), 0;
  try {
    const progress = !values.quiet && (values.progress || !isAgentCaller(io.env));
    const cache = values["no-cache"] ? undefined : join(io.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "fix-factory", "ui");
    const reader = new StateReader(loadUiConfig(values, io.env), cache);
    const ui = new Ui(reader, io, values, progress);
    io.out(renderScope(() => ui.run(command, pos)));
    return 0;
  } catch (e) {
    if (!(e instanceof UiError)) throw e;
    io.err(`ui.ts: ${e.message}`);
    return e.code;
  }
}

type Values = { json?: boolean; all?: boolean; limit?: string; lines?: string; from?: string; diffs?: boolean };

class Ui {
  private readonly reader: StateReader;
  private readonly io: Io;
  private readonly values: Values;
  private readonly progress: boolean;
  private readonly now: number;
  constructor(reader: StateReader, io: Io, values: Values, progress: boolean) {
    this.reader = reader;
    this.io = io;
    this.values = values;
    this.progress = progress;
    this.now = reader.now();
  }

  private out(json: unknown, text: () => string): string {
    return this.values.json ? JSON.stringify(json, null, 1) : text();
  }

  private all(): RequestState[] {
    if (this.progress) this.io.err("reading every request's state…");
    return this.reader.all();
  }

  private request(given: string | undefined): RequestState {
    if (given === undefined) throw usage("which request? (ui.ts lists them)");
    const id = resolveId("request", given, this.reader.ids(), this.io);
    const r = this.reader.request(id);
    if (!r) throw notFound(`${id} has no events yet`);
    return r;
  }

  private item(r: RequestState, given: string | undefined): string {
    if (given === undefined) throw usage(`which item of ${r.id}? (ui.ts ${r.id} lists them)`);
    return resolveId("item", given, Object.keys(r.items), this.io, (id) => r.items[id].group.tests);
  }

  run(command: string, pos: string[]): string {
    const v = this.values;
    switch (command) {
      case "list": {
        const requests = this.all();
        const env = this.reader.env();
        const order = overviewOrder(requests);
        const byId = new Map(requests.map((r) => [r.id, r]));
        const sum = (ids: string[]) => ids.map((id) => buildSummary(byId.get(id)!, env));
        const lists = { active: sum(order.active), queued: sum(order.queued), finished: sum(order.finished), unrouted: sum(order.unrouted) };
        return this.out(lists, () => overviewText({ ...lists, unrouted: lists.unrouted.length }, v.all ? lists.finished.length : 5));
      }
      case "request": {
        const r = this.request(pos[0]);
        const d = buildRequestDetail(r, this.reader.env());
        return this.out(d, () => requestText(d, this.now, num(v.limit, 50, "limit"), v.all));
      }
      case "item": {
        const r = this.request(pos[0]);
        const d = buildItemDetail(r, r.items[this.item(r, pos[1])], this.reader.env());
        return this.out(d, () => itemText(d, this.now, num(v.limit, 10, "limit")));
      }
      case "plan": {
        const r = this.request(pos[0]);
        let plans = liveStacks(r).flatMap((s) => buildTestPlans(r, s) ?? []);
        if (pos[1] !== undefined) {
          // A patch by its id, else an item (its patches).
          const id = pos[1] in r.patches ? pos[1] : this.item(r, pos[1]);
          const of = (p: string) => p === id || r.patches[p]?.item === id;
          plans = plans.map((tp) => ({ ...tp, entries: tp.entries.filter((e) => of(e.patch)) })).filter((tp) => tp.entries.length);
        }
        return this.out(plans, () => testPlansText(plans, this.now));
      }
      case "files": {
        const r = this.request(pos[0]);
        const i = r.items[this.item(r, pos[1])];
        const files = itemFiles(this.reader.stateDir, r, i, pos[2] === undefined ? {} : { under: pos[2], fold: Infinity });
        return this.out(files, () => filesText(r.id, i.id, files));
      }
      case "show": {
        if (pos[0] === undefined) throw usage("which file? (ui.ts files <request> <item> lists an item's)");
        let path: string | undefined;
        let name = pos[0];
        if (pos.length >= 3) {
          // An item's file: under its folder, else under its request's (reports/<job>.json).
          const r = this.request(pos[0]);
          const item = this.item(r, pos[1]);
          name = pos[2];
          path = this.reader.dataPath(name, join("requests", r.id, "items", item)) ?? this.reader.dataPath(name, join("requests", r.id));
        } else {
          path = this.reader.dataPath(name);
        }
        if (!path) throw notFound(`no file ${name} in ${this.reader.stateDir}`);
        const all = readFileSync(path, "utf8").split("\n");
        if (all.at(-1) === "") all.pop();
        const from = Math.max(1, num(v.from, 1, "from"));
        const n = num(v.lines, 200, "lines");
        const lines = all.slice(from - 1, n > 0 ? from - 1 + n : undefined);
        const left = all.length - (from - 1) - lines.length;
        return this.out({ path: name, from, lines, total: all.length }, () => [...lines.map((l) => (l.length > 1000 ? `${l.slice(0, 999)}… (${l.length} characters, --json for all)` : l)), ...(left > 0 ? [`… ${left} more lines (--from ${from + lines.length})`] : [])].join("\n"));
      }
      case "errors": {
        const requests = pos[0] !== undefined ? [this.request(pos[0])] : this.all().filter((r) => v.all || r.step !== "done");
        const item = pos[1] !== undefined ? this.item(requests[0], pos[1]) : undefined;
        const errors = requests.flatMap((r) => buildErrors(r, { item, all: v.all }));
        const hidden = v.all ? 0 : requests.flatMap((r) => buildErrors(r, { item, all: true })).reduce((n, e) => n + e.times, 0) - errors.reduce((n, e) => n + e.times, 0);
        return this.out({ errors, hidden }, () => errorsText(errors, this.now, num(v.limit, 40, "limit"), hidden));
      }
      case "job": {
        const given = pos[0];
        if (given === undefined) throw usage("which job?");
        const r = this.all().find((x) => given in x.jobs);
        if (!r) throw notFound(`no request has a job ${given}`);
        const j = r.jobs[given];
        const logs = jobLog(this.reader.stateDir, j.job, num(v.lines, 30, "lines"), j.kind === "agent");
        const entry = jobEntry(j);
        return this.out({ job: entry, request: r.id, cmd: j.cmd, cwd: j.cwd, logs }, () =>
          [
            `${r.id}${j.item ? ` ${j.item}` : ""}: ${jobLine(entry, this.now)}`,
            `${j.kind}${j.model ? ` ${j.model}` : ""}${j.purpose?.reason ? ` · why: ${j.purpose.reason.split("\n")[0].slice(0, 200)}` : ""}${j.costUsd !== undefined ? ` · $${j.costUsd.toFixed(2)}` : ""} · cwd ${j.cwd}`,
            ...(j.kind === "agent" ? [] : [`cmd: ${j.cmd.join(" ").slice(0, 400)}`]),
            ...logs.flatMap((l) => [`${l.file}:`, ...l.lines.map((x) => `  ${x}`)]),
          ].join("\n"),
        );
      }
      case "history": {
        const r = this.request(pos[0]);
        const item = this.item(r, pos[1]);
        if (this.progress) this.io.err(`reading ${r.id}'s events…`);
        const h = buildItemHistory(r, item, this.reader.events(r.id));
        return this.out(h, () => historyText(h, num(v.limit, 60, "limit")));
      }
      case "search": {
        const term = pos.join(" ");
        if (!term) throw usage("search what? a test path or part of one, a bug number, D<revision>");
        const repo = this.reader.config.firefoxRepo;
        const files = v.diffs && repo ? (sha: string) => spawnSync("git", ["show", "--name-only", "--format=", sha], { cwd: repo, encoding: "utf8" }).stdout.split("\n").filter(Boolean) : undefined;
        const hits = search(this.all(), term, this.reader.env(), files);
        return this.out(hits, () => searchText(term, hits, v.all));
      }
    }
    throw usage(`unknown command ${command}`);
  }
}

if (import.meta.main) {
  process.exitCode = await run(process.argv.slice(2), { out: (s) => process.stdout.write(s + "\n"), err: (s) => process.stderr.write(s + "\n"), env: process.env });
}
