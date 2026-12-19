// The page: the server sends data (docs/API.md), this renders it. The overview (GET /api/requests: the requests'
// summaries in order, the strip, what's on try) and the models of the requests whose body is in sight (active or
// opened); a fold's contents once it's open, with what it reads (a patch's or push's extras, an agent's conversation, a
// try push's jobs). When the server says something changed (/events, passed on by client.js), what changed is fetched
// again and rendered, and morphed in: only the parts whose rendering changed (parts.ts), what you opened, typed or
// scrolled staying as it is (morph.ts). client.js keeps what you opened (factoryOpened) and handles your clicks.
import { raw, type Html } from "./html.ts";
import { morph, morphChildren } from "./morph.ts";
import { collect, part, unmark } from "./parts.ts";
import { requestBox, requestBody, type RequestEnv } from "./request.ts";
import { headerHtml, mainHtml, stripHtml } from "./overview.ts";
import { needsExtras } from "./bodies.ts";
import { lazyBox } from "./controls.ts";
import { activityHtml } from "./activity.ts";
import { pushTasksHtml } from "./tasks.ts";
import { feedbackHeader, feedbackMain } from "./feedback.ts";
import { escapeHtml } from "./html.ts";
import type { ViewEnv } from "./env.ts";
import type { RequestModel } from "../model/request.ts";
import type { Overview, RequestSummary } from "../model/summary.ts";
import type { OnTry, Strip } from "../model/overview.ts";
import type { PatchExtras } from "../model/bodies.ts";
import type { PushExtras } from "../model/pushes.ts";
import type { ActivityModel } from "../model/activity.ts";
import type { PushTasks } from "../model/tasks.ts";
import type { FeedbackModel } from "../model/feedback.ts";

interface OverviewData {
  profilerOrigin: string;
  order: Overview;
  requests: Record<string, { version: string; summary: RequestSummary }>;
  strip: Strip;
  onTry: OnTry[];
}

declare global {
  interface Window {
    factoryOpened: (request: string, fold?: string) => boolean; // a fold of a request, or the request itself
    factoryOpenedIn: (request: string) => string[]; // the folds open in a request
  }
}

let overview: OverviewData | undefined;
const models = new Map<string, { version: string; model: RequestModel }>();
// What folds read when they open, by what they're read from (their contents don't change for that key).
const extras = new Map<string, PatchExtras | PushExtras | null>(); // null: on its way
const activities = new Map<string, { text: string; model: ActivityModel } | null>(); // by request + job
const tasks = new Map<string, PushTasks | string | null>(); // by request + push; a string: why it couldn't be read
// A request's box as last rendered, with its parts, and what it was rendered from.
const boxes = new Map<string, { from: string; html: Html; parts: Map<string, string | null> }>();
const stamps = new Map<string, number>(); // per request, bumped when something it reads arrived
let shownParts = new Map<string, string | null>(); // what the page shows, per part

const opened = (request: string, fold?: string) => window.factoryOpened(request, fold);
const viewEnv = (): ViewEnv => ({ now: Date.now(), profilerOrigin: overview?.profilerOrigin ?? "", baseUrl: location.origin });
const api = (id: string) => `/api/requests/${encodeURIComponent(id)}`;

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url, { headers: { Accept: "application/json" } });
  if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? r.statusText);
  return (await r.json()) as T;
}

function bump(id: string): void {
  stamps.set(id, (stamps.get(id) ?? 0) + 1);
  schedule();
}

// One fetch at a time per key, and one more after it if it was asked for again meanwhile: a busy server answers slower
// than changes come.
const inFlight = new Map<string, boolean>();
function oneAtATime(key: string, run: () => Promise<unknown>): void {
  if (inFlight.has(key)) {
    inFlight.set(key, true);
    return;
  }
  inFlight.set(key, false);
  void run()
    .catch(() => undefined)
    .finally(() => {
      const again = inFlight.get(key);
      inFlight.delete(key);
      if (again) oneAtATime(key, run);
    });
}

function fetchOverview(): Promise<void> {
  return getJson<OverviewData>("/api/requests").then((o) => {
    overview = o;
    // A model whose version moved without its event reaching us (a reconnection): fetched again.
    for (const [id, m] of models) if (o.requests[id] && o.requests[id].version !== m.version) fetchModel(id);
    schedule();
  });
}

function fetchModel(id: string): void {
  oneAtATime(`m ${id}`, () =>
    getJson<{ version: string; profilerOrigin: string; model: RequestModel }>(`${api(id)}/model`).then((b) => {
      models.set(id, { version: b.version, model: b.model });
      schedule();
    }),
  );
}

function summaryOf(id: string): RequestSummary {
  return models.get(id)?.model.summary ?? overview!.requests[id].summary;
}

// Whether a request's body is on the page: an active one's (its rows are what the page links to), an opened one's.
function wantsBody(id: string): boolean {
  return opened(id) || summaryOf(id).section === "active";
}

// Rendering

let scheduled = false;
function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    show();
  });
}

function show(): void {
  if (!overview) return;
  const env = viewEnv();
  const o = overview;
  const { value: main, parts } = collect(() => mainHtml(o.order, Object.fromEntries(Object.keys(o.requests).map((id) => [id, summaryOf(id)])), o.onTry, env, box, (id) => opened(id)));
  const strip = collect(() => part("strip", stripHtml(o.strip, env)));
  for (const [k, v] of strip.parts) parts.set(k, v);
  // What changed, the parts that didn't stubs.
  const unchanged = (key: string, marked: string) => parts.get(key) === marked && shownParts.get(key) === marked;
  const header = document.querySelector("header")!;
  if (!header.firstElementChild) header.innerHTML = headerHtml(raw(unmark(strip.value.value, () => false))).value;
  else morph(document.getElementById("strip")!, fragment(unmark(strip.value.value, unchanged)).firstElementChild!, keep);
  const live = document.getElementById("main")!;
  morphChildren(live, fragment(withOpened(unmark(main.value, unchanged))), keep);
  shownParts = parts;
  // A stub with nothing on the page to stand for (something removed a part's element): rendered whole again.
  if (live.querySelector("[data-stub]")) {
    shownParts = new Map();
    show();
    return;
  }
  document.dispatchEvent(new CustomEvent("factory:morphed"));
}

function fragment(text: string): DocumentFragment {
  const t = document.createElement("template");
  t.innerHTML = text;
  return t.content;
}

// A part that didn't change comes as a stub: the element on the page stays as it is, its contents too.
function keep(live: Element, fresh: Element): boolean {
  return fresh.hasAttribute("data-stub") && live.getAttribute("data-view") === fresh.getAttribute("data-view");
}

// A request's box: rendered again only when what it shows changed (its model, what you opened in it, what its folds
// read), its parts then compared one by one.
function box(id: string): Html {
  const s = summaryOf(id);
  const open = opened(id);
  const m = wantsBody(id) ? models.get(id) : undefined;
  if (wantsBody(id) && !m) fetchModel(id);
  const from = JSON.stringify([m?.version ?? overview!.requests[id].version, open, m ? openedIn(id) : null, stamps.get(id) ?? 0]);
  let b = boxes.get(id);
  if (b?.from !== from) {
    const r = collect(() => part(`req:${id}`, requestBox(s, m ? requestBody(m.model, requestEnv(id, m.model)) : undefined, viewEnv(), open)));
    boxes.set(id, (b = { from, html: r.value, parts: r.parts }));
  } else {
    // Its parts, as the render that made it collected them.
    collect(() => b!.parts.forEach((v, k) => v !== null && part(k, raw(v))));
  }
  return b.html;
}

function openedIn(id: string): string {
  return window.factoryOpenedIn(id).sort().join(",");
}

// The folds you opened come open, the long diffs you showed whole shown: what a new element on the page comes as (morph
// leaves those already there as they are).
function withOpened(text: string): string {
  // The request each fold is in: the last box started before it.
  const boxes = [...text.matchAll(/<details class="req[^"]*" id="req-[^"]*" data-view="req:([^"]*)"/g)].map((m) => ({ at: m.index, id: unescape(m[1]) }));
  const requestAt = (at: number) => boxes.findLast((b) => b.at < at)?.id;
  return text
    .replace(/<details\b[^>]*\bdata-fold="([^"]*)"[^>]*>/g, (tag, fold: string, at: number) => {
      const id = requestAt(at);
      return id !== undefined && opened(id, unescape(fold)) && !/\sopen[\s>]/.test(tag) ? `${tag.slice(0, -1)} open>` : tag;
    })
    .replace(/<div class="clip" data-fold="([^"]*)">/g, (tag, fold: string, at: number) => {
      const id = requestAt(at);
      return id !== undefined && opened(id, unescape(fold)) ? `<div class="clip shown" data-fold="${fold}">` : tag;
    });
}

function unescape(attr: string): string {
  return attr.replace(/&(amp|lt|gt|quot|#39);/g, (_m, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e]!);
}

function requestEnv(id: string, m: RequestModel): RequestEnv {
  let waiting = false; // a fold's contents read extras still on their way
  const read = <T>(key: string, url: string, empty: T): T => {
    const got = extras.get(key);
    if (got) return got as T;
    waiting = true;
    if (got === undefined) {
      extras.set(key, null);
      getJson<T>(url).then(
        (x) => {
          extras.set(key, x as PatchExtras | PushExtras);
          bump(id);
        },
        () => {
          extras.set(key, empty as PatchExtras | PushExtras);
          bump(id);
        },
      );
    }
    return empty;
  };
  return {
    ...viewEnv(),
    lazy: (fold, content) => {
      if (!opened(id, fold)) return lazyBox();
      const outer = waiting;
      waiting = false;
      const h = content();
      const loading = waiting;
      waiting = outer;
      return loading ? lazyBox(true) : h;
    },
    folded: (fold) => opened(id, fold),
    extras: {
      patch: (p) => {
        const b = m.bodies.patches[p];
        return needsExtras(b) ? read<PatchExtras>(`${id} ${p} ${b.review?.interdiff} ${b.approved?.job} ${b.findings?.job}`, `${api(id)}/patches/${encodeURIComponent(p)}/extras`, {}) : {};
      },
      push: (p) => {
        const push = m.pushes[p];
        return read<PushExtras>(`${id} ${p} ${push.shows} ${JSON.stringify(push.since)}`, `${api(id)}/pushes/${encodeURIComponent(p)}/extras`, { diffs: {} });
      },
    },
    activity: (job) => {
      if (!opened(id, `job-${job}`)) return undefined;
      const a = activities.get(`${id} ${job}`);
      if (a === undefined) loadActivity(id, job);
      return a ? activityHtml(id, job, a.model, Date.now()) : undefined;
    },
    tasks: (push) => {
      if (!opened(id, `push-${push}`)) return undefined;
      const t = tasks.get(`${id} ${push}`);
      if (t === undefined) loadTasks(id, push);
      return typeof t === "string" ? raw(escapeHtml(`Couldn't load the jobs (${t}): reopen to try again.`)) : t ? pushTasksHtml(t) : undefined;
    },
  };
}

// An agent's conversation: read when its job line opens, then again while it runs and stays open.
function loadActivity(id: string, job: string): void {
  const key = `${id} ${job}`;
  if (!activities.has(key)) activities.set(key, null);
  oneAtATime(`a ${key}`, async () => {
    const r = await fetch(`${api(id)}/jobs/${encodeURIComponent(job)}/activity`, { headers: { Accept: "application/json" } });
    if (!r.ok) throw new Error(r.statusText);
    const text = await r.text();
    if (activities.get(key)?.text === text) return;
    activities.set(key, { text, model: JSON.parse(text) as ActivityModel });
    bump(id);
  });
}
setInterval(() => {
  if (document.visibilityState !== "visible") return;
  document.querySelectorAll<HTMLElement>("details[data-watch][data-live][open]").forEach((d) => {
    const request = d.closest<HTMLElement>("[data-request]")!.dataset.request!;
    loadActivity(request, d.dataset.fold!.slice("job-".length));
  });
}, 3000);

// A try push's jobs, once: its dry run doesn't change. Again after a failure, once its row opens again.
function loadTasks(id: string, push: string): void {
  const key = `${id} ${push}`;
  tasks.set(key, null);
  getJson<PushTasks>(`${api(id)}/pushes/${encodeURIComponent(push)}/tasks`).then(
    (t) => {
      tasks.set(key, t);
      bump(id);
    },
    (e: Error) => {
      tasks.set(key, e.message);
      bump(id);
    },
  );
}

// Events, from client.js (not on the feedback page)

const overviewPage = location.pathname !== "/feedback";

let changes: ReturnType<typeof setTimeout> | undefined;
document.addEventListener("factory:changed", () => {
  if (!overviewPage) return;
  // Changes come in bursts: the overview once a second at most.
  changes ??= setTimeout(() => {
    changes = undefined;
    oneAtATime("overview", fetchOverview);
  }, 1000);
});
document.addEventListener("factory:model", (e) => {
  const { request, version } = (e as CustomEvent<{ request: string; version: string }>).detail;
  if (models.has(request) && models.get(request)!.version !== version) fetchModel(request);
});
// After a reconnection: what was missed.
document.addEventListener("factory:resync", () => overviewPage && oneAtATime("overview", fetchOverview));
// You opened or closed a request or a fold: its contents are rendered, or not any more.
document.addEventListener("factory:opened", (e) => {
  const { request, fold } = (e as CustomEvent<{ request: string; fold?: string }>).detail;
  if (fold?.startsWith("push-")) {
    const t = tasks.get(`${request} ${fold.slice(5)}`);
    if (typeof t === "string") tasks.delete(`${request} ${fold.slice(5)}`);
  }
  schedule();
});

// The feedback page

async function showFeedback(): Promise<void> {
  const m = await getJson<FeedbackModel>(`/api/feedback${location.search}`);
  document.title = "Feedback · Fix factory";
  document.querySelector("header")!.innerHTML = feedbackHeader(m).value;
  document.getElementById("main")!.innerHTML = feedbackMain(m).value;
  document.getElementById("fb-copy")!.addEventListener("click", function (this: HTMLButtonElement) {
    const text = (document.getElementById("fb-markdown") as HTMLTextAreaElement).value;
    // Over plain http from another machine, the clipboard API isn't there: a textarea's selection.
    if (navigator.clipboard && window.isSecureContext) void navigator.clipboard.writeText(text);
    else {
      const a = document.body.appendChild(document.createElement("textarea"));
      a.value = text;
      a.select();
      document.execCommand("copy");
      a.remove();
    }
    this.textContent = "Copied";
    setTimeout(() => (this.textContent = "Copy as Markdown"), 1500);
  });
}

// After client.js ran (it keeps what's open).
document.addEventListener("DOMContentLoaded", () => {
  if (!overviewPage) {
    void showFeedback();
    return;
  }
  void fetchOverview().then(() => {
    // The bodies in sight come with the first paint, not after it.
    const first = Object.keys(overview!.requests).filter(wantsBody);
    return Promise.all(first.map((id) => getJson<{ version: string; model: RequestModel }>(`${api(id)}/model`).then((b) => models.set(id, { version: b.version, model: b.model })))).then(show);
  });
});
