// The page's parts rendered from models: when the server says a request's model changed (its version, on /events,
// passed on by client.js), the page fetches it, renders the parts it shows, and morphs those that changed. What isn't
// migrated yet is client.js's: it morphs the server's fragments around these parts, leaving them as they are.
import type { Html } from "./html.ts";
import { morph, morphChildren } from "./morph.ts";
import { summaryParts } from "./summary.ts";
import { testPlansPanel } from "./test-plans.ts";
import { rowParts } from "./rows.ts";
import type { ViewEnv } from "./env.ts";
import type { RequestModel } from "../model/request.ts";

// A request's parts, by key (their data-view attribute).
export function requestParts(model: RequestModel, env: ViewEnv): Record<string, Html> {
  return { ...summaryParts(model.summary, env), ...Object.fromEntries(model.testPlans.map((m) => [`tp:${m.request}:${m.stack}`, testPlansPanel(m)])), ...rowParts(model.id, model.rows, env.now) };
}

const versions = new Map<string, string>(); // per request, the version of the model its parts show
const shown = new WeakMap<Element, string>(); // per part on the page, what it was rendered as
const fetching = new Map<string, string | undefined>(); // per request being fetched: the version asked for since

async function update(id: string, version?: string): Promise<void> {
  if (version !== undefined && versions.get(id) === version) return;
  if (fetching.has(id)) {
    fetching.set(id, version ?? "");
    return;
  }
  fetching.set(id, undefined);
  try {
    const r = await fetch(`/api/requests/${encodeURIComponent(id)}/model`, { headers: { Accept: "application/json" } });
    if (r.ok) {
      const body = (await r.json()) as { version: string; profilerOrigin: string; model: RequestModel };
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
  morph: (live: Element, fresh: Element) => morph(live, fresh, legacy),
  morphChildren: (live: ParentNode & Node, fresh: ParentNode & Node) => morphChildren(live, fresh, legacy),
};
