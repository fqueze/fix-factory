// A review page's annotations (the contract is md-viewer's README): for each commit of the page, its review status,
// what you can do on it (approve, give its bug's number), its bug to file linked from its title, its test plan, and
// the comments made on it before: yours, its Phabricator reviewers' (with the factory's draft replies) and the
// critical reviews' findings. An earlier comment was made on an earlier version of the patch: its line is carried to
// this version through the diff between the two, and it's outdated when that line changed.
import { spawnSync } from "node:child_process";
import { REVIEW_STATUS_LABELS, REVIEW_STATUS_TOOLTIPS, reviewStatus, type Fingerprint } from "../state/approval.ts";
import { patchFindings } from "../state/findings.ts";
import { isAnswered } from "../state/landing.ts";
import { sameBugDraft } from "../state/meta-bug.ts";
import type { BugDraft, JobId, PatchId, PatchView, RequestState, ReviewAnchor, ReviewResponse } from "../types.ts";
import { descriptionLeftOut, hasBug, jobsOf, renderScope, scoped } from "../view/model/common.ts";
import { bugUrl, phabUrl } from "../view/html/links.ts";
import { SEND_LABEL } from "../view/html/review.ts";
import { CATEGORY_EMOJI, capitalized, frontmatter, remarkupToMarkdown } from "../view/html/remarkup.ts";

export interface AnnotationComment {
  id: string;
  anchor: ReviewAnchor;
  author: string;
  date?: string;
  badges?: { text: string; tone?: "critical" | "major" | "minor" | "nit" | "neutral"; icon?: string }[]; // beside its author
  body: string;
  sourceUrl?: string;
  outdated: boolean;
  draftReply?: string;
  context?: { n: number; text: string; here: boolean }[]; // outdated: the lines it was made on, in that version
  replies?: { author: string; date?: string; body: string }[];
  state: "open" | "done" | "addressed" | "ignored";
  responses: ReviewResponse["response"][];
}

export { SEND_LABEL };

export interface CommitAnnotation {
  draftKey: string; // what stack-viewer keeps your drafts under: the patch, whatever its sha
  status?: { kind: "approved" | "changed" | "unreviewed"; label: string; tooltip: string }; // none once on Phabricator: resubmitted from its interdiff
  sections: { id: string; title: string; markdown: string }[];
  titleLinks: { text: string; href: string; tooltip?: string; label?: string; tone?: "attention" }[];
  history: { date: string; author: string; action: string; kind: "accept" | "request-changes" | "update" | "comment" }[];
  // Under its title: its bug to file, as the request page's box shows it.
  panels: { id: "bug"; tone: "attention"; markdown: string; details: { label: string; markdown: string; copy: boolean }[]; input: { id: "bug-draft"; placeholder: string; button: string } }[];
  actions: ({ id: "approve" | "send"; label: string; kind: "button"; at: "end"; tone?: "positive"; tooltip: string })[];
  comments: AnnotationComment[];
}

export interface Annotations {
  open?: string; // the commit the page opens on: the first left for you to review
  title?: string; // stack-viewer's header in place of the range and the folder
  commits: Record<string, CommitAnnotation>;
}

export interface AnnotationIo {
  git: (args: string[]) => string | undefined; // in the repo; undefined when git fails
  fingerprint: Fingerprint;
  report: (job: JobId) => unknown;
  bugUrl: (draft: BugDraft) => string; // its prefilled enter_bug.cgi
  // `build`'s result once git has answered what it asks (git-answers.ts), without blocking; by default `build()`.
  ready?: <T>(build: () => T) => Promise<T>;
}

// The annotations of a page's commits, built once git answered what they ask.
export function annotationsReady(r: RequestState, commits: Record<string, PatchId>, io: AnnotationIo, title?: string): Promise<Annotations> {
  const build = () => buildAnnotations(r, commits, io, title);
  return io.ready ? io.ready(build) : Promise.resolve(build());
}

// Commits by full sha, each with its patch.
export function buildAnnotations(r: RequestState, commits: Record<string, PatchId>, io: AnnotationIo, title?: string): Annotations {
  const lines = lineMapper(io.git);
  const out: Annotations = { ...(title ? { title } : {}), commits: {} };
  // What the commits ask of the request's jobs is worked out once for all of them.
  renderScope(() => {
    for (const [sha, id] of Object.entries(commits)) out.commits[sha] = commitAnnotation(r, r.patches[id], sha, io, lines);
  });
  return out;
}

export function commitAnnotation(r: RequestState, p: PatchView, sha: string, io: AnnotationIo, lines = lineMapper(io.git)): CommitAnnotation {
  const kind = reviewStatus({ sha, approved: p.approved }, io.fingerprint);
  // Patches sharing a bug draft have it filed once, from the first one (its number goes in each).
  const toFile = !hasBug(p) && p.bugDraft !== undefined && sameBugDraft(r, p.id)[0].id === p.id;
  const placeholder = /\bBug X+\b/.exec(p.title)?.[0];
  const testPlan = p.testPlan ?? p.testPlanSent?.text;
  return {
    // Your unsent comments are kept under it: the patch's commit gets a new sha whenever the stack is rewritten.
    draftKey: `${r.id}:${p.id}`,
    // Once on Phabricator, a version changed since is resubmitted from its interdiff: it has no Approve, and what it
    // shows is whether you approved it, or an earlier version.
    ...(p.revision === undefined || kind === "approved"
      ? { status: { kind, label: REVIEW_STATUS_LABELS[kind], tooltip: REVIEW_STATUS_TOOLTIPS[kind] } }
      : kind === "changed"
        ? { status: { kind, label: "You approved an earlier version", tooltip: "Changed since you approved it: resubmitted with its interdiff" } }
        : {}),
    sections: testPlan === undefined ? [] : [{ id: "test-plan", title: "Test plan", markdown: lonelyTildes(testPlan) }],
    // Its Bug XXXXXXX reads "Bug to file", as the request page has it, linked to the prefilled form; once you gave its
    // bug, that bug, under its number, until the factory has put it in the commit message.
    titleLinks: !placeholder
      ? []
      : hasBug(p)
        ? [{ text: placeholder, href: bugUrl(p.bug), label: `Bug ${p.bug}`, tooltip: "The factory puts it in the commit message" }]
        : toFile
          ? [{ text: placeholder, href: io.bugUrl(p.bugDraft!), label: "⚑ Bug to file", tone: "attention" as const, tooltip: "Opens Bugzilla's form, prefilled with the draft; back here, paste the bug's number below" }]
          : [],
    actions: [
      ...(kind === "approved" || p.revision !== undefined ? [] : [{ id: "approve" as const, label: kind === "changed" ? "Approve this version" : "Approve", kind: "button" as const, at: "end" as const, tone: "positive" as const, tooltip: "The moz-phab command is offered once you approved every patch of the stack; a rebase keeps it approved" }]),
      { id: "send", label: SEND_LABEL, kind: "button", at: "end", tooltip: "Sends what you wrote and answered on every patch of the page since the last send" },
    ],
    history: history(r, p, sha, io),
    panels: toFile ? [bugPanel(r, p, io)] : [],
    comments: [...yourComments(r, p, sha, lines), ...phabComments(p, sha, lines), ...findingComments(r, p, sha, io, lines)],
  };
}

type Lines = ReturnType<typeof lineMapper>;

// What happened to a comment since, from what you did to it in stack-viewer.
function responded(p: PatchView, id: string): ReviewResponse["response"] | undefined {
  const x = p.responses?.[id]?.response;
  return x === "reopen" ? undefined : x;
}

// The answer to comments you sent together: what the run they started said (its summary answers each point), once it
// ended; or where that run is.
export function answerTo(r: RequestState, key: string): { state: "none" | "running" | "failed"; error?: string } | { state: "answered"; text: string; at?: string } {
  // The last job of each key, found in one pass over the jobs per render: a page asks for each comment's.
  const job = scoped(r, "answers", () => new Map(Object.values(r.jobs).flatMap((j) => (j.purpose?.key === undefined ? [] : [[j.purpose.key, j] as const])))).get(key);
  if (!job) return { state: "none" };
  if (job.endedAt === undefined) return { state: "running" };
  const text = job.said ?? job.outcome;
  return text ? { state: "answered", text, at: job.endedAt } : { state: "failed", ...(job.error ? { error: job.error } : {}) };
}

// Its bug to file: its draft, the factory's answers to your comments on it, and the field taking the bug's number or a
// comment on the draft.
function bugPanel(r: RequestState, p: PatchView, io: AnnotationIo): CommitAnnotation["panels"][number] {
  const d = p.bugDraft!;
  const url = io.bugUrl(d);
  const revisions = jobsOf(r)
    .patch(p.id)
    .filter((j) => j.purpose?.what === "revise-draft")
    .map((j) => {
      const done = j.endedAt === undefined ? "Revising it after" : j.exitCode === 0 ? "Revised after" : "Couldn't revise it after";
      const said = j.said ?? j.outcome;
      return `- ${done} your comment${j.purpose!.reason === undefined ? "" : ` “${j.purpose!.reason}”`}${said ? `: ${said}` : ""}`;
    });
  return {
    id: "bug",
    tone: "attention",
    markdown: [`${d.product}::${d.component} · “${d.summary}”`, ...(descriptionLeftOut(url) ? ["The description is too long for the form's URL: copy it, and paste it there."] : []), ...(revisions.length ? ["", ...revisions] : [])].join("\n"),
    details: [{ label: "Description", markdown: d.description, copy: true }],
    input: { id: "bug-draft", placeholder: "Paste the bug number, or comment on the draft", button: "Send" },
  };
}

// What you did with the patch, and its author's answers, as stack-viewer's timeline shows them: each approval (of
// this version: the same fingerprint), each send of comments and answers back to its author, and when it answered.
function history(r: RequestState, p: PatchView, sha: string, io: AnnotationIo): CommitAnnotation["history"] {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const out: CommitAnnotation["history"] = (p.approvals ?? []).map((a) => ({
    date: a.t,
    author: "you",
    action: a.sha === sha || (io.fingerprint(a.sha) !== undefined && io.fingerprint(a.sha) === io.fingerprint(sha)) ? "approved this version." : "approved an earlier version.",
    kind: "accept" as const,
  }));
  const sends = new Map<string, { t: string; comments: number; answers: number }>();
  const send = (key: string, t: string) => sends.get(key) ?? sends.set(key, { t, comments: 0, answers: 0 }).get(key)!;
  for (const c of p.yourComments ?? []) send(c.key, c.t).comments++;
  for (const x of Object.values(p.responses ?? {})) if (x.key) send(x.key, x.t).answers++;
  for (const [key, x] of sends) {
    const what = [...(x.comments ? [plural(x.comments, "comment")] : []), ...(x.answers ? [plural(x.answers, "answer")] : [])].join(" and ");
    out.push({ date: x.t, author: "you", action: `sent ${what} back to its author.`, kind: "request-changes" });
    const answer = answerTo(r, key);
    if (answer.state === "answered" && answer.at) out.push({ date: answer.at, author: "its author", action: "answered.", kind: "update" });
  }
  return out;
}

// A comment whose lines changed since: shown near where they were, with the lines it was made on.
function earlierPlace(lines: Lines, anchor: ReviewAnchor, from: string, to: string): { anchor?: ReviewAnchor; context?: AnnotationComment["context"] } {
  const near = lines.near(anchor, from, to);
  const context = lines.quote(anchor, from);
  return { ...(near ? { anchor: near } : {}), ...(context ? { context } : {}) };
}

function yourComments(r: RequestState, p: PatchView, sha: string, lines: Lines): AnnotationComment[] {
  return (p.yourComments ?? []).flatMap((c) => {
    // From before anchors: the text holds one entry per comment, each saying where it is.
    const entries = c.anchor ? [{ id: c.id, anchor: c.anchor, body: c.text }] : parseEntries(c.text).map((e, i, all) => ({ ...e, id: all.length > 1 ? `${c.id}-${i + 1}` : c.id }));
    const answer = answerTo(r, c.key);
    return entries.map((e) => {
      const moved = lines.carry(e.anchor, c.sha, sha, c.lines, p.testPlan ?? p.testPlanSent?.text);
      const earlier = moved === undefined ? earlierPlace(lines, e.anchor, c.sha, sha) : {};
      return {
        id: e.id,
        anchor: moved ?? earlier.anchor ?? e.anchor,
        ...(earlier.context ? { context: earlier.context } : {}),
        author: "you",
        date: c.t,
        body: e.body,
        ...(answer.state === "answered" ? { replies: [{ author: "its author", ...(answer.at ? { date: answer.at } : {}), body: answer.text }] } : {}),
        outdated: moved === undefined,
        state: responded(p, e.id) === "done" ? ("done" as const) : ("open" as const),
        responses: ["done", "reply"] as ReviewResponse["response"][],
      };
    });
  });
}

// Phabricator's review bots (reviewbot, reviewhelper-bot…).
function isBot(author: string): boolean {
  return /bot$/i.test(author);
}

function phabComments(p: PatchView, sha: string, lines: Lines): AnnotationComment[] {
  const review = p.review;
  if (!review) return [];
  // Made on a diff of the revision; the factory knows the commit of its latest one, or of the one it sent.
  const base = review.diff?.commit ?? p.sentSha;
  const drafts = new Map(p.replyDrafts.map((d) => [d.commentId, d.text]));
  return review.comments
    .filter((c) => c.author !== review.author)
    .map((c) => {
      const id = `phab-${c.id}`;
      const anchor: ReviewAnchor = c.file ? { file: c.file, ...(c.line ? { line: c.length && c.length > 1 ? [c.line, c.line + c.length - 1] : c.line } : {}), side: "new" } : { file: "(commit)" };
      const moved = base === undefined ? undefined : lines.carry(anchor, base, sha);
      const earlier = moved === undefined && base !== undefined ? earlierPlace(lines, anchor, base, sha) : {};
      const r = responded(p, id);
      const draft = drafts.get(c.id);
      // reviewhelper-bot's severity and category: Phabricator's badges, beside its author.
      const { frontmatter: fm, text } = frontmatter(c.text);
      return {
        id,
        anchor: moved ?? earlier.anchor ?? anchor,
        ...(earlier.context ? { context: earlier.context } : {}),
        author: `${c.author} (Phabricator)`,
        // When its submit was: stack-viewer's timeline puts an author's comments of one time in one entry, as Phabricator.
        ...(c.at ? { date: c.at } : {}),
        ...(fm ? { badges: [{ text: fm.severity, tone: fm.severity }, ...(fm.category ? [{ text: capitalized(fm.category), icon: CATEGORY_EMOJI[fm.category] }] : [])] } : {}),
        body: `${c.kind && c.kind !== "none" ? `*${c.kind}* · ` : ""}${remarkupToMarkdown(text)}${c.suggestion ? `\n\nSuggested edit:\n\n\`\`\`\n${c.suggestion}\n\`\`\`` : ""}`,
        sourceUrl: phabUrl(review.revision, c.id),
        outdated: moved === undefined,
        ...(draft !== undefined ? { draftReply: draft } : {}),
        state: c.done || r === "done" ? "done" : r === "ignore" ? "ignored" : r === "address" || isAnswered(p, c) ? "addressed" : "open",
        // A human reviewer's comment is yours to mark done, as on Phabricator; a bot's isn't.
        responses: [...(isBot(c.author) || c.app ? [] : (["done"] as const)), "address", "reply", "ignore"],
      };
    });
}

function findingComments(r: RequestState, p: PatchView, sha: string, io: AnnotationIo, lines: Lines): AnnotationComment[] {
  // Landed or abandoned: too late for them.
  if (p.review?.status === "published" || p.review?.status === "abandoned") return [];
  const shas = r.patchShas[p.id] ?? [p.sha];
  return patchFindings(r, p, io.report).map((f) => {
    const anchor: ReviewAnchor = f.file ? { file: f.file, ...(f.line ? { line: f.line } : {}), side: "new" } : { file: "(commit)" };
    const reviewed = f.sha === undefined ? undefined : shas.find((x) => x.startsWith(f.sha!));
    const moved = reviewed === undefined ? (f.file ? undefined : anchor) : lines.carry(anchor, reviewed, sha);
    const earlier = moved === undefined && reviewed !== undefined ? earlierPlace(lines, anchor, reviewed, sha) : {};
    const x = responded(p, f.id);
    return {
      id: f.id,
      anchor: moved ?? earlier.anchor ?? anchor,
      ...(earlier.context ? { context: earlier.context } : {}),
      author: f.of === "patch" ? "critical review" : "critical review of the stack",
      date: f.t,
      body: `**${f.severity}**: ${f.text}`,
      outdated: moved === undefined,
      state: x === "ignore" ? "ignored" : x === "address" || f.addressed ? "addressed" : "open",
      // Addressed by its author: nothing left for you to do with it, unless you already did something.
      responses: f.addressed && x === undefined ? [] : ["address", "ignore"],
    };
  });
}

// The entries of a comment-sent text from before anchors, as stack-viewer's mdvReviewEntries wrote them: "- <where> —
// <quote>", the lines quoted in a fenced block, then the comment, indented.
export function parseEntries(text: string): { anchor: ReviewAnchor; body: string }[] {
  const chunks = text.split(/\n(?=- )/).filter((x) => x.trim());
  if (!chunks.length || !chunks.every((x) => x.startsWith("- "))) return [{ anchor: { file: "(commit)" }, body: text }];
  return chunks.map((chunk) => {
    const [head, ...rest] = chunk.split("\n");
    const where = /^- (.*?) — /.exec(head)?.[1] ?? head.slice(2);
    const message = /^the commit message(?:, line (\d+))?$/.exec(where);
    const file = /^(.+?)(?::(\d+))?( \(line number in the original file\))?$/.exec(where)!;
    const anchor: ReviewAnchor = message
      ? { file: "(commit)", ...(message[1] ? { line: Number(message[1]) } : {}) }
      : { file: file[1], ...(file[2] ? { line: Number(file[2]) } : {}), side: file[3] ? "old" : "new" };
    // The comment itself, without the lines it quotes (stack-viewer shows them).
    const body = rest
      .join("\n")
      .replace(/^\s*\n {2}```[^\n]*\n[\s\S]*?\n {2}```\n/, "")
      .split("\n")
      .map((l) => l.replace(/^ {2}/, ""))
      .join("\n")
      .trim();
    return { anchor, body: body || chunk };
  });
}

// Carries an anchor from the commit it was made on to another version of the patch: undefined when its lines aren't
// in that version. Git's answers are cached (commits never change).
export function lineMapper(git: AnnotationIo["git"]) {
  const cache = new Map<string, string | undefined>();
  const run = (args: string[]) => {
    const k = args.join("\0");
    if (!cache.has(k)) cache.set(k, git(args));
    return cache.get(k);
  };
  const files = (sha: string) => new Set((run(["diff", "--name-only", "--no-renames", `${sha}^`, sha]) ?? "").split("\n").filter(Boolean));
  // A line's number in another version; one that changed has none, or `near`, the first of what replaced it (or the
  // line before, when nothing did).
  const fileLine = (from: string, to: string, file: string, line: number, near = false): number | undefined => {
    if (from === to) return line;
    const diff = run(["diff", "-U0", "--no-color", "--no-ext-diff", "--no-renames", from, to, "--", file]);
    if (diff === undefined || /^deleted file mode/m.test(diff)) return undefined;
    let shift = 0;
    for (const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = Number(m[1]);
      const removed = m[2] === undefined ? 1 : Number(m[2]);
      const added = m[4] === undefined ? 1 : Number(m[4]);
      // Lines added after line `start`, none removed.
      if (removed === 0) {
        if (line <= start) break;
        shift += added;
        continue;
      }
      if (line < start) break;
      if (line < start + removed) return near ? Math.max(1, Number(m[3])) : undefined;
      shift += added - removed;
    }
    return line + shift;
  };
  // The same lines in another text: where they were, else the one place they are.
  const textLines = (quoted: string[], after: string[], line: number): number | undefined => {
    const at = (i: number) => quoted.every((l, k) => after[i + k] === l);
    if (!quoted.length) return undefined;
    if (at(line - 1)) return line;
    const found = after.map((_, i) => i).filter((i) => at(i));
    return found.length === 1 ? found[0] + 1 : undefined;
  };
  const range = (line: ReviewAnchor["line"]) => (line === undefined ? undefined : typeof line === "number" ? [line, line] : line);
  const withLine = (a: ReviewAnchor, start: number, end: number): ReviewAnchor => ({ ...a, line: start === end ? start : [start, end] });
  return {
    // Where a comment on a file's lines that changed since is shown: the first line of what replaced them, as
    // Phabricator shows a comment made on an older diff; none for a file this version doesn't change.
    near(a: ReviewAnchor, from: string, to: string): ReviewAnchor | undefined {
      const lines = range(a.line);
      if (!lines || a.file.startsWith("(") || !files(to).has(a.file)) return undefined;
      const [f, t] = a.side === "old" ? [`${from}^`, `${to}^`] : [from, to];
      const start = fileLine(f, t, a.file, lines[0], true);
      return start === undefined ? undefined : withLine(a, start, start);
    },
    // The lines a comment on a file was made on, in the version it was made on, with a few before them.
    quote(a: ReviewAnchor, from: string): { n: number; text: string; here: boolean }[] | undefined {
      const lines = range(a.line);
      if (!lines || a.file.startsWith("(")) return undefined;
      const text = run(["show", `${a.side === "old" ? `${from}^` : from}:${a.file}`]);
      if (text === undefined) return undefined;
      const all = text.split("\n");
      const first = Math.max(1, lines[0] - 3);
      return all.slice(first - 1, lines[1]).map((t, i) => ({ n: first + i, text: t, here: first + i >= lines[0] }));
    },
    carry(a: ReviewAnchor, from: string, to: string, quoted?: string[], section?: string): ReviewAnchor | undefined {
      const lines = range(a.line);
      if (a.file.startsWith("(section:")) {
        // Sections aren't in git: the lines the comment was on, when it was made, found in this version's text.
        if (!lines || section === undefined) return lines ? undefined : a;
        const start = quoted && textLines(quoted, section.split("\n"), lines[0]);
        return start === undefined ? undefined : withLine(a, start, start + lines[1] - lines[0]);
      }
      if (a.file === "(commit)") {
        if (!lines || from === to) return a;
        const before = run(["log", "-1", "--format=%B", from])?.split("\n");
        const after = run(["log", "-1", "--format=%B", to])?.split("\n");
        if (!before || !after) return undefined;
        const start = textLines(before.slice(lines[0] - 1, lines[1]), after, lines[0]);
        return start === undefined ? undefined : withLine(a, start, start + lines[1] - lines[0]);
      }
      if (!files(to).has(a.file)) return undefined;
      if (!lines) return a;
      const [f, t] = a.side === "old" ? [`${from}^`, `${to}^`] : [from, to];
      const start = fileLine(f, t, a.file, lines[0]);
      const end = fileLine(f, t, a.file, lines[1]);
      return start === undefined || end === undefined ? undefined : withLine(a, start, end);
    },
  };
}

export function gitIn(repo: string): AnnotationIo["git"] {
  return (args) => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? r.stdout : undefined;
  };
}

// The viewer's markdown (marked, GFM) strikes out text between two single tildes; a test plan's tilde means "about"
// (Phabricator strikes out only with two). Escaped, outside code spans, link targets and URLs, which it would break.
export function lonelyTildes(md: string): string {
  return md.replace(/(`+)[\s\S]*?\1|\]\([^)\s]*\)|<[^>\s]+>|https?:\/\/[^\s)]+|~~|~/g, (m) => (m === "~" ? "\\~" : m));
}
