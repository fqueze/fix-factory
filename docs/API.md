# HTTP API

What `src/server/server.ts` serves (port 4300). Every route the server handles has a `### METHOD /path` heading
here, and only those: `src/server/api-doc.test.ts` fails naming any that hasn't, or any documented it doesn't handle. In a path, `<name>` is one URL-encoded segment;
`(a|b)` is one of those words.

Common to all:

- Host: a `Host` not in `allowedHosts` (nor this machine's names) gets **421**.
- Methods: `GET` and `HEAD` (same headers, no body) everywhere but the POST and OPTIONS routes below; others get
  **405**. An unknown path gets **404**.
- Errors: plain text, or `{"error": "…"}` when the request accepts or sends `application/json`. 404 for an unknown
  request, job, patch, item or stack; 502 when md-viewer's API or Bugzilla failed.
- Bodies: `Cache-Control: no-store`; over 1 KB, gzipped for `Accept-Encoding: gzip` unless from this machine.
- Data, not HTML: the page is a shell whose script (`src/view/html/page.ts`) renders the JSON below in the browser;
  the CLI (`src/cli/ui.ts`) renders text from the same models. The only HTML the server sends is the page's shell, the
  review pages' shell, and md-viewer's assets.

## Pages (HTML)

### GET /
The page's shell (`src/server/shell.html`, with the server's boot id): its script fetches the overview and renders it.

### GET /requests/<id>
The same shell; the page opens `<id>` (its own URL). 404 for an unknown request.

### GET /feedback
The same shell; the page renders the agents' feedback (`GET /api/feedback`, with this page's query).

## JSON API

### GET /api/requests
JSON `{ profilerOrigin, order, requests, strip, onTry }`: `order` the overview's sections (`queued`, `active`,
`finished`, `unrouted`: request ids in the order shown; `Overview` in `src/view/model/summary.ts`); `requests` by id,
`{ version, summary }` (`RequestSummary`): each request's line, and its model's version; `strip` the header's strip
(`Strip`, `src/view/model/overview.ts`: what runs, cost, disk, worktrees, progress); `onTry` the try pushes running
across requests (`OnTry[]`).

### GET /api/requests/<id>/model
JSON `{ version, profilerOrigin, model }`: `model` is what the page renders of a request (`RequestModel`,
`src/view/model/request.ts`), `version` a hash of it: the same until the model changes. 404 for an unknown request.

### GET /api/requests/<id>/patches/<patch>/extras
JSON `PatchExtras` (`src/view/model/bodies.ts`), what a patch's row reads when it opens: `interdiff` (its interdiff's
text, `null` when its file can't be read), `approved` (its interdiff since the version you approved), `findings` (its
critical review's findings no author took up). Each only when the patch's model names it. 404 `no such patch`.

### GET /api/requests/<id>/pushes/<push>/extras
JSON `PushExtras` (`src/view/model/pushes.ts`), what a try push's row reads when it opens: `diffs`, by patch, the
interdiff of each patch changed since the push it follows, the diff of each new one; `analysis`, once it's made, what
it showed (each test that failed, under what the factory did with it; the fixes that held). 404 `no such push`.

### GET /api/pending
JSON array: commands sent from the page and not run yet (shown as sent).

### GET /api/requests/<id>/profile
JSON: the request's Firefox-profiler profile (jobs, events, network). Query `item`: only that item's.
CORS: `Access-Control-Allow-Origin` is the profiler's origin.

### GET /api/requests/<id>/pushes/<push>/tasks
JSON `PushTasks` (`src/view/model/tasks.ts`): a try push's tasks (from its dry run) as Treeherder lays them out, and
its commits, with each task's runs on Treeherder once pushed. 404 when the push has no successful dry run.

### GET /api/feedback
JSON `FeedbackModel` (`src/view/model/feedback.ts`): what agents said about the factory and its tools for one target.
Query `target` (default `factory`): whose feedback. 404 for an unknown target.

### OPTIONS /api/requests/<path>
CORS preflight for anything under `/api/requests/` (the profiler fetches): 204, `Access-Control-Allow-Headers: *`,
max-age a day.

### POST /api/commands
Appends commands to `commands.jsonl` (what the page's buttons do). Body either:
- `application/json`: one command object or an array (all validated before any is appended);
- a form: `command` (repeatable, each a JSON command; `text`/`bugOrText` fields fill them in), `back` (local path
  to redirect to).

Header `X-Send-Key` (16 hex digits, from `send.js`): a resend with the same key is answered without appending again.
Returns JSON `{ok: true, appended: n}` if JSON was sent or accepted, else 303 to `back` (default `/`).
Errors: 403 from another origin (or `Sec-Fetch-Site: cross-site`), 415 other content types, 400 bad JSON, no
command, an invalid command (its message), a bad `X-Send-Key`.

### POST /api/bugs/filed
Which bug drafts were filed (`bug-watch.js` asks when a page regains focus). Body JSON
`{pending: [{key, request, patch, summary, title, t}]}`. Returns JSON `{matches, settled}`: bugs filed since then
by `bugzillaEmail` matched to drafts, and keys no longer pending. One Bugzilla search shared by calls within 15 s.
Errors: 403 cross-origin, 400 malformed body, 502 Bugzilla failed.

## Events (server-sent events)

### GET /events
`text/event-stream`, `retry: 2000`. Events:
- `hello`: the server's boot id (JSON string); a page that saw another reloads.
- `changed`: a request's id (JSON string) whose events changed.
- `model`: `{"request": id, "version": v, "from": u, "diff": edits}`: that request's model is now at version `v`, sent
  as soon as the change is folded; `diff` (`JsonEdit[]`, `src/view/html/json-diff.ts`: `[path, value]` sets, `[path]`
  deletes) makes the model at version `u` (the one this event stream was told before) the new one. Without `from`
  and `diff` the first time a request's model is told.
- `ping`: every 30 s, empty.

## Job files

### GET /api/requests/<id>/jobs/<job>/(activity|transcript|profile|log|mach-profile-<n>)
One job's:
- `activity`: JSON `ActivityModel` (`src/view/model/activity.ts`), what the agent did: its prompt, its conversation, its
  tool calls (their input and output clipped), its report.
- `transcript`: text, the agent's JSONL transcript. 404 when it has none.
- `profile`: JSON, the transcript as a Firefox profile (CORS like the request's profile). 404 with no transcript or
  no claude-profiler installed.
- `log`: text, the job's error, then `err.log`, then `out.log`.
- `mach-profile-<n>`: JSON, a build's mach resource profile (CORS). 404 if absent.

404 for a job not of that request.

## Review pages and agent files

Pages of their own, linked from the page: a stack's review, a commit's page (in a review page's frame), a patch's, the
commits a try push carries, an item's DEBUG commits, and an agent's file. The server sends their data; the page's
script renders it with md-viewer's renderers (served under `/review-lib/`), and the factory's part of a review page
(`src/view/html/review.ts`: what sends your comments, approvals and bug numbers). The data is read with md-viewer's
API (the stack-viewer's `lib/api.js`): 502 without one, or when it failed.

### GET /requests/<id>/(stacks/<stack>/review|review/<sha>|patches/<patch>/view|pushes/<push>/view|items/<item>/debug|items/<item>/files/<name>|items/<item>/file)
The review pages' shell (`src/server/review.html`): it asks for the page's data (below, the same path under `/api`)
while its script (`src/view/html/review-page.ts`) loads, which renders it in place of the shell; a commit's page,
before the page's load event (it is a review page's frame, which md-viewer's script listens to once it loaded). An agent's file is shown in a
sandboxed frame (scripts, no same origin, no network but the page's inline styles and scripts): it can hold the
agent's raw HTML. 404 for an unknown request, stack, patch, push, item or file.

### GET /api/requests/<id>/(stacks/<stack>/review|review/<sha>|patches/<patch>/view|pushes/<push>/view|items/<item>/debug|items/<item>/files/<name>|items/<item>/file)
JSON, a page's data:
- `stacks/<stack>/review`: `ReviewStack` (`src/server/stack-review.ts`): the stack's commits as md-viewer's list has
  them (`commitSummary`), each one's page (`review/<sha>`), its annotations, and `send` (the request, stack, patches by
  sha, the bugs to file). Query `base`: a revision name to diff from (400 if not one).
- `review/<sha>` (40-hex sha): `ReviewCommit`: its source, its files' versions, its annotation. Query `patch`: whose
  annotation it carries (404 unknown); `a=1`: annotated, with the send bar.
- `patches/<patch>/view`: `ReviewStack` of one patch; comments go to its author.
- `pushes/<push>/view`: `ReviewStack` of the commits a try push carries, without `send`. 404 when none.
- `items/<item>/debug`: `ReviewStack` of an item's commits as its author's latest report has them (DEBUG commits for
  try, or a fix not imported yet). 404 when none.
- `items/<item>/files/<name>`: `AgentFileModel` (`src/server/agent-files.ts`), an agent's file of an item (`<name>`
  lowercase, one of the known agent files): its text, a patch (`.diff`, `.patch`) or Markdown. 404 `no such file`.
- `items/<item>/file`: the same, for a path: query `path`, relative to the agent's files (must match `AGENT_PATH`).

### GET /review-lib/lib/<module>
One of md-viewer's modules (`<module>`: `api.js`, `render.js`, `diff-page.js`…), the current version's: a module
re-exporting it from its `/review-lib/<rev>/lib/` path. The review pages' import map names it `md-viewer/<module>`.

### GET /review-lib/<rev>/<path>
A file of md-viewer at version `<rev>` (`src/server/review-lib.ts`): its modules and its packages', their imports
rewritten for the browser (a package's name its entry point's path, a Node built-in
`/view/html/node-shims.ts?m=<name>`), a CommonJS one as a module; style sheets and JSON as they are. Query `raw`:
the file as it is (what md-viewer reads: its assets, highlight.js's scripts). Cached immutably; 404 if `<rev>` isn't
the current one or the file isn't a module, style sheet or JSON file of it.

### GET /review-assets/<rev>/<asset>
A review page's CSS/JS (`<asset>`: `name.css`, `name.js`, or under `hljs/`), from the md-viewer at revision `<rev>`.
Cached immutably; 404 if `<rev>` isn't the current one.

## moz-phab runs

### POST /api/mozphab
Starts a stack's moz-phab command in a detached terminal. Body JSON `{request, stack?, single?, upTo?, key?}`:
`key` (a land ⚑ key) runs its reorg; otherwise submit of `stack`, `--single` a patch sha, or up to `upTo`'s sha.
Returns JSON `{id, command}`. Errors: 403 cross-origin, 400 unknown stack, patch not in it, key not a land ⚑.

### GET /api/mozphab/<run>/events
`text/event-stream`: `data: {"out": text}` as the run writes, then `data: {"exit": code}`, then ends.

### POST /api/mozphab/<run>/input
Answers the run's question. Body JSON `{key: "yes" | "interrupt"}`. Returns `{ok: true}`. 400 other keys, 409 the
run has ended.

## Static files

### GET /client.js
The page's script.

### GET /style.css
The page's style.

### GET /bug-watch.js
Matches filed bugs to drafts when the page regains focus (`POST /api/bugs/filed`).

### GET /send.js
Sends commands with a retry key (`X-Send-Key`).

### GET /view/html/<module>.ts
The page's TypeScript modules, `src/view/html/<module>.ts`, served as JavaScript ES modules (`text/javascript`) with
their types stripped (`stripTypeScriptTypes`): no build step. Type-only imports (of `src/view/model/`) are erased.
`node-shims.ts?m=<name>` stands for the Node built-in `<name>` in md-viewer's modules. 404 for any other path.
