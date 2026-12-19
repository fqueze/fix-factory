# Contracts between the factory's pieces

`src/types.ts` is the source of truth for events, commands, agent reports and config. This file covers the
conventions around it. For compatibility, **only add** fields, event types or commands. Never rename or remove one.

## Code

- Node 24, TypeScript run directly (type stripping). The `erasableSyntaxOnly` rule applies: no enums, namespaces or
  parameter properties. Imports use the `.ts` extension.
- No runtime dependencies without asking. Use `node:` modules: `node:http`, `node:test`, `node:util` `parseArgs`,
  `node:child_process`.
- Tests: `*.test.ts` next to the code, using `node:test` + `node:assert/strict`. Run with `npm test`, and
  `npm run typecheck` must pass.
- Shared helpers: `src/config.ts` (loads `factory.config.json`), `src/lib/exec.ts` (short commands),
  `src/lib/cli.ts` (CLI boilerplate).
- Module-specific types go in the module's own file, not in `src/types.ts`.

## State directory (`config.stateDir`)

```
commands.jsonl                    # every command, append-only
commands-data/<id>.<n>.txt        # long command strings; commands.jsonl holds {"textFile": ...} in their place
commands.cursor.json              # last command executed by the orchestrator
requests/<requestId>/events.jsonl # everything that happened to a request, append-only
requests/<requestId>/event-data/  # big event values; events.jsonl holds {"dataFile": ...} in their place
requests/<requestId>/data/        # inputs the orchestrator writes for agents and CLIs (groups, comments, edits)
requests/<requestId>/reports/<jobId>.json # each agent's validated report
requests/<requestId>/items/<itemId>/notes/      # the item's notes, written there by its author: evidence.md, reproduction.md, reproduction.diff
requests/<requestId>/items/<itemId>/artifacts/  # its agents' worktree artifacts/, copied when each of them ends (files up to 2 MB)
jobs/<jobId>/spec.json            # {cmd, cwd, env, stdinFile?, kind, name, request, item}
jobs/<jobId>/prompt.md            # an agent's rendered prompt, its stdin
jobs/<jobId>/plan.json            # the orchestrator's plan for the job; retry-job runs it again
jobs/<jobId>/out.log              # stdout (a CLI's JSON, or claude's stream-json)
jobs/<jobId>/err.log
jobs/<jobId>/pid.json             # {pid, pidStartTime}, written when the job starts
jobs/<jobId>/exit.json            # {exitCode, endedAt}, written by the wrapper when the job ends
jobs/<jobId>/cancel.json          # {error, exitCode?}: a job being stopped (your stop, an orphan); its end is recorded with them
jobs/<jobId>/net.jsonl            # every network request the job made (FACTORY_NET_LOG), shown in the request's profile
requests/<requestId>/artifacts/   # the request's own artifacts
allow-push/<sessionId>            # the one try push you allowed an author session (src/agents/no-push.ts)
claude-token                      # your Claude Code OAuth token (claude setup-token), mode 600: agents get it as CLAUDE_CODE_OAUTH_TOKEN (config claudeTokenFile)
phab-client                       # curl or node: the client Conduit calls use, switched on a 429
feedback/<target>.md              # agent feedback, one file per Feedback.target
kept/<worktree>/artifacts/...      # a removed worktree's artifacts/ (files over 20 MB listed in skipped.txt); its commits stay as refs/fix-factory/<worktree>/<sha>
tools/profiler/ tools/profiler-cli/<rev>/ tools/fx-tests/<rev>/ tools/md-viewer-at/<rev>/ tools/claude-profiler-at/<rev>/ tools/profiler-web/ tools/bin/   # profiler-cli (and the profiler front end), fx-tests, md-viewer and claude-profiler from their repos' main, or from their clone's checkout when it has commits main hasn't (tools.ts update); agents get tools/bin first on PATH, the page runs its viewers
cache/artifacts/<taskId>/...      # downloaded try logs and profiles; gone a day after every request that fetched them finished, or after 28 days without events
cache/review/<2 hex>/<hash>          # what git says of commits by full sha, for the review pages (src/server/git-answers.ts); gone after 30 days unread
```

- One line per JSON object, written with a single `appendFileSync` call. Lines under 4 KB are atomic with
  `O_APPEND`. Big payloads go in a file, and the event only references that file.
- An event that would be over 4 KB has its biggest values (any field but `v`, `t`, `request`, `type`) moved,
  largest first until it fits, to `requests/<id>/event-data/<name>.json` (the value as JSON), replaced by
  `{"dataFile": "requests/<id>/event-data/<name>.json"}`. Readers replace every object that is exactly
  `{"dataFile": ...}` (with a path under that request's `event-data/`) by the file's content:
  `readEventsFrom` in `src/state/events.ts` does it.
- Files a job needs before it starts (an agent's `prompt.md`) are written into its directory by `startJob`.
- `job-started` events of the orchestrator's jobs carry `purpose` (`JobPurpose`): what the job is for, so a
  restarted orchestrator knows. The folded `JobView` keeps it (the page shows what you told a recover run).
- `command-executed` carries the command's `cmd`, and the `item` and `job` it was about. The fold keeps the last 5
  refused commands (`ok: false`) in `RequestState.refused`, until a `user-done` with their key (`refused:<command id>`)
  or a later command with the same `cmd`, item and job succeeds; the page shows them as ⚑s.
- Every ⚑ has a way out from the page (rules shared by the server and the orchestrator in `src/state/flags.ts`):
  - `accept-review`: the item is reviewed despite its critical review findings; only for the ⚑ raised after the
    review round limit (a review that ran; a crashed one is retried).
  - `continue`: resumes the item's author session with your text; also reopens a closed item, and starts a new count
    of review rounds. With `from: "factory"` (a repair made by hand), its author reads it as the factory's message,
    not yours, and the stack's reviews don't hold it to it.
  - `retry`: what `retry-job` does, never for a try push; it answers the job's `failed:` or `stopped:` ⚑.
  - `stop`: cancels a running job (never a try push: it may already have been made) and raises `stopped:<job>`;
    its item, if any, is blocked until you retry or continue. Nothing restarts a cancelled job on its own.
  - `dismiss`: a `user-done` for an open key, except the keys whose `user-done` is your answer (`approve-push`,
    `take-it`, `file-bug`, `meta-bug`, `approve`, `submit`, `resubmit`, `land`).
  - `continue` and `retry` also append a `user-done` with key `reopen:<job>` for each cancelled job of the item: `next()`
    may start those keys again.
  Unlike recovery commands, they don't have to come from a recovery plan.
- **Approvals** (`src/state/approval.ts`): the `approve` command (stack-viewer's Approve) appends `patch-approved`
  with the commit shown and its fingerprint (`src/lib/fingerprint.ts`: sha256 of `git patch-id --stable` and the commit
  message less its bug number, `r=` and `Differential Revision:` line), computed when the orchestrator executes it.
  `PatchView.approved` keeps the latest; its status is approved (that commit, or one with the same fingerprint: a
  rebase, a bug number put in), changed, or unreviewed. Fingerprints of current commits come with the planner's `Ctx`
  and the page's `RenderContext`, read with git and cached per sha. The submit step raises
  `approve:<stack>:<hash>` instead of `submit:<stack>` until every patch a moz-phab submit would send (not landed,
  not the commit Phabricator has) is approved; the page disables the moz-phab buttons (submit, resubmit) until then.
- **Bugs you filed** (`src/server/bug-watch.js`, `src/server/bug-match.ts`): following a "Bug to file" link (`data-bug-draft`
  on the factory's pages; stack-viewer's `mdv-link` on a commit's `Bug XXXXXXX`) keeps `{key, request, patch, summary, title, t}` in
  the browser's `localStorage` (`ff-bugs-to-file`, 3 h). Coming back to the page (visible, or focused; at most every 15 s)
  posts them to `POST /api/bugs/filed`, which settles those whose patch has a bug, makes one read-only Bugzilla search
  (bugs assigned to `bugzillaEmail` created since the oldest, shared for 15 s) and matches: same summary, else one
  draft and one new bug. The page sends each match as the bug box does (`set-bug`) and says it in a notice where you
  can give the right number.
- **Review pages** (`src/server/stack-review.ts`): the server reads their data with md-viewer's API (the
  stack-viewer's `lib/api.js`: commits, sources, files' versions) and annotations (`src/server/review-annotations.ts`,
  the contract in md-viewer's README); the page renders them in the browser with md-viewer's renderers
  (`src/view/html/review.ts`, `src/server/review-lib.ts`), with a script that sends `approve`, `set-bug` and
  `review-send` (new comments with `id`, `anchor`, `sha`; `responses` to earlier comments). Comment ids:
  yours `c-…` (stack-viewer's; derived from the event's key and text for `comment-sent` events without one, `-<n>`
  per entry of their text), Phabricator inline comments `phab-<id>`, critical review findings `f-<job>-<index>`.
  `review-send` records `comment-sent` (with `anchor`, `sha`, and on a section the `lines` it was on) and
  `comment-response` (done, ignore, reopen; address and reply with the `key` of the author run they went to); a reply
  to a Phabricator comment is a `reply-draft`, shown on the request page to post (stack-viewer gives a reply written with
  whichever response was chosen last: done with a text still posts it). Earlier comments are carried to the
  version shown through `git diff` between the two commits (the message's lines, a section's lines by their text),
  `outdated` when their lines changed.
- `events.jsonl` is written only by the orchestrator. `commands.jsonl` is written by the web server and by the
  orchestrator (when it executes an approved recovery plan, it appends that plan's commands; when route-request says
  text from the main box is about an existing request, it appends a `tell-factory` for that request). Readers must ignore
  event types and fields they don't know.
- The pages send commands through `send.js`, which tries a send again until it gets through, with the same key
  (`X-Send-Key`, 16 hex digits). The server puts it in the ids of the send's commands (`c-<time>-<key>`, then `-2`,
  `-3`…) and appends nothing when commands.jsonl already has it: a send whose answer was lost isn't appended twice.

## Where files are

What an item's work leaves, and where to look for it. An item's worktree comes and goes (see Worktrees); everything
worth keeping is outside it.

| What | Where |
|---|---|
| Its author's notes: evidence, reproduction, race-widening patch | `requests/<id>/items/<item>/notes/` (full paths in its report's `files`). Items from before notes folders: `files` relative to the worktree, read from `items/<item>/artifacts/`, else the worktree, else `kept/<worktree>/` |
| Its agents' scratch (logs, profiles they saved, sessionlog.md) | the worktree's `artifacts/`; its small files copied to `requests/<id>/items/<item>/artifacts/` when each agent ends; all of it (up to 20 MB a file) to `kept/<worktree>/artifacts/` when the worktree is freed |
| Its commits | the item's branch (`<request>-<item>`) in the Firefox checkout, while it exists; every commit its worktree had, as `refs/fix-factory/<worktree>/<sha>` once freed |
| Its patches as imported | `patch` events in `requests/<id>/events.jsonl` (sha, title, files, bug) |
| Its group (tests, failure, configs, task ids) | `requests/<id>/data/items/<item>.json`, given to its author |
| Its agents' reports | `requests/<id>/reports/<job>.json`; prompts, transcripts and logs in `jobs/<job>/` |
| A patch's test plan | `test-plan` events (the text the page shows); its writer's inputs in `requests/<id>/data/test-plan-<patch>-investigation.json` and `-pushes.json`; the plan you set on Phabricator in `requests/<id>/data/test-plan-<patch>-<command>.txt`. Test-plan agents run in the request's directory, never in a worktree |
| Interdiffs, review comments, the stack's edits and orders | `requests/<id>/data/` (`interdiff-<patch>-<job>.diff`, `review-comments-<patch>-<job>.json`, `edits-<stack>-…`, `order-<stack>-…`); reply drafts are `reply-draft` events |
| CI and try logs, profiles | `cache/artifacts/<taskId>/` |
| A moz-phab run from the page | `mozphab/<job>/` while it runs (`run.json`, `in`, `out`, `exit`); then job `<job>`: `jobs/<job>/out.log`, moz-phab's profile in `jobs/<job>/mach-profile-1.json` |
| Agent transcripts | `~/.claude/projects/<the job's real cwd, / as ->/<session>.jsonl` (an item's worktree: the slot it had when the session began); `claude --resume` finds a session from any directory |

## Worktrees

- `config.worktreesDir/<request>-<item>`: an item's worktree, a symlink to the slot it has now. Its path never changes,
  so its agents' paths stay valid when the item gets another slot. Worktrees made before slots are real directories,
  with their build inside (`obj-*`).
- `config.worktreesDir/slots/<flavor>-<n>`: a slot, a git worktree reused from item to item. Freeing an item's worktree
  (`worktree.ts remove`) keeps the slot and its build. The next item gets it reset to its own branch (`git checkout -f`,
  `git clean -fdx`, its mozconfig rewritten), and `./mach build` rebuilds only what changed. Flavors: `opt-artifact`
  (the default), `opt` and `dbg` (compiled locally, for an author that reports `needs a build`).
- `config.objdirsDir/<slot>` (default `config.worktreesDir/objdirs/`): each slot's objdir, outside the tree so a reset
  keeps it. `mach` resolves the symlink, so a slot's build always sees the same source directory.
- `config.worktreesDir/<request>-<stack>`: a stack's worktree, a plain one without a build (git, `mach try`,
  `mach file-info` only).
- The pool (`worktreePool`, default twice `maxAgents`): all requests' item worktrees together. When an item needs one
  beyond it, or beyond what the disk has room for, the idle worktree unused the longest is freed (idle: nothing runs in
  it, and its item is past review, closed, blocked or waiting for you). Compiled builds (`opt`, `dbg`) are at most 5
  each. An item whose worktree was freed gets one back on its branch, with its notes and its build, when its author is
  needed again. Worktrees you took over are yours: never freed, not counted.

## Jobs

- Every long-running thing is a job: agents, builds, test runs, try watchers, and any CLI call that can take more
  than a few seconds.
- The orchestrator writes `spec.json` and starts `node src/state/job-wrapper.ts <jobDir>` **detached**, in its own
  process group.
- The wrapper runs `cmd`, redirects stdout and stderr to the logs, and writes `exit.json` when the command ends.
- Restarting the orchestrator doesn't touch running jobs. On startup it re-attaches to them: pid plus
  `pidStartTime` from `/proc/<pid>/stat` decide whether a job is still alive.
- Job status is running, finished, lost (no process, no `exit.json`) or **orphaned** (the wrapper died but the command
  is still running). An orphaned job is cancelled before any retry, so two agents never share a worktree.
- Stopping a job doesn't wait for it: SIGTERM to its group, SIGKILL 5 s later if anything is left, and its end is
  recorded once its process is gone.

## CLIs (`src/cli/<tool>.ts`)

- `node src/cli/<tool>.ts <subcommand> [args] [--flags]`.
- **Output:** exactly one JSON document on stdout; `watch`-style subcommands print JSON lines instead. Logs go to
  stderr.
- **Exit codes:** 0 on success. 1 with `{"error": "..."}` on stdout on failure. 2 for usage errors.
- **`--dry-run`:** every subcommand with an external side effect (try push, Phabricator, Bugzilla writes, `git push`)
  refuses it under `--dry-run` and reports what it would have done. Read-only network calls are fine.
- Each CLI also exports its functions, so the orchestrator can call quick ones in-process. `main` runs only under
  `import.meta.main`.
- Subcommands, inputs and outputs are listed in `docs/COMPONENTS.md`. The module's header comment documents the
  exact JSON shapes.

## Agents

- `src/agents/run.ts` builds the command `config.claudeCommand + ["-p", "--output-format", "stream-json",
  "--verbose", "--session-id", id, "--model", model, "--json-schema", schema, "--plugin-dir", "agent-plugin", "--settings", <2 h command limit>]` and runs it as a job in the item's
  worktree. The rendered prompt is written to `jobs/<jobId>/prompt.md` and passed as stdin (job spec `stdinFile`),
  because Linux limits one argument to 128 KiB. A follow-up uses `--resume <id>` in place of `--session-id`.
- **Result:** the last stream-json line, `type: "result"`, carries `structured_output` (the report),
  `total_cost_usd` (cumulative for the session: subtract the earlier runs' total to get one run's cost), `duration_ms`, `session_id`, `is_error`.
- **Transcripts:** `~/.claude/projects/<cwd with every non-alphanumeric character replaced by "-">/<sessionId>.jsonl`
  (very long names are shortened with a hash, which isn't handled yet).
- **Prompts:** `prompts/<name>.md`, with `{placeholders}` filled in by the orchestrator. Never inline a diff, a log or a
  list that can grow: pass a sha, a branch or a file path, and let the agent read what it needs. A prompt stays at
  a few sentences (the task, its inputs, "read <guide> first"); its long part is a guide, `prompts/guides/<name>.md`.
- **Guides:** a prompt names its own guide `{guide}` and another one `{<name>Guide}` (`{worktreesGuide}`: the rules
  of every agent working in a worktree beside others). Agents can't be assumed to read the factory's repo: the
  runner (`withGuides`, `src/agents/guides.ts`) adds each guide a rendered prompt names to the job plan's files, as
  `requests/<id>/data/guides/<name>-<content hash>.md`, and the placeholder holds that path. A resume with a
  message gets none: its session has the guides of the prompt it started with, if any, so a resume message never
  relies on one.
- **Skills:** agents use the Firefox checkout's own (`.claude/skills` there: bug-filing, find-reviewer,
  profiler-analysis…) and the factory's, in `agent-plugin/` (a Claude Code plugin: commit-message,
  debug-a-test-failure, push-to-try, read-phabricator-comments), which every agent loads with `--plugin-dir`
  and sees as `fix-factory:<skill>`. None come from `~/.claude/skills`.
- **Schemas:** `schemas/<name>.json` must match the report type in `src/types.ts`.
- **Feedback:** every report has `feedback: Feedback[]`. The runner appends each entry to
  `feedback/<target>.md`, with the job id.

## Side effects during development

Tests and development runs never push to try, never write to Phabricator or Bugzilla, and never start real agents.
Fixtures go in `test/fixtures/<module>/`. Capturing them with read-only calls (fx-tests, Treeherder,
`differential.revision.search`) is fine.
