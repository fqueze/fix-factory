import type { PlanningPass } from "../../state/planning-pass.ts";
import type { Fingerprint } from "../../state/approval.ts";
import type { JobView } from "../../types.ts";

// What models read besides a request's folded state: the factory's own facts (what runs, its limits, its disk) and the
// reader of files and git (the server's, cached; a test's, made up). The server's RenderContext is one.
export interface ModelEnv {
  maxAgents?: number;
  runningAgents?: number;
  maxWorktrees?: number;
  runningBuilds?: number;
  freeDiskGB?: number;
  planning?: PlanningPass;
  fingerprint?: Fingerprint; // a patch you approved and that was rebased since is still approved
  sessionCost?: (job: JobView) => number | undefined; // a running agent's cost so far
  readData?: (rel: string) => string | undefined; // a file of stateDir
  commitTitle?: (sha: string) => string | undefined;
}
