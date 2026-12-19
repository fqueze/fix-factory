// What a try push's row shows once opened: its purpose, what changed in the stack since its previous push and that
// push's regressions, what it showed (each test that failed, under what the factory did with it), its command. The
// diffs of what changed are read when it opens (pushExtras: GET /api/requests/<id>/pushes/<push>/extras).
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { groupLabel, jobsOf, patchTitle, plural, pushName, pushStatus, pushUrl, regressionStatus, requestName } from "../../server/pages/common.ts";
import { SUBMIT_HOLD_MS, TERMINAL } from "../../orchestrator/next.ts";
import { shortHash } from "../../orchestrator/plan.ts";
import { outOfLatestFix } from "../../state/patch-ids.ts";
import type { ItemId, ItemView, JobView, PatchId, PushView, Regression, RequestState } from "../../types.ts";
import type { ModelEnv } from "./env.ts";
import { itemStatus, type ItemStatus } from "./progress.ts";
import { closedTip } from "./rows.ts";

// A piece of a sentence about a test or a fix: text, a link (to a row of the page, another request), what's being
// done now, an item's state (linked to its row), the button leaving a failure as a follow-up.
export type Seg =
  | { t: "text"; text: string }
  | { t: "a"; href: string; text: string }
  | { t: "working"; text: string }
  | { t: "state"; status: ItemStatus; href?: string }
  | { t: "follow-up"; push: string; patch: PatchId };

export type DecisionBucket = "worked" | "ignored" | "unclear";

export interface ShownTest {
  test: string; // as shown: relative to the request's folder, or a job's name
  path?: string;
  configs: string[];
  jobs?: number;
  passed?: number;
  failures: string[];
  intermittent: boolean;
  evidence?: string; // triage's
  bucket: DecisionBucket;
  key: string; // tests with the same key were decided alike: one heading
  head: Seg[];
  why?: Seg[]; // what its heading doesn't say: its work item's state, its author's reason for closing it
}

export interface PushBody {
  id: string;
  waiting: boolean; // for your approval
  purpose?: string; // its goal, said while it waited for you, in sight once decided
  since?: Since;
  shows?: string; // a hash of what it showed (its extras' analysis): heavy, read when it opens
  tasks: boolean; // its jobs come from its tasks endpoint; otherwise its command is all there is
  command: string[];
  revise?: string; // its box to tell its planner what to change, with what you said declining it
}

// What it's judged by: the regressions of the push it follows, and what changed in the stack since.
export interface Since {
  push: string; // its name
  regressions?: { status: NonNullable<Regression["status"]>; failure: string; how: string; causedBy?: Seg[]; fixedBy?: Seg[]; next?: Seg[]; tell?: { item: ItemId; text: string } }[];
  changes?: {
    prev?: { url: string; text: string }; // that push on Treeherder
    list: { patch: PatchId; status: "new" | "changed"; title: string; said?: string; diff?: true }[]; // diff: in its extras
    removed: string[];
  };
}

// What it showed: each test that failed, under what the factory did with it, and the fixes that held.
export interface Analysis {
  tests: ShownTest[];
  held: { tests: string; fixes: Seg[] }[];
  running: boolean;
}

export interface PushExtras {
  diffs: Record<PatchId, string>; // each changed patch's interdiff, a new one's diff
  analysis?: Analysis;
}

export const DISCARDED = "discarded";

// ix: lookups shared with buildPushRows (what each push showed is worked out once).
export function buildPushes(r: RequestState, env: ModelEnv, ix = new Indexes(r)): Record<string, PushBody> {
  return Object.fromEntries(Object.values(r.pushes).map((p) => [p.id, pushBody(r, p, env, ix)]));
}

// Planned, and its approval is still asked.
export function isWaiting(r: RequestState, p: PushView): boolean {
  return !p.rev && p.declined === undefined && r.needsUser.some((n) => n.key === `approve-push:${p.id}`);
}

// While it waits for you, or after you declined it without asking for a revision.
export function revisable(r: RequestState, p: PushView): boolean {
  return !p.rev && !p.replan && (isWaiting(r, p) || (p.declined !== undefined && !p.withdrawn));
}

function pushBody(r: RequestState, p: PushView, env: ModelEnv, ix: Indexes): PushBody {
  const waiting = isWaiting(r, p);
  const since = sinceOf(r, p, env, ix);
  const analysis = pushAnalysis(r, p, env, ix);
  return {
    id: p.id,
    waiting,
    ...(!waiting && p.title && p.purpose ? { purpose: p.purpose } : {}),
    ...(since ? { since } : {}),
    ...(analysis ? { shows: createHash("sha1").update(JSON.stringify(analysis)).digest("hex").slice(0, 12) } : {}),
    tasks: p.taskCount !== undefined,
    command: p.command,
    ...(revisable(r, p) ? { revise: p.declined !== undefined && p.declined !== DISCARDED ? p.declined : "" } : {}),
  };
}

// Once made, what it showed, when it showed something.
export function pushAnalysis(r: RequestState, p: PushView, env: ModelEnv, ix = new Indexes(r)): Analysis | undefined {
  if (!ix.analysis.has(p.id)) {
    const a = p.rev ? decisions(r, p, env, ix) : undefined;
    ix.analysis.set(p.id, a && (a.tests.length || a.held.length) ? a : undefined);
  }
  return ix.analysis.get(p.id);
}

// What the server reads for its changes: each one's interdiff (or diff, for a new patch), when it has it; and what it
// showed.
export function pushExtras(r: RequestState, m: PushBody, env: ModelEnv & { commitDiff?: (sha: string) => string | undefined }, ix = new Indexes(r)): PushExtras {
  const read = env;
  const diffs: Record<PatchId, string> = {};
  for (const c of changesOf(r, r.pushes[m.id])?.changes?.changes ?? []) {
    if (c.status === "same") continue;
    const text = c.status === "new" ? (c.new ? read.commitDiff?.(c.new) : undefined) : c.interdiffFile ? read.readData?.(c.interdiffFile) : undefined;
    if (text !== undefined) diffs[c.patch] = text;
  }
  const analysis = m.shows === undefined ? undefined : pushAnalysis(r, r.pushes[m.id], env, ix);
  return { diffs, ...(analysis ? { analysis } : {}) };
}

// The push it follows, and what changed since. A push planned before the planner knew of the changes still shows them
// while it waits for you. One its author asked for: its item's patches, compared with the latest push that had them
// (next.ts askedSince).
function changesOf(r: RequestState, p: PushView): { since: string; changes?: RequestState["pushChanges"][string] } | undefined {
  const asker = r.needsUser.find((n) => n.key === `approve-push:${p.id}`)?.item;
  const stack = jobsOf(r).push(p.id).find((j) => j.purpose?.what === "dry-run")?.purpose?.stack ?? (asker === undefined ? undefined : `asked:${asker}`);
  const latest = stack === undefined ? undefined : r.pushChanges[stack];
  const since = p.since ?? (isWaiting(r, p) && latest?.since !== p.id ? latest?.since : undefined);
  if (since === undefined) return undefined;
  // Its own stack's (an asked push's: its item's), another stack's compared with the same push being another list.
  const changes = latest?.since === since ? latest : Object.values(r.pushChanges).find((c) => c.since === since);
  return { since, ...(changes ? { changes } : {}) };
}

const STATUSES: NonNullable<Regression["status"]>[] = ["not fixed", "fixed", "patch removed", "pre-existing"];

function sinceOf(r: RequestState, p: PushView, env: ModelEnv, ix: Indexes): Since | undefined {
  const c = changesOf(r, p);
  if (!c) return undefined;
  const prev = r.pushes[c.since];
  const title = (id: string) => (r.patches[id] ? patchTitle(r.patches[id]) : id);
  const link = (id: string): Seg => ({ t: "a", href: `#patch-${id}`, text: title(id) });
  // One central has too isn't the stack's, but in a burndown it's still the request's to fix: who fixes it.
  const fixer = (g: Regression): Seg[] => {
    const item = g.fixedBy ? r.items[r.patches[g.fixedBy]?.item ?? ""] : [...g.failure.matchAll(/[\w.-]+\.(?:js|html|xhtml|py)\b/g)].map((m) => ix.itemOfTest(m[0])).find((i) => i !== undefined);
    if (!item) return [text("no work item for it yet")];
    return [...(g.fixedBy ? [text("its fix: "), link(g.fixedBy), text(", ")] : []), state(r, item, env, `#${itemAnchor(r, item)}`)];
  };
  // What it's meant to check, shown while you decide on it; once made, its own results say what it showed.
  const regressions = p.regressions?.length && !p.rev
    ? STATUSES.flatMap((st) =>
        p.regressions!.filter((g) => regressionStatus(r, g) === st).map((g) => {
          const central = st === "pre-existing";
          // Those nothing fixes: a box to tell the author of the patch that broke it.
          const item = st === "not fixed" && g.causedBy ? r.patches[g.causedBy]?.item : undefined;
          return {
            status: st,
            failure: g.failure,
            how: g.how,
            ...(g.causedBy && !central ? { causedBy: [link(g.causedBy)] } : {}),
            ...(g.fixedBy && !central ? { fixedBy: [link(g.fixedBy)] } : {}),
            ...(central ? { next: fixer(g) } : {}),
            ...(item !== undefined ? { tell: { item, text: `The stack's last try push still has this regression from your patch, and nothing since fixes it: ${g.failure} Fix it, or show it fails the same way on central.` } } : {}),
          };
        }),
      )
    : undefined;
  const changed = c.changes?.changes.filter((x) => x.status !== "same") ?? [];
  return {
    push: pushName(r, c.since),
    ...(regressions ? { regressions } : {}),
    ...(c.changes
      ? {
          changes: {
            ...(prev?.rev ? { prev: { url: pushUrl(prev), text: (prev.summary ?? prev.result ?? "").split(":")[0] } } : {}),
            // New first, then changed, then gone: one list, one "more".
            list: [...changed.filter((x) => x.status === "new"), ...changed.filter((x) => x.status !== "new")].map((x) => {
              const said = authorSaid(r, x.patch);
              const diff = x.status === "new" ? x.new !== undefined && x.new !== "" : x.interdiffFile !== undefined;
              return { patch: x.patch, status: x.status as "new" | "changed", title: title(x.patch), ...(said ? { said } : {}), ...(diff ? { diff: true as const } : {}) };
            }),
            removed: c.changes.removed.map((x) => x.title),
          },
        }
      : {}),
  };
}

// What the latest run of a patch's author said it did.
function authorSaid(r: RequestState, patch: string): string | undefined {
  const item = r.patches[patch]?.item;
  return item === undefined ? undefined : (r.items[item]?.lastReport?.report as { summary?: string } | undefined)?.summary;
}

// ---------------------------------------------------------------------------------------------------------------
// What it showed

// Lookups each push asks for each of its tests: its author runs by push and item, the items sent each push's failures,
// its items by test.
export class Indexes {
  r: RequestState;
  analysis = new Map<string, Analysis | undefined>();
  tryRuns?: Map<string, JobView>;
  routed?: Map<string, Set<ItemId>>;
  items?: Map<string, ItemView[]>;
  carried = new Map<string, boolean>();
  constructor(r: RequestState) {
    this.r = r;
  }
  // An item's author's latest run about a push's failures ("author:<item>:try:<push>[:…]").
  tryRunOf(push: string, item: ItemId): JobView | undefined {
    if (!this.tryRuns) {
      this.tryRuns = new Map();
      for (const j of jobsOf(this.r).all) {
        const at = j.purpose?.reason === "try" && j.item !== undefined ? j.purpose.key.indexOf(":try:") : -1;
        if (at >= 0) this.tryRuns.set(`${j.purpose!.key.slice(at + 5).split(":")[0]} ${j.item}`, j);
      }
    }
    return this.tryRuns.get(`${push} ${item}`);
  }
  // The authors its failures were sent to (those in tests their patches change or fix).
  routedTo(p: PushView): ItemView[] {
    if (!this.routed) {
      this.routed = new Map();
      for (const j of jobsOf(this.r).all) {
        const m = j.purpose?.reason === "try" && j.item !== undefined ? /:try:([^:]+)(:final)?$/.exec(j.purpose.key) : null;
        if (m) this.routed.set(m[1], (this.routed.get(m[1]) ?? new Set()).add(j.item!));
      }
    }
    return [...(this.routed.get(p.id) ?? [])].flatMap((id) => (this.r.items[id] ? [this.r.items[id]] : []));
  }
  // A test's latest work item, not one merged into another (closed as left as-is): the one it was merged into.
  itemOfTest(test: string): ItemView | undefined {
    if (!this.items) {
      this.items = new Map();
      for (const i of Object.values(this.r.items)) for (const k of new Set(i.group.tests.map(testKey))) this.items.set(k, [...(this.items.get(k) ?? []), i]);
    }
    const all = this.items.get(testKey(test)) ?? [];
    return all.findLast((i) => i.state !== "left as-is") ?? all.at(-1);
  }
  // Every push asks it of every patch, whose past shas run to hundreds.
  isCarried(commits: string[], pid: PatchId): boolean {
    const k = `${pid} ${commits.join()}`;
    let v = this.carried.get(k);
    if (v === undefined) {
      const x = this.r.patches[pid];
      const shas = [...(this.r.patchShas?.[pid] ?? []), ...(x.pastShas ?? []), x.sha];
      this.carried.set(k, (v = commits.some((c) => shas.some((sha) => sha.startsWith(c) || c.startsWith(sha)))));
    }
    return v;
  }
}

function text(t: string): Seg {
  return { t: "text", text: t };
}

// An item's state, as its row says it (without what it adds when it asks you).
function state(r: RequestState, i: ItemView, env: ModelEnv, href?: string): Seg {
  const s = itemStatus(r, i, env);
  const { detail, ...rest } = s;
  return { t: "state", status: s.flag === undefined && detail !== undefined ? { ...rest, detail } : rest, ...(href ? { href } : {}) };
}

// Where an item's row is: its patch's, its fix's, or its own.
export function itemAnchor(r: RequestState, item: ItemView): string {
  const ps = Object.values(r.patches).filter((p) => p.item === item.id);
  return ps.length === 0 ? `item-${item.id}` : ps.length === 1 ? `patch-${ps[0].id}` : `fix-${item.id}`;
}

const testKeys = new Map<string, string>();
const testKey = (t: string) => {
  let k = testKeys.get(t);
  if (k === undefined) {
    if (testKeys.size > 50_000) testKeys.clear();
    testKeys.set(t, (k = t.replace(/\s*\([^)]*\)/g, "").trim().split("/").pop()!));
  }
  return k;
};

const VERDICT_ORDER = ["broken by patch", "still failing", "fixed", "infra", "pre-existing"];

function relativeTest(r: RequestState, t: string): string {
  return r.folder && t.startsWith(`${r.folder}/`) ? t.slice(r.folder.length + 1) : t;
}

// A push of a stack's patches: on one of none (the un-skip one, the folder's test-verify), a failure central has too is
// just a failure.
function ofStack(r: RequestState, p: PushView): boolean {
  return jobsOf(r).push(p.id).some((j) => j.purpose?.what === "dry-run" && j.purpose.stack !== undefined);
}

// A burndown's own: of a push of no patch that ran other folders too (one given for several requests), only its
// folder's tests. A push of its stack's patches keeps them all: a patch may break a test elsewhere.
function ownFolder(r: RequestState, p: PushView): string | undefined {
  return r.kind === "burndown" && r.folder && !ofStack(r, p) ? r.folder.replace(/\/+$/, "") : undefined;
}

function ownFailing(r: RequestState, p: PushView): NonNullable<PushView["failing"]> {
  const folder = ownFolder(r, p);
  return (p.failing ?? []).filter((f) => folder === undefined || !f.test.includes("/") || f.test.startsWith(`${folder}/`));
}

// The same of what triage made of its failures (a job that failed as a whole stays: it names no test).
function ownAnalysis(r: RequestState, p: PushView): NonNullable<PushView["analysis"]> {
  const folder = ownFolder(r, p);
  return (p.analysis ?? []).filter((c) => folder === undefined || !c.test?.includes("/") || c.test.startsWith(`${folder}/`) || c.verdict === "infra");
}

// The commits a push carried, when the server could read its dry run, for a push of a stack.
function stackPushCommits(r: RequestState, p: PushView, env: ModelEnv): string[] | undefined {
  const dry = jobsOf(r).push(p.id).find((j) => j.purpose?.what === "dry-run");
  if (dry?.purpose?.stack === undefined) return undefined;
  const commits = env.pushCommits?.(r, p);
  return commits?.length ? commits : undefined;
}

// A push of a stack, by the commits it carried (its dry run's): each fix in it whose tests failed, each other test that
// failed, and each fix whose tests didn't fail.
interface FailedTest {
  test: string;
  path?: string;
  configs: string[];
  evidence?: string;
  verdict?: string;
  patches: PatchId[];
}
interface StackOutcome {
  failed: { item: ItemView; pids: PatchId[]; tests: FailedTest[] }[];
  others: FailedTest[];
  held: { item: ItemView; pids: PatchId[] }[];
}

export function stackOutcome(r: RequestState, p: PushView, commits: string[], ix = new Indexes(r)): StackOutcome {
  const patchOf = (ref: string) => r.patches[ref] ?? Object.values(r.patches).find((x) => [x.sha, ...(x.pastShas ?? [])].some((s) => s.startsWith(ref) || ref.startsWith(s)));
  // Every test that failed, once: triage's cells (a test by its path or file name, configs as a job name or a list),
  // then those it didn't look at. "fixed" isn't a failure.
  const tests = new Map<string, FailedTest>();
  const configsOf = (c: string | undefined) => (c ?? "").split(/[;,]\s*/).map((x) => x.trim().replace(/^test-/, "")).filter(Boolean);
  for (const c of ownAnalysis(r, p)) {
    if (c.verdict === "fixed") continue;
    const name = c.test ? relativeTest(r, c.test).replace(/\s*\([^)]*\)/g, "").trim() : (c.taskId ?? "a job");
    const t = tests.get(testKey(name)) ?? { test: name, path: c.test, configs: [], patches: [] };
    if (name.length > t.test.length) t.test = name;
    for (const x of configsOf(c.config)) if (!t.configs.includes(x)) t.configs.push(x);
    // The most telling verdict: one blaming a patch over the others.
    if (t.verdict === undefined || VERDICT_ORDER.indexOf(c.verdict) < VERDICT_ORDER.indexOf(t.verdict)) t.verdict = c.verdict;
    t.evidence = c.evidence;
    const pv = c.patch ? patchOf(c.patch) : undefined;
    if (pv && !t.patches.includes(pv.id)) t.patches.push(pv.id);
    tests.set(testKey(name), t);
  }
  for (const f of p.failing ?? []) {
    if (tests.has(testKey(f.test))) continue;
    tests.set(testKey(f.test), { test: relativeTest(r, f.test), path: f.test, configs: f.configs.map((c) => c.replace(/^test-/, "")), patches: [] });
  }
  const inPush = new Map<ItemId, PatchId[]>();
  for (const x of Object.values(r.patches)) if (x.item && r.items[x.item] && ix.isCarried(commits, x.id)) inPush.set(x.item, [...(inPush.get(x.item) ?? []), x.id]);
  const failed = new Map<ItemId, FailedTest[]>();
  const others: FailedTest[] = [];
  for (const t of tests.values()) {
    // Infra says nothing of a fix.
    const blamed = t.patches.map((pid) => r.patches[pid].item).find((i) => i && inPush.has(i));
    const own = t.verdict === "infra" ? undefined : [...inPush.keys()].find((i) => r.items[i].group.tests.some((x) => testKey(x) === testKey(t.test)));
    const item = blamed ?? own;
    if (item) failed.set(item, [...(failed.get(item) ?? []), t]);
    else others.push(t);
  }
  return {
    failed: [...failed].map(([item, ts]) => ({ item: r.items[item], pids: inPush.get(item)!, tests: ts })),
    others,
    held: [...inPush].filter(([item]) => !failed.has(item)).map(([item, pids]) => ({ item: r.items[item], pids })),
  };
}

// Where a push stands, in a few words, for a line saying which push has a fix.
function pushWhere(r: RequestState, q: PushView): string {
  if (q.rev) return q.result === undefined ? "running" : q.result === "green" ? "green" : "with failures";
  return isWaiting(r, q) ? "waiting for your approval" : "approved";
}

// A push an author asked for (…-ask-<hash of the run that asked>): its results go back to that author, whose answer
// says what came of them: the run resumed with them (author:<item>:asked:<that run>), not a later push's.
export function askedBy(r: RequestState, p: PushView): { item: ItemView; job?: JobView } | undefined {
  const m = /^(.*)-ask-([0-9a-f]{4})(-\d+)?(-v\d+)?$/.exec(p.id);
  const item = m ? Object.values(r.items).find((i) => i.id.replace(/^i-/, "").slice(0, 24) === m[1]) : undefined;
  if (!m || !item) return undefined;
  return { item, job: jobsOf(r).item(item.id).findLast((j) => j.purpose?.reason === "asked push" && shortHash([j.purpose.key.split(":asked:")[1] ?? ""]).startsWith(m[2])) };
}

// The authors its failures were sent to, for its state line.
export function routedTo(r: RequestState, p: PushView): ItemView[] {
  return new Indexes(r).routedTo(p);
}

// What the factory did with the tests that failed, in the order you'd check it: what it works on, what it ignored
// and why, what nothing decided.
function decisions(r: RequestState, p: PushView, env: ModelEnv, ix: Indexes): Analysis {
  const commits = stackPushCommits(r, p, env);
  const outcome = commits ? stackOutcome(r, p, commits, ix) : undefined;
  const ownFix = new Map<string, { item: ItemView; pids: PatchId[] }>();
  for (const f of outcome?.failed ?? []) for (const t of f.tests) ownFix.set(testKey(t.test), f);
  const patchOf = (ref: string) => r.patches[ref] ?? Object.values(r.patches).find((x) => [x.sha, ...(x.pastShas ?? [])].some((s) => s.startsWith(ref) || ref.startsWith(s)));
  const configsOf = (c: string | undefined) => (c ?? "").split(/[;,]\s*/).map((x) => x.trim()).filter(Boolean);
  // A job that failed as a whole (infra) is named by its job: triage gives its manifest or task id as its "test".
  const isTest = (t: string) => /\.(js|mjs|html|xhtml|xht|py|toml\b.*\[)/.test(t) && !/\.toml$/.test(t);
  type Seen = Omit<ShownTest, "bucket" | "key" | "head" | "why"> & { verdict?: string; pids: PatchId[] };
  // Each test once: the read of its results, then triage's cells (the most telling verdict, the latest evidence).
  const tests = new Map<string, Seen>();
  for (const f of ownFailing(r, p)) {
    tests.set(testKey(f.test), { test: relativeTest(r, f.test), path: f.test, configs: f.configs, ...(f.jobs === undefined ? {} : { jobs: f.jobs }), ...(f.passed === undefined ? {} : { passed: f.passed }), failures: f.failures ?? [], intermittent: f.intermittent === true, pids: [] });
  }
  for (const c of ownAnalysis(r, p)) {
    const job = c.verdict === "infra" && !(c.test && isTest(c.test));
    const name = job ? configsOf(c.config).map((x) => x.replace(/^test-/, "")).join(", ") || c.taskId || "a job" : c.test ? relativeTest(r, c.test).replace(/\s*\([^)]*\)/g, "").trim() : (c.taskId ?? "a job");
    const key = job ? `job ${name}` : testKey(name);
    const t = tests.get(key) ?? { test: name, ...(c.test === undefined ? {} : { path: c.test }), configs: [], failures: [], intermittent: false, pids: [] };
    if (!job) for (const x of configsOf(c.config)) if (!t.configs.some((y) => y.replace(/^test-/, "") === x.replace(/^test-/, ""))) t.configs.push(x);
    if (t.verdict === undefined || VERDICT_ORDER.indexOf(c.verdict) < VERDICT_ORDER.indexOf(t.verdict)) t.verdict = c.verdict;
    if (c.evidence !== undefined) t.evidence = c.evidence;
    else delete t.evidence;
    const pv = c.patch ? patchOf(c.patch) : undefined;
    if (pv && !t.pids.includes(pv.id)) t.pids.push(pv.id);
    tests.set(key, t);
  }
  const asker = askedBy(r, p);
  const routed = new Set(ix.routedTo(p).map((i) => i.id));
  const triaging = jobsOf(r).push(p.id).some((j) => j.purpose?.key.startsWith(`triage:${p.id}:`) && j.endedAt === undefined);
  const folder = r.kind === "burndown" ? r.folder : undefined;
  const anchor = (i: ItemView) => `#${itemAnchor(r, i)}`;
  const itemLink = (i: ItemView): Seg => ({ t: "a", href: anchor(i), text: groupLabel(r, i) });
  // A work item of only this test is "its work item"; one of several, by its tests.
  const itemOf = (i: ItemView): Seg => ({ t: "a", href: anchor(i), text: i.group.tests.length === 1 ? "its work item" : `its work item, ${groupLabel(r, i)}` });
  const fixLink = (item: ItemView, pids: PatchId[]): Seg[] => pids.flatMap((pid, n) => [...(n ? [text(" + ")] : []), { t: "a" as const, href: anchor(item), text: patchTitle(r.patches[pid]) }]);
  // The pushes made or planned after this one that carry a patch of the item: what checks its fix now.
  const laterLine = (item: ItemView, what: Seg): Seg[] => {
    const pids = Object.values(r.patches).filter((x) => x.item === item.id).map((x) => x.id);
    const ids = Object.keys(r.pushes);
    const qs = ids.slice(ids.indexOf(p.id) + 1).map((id) => r.pushes[id]).filter((q) => q.declined === undefined && pids.some((pid) => {
      const c = env.pushCommits?.(r, q);
      return c !== undefined && ix.isCarried(c, pid);
    }));
    return qs.length
      ? [what, text(", in "), ...qs.flatMap((q, n): Seg[] => [...(n ? [text(", ")] : []), { t: "a", href: `#push-${q.id}`, text: pushName(r, q.id) }, text(` (${pushWhere(r, q)})`)])]
      : [what, text(", in no try push yet: "), state(r, item, env, anchor(item))];
  };
  // What the author of a fix the push carried answered about its failures, or why it wasn't asked.
  const authorAnswer = (item: ItemView): Seg[] | undefined => {
    if (r.followUps?.includes(`${p.id} ${item.id}`)) return [text("left as a follow-up by you: it doesn't hold its patch back")];
    const job = ix.tryRunOf(p.id, item.id);
    if (!job) return undefined;
    if (job.endedAt === undefined) return [{ t: "working", text: "its author is looking at it" }];
    return [text(`its author: ${job.said ?? job.outcome ?? job.error ?? "no answer"}`)];
  };
  // A fix in it whose tests failed: what its author made of it, and the version that came of it.
  const failedNext = (item: ItemView, pids: PatchId[]): Seg[] => {
    const t = pids.map((pid) => r.tryNeeded?.[pid]).find((x) => x !== undefined && !x.verified);
    const changed = t && Date.parse(t.at) > Date.parse(jobsOf(r).push(p.id).find((j) => j.purpose?.what === "push")?.startedAt ?? "");
    const answer = authorAnswer(item);
    return changed ? [...(answer ? [...answer, text(" · ")] : []), ...laterLine(item, text("its new version"))] : (answer ?? [state(r, item, env, anchor(item))]);
  };
  // A failure triage pinned on a patch: its author's run for this push, or why there's none.
  const blamedNext = (pids: PatchId[]): Seg[] =>
    pids.flatMap((pid, n): Seg[] => {
      const sep = n ? [text(" · ")] : [];
      const item = r.patches[pid]?.item;
      const job = item && ix.tryRunOf(p.id, item);
      const t = r.tryNeeded?.[pid];
      if (item && r.followUps?.includes(`${p.id} ${item}`)) return [...sep, text("left as a follow-up by you: it doesn't hold its patch back")];
      // Not worth a fix now (a test too slow in chaos mode…): it neither goes to its author nor holds its patch back.
      const followUp: Seg = { t: "follow-up", push: p.id, patch: pid };
      if (!job) return [...sep, text(`not sent to its author: ${t && !t.verified ? "its newer fix wasn't in this push, and goes to try in a push of its own" : "they changed the patch since this push, and its next push tells"}`), followUp];
      if (job.endedAt === undefined) return [...sep, { t: "working", text: "its author is looking at it" }];
      return [...sep, text(`its author: ${job.said ?? job.outcome ?? job.error ?? "no answer"}`), followUp];
    });
  type Decision = { bucket: DecisionBucket; key: string; head: Seg[]; why?: Seg[] };
  const decide = (t: Seen): Decision | undefined => {
    if (t.verdict === "fixed") return undefined;
    const fix = ownFix.get(testKey(t.test));
    if (fix) return { bucket: "worked", key: `fix ${fix.item.id}`, head: [text("its fix in this push failed: "), ...fixLink(fix.item, fix.pids), text(" · "), ...failedNext(fix.item, fix.pids)] };
    if (t.verdict === "broken by patch" && t.pids.length) {
      return { bucket: "worked", key: `patch ${t.pids.join(" ")}`, head: [text("blamed on "), ...t.pids.flatMap((pid, n): Seg[] => [...(n ? [text(", ")] : []), { t: "a", href: `#patch-${pid}`, text: patchTitle(r.patches[pid]) }]), text(" · "), ...blamedNext(t.pids)] };
    }
    const it = ix.itemOfTest(t.path ?? t.test);
    if (asker && it?.id === asker.item.id) return { bucket: "worked", key: "asker", head: [text("results for "), itemLink(asker.item), text(", whose author asked for this push")] };
    // A test with no work item here, or one you dropped, that another open request has one for: that request's.
    const other = !it || it.state === "handed back" ? env.testElsewhere?.(t.path ?? t.test, r.id) : undefined;
    if (other) return { bucket: "ignored", key: `left ${other.id}`, head: [text("left to "), { t: "a", href: `/requests/${encodeURIComponent(other.id)}`, text: requestName(other) }, text(": it has a work item for it")] };
    if (it) {
      const st = state(r, it, env);
      const covering = it.coveredBy !== undefined ? r.patches[it.coveredBy] : undefined;
      if (covering?.item && r.items[covering.item]) return { bucket: "worked", key: `covered ${covering.id}`, head: [text("fixed by "), { t: "a", href: anchor(r.items[covering.item]), text: patchTitle(covering) }] };
      const found = it.group.foundOn === p.id;
      // Closed: by its author (their reason), or by you.
      if (TERMINAL.includes(it.state)) {
        return it.state === "left as-is"
          ? { bucket: "ignored", key: `closed ${found}`, head: [text(found ? "a new work item for it, closed by its author" : "closed by the author of its work item")], why: [itemOf(it), text(": "), it.detail !== undefined ? text(it.detail) : st] }
          : { bucket: "ignored", key: `closed ${it.state}`, head: [closedTip(r, it) !== undefined ? text(closedTip(r, it)!) : st], why: [itemOf(it)] };
      }
      if (found) {
        const why = t.verdict === "still failing" ? ": central doesn't fail this way" : t.verdict === "pre-existing" ? ": central fails this way, and its folder is this request's" : "";
        return { bucket: "worked", key: `new ${t.verdict}`, head: [text(`a new work item for it${why}`)], why: [itemOf(it), text(": "), st] };
      }
      if (routed.has(it.id)) return { bucket: "worked", key: "routed", head: [text("sent to the author of its work item")], why: [itemOf(it), text(": "), st] };
      if (Object.values(r.patches).some((x) => x.item === it.id && !outOfLatestFix(r, x))) return { bucket: "worked", key: "fixed since", head: [text("a fix made since")], why: laterLine(it, itemOf(it)) };
      return { bucket: "worked", key: "item", head: [text("its work item has it")], why: [itemOf(it), text(": "), st] };
    }
    if (t.verdict === "infra") return { bucket: "ignored", key: "infra", head: [text("infra: the job failed, not a test; a retrigger is a push, ask for it")] };
    // What central fails too is the request's to fix only in its burndown folder, or when its config says so.
    const outside = folder !== undefined && t.path?.includes("/") === true && !t.path.startsWith(`${folder}/`);
    if (t.verdict === "pre-existing" && (outside || (!folder && r.config.fixCentralFailures !== true))) {
      return { bucket: "ignored", key: "central", head: [text(`${ofStack(r, p) ? "not from the stack: " : ""}central fails the same way${outside ? `, outside ${folder}` : ""}: not this request's to fix`)] };
    }
    if (t.intermittent && !folder) return { bucket: "ignored", key: "intermittent", head: [text("passed on rerun: an intermittent failure, not this request's to fix")] };
    if (t.verdict === undefined) return { bucket: "unclear", key: "untriaged", head: [triaging ? { t: "working", text: "its triage is reading it" } : text("not triaged")] };
    return { bucket: "unclear", key: "none", head: [text("no work item for it yet")] };
  };
  const shown: ShownTest[] = [];
  for (const t of tests.values()) {
    const d = decide(t);
    if (!d) continue;
    const { verdict: _v, pids: _p, ...rest } = t;
    shown.push({ ...rest, bucket: d.bucket, key: d.key, head: d.head, ...(d.why ? { why: d.why } : {}) });
  }
  const held = p.result === undefined ? [] : (outcome?.held ?? []);
  return {
    tests: shown,
    held: held.map(({ item, pids }) => ({ tests: item.group.tests.map((t) => basename(t)).join(", "), fixes: fixLink(item, pids) })),
    running: p.result === undefined,
  };
}


// ---------------------------------------------------------------------------------------------------------------
// Its row

// One button approving these pushes. A push after regressions nothing fixes yet won't fix them: pushing is your call;
// its tooltip says what "anyway" ignores, each push's failures from its stack's previous push that nothing fixes.
export interface Approve {
  pushes: string[];
  label: string;
  unfixed?: string;
}

export function approveOf(r: RequestState, pushes: PushView[]): Approve {
  const unfixed = pushes.flatMap((p) => {
    const list = (p.regressions ?? []).filter((g) => regressionStatus(r, g) === "not fixed");
    return list.length ? [`${pushes.length > 1 ? `${p.title ?? p.id}: ` : ""}nothing fixes yet what ${p.since ? pushName(r, p.since) : "the previous push"} showed:\n${list.map((g) => `• ${g.failure}${g.causedBy ? ` (from ${g.causedBy})` : ""}`).join("\n")}`] : [];
  });
  const anyway = unfixed.length > 0;
  const label = anyway ? (pushes.length === 1 ? "Push anyway" : "Push all anyway") : pushes.length === 1 ? "Approve" : pushes.length === 2 ? "Approve both" : `Approve all ${pushes.length}`;
  return { pushes: pushes.map((p) => p.id), label, ...(anyway ? { unfixed: unfixed.join("\n\n") } : {}) };
}

// Where it stands, on its line.
export type PushState =
  | { t: "text"; text: string }
  | { t: "waiting"; rebuild?: number; purpose?: string } // for your approval; each job run that many times
  | { t: "approved"; hold?: { until: number; copied: number } } // pushed once the hold is over (submitHold)
  | { t: "pushing"; since: string; lando?: string } // lando: Treeherder, once Lando took it
  | { t: "pushed"; lando?: string };

export interface PushRow {
  id: string;
  name: string;
  title: string; // what it's for in a few words; its purpose in its title
  purpose: string;
  cls: "ok" | "find" | "run" | "closed";
  tip: string;
  tasks?: number;
  rev?: string;
  url?: string; // on Treeherder
  approve?: Approve; // waiting for you: its button, and one to discard it
  revisable: boolean;
  state: PushState;
  revised?: { yours: boolean; said: string[]; planner?: string };
  warn?: string; // the dry run's warnings
}

// The pushes waiting for you, then those running, then the finished ones, then those declined or withdrawn; newest
// first, as on Treeherder.
export interface PushList {
  active: string[];
  finished: string[];
  declined: string[];
}

export function pushList(r: RequestState): PushList {
  const pushes = Object.values(r.pushes).reverse();
  const planned = pushes.filter((p) => isWaiting(r, p));
  const declined = pushes.filter((p) => !p.rev && p.declined !== undefined);
  const rest = pushes.filter((p) => !planned.includes(p) && !declined.includes(p));
  return { active: [...planned, ...rest.filter((p) => !p.result)].map((p) => p.id), finished: rest.filter((p) => p.result).map((p) => p.id), declined: declined.map((p) => p.id) };
}

export function buildPushRows(r: RequestState, env: ModelEnv, ix = new Indexes(r)): Record<string, PushRow> {
  return Object.fromEntries(Object.values(r.pushes).map((p) => [p.id, pushRow(r, p, env, ix)]));
}

function pushRow(r: RequestState, p: PushView, env: ModelEnv, ix: Indexes): PushRow {
  const waiting = isWaiting(r, p);
  const job = jobsOf(r).push(p.id).findLast((j) => j.purpose?.what === "push");
  const failed = job !== undefined && job.exitCode !== 0 && job.endedAt !== undefined;
  const result = p.result ? (p.result === "green" ? "ok" : "bad") : "run";
  const revised = revisedOf(r, p);
  const warn = waiting ? dryRunWarnings(r, p) : undefined;
  return {
    id: p.id,
    name: pushName(r, p.id),
    title: p.title ?? p.purpose,
    purpose: p.purpose,
    cls: p.rev ? ({ ok: "ok", bad: "find", run: "run" } as const)[result] : waiting || failed ? "find" : p.declined === undefined ? "run" : "closed",
    tip: p.rev ? { ok: "Green on try", bad: "Failures on try", run: "Running on try" }[result] : waiting ? "Waiting for your approval" : failed ? "Not pushed: see its ⚑" : p.declined === undefined ? "Being pushed" : "Declined or withdrawn",
    ...(p.taskCount === undefined ? {} : { tasks: p.taskCount }),
    ...(p.rev ? { rev: p.rev, url: pushUrl(p) } : {}),
    ...(waiting ? { approve: approveOf(r, [p]) } : {}),
    revisable: revisable(r, p),
    state: stateOf(r, p, env, ix, waiting, job),
    ...(revised ? { revised } : {}),
    ...(warn ? { warn } : {}),
  };
}

function stateOf(r: RequestState, p: PushView, env: ModelEnv, ix: Indexes, waiting: boolean, job: JobView | undefined): PushState {
  const text = (t: string): PushState => ({ t: "text", text: t });
  if (p.rev) return text(pushOutcome(r, p, env, ix));
  if (p.declined !== undefined) return text(p.withdrawn ? `withdrawn by the factory: ${p.declined}` : p.replan ? `you asked for a revision: ${p.declined}` : p.declined === DISCARDED ? "you discarded it" : `you declined it: ${p.declined}`);
  if (waiting) {
    const rebuild = rebuildOf(p);
    return { t: "waiting", ...(rebuild > 1 ? { rebuild } : {}), ...(p.title && p.purpose ? { purpose: p.purpose } : {}) };
  }
  if (!job) {
    const hold = submitHold(r, p);
    return { t: "approved", ...(hold ? { hold } : {}) };
  }
  const lando = env.landoUrl?.(job);
  if (job.endedAt === undefined) return { t: "pushing", since: job.startedAt, ...(lando ? { lando } : {}) };
  if (job.exitCode === 0) return { t: "pushed", ...(lando ? { lando } : {}) };
  return text(r.needsUser.some((n) => n.key === `failed:${job.job}`) ? "approved, not pushed: see its ⚑ above" : `not pushed: ${pushError(job.error)}`);
}

// Why a push wasn't made, from its push job's error: mach try's last line (Lando's reason), not its progress lines.
function pushError(error: string | undefined): string {
  const lines = (error ?? "").split("\n").map((l) => l.trim().replace(/^- /, "")).filter(Boolean);
  return lines.at(-1) ?? "its push failed";
}

// An approved push of a stack you copied the moz-phab submit command of: none is made from its worktree while moz-phab
// may be rewriting its branch (next.ts, submitting), at most SUBMIT_HOLD_MS after you copied it.
function submitHold(r: RequestState, p: PushView): { until: number; copied: number } | undefined {
  const stack = jobsOf(r).push(p.id).find((j) => j.purpose?.what === "dry-run")?.purpose?.stack;
  const st = stack === undefined ? undefined : r.stacks[stack];
  if (!st?.submitCopied || !st.order.some((pid) => r.patches[pid]?.revision === undefined)) return undefined;
  const copied = Date.parse(st.submitCopied);
  return { until: copied + SUBMIT_HOLD_MS, copied };
}

// How many times each of its jobs runs (mach try --rebuild): mach lowers it to 3 with --full.
function rebuildOf(p: PushView): number {
  const i = p.command?.indexOf("--rebuild") ?? -1;
  const asked = i >= 0 ? Number(p.command![i + 1]) : 1;
  return p.command?.includes("--full") ? Math.min(asked, 3) : asked;
}

// A push planned again after your comment: what you said, and what its planner answered (its revision run's answer).
function revisedOf(r: RequestState, p: PushView): PushRow["revised"] {
  if (!p.revises?.length) return undefined;
  const said = p.revises.map((id) => r.pushes[id]?.declined).filter((x) => x !== undefined);
  const job = jobsOf(r).all.findLast((j) => j.purpose?.what === "plan-pushes" && j.purpose.pushes?.join() === p.revises!.join());
  return { yours: p.revises.every((id) => !r.pushes[id]?.withdrawn), said, ...(job?.outcome ? { planner: job.outcome } : {}) };
}

// The dry run's warnings, which its approval ⚑ carries after "N tasks · purpose" (see handlers.ts, "dry-run").
function dryRunWarnings(r: RequestState, p: PushView): string | undefined {
  let rest = r.needsUser.find((n) => n.key === `approve-push:${p.id}`)!.detail;
  for (const known of [`${p.taskCount} tasks`, p.purpose]) {
    if (rest === known) return undefined;
    // Not written by the dry run: nothing to tell apart.
    if (!rest.startsWith(`${known} · `)) return known === p.purpose ? rest : undefined;
    rest = rest.slice(known.length + 3);
  }
  return rest;
}

// One line: how many jobs failed, and what the factory made of them.
function pushOutcome(r: RequestState, p: PushView, env: ModelEnv, ix: Indexes): string {
  const status = pushStatus(p);
  // "32 jobs, 5 failed (3 retried): <every job>…" → its count; the jobs are under it.
  const count = status.split(":")[0];
  // Once finished, a push of a stack says what it showed of its fixes.
  const commits = stackPushCommits(r, p, env);
  if (!(commits && p.result) && p.result !== "failures" && !p.progress?.failures) return status;
  const tests = pushAnalysis(r, p, env, ix)?.tests ?? [];
  const o = commits && p.result ? stackOutcome(r, p, commits, ix) : undefined;
  const fixes = [...(o?.held.length ? [`${plural(o.held.length, "fix", "fixes")} held`] : []), ...(o?.failed.length ? [`${plural(o.failed.length, "fix", "fixes")} failed`] : [])];
  const counts = ([["worked", "Worked on"], ["ignored", "Ignored"], ["unclear", "Not decided"]] as const).flatMap(([b, title]) => {
    const n = tests.filter((t) => t.bucket === b).length;
    return n ? [`${n} ${title.toLowerCase()}`] : [];
  });
  const asker = askedBy(r, p);
  const said = asker ? (asker.job ? (asker.job.endedAt ? `its author: ${asker.job.outcome ?? "done"}` : "its author is reading the results") : p.result === undefined ? "results go to its author" : null) : null;
  const authors = asker ? [] : ix.routedTo(p);
  const sent = authors.length ? `sent to the author${authors.length > 1 ? "s" : ""} of ${authors.map((i) => groupLabel(r, i)).join(", ")}` : null;
  return `${count}${fixes.length ? ` · ${fixes.join(", ")}` : ""}${counts.length ? ` · ${plural(tests.length, "test")}: ${counts.join(", ")}` : ""}${sent ? ` · ${sent}` : ""}${said ? ` · ${said}` : ""}`;
}
