// The page: the server sends data (docs/API.md), this renders it. The overview (GET /api/requests: the requests'
// summaries in order, the strip, what's on try) and the models of the requests whose body is in sight (active or
// opened); a fold's contents once it's open, with what it reads (a patch's or push's extras, an agent's conversation, a
// try push's jobs). When the server says something changed (/events, passed on by client.js), what changed is fetched
// again and rendered, and morphed in: only the parts whose rendering changed (parts.ts), what you opened, typed or
// scrolled staying as it is (morph.ts). client.js keeps what you opened (factoryOpened) and handles your clicks.
// A request's own page (/requests/<id>) shows that request alone, open: its model, and its updates only.
import { html, raw, type Html } from "./html.ts";
import { morph, morphChildren } from "./morph.ts";
import { collect, part, reuse, unmark } from "./parts.ts";
import { requestBox, requestBody, type RequestEnv } from "./request.ts";
import { headerHtml, mainHtml, stripHtml } from "./overview.ts";
import { needsExtras } from "./bodies.ts";
import { lazyBox } from "./controls.ts";
import { activityHtml } from "./activity.ts";
import { openTasksHtml } from "./tasks.ts";
import { feedbackHeader, feedbackMain } from "./feedback.ts";
import type { ViewEnv } from "./env.ts";
import { applyJsonDiff, type JsonEdit } from "./json-diff.ts";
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
    factoryGoTo: (target: Element) => void; // opens it and the folds it's in, and scrolls to it
  }
}

let overview: OverviewData | undefined; // not on a request's own page
// On a request's own page (/requests/<id>): that request, alone. Its model is all the page reads, and only its updates
// render anything.
const ownPath = /^\/requests\/([^/]+)$/.exec(location.pathname);
const own = ownPath ? decodeURIComponent(ownPath[1]) : undefined;
let ownProfilerOrigin = "";
const models = new Map<string, { version: string; model: RequestModel }>();
// What folds read when they open, by what they're read from (their contents don't change for that key).
const extras = new Map<string, PatchExtras | PushExtras | null>(); // null: on its way
const activities = new Map<string, { text: string; model: ActivityModel } | null>(); // by request + job
const tasks = new Map<string, PushTasks | string | null>(); // by request + push; a string: why it couldn't be read
// A request's box as last rendered, with its parts, and what it was rendered from.
// A part of it rendered on its own since (a fold opened, what it reads arrived) leaves it out of date: rendered again.
const boxes = new Map<string, { from: string; html: Html; parts: Map<string, string | null> }>();
let shownParts = new Map<string, string | null>(); // what the page shows, per part; null: out of date
// A closed fold's contents, by request and fold: rendered into its placeholder once it opens (or once what they read
// arrives), as the render that left it closed would have.
const lazies = new Map<string, () => Html>();

const opened = (request: string, fold?: string) => window.factoryOpened(request, fold);
const viewEnv = (): ViewEnv => ({ now: Date.now(), profilerOrigin: overview?.profilerOrigin ?? ownProfilerOrigin, baseUrl: location.origin });
const api = (id: string) => `/api/requests/${encodeURIComponent(id)}`;

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url, { headers: { Accept: "application/json" } });
  if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? r.statusText);
  return (await r.json()) as T;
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
    for (const [id, m] of models) if (o.requests[id] && o.requests[id].version !== m.version) changedModel(id);
    schedule();
  });
}

function fetchModel(id: string): void {
  oneAtATime(`m ${id}`, () =>
    getJson<{ version: string; profilerOrigin: string; model: RequestModel }>(`${api(id)}/model`).then((b) => {
      models.set(id, { version: b.version, model: b.model });
      if (id === own) ownProfilerOrigin = b.profilerOrigin;
      schedule();
    }),
  );
}

// A model that changed: fetched again if its body is on the page, else forgotten (fetched once it opens).
function changedModel(id: string): void {
  if (wantsBody(id)) fetchModel(id);
  else models.delete(id);
}

function summaryOf(id: string): RequestSummary {
  return models.get(id)?.model.summary ?? overview!.requests[id].summary;
}

// Whether a request's body is on the page: an opened one's, or one a link in the strip goes to (reveal).
const revealed = new Set<string>();
function wantsBody(id: string): boolean {
  return id === own || opened(id) || revealed.has(id);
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
  if (own !== undefined) return showOwn(own);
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
  morphMain(main, parts);
}

// A request's own page: a link to the others, and its box.
function showOwn(id: string): void {
  const m = models.get(id);
  if (!m) return;
  const header = document.querySelector("header")!;
  if (!header.firstElementChild) header.innerHTML = headerHtml(html`<a class="all-requests" href="/">All requests</a>`).value;
  document.title = `${m.model.summary.name} · Fix factory`;
  const { value, parts } = collect(() => box(id));
  morphMain(value, parts);
}

// The page's main part morphed into what's rendered, the parts that didn't change stubs.
function morphMain(main: Html, parts: Map<string, string | null>): void {
  const unchanged = (key: string, marked: string) => parts.get(key) === marked && shownParts.get(key) === marked;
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

// A request's box: rendered again only when what it shows changed (its model, whether it's open, something in it
// rendered alone since), its parts then compared one by one.
function box(id: string): Html {
  const s = summaryOf(id);
  const open = opened(id);
  const m = wantsBody(id) ? models.get(id) : undefined;
  if (wantsBody(id) && !m) fetchModel(id);
  const from = JSON.stringify([m?.version ?? overview!.requests[id].version, open, m !== undefined]);
  let b = boxes.get(id);
  if (b?.from !== from) {
    const r = collect(() => part(`req:${id}`, requestBox(s, m ? requestBody(m.model, requestEnv(id, m.model)) : undefined, viewEnv(), open)));
    boxes.set(id, (b = { from, html: r.value, parts: r.parts }));
  } else {
    // Its parts, as the render that made it collected them.
    reuse(b.parts);
  }
  return b.html;
}

// The folds you opened come open, the long diffs you showed whole shown: what a new element on the page comes as (morph
// leaves those already there as they are).
function withOpened(text: string, request?: string): string {
  // The request each fold is in: the last box started before it (request, in a part of one).
  const boxes = [...text.matchAll(/<details class="req[^"]*" id="req-[^"]*" data-view="req:([^"]*)"/g)].map((m) => ({ at: m.index, id: unescape(m[1]) }));
  const requestAt = (at: number) => boxes.findLast((b) => b.at < at)?.id ?? request;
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
      const arrived = (x: T) => {
        extras.set(key, x as PatchExtras | PushExtras);
        fillLoading(id);
      };
      getJson<T>(url).then(arrived, () => arrived(empty));
    }
    return empty;
  };
  const lazy = (fold: string, content: () => Html): Html => {
    if (!opened(id, fold)) {
      lazies.set(`${id} ${fold}`, () => lazy(fold, content));
      return lazyBox();
    }
    const outer = waiting;
    waiting = false;
    const h = content();
    const loading = waiting;
    waiting = outer;
    if (!loading) return h;
    lazies.set(`${id} ${fold}`, () => lazy(fold, content));
    return lazyBox(true);
  };
  return {
    ...viewEnv(),
    lazy,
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
      return a ? activityOf(id, job) : undefined;
    },
    tasks: (push) => (opened(id, `push-${push}`) ? openTasksHtml(tasks.get(`${id} ${push}`), () => loadTasks(id, push)) : undefined),
  };
}

function activityOf(id: string, job: string): Html {
  return activityHtml(id, job, activities.get(`${id} ${job}`)!.model, Date.now());
}

// Rendering a fold on its own

function requestElement(id: string): Element | null {
  return document.querySelector(`details.req[data-request="${CSS.escape(id)}"]`);
}

// The folds of a request with that name.
function foldsOf(id: string, fold: string): Element[] {
  return Array.from(requestElement(id)?.querySelectorAll(`details[data-fold="${CSS.escape(fold)}"]`) ?? []);
}

// A closed fold's placeholder (not one of a fold inside it), when it has one.
function placeholderOf(d: Element): Element | undefined {
  return Array.from(d.querySelectorAll(".lazy")).find((l) => l.parentElement!.closest("details[data-fold]") === d);
}

// html, with its parts, put on the page by put; what it's in then out of date (rendered again on the next render).
function shown(id: string, at: Element, h: () => Html, put: (text: string) => void): void {
  const r = collect(h);
  put(withOpened(unmark(r.value.value, () => false), id));
  for (const [k, v] of r.parts) shownParts.set(k, v);
  for (let p = at.parentElement?.closest("[data-view]"); p; p = p.parentElement?.closest("[data-view]")) shownParts.set(p.getAttribute("data-view")!, null);
  const b = boxes.get(id);
  if (b) b.from = "";
  document.dispatchEvent(new CustomEvent("factory:morphed"));
}

// An open fold's placeholder filled with its contents. False when it has none.
function fill(id: string, d: Element): boolean {
  const placeholder = placeholderOf(d);
  const render = lazies.get(`${id} ${(d as HTMLElement).dataset.fold}`);
  if (!placeholder || !render || !(d as HTMLDetailsElement).open) return false;
  shown(id, placeholder, render, (text) => placeholder.replaceWith(fragment(text)));
  return true;
}

function outOfDate(id: string): void {
  const b = boxes.get(id);
  if (b) b.from = "";
  schedule();
}

// What open folds wait for arrived: those still loading rendered.
function fillLoading(id: string): void {
  const loading = Array.from(requestElement(id)?.querySelectorAll(".lazy[data-loading]") ?? []);
  for (const l of loading) if (l.isConnected) fill(id, l.parentElement!.closest("details[data-fold]")!);
  if (!loading.length) outOfDate(id);
}

// An agent's conversation, in its open job lines.
function showActivity(id: string, job: string): void {
  for (const d of foldsOf(id, `job-${job}`)) {
    const live = d.querySelector(":scope > .activity");
    if (live && (d as HTMLDetailsElement).open) shown(id, live, () => html`<div class="activity">${activityOf(id, job)}</div>`, (text) => morph(live, fragment(text).firstElementChild!, keep));
  }
}

// A try push's jobs, in its open rows.
function showTasks(id: string, push: string): void {
  for (const d of foldsOf(id, `push-${push}`)) {
    const live = d.querySelector(".ptasks");
    if (live && (d as HTMLDetailsElement).open) shown(id, live, () => html`<div class="ptasks">${openTasksHtml(tasks.get(`${id} ${push}`), () => undefined)}</div>`, (text) => morph(live, fragment(text).firstElementChild!, keep));
  }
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
    showActivity(id, job);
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
      showTasks(id, push);
    },
    (e: Error) => {
      tasks.set(key, e.message);
      showTasks(id, push);
    },
  );
}

// Events, from client.js (not on the feedback page)

const overviewPage = location.pathname !== "/feedback";

let changes: { again: boolean } | undefined;
document.addEventListener("factory:changed", () => {
  if (!overviewPage || own !== undefined) return;
  // Changes come in bursts: the overview at once, then once a second at most.
  if (changes) {
    changes.again = true;
    return;
  }
  const tick = () => {
    changes = { again: false };
    oneAtATime("overview", fetchOverview);
    setTimeout(() => (changes!.again ? tick() : (changes = undefined)), 1000);
  };
  tick();
});
// A model's new version, with what changed since the one before (from): applied to the model held at that version, and
// to the request's line in the overview; fetched again when the page holds another.
document.addEventListener("factory:model", (e) => {
  const { request, version, from, diff } = (e as CustomEvent<{ request: string; version: string; from?: string; diff?: JsonEdit[] }>).detail;
  const line = overview?.requests[request];
  if (line && line.version !== version && line.version === from && diff) {
    line.summary = applyJsonDiff(line.summary, diff.filter(([path]) => path[0] === "summary").map(([path, ...v]) => [path.slice(1), ...v] as JsonEdit));
    line.version = version;
    schedule();
  }
  const m = models.get(request);
  if (!m || m.version === version) return;
  if (m.version === from && diff) {
    m.model = applyJsonDiff(m.model, diff);
    m.version = version;
    schedule();
  } else changedModel(request);
});
// After a reconnection: what was missed.
document.addEventListener("factory:resync", () => {
  if (own !== undefined) fetchModel(own);
  else if (overviewPage) oneAtATime("overview", fetchOverview);
});
// You opened or closed a request or a fold. A request opened gets its body; a fold opened its contents, and the
// conversation or the try jobs it shows, rendered on their own. What you close stays as it is (out of sight).
document.addEventListener("factory:opened", (e) => {
  const { request, fold } = (e as CustomEvent<{ request: string; fold?: string }>).detail;
  if (fold === undefined) {
    if (opened(request) && requestElement(request)?.querySelector(":scope > .rbody[data-lazy]")) schedule();
    return;
  }
  if (!opened(request, fold)) return;
  for (const d of foldsOf(request, fold)) fill(request, d);
  if (fold.startsWith("job-")) {
    const job = fold.slice(4);
    if (activities.get(`${request} ${job}`)) showActivity(request, job);
    else loadActivity(request, job);
  } else if (fold.startsWith("push-") && foldsOf(request, fold).some((d) => d.querySelector(".ptasks"))) {
    const push = fold.slice(5);
    const t = tasks.get(`${request} ${push}`);
    if (t === undefined || typeof t === "string") loadTasks(request, push);
    else if (t) showTasks(request, push);
  }
});

// A link of the strip to a row of a request whose body isn't on the page: its body rendered first (client.js then
// opens the folds it's in and scrolls to it).
document.addEventListener(
  "click",
  (event) => {
    const a = (event.target as Element).closest?.<HTMLAnchorElement>('header a[href^="#"]');
    const target = a && decodeURIComponent(a.hash.slice(1));
    if (!target || !overview || document.getElementById(target)) return;
    const s = overview.strip;
    const line = [...s.agents, ...s.builds, ...s.counted.landable, ...s.counted.working].find((l) => l.target === target);
    if (!line) return;
    revealed.add(line.in);
    const m = models.get(line.in);
    if (m) {
      show();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    void getJson<{ version: string; model: RequestModel }>(`${api(line.in)}/model`).then((b) => {
      models.set(line.in, { version: b.version, model: b.model });
      show();
      a.click();
    });
  },
  true,
);

// A link to a request (/requests/<id>, from another request's or the overview's) whose box is on the page: that request
// opened, its body rendered, and scrolled to (to the row its hash names, if any), rather than its own page loaded. A
// click meant for a new tab or window goes as it is.
document.addEventListener("click", (event) => {
  const a = (event.target as Element).closest?.<HTMLAnchorElement>("a[href^='/requests/']");
  if (!a || a.target || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const m = /^\/requests\/([^/]+)$/.exec(a.pathname);
  const id = m && decodeURIComponent(m[1]);
  if (!id || !requestElement(id)) return;
  event.preventDefault();
  const go = () => {
    const at = a.hash.length > 1 ? document.getElementById(decodeURIComponent(a.hash.slice(1))) : null;
    window.factoryGoTo(at ?? requestElement(id)!);
  };
  revealed.add(id);
  if (models.has(id)) {
    show();
    go();
    return;
  }
  void getJson<{ version: string; model: RequestModel }>(`${api(id)}/model`).then((b) => {
    models.set(id, { version: b.version, model: b.model });
    show();
    go();
  });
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
  if (own !== undefined) {
    fetchModel(own);
    return;
  }
  void fetchOverview().then(() => {
    // The bodies in sight come with the first paint, not after it.
    const first = Object.keys(overview!.requests).filter(wantsBody);
    return Promise.all(first.map((id) => getJson<{ version: string; model: RequestModel }>(`${api(id)}/model`).then((b) => models.set(id, { version: b.version, model: b.model })))).then(show);
  });
});
