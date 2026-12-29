// Check catch clauses and promise handlers, including comment-only blocks.
import { Lang, parse } from "@ast-grep/napi";
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

function silentHandlers(source, lang) {
  const root = parse(lang, source).root();
  const handlers = root.findAll({ rule: { kind: "catch_clause" } });
  for (const call of root.findAll({ rule: { kind: "call_expression" } })) {
    const method = call.field("function")?.field("property");
    if (method?.text() !== "catch") continue;
    const handler = call.field("arguments")?.children().find(child => child.isNamed() && child.kind() !== "comment");
    if (handler) handlers.push(handler);
  }
  return handlers.filter(handler => {
    const body = handler.field("body");
    if (!body) return false;
    if (body.kind() !== "statement_block") return body.text() === "undefined";
    return !body.children().some(node =>
      node.isNamed() && !["comment", "empty_statement"].includes(node.kind()));
  });
}

assert.equal(silentHandlers("try { run() } catch { /* ignore */ } task.catch(() => {})", Lang.TypeScript).length, 2);
assert.equal(silentHandlers("try { run() } catch (e) { throw e; } task.catch(report)", Lang.Tsx).length, 0);

for (const src of ["packages/aexeo-emdash/src", "packages/aexeo-crawl-worker/src"]) {
  for (const file of readdirSync(src, { recursive: true }).sort()) {
    if (!/\.tsx?$/.test(file) || file.endsWith(".d.ts")) continue;
    const path = join(src, file);
    const lang = file.endsWith(".tsx") ? Lang.Tsx : Lang.TypeScript;
    for (const node of silentHandlers(readFileSync(path, "utf8"), lang)) {
      console.error(path + ":" + (node.range().start.line + 1) + ": silent error handler");
      process.exitCode = 1;
    }
  }
}
