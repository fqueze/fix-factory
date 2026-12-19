// What a work item is about: the failure (its message, its tests, where it failed, laid out like tests.firefox.dev's
// pass/fail table), or the task it names.
import { html, type Html } from "./html.ts";
import { md } from "./md.ts";
import { plural } from "./format.ts";
import type { Failure } from "../model/bodies.ts";

// The failure a group is about: its message, its tests when there are several, and where it failed (its rates are a
// click away).
export function failure(g: Failure): Html {
  if (g.task !== undefined) {
    const body = html`<div class="failure">${g.message}</div>${g.tests.length ? html`<div class="sub">${g.tests.join(", ")}</div>` : null}<div class="testplan">${md(g.task, g.tests)}</div>`;
    return html`<h4 class="part">The work item</h4><div class="partbody">${body}</div>`;
  }
  const tests = g.tests.length > 1 ? g.tests.map((t) => (g.folder && t.startsWith(`${g.folder}/`) ? t.slice(g.folder.length + 1) : t)).join(", ") : null;
  const dashboard = /\.(toml|ini)$/.test(g.tests[0]) ? null : html` · <a href="https://tests.firefox.dev/test.html?test=${encodeURIComponent(g.tests[0])}" target="_blank" rel="noopener">rates on tests.firefox.dev ↗</a>`;
  const rate = g.ratePerWeek === undefined ? null : html` · ${g.ratePerWeek} failures/week`;
  const body = html`<div class="failure">${g.message}</div>${tests ? html`<div class="sub">${tests}</div>` : null}${
    g.configs.length ? html`${configTable(g.configs)}<div class="sub">${plural(g.configs.length, "config")}${rate}${dashboard}</div>` : null
  }`;
  return html`<h4 class="part">The failure</h4><div class="partbody">${body}</div>`;
}

// The harness's words for a failure it retried in a fresh browser, which say nothing on their own.
const RETRIED = /^Test had failures, will retry$/;

// “Failed, then passed when retried in a fresh browser · 3 failures/week · rates on tests.firefox.dev ↗”, then where.
export function failureLine(g: Failure): Html {
  if (g.task !== undefined) return html`<div class="failure">${g.message}</div>`;
  const what = RETRIED.test(g.message) ? "Failed, then passed when retried in a fresh browser" : g.message;
  const rate = g.ratePerWeek === undefined ? null : html` · ${g.ratePerWeek} failures/week`;
  const dashboard = /\.(toml|ini)$/.test(g.tests[0]) ? null : html` · <a href="https://tests.firefox.dev/test.html?test=${encodeURIComponent(g.tests[0])}" target="_blank" rel="noopener">rates on tests.firefox.dev ↗</a>`;
  return html`<div class="failure">${what}${rate}${dashboard}</div>${g.configs.length ? configTable(g.configs) : null}`;
}

export const OSES: [RegExp, string][] = [[/^linux/, "Linux"], [/^macosx/, "macOS"], [/^windows/, "Windows"], [/^android/, "Android"]];
export const BUILDS = ["opt", "debug", "asan", "tsan", "ccov"];

// test-linux2404-64-shippable/opt-mochitest-browser-chrome-swr → Linux, opt, browser-chrome-swr.
export function parseConfig(config: string): { os: string; build: string; suite: string } | undefined {
  const m = /^(?:test-)?([^/]+)\/([a-z]+)-(.+)$/.exec(config);
  const os = m && OSES.find(([re]) => re.test(m[1]))?.[1];
  if (!m || !os) return undefined;
  const variant = /-(asan|tsan|ccov)(?:-|$)/.exec(m[1])?.[1];
  // Chunks are one job, as on tests.firefox.dev.
  return { os, build: variant ?? m[2], suite: m[3].replace(/^mochitest-/, "").replace(/-\d+$/, "") };
}

export function configTable(configs: string[]): Html {
  const parsed = configs.map((c) => ({ c, p: parseConfig(c) }));
  const known = parsed.filter((x) => x.p);
  const oses = OSES.map(([, os]) => os).filter((os) => known.some((x) => x.p!.os === os));
  const rows = [...new Set(known.map((x) => `${x.p!.build} ${x.p!.suite}`))].sort((a, b) => {
    const [ba, sa] = a.split(" ");
    const [bb, sb] = b.split(" ");
    return (BUILDS.indexOf(ba) + 1 || 99) - (BUILDS.indexOf(bb) + 1 || 99) || sa.localeCompare(sb);
  });
  const others = parsed.filter((x) => !x.p).map((x) => x.c);
  return html`${rows.length ? html`<table class="ptable"><thead><tr><th>Job</th>${oses.map((os) => html`<th>${os}</th>`)}</tr></thead><tbody>${rows.map((row) => {
    return html`<tr><td class="mono">${row}</td>${oses.map((os) => {
      const here = known.filter((x) => x.p!.os === os && `${x.p!.build} ${x.p!.suite}` === row).map((x) => x.c);
      return here.length ? html`<td><span class="failbadge" title="${here.join("\n")}">FAIL</span></td>` : html`<td class="none">—</td>`;
    })}</tr>`;
  })}</tbody></table>` : null}${others.length ? html`<div class="sub">${others.join(", ")}</div>` : null}`;
}
