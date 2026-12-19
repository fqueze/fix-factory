// The Node built-ins md-viewer's renderers import, as the browser runs them (served by src/server/review-lib.ts as
// /view/html/node-shims.ts?m=<name>): what rendering uses of them. Paths are URL paths on the factory's server; a file
// read is a GET of its path (md-viewer's assets, highlight.js's scripts), synchronous where Node's is. What only
// md-viewer's command line does (running git, writing files) throws.
const which = new URL(import.meta.url).searchParams.get("m");

// diff.js reads process.env when it loads.
(globalThis as { process?: unknown }).process ??= { env: {} };

function normalize(path: string): string {
  const abs = path.startsWith("/");
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return (abs ? "/" : "") + out.join("/");
}

const path = {
  sep: "/",
  join: (...parts: string[]) => normalize(parts.filter(Boolean).join("/")),
  resolve: (...parts: string[]) => {
    let at = "";
    for (const p of parts) at = p.startsWith("/") ? p : `${at}/${p}`;
    return normalize(at.startsWith("/") ? at : `/${at}`);
  },
  dirname: (p: string) => normalize(p).replace(/\/[^/]*$/, "") || "/",
  basename: (p: string, ext?: string) => {
    const base = p.replace(/\/+$/, "").replace(/^.*\//, "");
    return ext && base.endsWith(ext) ? base.slice(0, -ext.length) : base;
  },
  extname: (p: string) => {
    const base = p.replace(/^.*\//, "");
    const i = base.lastIndexOf(".");
    return i > 0 ? base.slice(i) : "";
  },
  isAbsolute: (p: string) => p.startsWith("/"),
  relative: (from: string, to: string) => {
    const a = normalize(from).split("/").filter(Boolean);
    const b = normalize(to).split("/").filter(Boolean);
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return [...a.slice(i).map(() => ".."), ...b.slice(i)].join("/");
  },
};
(path as Record<string, unknown>).posix = path;

function readSync(file: string): string {
  const xhr = new XMLHttpRequest();
  xhr.open("GET", `${file}?raw`, false);
  xhr.send();
  if (xhr.status !== 200) throw new Error(`ENOENT: ${file}`);
  return xhr.responseText;
}

const unavailable = (name: string) => () => {
  throw new Error(`${name} isn't available in the browser`);
};

export const fileURLToPath = (url: string | URL) => decodeURIComponent(new URL(url, location.href).pathname);
export const pathToFileURL = (p: string) => new URL(`file://${encodeURI(p)}`);
// highlight.js's scripts, under the md-viewer they belong to.
export const createRequire = (from: string) => ({
  resolve: (spec: string) => `${new URL(from).pathname.replace(/\/lib\/[^/]*$/, "")}/node_modules/${spec}.js`,
});
export const execFile = unavailable("execFile");
export const spawn = unavailable("spawn");

const fs = {
  readFileSync: (file: string) => readSync(file),
  existsSync: () => false,
  statSync: unavailable("statSync"),
};
const fsPromises = {
  readFile: async (file: string) => {
    const r = await fetch(`${file}?raw`);
    if (!r.ok) throw new Error(`ENOENT: ${file}`);
    return r.text();
  },
  stat: unavailable("stat"),
  readdir: unavailable("readdir"),
  writeFile: unavailable("writeFile"),
};

const modules: Record<string, unknown> = {
  path,
  url: { fileURLToPath, pathToFileURL },
  fs,
  "fs/promises": fsPromises,
  module: { createRequire },
  child_process: { execFile, spawn },
};
export default modules[which ?? ""];
