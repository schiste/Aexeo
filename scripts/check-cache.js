// Check production scopes, including the JS executed in a long-lived Chromium runner.
import { strict as assert } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Lang, parse } from "@ast-grep/napi";

function issues(source, lang) {
  const root = parse(lang, source).root();
  const errors = [];
  function report(node, message) {
    errors.push([node.range().start.line + 1, message]);
  }
  const moduleScope = node => !node.ancestors().some(parent =>
    ["function_declaration", "function_expression", "method_definition", "arrow_function"].includes(parent.kind())
  );
  for (const node of root.findAll({ rule: { kind: "variable_declarator" } })) {
    const name = node.field("name")?.text() ?? "";
    const value = node.field("value")?.text() ?? "";
    if (/cache/i.test(name) && /^(?:\{\s*\}|Object\.create\(null\))$/.test(value) && moduleScope(node)) {
      report(node, "Module cache needs a bounded lifetime and scoped keys.");
    }
  }
  for (const node of root.findAll({ rule: { kind: "new_expression" } })) {
    const name = node.field("constructor")?.text();
    if (name !== "Map" && name !== "globalThis.Map") continue;
    if (!moduleScope(node)) continue;
    report(node, "Module Map retains keys across requests. Scope or bound its lifetime.");
  }
  for (const node of root.findAll({ rule: { kind: "call_expression" } })) {
    const callee = node.field("function")?.text().replaceAll(/\s|\?/g, "");
    if (callee && /(?:^|\.)localStorage(?:\.setItem|\[["']setItem["']\])$/.test(callee)) {
      report(node, "Persist only through versioned, session-scoped storage.");
    }
  }
  for (const node of root.findAll({ rule: { kind: "pair" } })) {
    const key = node.field("key")?.text().replaceAll(/["']/g, "");
    const value = node.field("value")?.text();
    if (key === "staleTime" && (value === "Infinity" || value === "Number.POSITIVE_INFINITY")) {
      report(node, "Use finite freshness and mutation invalidation.");
    }
  }
  return errors;
}

assert.equal(issues("const pageCache = {};", Lang.TypeScript).length, 1);
assert.equal(issues("export const c = new Map<string, number>();", Lang.TypeScript).length, 1);
assert.equal(issues("const a = new WeakMap(); function load() { return new Map(); }", Lang.TypeScript).length, 0);
assert.equal(issues("window.localStorage.setItem(k,v); localStorage['setItem'](k,v);", Lang.JavaScript).length, 2);
assert.equal(issues("const opts = { staleTime: Infinity };", Lang.Tsx).length, 1);

function scan(path, source, lang, offset = 0) {
  for (const [line, message] of issues(source, lang)) {
    console.error(path + ":" + (line + offset) + ": " + message);
    process.exitCode = 1;
  }
}
for (const base of ["packages/aexeo-emdash/src", "packages/aexeo-crawl-worker/src"]) {
  for (const file of readdirSync(base, { recursive: true }).sort()) {
    if (!/\.tsx?$/.test(file) || file.endsWith(".d.ts")) continue;
    const path = join(base, file);
    const source = readFileSync(path, "utf8");
    if (/cache|\b(?:Map|localStorage|staleTime)\b/i.test(source)) {
      scan(path, source, file.endsWith(".tsx") ? Lang.Tsx : Lang.TypeScript);
    }
  }
}

const runner = "crates/aexeo-core/src/runtime/playwright.rs";
const rust = readFileSync(runner, "utf8");
const fragments = [...rust.matchAll(/const PLAYWRIGHT_\w+: &str = r#"([^]*?)"#;/g)];
assert.ok(fragments.length > 0, "missing embedded browser helpers");
for (const fragment of fragments) {
  scan(runner, fragment[1], Lang.JavaScript, rust.slice(0, fragment.index).split("\n").length - 1);
}
