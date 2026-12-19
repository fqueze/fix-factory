# HTTP API

What `src/server/server.ts` serves (port 4300). Every route the server handles has a `### METHOD /path` heading
here: `src/server/api-doc.test.ts` fails naming any that hasn't. In a path, `<name>` is one URL-encoded segment;
`(a|b)` is one of those words.

Common to all:

- Host: a `Host` not in `allowedHosts` (nor this machine's names) gets **421**.
- Methods: `GET` and `HEAD` (same headers, no body) everywhere but the POST and OPTIONS routes below; others get
  **405**. An unknown path gets **404**.
- Errors: plain text, or `{"error": "…"}` when the request accepts or sends `application/json`. 404 for an unknown
  request, job, patch, item or stack; 502 when a viewer (stack-viewer, md-viewer, diff-viewer) or Bugzilla failed.
- Bodies: `Cache-Control: no-store`; over 1 KB, gzipped for `Accept-Encoding: gzip` unless from this machine.
- Opened state: HTML renders read which requests and folds are open from the `X-Opened` header, else the `opened`
  cookie: comma-separated URL-encoded keys, `r <request>` for a request, `<request> <fold>` for a fold.

## Pages (HTML)

### GET /
The overview: every request's header line, sections, the strip; opened requests and folds rendered open.

### GET /requests/<id>
The overview with `<id>` open (its own URL). 404 for an unknown request.

### GET /feedback
Feedback page. Query `target` (default `factory`): whose feedback. 404 for an unknown target.

## Fragments (HTML, swapped into the page)

### GET /fragments/main
The overview's main part. Query `open` (repeatable): requests to render open.

### GET /fragments/requests/<id>
One request's box. Query `open=1`: rendered open.

### GET /fragments/requests/<id>/folds/<fold>
One fold's contents, when it opens. Query `within` (repeatable): the sections to render it in (none: the whole
request). 404 `no such fold`. Not asked for a row's folds (`item-`, `patch-`, `fix-`, `jobs-`, `push-`): the page renders
those from the request's model.

### GET /fragments/strip
The top strip (running jobs, counts).

### GET /fragments/on-try
The "on try" panel: pushes running, with Lando links.

## JSON API

### GET /api/requests
JSON `{ profilerOrigin, order, requests }`: `order` the overview's sections (`queued`, `active`, `finished`,
`unrouted`: request ids in the order shown; `Overview` in `src/view/model/summary.ts`); `requests` by id,
`{ version, summary }` (`RequestSummary`): each request's line, and its model's version.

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
HTML fragment: a try push's tasks (from its dry run) and commits, with Treeherder results once pushed. 404 when the
push has no successful dry run.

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
- `model`: `{"request": id, "version": v}`: that request's model is now at version `v`.
- `ping`: every 30 s, empty.

## Job files

### GET /api/requests/<id>/jobs/<job>/(activity|transcript|profile|log|mach-profile-<n>)
One job's:
- `activity`: HTML, what the agent did (its conversation, commands).
- `transcript`: text, the agent's JSONL transcript. 404 when it has none.
- `profile`: JSON, the transcript as a Firefox profile (CORS like the request's profile). 404 with no transcript or
  no claude-profiler installed.
- `log`: text, the job's error, then `err.log`, then `out.log`.
- `mach-profile-<n>`: JSON, a build's mach resource profile (CORS). 404 if absent.

404 for a job not of that request.

## Review pages (HTML, from the stack-viewer)

### GET /requests/<id>/stacks/<stack>/review
A stack's review page, with its patches' annotations. Query `base`: a revision name to diff from (400 if not one).

### GET /requests/<id>/review/<sha>
One commit's page (40-hex sha), for a review page's frame. Query `patch`: whose annotation it carries (404 unknown);
`a=1`: annotated, with the send bar. 404 when the stack-viewer has no page API.

### GET /requests/<id>/patches/<patch>/view
One patch's page.

### GET /requests/<id>/pushes/<push>/view
The commits a try push carries. 404 when none.

### GET /requests/<id>/items/<item>/debug
An item's commits as its author's latest report has them (DEBUG commits for try, or a fix not imported yet). 404
when none.

### GET /requests/<id>/items/<item>/files/<name>
An agent's file of an item (`<name>` lowercase, one of the known agent files), rendered by md-viewer/diff-viewer,
with a restrictive CSP. 404 `no such file`.

### GET /requests/<id>/items/<item>/file
Same, for a path: query `path`, relative to the agent's files (must match `AGENT_PATH`).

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
404 for any other path.
