// What ui.ts says about itself: its commands' help, the guide (read first), the --json schemas.

export interface CommandHelp {
  usage: string;
  answers: string; // the question it answers
  options: string[]; // those beyond the global ones
}

export const COMMANDS: Record<string, CommandHelp> = {
  list: { usage: "ui.ts [list] [--all]", answers: "Where every request stands: one line each, active and queued ones, the latest finished.", options: ["--all  every finished request too"] },
  request: {
    usage: "ui.ts <request> [--limit n] [--all]",
    answers: "A request's ⚑s, its work items one line each (needs you first; those done by id), its latest try pushes.",
    options: ["--limit <n>  items shown (default 50, 0: all)", "--all  a line for each done item too"],
  },
  item: {
    usage: "ui.ts <request> <item> [--limit n]",
    answers: "An item in detail: its tests, where it stands, its author's last report, its ⚑s, patches, pushes and jobs.",
    options: ["--limit <n>  its last n jobs (default 10, 0: all)"],
  },
  plan: { usage: "ui.ts plan <request> [patch|item]", answers: "The test plans of a request's stacks, or of one patch or item's patches.", options: [] },
  files: {
    usage: "ui.ts files <request> <item> [folder]",
    answers: "The files an item's jobs wrote (its author's notes and artifacts, its jobs' reports), one line each; a big folder as one line.",
    options: ["[folder]  every file under that folder of the item's"],
  },
  show: {
    usage: "ui.ts show [<request> <item>] <path> [--lines n] [--from n]",
    answers: "One file: of an item (a path `files` lists), or of the state directory.", options: ["--lines <n>  lines shown (default 200, 0: all)", "--from <n>  first line shown (default 1)"],
  },
  errors: {
    usage: "ui.ts errors [request] [item] [--all]",
    answers: "Jobs that failed and weren't run again since, with their error; same job, same error: one line.",
    options: ["--all  also those run again since, and in finished requests", "--limit <n>  lines shown (default 40, 0: all)"],
  },
  job: { usage: "ui.ts job <job> [--lines n]", answers: "A job: what it was, how it ended, the end of its log (an agent's last turns).", options: ["--lines <n>  log lines shown (default 30, 0: all)"] },
  history: { usage: "ui.ts history <request> <item> [--limit n]", answers: "An item's timeline: states, jobs, reports, patches, ⚑s and your answers.", options: ["--limit <n>  its last n entries (default 60, 0: all)"] },
  search: {
    usage: "ui.ts search <test|bug|D123|path> [--diffs]",
    answers: "Items of every request touching a test, bug, revision or path: duplicate work.",
    options: ["--diffs  also the files each patch's commit changes (git: slower)", "--all  every match in finished requests (default: the first 5)"],
  },
  guide: { usage: "ui.ts guide", answers: "What this data can and can't tell. Read this first.", options: [] },
  schemas: { usage: "ui.ts schemas", answers: "The shapes of --json outputs.", options: [] },
};

export const GLOBAL_OPTIONS = [
  "--json  the model as JSON instead of text (never cut)",
  "--state <dir>  the state directory (default: the config's stateDir)",
  "--config <file>  factory.config.json (default: $FACTORY_CONFIG, else the factory's own)",
  "--no-cache  fold every request's events again (cache: ~/.cache/fix-factory/ui)",
  "--quiet  no progress on stderr; --progress  progress even when a coding agent runs it (off there by default)",
  "--help  this command's help",
];

export const EXIT_CODES = ["0  success (errors found by `errors` are its answer, not a failure)", "1  usage: a bad option, a missing argument, an ambiguous id (its candidates listed)", "2  not found: no such request, item, patch, job or file"];

export function mainHelp(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((c) => c.length));
  return [
    "ui.ts — where the factory's requests stand, read from its state directory (the server needn't run)",
    "",
    "Usage: node src/cli/ui.ts [command] [args] [options]",
    "",
    "Commands:",
    ...Object.entries(COMMANDS).map(([c, h]) => `  ${c.padEnd(width)}  ${h.answers}`),
    "",
    "Global options:",
    ...GLOBAL_OPTIONS.map((o) => `  ${o}`),
    "",
    "New here? Run `ui.ts guide`. `ui.ts <command> --help` for a command's options.",
  ].join("\n");
}

export function commandHelp(name: string): string {
  const h = COMMANDS[name];
  return [h.usage, "", h.answers, ...(h.options.length ? ["", "Options:", ...h.options.map((o) => `  ${o}`)] : []), "", "Global options:", ...GLOBAL_OPTIONS.map((o) => `  ${o}`)].join("\n");
}

export const GUIDE = `ui.ts — what the factory's state can and cannot tell you

Read this once. It reads the state directory (requests/<id>/events.jsonl, jobs/, reports) the way the
page does, through the same models: what it says an item waits for is what the page says. Read-only:
it never sends a command. Ids are copyable; pass a unique part of one (a request's date or words, an
item's test name) and it says what it resolved to on stderr.

THE WORDS

  request   what the user asked the factory to do (r-…). Its step: request, first signal, work list,
            investigate and fix, stack, verify on try, meta bug, submit, review comments, landing, done.
  item      a piece of a request, usually one test's failures (i-…), with its patches (p-…).
  job       something the factory runs (j-…): an agent (investigate-and-fix is an item's author), a
            script (stack.ts, try.ts…), a build, a try push.
  ⚑         something waiting for the user: its key is what dismissing or answering it names.
  bucket    where an item stands: needs you, working, waiting for try, landable, submitted, to review,
            ready, pending, landed, handed over, closed.

QUESTIONS AND COMMANDS

  Where does each request stand?            ui.ts
  What needs the user, in request R?        ui.ts R          (⚑ lines, items [needs you] first)
  Where is item I, and why?                 ui.ts R I        (its sentence, report, ⚑s, jobs)
  What failed?                              ui.ts errors [R] [I], then ui.ts job J
  What happened to item I, in order?        ui.ts history R I
  What did its author write?                ui.ts files R I, then ui.ts show R I <path>
  Is test T, bug B or revision D worked on elsewhere?   ui.ts search T

TRAPS

  "working" counts items, the other buckets count patches
    An item with three patches ready counts 3 in ready, 1 in working while its author runs. A
    request's counts don't add up to its items.

  A failed job is an error that matters only until something ran it again
    Polls and fetches fail and are retried all the time. \`errors\` hides a failure once a retry of
    it, or the same job for the same item, patch or push, ran without failing; and those of items
    and requests that are done. It groups the same error of the same job (×n). --all shows them all.

  "stalled" means the factory should be working on it and nothing runs
    The planner holds jobs back at its caps (agents, builds, worktrees): that's "waiting for an
    agent", not stalled. Stalled after a failure: the item's last job failed; see \`errors R I\`.

  Ages are by the state's clock
    A frozen copy of the state (frozen.json) is read at its own time. A "running" job of a state the
    orchestrator no longer runs on stays running.

  The folded state is cached
    In ~/.cache/fix-factory/ui, by events file size: a request that changed is folded again (seconds
    for the biggest). --no-cache folds them all again.

  search matches what the state names
    Test paths, item messages and tasks, patch titles, bugs, revisions; a source file a patch
    changes only with --diffs (git). A test fixed in another request under another path isn't
    found: try its file name.

  The text is cut, --json isn't
    Prose (errors, reports, statuses) is cut at a width, ending in "…"; ids and paths never are.
    Lists say what they left out ("… 12 more (--limit 0)").

EXIT CODES

${EXIT_CODES.map((c) => `  ${c}`).join("\n")}
`;

export const SCHEMAS = `ui.ts: --json outputs

Every --json output is the model the text is made from, never cut. Times are ISO strings.

ui.ts --json
  { active: RequestSummary[], queued: RequestSummary[], finished: RequestSummary[], unrouted: RequestSummary[] }

RequestSummary (src/view/model/summary.ts)
  { id, section, unrouted, name, metaBug?: {bug, summary}, needs, progress: Progress, submitted, needsYou,
    summary, prompt?, cost, routeOutcome?, createdAt, finishedAt?, updatedAt }
Progress: { "needs you", working, "waiting for try", landable, submitted, "to review", ready, pending, landed,
  "handed over", closed: number }

ui.ts <request> --json: RequestDetail (src/view/model/items.ts)
  { summary: RequestSummary, step, kind, text, folder?, flags: FlagEntry[], refused: [{key, command, detail?, t}],
    items: ItemEntry[], pushes: PushEntry[], stacks: [{id, patches: string[]}] }
ItemEntry: { id, name, label, state, bucket, status: ItemStatus, patches: PatchEntry[], flags: number }
ItemStatus: { cls, text, movedTo?, since?, detail?, flag?, stalled? }
PatchEntry: { id, title, bug, revision?, sha, cls, state: Segment[] }
Segment (src/view/model/rows.ts): {t: "status", status} | {t: "text", text} | {t: "fixes", items} | {t: "for", item}
  | {t: "landable", lando?} | {t: "up to date", since} | {t: "review", what, reviewers: [{name, status}]}
FlagEntry: { key, text, detail, since, item?, patch?, push?, job? }
PushEntry: { id, name, title?, purpose, status, result?, rev?, url?, declined?, failing: string[], plannedAt? }

ui.ts <request> <item> --json: ItemDetail
  ItemEntry & { request, message, tests, configs, task?, detail?, report?: {job, prompt, state?, summary?, question?,
    disagreement?}, said?, flagList: FlagEntry[], pushes: PushEntry[], jobs: JobEntry[], movedTo? }
JobEntry: { job, name, label, item?, patch?, push?, status: "running"|"ok"|"failed"|"cancelled"|"lost", startedAt,
  endedAt?, exitCode?, error?, outcome?, model?, costUsd? }

ui.ts plan … --json: TestPlans[] (src/view/model/test-plans.ts)
  [{ request, stack, entries: [{patch, revision?, title, text?, sent?: {revision, t, text}, revisable, setting,
    writing?, waits?, tests}] }]

ui.ts files … --json: [{ path, bytes, mtime, job? }]   (path: relative to the state directory)
ui.ts show <path> --json: { path, from, lines: string[], total }
ui.ts errors --json: { errors: ErrorEntry[], hidden }
ErrorEntry: JobEntry & { request, times, firstAt, redone }
ui.ts job <job> --json: { job: JobEntry, request, cmd, cwd, logs: [{file, lines: string[]}] }
ui.ts history … --json: [{ t, type, text, job?, patch? }]
ui.ts search … --json: [{ request, open, item?, bucket?, state?, patch?, matched }]
`;
