// The test plans of a stack's patches, for the panel that reviews them and sets them on their revisions together.
import { isDropped, isLanded, itemOf, jobsOf, stackPatches } from "../../server/pages/common.ts";
import type { PatchView, RequestState, StackView } from "../../types.ts";
import type { ModelEnv } from "./env.ts";
import { jobLine, type JobLine } from "./bodies.ts";

export interface TestPlanEntry {
  patch: string;
  revision?: number;
  title: string;
  text?: string; // its latest version; none while its first is being written
  sent?: { revision: number; t: string; text: string }; // what its revision has
  revisable: boolean; // its agent wrote it, and can revise it
  setting: boolean; // being set on its revision
  writing?: string; // the job of the agent writing or revising it
  job?: JobLine; // its line
  waits?: string; // why it can't be sent now (its revision has it, it's being set…); none: to send
  tests: string[]; // its item's, linked in its text
}

export interface TestPlans {
  request: string;
  stack: string;
  entries: TestPlanEntry[]; // the stack's top patch first
}

export function settingTestPlan(r: RequestState, p: PatchView): boolean {
  return jobsOf(r).patch(p.id).some((j) => j.purpose?.key.startsWith(`set-test-plan:${p.id}:`) && j.endedAt === undefined);
}

export function buildTestPlans(r: RequestState, s: StackView, env: ModelEnv = {}): TestPlans | undefined {
  const patches = livePatches(r, s);
  const writing = (p: PatchView) => jobsOf(r).patch(p.id).findLast((j) => j.purpose?.what === "test-plan" && j.endedAt === undefined);
  const shown = patches.filter((p) => !isDropped(r, p) && (p.testPlan ?? p.testPlanSent?.text ?? writing(p)) !== undefined).reverse();
  if (!shown.length) return undefined;
  return {
    request: r.id,
    stack: s.id,
    entries: shown.map((p) => {
      const text = p.testPlan ?? p.testPlanSent?.text;
      const sent = p.testPlanSent;
      const job = writing(p);
      const setting = settingTestPlan(r, p);
      const waits = text === undefined ? "Being written" : p.revision === undefined ? "Not on Phabricator yet" : setting ? `Being set on D${p.revision}` : sent?.text === text ? `D${p.revision} has it` : job ? "Being revised" : undefined;
      return {
        patch: p.id,
        ...(p.revision === undefined ? {} : { revision: p.revision }),
        title: p.title,
        ...(text === undefined ? {} : { text }),
        ...(sent ? { sent: { revision: sent.revision, t: sent.t, text: sent.text } } : {}),
        revisable: p.testPlan !== undefined,
        setting,
        ...(job ? { writing: job.job, job: jobLine(r, job, env) } : {}),
        ...(waits === undefined ? {} : { waits }),
        tests: itemOf(r, p)?.group.tests ?? [],
      };
    }),
  };
}

// A landed patch leaves its stack, for the Landed section; a stack with nothing left isn't shown.
export function livePatches(r: RequestState, s: StackView): PatchView[] {
  return stackPatches(r, s).filter((p) => !isLanded(r, p));
}

export function liveStacks(r: RequestState): StackView[] {
  return Object.values(r.stacks).filter((s) => livePatches(r, s).length > 0);
}
