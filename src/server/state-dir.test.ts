import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pageCommandId, readCommands } from "../state/commands.ts";
import { appendEvent, eventsPath, type EventInput } from "../state/events.ts";
import { foldEvents } from "../state/fold.ts";
import type { Event } from "../types.ts";
import { appendEventSafe } from "../orchestrator/event-data.ts";
import { StateDirCommandSink, StateDirSource } from "./state-dir.ts";

let stateDir: string;
let source: StateDirSource | undefined;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "ff-state-dir-test-"));
});
afterEach(() => {
  source?.close();
  source = undefined;
  rmSync(stateDir, { recursive: true, force: true });
});

function created(request: string): EventInput {
  return { request, type: "request-created", kind: "burndown", text: `burn down ${request}`, folder: "toolkit/foo" };
}

function start(): StateDirSource {
  source = new StateDirSource(stateDir, { pollMs: 20 });
  source.start();
  return source;
}

// Resolves with the next changed id for which `until` holds.
function nextChange(s: StateDirSource, until: (id: string) => boolean = () => true): Promise<string> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      unsubscribe();
      reject(new Error("no change notified"));
    }, 3000);
    const unsubscribe = s.subscribe((id) => {
      if (!until(id)) return;
      clearTimeout(timeout);
      unsubscribe();
      resolve(id);
    });
  });
}

describe("StateDirSource", () => {
  it("folds the requests already there, synchronously on start", () => {
    appendEvent(stateDir, created("r-a"));
    appendEvent(stateDir, { request: "r-a", type: "step", step: "work list" });
    const s = start();
    assert.deepEqual(
      s.listRequests().map((r) => [r.id, r.step]),
      [["r-a", "work list"]],
    );
    assert.equal(s.getEvents("r-a").length, 2);
    assert.equal(s.getRequest("r-nope"), undefined);
  });

  it("reads an event over 4 KB whole, from its data files, at start and when tailing", async () => {
    appendEventSafe(stateDir, created("r-a"));
    appendEventSafe(stateDir, { request: "r-a", type: "stack", stack: "s", folder: "a", branch: "b", worktree: "/w", order: [], summary: "x".repeat(10_000) });
    const s = start();
    assert.equal(s.getRequest("r-a")?.stacks.s.summary, "x".repeat(10_000));
    const changed = nextChange(s, (id) => s.getRequest(id)?.metaBug !== undefined);
    appendEventSafe(stateDir, { request: "r-a", type: "meta-bug", bug: null, draft: { product: "Testing", component: "General", summary: "meta", description: "y".repeat(10_000) } });
    await changed;
    assert.equal(s.getRequest("r-a")?.metaBug?.draft?.description, "y".repeat(10_000));
  });

  it("sees and notifies events appended after start", async () => {
    appendEvent(stateDir, created("r-a"));
    const s = start();
    const changed = nextChange(s, (id) => s.getRequest(id)?.step === "stack");
    appendEvent(stateDir, { request: "r-a", type: "step", step: "stack" });
    assert.equal(await changed, "r-a");
    assert.equal(s.getEvents("r-a").length, 2);
  });

  it("follows the orchestrator's planning passes, telling the requests whose page they change", async () => {
    appendEvent(stateDir, created("r-a"));
    appendEvent(stateDir, created("r-b"));
    const s = start();
    const at = s.getRequest("r-a")!.updatedAt;
    const changed = nextChange(s);
    writeFileSync(join(stateDir, "planning.json"), JSON.stringify({ seenAt: "2000-01-01T00:00:00Z", held: [{ request: "r-b", key: "k", why: "agent start gap" }] }));
    assert.equal(await changed, "r-b", "r-a's latest event isn't seen yet, as before");
    assert.equal(s.planning()?.held[0].request, "r-b");
    const seen = nextChange(s);
    writeFileSync(join(stateDir, "planning.json"), JSON.stringify({ seenAt: at, held: [{ request: "r-b", key: "k", why: "agent start gap" }] }));
    assert.equal(await seen, "r-a");
  });

  it("picks up a request directory that appears later, even before requests/ exists", async () => {
    const s = start();
    assert.deepEqual(s.listRequests(), []);
    const changed = nextChange(s);
    appendEvent(stateDir, created("r-new"));
    assert.equal(await changed, "r-new");
    assert.deepEqual(
      s.listRequests().map((r) => r.id),
      ["r-new"],
    );
  });

  it("ignores request directories with invalid names", () => {
    appendEvent(stateDir, created("r-a"));
    mkdirSync(join(stateDir, "requests", ".hidden"));
    writeFileSync(join(stateDir, "requests", ".hidden", "events.jsonl"), "");
    assert.deepEqual(
      start()
        .listRequests()
        .map((r) => r.id),
      ["r-a"],
    );
  });

  it("drops a request whose directory disappears", async () => {
    appendEvent(stateDir, created("r-a"));
    const s = start();
    const changed = nextChange(s);
    rmSync(join(stateDir, "requests", "r-a"), { recursive: true });
    assert.equal(await changed, "r-a");
    assert.equal(s.getRequest("r-a"), undefined);
    assert.deepEqual(s.listRequests(), []);
  });

  it("waits for a truncated last line to be completed", async () => {
    appendEvent(stateDir, created("r-a"));
    const line = JSON.stringify({ v: 1, t: "2026-10-15T10:00:00Z", request: "r-a", type: "step", step: "stack" }) + "\n";
    appendFileSync(eventsPath(stateDir, "r-a"), line.slice(0, 20));
    const s = start();
    assert.equal(s.getEvents("r-a").length, 1);
    const changed = nextChange(s);
    appendFileSync(eventsPath(stateDir, "r-a"), line.slice(20));
    await changed;
    assert.equal(s.getRequest("r-a")?.step, "stack");
  });

  it("skips a line cut short by a crash and reads what follows", async () => {
    appendEvent(stateDir, created("r-a"));
    appendFileSync(eventsPath(stateDir, "r-a"), '{"v":1,"type":"st');
    const s = start();
    const changed = nextChange(s);
    appendEvent(stateDir, { request: "r-a", type: "step", step: "submit" });
    await changed;
    assert.equal(s.getRequest("r-a")?.step, "submit");
    assert.equal(s.getEvents("r-a").length, 2);
  });

  it("lists a request whose events.jsonl has no complete line yet once it has one", async () => {
    mkdirSync(join(stateDir, "requests", "r-a"), { recursive: true });
    const line = JSON.stringify({ v: 1, t: "2026-10-15T10:00:00Z", request: "r-a", type: "request-created", kind: "burndown", text: "x", folder: "f" }) + "\n";
    appendFileSync(eventsPath(stateDir, "r-a"), line.slice(0, 10));
    const s = start();
    assert.deepEqual(s.listRequests(), []);
    const changed = nextChange(s);
    appendFileSync(eventsPath(stateDir, "r-a"), line.slice(10));
    assert.equal(await changed, "r-a");
    assert.equal(s.listRequests().length, 1);
  });

  it("folds an event appended to a request of 10,000 events on from where it was, as a fold from scratch would", async () => {
    const events: Event[] = [{ ...created("r-big"), v: 1, t: "2026-10-15T09:00:00Z" } as Event];
    for (let i = 0; events.length < 10_000; i++) {
      const t = new Date(Date.parse("2026-10-15T09:00:00Z") + i * 1000).toISOString();
      const item = `i${i % 200}`;
      if (i < 200) {
        events.push({ v: 1, t, request: "r-big", type: "item-created", item, folder: "toolkit/foo", group: { message: "timed out", tests: [`test_${i}.js`] } } as Event);
      }
      events.push({ v: 1, t, request: "r-big", type: "job-started", job: `j${i}`, item, kind: "agent", name: "investigate-and-fix", pid: 1000 + i, pidStartTime: i, cmd: ["claude", "-p"], cwd: "/w", codeVersion: "abc" });
      events.push({ v: 1, t, request: "r-big", type: "job-finished", job: `j${i}`, exitCode: 0, durationMs: 1000, costUsd: 0.1 });
      events.push({ v: 1, t, request: "r-big", type: "item-state", item, state: "investigating", detail: `round ${i}` });
    }
    mkdirSync(join(stateDir, "requests", "r-big"), { recursive: true });
    appendFileSync(eventsPath(stateDir, "r-big"), events.map((e) => JSON.stringify(e) + "\n").join(""));
    const s = start();
    const more = { v: 1, t: "2026-10-16T09:00:00Z", request: "r-big", type: "item-state", item: "i3", state: "fixed", detail: "done" } as Event;
    const changed = nextChange(s);
    const t0 = performance.now();
    appendFileSync(eventsPath(stateDir, "r-big"), JSON.stringify(more) + "\n");
    assert.equal(await changed, "r-big");
    const ms = performance.now() - t0;
    process.stderr.write(`# ${events.length} events: one more folded in ${ms.toFixed(1)} ms\n`);
    assert.deepEqual(s.getRequest("r-big"), foldEvents([...events, more]));
  });
});

describe("StateDirCommandSink", () => {
  it("appends to commands.jsonl with id, v and t", () => {
    new StateDirCommandSink(stateDir).append({ cmd: "presence", visible: true });
    const { commands } = readCommands(stateDir, 0);
    assert.equal(commands.length, 1);
    assert.equal(commands[0].cmd, "presence");
    assert.match(commands[0].id, /^c-/);
    assert.match(readFileSync(join(stateDir, "commands.jsonl"), "utf8"), /"visible":true/);
  });

  it("finds a page's send in commands.jsonl, also one appended before it started", () => {
    new StateDirCommandSink(stateDir).append({ cmd: "presence", visible: true, id: pageCommandId("2026-10-15T09:00:00.000Z", "00000000000000aa", 1) });
    const sink = new StateDirCommandSink(stateDir);
    assert.equal(sink.sent("00000000000000aa"), true);
    assert.equal(sink.sent("00000000000000bb"), false);
    sink.append({ cmd: "presence", visible: true, id: pageCommandId("2026-10-15T09:00:00.000Z", "00000000000000bb", 2) });
    assert.equal(sink.sent("00000000000000bb"), true);
  });

  it("lists the commands the orchestrator hasn't run yet, without presence", () => {
    const sink = new StateDirCommandSink(stateDir);
    assert.deepEqual(sink.pending(), []);
    sink.append({ cmd: "dismiss", request: "r-a", key: "k1" });
    writeFileSync(join(stateDir, "commands.cursor.json"), JSON.stringify({ offset: readFileSync(join(stateDir, "commands.jsonl")).length }));
    sink.append({ cmd: "presence", visible: true });
    sink.append({ cmd: "dismiss", request: "r-a", key: "k2" });
    assert.deepEqual(sink.pending(), [{ cmd: "dismiss", request: "r-a", key: "k2" }]);
  });
});
