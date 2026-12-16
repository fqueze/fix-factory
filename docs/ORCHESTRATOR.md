# Orchestrator

`node src/orchestrator/main.ts` runs the pipeline of `MVP.md`. It decides, and jobs do the work. Everything it
knows comes from the state files, so it can be restarted at any time.

## Loop

A tick runs on any change to `commands.jsonl` or a job file, and at least every 30 s:
1. Execute new commands.
2. Record the results of finished jobs. `try.ts watch` lines are read as they arrive.
3. For each request, the pure function `next(state)` returns the jobs to start. They start within the caps,
   review comments first.

**Restart:** orphaned jobs are cancelled and their step restarts. Lost jobs count as failures.

## Rules

- **Failures:**
  - A script is retried once. If it fails again, it's blocked and shows the error to you.
  - An agent report that doesn't match its schema gets one retry with the errors, then fails the same way.
- **Round limits:** lint violations go back to the author at most twice. A critical review with must-fix findings sends all
  its findings back, for at most 3 rounds; one with only nits gets a single author pass (it takes those worth it),
  then only the lint again, and isn't a round, even once submitted unless its reviewers accepted it. After that, it
  comes to you.
- **Authors** are resumed in their own session. They never push: a hook refuses any push from an agent.
- **Follow-up bugs:** an author drafts one in `followUpBugs`: in address-review only for a reviewer comment that asks
  for it (by its id), in investigate-and-fix only with its fix, for an issue unrelated to the failure that its patch
  references by number (else the report goes back). Each is a `follow-up-bug:<job>:<n>` ⚑ with the prefilled form, not assigned to you; the number you
  paste goes to the author, to reference where it said it would. A later investigate-and-fix report of the same item
  replaces an earlier one's drafts.
- **Findings:** an issue an author finds outside its request's scope (a harness bug other tests hit too) goes in its
  report's `findings`, not in a question or a bug to file: the request lists its items' latest findings, and
  "Make a request to fix these" (`plan-findings`) sends those not sent yet to a new plan request; "Fix it"
  (`fix-finding`) makes one a work item of this request, "File a bug" opens Bugzilla's form prefilled from one whose
  author named its product and component, and the bug you file puts it on that bug (`file-finding`, found as a
  bug to file's is), 🗑 (`drop-finding`) drops one, out of both, and `send-findings` sends some to another request's recover agent, which plans what they become there.
- **Plan requests** (kind `plan`: text route-request finds neither a burndown nor a try push, or a request of
  findings) start with the recover agent on their text, or the document it names; its plan proposes work items
  (`add-item`: a title and a task, maybe tests) that you accept as any recovery plan. An item that isn't a test
  failure skips the prior-art check and its test's ordering, and its author (investigate-and-fix) gets its task as
  the failure; the rest (review, stack, try, submit) is as for any item. `add-item` works in any request; a done
  request reopens for one. A plan request doesn't end while its plan waits for you.
- **Try pushes** wait for your approval. A push you decline, with a reason, isn't made; the plan's others still
  wait for you. A stack's reviews and verification pushes are keyed
  by its code (git patch-id), not its commit ids: rewording a commit plans no new push. Pushes planned for code
  the stack no longer has, and not made, are withdrawn.
- **Not reproduced:** a fix nobody reproduced, locally or on try, goes on like any other: its critical review is told,
  and takes it (its test plan then says it wasn't reproduced and why it's worth landing) or drops it (`drop`, which
  closes the item with why). A "not reproduced" report with nothing to change (a victim of another failure) closes
  the item with what its author found. Neither asks you.
- **Try repro:** an author that can only reproduce on CI hands back a DEBUG commit that logs and widens the race
  ("needs a try repro"). Once the folder's other groups are settled, their DEBUG commits go on one branch and one
  push, planned like the others and approved by you. Once every push that carried them has finished (also after the stack was verified), each author is resumed with their results.
  - **A push of their own** (`debug-<h>-<n>`, planned by plan-try-pushes as `plan:debug:<h>`, approved by you): every
    waiting item's DEBUG commits in one push, when no push of the stack is coming to carry them (the request is past
    "verify on try", or no item has a patch nor will: no stack comes), or when you click Push now on a waiting item's row (`push-debug`). On top of what the failure was
    seen on (its task ids' pushes): the stack's branch for the stack's own pushes; the commits of the try push a
    try-push request was made from (imported with `import-push`, or the request's `tryWith` import); for a burndown's
    un-skip push, the stack (or central) with the skip-if removals; else central (its history, test-verify on
    central's code), with only them and the commits of `tryWith`, then the request's own `debugCommits` (harness changes every push of it needs, in firefoxRepo, kept under `refs/fix-factory/<request>/debug/`; on top of every push). The push's purpose says what it's on top of. One at a time: a click while one is on its way is refused. Later stack pushes leave out
- **A request's base:** its config `baseCommits` (patches landed on autoland only whose lines its fixes change: skip-ifs to remove; the factory adds a commit a patch's hard dep names by sha that `origin/autoland` has and the base doesn't, `stack.ts only-on`) are cherry-picked onto `baseRef` (its own, else the factory's) as branch `<request>-base` before anything starts: its worktrees, stack and pushes start there, a submitted stack is made again on it from its authors' commits, and the moz-phab command starts after it.
    DEBUG commits pushed on their own, until their author asks for another try repro. Declining it sends your reason
    to the authors.
- **When step 3 runs:** at whichever comes first, the push finishing or 2 h after it started, so slow pools don't
  hold everything up. It runs again when the push finishes, adding new groups. While a push or a run is pending,
  the request doesn't end for lack of items. A burndown's work list also has its folder's failures on central, from its first signal on: they need no push, and each un-skip or test-verify-path push is read once it's on try (they are for what central has no data on: the skipped tests, test-verify). Stack
  verification waits for the work list's first run on each un-skip push, not for the push to finish.
- **A dependency dropped:** a patch needing another (a hard dependency) whose item closed without it landing (left
  as-is because central fixed it, say) has its author resumed once (`dep-dropped`): its fix makes up for what it
  took from that commit, or it says why it doesn't need it.
- **Try failures:**
  - **Matched:** a failure in a test that a patch touches, or that its group fixes, goes to that patch's author (not
    by folder: a burndown's patches share one); not when its author changed its commits since the push, unless it
    broke a build (nothing ran on it, and the change may not touch it: told once, from the latest push of the
    patch). If the author says it isn't its patch's, it's triaged as unmatched. Pinned on it again, an Opus agent (`settle-disowned`) reads the profiles and settles it: not its patch, its failures are fixed apart (as your Not its patch does); its patch, its author is told what decided it. You're asked only when it can't tell, or when the author still disagrees.
  - **When:** once half the test tasks the push asked for have finished, or 2 h after it started; again when it ends.
  - **Unmatched:** Sonnet (`triage-try`) classifies each one, using its log and the test's history on central:
    - caused by a patch (a product change breaking another test) → that patch's author;
    - also failing on central → only noted on the page (a work item in a burndown of its folder, and in a request
      whose text asked for those, `fixCentralFailures`);
    - new and unexplained → a new work item;
    - intermittent (every failing job of the test passed on rerun) → outside a flakiness burndown, only noted; so is
      such a test when an author reports it among its other failures;
    - infra → noted on the page. A retrigger is a push, so it needs your approval.
- **Approval before submission:** the moz-phab command is offered once you approved, in stack-viewer, every patch it
  would send; until then the submit step asks for that (a rebase keeps an approval: it is of the code and message).
- **Submission detected:** after the page's moz-phab submit run ends well (a `mozphab-ran` command: a job of the
  request's), `stack.ts import` reads the branch once, right away, and Phabricator is polled at once (a resubmit's
  ⚑ goes once it sees the new diff); its end, whatever its exit code, also ends the hold on try pushes from its
  worktree. After you copy the moz-phab command, `stack.ts import` reads the branch every 20 s for
  10 min, then every 2 min for the rest of the hour, until what you submitted has its `Differential Revision:`
  trailers and the branch is settled. Once every patch has one, the request moves to review comments; patches
  submitted before that are reviewed, and reorganized on Phabricator, like the others.
- **Phabricator:**
  - **When:** polled every 10 min while you're present (`phabPollMinutes`), every 3 h while you're away
    (`phabPollHours`), and right away when you click "Check Phabricator now".
  - **Presence:** a visible page sends a `presence` command when it becomes visible or hidden, and every 15 min
    while visible. You count as away 30 min after the last
    `visible: true` (with several tabs, a hidden one sending `false` doesn't make you away).
- **Worktrees** start from `baseRef` (new config field, central-based), with an artifact build.
