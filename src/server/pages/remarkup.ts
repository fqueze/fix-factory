// What Phabricator's Remarkup adds to the Markdown its comments are otherwise written in, as both the request page and
// stack-viewer show a reviewer's comment: horizontal rules, NOTE/WARNING/IMPORTANT callouts, {icon …}, and the
// severity and category block reviewhelper-bot starts its inline comments with (Mozilla's Phabricator shows it as two
// badges in the comment's header: moz-extensions/src/reviewhelper).

export type Severity = "critical" | "major" | "minor" | "nit";

export interface Frontmatter {
  severity: Severity;
  category?: string;
}

// Each category reviewhelper-bot gives, and the Font Awesome icon its badge has on Phabricator, as an emoji where only
// text can go (stack-viewer).
export const CATEGORY_EMOJI: Record<string, string> = {
  security: "🔒",
  correctness: "🐞",
  performance: "⚡",
  maintainability: "🔧",
  style: "🖌️",
  scope: "🎯",
};

// The block, only at the very start of the comment:
//   ---
//   reviewhelper:
//     severity: minor
//     category: correctness
//   ---
const FRONTMATTER = /^---\nreviewhelper:\n((?:[ \t]+[a-z_]+:[ \t]*[a-z_]+\n)+)---[ \t]*(?:\n|$)/;

// The comment's severity and category, and its text without the block. A block Phabricator wouldn't read (an unknown
// severity) stays in the text, as there.
export function frontmatter(text: string): { frontmatter?: Frontmatter; text: string } {
  const normal = text.replace(/\r\n?/g, "\n");
  const m = FRONTMATTER.exec(normal);
  if (!m) return { text };
  const values = Object.fromEntries([...m[1].matchAll(/^[ \t]+([a-z_]+):[ \t]*([a-z_]+)$/gm)].map((x) => [x[1], x[2]]));
  if (!["critical", "major", "minor", "nit"].includes(values.severity)) return { text };
  const category = values.category in CATEGORY_EMOJI ? values.category : undefined;
  return { frontmatter: { severity: values.severity as Severity, ...(category ? { category } : {}) }, text: normal.slice(m[0].length).replace(/^\n+/, "") };
}

export function capitalized(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

// {icon thumbs-up}, {icon check color=green}: the icons comments use, as emoji; one we don't have is left out.
const ICON_EMOJI: Record<string, string> = {
  "thumbs-up": "👍",
  "thumbs-down": "👎",
  "thumbs-o-up": "👍",
  "thumbs-o-down": "👎",
  check: "✔",
  times: "✖",
  "exclamation-triangle": "⚠",
  "info-circle": "ℹ",
};

// A line's Remarkup inline markup, as Markdown: {icon …} as its emoji, [[url | text]] and [[url]] as links.
export function inlineRemarkup(line: string): string {
  return line
    .replace(/\{icon ([\w-]+)[^}]*\}/g, (_, name: string) => ICON_EMOJI[name] ?? "")
    .replace(/\[\[\s*(https?:\/\/[^\s|\]]+)\s*(?:\|\s*([^\]]*?)\s*)?\]\]/g, (_, url: string, text?: string) => (text ? `[${text}](${url})` : url));
}

// A rule: three dashes, underscores or stars, spaced or not.
export const RULE = /^\s*(?:_{3,}|\*\s?\*\s?\*[\s*]*|-\s?-\s?-[\s-]*)$/;

// A callout's first line: NOTE: (the word shown, in bold) or (NOTE) (the word left out). It runs to the next blank line.
export const NOTE = /^\s*(?:(NOTE|IMPORTANT|WARNING):|\((NOTE|IMPORTANT|WARNING)\))\s*/;

// A comment's Remarkup as the Markdown stack-viewer reads (no rules, no boxes, HTML shown as text): a callout becomes a
// quote, a rule a blank line, an icon its emoji.
export function remarkupToMarkdown(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let fence = false;
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    if (line.trimStart().startsWith("```")) fence = !fence;
    if (fence || line.trimStart().startsWith("```")) {
      out.push(line);
      continue;
    }
    if (RULE.test(line)) {
      out.push("");
      continue;
    }
    const note = (out.length === 0 || out[out.length - 1].trim() === "") && NOTE.exec(line);
    if (note) {
      const first = note[1] ? `**${note[1]}:** ${line.slice(note[0].length)}` : line.slice(note[0].length);
      out.push(`> ${inlineRemarkup(first)}`);
      for (; n + 1 < lines.length && lines[n + 1].trim() !== ""; n++) out.push(`> ${inlineRemarkup(lines[n + 1])}`);
      continue;
    }
    out.push(inlineRemarkup(line));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
