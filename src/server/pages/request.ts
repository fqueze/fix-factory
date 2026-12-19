// A request's box as the server renders it for the first paint and its fragments: its model (src/view/model/), rendered
// by the page's own renderers (src/view/html/request.ts), its closed folds placeholders client.js fills.
import { requestSummary } from "../../view/model/summary.ts";
export { requestSummary };
import { escapeHtml, raw, type Html } from "../html.ts";
import { buildRequestModel, type RequestModel } from "../../view/model/request.ts";
import { requestBox, requestBody, type RequestEnv } from "../../view/html/request.ts";
import { patchExtras } from "../../view/model/bodies.ts";
import { needsExtras } from "../../view/html/bodies.ts";
import { pushExtras } from "../../view/model/pushes.ts";
import { lineDiff } from "../../view/html/test-plans.ts";
export { lineDiff };
import { diff } from "../../view/html/diff.ts";
export { diff };
export { configTable, parseConfig } from "../../view/html/failure.ts";
export { nextPushLine, notStackedHead } from "../../view/model/sections.ts";
import type { RequestState } from "../../types.ts";
import { foldContent, renderScope, scoped, sectionOf, type RenderContext } from "./common.ts";

// One line per request; the body only when expanded (or active), so the overview stays small.
export function renderRequest(r: RequestState, ctx: RenderContext, open = ctx.open?.includes(r.id) ?? false): Html {
  return renderScope(() => {
    const m = modelOf(r, ctx);
    const env = envOf(r, m, ctx);
    const body = open || sectionOf(r) === "active" ? reopen(requestBody(m, env), ctx.openFolds?.get(r.id)) : undefined;
    return requestBox(m.summary, body, env, open);
  });
}

export function renderRequestBody(r: RequestState, ctx: RenderContext): Html {
  return renderScope(() => {
    const m = modelOf(r, ctx);
    return requestBody(m, envOf(r, m, ctx));
  });
}

function modelOf(r: RequestState, ctx: RenderContext): RequestModel {
  return scoped(r, "model", () => buildRequestModel(r, ctx));
}

function envOf(r: RequestState, m: RequestModel, ctx: RenderContext): RequestEnv {
  const folds = ctx.openFolds?.get(r.id);
  return {
    ...ctx,
    lazy: (fold, content) => foldContent(r, ctx, fold, content),
    activity: (job) => (ctx.activity && folds?.has(`job-${job}`) ? ctx.activity(r.id, r.jobs[job]) : undefined),
    folded: (fold) => folds?.has(fold) ?? false,
    extras: {
      patch: (p) => {
        const b = m.bodies.patches[p];
        return needsExtras(b) ? patchExtras(r, b, ctx.readData ?? (() => undefined), () => ctx.interdiff?.(r.patches[p])) : {};
      },
      push: (p) => scoped(r, `push extras ${p}`, () => pushExtras(r, m.pushes[p], ctx)),
    },
  };
}

// The folds you had open come open, as client.js would reopen them: a reload doesn't flash them collapsed.
function reopen(body: Html, folds: Set<string> | undefined): Html {
  if (!folds?.size) return body;
  const escaped = new Set([...folds].map(escapeHtml));
  return raw(
    body.value
      .replace(/<details\b[^>]*\bdata-fold="([^"]*)"[^>]*>/g, (tag, fold: string) => (escaped.has(fold) && !/\sopen[\s>]/.test(tag) ? `${tag.slice(0, -1)} open>` : tag))
      // A long diff you showed whole (diff).
      .replace(/<div class="clip" data-fold="([^"]*)">/g, (tag, fold: string) => (escaped.has(fold) ? `<div class="clip shown" data-fold="${fold}">` : tag)),
  );
}
