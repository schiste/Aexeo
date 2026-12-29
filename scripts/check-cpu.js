// Guard the expensive operations identified by the CPU audit. Check request
// code only. Command-line setup and test instrumentation can use sync I/O.
import { strict as assert } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Lang, parse } from "@ast-grep/napi";

function check(path, source, pattern, message, allowed = 0) {
  for (const match of [...source.matchAll(pattern)].slice(allowed)) {
    const line = source.slice(0, match.index).split("\n").length;
    console.error(path + ":" + line + ": " + message);
    process.exitCode = 1;
  }
}

function loopRegex(source, lang) {
  const root = parse(lang, source).root();
  return root.findAll({ rule: { kind: "new_expression" } }).filter(n =>
    n.field("constructor")?.text() === "RegExp" &&
    n.ancestors().some(p => /^(?:for_in|for|while|do)_statement$/.test(p.kind()) ||
      (p.kind() === "call_expression" && /\.(?:map|forEach|filter|reduce|some|every)$/.test(p.field("function")?.text() ?? ""))));
}
assert.equal(loopRegex("for(const x of xs) new RegExp(x)", Lang.TypeScript).length, 1);
assert.equal(loopRegex("const re = new RegExp(x); for (const x of xs) re.test(x)", Lang.TypeScript).length, 0);
for (const base of ["packages/aexeo-emdash/src", "packages/aexeo-crawl-worker/src"]) {
  for (const file of readdirSync(base, { recursive: true }).sort()) {
    if (!/\.tsx?$/.test(file) || file.endsWith(".d.ts")) continue;
    const path = join(base, file);
    const source = readFileSync(path, "utf8");
    if (!source.includes("RegExp")) continue;
    for (const n of loopRegex(source, file.endsWith(".tsx") ? Lang.Tsx : Lang.TypeScript)) {
      console.error(path + ":" + (n.range().start.line + 1) + ": hoist regular expressions");
      process.exitCode = 1;
    }
  }
}

const rust = "crates/aexeo-core/src/";
const plugin = "packages/aexeo-emdash/src/";
const admin = plugin + "admin/";
for (const [file, pattern, message, allowed] of [
  [rust + "surfaces.rs", /surfaces\.iter\(\)\.any\(\|existing\|/g, "index surface identity"],
  [rust + "html_rules.rs", /reciprocal_targets: BTreeSet<String> = target_page/g, "reuse reciprocal targets"],
  [rust + "link_report.rs", /\.any\(\|alias\| normalized_url\(&alias\.url\)/g, "index resolved aliases"],
  [rust + "runtime.rs", /to_vec_pretty\(&checkpoint\)/g, "stream checkpoint writes"],
  [rust + "runtime/playwright.rs", /fs\.\w+Sync\(/g, "await browser artifact I/O"],
  [rust + "intelligence/truth.rs", /serde_json::from_str(?:::[^\n(]+)?\(&block\.raw\)/g, "reuse inferred evidence", 1],
  [rust + "intelligence/truth/inference.rs", /serde_json::from_str(?:::[^\n(]+)?\(&block\.raw\)/g, "reuse inferred evidence", 1],
  [plugin + "suppressions.ts", /new RegExp\(/g, "use bounded route matching"],
  [plugin + "plugin.ts", /const changed = await refreshInputChanged|const sameEntry = \(await ctx\.kv\.list/g, "avoid full decoding for partial or targeted checks"],
  [plugin + "data-route.ts", /findings\.sort\(/g, "bucket findings by severity"],
  [admin + "finding-display.tsx", /\{findings\.map\(/g, "bound visible findings"],
  [admin + "Findings.tsx", /routes\.filter\(showRouteDetails\)\.map\(/g, "bound route details"],
  [admin + "RevisionReviews.tsx", /audit\?\.report\.gates\.flatMap|\{events\.map\(/g, "isolate choices and bound history rows"],
  [admin + "Facts.tsx", /result\.validation\.(?:errors|warnings)\.map\(/g, "bound validation lists"],
  ["packages/aexeo-crawl-worker/src/worker.ts", /\[\.\.\.existing, \.\.\.additional\]/g, "reuse local findings"],
]) {
  check(file, readFileSync(file, "utf8"), pattern, message, allowed);
}
