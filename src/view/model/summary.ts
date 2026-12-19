// A request as the overview lists it: its name, where it stands (its progress, what its own jobs do, try), what it
// cost; and the list itself, by section.
import { REQUEST_STEPS } from "../../server/commands.ts";
import { hasBug, isDropped, jobLabel, jobsOf, needsYou, plural, pushStatus, requestCost, requestName, routeOutcome, sectionOf, type Section } from "../../server/pages/common.ts";
import type { RequestState } from "../../types.ts";
import type { ModelEnv } from "./env.ts";
import { requestActions, requestMenu, type PhabCheck, type RequestActions } from "./flags.ts";
import { needsYouDetail, requestProgress, submittedDetail, type Progress } from "./progress.ts";

export interface RequestSummary {
  id: string;
  section: Section;
  unrouted: boolean; // text from the main box not routed (yet): forwarded, superseded, or waiting to be
  name: string;
  metaBug?: { bug: number; summary: string }; // filed: it names the request
  needs: boolean; // something of it waits for you
  progress: Progress;
  submitted: string; // where its submitted patches stand on Phabricator: "4 waiting for review, 1 accepted"
  needsYou: string; // what needs you, when it's the request's own ⚑s
  summary: string; // what the progress doesn't say: its own jobs, try
  prompt?: string; // your text, when the request has a title of its own
  cost: number;
  routeOutcome?: string; // unrouted text, once done: where it went
  createdAt: string;
  finishedAt?: string;
  updatedAt: string;
  oneStack: boolean; // one stack: its ⋯ menu is on the request's line
  menu?: PhabCheck;
  actions: RequestActions; // its own ⚑s, under its name
}

export function buildSummary(r: RequestState, env: ModelEnv): RequestSummary {
  const progress = requestProgress(r, env);
  const meta = r.metaBug && hasBug(r.metaBug) ? r.metaBug.bug : undefined;
  const prompt = r.title && r.text.trim() ? r.text : undefined;
  return {
    id: r.id,
    section: sectionOf(r),
    unrouted: r.kind === "unrouted",
    name: requestName(r),
    ...(meta ? { metaBug: { bug: meta, summary: r.metaBug!.draft?.summary ?? requestName(r) } } : {}),
    needs: needsYou(r),
    progress,
    submitted: submittedDetail(r, env),
    needsYou: needsYouDetail(r, progress),
    summary: requestSummary(r),
    ...(prompt === undefined ? {} : { prompt }),
    cost: requestCost(r, env),
    ...(r.kind === "unrouted" && r.step === "done" ? { routeOutcome: routeOutcome(r) } : {}),
    createdAt: r.createdAt,
    ...(r.finishedAt === undefined ? {} : { finishedAt: r.finishedAt }),
    updatedAt: r.updatedAt,
    ...requestMenu(r),
    actions: requestActions(r, env),
  };
}

// The overview's order: by latest activity, or with those needing you first, requests kept moving with every event.
// Active ones newest first, queued ones in the order they start, finished ones latest finished first. Text that became
// a request of its own, named by its title, is that request.
export interface Overview {
  queued: string[];
  active: string[];
  finished: string[]; // routed ones: the latest five, and those of the last day, in sight (the page's choice)
  unrouted: string[]; // finished text that was forwarded or rephrased: a line each
}

export function overviewOrder(requests: RequestState[]): Overview {
  const byCreation = requests.filter((r) => !r.becameNew).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const finished = byCreation.filter((r) => sectionOf(r) === "finished").sort((a, b) => (b.finishedAt ?? b.updatedAt).localeCompare(a.finishedAt ?? a.updatedAt));
  return {
    queued: byCreation.filter((r) => sectionOf(r) === "queued").reverse().map((r) => r.id),
    active: byCreation.filter((r) => sectionOf(r) === "active").map((r) => r.id),
    finished: finished.filter((r) => r.kind !== "unrouted").map((r) => r.id),
    unrouted: finished.filter((r) => r.kind === "unrouted").map((r) => r.id),
  };
}

// What the progress bar of its items doesn't say: what became of unrouted text, the config being written, what the
// request's own jobs do, try.
export function requestSummary(r: RequestState): string {
  const parts: string[] = [];
  if (r.kind === "unrouted") {
    parts.push(r.step === "done" ? routeOutcome(r) : "not routed yet: a new request, or more for an active one?");
  } else if (r.step === "request") {
    const keys = configEntries(r).map(([k]) => k);
    parts.push(keys.length ? `config: ${keys.join(", ")}` : "turning the request into a config");
  }
  // Polling Phabricator is said in its ⋯ menu.
  const own = jobsOf(r).all.filter((j) => j.item === undefined && j.endedAt === undefined && j.purpose?.push === undefined && j.name !== "phab.ts poll");
  parts.push(...new Set(own.map((j) => jobLabel(j.name))));
  // Once submitted, its progress says where its revisions stand, not try.
  const submitted = Object.values(r.patches).some((p) => p.revision !== undefined && !isDropped(r, p));
  if (r.step === "done" || (submitted && REQUEST_STEPS.indexOf(r.step) >= REQUEST_STEPS.indexOf("review comments"))) return parts.join(" · ");
  // Declined pushes say nothing about try; the last one made does, or one waiting for you.
  const pushes = Object.values(r.pushes).filter((p) => p.declined === undefined);
  const running = pushes.filter((p) => p.rev && p.result === undefined);
  const last = pushes.filter((p) => p.rev).at(-1) ?? pushes.at(-1);
  if (running.length > 1) {
    const sum = (k: "done" | "total" | "failures") => running.reduce((n, p) => n + (p.progress?.[k] ?? 0), 0);
    parts.push(`try: ${running.length} pushes, ${sum("done")}/${sum("total")}, ${plural(sum("failures"), "failure")}`);
  } else if (last) {
    // Its counts: the failed jobs are listed with the push.
    parts.push(`try: ${pushStatus(last).split(": ")[0]}`);
  }
  return parts.join(" · ");
}

// route-request fills every field, most of them often empty.
export function configEntries(r: RequestState): [string, string][] {
  return Object.entries(r.config)
    .map(([k, v]): [string, string] => [k, inWords(v)])
    .filter(([, v]) => v !== "");
}

export function inWords(v: unknown): string {
  if (Array.isArray(v)) {
    return v.map(inWords).filter(Boolean).join(", ");
  }
  if (v !== null && typeof v === "object") {
    return Object.entries(v)
      .map(([k, x]) => [k, inWords(x)])
      .filter(([, w]) => w)
      .map(([k, w]) => `${k} ${w}`)
      .join(", ");
  }
  if (typeof v === "boolean") {
    return v ? "yes" : "no";
  }
  return v === null || v === undefined ? "" : String(v);
}
