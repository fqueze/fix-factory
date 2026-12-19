// What an item's jobs wrote, and the end of a job's log: files of the state directory, read for ui.ts.
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { itemDir } from "../../lib/kept.ts";
import type { ItemView, RequestState } from "../../types.ts";
import { cut } from "./text.ts";

export interface FileEntry {
  path: string; // relative to the state directory: what `ui.ts show` takes
  bytes: number;
  mtime: string;
  job?: string; // the job whose report it is
  files?: number; // a folder of that many files
}

function walk(dir: string, out: string[]): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) out.push(p);
  }
}

// Its author's notes and artifacts (copied to its folder when a run ends), and its jobs' reports. A folder of more than
// `fold` files (a tool's checkout an agent left there) is one entry, unless it's the one asked for.
export function itemFiles(stateDir: string, r: RequestState, i: ItemView, opts: { under?: string; fold?: number } = {}): FileEntry[] {
  const fold = opts.fold ?? 10;
  const top = itemDir(stateDir, r.id, i.id);
  const dir = opts.under === undefined ? top : join(top, opts.under);
  const paths: string[] = [];
  if (existsSync(dir)) walk(dir, paths);
  const entry = (p: string, job?: string): FileEntry => {
    const st = statSync(p);
    return { path: relative(stateDir, p), bytes: st.size, mtime: st.mtime.toISOString(), ...(job ? { job } : {}) };
  };
  // Each file under its folder below `dir`, a folder with too many as one entry.
  const byFolder = new Map<string, string[]>();
  for (const p of paths.sort()) {
    const parts = relative(dir, p).split(sep);
    const key = parts.length > 2 ? parts.slice(0, 2).join(sep) : "";
    byFolder.set(key, [...(byFolder.get(key) ?? []), p]);
  }
  const out: FileEntry[] = [];
  for (const [folder, list] of byFolder) {
    if (folder === "" || list.length <= fold) out.push(...list.map((p) => entry(p)));
    else out.push({ path: relative(stateDir, join(dir, folder)), bytes: list.reduce((n, p) => n + statSync(p).size, 0), mtime: "", files: list.length });
  }
  if (opts.under !== undefined) return out;
  const reports = i.jobs.map((j) => ({ job: j, path: join(stateDir, "requests", r.id, "reports", `${j}.json`) })).filter((x) => existsSync(x.path));
  return [...out, ...reports.map((x) => entry(x.path, x.job))];
}

// The last `bytes` of a file, from a line start.
export function tail(path: string, bytes: number): string {
  const size = statSync(path).size;
  const start = Math.max(0, size - bytes);
  const buf = Buffer.alloc(size - start);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buf, 0, buf.length, start);
  } finally {
    closeSync(fd);
  }
  const text = buf.toString("utf8");
  return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
}

// An agent's out.log (Claude Code's stream-json) in lines: what it said, the tools it called, its result.
export function streamLines(text: string, width: number): string[] {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    let msg: { type?: string; parent_tool_use_id?: string | null; message?: { content?: unknown }; result?: string; subtype?: string; is_error?: boolean; total_cost_usd?: number };
    try {
      msg = JSON.parse(raw);
    } catch {
      continue; // a line cut by the tail, or still being written
    }
    if (msg.type === "assistant" && !msg.parent_tool_use_id && Array.isArray(msg.message?.content)) {
      for (const b of msg.message.content as { type: string; text?: string; name?: string; input?: Record<string, unknown> }[]) {
        if (b.type === "text" && b.text?.trim()) out.push(`said: ${cut(b.text, width)}`);
        else if (b.type === "tool_use") {
          const input = b.input ?? {};
          const arg = input.command ?? input.file_path ?? input.pattern ?? input.description ?? (b.name === "StructuredOutput" ? "(its report)" : JSON.stringify(input));
          out.push(`${b.name}: ${cut(String(arg), width)}`);
        }
      }
    } else if (msg.type === "result") {
      out.push(`result${msg.is_error ? " (error)" : ""}: ${cut(msg.result ?? msg.subtype ?? "", width)}${msg.total_cost_usd !== undefined ? ` · $${msg.total_cost_usd.toFixed(2)}` : ""}`);
    }
  }
  return out;
}

// The end of a job's log: an agent's last turns, a script's stderr and stdout.
export function jobLog(stateDir: string, job: string, lines: number, agent: boolean): { file: string; lines: string[] }[] {
  const dir = join(stateDir, "jobs", job);
  const logs: { file: string; lines: string[] }[] = [];
  const last = (l: string[]) => (lines > 0 ? l.slice(-lines) : l);
  for (const name of agent ? ["out.log", "err.log"] : ["err.log", "out.log"]) {
    const path = join(dir, name);
    if (!existsSync(path) || statSync(path).size === 0) continue;
    const text = tail(path, lines > 0 ? (agent && name === "out.log" ? 400_000 : 64_000) : Infinity);
    const l = agent && name === "out.log" ? streamLines(text, 300) : text.trimEnd().split("\n").map((x) => cut(x, 400));
    logs.push({ file: relative(stateDir, path), lines: last(l) });
  }
  return logs;
}
