import { isDeepStrictEqual } from "node:util";
import type { Command, ItemState, PlannedCommand, RequestState, RequestStep } from "../types.ts";
import type { CommandInput } from "../state/commands.ts";
import { canDismiss, canRetry, isPushJob, reviewLimitFlag } from "../state/flags.ts";

export const ITEM_STATES = [
  "not started",
  "waiting for a build slot",
  "investigating",
  "fix verified locally",
  "in critical review",
  "review findings",
  "reviewed",
  "in stack",
  "in try",
  "waiting for review",
  "addressing review comments",
  "blocked",
  "waiting for a try repro",
  "fixed",
  "left as-is",
  "handed back",
  "taken over",
  "landed",
] as const satisfies readonly ItemState[];

export const REQUEST_STEPS = [
  "request",
  "first signal",
  "work list",
  "investigate and fix",
  "stack",
  "verify on try",
  "meta bug",
  "submit",
  "review comments",
  "landing",
  "done",
] as const satisfies readonly RequestStep[];

// Compile-time checks that the lists above cover their unions.
type Missing<U, L extends readonly unknown[]> = Exclude<U, L[number]>;
const allItemStates: Missing<ItemState, typeof ITEM_STATES> extends never ? true : false = true;
const allSteps: Missing<RequestStep, typeof REQUEST_STEPS> extends never ? true : false = true;
void allItemStates;
void allSteps;

type Field =
  | "string"
  | "string?"
  | "int"
  | "boolean"
  | "boolean?"
  | "string[]"
  | "string[]?"
  | "object"
  | "comments"
  | "reviewComments"
  | "responses"
  | "parts"
  | "groups"
  | { oneOf: readonly string[]; optional?: boolean };

// One entry per Command["cmd"]: the type checker fails here when a command is added
// to src/types.ts without being added to the page's validation.
const SPECS: Record<Command["cmd"], Record<string, Field>> = {
  "approve-push": { push: "string" },
  "decline-push": { push: "string", text: "string" },
  "revise-push": { push: "string", text: "string" },
  "copied-submit": { stack: "string", single: "string?", upTo: "string?", running: "boolean?" },
  "copied-reorg": { key: "string" },
  "mozphab-ran": { job: "string", stack: "string", item: "string?", key: "string?", single: "string?", upTo: "string?", cancelled: "boolean?", name: "string", command: "string", cwd: "string", startedAt: "string", exitCode: "int", durationMs: "int", profiles: "int", codeVersion: "string" },
  presence: { visible: "boolean" },
  "set-bug": { patch: "string", bug: "int" },
  "comment-bug-draft": { patch: "string", text: "string" },
  "stack-comments": { stack: "string", comments: "comments" },
  "redo-annotations": {},
  "poll-phab": {},
  "push-debug": { item: "string" },
  "take-it": { item: "string", text: "string?" },
  "take-patch": { item: "string" },
  "hand-back": { item: "string" },
  "comment-fix": { patch: "string", text: "string" },
  approve: { patch: "string", sha: "string" },
  "review-send": { comments: "reviewComments", responses: "responses" },
  "follow-up": { push: "string", patch: "string" },
  "set-test-plan": { patch: "string", text: "string" },
  "revise-test-plan": { patch: "string", text: "string" },
  "set-reviewer": { patch: "string", reviewer: "string" },
  "draft-meta-bug": {},
  "tell-factory": { text: "string" },
  "reply-recovery": { job: "string", text: "string" },
  "start-now": {},
  "retry-job": { job: "string", reason: "string" },
  "cancel-job": { job: "string", reason: "string" },
  "resume-agent": { item: "string", message: "string", reason: "string" },
  "start-agent": { item: "string", prompt: "string", reason: "string" },
  "set-state": { item: "string", state: { oneOf: ITEM_STATES }, reason: "string" },
  "redo-step": { item: "string?", step: { oneOf: REQUEST_STEPS }, reason: "string" },
  "edit-config": { config: "object", reason: "string" },
  shell: { cwd: "string", command: "string", reason: "string" },
  "hand-off": { items: "string[]", reason: "string" },
  "split-request": { parts: "parts", reason: "string" },
  "split-off": { title: "string", groups: "groups", reason: "string" },
  "move-groups": { to: "string", groups: "groups", reason: "string" },
  "fix-tests": { tests: "string[]", reason: "string" },
  "verify-stack": { reason: "string" },
  "land-before": { patch: "string", before: "string", reason: "string" },
  "open-request": { text: "string", reason: "string" },
  "add-item": { title: "string", task: "string", tests: "string[]?", findings: "string[]?", reason: "string" },
  "plan-findings": {},
  "fix-finding": { key: "string" },
  "drop-finding": { key: "string" },
  "file-finding": { key: "string", bug: "int" },
  "send-findings": { keys: "string[]", to: "string", text: "string?" },
  "accept-review": { item: "string" },
  "allow-push": { item: "string" },
  "follow-up-bug": { item: "string", key: "string", bug: "int" },
  "follow-up-bug-comment": { item: "string", key: "string", text: "string" },
  continue: { item: "string", text: "string", from: { oneOf: ["factory"], optional: true } },
  retry: { job: "string" },
  stop: { job: "string" },
  "tell-agent": { job: "string", text: "string" },
  dismiss: { key: "string" },
  "not-its-patch": { key: "string" },
};

// Commands that only make sense about a request.
const NEEDS_REQUEST = new Set<string>([
  "not-its-patch",
  "approve-push",
  "decline-push",
  "revise-push",
  "copied-submit",
  "copied-reorg",
  "mozphab-ran",
  "set-bug",
  "comment-bug-draft",
  "stack-comments",
  "take-it",
  "take-patch",
  "hand-back",
  "redo-annotations",
  "poll-phab",
  "push-debug",
  "verify-stack",
  "land-before",
  "comment-fix",
  "approve",
  "review-send",
  "follow-up",
  "set-test-plan",
  "revise-test-plan",
  "reply-recovery",
  "start-now",
  "accept-review",
  "allow-push",
  "follow-up-bug",
  "follow-up-bug-comment",
  "continue",
  "retry",
  "stop",
  "tell-agent",
  "dismiss",
]);

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const RESPONSES = ["done", "address", "ignore", "reply", "reopen"];

function isAnchor(a: unknown): boolean {
  if (!isObject(a) || typeof a.file !== "string") return false;
  const line = (n: unknown) => Number.isSafeInteger(n) && (n as number) > 0;
  return (a.line === undefined || line(a.line) || (Array.isArray(a.line) && a.line.length === 2 && a.line.every(line))) && (a.side === undefined || a.side === "new" || a.side === "old");
}

function checkField(name: string, spec: Field, value: unknown): string | null {
  if (typeof spec === "object") {
    if (value === undefined && spec.optional) {
      return null;
    }
    return typeof value === "string" && spec.oneOf.includes(value) ? null : `${name} must be one of: ${spec.oneOf.join(", ")}`;
  }
  switch (spec) {
    case "string?":
      return value === undefined || typeof value === "string" ? null : `${name} must be a string`;
    case "string":
      return typeof value === "string" && value.trim() !== "" ? null : `${name} must be a non-empty string`;
    case "int":
      return Number.isSafeInteger(value) && (value as number) > 0 ? null : `${name} must be a positive integer`;
    case "boolean":
      return typeof value === "boolean" ? null : `${name} must be true or false`;
    case "boolean?":
      return value === undefined || typeof value === "boolean" ? null : `${name} must be true or false`;
    case "string[]?":
      if (value === undefined) return null;
    // falls through
    case "string[]":
      return Array.isArray(value) && value.every((v) => typeof v === "string") ? null : `${name} must be a list of strings`;
    case "object":
      return isObject(value) ? null : `${name} must be an object`;
    case "parts":
      return Array.isArray(value) && value.length > 1 && value.every((p) => isObject(p) && typeof p.title === "string" && p.title.trim() !== "" && Array.isArray(p.groups) && p.groups.every((g) => isObject(g) && typeof g.item === "string" && typeof g.why === "string"))
        ? null
        : `${name} must be two or more {title, groups: [{item, why}]}`;
    case "groups":
      return Array.isArray(value) && value.length > 0 && value.every((g) => isObject(g) && typeof g.item === "string" && typeof g.why === "string") ? null : `${name} must be a non-empty list of {item, why}`;
    case "reviewComments":
      return Array.isArray(value) &&
        value.every((c) => isObject(c) && typeof c.patch === "string" && typeof c.text === "string" && c.text.trim() !== "" && (c.id === undefined || typeof c.id === "string") && (c.sha === undefined || typeof c.sha === "string") && (c.anchor === undefined || isAnchor(c.anchor)))
        ? null
        : `${name} must be a list of {patch, text, id?, sha?, anchor?: {file, line?, side?}}`;
    case "responses":
      return Array.isArray(value) && value.every((x) => isObject(x) && typeof x.patch === "string" && typeof x.id === "string" && RESPONSES.includes(x.response as string) && (x.text === undefined || typeof x.text === "string"))
        ? null
        : `${name} must be a list of {patch, id, response: ${RESPONSES.join(" | ")}, text?}`;
    case "comments":
      return Array.isArray(value) && value.length > 0 && value.every((c) => isObject(c) && typeof c.patch === "string" && typeof c.text === "string" && c.text.trim() !== "")
        ? null
        : `${name} must be a non-empty list of {patch, text}`;
  }
}

export type Validation = { ok: true; command: CommandInput } | { ok: false; error: string };

// Checks one command against the Command union, and the ids it names against the
// request's state when it's about a request. Unknown fields are dropped.
export function validateCommand(input: unknown, getRequest: (id: string) => RequestState | undefined): Validation {
  if (!isObject(input)) {
    return { ok: false, error: "a command must be a JSON object" };
  }
  const cmd = input.cmd;
  if (typeof cmd !== "string" || !Object.hasOwn(SPECS, cmd)) {
    return { ok: false, error: `unknown command: ${String(cmd)}` };
  }
  const spec = SPECS[cmd as Command["cmd"]];
  const out: Record<string, unknown> = { cmd };
  for (const [name, field] of Object.entries(spec)) {
    const error = checkField(name, field, input[name]);
    if (error) {
      return { ok: false, error: `${cmd}: ${error}` };
    }
    if (input[name] !== undefined) {
      out[name] = input[name];
    }
  }

  if (input.request !== undefined) {
    if (typeof input.request !== "string") {
      return { ok: false, error: "request must be a string" };
    }
    out.request = input.request;
  }
  if ((NEEDS_REQUEST.has(cmd) || PLANNED.has(cmd)) && out.request === undefined) {
    return { ok: false, error: `${cmd} needs a request` };
  }
  if (typeof out.request === "string") {
    const state = getRequest(out.request);
    if (!state) {
      return { ok: false, error: `unknown request: ${out.request}` };
    }
    const error = checkIds(out, state);
    if (error) {
      return { ok: false, error: `${cmd}: ${error}` };
    }
    // Recovery commands (shell among them) only run as approved from a plan the
    // request already has: the checkboxes send its entries unchanged.
    if (PLANNED.has(cmd) && !state.recoveryPlans.some((p) => p.plan.some((entry) => isDeepStrictEqual(project(entry, spec), project(out, spec))))) {
      return { ok: false, error: `${cmd}: not in a recovery plan of ${out.request}` };
    }
  }
  return { ok: true, command: out as unknown as CommandInput };
}

const PLANNED = new Set<string>(["retry-job", "cancel-job", "resume-agent", "start-agent", "set-state", "redo-step", "edit-config", "shell", "hand-off", "split-request", "move-groups", "fix-tests", "add-item", "open-request"] satisfies PlannedCommand["cmd"][]);

function project(c: object, spec: Record<string, Field>): Record<string, unknown> {
  const o = c as Record<string, unknown>;
  return Object.fromEntries(["cmd", ...Object.keys(spec)].filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
}

function checkIds(c: Record<string, unknown>, state: RequestState): string | null {
  const patchOk = (p: unknown) => p === "meta" || (typeof p === "string" && Object.hasOwn(state.patches, p));
  if (typeof c.push === "string" && !Object.hasOwn(state.pushes, c.push)) {
    return `unknown push ${c.push}`;
  }
  if (c.patch !== undefined && !patchOk(c.patch)) {
    return `unknown patch ${String(c.patch)}`;
  }
  if (typeof c.item === "string" && !Object.hasOwn(state.items, c.item)) {
    return `unknown item ${c.item}`;
  }
  const listed = [
    ...(Array.isArray(c.items) ? (c.items as string[]) : []),
    ...(Array.isArray(c.parts) ? (c.parts as { groups: { item: string }[] }[]).flatMap((p) => p.groups.map((g) => g.item)) : []),
    ...(Array.isArray(c.groups) ? (c.groups as { item: string }[]).map((g) => g.item) : []),
  ];
  const unknownItem = listed.find((i) => !Object.hasOwn(state.items, i));
  if (unknownItem !== undefined) {
    return `unknown item ${unknownItem}`;
  }
  if (typeof c.job === "string" && !Object.hasOwn(state.jobs, c.job)) {
    return `unknown job ${c.job}`;
  }
  if (typeof c.stack === "string" && !Object.hasOwn(state.stacks, c.stack)) {
    return `unknown stack ${c.stack}`;
  }
  if (c.cmd === "dismiss") {
    if (!canDismiss(c.key as string)) {
      return `${String(c.key)} is answered by its own buttons`;
    }
    if (!state.needsUser.some((n) => n.key === c.key) && !(state.refused ?? []).some((x) => x.key === c.key)) {
      return `nothing to dismiss for ${String(c.key)}`;
    }
  }
  if (c.cmd === "stop") {
    const job = state.jobs[c.job as string];
    if (job.endedAt !== undefined) {
      return `${String(c.job)} isn't running`;
    }
    if (isPushJob(job)) {
      return "a try push isn't stopped (it may already have been made)";
    }
  }
  if (c.cmd === "tell-agent") {
    const job = state.jobs[c.job as string];
    if (job.endedAt !== undefined || job.kind !== "agent" || !job.sessionId) return `${String(c.job)} isn't a running agent`;
  }
  if (c.cmd === "retry" && !canRetry(state, state.jobs[c.job as string])) {
    return "a try push isn't retried (it may have been made): ask the factory to plan it again";
  }
  if (c.cmd === "accept-review" && !reviewLimitFlag(state, c.item as string)) {
    return `${String(c.item)} isn't waiting for you after its critical review rounds`;
  }
  if (c.cmd === "review-send" && (c.comments as unknown[]).length === 0 && (c.responses as unknown[]).length === 0) {
    return "nothing to send";
  }
  if (Array.isArray(c.comments) || Array.isArray(c.responses)) {
    const bad = [...((c.comments as { patch: string }[] | undefined) ?? []), ...((c.responses as { patch: string }[] | undefined) ?? [])].find((x) => !patchOk(x.patch) || (c.cmd === "review-send" && x.patch === "meta"));
    if (bad) {
      return `unknown patch ${bad.patch}`;
    }
  }
  return null;
}

// "2081216", "Bug 2081216", or a bug URL ending in id=2081216.
export function parseBugNumber(text: string): number | null {
  const m = text.trim().match(/^(?:bug\s*)?(\d{4,8})$/i) ?? text.trim().match(/^https?:\/\/\S*[?&/]id=(\d{4,8})\b\S*$/) ?? text.trim().match(/^https?:\/\/bugzil\.la\/(\d{4,8})$/);
  return m ? Number(m[1]) : null;
}

// HTML forms post `command` fields holding the JSON of each command (several for
// "Approve both", one per checked box for a recovery plan), plus what was typed:
// `text` fills each command's text field; `bugOrText` turns a {cmd: "set-bug"}
// template into a comment-bug-draft when what was typed isn't a bug number.
export function commandsFromForm(form: URLSearchParams): unknown[] {
  const text = form.get("text");
  const bugOrText = form.get("bugOrText");
  return form.getAll("command").map((json) => {
    let c: unknown;
    try {
      c = JSON.parse(json);
    } catch {
      return json;
    }
    if (!isObject(c)) {
      return c;
    }
    // A try push of the stack: what you typed is why.
    if (text !== null && c.cmd === "verify-stack") return { ...c, reason: text };
    if (text !== null) {
      c.text = text;
    }
    // A follow-up bug's number, however you pasted it: a link, "Bug 123"; anything else is for its author.
    if (bugOrText !== null && c.cmd === "follow-up-bug") {
      const bug = parseBugNumber(bugOrText);
      return bug === null ? { cmd: "follow-up-bug-comment", request: c.request, item: c.item, key: c.key, text: bugOrText } : { ...c, bug };
    }
    // A finding's bug: only a number makes sense, anything else is refused as one.
    if (bugOrText !== null && c.cmd === "file-finding") return { ...c, bug: parseBugNumber(bugOrText) ?? bugOrText };
    if (bugOrText !== null && c.cmd === "set-bug") {
      const bug = parseBugNumber(bugOrText);
      return bug === null ? { cmd: "comment-bug-draft", request: c.request, patch: c.patch, text: bugOrText } : { ...c, bug };
    }
    return c;
  });
}
