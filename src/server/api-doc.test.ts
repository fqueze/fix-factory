import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { it } from "node:test";

// Every route server.ts handles has a `### METHOD /path` heading in docs/API.md, and only those. Paths compare in a normal form:
// `<name>` and each capture group (innermost first, so nested ones too) become `<>`.
const ROOT = resolve(import.meta.dirname, "../..");

function normalize(path: string): string {
  let p = path.replace(/^\^|\$$/g, "").replace(/\\(.)/g, "$1").replace(/<[^>]*>/g, "<>");
  for (let prev = ""; prev !== p; ) [prev, p] = [p, p.replace(/\([^()]*\)/g, "<>")];
  return p;
}

type Route = { method: string; path: string; prefix: boolean };

function serverRoutes(): Route[] {
  const source = readFileSync(resolve(ROOT, "src/server/server.ts"), "utf8");
  const handle = source.slice(source.indexOf("async function handle("), source.indexOf("async function postCommands("));
  const routes: Route[] = [];
  let method = "GET";
  for (const line of handle.split("\n")) {
    if (line.includes('if (method === "POST")')) method = "POST";
    if (line.includes('if (method !== "GET"')) method = "GET";
    const m = line.includes('method === "OPTIONS"') ? "OPTIONS" : method;
    for (const [, s] of line.matchAll(/path [!=]== "([^"]+)"/g)) routes.push({ method: m, path: s, prefix: false });
    for (const [, s] of line.matchAll(/path\.match\(\/((?:\\.|\[[^\]]*\]|[^/\\[])+)\/\)/g)) routes.push({ method: m, path: normalize(s), prefix: false });
    for (const [, s] of line.matchAll(/path\.startsWith\("([^"]+)"\)/g)) routes.push({ method: m, path: s, prefix: true });
  }
  const statics = source.slice(source.indexOf("const STATIC"), source.indexOf("};", source.indexOf("const STATIC")));
  for (const [, s] of statics.matchAll(/^\s*"(\/[^"]+)":/gm)) routes.push({ method: "GET", path: s, prefix: false });
  return routes;
}

it("documents every route of server.ts in docs/API.md", () => {
  const doc = readFileSync(resolve(ROOT, "docs/API.md"), "utf8");
  const documented = [...doc.matchAll(/^### ([A-Z]+) (\S+)$/gm)].map(([, method, path]) => ({ method, path: normalize(path) }));
  const routes = serverRoutes();
  assert.ok(routes.length > 20, `found only ${routes.length} routes in server.ts: has its form changed?`);
  const missing = routes.filter((r) => !documented.some((d) => d.method === r.method && (r.prefix ? d.path.startsWith(r.path) : d.path === r.path)));
  assert.deepEqual(missing.map((r) => `${r.method} ${r.path}${r.prefix ? "…" : ""}`), [], "routes missing from docs/API.md");
  const stale = documented.filter((d) => !routes.some((r) => r.method === d.method && (r.prefix ? d.path.startsWith(r.path) : d.path === r.path)));
  assert.deepEqual(stale.map((d) => `${d.method} ${d.path}`), [], "routes docs/API.md documents that server.ts doesn't handle");
});
