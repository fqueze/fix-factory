// The page looks the same: captures its DOM, normalized, in many clicked states, to compare two versions of the
// UI over the same frozen state (docs/UI.md, "How to compare").
//
//   node src/tools/ui-capture.ts serve --code <checkout> --config <factory.config.json> [--port N]
//       runs <checkout>'s server (foreground) with the clock and free disk space of <stateDir>/frozen.json,
//       HOME=<stateDir>-home, TZ=UTC.
//   node src/tools/ui-capture.ts capture --url http://localhost:4390 --out <dir> [--state <stateDir>] [--only <regex>] [--warm] [--workers N]
//       drives headless Firefoxes (WebDriver BiDi; 32 by default, each its own profile) through the scenarios; writes <scenario>.txt (the DOM, one node a
//       line) and <scenario>.png per scenario, and index.json. --warm (for a server just started) runs them all once
//       first without saving: the old server's first render of a patch lacks its diff stat.
//   node src/tools/ui-capture.ts compare <dirA> <dirB> [--lines N]
//       which scenarios differ, with the first N differing lines of each.
//
// Never sends a command: every request but a GET to the page's own origin is failed by the browser (BiDi network
// interception), and no button but those opening a box on the page (Push to try…, Revise…, a long diff's) is clicked.
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const FIREFOX =
  process.env.UI_CAPTURE_FIREFOX ?? "/build/mozilla/obj-opt/dist/bin/firefox";
const BIDI_PORT = Number(process.env.UI_CAPTURE_BIDI_PORT ?? 4396);
const DEFAULT_STATE = "/build/fix-factory/artifacts/ui-state";
const VIEWPORT = { width: 1400, height: 1000 };
// Per scenario: the folds opened, in batches, in document order, a few hundred at most (as many as the baseline's).
const MAX_CLICKS = 300;
// How long the page stays unchanged, nothing in flight, to be taken as settled.
const QUIET_MS = 150;
const WORKERS = 32;

// Requests chosen for their variety (kind, step, size, split), by id; those missing from the state are skipped.
const REQUESTS: Record<string, string> = {
  "burndown-big-verify": "r-20261126-flakiness-burndown-toolkit-components-ex",
  "burndown-landing": "r-20261116-flakiness-burndown-browser-components-pr",
  "burndown-done-empty": "r-20261126-flakiness-burndown-webextension-preset",
  "burndown-done": "r-20261126-flakiness-burndown-browser-webextensions",
  "plan-metabug": "r-20261201-xpcshell-harness-and-content-process",
  "plan-landing": "r-20261207-xpcshell-remove-run-sequentially-priorit",
  "plan-landing-2": "r-20261212-tiny-flaky-test-fixes-from",
  "plan-done": "r-20261216-fix-tests-losing-weakly",
  "plan-done-split-from": "r-20261203-fixed-ports-keeping-tests",
  "try-split": "r-20261021-a-try-push-at",
  "try-verify-split-from": "r-20261202-intermittent-failures-found-in",
  "try-landing": "r-20261211-tsan-profiler-failures-on-mochitest-xpcs",
  unrouted: "r-20261216-find-and-fix-code",
};

// ---------------------------------------------------------------------------------------------------------------
// serve

// Node preload for the server: Date frozen at frozen.json's time, the disk's free space at its value.
function serverPreload(frozenFile: string): string {
  return `data:text/javascript,${encodeURIComponent(`
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const f = JSON.parse(fs.readFileSync(${JSON.stringify(frozenFile)}, "utf8"));
const T = Date.parse(f.now);
const D = Date;
globalThis.Date = class extends D { constructor(...a) { if (a.length === 0) super(T); else super(...a); } static now() { return T; } };
const statfsSync = fs.statfsSync;
fs.statfsSync = function (p, o) {
  const s = statfsSync.call(this, p, o);
  const big = typeof s.bsize === "bigint";
  return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { bavail: big ? BigInt(Math.floor(f.freeBytes / Number(s.bsize))) : Math.floor(f.freeBytes / s.bsize) });
};
syncBuiltinESMExports();
`)}`;
}

function serve(args: string[]): void {
  const { values } = parseArgs({
    args,
    options: {
      code: { type: "string" },
      config: { type: "string" },
      port: { type: "string" },
    },
  });
  if (!values.code || !values.config)
    throw new Error("serve --code <checkout> --config <file> [--port N]");
  const config = JSON.parse(readFileSync(values.config, "utf8")) as {
    stateDir: string;
  };
  const frozen = join(config.stateDir, "frozen.json");
  if (!existsSync(frozen))
    throw new Error(`${frozen} missing: freeze the state first`);
  const child = spawn(
    process.execPath,
    [
      "--import",
      serverPreload(frozen),
      join(resolve(values.code), "src/server/main.ts"),
      ...(values.port ? ["--port", values.port] : []),
    ],
    {
      cwd: resolve(values.code),
      stdio: "inherit",
      env: {
        ...process.env,
        FACTORY_CONFIG: resolve(values.config),
        HOME: `${config.stateDir}-home`,
        TZ: "UTC",
      },
    },
  );
  const stop = () => child.kill();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  child.on("exit", (code) => process.exit(code ?? 1));
}

// ---------------------------------------------------------------------------------------------------------------
// WebDriver BiDi

export class Bidi {
  private ws: WebSocket;
  private next = 1;
  private waiting = new Map<
    number,
    { resolve: (v: any) => void; reject: (e: Error) => void }
  >();
  private handlers = new Map<string, (params: any) => void>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (m) => {
      const msg = JSON.parse(String(m.data));
      if (msg.type === "event")
        return this.handlers.get(msg.method)?.(msg.params);
      const w = this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id);
      if (msg.type === "success") w.resolve(msg.result);
      else w.reject(new Error(`${msg.error}: ${msg.message}`));
    });
  }

  static open(url: string): Promise<Bidi> {
    return new Promise((ok, fail) => {
      const ws = new WebSocket(url);
      ws.addEventListener("open", () => ok(new Bidi(ws)));
      ws.addEventListener("error", () =>
        fail(new Error(`can't connect to ${url}`)),
      );
    });
  }

  send(method: string, params: object = {}): Promise<any> {
    const id = this.next++;
    this.ws.send(JSON.stringify({ id, method, params }));
    if (process.env.UI_CAPTURE_DEBUG) console.error(`> ${method}`);
    return new Promise((resolve, reject) => {
      // Nothing takes this long but a page that never settles.
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`${method}: no answer in 5 min`));
      }, 300_000);
      this.waiting.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
    });
  }

  on(method: string, handler: (params: any) => void): void {
    this.handlers.set(method, handler);
  }

  close(): void {
    this.ws.close();
  }
}

export async function startFirefox(port = BIDI_PORT): Promise<{
  proc: ChildProcess;
  profile: string;
  url: string;
}> {
  const profile = mkdtempSync(join(tmpdir(), "ui-capture-"));
  writeFileSync(
    join(profile, "user.js"),
    [
      ["browser.shell.checkDefaultBrowser", false],
      ["browser.startup.homepage_override.mstone", "ignore"],
      ["browser.startup.page", 0],
      ["datareporting.policy.dataSubmissionEnabled", false],
      ["toolkit.telemetry.reportingpolicy.firstRun", false],
      ["app.update.disabledForTesting", true],
      ["browser.aboutwelcome.enabled", false],
      ["ui.prefersReducedMotion", 1],
      ["layout.css.prefers-color-scheme.content-override", 1],
      ["intl.accept_languages", "en-US"],
      ["intl.locale.requested", "en-US"],
    ]
      .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`)
      .join("\n"),
  );
  const proc = spawn(
    FIREFOX,
    [
      "--headless",
      "--no-remote",
      "--profile",
      profile,
      "--remote-debugging-port",
      String(port),
      "about:blank",
    ],
    {
      env: {
        ...process.env,
        MOZ_HEADLESS: "1",
        TZ: "UTC",
        LANG: "en_US.UTF-8",
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  const url = await new Promise<string>((ok, fail) => {
    let err = "";
    const timer = setTimeout(
      () => fail(new Error(`Firefox didn't start:\n${err}`)),
      60_000,
    );
    proc.stderr!.on("data", (d: Buffer) => {
      err += d.toString();
      const m = /WebDriver BiDi listening on (ws:\/\/\S+)/.exec(err);
      if (m) {
        clearTimeout(timer);
        ok(m[1]);
      }
    });
    proc.on("exit", () => fail(new Error(`Firefox exited:\n${err}`)));
  });
  return { proc, profile, url: `${url.replace(/\/$/, "")}/session` };
}

// ---------------------------------------------------------------------------------------------------------------
// In the page

// Before the page's scripts: its clock frozen, its fetches and DOM changes watched, to say when it's quiet: no fetch in
// flight, the DOM unchanged for a window since the last of either (WAIT_QUIET), the document loaded.
const PRELOAD = `(T) => {
  const D = Date;
  window.Date = class extends D { constructor(...a) { if (a.length === 0) super(T); else super(...a); } static now() { return T; } };
  const q = (window.__uiq = { pending: 0, waiters: [], window: 0, timer: 0 });
  q.settle = () => {
    if (q.pending) return;
    if (document.readyState !== "complete") return window.addEventListener("load", q.poke, { once: true });
    q.waiters.splice(0).forEach((ok) => ok("quiet"));
  };
  q.poke = () => {
    clearTimeout(q.timer);
    if (!q.pending && q.waiters.length) q.timer = setTimeout(q.settle, q.window);
  };
  const f = window.fetch;
  window.fetch = function (...a) {
    q.pending++;
    q.poke();
    const p = f.apply(this, a);
    const done = () => { q.pending--; q.poke(); };
    p.then(done, done);
    return p;
  };
  new MutationObserver(q.poke).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
}`;

// Resolves once the page is quiet for ms (PRELOAD), or after 3 min.
const WAIT_QUIET = `(ms) => new Promise((ok) => {
  const q = window.__uiq;
  const give = setTimeout(() => ok("timeout"), 180000);
  q.window = ms;
  q.waiters.push((r) => { clearTimeout(give); ok(r); });
  q.poke();
})`;

// The DOM, one node a line: elements with their attributes sorted (classes too), the state scripts set (a field's
// value, a box's checked) as attributes; text trimmed (kept as is where white space shows); white space between
// elements only where it takes room on the page; comments and scripts' text left out.
const DUMP = `() => {
  const out = [];
  const range = document.createRange();
  const preWs = new Set(["pre", "pre-wrap", "pre-line", "break-spaces"]);
  function attrs(el) {
    const a = [];
    for (const at of el.attributes) {
      let v = at.value;
      if (at.name === "class") v = v.split(/\\s+/).filter(Boolean).sort().join(" ");
      a.push([at.name, v]);
    }
    if ((el.localName === "input" || el.localName === "textarea" || el.localName === "select") && el.value !== (el.getAttribute("value") ?? (el.localName === "textarea" ? el.defaultValue : ""))) a.push([":value", el.value]);
    if (el.localName === "input" && (el.type === "checkbox" || el.type === "radio") && el.checked !== el.hasAttribute("checked")) a.push([":checked", String(el.checked)]);
    a.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
    return a.map(([k, v]) => " " + k + "=" + JSON.stringify(v)).join("");
  }
  function walk(node, depth) {
    const pad = "  ".repeat(depth);
    for (const c of node.childNodes) {
      if (c.nodeType === 1) {
        out.push(pad + "<" + c.localName + attrs(c) + ">");
        if (c.localName === "script" || c.localName === "template" || c.localName === "iframe") continue;
        walk(c, depth + 1);
      } else if (c.nodeType === 3) {
        const t = c.data;
        const parent = c.parentElement;
        if (parent && preWs.has(getComputedStyle(parent).whiteSpace)) {
          if (t !== "") out.push(pad + JSON.stringify(t));
        } else if (t.trim() !== "") {
          out.push(pad + JSON.stringify(t.replace(/\\s+/g, " ").trim()));
        } else if (t !== "") {
          range.selectNodeContents(c);
          if (range.getBoundingClientRect().width > 0) out.push(pad + '" "');
        }
      }
    }
  }
  out.push("<html" + attrs(document.documentElement) + ">");
  walk(document.documentElement, 1);
  return out.join("\\n");
}`;

// Opens every closed fold under root (details but menus and the test plans' panel, folded sections, clipped diffs,
// clamped texts not in a summary) that isn't inside a closed one: one click each, all of them at once. Returns how many.
const OPEN_FOLDS = `(rootSel, max) => {
  const root = rootSel ? document.querySelector(rootSel) : document;
  if (!root) return 0;
  const inClosed = (el) => { for (let d = el.parentElement && el.parentElement.closest("details"); d; d = d.parentElement && d.parentElement.closest("details")) if (!d.open) return true; return false; };
  const inOtherRequest = (el) => !rootSel && el.closest("details.req");
  // Each fold once: one the page closes again (rendered closed by its refresh) isn't clicked round after round.
  const done = (window.__uiClicked ||= new Set());
  const keyOf = (el) => { if (el.matches("[data-expand]")) return null; const r = el.closest("[data-request]"); const f = el.closest("[data-fold]"); return f ? (r ? r.dataset.request : "") + " " + f.dataset.fold + " " + el.localName + "." + el.className : null; };
  const seen = (window.__uiSeen ||= new WeakSet());
  let n = 0;
  const click = (el) => {
    if (n >= max || seen.has(el)) return;
    const k = keyOf(el);
    if (k !== null && done.has(k)) return;
    seen.add(el);
    if (k !== null) done.add(k);
    el.click();
    n++;
  };
  for (const d of root.querySelectorAll("details:not([open])")) {
    if (d.matches(".menu, .tp-panel, .menu *") || inClosed(d) || inOtherRequest(d) || d.closest(".tp-panel")) continue;
    const s = d.querySelector(":scope > summary");
    if (s) click(s);
  }
  for (const s of root.querySelectorAll(".sec.folded[data-fold] > h3.sec-head")) if (!inClosed(s) && !inOtherRequest(s) && !s.closest(".tp-panel")) click(s);
  for (const b of root.querySelectorAll(".clip:not(.shown) > .clip-toggle")) if (!inClosed(b) && !inOtherRequest(b) && !b.closest(".tp-panel")) click(b);
  for (const e of root.querySelectorAll("[data-expand]:not(.open)")) if (!e.closest("summary, a, .tp-panel") && !inClosed(e) && !inOtherRequest(e)) click(e);
  return n;
}`;

// Clicks each of these (buttons that only open a box on the page), once.
const CLICK_ALL = `(rootSel, sel) => {
  const root = document.querySelector(rootSel);
  if (!root) return 0;
  let n = 0;
  for (const el of root.querySelectorAll(sel)) { if (el.closest("form") && el.type !== "button") continue; el.click(); n++; }
  return n;
}`;

const LINKS = `(rootSel) => Array.from((document.querySelector(rootSel || "html") || document).querySelectorAll("a[href]")).map((a) => a.href)`;

// ---------------------------------------------------------------------------------------------------------------
// capture

interface Scenario {
  name: string;
  path: string;
  // Clicks after the page is quiet; returns notes for the dump's header.
  act?: (p: Page) => Promise<string[]>;
  // Links found on the page, for scenarios of their own.
  links?: (hrefs: string[]) => void;
  root?: string;
}

class Page {
  readonly bidi: Bidi;
  readonly context: string;
  constructor(bidi: Bidi, context: string) {
    this.bidi = bidi;
    this.context = context;
  }
  async call(fn: string, ...args: unknown[]): Promise<any> {
    const r = await this.bidi.send("script.callFunction", {
      functionDeclaration: fn,
      target: { context: this.context },
      awaitPromise: true,
      arguments: args.map(local),
      resultOwnership: "none",
    });
    if (r.type === "exception")
      throw new Error(`in the page: ${r.exceptionDetails.text}`);
    return deserialize(r.result);
  }
  quiet(ms = QUIET_MS): Promise<string> {
    return this.call(WAIT_QUIET, ms);
  }
  async openAll(root: string | null): Promise<string[]> {
    let total = 0;
    for (let round = 0; total < MAX_CLICKS; round++) {
      const n = await this.call(OPEN_FOLDS, root, MAX_CLICKS - total);
      if (!n) return [`opened ${total} folds in ${round} rounds`];
      total += n;
      const q = await this.quiet();
      if (q !== "quiet")
        return [`opened ${total} folds; not quiet after round ${round}`];
    }
    return [`opened ${total} folds: capped at ${MAX_CLICKS}`];
  }
}

function local(v: unknown): object {
  if (v === null || v === undefined) return { type: "null" };
  if (typeof v === "string") return { type: "string", value: v };
  if (typeof v === "number") return { type: "number", value: v };
  if (typeof v === "boolean") return { type: "boolean", value: v };
  throw new Error(`can't pass ${typeof v}`);
}

function deserialize(r: any): any {
  if (r.type === "array") return r.value.map(deserialize);
  if (r.type === "null" || r.type === "undefined") return null;
  return r.value;
}

// What changes from one run to the next though the page doesn't: the server's boot id, the page's fetch order, ports.
function normalize(dom: string): string {
  return dom
    .replace(/ data-boot="[^"]*"/g, ' data-boot="BOOT"')
    .replace(/ data-seq="[^"]*"/g, "")
    .replace(/\b(localhost|127\.0\.0\.1|\[::1\]):\d{2,5}\b/g, "$1:PORT");
}

function requestScenarios(
  short: string,
  id: string,
  add: (s: Scenario) => void,
): void {
  // The full page with that request open (its own page, /requests/<id>, shows it alone, without the others).
  const path = `/#${encodeURIComponent(`r ${id}`)}`;
  const root = `[data-request="${id}"]`;
  add({ name: `req-${short}-first`, path, root });
  // The pages its links open: the first of each kind.
  const pages = (hrefs: string[]) => {
    const seen = new Set<string>();
    for (const h of hrefs) {
      const u = new URL(h);
      const m =
        /^\/requests\/[^/]+\/(stacks\/[^/]+\/review|patches\/[^/]+\/view|pushes\/[^/]+\/view|items\/[^/]+\/debug|review\/[0-9a-f]{40}|items\/[^/]+\/files\/[a-z]+|items\/[^/]+\/file)$/.exec(
          u.pathname,
        );
      if (!m) continue;
      const parts = m[1].split("/");
      const kind =
        parts[0] === "review"
          ? "commit-review"
          : parts.length === 2
            ? "item-file"
            : `${parts[0].replace(/e?s$/, "")}-${parts.slice(2).join("-")}`;
      if (seen.has(kind)) continue;
      seen.add(kind);
      add({ name: `req-${short}-page-${kind}`, path: u.pathname + u.search });
    }
  };
  add({
    name: `req-${short}-open`,
    path,
    root,
    act: (p) => p.openAll(root),
    links: pages,
  });
  add({
    name: `req-${short}-testplans`,
    path,
    root,
    act: async (p) => {
      const n = await p.call(
        CLICK_ALL,
        root,
        "details.tp-panel:not([open]) > summary",
      );
      await p.quiet();
      return [`opened ${n} test plans panels`];
    },
  });
  add({
    name: `req-${short}-boxes`,
    path,
    root,
    act: async (p) => {
      const n = await p.call(
        CLICK_ALL,
        root,
        "button[data-ask-push][type=button], button[data-revise][type=button]",
      );
      await p.quiet();
      return [`clicked ${n} Push to try… and Revise… buttons`];
    },
  });
}

async function capture(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      url: { type: "string" },
      out: { type: "string" },
      state: { type: "string" },
      only: { type: "string" },
      warm: { type: "boolean" },
      workers: { type: "string" },
    },
  });
  if (!values.url || !values.out)
    throw new Error(
      "capture --url <base> --out <dir> [--state <stateDir>] [--only <regex>]",
    );
  const base = new URL(values.url);
  const out = resolve(values.out);
  const frozen = JSON.parse(
    readFileSync(join(values.state ?? DEFAULT_STATE, "frozen.json"), "utf8"),
  ) as { now: string };
  const only = values.only ? new RegExp(values.only) : null;
  const present = new Set(
    readdirSync(join(values.state ?? DEFAULT_STATE, "requests")),
  );
  mkdirSync(out, { recursive: true });

  const queue: Scenario[] = [];
  const names = new Set<string>();
  const add = (s: Scenario) => {
    if (names.has(s.name) || (only && !only.test(s.name))) return;
    names.add(s.name);
    queue.push(s);
    added();
  };
  add({
    name: "overview",
    path: "/",
    links: (hrefs) => {
      for (const h of hrefs) {
        const u = new URL(h);
        if (u.origin === base.origin && u.pathname === "/feedback")
          add({
            name: `feedback-${u.searchParams.get("target") ?? "factory"}`,
            path: u.pathname + u.search,
          });
      }
    },
  });
  add({ name: "overview-open", path: "/", act: (p) => p.openAll(null) });
  add({ name: "feedback-factory", path: "/feedback" });
  // Every agent's feedback page, by its file in the state.
  for (const f of readdirSync(join(values.state ?? DEFAULT_STATE, "feedback"))
    .filter((f) => f.endsWith(".md"))
    .sort()) {
    const target = f.slice(0, -3);
    add({
      name: `feedback-${target}`,
      path: `/feedback?target=${encodeURIComponent(target)}`,
    });
  }
  for (const [short, id] of Object.entries(REQUESTS)) {
    if (present.has(id)) requestScenarios(short, id, add);
    else console.error(`skipped ${short}: no request ${id}`);
  }

  // The browsers, each with a profile of its own, sharing the scenarios: one may add more (the links it found) while
  // the others run.
  const browsers = await Promise.all(Array.from({ length: Number(values.workers ?? WORKERS) }, () => browser(base, frozen.now)));
  const index: Record<string, { path: string; notes: string[]; ms: number }> = {};
  let at = 0;
  let busy = 0;
  const waiting: (() => void)[] = [];
  const wake = () => waiting.splice(0).forEach((ok) => ok());
  added = wake;
  const take = async (): Promise<Scenario | undefined> => {
    for (;;) {
      if (at < queue.length) {
        busy++;
        return queue[at++];
      }
      if (!busy) {
        wake();
        return undefined;
      }
      await new Promise<void>((ok) => waiting.push(ok));
    }
  };
  try {
    // --warm: every scenario once first, nothing written. The old server computes a patch's diff stat (+12 −3) in
    // the background and shows it from the next render on: a cold server's first renders lack some.
    for (let pass = values.warm ? 0 : 1; pass < 2; pass++) {
      at = 0;
      let n = 0;
      const save = pass === 1;
      await Promise.all(
        browsers.map(async (b) => {
          for (let s = await take(); s; s = await take()) {
            try {
              const r = await b.run(s, base, out, save);
              if (r) index[s.name] = { path: r.path, notes: r.notes, ms: r.ms };
              console.error(`${save ? "" : "warming "}[${++n}/${queue.length}] ${s.name}${r ? ` ${r.ms} ms ${r.chars ?? ""} chars` : ""}${r?.notes.length ? ": " + r.notes.join("; ") : ""}`);
            } finally {
              busy--;
              wake();
            }
          }
        }),
      );
    }
    // Merged with an earlier capture's (one of --only some scenarios).
    const indexFile = join(out, "index.json");
    const earlier = existsSync(indexFile) ? (JSON.parse(readFileSync(indexFile, "utf8")) as typeof index) : {};
    const sorted = Object.fromEntries(Object.entries({ ...earlier, ...index }).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
    writeFileSync(indexFile, JSON.stringify(sorted, null, 1) + "\n");
  } finally {
    await Promise.all(browsers.map((b) => b.close()));
  }
}

// What add calls once it added a scenario (wakes the browsers waiting for one).
let added = () => {};

// A headless Firefox of its own, driven over BiDi: only GETs to the page's own server go through (no command, no
// presence, nothing from elsewhere), the page's clock frozen at now.
async function browser(base: URL, now: string) {
  const ff = await startFirefox(0);
  const bidi = await Bidi.open(ff.url);
  await bidi.send("session.new", { capabilities: {} });
  await bidi.send("session.subscribe", { events: ["network.beforeRequestSent"] });
  await bidi.send("network.addIntercept", { phases: ["beforeRequestSent"] });
  const blocked: string[] = [];
  bidi.on("network.beforeRequestSent", (p) => {
    if (!p.isBlocked) return;
    const u = new URL(p.request.url);
    const ok = u.origin === base.origin && (p.request.method === "GET" || p.request.method === "HEAD");
    if (!ok) blocked.push(`${p.request.method} ${u.origin === base.origin ? u.pathname : u.origin}`);
    bidi.send(ok ? "network.continueRequest" : "network.failRequest", { request: p.request.request }).catch(() => {});
  });
  await bidi.send("script.addPreloadScript", { functionDeclaration: `() => (${PRELOAD})(${Date.parse(now)})` });
  return {
    // A scenario: its dump and screenshot written when save, what it says for the index.
    async run(s: Scenario, base: URL, out: string, save: boolean): Promise<{ path: string; notes: string[]; ms: number; chars?: number } | undefined> {
      const t0 = Date.now();
      // Each in a context of its own: no cookie nor storage from the one before.
      const { userContext } = await bidi.send("browser.createUserContext", {});
      const { context } = await bidi.send("browsingContext.create", { type: "tab", userContext });
      try {
        await bidi.send("browsingContext.setViewport", { context, viewport: VIEWPORT });
        const page = new Page(bidi, context);
        blocked.length = 0;
        await bidi.send("browsingContext.navigate", { context, url: new URL(s.path, base).href, wait: "complete" });
        const notes: string[] = [];
        if ((await page.quiet()) !== "quiet") notes.push("not quiet after loading");
        if (s.act) notes.push(...(await s.act(page)));
        if ((await page.quiet()) !== "quiet") notes.push("not quiet before the dump");
        if (s.links) s.links(await page.call(LINKS, s.root ?? null));
        const dom = normalize(await page.call(DUMP));
        // Which requests were refused says what the page tried, which may differ (presence): not in the dump.
        notes.push(...[...new Set(blocked)].sort().map((b) => `refused: ${b}`));
        if (!save) return undefined;
        writeFileSync(join(out, `${s.name}.txt`), `# ${s.path}\n${dom}\n`);
        try {
          const shot = await bidi.send("browsingContext.captureScreenshot", { context, origin: "document" });
          writeFileSync(join(out, `${s.name}.png`), Buffer.from(shot.data, "base64"));
        } catch {
          const shot = await bidi.send("browsingContext.captureScreenshot", { context, origin: "viewport" });
          writeFileSync(join(out, `${s.name}.png`), Buffer.from(shot.data, "base64"));
          notes.push("screenshot: the viewport only");
        }
        return { path: s.path, notes, ms: Date.now() - t0, chars: dom.length };
      } catch (e) {
        return { path: s.path, notes: [`failed: ${(e as Error).message}`], ms: Date.now() - t0 };
      } finally {
        await bidi.send("browsingContext.close", { context }).catch(() => {});
        await bidi.send("browser.removeUserContext", { userContext }).catch(() => {});
      }
    },
    async close(): Promise<void> {
      await bidi.send("browser.close", {}).catch(() => {});
      bidi.close();
      ff.proc.kill();
      rmSync(ff.profile, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// compare

function compare(args: string[]): void {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { lines: { type: "string" } },
  });
  if (positionals.length !== 2)
    throw new Error("compare <dirA> <dirB> [--lines N]");
  const [a, b] = positionals.map((p) => resolve(p));
  const max = Number(values.lines ?? 20);
  const list = (d: string) =>
    new Set(
      readdirSync(d)
        .filter((f) => f.endsWith(".txt"))
        .map((f) => f.slice(0, -4)),
    );
  const la = list(a);
  const lb = list(b);
  let differ = 0;
  for (const n of [...new Set([...la, ...lb])].sort()) {
    if (!la.has(n) || !lb.has(n)) {
      console.log(`${n}: only in ${la.has(n) ? a : b}`);
      differ++;
      continue;
    }
    const ta = comparable(readFileSync(join(a, `${n}.txt`), "utf8"));
    const tb = comparable(readFileSync(join(b, `${n}.txt`), "utf8"));
    const pa = join(a, `${n}.png`);
    const pb = join(b, `${n}.png`);
    const shot =
      existsSync(pa) &&
      existsSync(pb) &&
      !readFileSync(pa).equals(readFileSync(pb))
        ? " (screenshots differ)"
        : "";
    if (ta === tb) {
      console.log(`${n}: same${shot}`);
      continue;
    }
    differ++;
    const d = diffLines(ta.split("\n"), tb.split("\n"));
    console.log(`${n}: DIFFERS, ${d.count} lines${shot}`);
    for (const l of d.lines.slice(0, max)) console.log(`  ${l}`);
  }
  console.log(differ ? `${differ} scenarios differ` : "all the same");
  process.exitCode = differ ? 1 : 0;
}

// What the rewrite adds that shows nothing: its scripts, and the attributes its renderer keys parts by.
function comparable(dom: string): string {
  return dom
    .split("\n")
    .filter((l) => !/^\s*<script[ >]/.test(l))
    .join("\n")
    .replace(/ data-(view|legacy)="[^"]*"/g, "")
    // A closed fold's placeholder: the server's fragment it was filled from, before the page rendered folds itself.
    .replace(/(<div class="lazy") data-src="[^"]*"/g, "$1")
    // A try push's jobs, as the old client.js marked them loaded.
    .replace(/(<div class="ptasks") data-loaded="1"/g, "$1")
    // An agent's conversation as the old client.js kept its text, to tell a change.
    .replace(/(<div class="activity") data-text="(?:[^"\\]|\\.)*"/g, "$1")
    // The server's port, in a link to the profiler (where the profile is), from another port than the other run's.
    .replace(/(localhost|127\.0\.0\.1)%3A\d{2,5}(?!\d)/g, "$1%3APORT");
}

// A line diff: the common start and end set aside, then an LCS on what's left (or, too big for one, the start of
// what's left side by side).
function diffLines(
  x: string[],
  y: string[],
): { count: number; lines: string[] } {
  let s = 0;
  while (s < x.length && s < y.length && x[s] === y[s]) s++;
  let e = 0;
  while (
    e < x.length - s &&
    e < y.length - s &&
    x[x.length - 1 - e] === y[y.length - 1 - e]
  )
    e++;
  const xa = x.slice(s, x.length - e);
  const ya = y.slice(s, y.length - e);
  const lines: string[] = [];
  if (xa.length * ya.length > 25_000_000) {
    for (let i = 0; i < 50 && (i < xa.length || i < ya.length); i++) {
      if (i < xa.length) lines.push(`${s + i + 1}- ${xa[i]}`);
      if (i < ya.length) lines.push(`${s + i + 1}+ ${ya[i]}`);
    }
    return { count: xa.length + ya.length, lines };
  }
  const n = xa.length;
  const m = ya.length;
  const t = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      t[i][j] =
        xa[i] === ya[j]
          ? t[i + 1][j + 1] + 1
          : Math.max(t[i + 1][j], t[i][j + 1]);
  let i = 0;
  let j = 0;
  let count = 0;
  while (i < n || j < m) {
    if (i < n && j < m && xa[i] === ya[j]) {
      i++;
      j++;
    } else if (j < m && (i === n || t[i][j + 1] >= t[i + 1][j])) {
      lines.push(`${s + i + 1}+ ${ya[j++]}`);
      count++;
    } else {
      lines.push(`${s + i + 1}- ${xa[i++]}`);
      count++;
    }
  }
  return { count, lines };
}

// ---------------------------------------------------------------------------------------------------------------

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "serve") serve(rest);
  else if (cmd === "capture") await capture(rest);
  else if (cmd === "compare") compare(rest);
  else {
    process.stderr.write(
      "node src/tools/ui-capture.ts serve|capture|compare … (see its header)\n",
    );
    process.exitCode = 2;
  }
}
