// What a render made of each part of the page (a request's box, a row, the strip), by its key (its data-view
// attribute, on its outermost element): page.ts compares it with what the page shows, and sends to the DOM only the
// parts that changed, each unchanged one a stub its morph leaves as it is (keep).
import { raw, type Html } from "./html.ts";

let current: Map<string, string | null> | undefined;

// The parts fn renders, its string marked where each starts and ends (unmark takes the marks out). A part rendered
// twice with different contents is null: never taken as unchanged.
export function collect<T>(fn: () => T): { value: T; parts: Map<string, string | null> } {
  const outer = current;
  const parts = (current = new Map());
  try {
    return { value: fn(), parts };
  } finally {
    current = outer;
    if (outer) for (const [k, v] of parts) add(outer, k, v);
  }
}

function add(parts: Map<string, string | null>, key: string, value: string | null): void {
  parts.set(key, parts.has(key) && parts.get(key) !== value ? null : value);
}

// Parts a render collected before, as it collected them: for a rendering kept from then.
export function reuse(parts: Map<string, string | null>): void {
  if (current) for (const [k, v] of parts) add(current, k, v);
}

const START = "\u0001";
const KEY_END = "\u0002";
const END = "\u0003";

export function part(key: string, h: Html): Html {
  if (!current) return h;
  const marked = `${START}${key}${KEY_END}${h.value}${END}`;
  add(current, key, marked);
  return raw(marked);
}

// A marked string's HTML, each part unchanged(key, its marked string) says is shown already a stub: an element of its
// outermost element's tag, with its key and data-stub.
export function unmark(s: string, unchanged: (key: string, marked: string) => boolean): string {
  let out = "";
  let at = 0;
  for (;;) {
    const i = nextMark(s, at);
    if (i < 0) return out + s.slice(at);
    out += s.slice(at, i);
    if (s[i] === START) {
      const k = s.indexOf(KEY_END, i);
      const key = s.slice(i + 1, k);
      const end = closing(s, k + 1);
      const marked = s.slice(i, end + 1);
      if (unchanged(key, marked)) {
        const tag = /^<([a-z]+)/.exec(s.slice(k + 1))![1];
        out += `<${tag} data-view="${key}" data-stub></${tag}>`;
        at = end + 1;
      } else at = k + 1;
    } else at = i + 1;
  }
}

function nextMark(s: string, from: number): number {
  const a = s.indexOf(START, from);
  const b = s.indexOf(END, from);
  return a < 0 ? b : b < 0 ? a : Math.min(a, b);
}

// The end of the part whose contents start at from.
function closing(s: string, from: number): number {
  let depth = 1;
  for (let i = nextMark(s, from); ; i = nextMark(s, i + 1)) {
    if (s[i] === START) depth++;
    else if (--depth === 0) return i;
  }
}
