// For tests: a request, the overview or an agent's conversation rendered as the page renders them, from their models
// (page.ts does the same in the browser, from the server's JSON).
import type { JobView, PatchView, PushView, RequestState } from "../types.ts";
import { html, raw, type Html } from "./html/html.ts";
import type { ModelEnv } from "./model/env.ts";
import type { ViewEnv } from "./html/env.ts";
import { buildRequestModel } from "./model/request.ts";
import { renderScope, scoped, sectionOf } from "./model/common.ts";
import { requestBox, requestBody, type RequestEnv } from "./html/request.ts";
import { lazyBox } from "./html/controls.ts";
import { needsExtras } from "./html/bodies.ts";
import { patchExtras } from "./model/bodies.ts";
import { pushExtras } from "./model/pushes.ts";
import { overviewOrder } from "./model/summary.ts";
import { buildStrip, onTry } from "./model/overview.ts";
import { headerHtml, mainHtml, onTryHtml, PHAB_SYMBOL, stripHtml } from "./html/overview.ts";
import { buildActivity, type Activity } from "./model/activity.ts";
import { activityHtml } from "./html/activity.ts";
import { approveOf } from "./model/pushes.ts";
import { approveForm } from "./html/push-rows.ts";

export interface TestEnv extends ModelEnv, ViewEnv {
  open?: string[]; // the requests opened
  // Per request, the folds opened: the others' contents aren't rendered. Absent: every fold's are.
  openFolds?: Map<string, Set<string>>;
  interdiff?: (p: PatchView) => string | undefined; // a patch's interdiffFile
  commitDiff?: (sha: string) => string | undefined;
}

// Its box; its body when opened or active. Without the keys of its parts (data-view), which tests don't name.
export function renderRequest(r: RequestState, env: TestEnv, open = env.open?.includes(r.id) ?? false): Html {
  return renderScope(() => {
    const m = scoped(r, "model", () => buildRequestModel(r, env));
    const folds = env.openFolds?.get(r.id);
    const shown = (fold: string) => !env.openFolds || (folds?.has(fold) ?? false);
    const renv: RequestEnv = {
      ...env,
      lazy: (fold, content) => (shown(fold) ? content() : lazyBox()),
      folded: (fold) => folds?.has(fold) ?? false,
      extras: {
        patch: (p) => {
          const b = m.bodies.patches[p];
          return needsExtras(b) ? patchExtras(r, b, env.readData ?? (() => undefined), () => env.interdiff?.(r.patches[p])) : {};
        },
        push: (p) => pushExtras(r, m.pushes[p], env),
      },
    };
    const body = open || sectionOf(r) === "active" ? opened(requestBody(m, renv), folds) : undefined;
    return raw(requestBox(m.summary, body, env, open).value.replace(/ data-view="[^"]*"/g, ""));
  });
}

// The folds opened come open, as page.ts renders them.
function opened(body: Html, folds: Set<string> | undefined): Html {
  if (!folds?.size) return body;
  return raw(
    body.value
      .replace(/<details\b[^>]*\bdata-fold="([^"]*)"[^>]*>/g, (tag, fold: string) => (folds.has(fold) && !/\sopen[\s>]/.test(tag) ? `${tag.slice(0, -1)} open>` : tag))
      .replace(/<div class="clip" data-fold="([^"]*)">/g, (tag, fold: string) => (folds.has(fold) ? `<div class="clip shown" data-fold="${fold}">` : tag)),
  );
}

export function renderStrip(requests: RequestState[], env: TestEnv): Html {
  return raw(stripHtml(buildStrip(requests, env), env).value.replace(/ data-view="[^"]*"/g, ""));
}

// What's on try now; null when nothing is.
export function renderRecentPushes(requests: RequestState[], landoUrl?: (job: JobView) => string | undefined): Html | null {
  const list = onTry(requests, landoUrl);
  return list.length ? onTryHtml(list) : null;
}

// The page as it is once page.ts rendered it.
export function renderOverview(requests: RequestState[], env: TestEnv): string {
  const summaries = Object.fromEntries(requests.map((r) => [r.id, renderScope(() => scoped(r, "model", () => buildRequestModel(r, env)).summary)]));
  const byId = new Map(requests.map((r) => [r.id, r]));
  const open = (id: string) => env.open?.includes(id) ?? false;
  return html`${PHAB_SYMBOL}<header>${headerHtml(renderStrip(requests, env))}</header><main id="main">${mainHtml(overviewOrder(requests), summaries, onTry(requests, env.landoUrl), env, (id) => renderRequest(byId.get(id)!, env, open(id)), open)}</main>`.value.replace(/ data-view="[^"]*"/g, "");
}

export function renderActivity(request: string, job: JobView, a: Activity | undefined, env: ViewEnv): Html {
  return activityHtml(request, job.job, buildActivity(job, a), env.now);
}

export function approvePushControls(r: RequestState, pushes: PushView[], back: string): Html {
  return approveForm(r.id, approveOf(r, pushes), back);
}
