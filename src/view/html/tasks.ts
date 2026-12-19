// What a try push runs, laid out like Treeherder's job view, rendered from its model (model/tasks.ts) into its row
// when it opens: its folders, its commits (the top of the stack shown), a row per platform, its command and config.
import { html, join, type Html } from "./html.ts";
import { firstOf } from "./pushes.ts";
import type { PushTasks, TaskJob } from "../model/tasks.ts";

export function pushTasksHtml(t: PushTasks): Html {
  const job = (j: TaskJob) => {
    const s = html`<span class="job" title="${j.title}">${j.symbol}</span>`;
    const ran = j.runs.map((r) => html`<a class="job ${r.cls}" href="${r.href}" target="_blank" rel="noopener" title="${j.title}: ${r.result}">${j.symbol}</a>`);
    return join([...ran, ...Array.from({ length: j.pending }, () => s)], " ");
  };
  const tier = (g: { tier: number }) => (g.tier > 1 ? html`<span class="tier">[tier ${g.tier}]</span>` : null);
  const where = t.folders.length
    ? html`<div class="pfolders"><b>${t.folders.length === 1 ? "Folder" : `${t.folders.length} folders`}</b>: ${join(t.folders.map((f) => html`<span class="mono">${f}</span>`), ", ")}</div>`
    : html`<div class="pfolders"><b>All the tests</b> of the selected suites</div>`;
  const commit = (c: { sha: string; subject: string }) => html`<li><span class="mono">${c.sha.slice(0, 12)}</span> ${c.subject}</li>`;
  return html`${where}<ul class="pcommits" title="The commits it would push, newest first">${firstOf(5, t.commits.map(commit))}</ul><table class="jobs">${t.rows.map(
    (row) =>
      html`<tr><th>${row.name} <span class="btype">${row.collection}</span></th><td>${join(
        row.groups.map((g) => (g.symbol ? html`<span class="jgroup">${tier(g)}${g.symbol}( ${join(g.jobs.map(job), " ")} )</span>` : html`${tier(g)}${join(g.jobs.map(job), " ")}`)),
        " ",
      )}</td></tr>`,
  )}</table>
<details class="fold"><summary>Its command and try_task_config.json</summary><pre class="mono command">${t.command}</pre>
<pre class="mono ttc" title="The try_task_config.json it would push">${t.config}</pre></details>`;
}

// An open push's jobs as its row shows them (t: what the page holds for it): read (load) the first time, nothing until
// they arrive, why they couldn't be read once that failed.
export function openTasksHtml(t: PushTasks | string | null | undefined, load: () => void): Html | undefined {
  if (t === undefined) load();
  if (t === undefined || t === null) return undefined;
  return typeof t === "string" ? html`Couldn't load the jobs (${t}): reopen to try again.` : pushTasksHtml(t);
}
