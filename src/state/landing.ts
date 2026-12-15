// Whether a patch on Phabricator can land, as far as its own review goes: accepted on Phabricator, and every
// comment either done there or addressed by its author (resubmitting carries the fix). Pure.
import type { InlineComment, PatchView, RequestState } from "../types.ts";

// A comment to answer: anyone's on the revision but its author's (you) and bots', reviewer or not, plus
// reviewhelper-bot's inline findings (nits, bugs). Before polls named the author: its reviewers' only.
export function isReviewComment(p: PatchView, c: InlineComment): boolean {
  // Its summary comment only restates its inline findings.
  if (c.author === "reviewhelper-bot") return c.file !== undefined;
  // Other bots (lint results), and Phabricator's own applications (Herald asking for a testing tag).
  if (/bot$/i.test(c.author) || c.app) return false;
  return p.review?.author !== undefined ? c.author !== p.review.author : (p.review?.reviewers ?? []).some((r) => r.name === c.author);
}

// accepted: by its reviewers, and neither a backout's cause nor a fix for what try found still waiting for a green try run. landed: closed on
// Phabricator (a backout reopens it).
export function landingState(s: RequestState, p: PatchView): { accepted: boolean; commentsAddressed: boolean; landed: boolean } {
  const active = p.review?.reviewers.filter((r) => r.status !== "resigned") ?? [];
  // Those not done on Phabricator, which their author's runs may have addressed: only then are its jobs read.
  const open = (p.review?.comments ?? []).filter((c) => isReviewComment(p, c) && c.kind !== "none" && !c.done);
  const addressed = open.length ? new Set(Object.values(s.jobs).filter((j) => j.purpose?.patch === p.id && j.exitCode === 0).flatMap((j) => j.purpose?.comments ?? [])) : new Set<number>();
  return {
    // Phabricator's status, which weighs blocking reviewers: a pending one that isn't blocking doesn't hold it back.
    accepted: p.review?.status === "accepted" && active.some((r) => r.status === "accepted" || r.status === "accepted-prior") && !(s.backouts[p.id]?.culprit && !s.backouts[p.id].verified) && !(s.tryNeeded?.[p.id] && !s.tryNeeded[p.id].verified),
    commentsAddressed: open.every((c) => addressed.has(c.id)),
    landed: p.review?.status === "published",
  };
}

// Answered on Phabricator: a reply of yours on its line after it, the comment marked done there or the draft (if
// any) being one you posted. A draft written after your reply (a redraft) is answered by a later one only.
export function isAnswered(p: PatchView, c: InlineComment): boolean {
  const bare = (t: string) => t.replace(/^\[[^\]\n]*\]\s*/, "").trim();
  const comments = p.review?.comments ?? [];
  const yours = comments.filter((x) => x.author === p.review?.author && x.id > c.id && x.file === c.file && x.line === c.line);
  const replies = yours.map((x) => bare(x.text));
  const draft = p.replyDrafts.find((d) => d.commentId === c.id);
  if (draft?.after !== undefined && !replies.includes(bare(draft.text))) return yours.some((x) => x.id > draft.after!);
  return replies.length > 0 && (c.done || draft === undefined || replies.includes(bare(draft.text)));
}

// The replies its author rewrote after you'd replied, still to post.
export function unpostedRedrafts(p: PatchView): number {
  return (p.review?.comments ?? []).filter((c) => c.author !== p.review?.author && p.replyDrafts.some((d) => d.commentId === c.id && d.after !== undefined) && !isAnswered(p, c)).length;
}

// The draft replies still to post.
export function unpostedReplies(p: PatchView): number {
  return (p.review?.comments ?? []).filter((c) => c.author !== p.review?.author && p.replyDrafts.some((d) => d.commentId === c.id) && !isAnswered(p, c)).length;
}
