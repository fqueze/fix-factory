// What ui.ts reads: the state directory, without the server. Folding a request's events takes seconds for the biggest
// (hundreds of MB), so each folded state is cached outside the state directory, by its events file's size: a request
// that didn't change is read back from its cache.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { freeDiskGB } from "../../lib/disk.ts";
import { fingerprinter } from "../../lib/fingerprint.ts";
import { eventsPath, listRequests, readEvents } from "../../state/events.ts";
import { foldEvents } from "../../state/fold.ts";
import { readPlanningPass } from "../../state/planning-pass.ts";
import type { Event, FactoryConfig, RequestId, RequestState } from "../../types.ts";
import type { ModelEnv } from "../../view/model/env.ts";

// Bumped when RequestState's shape changes: older caches are folded again.
const CACHE_VERSION = 1;

export type UiConfig = Pick<FactoryConfig, "stateDir"> & Partial<Pick<FactoryConfig, "firefoxRepo" | "worktreesDir" | "maxAgents" | "maxWorktrees">>;

export class StateReader {
  readonly config: UiConfig;
  readonly stateDir: string;
  private readonly cacheDir?: string;
  private readonly states = new Map<RequestId, RequestState | undefined>();

  // cacheDir: where folded states are kept, a folder per state directory; none: folded each time.
  constructor(config: UiConfig, cacheDir?: string) {
    this.config = config;
    this.stateDir = config.stateDir;
    this.cacheDir = cacheDir && join(cacheDir, createHash("sha1").update(realpathSync(this.stateDir)).digest("hex").slice(0, 12));
  }

  ids(): RequestId[] {
    return listRequests(this.stateDir).filter((id) => existsSync(eventsPath(this.stateDir, id)));
  }

  // A request whose events file is still empty (being created) has no state.
  request(id: RequestId): RequestState | undefined {
    if (!this.states.has(id)) this.states.set(id, this.fold(id));
    return this.states.get(id);
  }

  all(): RequestState[] {
    return this.ids().flatMap((id) => this.request(id) ?? []);
  }

  events(id: RequestId): Event[] {
    return readEvents(this.stateDir, id);
  }

  private fold(id: RequestId): RequestState | undefined {
    const size = statSync(eventsPath(this.stateDir, id)).size;
    const file = this.cacheDir && join(this.cacheDir, `${id}.json`);
    if (file && existsSync(file)) {
      const cached = JSON.parse(readFileSync(file, "utf8")) as { v: number; size: number; state: RequestState };
      if (cached.v === CACHE_VERSION && cached.size === size) return cached.state;
    }
    const events = this.events(id);
    if (!events.length) return undefined;
    const state = foldEvents(events);
    if (file) {
      // A sandbox may not let its agents write there: they fold again next time.
      try {
        mkdirSync(this.cacheDir!, { recursive: true });
        writeFileSync(file, JSON.stringify({ v: CACHE_VERSION, size, state }));
      } catch {}
    }
    return state;
  }

  // A file of the state directory, or of a folder of it (an item's, which a frozen copy links to), never outside it.
  dataPath(rel: string, under = ""): string | undefined {
    const top = join(this.stateDir, under);
    if (!existsSync(top)) return undefined;
    const root = realpathSync(top);
    const path = resolve(root, rel);
    if (!existsSync(path)) return undefined;
    const real = realpathSync(path);
    const inside = relative(root, real);
    return inside.startsWith("..") || isAbsolute(inside) ? undefined : real;
  }

  // What models read besides a request's state, as the server gives it.
  env(): ModelEnv {
    let runningAgents = 0;
    let runningBuilds = 0;
    for (const r of this.all()) {
      for (const id in r.jobs) {
        const j = r.jobs[id];
        if (j.endedAt !== undefined) continue;
        if (j.kind === "build") runningBuilds++;
        else if (j.kind === "agent") runningAgents++;
      }
    }
    const { maxAgents, maxWorktrees, worktreesDir, firefoxRepo } = this.config;
    return {
      maxAgents,
      maxWorktrees,
      runningAgents,
      runningBuilds,
      planning: readPlanningPass(this.stateDir),
      ...(worktreesDir && existsSync(worktreesDir) ? { freeDiskGB: freeDiskGB(worktreesDir) } : {}),
      ...(firefoxRepo ? { fingerprint: fingerprinter(firefoxRepo) } : {}),
      readData: (rel) => {
        const path = this.dataPath(rel);
        return path && readFileSync(path, "utf8");
      },
    };
  }

  // The state's clock: a frozen copy's (frozen.json), else now.
  now(): number {
    const frozen = join(this.stateDir, "frozen.json");
    return existsSync(frozen) ? Date.parse((JSON.parse(readFileSync(frozen, "utf8")) as { now: string }).now) : Date.now();
  }
}
