// Check transaction ownership at mutation sites. The TypeScript parser ignores
// examples in comments and handles nested callbacks and optional chaining.
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, Lang } from "@ast-grep/napi";

function scan(file, source) {
  const root = parse(file.endsWith(".tsx") ? Lang.Tsx : Lang.TypeScript, source).root();
  const issues = [];
  const calls = root.findAll({ rule: { kind: "call_expression" } });
  const receiver = call => call.field("function")?.field("object")?.text();
  const method = call => call.field("function")?.field("property")?.text() ?? call.field("function")?.text();
  const reads = new Map();
  const report = (node, why) => issues.push(file + ":" + (node.range().start.line + 1) + ": " + why);
  for (const call of calls) {
    const name = method(call);
    const read = /^find(First|One|Unique|ById)?(OrThrow)?$/.test(name);
    const update = /^update(Many)?$/.test(name);
    const command = /^(saveManifest|validateManifest|runRevisionAudit|saveReview)$/.test(name);
    const writer = /^(set|delete)$/.test(name) || name?.endsWith("Locked");
    if (!read && !update && !command && !writer && name !== "useEffect") continue;
    // Walking the entire ancestor chain for every call dominated scan time.
    const parents = call.ancestors();
    const context = parents.filter(n => n.kind() === "call_expression").map(method);
    if (read || update) {
      const scope = parents.find(n => ["function_declaration", "arrow_function", "function_expression", "method_definition"].includes(n.kind())) ?? root;
      const id = scope.range().start.index + ":" + receiver(call);
      if (read) reads.set(id, true);
      if (update && reads.has(id) && !context.some(n => /^\$?transaction$|^withTransaction$/.test(n))) {
        report(call, "find followed by update outside a transaction");
      }
    }
    if (name === "useEffect") {
      const body = call.field("arguments")?.text() ?? "";
      if (/\b(await|then)\b/.test(body) && /\b(set[A-Z]\w*|dispatch)\s*\(/.test(body) &&
          !/\.abort\s*\(|\b(cancelled|canceled|active|ignore)\s*=/.test(body)) {
        report(call, "async effect delivery without cancellation");
      }
    }
    if (command && /admin\/.*\.tsx$/.test(file) &&
        !context.includes("runExclusive")) {
      report(call, "use runExclusive for UI commands");
    }
    if (!writer || !/(^|\/)(plugin|presence-route|manifest-state)\.ts$/.test(file)) continue;
    const guarded = context.includes("withKvWrite") || parents.some(n =>
      n.kind() === "function_declaration" && n.field("name")?.text().endsWith("Locked"));
    if (!guarded && ((/^(set|delete)$/.test(name) && /(^|\.)kv$/.test(receiver(call))) ||
        name?.endsWith("Locked"))) report(call, "KV mutation outside withKvWrite");
  }
  return issues;
}

const unsafe = "await db.items.findUnique(id); await db.items.update(row)";
assert.equal(scan("x.ts", unsafe).length, 1);
assert.deepEqual(scan("x.ts", "db.$transaction(async tx => { " + unsafe.replaceAll("db.", "tx.") + " })"), []);
assert.equal(scan("x.tsx", "useEffect(() => { load().then(r => setData(r)) }, [])").length, 1);
assert.equal(scan("plugin.ts", "async function saveLocked() { await kv.set(k,v) } saveLocked()").length, 1);
assert.deepEqual(scan("plugin.ts", "withKvWrite(kv, async () => kv.set(k,v))"), []);

for (const src of ["packages/aexeo-emdash/src", "packages/aexeo-crawl-worker/src"]) {
  for (const name of readdirSync(src, { recursive: true }).sort()) {
    if (!/\.tsx?$/.test(name) || name.endsWith(".d.ts")) continue;
    const file = join(src, name);
    const source = readFileSync(file, "utf8");
    // All mutation entry points have a literal identifier in this rule set.
    if (!/update|useEffect|saveManifest|validateManifest|runRevisionAudit|saveReview|Locked|set|delete/.test(source)) continue;
    for (const issue of scan(file, source)) {
      console.error(issue);
      process.exitCode = 1;
    }
  }
}
