// Check production implementations, including Rust files that embed tests.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { Lang, parse } from "@ast-grep/napi";
import { getJscpdReport } from "jscpd";

const threshold = 2;
const inputs = new Map();
const testModules = new Set();

function readSources(directory, include) {
  for (const name of readdirSync(directory, { recursive: true }).sort()) {
    if (!include(name.split(sep).join("/"))) continue;
    const file = join(directory, name);
    const text = readFileSync(file, "utf8");
    // Match only top-level cfg(test) items ending at a rustfmt column-zero
    // brace. Preserve subsequent line numbers for diagnostics.
    if (name.endsWith(".rs")) {
      const production = text.replace(/^#\[cfg\(test\)\]\s*(?:mod\s+(\w+);|(?:#\[[^\n]*\]\s*)?(?:pub(?:\(crate\))?\s+)?(?:mod|fn)\s+\w+[^]*?^})/gm,
        (block, external) => {
          if (external) {
            const parent = /^(lib|main|mod)\.rs$/.test(file.split(sep).at(-1)) ? dirname(file) : file.slice(0, -3);
            testModules.add(join(parent, external + ".rs"));
            testModules.add(join(parent, external, "mod.rs"));
          }
          return "\n".repeat(block.split("\n").length - 1);
        });
      inputs.set(file, production.trimEnd() + "\n");
    } else {
      inputs.set(file, text);
    }
  }
}

function formatting(file, code) {
  if (/(^|\/)lib\/formatters(\/|\.)/.test(file)) return [];
  const root = parse(file.endsWith(".tsx") ? Lang.Tsx : Lang.TypeScript, code).root();
  return root.findAll({ rule: { kind: "member_expression" } }).filter(node =>
    node.field("object")?.text() === "Intl" || node.field("property")?.text() === "toLocaleDateString"
  ).map(node => file + ":" + (node.range().start.line + 1) + ": use lib/formatters");
}

assert.equal(formatting("view.tsx", "new Intl.NumberFormat(); a.toLocaleDateString()").length, 2);
assert.deepEqual(formatting("lib/formatters.ts", "new Intl.NumberFormat()"), []);
for (const root of ["crates", "packages"]) {
  for (const pkg of readdirSync(root, { withFileTypes: true })) {
    if (!pkg.isDirectory() || !readdirSync(join(root, pkg.name)).includes("src")) continue;
    readSources(join(root, pkg.name, "src"), name =>
      !name.startsWith("wasm/") && !name.endsWith(".d.ts") && /\.(rs|[jt]sx?)$/.test(name));
  }
}
readSources("adapters", name => name.endsWith(".py") && !/(^|\/)(test_|tests\/|\.venv\/)/.test(name));
for (const file of testModules) inputs.delete(file);

const dir = mkdtempSync(join(tmpdir(), "aexeo-dup-"));
try {
  let sources = 0;
  for (const [file, text] of inputs) {
    if (!text.trim()) continue;
    if (/\.[jt]sx?$/.test(file)) {
      for (const issue of formatting(file.split(sep).join("/"), text)) {
        console.error(issue);
        process.exitCode = 1;
      }
    }
    if (text.split("\n").length > 20000 || Buffer.byteLength(text) > 2_000_000) {
      throw new Error(file + " exceeds jscpd scan limits");
    }
    const target = join(dir, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
    sources++;
  }
  const report = getJscpdReport(["--min-tokens", "60", "--threshold", String(threshold),
    "--max-lines", "20000", "--max-size", "2mb", "--min-lines", "5", "."], { cwd: dir });
  const result = report.statistics.total;
  if (!result.lines || !Number.isFinite(result.percentage)) throw new Error("Missing duplication results");
  console.log(result.sources + " sources scanned out of " + sources + " inputs, " +
    result.duplicatedLines + " repeated lines out of " + result.lines + " (" + result.percentage.toFixed(3) + "%)");
  if (result.percentage > threshold || process.argv.includes("--list")) {
    const location = part => relative(dir, join(dir, part.name)) + ":" + part.start;
    for (const clone of report.duplicates.sort((a, b) => b.lines - a.lines)) {
      console.log(location(clone.firstFile), location(clone.secondFile), clone.lines + " lines");
    }
  }
  if (result.percentage > threshold) process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
