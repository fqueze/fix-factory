import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { remarkup } from "./md.ts";
import { frontmatter, inlineRemarkup, navTags, remarkupToMarkdown } from "./remarkup.ts";

const BOT = "Code analysis found 4 defects:\n - 4 defects found by py-ruff\n\nWARNING: Found 4 defects that can be dismissed.\n\n---\n\n(NOTE) Please use {icon thumbs-up} / {icon thumbs-down} reactions.\nIt helps.";

describe("remarkup", () => {
  it("renders rules, callouts (NOTE: keeps its word, (NOTE) doesn't) and icons", () => {
    const out = remarkup(BOT).value;
    assert.match(out, /<div class="callout warning"><b>WARNING:<\/b> Found 4 defects that can be dismissed\.<\/div><hr><div class="callout note">Please use 👍 \/ 👎 reactions\.<br>It helps\.<\/div>/);
    assert.doesNotMatch(out, /---|\{icon|\(NOTE\)/);
  });

  it("renders Remarkup links, with or without their text", () => {
    const out = remarkup("Requires a [[https://example.org/policy/ | Testing Policy]] tag, see [[https://example.org/x]].").value;
    assert.match(out, /Requires a <a href="https:\/\/example\.org\/policy\/"[^>]*>Testing Policy<\/a> tag, see <a href="https:\/\/example\.org\/x"[^>]*>https:\/\/example\.org\/x<\/a>\./);
  });

  it("leaves a callout word in the middle of a paragraph as it is", () => {
    assert.match(remarkup("Before\nNOTE: not one").value, /<p>Before<br>NOTE: not one<\/p>/);
  });

  it("reads reviewhelper-bot's severity and category block, only at the start", () => {
    const text = "---\nreviewhelper:\n  severity: minor\n  category: correctness\n---\n`os.cpu_count()` can return `None`.";
    assert.deepEqual(frontmatter(text), { frontmatter: { severity: "minor", category: "correctness" }, text: "`os.cpu_count()` can return `None`." });
    assert.deepEqual(frontmatter("x\n" + text), { text: "x\n" + text });
    const unknown = "---\nreviewhelper:\n  severity: huge\n---\nx";
    assert.deepEqual(frontmatter(unknown), { text: unknown });
  });

  it("gives stack-viewer quotes for callouts, blank lines for rules, emoji for icons", () => {
    assert.equal(
      remarkupToMarkdown(BOT),
      "Code analysis found 4 defects:\n - 4 defects found by py-ruff\n\n> **WARNING:** Found 4 defects that can be dismissed.\n\n> Please use 👍 / 👎 reactions.\n> It helps.",
    );
  });
});

it("{nav …}: a comment's label as Phabricator's tag, its icon before its name", () => {
  assert.deepEqual(navTags(", icon=sticky-note, name=note:"), [{ name: "note:", icon: "🗒" }]);
  assert.deepEqual(navTags(" Home > Settings"), [{ name: "Home" }, { name: "Settings" }]);
  assert.deepEqual(navTags(" icon=no-such-icon, name=issue:"), [{ name: "issue:" }]);
  assert.equal(inlineRemarkup("{nav, icon=pencil, name=suggestion:} drop it"), "✏ **suggestion:** drop it");
  assert.equal(remarkupToMarkdown("{nav icon=comment, name=thought:} tbh"), "💬 **thought:** tbh");
  assert.match(String(remarkup("{nav, icon=sticky-note, name=note:} I'd prefer")), /<span class="phab-tag"><span class="phab-tag-icon">🗒<\/span>note:<\/span> I&#39;d prefer|<span class="phab-tag"><span class="phab-tag-icon">🗒<\/span>note:<\/span> I'd prefer/);
});
