// A request's model: what the page shows of it, as data. Its version changes when (and only when) it changes.
import { createHash } from "node:crypto";
import { renderScope } from "../../server/pages/common.ts";
import type { RequestState } from "../../types.ts";
import type { ModelEnv } from "./env.ts";
import { buildSummary, type RequestSummary } from "./summary.ts";

export interface RequestModel {
  id: string;
  summary: RequestSummary;
}

export function buildRequestModel(r: RequestState, env: ModelEnv): RequestModel {
  return renderScope(() => ({ id: r.id, summary: buildSummary(r, env) }));
}

export function modelVersion(model: unknown): string {
  return createHash("sha1").update(JSON.stringify(model)).digest("hex").slice(0, 12);
}
