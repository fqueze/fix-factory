# The page and the CLI: data from the server, rendering where it's shown

How the page and the CLI work: the server sends data, they render it.

## Why

The server rendered every piece of HTML (`src/server/pages/*.ts`), and opening one fold re-rendered the whole request
on the server and cut the fold out (seconds on a big request). Updates re-rendered whole requests and panels, then
restored scroll positions and open folds to hide it (the test plans panel jumped to the top every few seconds).
And Claude, asked where a request stands, grepped state files: many tokens.

## How

- **Models** (`src/view/model/`): pure functions from a request's folded state (and the few reads it needs: data
  files, reports, git) to JSON-serializable objects: the raw data a view needs, plus what the factory concluded
  (an item's state text, its bucket, what it waits for, its ⚑s). No HTML, no markup, nothing computed from the
  current time: an age is a timestamp, the page and the CLI say "3 min ago". A model changes only when an event
  changes it.
- **API** (`/api/...`, every endpoint in `docs/API.md`, a test checks each route is there): JSON. A request's model;
  the list of requests' summaries; heavy parts (diffs, reports, logs, activity) each at its own endpoint, fetched
  when shown. Commands go on as now (`POST /api/commands`).
- **Updates**: server-sent events name the request that changed and its model's version; the page fetches that
  request's model and updates only what differs.
- **Page** (`src/view/html/`): TypeScript (erasable syntax only), served to the browser with its types stripped
  (`stripTypeScriptTypes`, node:module): no build step, no framework. Renders models to DOM. Each part of the page
  that has an id (a request, an item, a patch, a push, a test plan, a ⚑) is keyed by it; an update compares each
  part's model with the one it showed and morphs only the parts that changed, element by element (attributes,
  text), so an open fold stays open, a scroll position stays, text typed in a box stays. No saving and restoring
  state around a re-render: nothing is re-rendered that didn't change.
- **CLI** (`node src/cli/ui.ts …`): the same models, as compact text for Claude: summary first, every line with the
  ids to drill down with; `--json` gives the model. Reads the state directory itself (works with the server down).
  - `ui.ts`: one line per request (step, counts: needs you, working, done).
  - `ui.ts <request>`: one line per item: state, what it waits for, its patches.
  - `ui.ts <request> <item>`: its patches, pushes, its agent's last report in short, its ⚑s.
  - `ui.ts plan <request> <patch|item>`: test plans. `ui.ts files <request> <item>`: the files its jobs wrote, one
    line each; `ui.ts show <path>`. `ui.ts errors [request] [item]`: failed jobs, one line each with the error;
    `ui.ts job <job>`: its log's end. `ui.ts history <request> <item>`: its timeline. `ui.ts search <test|bug|path>`:
    items of every request touching it (duplicate work).
  - Recovery agents (`prompts/recover.md`) use it rather than reading `events.jsonl`.

## The page looks the same

`src/tools/ui-capture.ts` drives headless Firefox (WebDriver BiDi) over a frozen copy of the state, opens the page
in a list of clicked states, and saves each one's DOM, normalized. Captured before the rewrite (the old code) and
after; the rewrite is done when they match.

### How to compare

The frozen state is `artifacts/ui-state` (made by `artifacts/ui-capture/freeze.sh`, with its config
`artifacts/ui-capture/factory.config.json`); the baseline is commit 937adbd's capture in
`artifacts/ui-capture/baseline` (its server: `artifacts/ui-capture/serve-baseline.sh`, port 4390). Then, with the new
code on port 4392:

    node src/tools/ui-capture.ts serve --code . --config ../ui-capture/factory.config.json --port 4392 &
    node src/tools/ui-capture.ts capture --url http://localhost:4392 --out ../ui-capture/new --warm [--only <regex>]
    node src/tools/ui-capture.ts compare ../ui-capture/baseline ../ui-capture/new --lines 30

`serve` freezes the server's clock and free disk space at the state's; `capture` freezes the browser's clock, fails
every request but GETs to the page's server (no command is ever sent), and writes each scenario's DOM (`<name>.txt`)
and screenshot (`<name>.png`); `--warm` runs every scenario once before saving (the old server showed a patch's diff
stat only from its second render). Scenarios run in 32 headless Firefoxes at once (`--workers N`), each with its own
profile; a page is settled once no fetch is in flight and its DOM stayed unchanged for 150 ms. A full capture with
`--warm` takes a little over a minute. The baseline matches a second capture of itself exactly. Scenarios: the overview, each feedback page, and for a dozen requests the page with it open (`/#r%20<id>`) as it
first shows, with every fold opened, with the test plans panel open, with the Push to try… and Revise… boxes open,
and the pages their links open (stack review, patch and push views, an item's files).

## How it is built

- **The server** sends JSON (`docs/API.md`, checked by `src/server/api-doc.test.ts`): `GET /api/requests` (the
  overview: summaries in order, each with its model's version, the strip, what's on try), a request's model, a
  patch's and a push's extras (interdiffs, findings, since diffs, a push's analysis), an agent's activity, a push's
  tasks, the feedback, the review pages' and agent files' data. Its only HTML is the page's shell
  (`src/server/shell.html`) and the review pages' (`src/server/review.html`). `/events` says which request changed
  (`changed`) and its model's new version (`model`).
- **Review pages and agent files** (a stack's review, a commit's, a patch's, a push's, an item's DEBUG commits, an
  agent's file): their own pages, linked from the page. The server reads their data with md-viewer's API
  (`stack-review.ts`, `review-pages.ts`, `agent-files.ts`); `html/review-page.ts` renders it in the browser with
  md-viewer's own renderers (served by `review-lib.ts`, its Node built-ins stood in for by `html/node-shims.ts`) and
  the factory's part (`html/review.ts`: what sends comments, approvals, bug numbers). A commit's page is in place
  before its load event (md-viewer's stack page listens to a commit's frame once it loaded): its data is read
  synchronously; the other pages' data is asked for by their shell while the modules load. What git says of their commits is kept by sha, on disk too (`git-answers.ts`), and read ahead for
  each stack of an open request a couple of seconds after it changed, so that its page comes at once. An agent's
  file shows in a sandboxed frame: it can hold the agent's raw HTML.
- **Models** (`src/view/model/`): pure, I/O only through `ModelEnv` (`env.ts`); `common.ts` the state helpers they
  share. `request.ts` builds a request's (`summary`, `sections`, `rows`, `bodies`, `pushes`, `testPlans`…);
  `overview.ts` the strip and "On try now"; `activity.ts`, `tasks.ts`, `feedback.ts` theirs.
- **Renderers** (`src/view/html/`): model → `Html` strings, erasable TS, no Node imports but `import type`; served to
  the browser at `/view/html/<module>.ts` with their types stripped. `request.ts` renders a request's box and body,
  `overview.ts` the header and the list, `bodies.ts`, `pushes.ts`, `push-rows.ts`, `flags.ts`, `test-plans.ts`… their
  parts.
- **The page** (`html/page.ts`): fetches the overview and the models of the requests you opened (a closed request's
  body isn't rendered: a strip link to one of its rows renders it first), renders them, and morphs the result into
  the page (`html/morph.ts`). On a `changed` event it fetches the overview again (at once, then once a second at
  most); a `model` event's diff applies to the model it holds at that event's `from` version, and to the request's
  line in the overview (its `summary` edits), with no fetch; a model held at another version is fetched again. The
  server folds each event appended on from where it was (`folder`, `fold.ts`) and sends the `model` event as soon as
  it's folded: tens of milliseconds from an event written to the page told, on the biggest request. A closed fold's contents aren't rendered (`<div class="lazy">`): opening it
  renders them alone into that placeholder, with what they read (extras, an agent's conversation, a push's jobs)
  fetched first (`data-loading` meanwhile), each rendered alone into its place once it arrives. Closing a fold renders
  nothing. A link to a request (`/requests/<id>`: a try push's test "left to" another request, "moved to", "sent to",
  "On try now") whose box is on the page opens it there, its body rendered first, and scrolls to it (or to the row
  its hash names) rather than loading its page. A request's own page (`/requests/<id>`) shows its box alone, open,
  and a link to `/`: it fetches that request's model only, applies its `model` events, and ignores the other
  requests' events (no overview fetched, nothing rendered). `client.js` keeps what you opened (the
  URL's hash; `window.factoryOpened`), passes the server's events on (`factory:changed`, `factory:model`,
  `factory:resync`) and handles your clicks (forms, copy, menus, moz-phab runs, presence).
- **The CLI** (`src/cli/ui.ts`, `docs/CLI.md`): the same models as text. Its cache (`~/.cache/fix-factory/ui`) is
  writable in an agent's sandbox (mozsb's root is a tmpfs): it lasts that session.

### Conventions

- **Parts**: a request's box (`req:<request>`), each row (`row:<request>:<fold>`) and the strip carry a `data-view`
  attribute on their outermost element (so do the older `rsum:`/`state:`/`tp:` keys, inside them). A render marks
  where each part starts and ends (`html/parts.ts`); before parsing, each part rendered as the page shows it becomes a
  stub (`<tag data-view="…" data-stub>`), which the morph matches to the element on the page and leaves as it is,
  contents and all: only what changed is parsed and morphed. A request's box is rendered again only when its model,
  or whether it's open, changed, or something in it was rendered alone since (a fold's contents, an agent's
  conversation, a push's jobs): the parts that's in are then out of date, compared whole on the next render.
- **Morphing** matches children by `data-view`, `id`, `data-key`, `data-fold`, `data-patch`, the others by position
  and tag. It never sets `open`, a text field's value, a checkbox's state (unless its command changed), a textarea
  you changed or are in, nor the classes the page sets (`folded`, `shown`, `open` on `[data-expand]`, `copied`,
  `easing`). A new element comes as rendered: folds you opened open (`withOpened`), sections you folded folded.
  Nothing is saved and restored around an update. After an update page.ts fires `factory:morphed`: client.js marks
  sent buttons and counts test plans.
- **Models** hold data and what the factory concluded, never markup, never the time: a running job is
  `since: <iso>`, rendered as a ticking `data-since`. Words shared with the CLI are in the model.
- **Adding to the page**: its data in a model (built in `buildRequestModel` or its own endpoint), its renderer in
  `html/`, tests on the model's JSON and the renderer's string (`src/view/*.test.ts`; `src/view/testkit.ts` renders a
  request or the overview as the page does).
- **Comparing**: `compare` ignores the `<script>` lines, `data-view`, a lazy placeholder's old `data-src`, the old
  client.js's `data-text`/`data-loaded`, and the server's port in encoded URLs. The baseline left some opened folds
  of the biggest requests unloaded (a `lazy` placeholder, "Loading…"): the page now renders them, so those captures
  differ by those contents only (`artifacts/treediff.py`, gitignored, compares the trees skipping them). The feedback
  pages now load the shared shell (client.js, the boot id, the ⧉ icon's symbol, `id="main"`). A closed request's
  body is now a placeholder (`<div class="rbody" data-lazy>`), where the old page rendered an active one's whole.
