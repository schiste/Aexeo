// Check acquisitions against releases in the same owning function. Attribute
// returned cleanup callbacks to their parent, never to an unrelated sibling.
import { strict as assert } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Lang, parse } from "@ast-grep/napi";

const owners = new Set(["function_declaration", "method_definition", "arrow_function", "function_expression"]);
const releases = {
  setTimeout: "clearTimeout", setInterval: "clearInterval", requestAnimationFrame: "cancelAnimationFrame",
  createObjectURL: "revokeObjectURL", getReader: "releaseLock",
  MutationObserver: "disconnect", ResizeObserver: "disconnect", IntersectionObserver: "disconnect",
  WebSocket: "close", EventSource: "close", BroadcastChannel: "close",
};
const args = node => node.field("arguments")?.children().filter(child => child.isNamed() && child.kind() !== "comment")
  .map(child => child.text()) ?? [];
const fn = node => node.field("function") ?? node.field("constructor");
const name = node => fn(node)?.field("property")?.text() ?? fn(node)?.text();
const receiver = node => fn(node)?.field("object")?.text();
const owner = node => node.ancestors().find(parent => owners.has(parent.kind()));
const index = node => node.range().start.index;
const location = node => node.range().start.line + 1;
const capture = option => option === "true" || /\bcapture\s*:\s*true\b/.test(option ?? "");

function check(source, lang = Lang.TypeScript) {
  const root = parse(lang, source).root();
  const calls = root.findAll({ rule: { any: [{ kind: "call_expression" }, { kind: "new_expression" }] } });
  const byName = Map.groupBy(calls, name);
  const errors = [];
  for (const node of calls) {
    const method = name(node);
    const report = message => errors.push(location(node) + ": " + message);
    if (method === "pipe") report("replace .pipe with pipeline");
    const listener = method === "addEventListener" || method === "on";
    if (!listener && !Object.hasOwn(releases, method)) continue;
    const scope = owner(node) ?? root;
    const handle = node.parent()?.field("name")?.text() ?? node.parent()?.field("left")?.text();
    const [event, handler, options] = args(node);
    const signalOwner = options?.match(/\bsignal\s*:\s*([\w$]+)\.signal\b/)?.[1];
    if (listener && signalOwner && byName.get("abort")?.some(other =>
      receiver(other) === signalOwner && index(other) >= index(scope) && index(other) < scope.range().end.index
    )) continue;
    const release = listener ? method === "on" ? "off" : "removeEventListener" : releases[method];
    const matches = method === "on"
      ? [...(byName.get("off") ?? []), ...(byName.get("removeListener") ?? [])]
      : byName.get(release) ?? [];
    const ok = matches.some(other => {
      if (index(other) < index(scope) || index(other) >= scope.range().end.index) return false;
      const actual = args(other);
      if (listener) {
        return receiver(node) === receiver(other) && handler && !/=>|^function\b/.test(handler) &&
          event === actual[0] && handler === actual[1] && capture(options) === capture(actual[2]);
      }
      if (!handle) return false;
      if (release === "releaseLock" && !other.ancestors().some(p => p.kind() === "finally_clause")) return false;
      return handle === (["disconnect", "close", "releaseLock"].includes(release) ? receiver(other) : actual[0]);
    });
    if (!ok) report(method + " requires matching " + release + (release === "releaseLock" ? " in finally" : ""));
  }
  return errors;
}

assert.equal(check("f.pipe(g); setTimeout(f, 0); new ResizeObserver(f); URL.createObjectURL(b); new WebSocket(url)").length, 5);
assert.equal(check("x.addEventListener('a', f, true); x.removeEventListener('a', f);").length, 1);
assert.equal(check("function a(){x.on('a', f)} function b(){x.off('a', f)}").length, 1);
assert.equal(check("const r = x.getReader(); r.releaseLock()").length, 1);
assert.deepEqual(check("useEffect(() => {const t = setInterval(f,1); x.on('a', f); return () => {clearInterval(t); x.off('a', f)}}, [])"), []);
assert.deepEqual(check("const r = x.getReader(); try { r.read() } finally { r.releaseLock() }"), []);
assert.equal(check("x.addEventListener('a', f, {signal: ac.signal}); other.abort()").length, 1);
assert.deepEqual(check("x.addEventListener('a', f, {signal: ac.signal}); ac.abort()"), []);
assert.deepEqual(check("x.on('a', f); x.removeListener('a', f)"), []);
for (const src of ["packages/aexeo-emdash/src", "packages/aexeo-emdash/scripts", "packages/aexeo-crawl-worker/src", "scripts"]) {
  for (const file of readdirSync(src, { recursive: true }).sort()) {
    if (!/\.(?:[jt]sx?|[cm]js)$/.test(file) || file.endsWith(".d.ts") || file.startsWith("wasm/")) continue;
    const path = join(src, file);
    const source = readFileSync(path, "utf8");
    for (const issue of check(source, file.endsWith(".tsx") ? Lang.Tsx : Lang.TypeScript)) {
      console.error(path + ":" + issue);
      process.exitCode = 1;
    }
  }
}
