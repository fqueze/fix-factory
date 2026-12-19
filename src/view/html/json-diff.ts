// What changed from one JSON value to another, as a list of edits: [path, value] sets the value at path, [path] deletes
// it. Objects are compared key by key, arrays of the same length index by index; an array whose length changed is set
// whole. The server sends a model's diff with its version (the `model` event), the page applies it to the model it holds.
export type JsonPath = (string | number)[];
export type JsonEdit = [JsonPath] | [JsonPath, unknown];

export function jsonDiff(from: unknown, to: unknown): JsonEdit[] {
  const edits: JsonEdit[] = [];
  walk(from, to, [], edits);
  return edits;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function walk(a: unknown, b: unknown, path: JsonPath, edits: JsonEdit[]): void {
  if (a === b) return;
  if (isObject(a) && isObject(b)) {
    for (const k in a) if (!Object.hasOwn(b, k) || b[k] === undefined) a[k] !== undefined && edits.push([[...path, k]]);
    for (const k in b) if (b[k] !== undefined) walk(a[k], b[k], [...path, k], edits);
    return;
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    for (let i = 0; i < a.length; i++) walk(a[i], b[i], [...path, i], edits);
    return;
  }
  // Numbers, strings, booleans and null are equal when ===; anything else differs.
  edits.push([path, b]);
}

// The value with the edits applied, the value itself left as it was: the objects and arrays on an edit's path are
// copied (once each), the rest shared.
export function applyJsonDiff<T>(value: T, edits: JsonEdit[]): T {
  const copied = new Set<unknown>();
  const copy = (v: unknown): Record<string | number, unknown> => {
    const c = (Array.isArray(v) ? [...v] : { ...(v as object) }) as Record<string | number, unknown>;
    copied.add(c);
    return c;
  };
  let root: unknown = value;
  for (const [path, ...v] of edits) {
    if (path.length === 0) {
      root = v[0];
      continue;
    }
    if (!copied.has(root)) root = copy(root);
    let at = root as Record<string | number, unknown>;
    for (const k of path.slice(0, -1)) {
      if (!copied.has(at[k])) at[k] = copy(at[k]);
      at = at[k] as Record<string | number, unknown>;
    }
    const last = path[path.length - 1];
    if (v.length) at[last] = v[0];
    else delete at[last];
  }
  return root as T;
}
