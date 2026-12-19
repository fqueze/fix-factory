// What a try push runs, laid out like Treeherder's job view: GET /api/requests/<id>/pushes/<push>/tasks, read when its
// row opens. From its dry run (what it would run), and once made, Treeherder's runs of it.
import type { TryJob } from "../../cli/task-set.ts";
import type { DryRunResult, TreeherderJob } from "../../cli/try.ts";

// Without mach's task set, a label's platform, collection, group and symbol come from heuristics: tier 1, no chunk
// numbers for patterns. Label prefix of a test suite → its group and symbol, longest first when matching.
const SUITES: Record<string, [string, string]> = {
  "mochitest-plain": ["M", ""], "mochitest-plain-gpu": ["M", "gpu"], "mochitest-chrome": ["M", "c"], "mochitest-chrome-gpu": ["M", "gpu-c"],
  "mochitest-browser-chrome": ["M", "bc"], "mochitest-browser-a11y": ["M", "ba"], "mochitest-browser-media": ["M", "mda-bc"],
  "mochitest-devtools-chrome": ["M", "dt"], "mochitest-a11y": ["M", "a11y"], "mochitest-media": ["M", "mda"], "mochitest-remote": ["M", "remote"],
  xpcshell: ["X", "X"], reftest: ["R", "R"], crashtest: ["R", "C"], jsreftest: ["R", "J"],
  "web-platform-tests": ["W", "wpt"], "web-platform-tests-reftest": ["W", "Wr"], "web-platform-tests-wdspec": ["W", "Wd"],
  "web-platform-tests-crashtest": ["W", "Wc"], "web-platform-tests-print-reftest": ["W", "Wp"],
  marionette: ["Mn", ""], "marionette-unittest": ["Mn", "unit"], gtest: ["", "GTest"], cppunittest: ["", "cppunit"], jittest: ["", "Jit"],
};
const SUITE_NAMES = Object.keys(SUITES).sort((a, b) => b.length - a.length);

export function parseLabel(label: string): TryJob {
  const build = label.match(/^build-(.+)\/(\w+)$/);
  if (build) {
    return { label, platform: build[1], collection: build[2], group: "", symbol: "B", tier: 1 };
  }
  const test = label.match(/^test-(.+?)\/([a-z]+)-(.+)$/);
  const suite = test && SUITE_NAMES.find((s) => test[3] === s || test[3].startsWith(`${s}-`));
  if (!test || !suite) {
    return { label, platform: "other", collection: "opt", group: "", symbol: label, tier: 1 };
  }
  // What follows the suite: variants, then a chunk number, or * for every chunk.
  const rest = test[3].slice(suite.length + 1);
  const chunk = rest.match(/(?:^|-)(\d+|\*)$/);
  const suffix = (chunk ? rest.slice(0, chunk.index) : rest)
    .split("-")
    .filter(Boolean)
    .map((v) => `-${v === "standalone" ? "sa" : v}`)
    .join("");
  const [group, symbol] = SUITES[suite];
  return { label, platform: test[1], collection: test[2], group: group && group + suffix, symbol: (group ? symbol : symbol + suffix) + (chunk?.[1] ?? "") || "1", tier: 1 };
}

// Treeherder's names for machine platforms (thPlatformMap in its ui/helpers/constants.js), as rules: the OS and
// version, then the modifiers. x64 goes unsaid.
const OSES: [RegExp, (m: RegExpMatchArray) => string][] = [
  [/^linux(\d\d)(\d\d)-(32|64)/, (m) => `Linux ${m[1]}.${m[2]}${m[3] === "32" ? " x86" : ""}`],
  [/^linux64-aarch64/, () => "Linux AArch64"],
  [/^linux(64|32)?/, (m) => `Linux${m[1] === "32" ? " x86" : ""}`],
  [/^macosx(10|1\d|2\d)(\d\d)-(64|aarch64)/, (m) => `macOS ${m[1]}${m[2] === "00" ? "" : `.${m[2]}`}${m[3] === "aarch64" ? " AArch64" : ""}`],
  [/^(?:osx-cross|osx|macosx64)(-aarch64)?/, (m) => `macOS${m[1] ? " AArch64" : ""}`],
  [/^windows(\d\d)-(32|64|aarch64)(?:-(\d{4}|\d\dh\d))?/, (m) => `Windows ${m[1]}${m[2] === "32" ? " x86" : ""}${m[3] ? ` ${m[3].toUpperCase()}` : ""}${m[2] === "aarch64" ? " AArch64" : ""}`],
  [/^(?:windows2012|win)-?(32|64|aarch64)(-aarch64)?/, (m) => `Windows${m[1] === "32" ? " x86" : m[1] === "aarch64" || m[2] ? " AArch64" : ""}`],
  [/^android-em-(\d+)-x86_64/, (m) => `Android ${m[1]}.0 x86-64`],
  [/^android-5-0-(armv7|aarch64|x86_64|x86)/, (m) => `Android ${{ armv7: "ARMv7", aarch64: "AArch64", x86_64: "x86-64", x86: "x86" }[m[1]]}`],
];
const MODIFIERS: Record<string, string> = {
  qr: "", shippable: "Shippable", asan: "asan", tsan: "tsan", ccov: "CCov", devedition: "DevEdition", nightlyasrelease: "NightlyAsRelease",
  mingwclang: "MinGW", wayland: "Wayland", noopt: "NoOpt", lite: "Lite", snap: "Snap", hw: "Ref HW", ref: "", vms: "",
};
const NAMES: Record<string, string> = {
  "gecko-decision": "Gecko Decision Task", lint: "Linting", doc: "Documentation", toolchains: "Toolchains", fetch: "Fetch", diff: "Diffoscope",
  other: "Other", ios: "iOS", "AC-android-all": "Android Components", "fenix-android-all": "Fenix", "focus-android-all": "Focus Android",
};

export function platformName(p: string): string {
  for (const [re, name] of OSES) {
    const m = p.match(re);
    if (m) {
      const mods = p.slice(m[0].length).split("-").filter(Boolean);
      // Treeherder puts VM last: "macOS 15 AArch64 Shippable VM".
      return [name(m), ...mods.map((t) => MODIFIERS[t] ?? t), mods.includes("vms") ? "VM" : ""].filter(Boolean).join(" ");
    }
  }
  return NAMES[p] ?? p;
}

interface Group {
  symbol: string; // "" for jobs not in a group
  tier: number;
  jobs: TryJob[];
}

interface Row {
  name: string;
  collection: string;
  groups: Group[];
}

// Treeherder's thOptionOrder; its rows follow thPlatformMap, which lists builds first, then each OS by version.
const OPTION_ORDER: Record<string, number> = { opt: 1, pgo: 2, asan: 3, tsan: 4, debug: 5 };
const OS_ORDER = ["Linux", "macOS", "Windows", "Android"];
// Then build platforms (no OS version), which thPlatformMap lists before the test platforms, but after them on Windows.
function osRank(name: string): number {
  const i = OS_ORDER.findIndex((os) => name.startsWith(os));
  const build = !/^\S+ \d/.test(name);
  return (i < 0 ? OS_ORDER.length : i) * 2 + (build === (OS_ORDER[i] === "Windows") ? 1 : 0);
}
const alphaNum = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

export function rowsOf(jobs: TryJob[]): Row[] {
  const rows = new Map<string, Row>();
  for (const job of jobs) {
    const name = platformName(job.platform);
    const key = `${name} ${job.collection}`;
    const row = rows.get(key) ?? { name, collection: job.collection, groups: [] };
    rows.set(key, row);
    const group = row.groups.find((g) => g.symbol === job.group && g.tier === job.tier);
    if (group) {
      group.jobs.push(job);
    } else {
      row.groups.push({ symbol: job.group, tier: job.tier, jobs: [job] });
    }
  }
  for (const row of rows.values()) {
    // Like Treeherder: groups by symbol length and tier, so ungrouped jobs come first; jobs by symbol.
    row.groups.sort((a, b) => a.symbol.length + a.tier - b.symbol.length - b.tier || alphaNum(a.symbol, b.symbol));
    row.groups.forEach((g) => g.jobs.sort((a, b) => alphaNum(a.symbol, b.symbol)));
  }
  return [...rows.values()].sort(
    (a, b) => osRank(a.name) - osRank(b.name) || alphaNum(a.name, b.name) || (OPTION_ORDER[a.collection] ?? 10) - (OPTION_ORDER[b.collection] ?? 10),
  );
}

// What a job's run came to, in Treeherder's colours: its result once completed, else its state.
function runClass(j: TreeherderJob): string {
  return j.state === "completed" ? (["success", "testfailed", "busted", "exception", "retry", "usercancel"].includes(j.result) ? j.result : "unknown") : j.state === "running" ? "running" : "pending";
}

// A job of a row: each of its runs, the ones Treeherder has (coloured by result, linked there), then those not
// scheduled yet.
export interface TaskJob {
  title: string;
  symbol: string;
  runs: { cls: string; href: string; result: string }[];
  pending: number;
}

export interface PushTasks {
  folders: string[]; // the folders it runs (mach try's test paths); none: all of its suites' tests
  commits: { sha: string; subject: string }[]; // newest first
  rows: { name: string; collection: string; groups: { symbol: string; tier: number; jobs: TaskJob[] }[] }[];
  command: string;
  config: string; // its try_task_config.json
}

// Each task appears once per run; builds are B, or Ba when they become artifact builds. Once made (rev, runs), each
// run as Treeherder has it.
export function buildPushTasks(d: DryRunResult, commits: { sha: string; subject: string }[] = d.commits.map((sha) => ({ sha, subject: "" })), made?: { rev: string; runs: TreeherderJob[] }): PushTasks {
  const config = d.tryTaskConfig;
  const artifact = config["use-artifact-builds"] === true;
  const rebuild = (config.rebuild as number | Record<string, number> | undefined) ?? 1;
  const jobs = d.jobs ?? d.tasks.map(parseLabel);
  // The builds the tests need run once. A per-label rebuild names the selected label, which may be the job's chunk pattern.
  const builds = new Set(jobs.map((j) => j.build));
  const runsOf = (j: TryJob) => (builds.has(j.label) ? 1 : typeof rebuild === "number" ? rebuild : (rebuild[j.label] ?? rebuild[j.label.replace(/-\d+$/, "-*")] ?? 1));
  const runs = new Map<string, TreeherderJob[]>();
  for (const r of [...(made?.runs ?? [])].sort((a, b) => a.id - b.id)) runs.set(r.job_type_name, [...(runs.get(r.job_type_name) ?? []), r]);
  const job = (j: TryJob): TaskJob => {
    // Retries are runs too.
    const these = runs.get(j.label) ?? [];
    return {
      title: `${j.label}${artifact && j.artifact ? " (artifact build)" : ""}`,
      symbol: artifact && j.artifact ? `${j.symbol}a` : j.symbol,
      runs: these.map((r) => ({ cls: runClass(r), href: `https://treeherder.mozilla.org/jobs?repo=try&revision=${made!.rev}&selectedTaskRun=${r.task_id}.${r.retry_id}`, result: r.state === "completed" ? r.result : r.state })),
      pending: Math.max(0, runsOf(j) - these.length),
    };
  };
  const env = config.env as Record<string, string> | undefined;
  let folders: string[] = [];
  try {
    folders = [...new Set(Object.values(JSON.parse(env?.MOZHARNESS_TEST_PATHS ?? "{}") as Record<string, string[]>).flat())].sort();
  } catch {
    folders = []; // not JSON: shown in the config
  }
  return {
    folders,
    commits,
    rows: rowsOf(jobs).map((row) => ({ name: row.name, collection: row.collection, groups: row.groups.map((g) => ({ symbol: g.symbol, tier: g.tier, jobs: g.jobs.map(job) })) })),
    command: d.command.join(" "),
    config: JSON.stringify(config, null, 2),
  };
}
