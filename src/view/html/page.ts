// The page's parts rendered from models: when the server says a request's model changed (its version, on /events,
// passed on by client.js), the page fetches it, renders the parts it shows, and morphs those that changed. What isn't
// migrated yet is client.js's: it morphs the server's fragments around these parts, leaving them as they are.
import type { Html } from "./html.ts";
import { morph, morphChildren } from "./morph.ts";
import { summaryParts } from "./summary.ts";
import { testPlansPanel } from "./test-plans.ts";
import { rowParts } from "./rows.ts";
import type { ViewEnv } from "./env.ts";
import { rowFold, needsExtras } from "./bodies.ts";
import { lazyBox } from "./controls.ts";
import type { RequestModel } from "../model/request.ts";
import { needsPushExtras } from "./pushes.ts";
import type { PatchExtras } from "../model/bodies.ts";
import type { PushExtras } from "../model/pushes.ts";

// A request's parts, by key (their data-view attribute).
export function requestParts(model: RequestModel, env: ViewEnv): Record<string, Html> {
  return { ...summaryParts(model.summary, env), ...Object.fromEntries(model.testPlans.map((m) => [`tp:${m.request}:${m.stack}`, testPlansPanel(m, { ...env, lazy: (f, content) => content() })])), ...rowParts(model.id, model.rows, env.now) };
}

const versions = new Map<string, string>(); // per request, the version of the model its parts show
const models = new Map<string, { model: RequestModel; profilerOrigin: string }>(); // per request, its latest model
const shown = new WeakMap<Element, string>(); // per part on the page, what it was rendered as
const fetching = new Map<string, string | undefined>(); // per request being fetched: the version asked for since

async function fetchModel(id: string): Promise<{ version: string; profilerOrigin: string; model: RequestModel } | undefined> {
  const r = await fetch(`/api/requests/${encodeURIComponent(id)}/model`, { headers: { Accept: "application/json" } });
  if (!r.ok) return undefined;
  const body = (await r.json()) as { version: string; profilerOrigin: string; model: RequestModel };
  models.set(id, body);
  return body;
}

async function update(id: string, version?: string): Promise<void> {
  if (version !== undefined && versions.get(id) === version) return;
  if (fetching.has(id)) {
    fetching.set(id, version ?? "");
    return;
  }
  fetching.set(id, undefined);
  try {
    const body = await fetchModel(id);
    if (body) {
      versions.set(id, body.version);
      show(id, requestParts(body.model, { now: Date.now(), profilerOrigin: body.profilerOrigin, baseUrl: location.origin }));
    }
  } finally {
    const again = fetching.get(id);
    fetching.delete(id);
    if (again !== undefined) void update(id, again || undefined);
  }
}

function show(id: string, parts: Record<string, Html>): void {
  let holes = false;
  // One pass over the page: a request has hundreds of parts.
  const onPage = new Map<string, Element>();
  for (const el of Array.from(document.querySelectorAll("[data-view]"))) if (!onPage.has(el.getAttribute("data-view")!)) onPage.set(el.getAttribute("data-view")!, el);
  for (const [key, h] of Object.entries(parts)) {
    const live = onPage.get(key);
    // Not on the page (a request's body not loaded), or as it was.
    if (!live || shown.get(live) === h.value) continue;
    const t = document.createElement("template");
    t.innerHTML = h.value;
    morph(live, t.content.firstElementChild!, (el) => el.hasAttribute("data-legacy"));
    shown.set(live, h.value);
    holes ||= live.querySelector("[data-legacy]:empty") !== null;
    live.dispatchEvent(new CustomEvent("factory:morphed", { bubbles: true }));
  }
  // Parts the server renders still, new in a part: they come with its fragment.
  if (holes) (window as unknown as { factoryRefresh?: (id: string) => void }).factoryRefresh?.(id);
}

// A row's fold, as it opens: rendered from its request's model (fetched first, if the page has none yet), with what a
// patch's or push's fold reads when it has some. Undefined: a fold the server renders.
const ROW_FOLD = /^(?:(?:item|patch|fix|jobs|push)-|jobs$|finished-rest$|declined-pushes$)/;
const extras = new Map<string, Promise<unknown>>(); // by what they're read from: they don't change
function extrasOf<T>(key: string, url: string): Promise<T> {
  if (!extras.has(key)) extras.set(key, fetch(url).then((r) => (r.ok ? r.json() : undefined)));
  return extras.get(key) as Promise<T>;
}
async function fold(src: string): Promise<string | undefined> {
  const m = /^\/fragments\/requests\/([^/]+)\/folds\/([^/?]+)$/.exec(src);
  if (!m || !ROW_FOLD.test(decodeURIComponent(m[2]))) return undefined;
  const [id, name] = [decodeURIComponent(m[1]), decodeURIComponent(m[2])];
  const got = models.get(id) ?? (await fetchModel(id));
  if (!got) return undefined;
  const { bodies, pushes, pushList } = got.model;
  const opened = (window as unknown as { factoryOpened: (request: string, fold: string) => boolean }).factoryOpened;
  const api = `/api/requests/${encodeURIComponent(id)}`;
  const patches: Record<string, PatchExtras> = {};
  for (const p of name.match(/^(?:patch-([^/]+)|fix-[^/]+\/(.+))$/)?.slice(1) ?? []) {
    const b = p === undefined ? undefined : bodies.patches[p];
    if (b && needsExtras(b)) patches[p!] = (await extrasOf<PatchExtras>(`${id} ${p} ${b.review?.interdiff} ${b.approved?.job} ${b.findings?.job}`, `${api}/patches/${encodeURIComponent(p!)}/extras`)) ?? {};
  }
  // A push's, or those of the pushes in these folds that come open.
  const listed = name === "finished-rest" ? pushList.finished : name === "declined-pushes" ? pushList.declined : [];
  const read: Record<string, PushExtras> = {};
  for (const p of name.startsWith("push-") ? [name.slice(5)] : listed.filter((x) => opened(id, `push-${x}`))) {
    const push = pushes[p];
    if (push && needsPushExtras(push)) read[p] = (await extrasOf<PushExtras>(`${id} ${push.id} ${push.shows} ${JSON.stringify(push.since)}`, `${api}/pushes/${encodeURIComponent(push.id)}/extras`)) ?? { diffs: {} };
  }
  const env = { now: Date.now(), profilerOrigin: got.profilerOrigin, baseUrl: location.origin, lazy: (f: string, content: () => Html) => (opened(id, f) ? content() : lazyBox(id, f)) };
  return rowFold(id, got.model, name, env, { patch: (p) => patches[p] ?? {}, push: (p) => read[p] ?? { diffs: {} } })?.value;
}

document.addEventListener("factory:model", (e) => {
  const { request, version } = (e as CustomEvent<{ request: string; version: string }>).detail;
  void update(request, version);
});
// After a reconnection: what was missed.
document.addEventListener("factory:resync", () => {
  versions.clear();
  document.querySelectorAll<HTMLElement>("details.req[data-request]").forEach((d) => void update(d.dataset.request!));
});

// For client.js: its fragments morph in around the parts models render, but for the parts of these the server still
// renders (data-legacy).
const legacy = (live: Element, fresh: Element): boolean => {
  if (!live.hasAttribute("data-view")) return false;
  for (const hole of Array.from(fresh.querySelectorAll("[data-legacy]"))) {
    const there = live.querySelector(`[data-legacy="${CSS.escape(hole.getAttribute("data-legacy")!)}"]`);
    if (there) morphChildren(there, hole, legacy);
  }
  return true;
};
(window as unknown as { factoryView: object }).factoryView = {
  fold,
  morph: (live: Element, fresh: Element) => morph(live, fresh, legacy),
  morphChildren: (live: ParentNode & Node, fresh: ParentNode & Node) => morphChildren(live, fresh, legacy),
};
