// A request's model: what the page shows of it, as data. Its version changes when (and only when) it changes.
import { createHash } from "node:crypto";
import { renderScope } from "../../server/pages/common.ts";
import type { RequestState } from "../../types.ts";
import type { ModelEnv } from "./env.ts";
import { buildSummary, type RequestSummary } from "./summary.ts";
import { buildTestPlans, liveStacks, type TestPlans } from "./test-plans.ts";
import { buildRows, type Rows } from "./rows.ts";
import { buildSections, type Sections } from "./sections.ts";
import { buildBodies, type Bodies } from "./bodies.ts";
import { buildPushes, buildPushRows, Indexes, pushList, type PushBody, type PushList, type PushRow } from "./pushes.ts";

export interface RequestModel {
  id: string;
  summary: RequestSummary;
  testPlans: TestPlans[]; // of its stacks with some
  rows: Rows; // its items' and patches' icons and state lines
  bodies: Bodies; // what their rows show once opened
  pushes: Record<string, PushBody>; // what each try push's row shows once opened
  pushRows: Record<string, PushRow>; // each try push's line
  pushList: PushList; // their order
  sections: Sections; // its body: its sections, each row's line
}

export function buildRequestModel(r: RequestState, env: ModelEnv): RequestModel {
  const ix = new Indexes(r);
  return renderScope(() => ({
    id: r.id,
    summary: buildSummary(r, env),
    testPlans: liveStacks(r).flatMap((s) => buildTestPlans(r, s, env) ?? []),
    rows: buildRows(r, env),
    bodies: buildBodies(r, env),
    pushes: buildPushes(r, env, ix),
    pushRows: buildPushRows(r, env, ix),
    pushList: pushList(r),
    sections: buildSections(r, env),
  }));
}

export function modelVersion(model: unknown): string {
  return createHash("sha1").update(JSON.stringify(model)).digest("hex").slice(0, 12);
}
