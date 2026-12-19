// What a try push's row shows once opened, rendered from its request's model (model/pushes.ts).
import { html, type Html } from "./html.ts";
import { md } from "./md.ts";
import { plural } from "./format.ts";
import { commandFields } from "./forms.ts";
import { requestUrl } from "./links.ts";
import { lineCounts, diff } from "./diff.ts";
import { BUILDS, OSES, parseConfig } from "./failure.ts";
import { statusText } from "./progress.ts";
import type { BodyEnv } from "./bodies.ts";
import type { DecisionBucket, PushBody, PushExtras, Seg, ShownTest, Since } from "../model/pushes.ts";

// Its goal (said while it waited for you, it stays in sight once you've decided), what it's judged by, what it showed,
// its jobs and command (folded once it's decided), and the box to say what to run instead.
export function pushBody(request: string, p: PushBody, extras: PushExtras, env: BodyEnv): Html {
  return html`${p.purpose ? html`<div class="purpose">${p.purpose}</div>` : null}${p.since ? since(request, p, p.since, extras, env) : null}${p.waiting ? null : analysis(request, p, extras.analysis, env)}${
    p.waiting ? pushJobs(p, env) : html`<details class="fold" data-fold="pushjobs-${p.id}"><summary>Its jobs, commits and command</summary>${pushJobs(p, env)}</details>`
  }${p.revise !== undefined ? reviseBox(request, p) : null}`;
}

// Whether opening it reads its diffs.
export function needsPushExtras(p: PushBody): boolean {
  return p.shows !== undefined || (p.since?.changes?.list.some((c) => c.diff) ?? false);
}

function pushJobs(p: PushBody, env: BodyEnv): Html {
  return p.tasks ? html`<div class="ptasks">${env.tasks?.(p.id) ?? "Loading…"}</div>` : html`<pre class="mono command">${p.command.join(" ")}</pre>`;
}

// The agent that planned it gets what you write, in its session, and plans what replaces it.
function reviseBox(request: string, p: PushBody): Html {
  return html`<form class="cmd revise joined" method="post" action="/api/commands">${commandFields([{ cmd: "revise-push", request, push: p.id }], requestUrl(request))}<textarea name="text" required rows="2" placeholder="What should it run instead? The agent that planned it gets this; what it returns replaces this push and its plan's others still waiting">${p.revise}</textarea><button class="btn small" title="Enter sends; Shift+Enter for a new line">Send</button></form>`;
}

export function segs(list: Seg[], request: string, now: number): Html {
  return html`${list.map((s) => seg(s, request, now))}`;
}

function seg(s: Seg, request: string, now: number): Html {
  switch (s.t) {
    case "text":
      return html`${s.text}`;
    case "a":
      return html`<a href="${s.href}">${s.text}</a>`;
    case "working":
      return html`<span class="working">${s.text}</span>`;
    case "state": {
      const text = html`${statusText(s.status, now)}${s.status.detail ? `: ${s.status.detail}` : null}`;
      return s.href ? html`<a href="${s.href}">${text}</a>` : text;
    }
    case "follow-up":
      return html` <form class="inline cmd" method="post" action="/api/commands">${commandFields([{ cmd: "follow-up", request, push: s.push, patch: s.patch }], requestUrl(request))}<button class="btn small" title="It doesn't go to its author and doesn't keep its patch from landing">Leave as a follow-up</button></form>`;
  }
}

// A list's first n items, the others under "+k more" as its next item: opened, the list goes on in its place.
export function firstOf(n: number, items: Html[], fold?: string): Html {
  return items.length <= n
    ? html`${items}`
    : html`${items.slice(0, n)}<li class="more"><details class="fold rest"${fold ? html` data-fold="${fold}"` : null}><summary>+${items.length - n} more</summary><ul>${items.slice(n)}</ul></details></li>`;
}

const STATUS_LABELS: Record<string, string> = { "not fixed": "not fixed yet", fixed: "fixed since", "patch removed": "gone with the patch that caused it", "pre-existing": "not from the stack: central fails the same way" };

// What it's judged by: what changed in the stack since its previous push (each changed patch's interdiff and what its
// author said it fixes), and that push's regressions with the patch that claims to fix each.
function since(request: string, p: PushBody, s: Since, extras: PushExtras, env: BodyEnv): Html {
  const regression = (g: NonNullable<Since["regressions"]>[number]) =>
    html`<li><div class="clamp1" data-expand title="Click to see all of it">${md(g.failure)}</div><div class="sub clamp1" data-expand title="Click to see all of it">${g.causedBy ? html`broken by ${segs(g.causedBy, request, env.now)} · ` : null}${
      g.fixedBy ? html`fixed by ${segs(g.fixedBy, request, env.now)}: ` : null
    }${g.how}</div>${g.next ? html`<div class="next">→ ${segs(g.next, request, env.now)}</div>` : null}${
      g.tell
        ? html`<form class="cmd inline-tell" method="post" action="/api/commands">${commandFields([{ cmd: "continue", request, item: g.tell.item }], requestUrl(request))}<textarea class="oneline" name="text" required rows="1">${g.tell.text}</textarea><button class="btn small">Tell its author</button></form>`
        : null
    }</li>`;
  const regressions = s.regressions
    ? html`<h4 class="part">The regressions of ${s.push}</h4>${Object.entries(STATUS_LABELS).map(([st, label]) => {
        const these = s.regressions!.filter((g) => g.status === st);
        return these.length ? html`<h5 class="verdict">${label} <span class="count">${these.length}</span>${st === "not fixed" ? html`: this push won't fix them` : null}</h5><ul class="regressions">${these.map(regression)}</ul>` : null;
      })}`
    : null;
  const c = s.changes;
  const list = c
    ? html`<h4 class="part">Changed since ${s.push}${c.prev ? html` (<a href="${c.prev.url}" target="_blank" rel="noopener">${c.prev.text}</a>)` : null}</h4>${
        c.list.length === 0 && c.removed.length === 0
          ? html`<div class="sub">Nothing: the same patches.</div>`
          : html`<ul class="changes">${firstOf(
              5,
              c.list
                .map((x) => {
                  // A changed patch's interdiff, a new one's diff.
                  const text = extras.diffs[x.patch];
                  const head = html`<a href="#patch-${x.patch}">${x.title}</a>${x.said ? html`<div class="sub clamp1" title="${x.said}">${x.said}</div>` : null}`;
                  if (text === undefined) return html`<li><b>${x.status}</b>: ${head}</li>`;
                  // Its interdiff (its diff, for a new one) opens from its "changed", which says how much changed.
                  const { added, removed } = lineCounts(text.split("\n"));
                  return html`<li><details class="fold" data-fold="since-${p.id}-${x.patch}"><summary><b>${x.status}</b> <span class="diffcount" title="${x.status === "new" ? "Its diff" : "Its interdiff"}"><span class="a">+${added}</span> <span class="r">−${removed}</span></span>: ${head}</summary>${diff(text, `since-${p.id}-${x.patch}-diff`)}</details></li>`;
                })
                .concat(c.removed.map((t) => html`<li><b>gone</b>: ${t}</li>`)),
              `since-changed-${p.id}`,
            )}</ul>`
      }`
    : null;
  return html`${regressions}${list}`;
}

const BUCKETS: [DecisionBucket, string][] = [
  ["worked", "Worked on"],
  ["ignored", "Ignored"],
  ["unclear", "Not decided"],
];

// The tests that failed, by what was done with them, and the fixes that held.
function analysis(request: string, p: PushBody, a: PushExtras["analysis"], env: BodyEnv): Html | null {
  if (!a) return null;
  // As try.html counts them: the tests that made a job fail, in every run or in some; then those the harness reran in
  // their job, where they passed (no job failed for them).
  const rerun = a.tests.filter((t) => t.intermittent).length;
  const failed = a.tests.filter((t) => !t.intermittent);
  const some = failed.filter((t) => t.passed).length;
  const tally = a.tests.length
    ? html`<div class="sub tally">${plural(failed.length, "test")} failed${a.running ? " so far" : null}${some ? `: ${failed.length - some} in every run, ${some} in some` : null}${rerun ? `; ${rerun} more failed, then passed when rerun in their job` : null}</div>`
    : null;
  const held = a.held.length
    ? html`<h5 class="verdict">Fixes that held, their tests didn't fail <span class="count">${plural(a.held.length, "fix", "fixes")}</span></h5><ul class="held">${firstOf(5, a.held.map((h) => html`<li class="clamp1">${h.tests} · ${segs(h.fixes, request, env.now)}</li>`), `held-${p.id}`)}</ul>`
    : null;
  const sections = BUCKETS.map(([bucket, title]) => {
    const these = a.tests.filter((t) => t.bucket === bucket);
    if (!these.length) return null;
    const groups = new Map<string, ShownTest[]>();
    for (const t of these) groups.set(t.key, [...(groups.get(t.key) ?? []), t]);
    // The largest first: what most of them came to. One table, a heading row for each decision.
    return html`<h5 class="verdict">${title} <span class="count">${plural(these.length, "test")}</span></h5><table class="fails"><colgroup><col class="c-n"><col class="c-st"><col class="c-os"><col class="c-b"><col></colgroup><tbody>${[...groups.values()].sort((x, y) => y.length - x.length).map(
      (ts) => html`<tr class="dhead"><td colspan="5">${ts.length > 1 ? `${ts.length} ` : null}${segs(ts[0].head, request, env.now)}</td></tr>${ts.map((t) => failRow(t, request, env.now))}`,
    )}</tbody></table>`;
  });
  return html`<h4 class="part">What it showed</h4>${tally}${held}${sections}`;
}

// One row, as try.html shows a test: its failed jobs, its status, where, its test and its first failure message.
function failRow(t: ShownTest, request: string, now: number): Html {
  const msg = t.failures[0];
  const status = msg && /exceeded the timeout threshold/.test(msg) ? ["slow", "SLOW", "It ran past the timeout threshold: slow, not stuck"] : msg && /^Test timed out|TEST-TIMEOUT/i.test(msg) ? ["timeout", "TIMEOUT", "It timed out"] : ["fail", "FAIL", ""];
  const parsed = t.configs.flatMap((c) => parseConfig(c) ?? []);
  const os = OSES.map(([, x]) => x).filter((x) => parsed.some((y) => y.os === x));
  const build = BUILDS.filter((b) => parsed.some((x) => x.build === b));
  const n = t.jobs ?? t.configs.length;
  const count = t.passed ? html`${n}<span class="of">/${n + t.passed}</span>` : html`${n}`;
  const tip = [t.configs.map((c) => c.replace(/^test-/, "")).join(", "), t.evidence].filter(Boolean).join("\n");
  return html`<tr${tip ? html` title="${tip}"` : null}>${n ? html`<td class="n${t.intermittent ? " int" : ""}" title="${t.passed ? `Failed in ${plural(n, "job")}, passed in ${t.passed}` : `Failed in ${plural(n, "job")}`}">${count}</td>` : html`<td class="n"></td>`}<td><span class="st ${status[0]}"${status[2] ? html` title="${status[2]}"` : null}>${status[1]}</span></td><td class="chips">${os.map((x) => html`<span class="fchip os-${x.toLowerCase()}">${x}</span>`)}</td><td class="chips">${build.map((x) => html`<span class="fchip b-${x}">${x}</span>`)}</td><td class="t"><div class="path">${t.path?.includes("/") && !/\.(toml|ini)$/.test(t.path) ? html`<a href="https://tests.firefox.dev/test.html?test=${encodeURIComponent(t.path)}" target="_blank" rel="noopener" title="Its failures on central, on tests.firefox.dev">${t.test}</a>` : t.test}${t.intermittent ? html` <span class="int" title="It passed when retried, everywhere it failed">passed on rerun</span>` : null}</div>${msg ? html`<div class="msg mono clamp1" data-expand title="Click to see all of it">${t.failures.join(" · ")}</div>` : null}${t.why ? html`<div class="why">→ ${segs(t.why, request, now)}</div>` : null}</td></tr>`;
}

