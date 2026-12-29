// Check read paths. Full mutation/replay loads have different invariants.
import { strict as assert } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Lang, parse } from "@ast-grep/napi";

function ormIssues(source, lang) {
  const issues = [];
  const root = parse(lang, source).root();
  for (const call of root.findAll({ rule: { kind: "call_expression" } })) {
    const method = call.field("function")?.field("property")?.text();
    if (method !== "findMany" && method !== "findOne") continue;
    const args = call.field("arguments")?.children().find(n => n.kind() === "object");
    const keys = new Set(args?.children().map(pair => pair.field("key")?.text().replaceAll(/['"]/g, "")));
    const report = message => issues.push([call.range().start.line + 1, message]);
    if (!keys.has("select")) report("project fields on list and detail reads");
    if (method === "findMany" && !keys.has("take") && !keys.has("limit")) report("provide a page bound");
    const returned = call.ancestors().find(n => n.kind() === "return_statement");
    if (returned &&
        /^return\s+(?:await\s+)?[\w$.]+\.find(?:Many|One)\(/.test(
          returned.text())) report("return a response DTO");
  }
  return issues;
}
assert.equal(ormIssues("function list(){return db.item.findMany({include: {text:true}})}", Lang.TypeScript).length, 3);
assert.equal(ormIssues("const rows = await db.item.findMany({select:{id:true},take:10})", Lang.TypeScript).length, 0);
assert.equal(ormIssues("const row = db.item.findOne({where:{id:5}})", Lang.TypeScript).length, 1);

const rules = [
  [/./, /\bselect\s+(?:distinct\s+)?\*/gi, "project SQL columns"],
  [/^(?:data-route|findings-view)\.ts$/, /\breadAllStoredDocuments\(/g, "project document metadata before joining list reads"],
  [/^PillarView\.tsx$/, /useResource\(loadFindings,/g, "select the current layer before updating state"],
  [/^RevisionReviews\.tsx$/, /setAudit\(result\)/g, "project the revision editor state"],
  [/^revision-audit\.ts$/, /return\s*\{\s*\.\.\.stored\b/g, "project the stored audit response"],
  [/^review-dispositions\.ts$/, /events\.push\(entry\.value\)|return \{ status: "recorded", review \}/g, "project the stored review"],
  [/\.py$/, /\bresponse\.read\(\s*\)/g, "bound provider JSON"],
  [/^import_scifact\.py$/, /documents\[doc_id\]\s*=\s*abstract\b/g, "retain only requested rationale text"],
  [/^audit_batch\.py$/, /capture_output\s*=\s*True/g, "discard unused subprocess diagnostics"],
  [/^audit\.rs$/, /let mut slim = artifact\.clone\(\)/g, "avoid duplicating page HTML for stdout"],
  [/^runtime\.rs$/, /runtime_output_artifact\("profile"|runtime_output_artifact\("crawl", &audit, &findings_to_render/g, "avoid rebuilding saved or unused pages"],
  [/^runtime\.rs$/, /\bload_audit_artifact\(/g, "use the comparison projection"],
  [/^verification\.rs$/, /load_audit_artifact\(path\)\?\.findings/g, "stream findings-only reads"],
  [/^wasm\.rs$/, /ExternalGateResults::new\(values\.clone\(\)\)/g, "avoid copying matching results before validation"],
  [/^artifact_probe\.rs$/, /let parsed: serde_json::Value/g, "stream a bounded path projection"],
];

for (const base of ["packages/aexeo-emdash/src", "packages/aexeo-crawl-worker/src", "adapters", "crates"]) {
  for (const file of readdirSync(base, { recursive: true }).sort()) {
    if (!/\.(tsx?|py|rs)$/.test(file) || /(^|\/)(tests?\/|test_)|\.d\.ts$|(^|\/)wasm\//.test(file)) continue;
    const path = join(base, file);
    const source = readFileSync(path, "utf8");
    const report = (line, message) => {
      process.exitCode = 1;
      console.error(path + ":" + line + ": " + message);
    };
    if (/\.tsx?$/.test(file) && /\bfind(?:Many|One)\b/.test(source)) {
      for (const issue of ormIssues(source, file.endsWith(".tsx") ? Lang.Tsx : Lang.TypeScript)) report(...issue);
    }
    for (const [pattern, match, message] of rules) {
      if (!pattern.test(file.split("/").at(-1))) continue;
      for (const result of source.matchAll(match)) report(source.slice(0, result.index).split("\n").length, message);
    }
  }
}
