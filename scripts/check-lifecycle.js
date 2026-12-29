// Use syntax nodes so comments, string literals, HTML attributes and separate
// functions cannot add flags to a component's lifecycle.
import { Lang, parse } from "@ast-grep/napi";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { strict as assert } from "node:assert";

const lifecycle = /^(?:is|has)?(?:loading|loaded|submitting|submitted|pending|processing|processed|failed|error|success|succeeded|saving|saved|refreshing|complete|completed)$/i;
const scopeKinds = new Set(["function_declaration", "function_expression", "arrow_function", "method_definition", "program"]);

function scan(path, source) {
  const root = parse(path.endsWith(".tsx") ? Lang.Tsx : Lang.TypeScript, source).root();
  const groups = new Map();
  function record(scope, name) {
    if (!scope || !name || !lifecycle.test(name)) return;
    const start = scope.range().start;
    if (!groups.has(start.index)) groups.set(start.index, { line: start.line + 1, names: new Set() });
    groups.get(start.index).names.add(name);
  }
  for (const property of root.findAll({ rule: { kind: "property_signature" } })) {
    if (/^:\s*boolean$/.test(property.field("type")?.text())) {
      record(property.parent(), property.field("name")?.text());
    }
  }
  for (const variable of root.findAll({ rule: { kind: "variable_declarator" } })) {
    const value = variable.field("value");
    const name = variable.field("name");
    if (!value || !name) continue;
    const hook = name.kind() === "array_pattern" && value.kind() === "call_expression"
      && /^(?:React\.)?useState$/.test(value.field("function")?.text())
      && (/^<boolean>$/.test(value.field("type_arguments")?.text())
        || /^\(\s*(?:true|false)\s*\)$/.test(value.field("arguments")?.text()));
    if (hook || ["true", "false"].includes(value.kind()) || /^:\s*boolean$/.test(variable.field("type")?.text())) {
      record(variable.ancestors().find(parent => scopeKinds.has(parent.kind())),
        hook ? name.children().find(node => node.kind() === "identifier")?.text() : name.text());
    }
  }
  for (const pair of root.findAll({ rule: { kind: "pair" } })) {
    if (["true", "false"].includes(pair.field("value")?.kind())) record(pair.parent(), pair.field("key")?.text());
  }
  return [...groups.values()].filter(group => group.names.size >= 3)
    .map(({ line, names }) => path + ":" + line + ": model lifecycle flags as a union: " + [...names].join(", "));
}

assert.equal(scan("x.ts", "interface X { isPending: boolean; isFailed: boolean; isProcessed: boolean }").length, 1);
assert.equal(scan("x.tsx", "function View() { const [loading] = useState(false); const [isSuccess] = React.useState<boolean>(false); const isError = false; }").length, 1);
assert.equal(scan("x.ts", "const state = { loading: true, success: false, error: false };").length, 1);
assert.equal(scan("x.tsx", "function View() { let pending = true; let isError = false; return <input readOnly disabled /> } function Other() { let success = true }").length, 0);

for (const src of ["packages/aexeo-emdash/src", "packages/aexeo-crawl-worker/src"]) {
  for (const file of readdirSync(src, { recursive: true }).sort()) {
    if (!/\.tsx?$/.test(file) || file.endsWith(".d.ts")) continue;
    const path = join(src, file);
    for (const finding of scan(path, readFileSync(path, "utf8"))) {
      console.error(finding);
      process.exitCode = 1;
    }
  }
}
