import type { PlanningPass } from "../../state/planning-pass.ts";
import type { Fingerprint } from "../../state/approval.ts";
import type { JobView, PatchView, PushView, RequestId, RequestState } from "../../types.ts";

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
  pushCommits?: (r: RequestState, p: PushView) => string[] | undefined; // the commits a push carried, from its dry run
  landoUrl?: (job: JobView) => string | undefined; // Treeherder by landoCommitID, once Lando took a push
  testElsewhere?: (test: string, request: RequestId) => RequestState | undefined; // another open request with a work item for that test
  bugzillaEmail?: string; // bugs to file are assigned to you
  mozPhab?: string; // the moz-phab the commands you copy run (config mozPhabCommand)
  // For the commands that fork an author's session into a terminal of yours, in a worktree of yours.
  terminal?: { firefoxRepo: string; worktreesDir: string; baseRef: string; claude: string };
  diffStat?: (p: PatchView) => { added: number; removed: number } | undefined; // the lines its commit adds and removes
  worktrees?: string[]; // the directories of worktreesDir: the factory's are named after their request
  maxBuilds?: number;
}
