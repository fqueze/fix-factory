# fix-factory

An orchestrator and a web UI (port 4300) that run Claude agents to fix Firefox test failures, from a request to
patches on Phabricator. Node 24 + TypeScript, no frameworks, no dependencies beyond dev types.

## Layout

- `src/orchestrator/next.ts`: the planner. `next(state, ctx)` returns the events to append and the jobs to start;
  it is pure (no I/O), and runs again after every event.
- `src/orchestrator/handlers.ts`: what a finished job's output or report becomes (events).
  `commands.ts`: what your clicks in the UI (commands.jsonl) become. `main.ts`, `runner.ts`: the loop and the jobs.
- `src/state/fold.ts`: folds a request's events into its `RequestState`. `src/types.ts`: events, state, reports.
- `src/cli/*.ts`: the scripts jobs run (`stack.ts` assemble/rewrite/import/order, `try.ts`, `phab.ts`,
  `lint-text.ts`, `worktree.ts`…), each runnable by hand: `node src/cli/<x>.ts <subcommand> …`.
- `src/cli/ui.ts`: where requests stand, as compact text (or `--json`) from the page's models (`src/view/model/`),
  read from the state directory: `node src/cli/ui.ts guide` first, then `ui.ts`, `ui.ts <request> [item]`, `errors`,
  `job`, `history`, `files`, `show`, `search` (`docs/CLI.md`). Use it rather than grepping `events.jsonl`.
- The web UI: `src/server/server.ts` sends JSON (`docs/API.md`) and the page's shell; the page (`src/view/html/page.ts`)
  renders the models (`src/view/model/`) with `src/view/html/` in the browser and morphs updates in (`docs/UI.md`);
  `src/server/client.js` handles clicks, `style.css`. The review pages and agent files render their data in the browser
  with md-viewer's renderers (`src/view/html/review-page.ts`).
- `prompts/*.md` and `schemas/*.json`: each agent's prompt and its report's JSON schema.
  `docs/PROMPTS.md` is generated: run `node src/tools/prompts-doc.ts` after changing a prompt (a test checks it).
- `docs/`: `CONTRACTS.md` (conventions, state layout, where each file is, worktrees and their slots),
  `ORCHESTRATOR.md` (the planner's rules), `API.md` (the server's routes), `UI.md` (how the page renders and
  updates) and `CLI.md` (`ui.ts`) are references;
  `PROMPTS.md` is generated; `MVP.md`, `WORKFLOW.md`, `COMPONENTS.md`, `initial-prompt.md` and `research/` are the
  initial design (historical: the code went further and elsewhere).

## Working on it

- `npm test` (all tests), `npm run typecheck`. Commit only once both pass.
- The live factory (`npm run orchestrator`, `npm start`; `bin/up` starts both detached from the terminal) runs **the working tree, uncommitted changes included**:
  `src/tools/supervise.ts` restarts both after a change, once the typecheck and the tests pass (a few minutes; a
  broken edit keeps the running version). Every edit goes live: check it on live data, not only in tests.
- Commits: one per change, its message a sentence saying what the factory now does. Fold fixes into the commit they
  fix rather than adding "fix" commits.
- Words on the page (what the UI shows; code, comments and prompts keep their own names): a **request** is what
  you asked the factory to do (one box); a **work item**, or **item** once the context says it, is a piece of
  it, usually one test's failures, with its patches (the code's "group", "item"); a **job** is something the factory
  runs (an agent, a build, a try push); a **test failure** is what a test reported. Never "group" on the page, nor
  "failure" alone for a job that failed. A message says what it waits for or what went wrong, not a list of what it
  might be.
- Speed: a click, or a change written to the state, shows on the page within 100 ms; a full page load takes under
  500 ms; over 1 s is broken. A job's end leads to the next job's start within 100 ms. Measure before and after a
  change that could affect them (headless Firefox for the page).
- Planner tests use the `Scenario` testkit (`src/orchestrator/testkit.ts`): `settle()` returns the keys of the jobs
  it starts, `complete(key, { output | report })` finishes one.

## State: /build/fix-factory-state

- `requests/<id>/events.jsonl`: append-only, the request's whole history. Never edit it; a repair appends events
  (the same `patch`, `user-done`… events the factory itself would write).
- `commands.jsonl`: commands from the UI. `POST /api/commands` with `command=<json>` sends one (what buttons do).
- `jobs/<job>/`: `plan.json` (what was started, with its input files), `spec.json`, `prompt.md`, `out.log`,
  `err.log`, `pid.json`, `exit.json`, `net.jsonl` (every network request it made; shown in the request's profile).
- `mozphab/<job>/`: a moz-phab run the page started (`run.json`, its terminal's `in` FIFO and `out`, `exit`),
  detached from the server so a restart doesn't stop it; recorded once it ended as job `<job>` (log, moz-phab's
  profile) by a `mozphab-ran` command.
- `phab-client`: which client Conduit calls use (see Phabricator).
- To see what the planner would do now, offline: fold the request's events (`readEvents`, `foldEvents`,
  `buildView`) and call `next()` with `loadConfig("factory.config.json")`; keep such scripts in `artifacts/`
  (gitignored).

## Rules

- Agents have no try or Lando access (`src/agents/no-push.ts` refuses pushes): try pushes are planned by an agent,
  approved by the user, made by `try.ts`. The one exception: the user's `allow-push` lets one author session make
  one try push.
- Agents never run moz-phab. The page's moz-phab buttons run its submit or reorg command (`mozPhabCommand` in the
  config, e.g. `my-phab`, in the user's interactive shell) in a terminal panel where the user answers its question
  (`src/cli/mozphab.ts`); its ⧉ copies the command instead. Beyond that the factory's only Phabricator write is
  setting a test plan, on the user's click.
- Phabricator: Conduit calls go through curl or Node's fetch, switching to the other on a 429 (`src/cli/phab.ts`):
  its CDN refuses one kind of client at a time. Polls read only revisions modified since the last one.
- Commit messages agents write never cite try pushes (they expire); evidence goes in reports and bugs.
- Bug drafts link a test's dashboard from its name, only when central shows the failure.

## Config: factory.config.json (gitignored)

`port`, `stateDir`, `firefoxRepo`, `worktreesDir`, `baseRef`, `claudeCommand` (e.g. `["mozsb", "claude"]`),
`mozPhabCommand`, `bugzillaEmail`, `maxAgents`, `maxBuilds`, `phabPollMinutes`, `phabPollHours`, `metaBugBlocks`,
`dryRun`, `maxWorktrees`, `worktreePool`, viewer and profiler settings (all commented in `FactoryConfig`, `src/types.ts`). A request's own config (`config-set` events) carries per-request options such as `tryWith`.

## Screenshots of the UI

Headless Firefox from a Firefox worktree's build, e.g.
`MOZ_HEADLESS=1 <obj-dir>/dist/bin/firefox --no-remote --profile <tmp> --screenshot out.png <url>`; measure layout
with a script injected into a saved copy of the page rather than by eye.
