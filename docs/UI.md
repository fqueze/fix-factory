# The page and the CLI: data from the server, rendering where it's shown

Status: the plan of the rewrite on branch `ui-json`. Once done, this file describes how the UI works.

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
stat only from its second render). The baseline matches a second capture of itself exactly. Scenarios: the overview, each feedback page, and for a dozen requests their page as it
first shows, with every fold opened, with the test plans panel open, with the Push to try… and Revise… boxes open,
and the pages their links open (stack review, patch and push views, an item's files).

## Progress

### Migrated

- **Foundation.** `src/view/model/` (models: pure, I/O only through `ModelEnv`, `env.ts`: the factory's facts and the
  reader of files and git; the server's `RenderContext` is one), `src/view/html/` (renderers: model → `Html` strings,
  erasable TS, no Node imports but `import type`; also `html.ts`, `md.ts`, `remarkup.ts`, `links.ts`, `format.ts`,
  `forms.ts`, moved there from `src/server/` and re-exported from their old places). The server serves
  `/view/html/<module>.ts` with its types stripped. `GET /api/requests` (summaries, order, versions) and
  `GET /api/requests/<id>/model` (`RequestModel`, `model/request.ts`); `/events` sends `model` events
  (`{request, version}`, `version` a hash of the model) when a request's model changed. `docs/API.md` lists every
  endpoint; `src/server/api-doc.test.ts` fails for a route of `server.ts` it lacks.
- **Updates.** `html/page.ts` (a module the page loads before `client.js`): on a `model` event (client.js passes it
  on as `factory:model`) it fetches the model, renders the request's parts (`requestParts`), and morphs
  (`html/morph.ts`) each part whose rendering changed. client.js's fragment refreshes (`/fragments/...`) now morph in
  too (`window.factoryView`), leaving model-rendered parts alone: nothing is replaced wholesale any more.
- **A request's line** (overview and request page): `.rname`, `.rsum` (progress bar, what its own jobs do, try),
  `.rline`, `.rright` (`model/summary.ts`, `html/summary.ts`). The progress derivation (`itemStatus`, buckets,
  counts) is `model/progress.ts`; `pages/progress.ts`'s `itemSentence` wraps it with the ⚑'s HTML.
- **Rows**: each item's and patch's icon (`.st`) and state line (`.state`), a fix's patch lines (`.pstate`)
  (`model/rows.ts`, `html/rows.ts`), with the classes and tips they derive from (`rowClass`, `phabClass`,
  `patchStatus`…).
- **The test plans panel** (`model/test-plans.ts`, `html/test-plans.ts`): one part, morphed: it no longer jumps,
  and its scroll save/restore is gone. Its contents are no longer a lazy fold.
- **Row bodies and try pushes** (`model/bodies.ts`, `model/pushes.ts`; `html/bodies.ts`, `html/pushes.ts`,
  `html/push-rows.ts`, `html/row.ts`, with `controls.ts`, `diff.ts`, `failure.ts` moved out of the server): an item's,
  a patch's and a fix's body (failures, jobs, why, talk, review threads, test plan), an item's ended jobs, the
  request's Tasks, a push's row (state, approve form, ⚑ hold) and body (tasks, decisions, regressions, since), the
  finished and declined pushes. Opening one of these folds renders it in the browser from the model
  (`factoryView.fold`, asked by client.js's `foldOpened` before it fetches a fragment); its heavy parts come from
  `GET /api/requests/<id>/patches/<patch>/extras` (interdiffs, findings) and `…/pushes/<push>/extras` (since diffs,
  the push's analysis), read once per version. The server renders the same folds with the same renderers.

### Left

Everything else is still rendered by `src/server/pages/*.ts` and refreshed by client.js's fragments (morphed in):
the strip, "On try now", the overview's list itself (sections, their order and counts: the order is in
`/api/requests` already), a row's name, buttons (`.end`, ⋯ menus), ⚑s and questions (`.rowflag`, `.ask-you`,
`actions.ts`), trust line, bug box (`.under`), the request's body sections (stacks and their panels, landed, closed
items, findings, notes, recovery plans), a push's task list endpoint (still HTML), agent activity, the feedback
pages. Row bodies render from the model only when their fold opens: an open fold's body is not yet a part (a model
change reaches it through the fragment refresh). The model of the biggest request is ~1.5 MB, fetched whole on
each change. Then: the page shell itself rendered in the browser (today the server renders
the migrated parts too, with the same renderers, for the first paint), the fragment endpoints and the remaining
save/restore code of client.js removed (`reopenFolds`, `keepTyping`, `typedFields`…, needed only while fragments are
replaced), heavy parts (diffs, reports, logs, activity) at JSON endpoints, and the CLI (`src/cli/ui.ts`).

### Conventions

- **A part** is an element the model renders whole, keyed by its `data-view` attribute, `<kind>:<request>:<id>`
  (`rsum:<request>`, `state:<request>:<fold>`, `tp:<request>:<stack>`). Its renderer returns it with that attribute;
  `requestParts` (`html/page.ts`) returns every part of a request by key. A part that may be absent (a `.pstate`
  with nothing to say) is created and removed by the fragment refresh while that one still runs; once its container
  is a part, by the container's morph.
- **Adding a section**: its data in a model module (`model/<section>.ts`, built in `buildRequestModel`), its renderer
  in `html/<section>.ts`, its parts in `requestParts`; the server's page calls the same renderer on the model (one
  source of HTML), and drops its own code for it. Test the model on its JSON and the renderer on its string
  (`src/view/view.test.ts`); keep `pages.test.ts`' assertions passing (it strips `data-view`).
- **Holes**: a part may hold something the server still renders: an element with `data-legacy="<key>"`, which the
  renderer leaves empty in the browser (filled with the server's HTML when the server renders it). The model's morph
  keeps a hole's contents; the fragments' morph updates only the holes of a part. A hole new on the page asks for
  its request's fragment (`window.factoryRefresh`). Example: a test plan's agent line.
- **Models** hold data and what the factory concluded (an item's sentence, its bucket, why a test plan can't be
  sent), never markup, never the time: a running job is `since: <iso>`, rendered as a ticking `data-since`. Words
  shared with the CLI (an item's sentence) are in the model; how they look (links, bold, classes) in the renderer.
- **Morphing** (`html/morph.ts`) matches children by `data-view`, `id`, `data-key`, `data-fold`, `data-patch`, the
  others by position and tag; it never sets `open`, a text field's value, a checkbox's state (unless its command
  changed), nor a textarea you changed or are in. After morphing a part, page.ts fires `factory:morphed` on it:
  client.js re-applies what it sets (test plans' Send count, sent buttons).
- **Comparing**: captures differ from the baseline by the module `<script>` line and `data-view`/`data-legacy`
  attributes (normalize them away), by the test plans panel's contents when closed (no longer lazy), and by diff
  stats that a cold server reads after its first render; ports in encoded URLs (`localhost%3A43xx`) differ too.
  The baseline leaves some opened folds of the biggest requests unloaded (`class="lazy"` placeholders): the page
  now renders them, so those captures differ by their contents only.
- **Lazy folds** keep their placeholder (`<div class="lazy" data-src="…/folds/<fold>">`, `lazyBox`); in the
  browser `factoryView.fold(src)` renders a row fold, or returns undefined for one the server still renders.
