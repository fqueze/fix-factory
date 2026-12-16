// Shared contract between the orchestrator, the web server, the CLIs and the agent runner.
// Only add fields or union members; never rename or remove (see docs/CONTRACTS.md).
import type { JobPlan } from "./orchestrator/plan.ts";

export type Iso = string; // ISO 8601 timestamp
export type RequestId = string; // e.g. "r-20261015-xpcshell-cwd"
export type ItemId = string; // work item, unique within a request
export type JobId = string; // unique across the factory
export type PatchId = string; // stable across rewrites; the sha changes, the id doesn't
export type PushId = string;

// ---------------------------------------------------------------------------
// Configuration: factory.config.json

export interface FactoryConfig {
  port: number; // web server, listens on all interfaces
  allowedHosts?: string[]; // extra Host header values accepted besides IPs, localhost and this machine's name
  stateDir: string; // commands.jsonl, requests/, jobs/, feedback/, cache/, kept/
  firefoxRepo: string; // main checkout; worktrees are created next to it, never inside
  worktreesDir: string; // items' worktrees (symlinks to slots/), stacks' worktrees, and slots/
  claudeTokenFile?: string; // a Claude Code OAuth token (claude setup-token) agents get as CLAUDE_CODE_OAUTH_TOKEN, when the file exists (default: <stateDir>/claude-token): their login then needs no ~/.claude credentials
  agentStartGapMs?: number; // between two agents' starts (default 2 s): Claude Code's ~/.claude.json doesn't survive many at once
  objdirsDir?: string; // the slots' builds, one objdir per slot (default: worktreesDir/objdirs)
  baseRef: string; // central-based ref worktrees and stacks start from, e.g. "origin/main"
  phabPollMinutes?: number; // default 10, while you are present
  phabPollHours?: number; // default 3, while you are away
  claudeCommand: string[]; // e.g. ["mozsb", "claude"]; the runner appends -p and its flags
  // The viewers the page runs; by default the factory's own (tools.ts update).
  stackViewerCommand?: string[];
  mozPhabCommand?: string; // the moz-phab the commands you copy run, default "moz-phab" (yours: a fork, an alias)
  mdViewerCommand?: string[]; // for the authors' evidence and reproduction files
  diffViewerCommand?: string[]; // for their widening patches
  profilerOrigin?: string; // a profiler front end for the profile links; by default the factory's own, on profilerPort
  profilerPort?: number; // where the page server serves it, by default port + 1
  bugzillaEmail?: string; // the bugs to file are assigned to it, ASSIGNED: you attach their patches
  maxWorktrees?: number; // without the worktree pool (planner tests): worktrees for fixes a request keeps at a time (default: as many as the disk has room for)
  worktreePool?: number; // worktrees for fixes all requests keep together: one that's needed beyond it, or beyond the disk's room, replaces the idle one unused the longest (its commits and notes kept; it comes back on its branch when its item does). Default: twice maxAgents
  metaBugBlocks?: number[]; // what a burndown's meta bug blocks, e.g. the flakiness tracker
  maxAgents: number;
  maxBuilds: number;
  dryRun: boolean; // refuse every external side effect (try, Phabricator, Bugzilla, agents)
}

// ---------------------------------------------------------------------------
// Work item states (from orchestrate-parallel-fixes, plus factory steps).

export type ItemState =
  | "not started"
  | "waiting for a build slot"
  | "investigating"
  | "fix verified locally"
  | "in critical review"
  | "review findings"
  | "reviewed"
  | "in stack"
  | "in try"
  | "waiting for review"
  | "addressing review comments"
  | "blocked"
  | "waiting for a try repro" // its DEBUG commit goes to try with the folder's others
  // terminal
  | "fixed"
  | "left as-is"
  | "handed back"
  | "taken over" // by you, in a session of your own: the factory leaves it, and its worktree, alone
  | "landed";

export type RequestStep =
  | "request"
  | "first signal"
  | "work list"
  | "investigate and fix"
  | "stack"
  | "verify on try"
  | "meta bug"
  | "submit"
  | "review comments"
  | "landing"
  | "done";

// ---------------------------------------------------------------------------
// events.jsonl: one file per request, append-only, written by the orchestrator only.

interface EventBase {
  v: 1;
  t: Iso;
  request: RequestId;
}

// "unrouted": typed in the main box, and route-request hasn't said what it is yet.
export type RequestKind = "burndown" | "try-push" | "plan" | "unrouted"; // plan: a list of things to do, its items proposed by an agent for you to accept

export interface FailureGroup {
  message: string; // the shared specific failure message, or the generic one for a single test
  tests: string[];
  configs: string[];
  ratePerWeek?: number; // value, for stack ordering
  taskIds?: string[];
  late?: string[]; // messages of groups merged in after its author started: it's told about them
  task?: string; // an item that isn't a test failure (add-item): what to do, message its title; tests, those it names
  foundOn?: PushId; // the try push whose failures (its triage) made it
}

export interface BugDraft {
  product: string;
  component: string;
  summary: string;
  description: string;
  blocks?: number[];
  dependsOn?: number[]; // a meta bug's: the bugs it tracks
  bugType?: "defect" | "task" | "enhancement";
  keywords?: string[]; // e.g. ["meta"]
}

export interface Dep {
  patch: PatchId; // the dependent patch
  needs: PatchId | string; // a patch id, or free text for something outside the stack
  kind: "hard" | "soft";
  reason: string;
  source: "agent" | "textual" | "reviewer" | "user";
  reported?: string; // needs as its event said it, before fold resolved it to a patch
}

export interface ReviewerStatus {
  name: string; // "mconley", "#home-newtab-reviewers"
  // blocking: requested changes; required: a blocking reviewer who hasn't acted yet; pending: any other who hasn't;
  // -prior: on a diff older than the latest.
  status: "accepted" | "accepted-prior" | "blocking" | "rejected-prior" | "required" | "pending" | "resigned";
}

export interface InlineComment {
  id: number; // Phabricator inline id, for D…#inline-N links
  author: string;
  app?: true; // written by a Phabricator application (Herald asking for a testing tag), not a user
  file?: string;
  line?: number;
  length?: number; // how many lines it is on, from line (940 and 9: 940–948)
  text: string;
  suggestion?: string; // "suggest edit" replacement text
  done: boolean;
  kind?: "suggested edit" | "nit" | "question" | "change request" | "none"; // none: nothing to act on or answer (thanks, an apology)
  // Phabricator's transaction group: the comment and the inline comments one submit made share it, and when it came.
  group?: string;
  at?: Iso;
  submit?: "accept" | "request-changes"; // what that submit did to the revision
  replyTo?: number; // the comment it answers
}

export type JobKind = "script" | "agent" | "build" | "try-watch";

export type Event =
  | (EventBase & { type: "request-created"; kind: RequestKind; text: string; title?: string; folder?: string; rev?: string; command?: string })
  | (EventBase & { type: "request-titled"; title: string })
  | (EventBase & { type: "request-routed"; kind: Exclude<RequestKind, "unrouted">; folder?: string; rev?: string })
  | (EventBase & { type: "request-forwarded"; to: RequestId; asNew?: true }) // asNew: became that request, named by its title
  | (EventBase & { type: "request-superseded"; by: RequestId })
  | (EventBase & { type: "request-split"; into: RequestId[]; moved?: Record<ItemId, RequestId> }) // archived: its groups went to these requests (moved: absent on the first split)
  | (EventBase & { type: "split-from"; from: RequestId }) // made by splitting that request
  | (EventBase & { type: "groups-moved"; to: RequestId; items: ItemId[] }) // they go on in that request
  | (EventBase & { type: "meta-draft-asked" }) // you want a meta bug for a stack that doesn't need one
  | (EventBase & { type: "item-asked"; title: string; task: string; tests: string[]; reason: string }) // add-item: a work item made of it
  | (EventBase & { type: "findings"; item: ItemId; job: JobId; findings: Finding[] }) // its author's latest findings
  | (EventBase & { type: "findings-sent"; to: RequestId; keys: string[] }) // its findings (<job>:<n>) went to that plan request
  | (EventBase & { type: "finding-dropped"; key: string }) // you dropped that finding: nobody works on it
  | (EventBase & { type: "finding-filed"; key: string; bug: number }) // you filed a bug for that finding: it's on that bug
  | (EventBase & { type: "tests-asked"; tests: string[]; reason?: string }) // failures already on central, or a push of yours showed, you want fixed too; why (older events have none)
  | (EventBase & { type: "author-queued"; item: ItemId; key: string; reason: string; message: string; plan?: JobPlan }) // your message to an author whose worktree is restored first; or a run you retried, as it is (plan)
  | (EventBase & { type: "verify-asked"; text: string })
  | (EventBase & { type: "debug-push-asked"; item: ItemId }) // you want the DEBUG commits pushed on their own now (push-debug)
  | (EventBase & { type: "backout"; patch: PatchId; at: Iso; reason: string; culprit: boolean }) // its landing was backed out; culprit: the failure is its own (or nobody's could be told apart)
  | (EventBase & { type: "try-needed"; patch: PatchId; why: string; ask: string; job: JobId; after?: Iso }) // after: when its author answered // its fix answers failures try found: it lands once a push of it is green
  | (EventBase & { type: "try-verified"; patch: PatchId })
  | (EventBase & { type: "follow-up"; push: PushId; item: ItemId }) // you leave what that push found broken by its patch as a follow-up // that push is green: it may land
  | (EventBase & { type: "backout-verified"; patch: PatchId }) // a try push showed its fix green: it may land again // you want the stack pushed to try as it stands, whatever the step
  // Your comment on a patch, and the key of the author run answering it. From stack-viewer pages with annotations: its
  // id, where it was made (anchor, on commit sha) and, on a section, the lines it was about (sections aren't in git).
  | (EventBase & { type: "comment-sent"; patch: PatchId; text: string; quote?: string; key: string; id?: string; anchor?: ReviewAnchor; sha?: string; lines?: string[] })
  // What you did in stack-viewer to an earlier comment on a patch (yours c-…, a Phabricator reviewer's phab-<id>, a
  // critical review finding f-…); key: the author run it went to (address, reply).
  | (EventBase & { type: "comment-response"; patch: PatchId; comment: string; response: ReviewResponse["response"]; text?: string; key?: string })
  // You approved that version of the patch (its code and message, by fingerprint: a rebase keeps it approved).
  | (EventBase & { type: "patch-approved"; patch: PatchId; sha: string; fingerprint: string })
  | (EventBase & { type: "config-set"; config: Record<string, unknown> })
  | (EventBase & { type: "step"; step: RequestStep; redo?: true }) // redo: your redo-step, rather than the request getting there
  | (EventBase & { type: "item-patches"; item: ItemId; job: JobId; patches: PatchId[] }) // the patch of each commit of that author run, in its order
  | (EventBase & { type: "item-created"; item: ItemId; folder: string; group: FailureGroup })
  | (EventBase & { type: "item-state"; item: ItemId; state: ItemState; detail?: string; coveredBy?: PatchId }) // coveredBy: the patch that fixes it too
  | (EventBase & {
      type: "job-started";
      job: JobId;
      item?: ItemId;
      kind: JobKind;
      name: string; // "failures.ts try-table", or a prompt name such as "investigate-and-fix"
      pid: number;
      pidStartTime: number; // from /proc/<pid>/stat, to detect pid reuse
      cmd: string[];
      cwd: string;
      codeVersion: string; // git sha of the factory release
      model?: string;
      sessionId?: string;
      promptVersion?: string; // git blob sha of the prompt file
      purpose?: JobPurpose;
    })
  | (EventBase & { type: "job-finished"; job: JobId; exitCode: number; durationMs: number; output?: unknown; costUsd?: number; error?: string; machProfiles?: number })
  | (EventBase & { type: "agent-report"; job: JobId; item?: ItemId; prompt: string; report: unknown })
  | (EventBase & {
      type: "patch";
      patch: PatchId;
      item?: ItemId;
      sha: string;
      worktree: string;
      title: string; // first line of the commit message
      bug: number | null; // null while the message says Bug XXXXXXX
      bugFromYou?: boolean; // the bug number you gave: kept when its author's commit still says Bug XXXXXXX
      bugsReplaced?: number[]; // the bugs its commit said before you gave yours: an author's commit still saying one gets yours
      bugDraft?: BugDraft;
      revision?: number; // D-number once submitted
      effort?: number; // 1-5
      testOnly?: boolean;
      interdiffFile?: string; // diff against the previously submitted version, relative to stateDir
      diffSha?: string; // with a new sha: the earlier commit whose diff it still has, context included (a rewrite that kept it)
    })
  | (EventBase & { type: "test-plan"; patch: PatchId; text: string })
  // What changed in a stack since its last push: each patch's commit then and now, the interdiff of those that changed.
  | (EventBase & { type: "push-changes"; stack: string; since: PushId; changes: PushChange[]; removed: { sha: string; title: string }[] })
  // What a planned push is for, against the stack's previous push: its regressions, and the patch that claims each fix.
  | (EventBase & { type: "try-context"; push: PushId; since?: PushId; regressions?: Regression[]; scope?: PushScope; revises?: PushId[] })
  | (EventBase & { type: "test-plan-sent"; patch: PatchId; revision: number; text: string })
  | (EventBase & { type: "reviewer-set"; patch: PatchId; reviewer: string }) // the r= you gave, when Phabricator knew none of mach's suggestions
  | (EventBase & { type: "hand-off"; job: JobId; items: ItemId[]; text: string }) // the prompt for your session taking them over
  | (EventBase & { type: "dep"; dep: Dep })
  | (EventBase & { type: "dep-removed"; patch: PatchId; needs: PatchId | string; final?: boolean }) // final: its agent reporting it again doesn't bring it back
  | (EventBase & { type: "stack-dropped"; stack: string }) // made by an earlier rule (one per test folder), never submitted
  | (EventBase & { type: "stack"; stack: string; folder: string; branch: string; worktree: string; base?: string; order: PatchId[]; summary?: string })
  | (EventBase & { type: "meta-bug"; bug: number | null; draft?: BugDraft })
  | (EventBase & { type: "try-planned"; push: PushId; purpose: string; title?: string; command: string[]; taskCount?: number })
  | (EventBase & { type: "try-declined"; push: PushId; text: string; by?: "factory"; replan?: true }) // you said no, or the factory withdrew it
  | (EventBase & { type: "submit-copied"; stack: string; patch?: PatchId; upTo?: PatchId; running?: true }) // patch: a --single submit's, the stack's others left as they are; upTo: the topmost patch a submit sends, those above it left as they are; running: the page runs it, a submit-sent once it went through
  | (EventBase & { type: "submit-sent"; stack: string; patch?: PatchId; upTo?: PatchId }) // the page's moz-phab submit went through: Phabricator has the stack (or patch) as it is
  | (EventBase & { type: "try-pushed"; push: PushId; rev: string; url: string })
  | (EventBase & { type: "poll-requested" })
  | (EventBase & { type: "item-group"; item: ItemId; group: FailureGroup }) // its group, corrected
  | (EventBase & { type: "agent-message"; item?: ItemId; job: JobId; session: string; msg: string; text: string; from?: "factory" }) // your message to a running agent, in its session's inbox (msg: the command's id)
  | (EventBase & { type: "author-told"; item: ItemId; text: string; key: string }) // your words to an item's author (a message, a fresh start's instructions), as you wrote them; key: the run they went to
  | (EventBase & { type: "agent-message-delivered"; msg: string; at: Iso }) // the agent got it, after a tool call
  | (EventBase & { type: "item-removed"; item: ItemId; reason: string }) // one the factory made by mistake (a duplicate), never worked on: gone
  | (EventBase & { type: "try-progress"; push: PushId; done: number; total: number; failures: number; tests?: { done: number; total: number } })
  | (EventBase & { type: "try-job-failed"; push: PushId; taskId: string; retryId?: number; jobName: string; platform: string; tier?: number; result: string })
  | (EventBase & { type: "try-finished"; push: PushId; result: "green" | "failures"; summary: string })
  | (EventBase & { type: "try-tests"; push: PushId; run: string; failing: FailingTest[] }) // the tests that failed in it, as its latest read found them
  | (EventBase & { type: "review-status"; patch: PatchId; revision: number; status: string; reviewers: ReviewerStatus[]; comments: InlineComment[]; diff?: PhabDiff; author?: string; reopenedAt?: Iso; parent?: number })
  | (EventBase & { type: "reply-draft"; patch: PatchId; commentId: number; text: string })
  | (EventBase & { type: "needs-user"; key: string; action: string; detail: string; item?: ItemId; patch?: PatchId; push?: PushId; stack?: string; job?: JobId; bugDraft?: BugDraft })
  | (EventBase & { type: "user-done"; key: string; byFactory?: true; reorg?: true; dismissed?: true; text?: string }) // clears a needs-user with the same key; byFactory: the factory found it moot, not your answer; dismissed: your dismiss (a question: go ahead with its patch); reorg: you copied the moz-phab reorg command; text: what you said with your answer
  | (EventBase & { type: "command-executed"; command: string; ok: boolean; detail?: string; cmd?: Command["cmd"]; item?: ItemId; job?: JobId })
  | (EventBase & { type: "recovery-plan"; job: JobId; text: string; answer?: string; plan: PlannedCommand[]; cannotDo: string[]; questions: string[] })
  | (EventBase & { type: "note"; text: string });

export type EventType = Event["type"];

// ---------------------------------------------------------------------------
// commands.jsonl: one file for the factory, append-only, written by the web server
// (your clicks) and by the orchestrator when you approve a recovery plan.

interface CommandBase {
  v: 1;
  id: string;
  t: Iso;
  request?: RequestId;
}

export type Command =
  | (CommandBase & { cmd: "approve-push"; push: PushId })
  | (CommandBase & { cmd: "decline-push"; push: PushId; text: string })
  | (CommandBase & { cmd: "revise-push"; push: PushId; text: string }) // the agent that planned it plans what replaces it, from your text
  | (CommandBase & { cmd: "copied-submit"; stack: string; single?: string; upTo?: string; running?: boolean }) // you copied its moz-phab command; single: its --single's commit; upTo: the topmost commit it sends, those above it left as they are; running: the page runs it, what it sends recorded once it went through (mozphab-ran)
  | (CommandBase & { cmd: "copied-reorg"; key: string }) // you copied the moz-phab reorg command of that land ⚑
  // A moz-phab command the page ran (server.ts), ended: a job of the request's, its log and profile already in its
  // directory (profiles: 1 when moz-phab saved one). item: the item of the patch a --single run sent.
  | (CommandBase & { cmd: "mozphab-ran"; job: string; stack: string; item?: ItemId; key?: string; single?: string; upTo?: string; cancelled?: boolean; name: string; command: string; cwd: string; startedAt: string; exitCode: number; durationMs: number; profiles: number; codeVersion: string })
  | (CommandBase & { cmd: "set-bug"; patch: PatchId; bug: number })
  | (CommandBase & { cmd: "comment-bug-draft"; patch: PatchId | "meta"; text: string })
  | (CommandBase & { cmd: "stack-comments"; stack: string; comments: { patch: PatchId; text: string }[] })
  | (CommandBase & { cmd: "take-it"; item: ItemId; text?: string }) // text: what its author should do about the other fix
  | (CommandBase & { cmd: "take-patch"; item: ItemId }) // its author's fix of a failure it couldn't reproduce, taken as it is
  | (CommandBase & { cmd: "hand-back"; item: ItemId })
  | (CommandBase & { cmd: "comment-fix"; patch: PatchId; text: string })
  | (CommandBase & { cmd: "approve"; patch: PatchId; sha: string }) // the version of it stack-viewer showed you
  // From stack-viewer with annotations: new comments, and what you did to earlier ones.
  | (CommandBase & { cmd: "review-send"; comments: ReviewComment[]; responses: (ReviewResponse & { patch: PatchId })[] })
  | (CommandBase & { cmd: "follow-up"; push: PushId; patch: PatchId }) // a failure that push pinned on that patch is left as a follow-up
  | (CommandBase & { cmd: "set-test-plan"; patch: PatchId; text: string }) // on its revision
  | (CommandBase & { cmd: "revise-test-plan"; patch: PatchId; text: string }) // what its agent should change
  | (CommandBase & { cmd: "set-reviewer"; patch: PatchId; reviewer: string }) // its r=, e.g. "#ai-frontend-reviewers-rotation"
  | (CommandBase & { cmd: "draft-meta-bug" }) // its agent drafts the optional meta bug
  | (CommandBase & { cmd: "plan-findings" }) // its findings not sent yet become a plan request of their own
  | (CommandBase & { cmd: "fix-finding"; key: string }) // that finding (<job>:<n>) becomes a work item of this request
  | (CommandBase & { cmd: "drop-finding"; key: string }) // that finding makes no sense: dropped
  | (CommandBase & { cmd: "file-finding"; key: string; bug: number }) // the bug you filed for that finding
  | (CommandBase & { cmd: "send-findings"; keys: string[]; to: RequestId; text?: string }) // those findings go to that request's recover agent
  | (CommandBase & { cmd: "tell-factory"; text: string; routed?: { from: RequestId; title: string; kind: Exclude<RequestKind, "unrouted">; folder?: string; rev?: string; config: Record<string, unknown> } }) // routed: route-request's answer, a request of its own named by its title
  | (CommandBase & { cmd: "reply-recovery"; job: JobId; text: string })
  | (CommandBase & { cmd: "start-now" })
  | (CommandBase & { cmd: "redo-annotations" }) // the skip-ifs group again, from today's manifests
  | (CommandBase & { cmd: "poll-phab" }) // check its revisions on Phabricator now
  | (CommandBase & { cmd: "push-debug"; item: ItemId }) // a try push now of the DEBUG commits of every item waiting for a try repro, without waiting for the stack's
  | (CommandBase & { cmd: "presence"; visible: boolean }) // sent by a visible page, see docs/ORCHESTRATOR.md
  // The ways out of a ⚑, from its buttons.
  | (CommandBase & { cmd: "accept-review"; item: ItemId }) // the item is reviewed despite its critical review findings
  | (CommandBase & { cmd: "allow-push"; item: ItemId }) // its author's session may make one try push
  | (CommandBase & { cmd: "follow-up-bug"; item: ItemId; key: string; bug: number }) // the follow-up bug you filed from its author's draft
  | (CommandBase & { cmd: "follow-up-bug-comment"; item: ItemId; key: string; text: string }) // what you say to its author about that draft
  // from "factory": a message the factory sends (a repair made by hand), which its author reads as the factory's, not yours
  | (CommandBase & { cmd: "continue"; item: ItemId; text: string; from?: "factory" }) // resumes the item's author session with your message
  | (CommandBase & { cmd: "retry"; job: JobId }) // what retry-job does, except for try pushes
  | (CommandBase & { cmd: "tell-agent"; job: JobId; text: string }) // your message to a running agent that isn't an item's author (one planning a request, say), after its current tool call
  | (CommandBase & { cmd: "stop"; job: JobId }) // cancels a running job; its item waits for a continue
  | (CommandBase & { cmd: "dismiss"; key: string }) // clears a ⚑: a needs-user key, or a refused command's key
  | (CommandBase & { cmd: "not-its-patch"; key: string }) // a disowned:… ⚑: its author is right, its failures become work items
  // Recovery commands: proposed by recover.md, executed after your approval.
  | (CommandBase & PlannedCommand);

export type PlannedCommand =
  | { cmd: "retry-job"; job: JobId; reason: string }
  | { cmd: "cancel-job"; job: JobId; reason: string }
  | { cmd: "resume-agent"; item: ItemId; message: string; reason: string }
  | { cmd: "start-agent"; item: ItemId; prompt: string; reason: string } // prompt: instructions for a fresh investigate-and-fix run
  | { cmd: "set-state"; item: ItemId; state: ItemState; reason: string }
  | { cmd: "redo-step"; item?: ItemId; step: RequestStep; reason: string }
  | { cmd: "edit-config"; config: Record<string, unknown>; reason: string }
  | { cmd: "shell"; cwd: string; command: string; reason: string }
  | { cmd: "hand-off"; items: ItemId[]; reason: string }
  | { cmd: "split-request"; parts: { title: string; groups: { item: ItemId; why: string }[] }[]; reason: string }
  | { cmd: "split-off"; title: string; groups: { item: ItemId; why: string }[]; reason: string } // those groups to a new request of their own, this one going on
  | { cmd: "move-groups"; to: RequestId; groups: { item: ItemId; why: string }[]; reason: string } // to another request of the same split, with their history
  | { cmd: "fix-tests"; tests: string[]; reason: string }
  | { cmd: "add-item"; title: string; task: string; tests?: string[]; findings?: string[]; reason: string } // a work item that isn't a test failure: task, what its author does
  | { cmd: "verify-stack"; reason: string }
  | { cmd: "land-before"; patch: PatchId; before: PatchId; reason: string } // patch goes under before in the stack, and lands first
  | { cmd: "open-request"; text: string; reason: string }; // a request of its own, made of that text as if typed in the factory's box // a try push of the stack as it stands, without going back a step // a group for each, from the try pushes' failures, even ones already on central // new requests taking these groups, with their history; this one archived // you take them over in a session of your own: the factory writes its prompt

// ---------------------------------------------------------------------------
// Agent reports: the structured_output of each prompt. The JSON schemas in
// schemas/<prompt>.json must match these.

export interface Feedback {
  target: "fx-tests" | "profiler-cli" | "searchfox-cli" | "factory" | "inputs";
  text: string;
}

// A bug for someone else to fix later, its author's draft: filed by you, its number sent back to the author.
export interface FollowUpBug {
  product: string;
  component: string;
  summary: string;
  description: string;
  bugType: "defect" | "task" | "enhancement";
}

// An issue an author found outside its request's scope (a harness or product bug other tests hit too): the request's
// findings, from its items' latest reports, become a plan request when you ask.
export interface Finding {
  title: string;
  text: string; // what's wrong, the evidence (paths, task links), where a fix would go
  product?: string; // where a bug about it would go, for its "File a bug" button
  component?: string;
  bugType?: "defect" | "task" | "enhancement"; // optional: earlier reports' have none
}

export interface InvestigateReport {
  state: "fix verified locally" | "left as-is" | "handed back" | "blocked" | "not reproduced" | "needs a try repro" | "needs a build"; // needs a try repro: commits are DEBUG commits widening the race; needs a build: build says which
  build?: "opt" | "debug"; // the build compiled locally it needs (native code): its worktree moves onto one, at the same path
  summary: string; // one line, shown on the status page
  disagreement?: string; // why it didn't follow your message: the factory stops and asks you
  question?: string; // a decision it leaves to you: a ⚑ on its group
  followUpBugs?: (FollowUpBug & { unrelatedBecause: string })[]; // issues found on the way, unrelated to this failure, that its patch references: only with its fix
  findings?: Finding[]; // issues outside the request's scope, not fixed here: gathered for a request of their own
  otherFailures?: { test: string; message: string; configs: string[] }[]; // other tests' failures the request covers: work items of their own
  cause: string;
  evidence?: { source: "profile" | "log" | "local run" | "code reading"; ref?: string; finding: string }[]; // absent from reports older than it; ref: in the first ones
  verification: string;
  reproduction?: { reproduced: boolean; where?: "locally" | "on try"; widened?: boolean; command?: string; before: string; after?: string }; // command: in the first reports, before files
  files?: { evidence: string; reproduction: string; widening?: string }; // relative to the worktree
  profiles?: { profile: string; finding: string }[]; // the failing jobs' profiles read, and what each shows
  profileGap?: string; // with "needs a try repro": what those profiles lack, and why its commits get it (log or marker)
  commits: string[]; // shas in the agent's worktree, oldest first
  bugDrafts?: { commits: string[]; draft: BugDraft; separateBecause?: string }[]; // one per bug to file, with the commits it's for
  bugDraft?: BugDraft; // reports from before 2026-10-23: one draft, for its first commit without a bug
  tryRequest?: string; // a try push it needs: what to run and why; the factory plans it and asks you
  tryCommits?: string[]; // the commits that push carries, oldest first, when not its reported commits
  coveredBy?: string; // left as-is because a commit of the stack already fixes it: that commit
  replies?: { commentId: number; text: string }[]; // draft replies to reviewers that this run changed
  landsAfter: { what: string; reason: string; commit?: string }[]; // commit: the author's commit that needs it (its last one otherwise)
  feedback: Feedback[];
}

export interface ReviewPatchReport {
  verdict: "ok" | "findings" | "drop"; // drop: only for a fix nobody reproduced, whose evidence doesn't hold it up
  dropReason?: string;
  findings: { severity: "must-fix" | "nit"; file?: string; line?: number; text: string }[];
  feedback: Feedback[];
}

export interface RecoverReport {
  answer: string; // to you, in a few sentences: what it will do and why, or what it needs from you
  plan: PlannedCommand[];
  cannotDo: string[];
  questions: string[];
  feedback: Feedback[];
}

// ---------------------------------------------------------------------------
// Folded state: what src/state/fold.ts computes from a request's events.jsonl.
// The web server renders from this; the orchestrator decides from it.

export interface JobView {
  job: JobId;
  item?: ItemId;
  kind: JobKind;
  name: string;
  cmd: string[];
  cwd: string;
  pid: number;
  pidStartTime: number;
  startedAt: Iso;
  endedAt?: Iso;
  exitCode?: number;
  durationMs?: number;
  costUsd?: number;
  model?: string;
  sessionId?: string;
  error?: string;
  purpose?: JobPurpose; // absent for jobs whose job-started has none
  outcome?: string; // an agent's report on one line: its status or verdict, and its summary
  said?: string; // an author's summary in full, or its disagreement: its answer to your comments
  machProfiles?: number; // resource-usage profiles of the mach builds and test runs it made, kept in its directory
}

export interface ItemView {
  id: ItemId;
  folder: string;
  group: FailureGroup;
  state: ItemState;
  createdAt?: Iso; // its item-created event's
  stateAt?: Iso; // its last item-state event's
  detail?: string;
  coveredBy?: PatchId; // left as-is because that patch fixes it too
  jobs: JobId[]; // oldest first
  lastReport?: { prompt: string; report: unknown; job: JobId };
  commitCount?: number; // its latest fix's commits (patches p-<item>, p-<item>-2…)
  // The patch of each commit of its author's runs, oldest first, by run, from their imports: matched by revision or
  // title, not position, so dropping a commit doesn't move the others to another patch. A run not imported: positions.
  patchIds?: Record<JobId, PatchId[]>;
  latestPatchIds?: PatchId[]; // its latest imported run's
  redoneBecause?: string; // what you said redoing it (redo-step), for what its next runs plan
  investigation?: InvestigateReport; // the latest investigate-and-fix report: cause, evidence, reproduction
  told?: { text: string; key: string; t: Iso }[]; // your words to its author, oldest first: its patches' critical reviews read them
}

export interface PatchView {
  id: PatchId;
  item?: ItemId;
  sha: string;
  worktree: string;
  title: string;
  bug: number | null;
  bugFromYou?: boolean; // the bug number you gave
  bugsReplaced?: number[]; // the bugs its commit said before you gave yours
  bugDraft?: BugDraft;
  revision?: number;
  submittedAt?: Iso; // when its revision first showed up
  sentSha?: string; // the commit Phabricator has, as far as the factory knows
  effort?: number;
  testOnly?: boolean;
  pastShas?: string[]; // its commit's earlier shas, oldest first
  interdiffFile?: string;
  diffSha?: string; // the earlier commit whose diff, context included, this one still has: what depends on its diff alone is kept
  deps: Dep[]; // deps where this patch is the dependent one
  review?: { revision: number; status: string; reviewers: ReviewerStatus[]; comments: InlineComment[]; diff?: PhabDiff; author?: string; parent?: number }; // parent: the revision under it on Phabricator
  replyDrafts: { commentId: number; text: string; after?: number }[]; // after: your latest reply on its line when it was drafted (a redraft, once you'd replied)
  testPlan?: string; // for its revision's Test Plan field: how the fix was shown to work, a few lines
  testPlanSent?: { revision: number; text: string; t: Iso }; // what you set on its revision
  reviewerFromYou?: string; // the r= you gave it
  // What you told its author (Comment on the fix, stack-viewer), oldest first; sha: its commit then; id: derived from
  // key and text for events without one.
  yourComments?: { text: string; quote?: string; key: string; t: Iso; id: string; sha: string; anchor?: ReviewAnchor; lines?: string[] }[];
  responses?: Record<string, { response: ReviewResponse["response"]; text?: string; key?: string; t: Iso }>; // the latest per comment id
  approved?: { sha: string; fingerprint: string; t: Iso }; // the version you last approved
  approvals?: { sha: string; t: Iso }[]; // every time you approved it, oldest first
  shaAt?: Iso; // when it got its current commit
}

// Where a comment is in stack-viewer: a file of the commit, its message, or a section the factory added (test-plan).
export interface ReviewAnchor {
  file: string; // a path in the repo, "(commit)" or "(section:<id>)"
  line?: number | [number, number];
  side?: "new" | "old";
}

export interface ReviewComment {
  patch: PatchId;
  text: string; // what you wrote; from before quotes, as stack-viewer's mdvReviewEntries wrote it, saying where
  quote?: string; // the words it's on, as you selected them
  id?: string;
  anchor?: ReviewAnchor;
  sha?: string; // the commit it was made on
}

export interface ReviewResponse {
  id: string;
  response: "done" | "address" | "ignore" | "reply" | "reopen";
  text?: string;
}

export type ReviewStatus = "approved" | "changed" | "unreviewed";

// The revision's latest diff: what Phabricator has, and the local commit moz-phab sent it from.
export interface PhabDiff {
  id: number;
  commit?: string;
  created: Iso;
}

export interface StackView {
  id: string;
  folder: string;
  branch: string;
  worktree: string;
  base?: string;
  order: PatchId[];
  summary?: string;
  submitCopied?: Iso; // when you last copied its moz-phab command: the factory looks for its revisions for a while
  submittedOrder?: PatchId[]; // its order when you last copied its moz-phab (or reorg) command: Phabricator's
}

export interface PushChange {
  patch: PatchId;
  status: "same" | "changed" | "new";
  old?: string;
  new: string;
  interdiffFile?: string; // relative to stateDir
}

export interface Regression {
  failure: string; // the failure on the previous push, with its tests
  status?: "fixed" | "not fixed" | "patch removed" | "pre-existing"; // absent in plans from before 2026-10-23
  causedBy?: PatchId; // the patch that broke it
  fixedBy?: PatchId; // the patch whose change since then claims to fix it; none: not fixed yet
  how: string; // what that change does about it, or why nothing does
}

export type PushScope = "stack" | "fixes" | "debug";

export interface PushView {
  id: PushId;
  scope?: PushScope; // what its planner said it covers
  revises?: PushId[]; // the pushes you asked to revise, that it replaces
  since?: PushId; // the stack's push it follows: its changes since then are in RequestState.pushChanges
  regressions?: Regression[];
  purpose: string;
  plannedAt?: string; // its first plan's
  title?: string; // what it's for, in a few words
  command: string[];
  taskCount?: number;
  declined?: string; // why you said no, or why the factory withdrew it
  withdrawn?: boolean; // by the factory, not you
  replan?: boolean; // you asked the agent that planned it for a revision
  number?: number; // made: its place among the request's pushes made (the initial one aside)
  rev?: string;
  url?: string;
  progress?: { done: number; total: number; failures: number; tests?: { done: number; total: number } }; // tests: of those asked for
  result?: "green" | "failures";
  summary?: string;
  analysis?: TriageTryReport["cells"]; // what triage-try made of its failures that no patch's tests matched
  failing?: FailingTest[]; // the tests that failed in it, as the factory's latest read found them
  failingRun?: string; // that read's run (early, final)
}

// A test that failed in a try push, as a read of its results found it (older reads have only test and configs).
export interface FailingTest {
  test: string;
  configs: string[];
  jobs?: number; // its jobs that failed, retries included
  passed?: number; // and those where it passed (a retry, a retrigger)
  failures?: string[]; // its distinct failure messages, the first few
  intermittent?: true; // it passed on rerun everywhere it failed
}

export interface NeedsUser {
  key: string;
  action: string;
  detail: string;
  item?: ItemId;
  patch?: PatchId;
  push?: PushId;
  stack?: string;
  job?: JobId;
  bugDraft?: BugDraft; // a follow-up bug a reviewer asked for, to file
  since: Iso;
}

export interface RefusedCommand {
  key: string; // "refused:<command id>", what dismiss names
  command: string; // its id
  cmd?: Command["cmd"]; // absent when the orchestrator failed before knowing it
  item?: ItemId; // what it was about: a later success of the same cmd about the same item and job clears it
  job?: JobId;
  detail?: string;
  t: Iso;
}

export interface RequestState {
  id: RequestId;
  kind: RequestKind;
  text: string;
  folder?: string;
  rev?: string;
  fromCommand?: string; // the tell-factory command that created it
  forwardedTo?: RequestId; // route-request said its text is about that request
  becameNew?: true; // forwarded to a new request of its own, named by route-request's title
  title?: string; // route-request's name for it
  supersededBy?: RequestId; // route-request failed, and you rephrased it in the main box as that request
  splitInto?: RequestId[]; // split into these, and archived
  movedTo?: Record<ItemId, RequestId>; // its groups the split moved, and where
  metaDraftAsked?: boolean; // you asked for a meta bug draft
  askedItems?: { title: string; task: string; tests: string[]; reason: string; t: Iso }[]; // add-item's, each an item once made
  findings?: Record<ItemId, { job: JobId; list: Finding[] }>; // each item's author's latest findings
  findingsSent?: Record<string, RequestId>; // a finding (<job>:<n>) sent to that plan request
  findingsDropped?: string[]; // the findings you dropped
  findingsFiled?: Record<string, number>; // a finding's bug, filed by you
  askedTests?: string[]; // failures already on central, or a push of yours showed, you asked to fix too, by test path
  askedTestsWhy?: Record<string, string>; // why you asked, by test path
  askedTestsWhen?: Record<string, Iso>; // when you last asked, by test path
  askedTestsAt?: Iso; // when you last asked
  queuedAuthors?: { item: ItemId; key: string; reason: string; message: string; plan?: JobPlan }[]; // your messages, and runs you retried, waiting for their author's worktree
  verifyAsked?: string[];
  verifyAskedAt?: string[]; // when each was asked
  debugPushAsked?: { item: ItemId; t: Iso }; // your last ask for a push of the DEBUG commits of their own, from that item's row
  reopened: Record<PatchId, Iso>; // when its revision went from closed (landed) back to open: a backout
  landedAt: Record<PatchId, Iso>; // when a poll first saw its revision closed (landed), until a backout reopens it
  answers: Record<string, string>; // what you said with your answer to a ⚑, by its key (take-it: what its author should do)
  wentAhead: Record<ItemId, string[]>; // the questions its author asked that you dismissed ("go ahead with its patch")
  followUps: string[]; // "<push> <item>": failures you left as follow-ups, which neither go to its author nor hold its patch back
  // Your messages to running agents, with when each got it; one it never got (its run ended first) resumes its session.
  agentMessages: { msg: string; item?: ItemId; job: JobId; session: string; text: string; from?: "factory"; t: Iso; delivered?: Iso }[];
  tryNeeded: Record<PatchId, { why: string; ask: string; job: JobId; at: Iso; after?: Iso; shas: string[]; verified?: boolean }>; // shas: the commits it has been since // fixes for what try found, until a push of them is green
  backouts: Record<PatchId, { at: Iso; reason: string; culprit: boolean; verified?: boolean }>; // patches whose landing was backed out // each time you asked for a try push of the stack as it stands, why
  splitFrom?: RequestId; // made by splitting that one
  createdAt: Iso;
  updatedAt: Iso;
  finishedAt?: Iso; // when its step became done
  step: RequestStep;
  config: Record<string, unknown>;
  items: Record<ItemId, ItemView>;
  patches: Record<PatchId, PatchView>;
  stacks: Record<string, StackView>;
  pushes: Record<PushId, PushView>; // in creation order
  patchSent: Record<PatchId, { sha: string; t: Iso }[]>; // each commit Phabricator had (its revision showing up, then its diffs), and since when
  patchShas: Record<PatchId, string[]>; // every commit each patch has been, oldest first: what tells whether a push had it
  pushChanges: Record<string, { since: PushId; changes: PushChange[]; removed: { sha: string; title: string }[] }>; // per stack, the latest
  jobs: Record<JobId, JobView>;
  needsUser: NeedsUser[]; // open ones only
  metaBug?: { bug: number | null; draft?: BugDraft };
  pollRequested?: Iso; // you asked to check Phabricator now
  recoveryPlans: { job: JobId; text: string; answer?: string; plan: PlannedCommand[]; cannotDo: string[]; questions: string[]; t: Iso }[];
  // The latest commands the orchestrator refused, until dismissed or a later command with the same cmd succeeds.
  // Optional: folded states saved before it existed don't have it.
  refused?: RefusedCommand[];
  notes: { t: Iso; text: string }[];
  handOffs: { job: JobId; items: ItemId[]; text: string; t: Iso }[]; // prompts for your sessions taking groups over
}

export interface AddressReviewReport {
  state: "addressed" | "blocked";
  summary: string;
  commits: string[]; // the amended commit(s), oldest first
  replies: { commentId: number; text: string }[]; // only where the code doesn't speak for itself
  followUpBugs?: (FollowUpBug & { commentId: number })[]; // only those a reviewer's comment asks for
  tryRequest?: string; // as InvestigateReport's
  tryCommits?: string[]; // as InvestigateReport's
  feedback: Feedback[];
}

// ---------------------------------------------------------------------------
// Jobs the orchestrator starts

// Why the orchestrator started a job, in its job-started event: after a restart, this is how it
// knows what each job was for. Fields other than key and what depend on the job.
export interface JobPurpose {
  key: string; // one job (plus its retry) per key: next() never starts a key that has a job
  what: string;
  item?: ItemId;
  patch?: PatchId;
  draft?: BugDraft; // a meta-bug draft without its description, which the job writes
  push?: PushId;
  pushes?: PushId[]; // the pushes a plan-pushes revision replaces
  stack?: string;
  index?: number;
  sha?: string;
  approved?: string; // approved-interdiff: the version you approved, sha its patch's now
  args?: string[]; // mach try arguments of a dry-run, reused by the push
  cwd?: string; // the worktree a dry-run ran in, reused by the push
  purpose?: string; // a planned push's one-line purpose
  title?: string; // and what it's for, in a few words
  edits?: Record<PatchId, number>; // bug numbers a rewrite puts in commit messages
  titles?: Record<PatchId, string>; // first lines a rewrite gives commit messages (reviewers)
  patches?: Record<string, PatchId>; // 12-character sha prefix → patch, for the shas a stack.ts job gets
  comments?: number[]; // review comment ids an address-review run handles
  reason?: string; // why an author is resumed: "lint", "review", "try", "comment", ...; what you told recover or said on a bug draft
  replyTo?: JobId; // the recover run a reply-recovery answers
  retried?: boolean; // an agent's retry: its session resumed where it stopped
  retryOf?: string; // a retry run under a key of its own (its worktree restored first): the key it retries
  requests?: RequestId[]; // the active requests a route-request run was given: its answer must be one of them
  items?: ItemId[]; // a DEBUG push's plan (plan:debug:…): the items whose DEBUG commits it carries
  onto?: string; // and what they go on top of: "the stack", "central", "try push <rev>'s commits"…
}

// ---------------------------------------------------------------------------
// Reports of the other prompts

export interface WriteHandOffReport {
  prompt: string;
  feedback: Feedback[];
}

export interface WriteTestPlanReport {
  testPlan: string;
  feedback: Feedback[];
}

// Either existing (the text is about that request), or kind and the rest (a new request). The schema
// can't say "either", so the handler checks it.
export interface RouteRequestReport {
  existing?: RequestId;
  kind?: Exclude<RequestKind, "unrouted">;
  folder?: string;
  rev?: string;
  title?: string;
  config?: { folders: string[]; tests: string[]; platforms: string[]; constraints: string[]; ignoreFailures?: string[]; excludePaths?: string[]; withPushCommits?: boolean; fixCentralFailures?: boolean };
  questions?: string[];
  feedback: Feedback[];
}

export interface ClassifyAnnotationReport {
  kind: "scoping" | "flakiness" | "unclear";
  reason: string;
  feedback: Feedback[];
}

export interface WriteAnnotationPatchesReport {
  runIf?: string; // sha of the run-if commit, absent when no skip was scoping
  debug?: string; // sha of the DEBUG un-skip commit, absent when no skip was flakiness
  removal?: string; // sha of the commit removing the skips that no longer fail, once try showed it
  tryRequest?: string; // as InvestigateReport's
  tryCommits?: string[]; // as InvestigateReport's
  keepSkips?: { skip: string; failure: string; notFlakiness?: string }[]; // skips whose tests still fail: put back only once you agree (notFlakiness: put back without asking)
  summary: string;
  feedback: Feedback[];
}

export interface PlanTryPushesReport {
  pushes: { title?: string; purpose: string; tryArgs: string[]; rebuild: number; scope?: PushScope }[];
  regressions?: Regression[]; // when the stack had an earlier push: each of its regressions, and what fixes it
  answer?: string; // revising: what it changed and why, or why it couldn't
  feedback: Feedback[];
}

export type TriageVerdict = "fixed" | "still failing" | "broken by patch" | "pre-existing" | "infra";

export interface TriageTryReport {
  cells: { test?: string; config?: string; taskId?: string; verdict: TriageVerdict; patch?: string; cause?: string; evidence: string }[];
  feedback: Feedback[];
}

export interface MergeClustersReport {
  groups: { message: string; tests: string[]; configs: string[]; from: string[]; reason: string }[];
  feedback: Feedback[];
}

export interface SettleDisownedReport {
  verdict: "its patch" | "not its patch" | "unclear";
  reason: string;
  feedback: Feedback[];
}

export interface PriorArtVerdictReport {
  verdict: "active" | "reuse" | "none";
  bug?: number;
  quote: string;
  feedback: Feedback[];
}

export interface WriteMetaBugReport {
  description: string;
  summary?: string; // when the request isn't a burndown
  answer?: string; // after your comment: what it changed, or why not
  product?: string; // fields you asked to change
  component?: string;
  blocks?: number[];
  feedback: Feedback[];
}

export interface ReviseBugDraftReport {
  draft: BugDraft;
  answer: string; // to you: what it changed, or what it needs from you
  feedback: Feedback[];
}

export interface ResolveConflictReport {
  state: "resolved" | "already fixed" | "semantic"; // already fixed: the base fixes what the patch does
  commit?: string; // the resolved commit's sha, when resolved
  explanation: string;
  feedback: Feedback[];
}

export interface EstimateReviewEffortReport {
  effort: number;
  reason: string;
  feedback: Feedback[];
}

export interface ReviewStackReport {
  findings: { patch: string; severity: "must-fix" | "nit"; text: string; into?: string }[]; // patch: a commit sha of the stack; into: the commit that should take its change in
  addDeps: { patch: string; needs: string; kind: Dep["kind"]; reason: string }[];
  removeDeps: { patch: string; needs: string; reason: string }[];
  feedback: Feedback[];
}

export interface ClassifyReviewCommentsReport {
  comments: { id: number; kind: NonNullable<InlineComment["kind"]>; impliesChange: boolean }[];
  feedback: Feedback[];
}

export interface AdaptSoftDepReport {
  state: "adapted" | "not trivial";
  commits: string[];
  summary: string;
  feedback: Feedback[];
}
