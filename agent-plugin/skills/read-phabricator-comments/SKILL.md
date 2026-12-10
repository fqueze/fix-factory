---
name: read-phabricator-comments
description: Read the inline review comments on a Phabricator revision, including the "suggest edit" replacement text.
---

Read the inline comments with the factory's Phabricator helper, which gives each one's file, line and suggestion:

    node /factory/src/cli/phab.ts poll D<number>

It prints JSON, one object per revision, with `comments`: each has `id`, `author`, `file`, `line` and `text`, and a comment with a "suggest edit" replacement also has `suggestion`. Never address a comment that has a `suggestion` without its text.

General comments have no file or line. Read them with `mcp__moz__get_phabricator_revision`.
