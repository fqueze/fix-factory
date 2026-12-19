// md-viewer's renderers, served to the browser (GET /review-lib/…): the review and agent file pages render their data
// with them (src/view/html/review.ts). Its modules are served as they are but for their imports: a package's name
// becomes its entry point's path under /review-lib/<rev>/node_modules/, a Node built-in the page's stand-in for it
// (src/view/html/node-shims.ts). A CommonJS package (parse-diff) is served as a module exporting what it exports.
// /review-lib/lib/<module> is the current version's, re-exported from its /review-lib/<rev>/ path, which never changes.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

// The entry point a package's name stands for, relative to md-viewer's directory: its exports' import, else its module,
// else its main.
function packageEntry(dir: string, name: string): string | undefined {
  const pkgDir = join(dir, "node_modules", name);
  let pkg: { exports?: unknown; module?: string; main?: string };
  try {
    pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
  } catch {
    return undefined;
  }
  const pick = (e: unknown): string | undefined => {
    if (typeof e === "string") return e;
    if (e && typeof e === "object") {
      const o = e as Record<string, unknown>;
      return pick(o["."] ?? o.import ?? o.default);
    }
    return undefined;
  };
  const entry = pick(pkg.exports) ?? pkg.module ?? pkg.main ?? "index.js";
  return relative(dir, join(pkgDir, entry)).split(sep).join("/");
}

const NODE_BUILTINS = new Set(["path", "url", "fs", "fs/promises", "module", "child_process"]);

// The module's imports, as the browser finds them.
function rewriteImports(text: string, dir: string, rev: string): string {
  return text.replace(/(\bfrom\s*|\bimport\s*\(?\s*)(['"])([^'"\n]+)\2/g, (all, lead: string, q: string, spec: string) => {
    if (spec.startsWith(".") || spec.startsWith("/")) return all;
    if (spec.startsWith("node:")) {
      const name = spec.slice(5);
      return NODE_BUILTINS.has(name) ? `${lead}${q}/view/html/node-shims.ts?m=${name}${q}` : all;
    }
    const entry = packageEntry(dir, spec);
    return entry ? `${lead}${q}/review-lib/${rev}/${entry}${q}` : all;
  });
}

// A CommonJS module as an ES one: what it requires (literal names: highlight.js's index requires its core and each
// language) imported first, what it exports its default export.
function commonJs(text: string, dir: string): string {
  const deps: string[] = [];
  const body = text.replace(/\brequire\(\s*(['"])([^'"\n]+)\1\s*\)/g, (_all, _q, spec: string) => {
    const file = spec.startsWith(".") && !/\.[cm]?js$/.test(spec) && existsSync(join(dir, `${spec}.js`)) ? `${spec}.js` : spec;
    deps.push(file);
    return `__require${deps.length - 1}`;
  });
  return `${deps.map((d, i) => `import __require${i} from ${JSON.stringify(d)};\n`).join("")}const module = { exports: {} };\nconst exports = module.exports;\n${body}\nexport default module.exports;\n`;
}

// A file of md-viewer's (dir), by its path there: undefined when there's none, or it isn't a module, style sheet or
// JSON file inside it.
export function reviewLibFile(dir: string, rev: string, rel: string): { text: string; type: string } | undefined {
  if (!/^[\w./@-]+\.(js|mjs|css|json)$/.test(rel) || rel.split("/").includes("..")) return undefined;
  let file: string;
  let root: string;
  try {
    root = realpathSync(dir);
    file = realpathSync(join(root, rel));
    if (!file.startsWith(root + sep) || !statSync(file).isFile()) return undefined;
  } catch {
    return undefined;
  }
  let text = readFileSync(file, "utf8");
  if (rel.endsWith(".css")) return { text, type: "text/css; charset=utf-8" };
  if (rel.endsWith(".json")) return { text, type: "application/json" };
  // A module of lib/ or of a package; the assets are scripts for the pages, served as they are.
  if (rel.startsWith("lib/") || rel.startsWith("node_modules/")) {
    // CommonJS: no import or export statement, an assignment to module.exports.
    if (!/^\s*(import|export)\b/m.test(text) && /\bmodule\.exports\b/.test(text)) text = commonJs(text, dirname(file));
    text = rewriteImports(text, root, rev);
  }
  return { text, type: "text/javascript; charset=utf-8" };
}

// /review-lib/lib/<module>: the current version's, from its own path.
export function currentModule(dir: string, rev: string, name: string): string | undefined {
  if (!/^[\w-]+\.js$/.test(name) || !existsSync(join(dir, "lib", name))) return undefined;
  return `export * from "/review-lib/${rev}/lib/${name}";\n`;
}
