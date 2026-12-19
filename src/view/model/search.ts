// The work items of every request touching a test, a bug, a revision or a path: duplicate work across requests.
import { isDropped } from "../../server/pages/common.ts";
import type { RequestState } from "../../types.ts";
import type { ModelEnv } from "./env.ts";
import { itemBucket, type Bucket } from "./progress.ts";

export interface SearchHit {
  request: string;
  open: boolean; // the request isn't done
  item?: string; // none: the request itself matched (its text, its meta bug)
  bucket?: Bucket;
  state?: string;
  patch?: string;
  matched: string; // what matched: "test …", "bug 123", "D456", "title …", "file …"
}

// term: a path or part of one, a bug number, D<revision>. files: the files a patch's commit changes, when asked to
// look there too (git).
export function search(requests: RequestState[], term: string, env: ModelEnv, files?: (sha: string) => string[]): SearchHit[] {
  const t = term.trim().toLowerCase();
  const number = /^(?:bug\s*)?(\d{5,})$/.exec(t)?.[1];
  const revision = /^d(\d{5,})$/.exec(t)?.[1];
  const has = (s: string | undefined) => s !== undefined && s.toLowerCase().includes(t);
  const hits: SearchHit[] = [];
  for (const r of requests) {
    const open = r.step !== "done";
    const base = { request: r.id, open };
    if (number !== undefined && r.metaBug?.bug === Number(number)) hits.push({ ...base, matched: `meta bug ${number}` });
    if (number === undefined && revision === undefined && (has(r.text) || has(r.title))) hits.push({ ...base, matched: "the request's text" });
    for (const i of Object.values(r.items)) {
      const at = { ...base, item: i.id, bucket: itemBucket(r, i, env), state: i.state };
      const test = i.group.tests.find((x) => has(x));
      const why =
        number !== undefined || revision !== undefined
          ? has(i.group.message) || has(i.group.task)
            ? "its message"
            : undefined
          : test
            ? `test ${test}`
            : has(i.group.message)
              ? "its message"
              : has(i.group.task)
                ? "its task"
                : undefined;
      if (why) hits.push({ ...at, matched: why });
      for (const p of Object.values(r.patches)) {
        if (p.item !== i.id || isDropped(r, p)) continue;
        const pm =
          number !== undefined && p.bug === Number(number)
            ? `bug ${number}`
            : revision !== undefined && p.revision === Number(revision)
              ? `D${revision}`
              : number === undefined && revision === undefined && has(p.title)
                ? `title ${p.title}`
                : number === undefined && revision === undefined && files
                  ? files(p.sha)
                      .filter((f) => has(f))
                      .map((f) => `file ${f}`)[0]
                  : undefined;
        if (pm) hits.push({ ...at, patch: p.id, matched: pm });
      }
    }
  }
  return hits;
}
