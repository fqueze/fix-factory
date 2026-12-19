# `ui.ts`: where the factory's requests stand, in a terminal

`node src/cli/ui.ts` answers what the page answers (where each request stands, what needs you, what an item waits
for, what failed) as compact text, for Claude first and for you. It reads the state directory itself, through the
page's models (`src/view/model/`): it works with the server down, and what it says an item waits for is what the page
says. Read-only: it never sends a command. Recovery agents use it (`prompts/recover.md`, as `{ui}`) rather than reading
`events.jsonl`.

`ui.ts guide` is the part to read first: what the data can and can't tell, and its traps. `ui.ts schemas` gives the
shape of every `--json` output, `ui.ts <command> --help` a command's options.

## Design

- **Summary first, one line per thing, each with the ids to drill down with.** A request's line has its id; its view
  lists its ⚑s by key and its items by id; an item's view lists its patches, pushes and jobs by id. Ids and paths are
  never cut; prose (errors, reports, statuses) is, ending in `…`.
- **Lists say what they left out**: `… 12 more (--limit 0)`, `landed (13, --all for their lines): <ids>`, `… 29 more
  finished (--all)`. A request's done items are listed by id only; a folder of more than ten files an agent left in
  an item's folder is one line.
- **`--json` everywhere**: the model the text is made from, never cut.
- **Ids by a part**: a request's date or words, an item's test name. What it resolved to goes to stderr; several
  matches is a usage error listing them.
- **Progress off for agents**: stderr's progress lines are off when `CLAUDECODE` (or another coding agent's variable)
  is set, unless `--progress`; `--quiet` turns them off for you.
- **Fast enough to ask often**: folding every request's events takes 15 s (870 MB of them); each folded state is
  cached in `~/.cache/fix-factory/ui/<state dir hash>/`, by its events file's size, so only requests that changed
  are folded again (a second or two for the biggest). A sandbox that can't write there folds each time.

## Commands

| Command | Answers |
|---|---|
| `ui.ts [list] [--all]` | Every request, one line: its ⚑, its items by bucket, its submitted patches, try. Active, queued, the latest 5 finished. |
| `ui.ts <request> [--all]` | Its ⚑s (key, item, what they ask), its items one line each (needs you first), its latest try pushes. |
| `ui.ts <request> <item>` | Its tests, sentence, last agent report, its author's answer, ⚑s, patches (revision, bug, review), pushes, last 10 jobs. |
| `ui.ts plan <request> [patch\|item]` | Test plans, and whether each can be sent. |
| `ui.ts files <request> <item> [folder]` | The files its jobs wrote (notes, artifacts) and its jobs' reports. |
| `ui.ts show [<request> <item>] <path>` | One file, `--lines`/`--from`. |
| `ui.ts errors [request] [item] [--all]` | Failed jobs nothing ran again since, with their error, the same error of the same job as one line. |
| `ui.ts job <job>` | A job, how it ended, its log's end: an agent's last turns (what it said, its tool calls, its result), a script's stderr. |
| `ui.ts history <request> <item>` | Its timeline: states, jobs (one line each, started and ended), reports, new commits, ⚑s and their answers, your messages. |
| `ui.ts search <test\|bug\|D123\|path> [--diffs]` | Items of every request touching it: duplicate work. `--diffs` also searches the files patches change (git). |
| `ui.ts guide`, `ui.ts schemas` | Read first; `--json` shapes. |

Global options: `--json`, `--state <dir>` (default: the config's `stateDir`), `--config <file>` (default:
`$FACTORY_CONFIG`, else the factory's `factory.config.json`), `--no-cache`, `--quiet`, `--progress`, `--help`.

Exit codes: 0 success (errors found are an answer, not a failure); 1 usage (a bad option, a missing argument, an
ambiguous id); 2 not found (no such request, item, job or file).

## Code

`src/cli/ui.ts` (arguments, commands), `src/cli/ui/load.ts` (the state directory, the cache, the models' `ModelEnv`),
`src/cli/ui/text.ts` (models to text), `src/cli/ui/files.ts` (an item's files, a job's log), `src/cli/ui/guide.ts`
(help, guide, schemas). Models of its own: `src/view/model/items.ts` (a request's and an item's detail),
`errors.ts`, `history.ts`, `search.ts`. Tests: `src/cli/ui.test.ts`.

## What it saves

Measured on a frozen copy of the state (77 requests, 870 MB of events), bytes of output (about 4 per token):

| Question | `ui.ts` | Reading the state files |
|---|---|---|
| Where does request X stand? (49 items) | `ui.ts X`: 4.4 KB | its `events.jsonl`: 22 MB (the biggest: 194 MB) |
| What needs the user? | `ui.ts`: 3.1 KB | every `needs-user` event, grepped: 7 MB (they're raised again each pass) |
| What failed in request X? | `ui.ts errors X` + `ui.ts job J`: 1.9 KB | its failed `job-finished` events, grepped: 21 KB, then the job's logs |
| Is test T worked on elsewhere? | `ui.ts search T`: 1.5 KB | `item-created` events naming it, grepped: 11 KB; every line naming it: 1.2 MB |

Three recovery agents that read `events.jsonl` with grep and python took 35, 58 and 123 KB of tool output before
deciding.
