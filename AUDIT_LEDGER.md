# Aexeo audit ledger

Baseline [schiste/Aexeo main at 8b1a1a6](https://github.com/schiste/Aexeo/tree/8b1a1a6687d177e0ca16b2f3f0b5708d1f2db927). Source locations refer to the revision listed in each discovery manifest, or to this baseline when no revision is specified.

## Execution order

A checked box means discovery (A), a tested fast gate (B), remediation (C) and verification with diff review (D) are complete. Finish each audit before starting the next. Keep commits and PRs to 3–5 files. Preserve routes, schemas, database names, wire formats and published exports.

### Wave 1 · Subtract first

- [x] **#4** Dead code, zombie exports and orphan artifacts · GREEN
- [x] **#13** Bundle, dependency and supply-chain bloat · GREEN

### Wave 2 · Trust and architectural boundaries

- [x] **#11** Configuration hygiene and secret isolation · GREEN
- [x] **#5** Type safety and boundary validation · GREEN
- [x] **#12** Redundant defensive checks · GREEN
- [x] **#14** Architectural layer boundaries · RED

### Wave 3 · Domain correctness and concurrency

- [x] **#1** Implicit state machines and lifecycle flags · RED
- [x] **#7** Error swallowing and silent failures · GREEN
- [x] **#8** Race conditions and concurrency hazards · RED
- [x] **#9** Duplicate business logic and semantic drift · RED

### Wave 4 · Latency, CPU and memory

- [x] **#2** Memory leaks and resource cleanup · YELLOW
- [x] **#3** Data fetching, I/O cascades and sequential async work · YELLOW
- [x] **#6** Over-fetching and payload bloat · GREEN
- [x] **#10** CPU hotspots and render thrashing · YELLOW
- [x] **#15** Cache invalidation, stampedes and memory bounds · YELLOW

GREEN uses direct worker execution. YELLOW scopes discovery and patching to one directory or module at a time (max discovery, xhigh patching). RED requires frontier planner or human design review before a lightweight worker proceeds past Phase A.

## Repository map

- `Cargo.toml:1–9` lists the CLI, core, contracts, EmDash bridge and local tempfile crate. Rust 1.99.1 is pinned in `rust-toolchain.toml:14–16`. CI calls `scripts/check-repo.sh` through `.github/workflows/ci.yml:253`. The code checks include rustfmt, strict Clippy, workspace Clippy with warnings denied, all-target Cargo tests, Python suites, CLI integration tests and isolated crate checks (`scripts/check-code.sh:8–42`).
- Root `package.json:1–7` is private Playwright tooling. The npm packages have separate manifests and lockfiles. EmDash uses TypeScript, React, esbuild, Vitest and bundled WASM smoke tests. The Cloudflare worker uses Wrangler, TypeScript and Node tests. See `.github/workflows/ci.yml:47–186` for package and Python adapter jobs.
- Both package `tsconfig.json` files enable strict mode and unchecked index checks. Neither enables `noUnusedLocals` or `noUnusedParameters`. No Knip, ESLint or Stylelint gate was found in the package scripts or CI.

## Wave 1 · Audit #4 · Phase A

**Discovery complete.** Seven unused imports, seven unconsumed helper functions and one unused worker alias across ten files. Three further values are used locally and can be made private. No production code, tests, build files or CI settings changed. Phase B has not started.

### Reachability and exclusions

| Area | Roots and evidence | Disposition |
| --- | --- | --- |
| Rust | `crates/aexeo-cli/src/main.rs:13–16` calls the builder at `crates/aexeo-cli/src/cli.rs:5` and dispatcher at `crates/aexeo-cli/src/commands/utility.rs:49`. All 37 top-level registrations match dispatch arms. Following module declarations and path attributes from the CLI and four library roots across conditional configurations accounts for 157 source files (29 CLI, 111 core, 7 contracts, 9 bridge, 1 tempfile). | No detached Rust module or unbound top-level command found. Module membership does not establish that every function runs. Keep test targets, examples, and the fixture helper at `crates/aexeo-cli/tests/support.rs:20–21`, called at `crates/aexeo-cli/tests/intelligence_integration.rs:210–211`. |
| WASM and worker | Nine JS bindings in `crates/aexeo-emdash-bridge/src/wasm.rs:49–390`. The bridge disables core defaults at `crates/aexeo-emdash-bridge/Cargo.toml:19`, while native builds use `net` at `crates/aexeo-core/Cargo.toml:11–13`. Cloudflare calls the default fetch handler at `packages/aexeo-crawl-worker/src/worker.ts:58–69` for preflight and POST /evaluate. | Preserve generated glue, declaration files, host callbacks and feature-specific paths. All four non-declaration worker modules have consumers or are entry points. |
| EmDash | `packages/aexeo-emdash/package.json:28–54` publishes root, content, configured, admin and sandbox entries. `packages/aexeo-emdash/scripts/build-bundle.mjs:157,175,210,229,249` in that package builds them. Source and build graphs together account for all 43 non-declaration plugin modules. | Preserve all five export paths, including descriptor re-exports. No unnecessary public barrel identified. The runtime bundle uses a substitution detailed below. |
| Admin UI | `packages/aexeo-emdash/src/index.ts:182` registers the React entry. `packages/aexeo-emdash/src/admin.tsx:27–41` maps seven paths. `packages/aexeo-emdash/src/configured.ts:454–469` explains /facts and the separate /document page. | No unrouted React page found. Keep /facts for bookmarks and /findings for triage. No confirmed unused React prop, store action, standalone stylesheet or static UI asset. HTML under CLI fixtures and evaluation trials is input data. |
| Python and tooling | Checked 65 adapter files and 44 script files against CI, release workflows, hooks, package scripts, fixture loading and tests. See `.github/workflows/ci.yml:182–186,253`, `.github/workflows/release-internal.yml:156–158` and `scripts/build-semantic-release.sh:27–28`. | Keep dynamically discovered tests and packaged tools. Optional validation imports trigger dependency checks at `docs/specs/content-gate/v2/test_compare_offline_receipts.py:148–151` and `docs/specs/content-gate/v2/test_receipt_interop.py:282–287,297–301`. |

No conventional ORM, migration registry, separate SPA router or SSR application was identified. Searches for deprecated handlers, permanently enabled rollout flags and commented implementations yielded no confirmed removals. Documentation examples, host registrations and test-only consumers were excluded.

### Itemized remediation candidates

Paths prefixed with **E/** are relative to `packages/aexeo-emdash/`. **W/** means `packages/aexeo-crawl-worker/`. Counts refer to bindings, so a row may cover more than one.

| Location | Evidence and defect | Risk and proposed fix after the gate |
| --- | --- | --- |
| E/src/admin/PillarView.tsx:23,25 | TypeScript TS6196 for `FindingRow` and `LayerBreakdown`. | Low. Drop both type imports. Retain the payload and route types. |
| E/src/data-route.ts:24 | TS6133 for `readFindings`. The function itself is live at E/src/plugin.ts:734. | Low. Remove the import specifier only. Preserve the response shape. |
| E/tests/admin-route-parity.test.ts:5 | TS6196 for `SiteIntelligenceScore`. | Low. Drop the type import and keep `Finding` and all parity checks. |
| E/scripts/build-bundle.mjs:16 | `writeFile` has no read in this module. JS unused-symbol diagnostic TS6133. | Low. Remove only this binding. The version sync script has its own live import. |
| adapters/jev/test_audit_batch.py:1 | `json` has no AST name loads. | Low. Drop this import and retain the discovered test. |
| adapters/jev/test_json_input.py:3 | `json` has no AST name loads. Occurrences at lines 27–28 are filename suffixes. | Low. Drop this import without changing input fixtures. |
| E/src/findings-view.ts:475–481 | No reference to `topBlockersLine` outside its definition. The score widget at lines 460–473 deliberately returns an unavailable message. E/tests/score-widget.test.ts:10–24 asserts this. | Low. Remove the formatter. Preserve the widget, score type and message. |
| E/src/evaluator.ts:24,33,37 | No source, test or published entry consumes `evaluate`, `errorFindings` or `findingsByRoute`. E/src/sandbox-entry.ts:24,98 imports only `scoreSite`. The map at E/src/plugin.ts:1131 is a different binding. | Moderate because of build substitution. Remove the three functions and resulting unused imports and private `EvaluateOptions` at line 18. Retain scoring and bridge contracts. |
| E/src/evaluator-sandbox.ts:23,41,45 | The same three helpers have no consumers in the replacement module. E/scripts/build-bundle.mjs:33–41,185 redirects the sandbox import here. E/tests/sandbox-score.test.ts:3,22 references `scoreSite`. | Moderate. Narrow both implementations together. Keep the sandbox score stub and verify that no WASM enters the sandbox. |
| W/src/wasm/init.ts:33 | Private worker alias `scoreIntelligence` is absent from the consumer import at W/src/worker.ts:27. | Low if confined to this alias. Keep the actual Rust binding at `crates/aexeo-emdash-bridge/src/wasm.rs:69`, glue, declarations and plugin scoring. |

### Internal exports and other maintenance findings

| Location | Evidence | Risk and proposed action |
| --- | --- | --- |
| E/src/findings-view.ts:347,356 | `severityFirst` and `uniqueRoutes` have local callers at lines 373–374 and 508, with no external import found. | Low. Remove only the two export modifiers after checking package declarations. Keep table exports at lines 440 and 544 imported dynamically by E/tests/admin-route-parity.test.ts:250. |
| E/src/plugin.ts:577 | `SITE_GRAPH_RULE_IDS` is read at lines 414 and 591 in the same file. | Low. Keep the set and make it module-private. |
| E/scripts/build-bundle.mjs:59–97,106–130,185 | The sandbox registers two WASM handlers. Neither loader matches a current sandbox input after evaluator substitution. Lines 55–58 explicitly reserve this machinery for possible future use. | Hold. Verify build intent and compare actual artifacts before retiring either plugin. The configured and content targets use different loading paths. |
| E/src/index.ts:37–39 | Comment says the descriptor omits `adminEntry`. Line 182 sets it. | Low. Correct the comment to prevent a false orphan report. Leave registration intact. |

### Compatibility holds

| Location | Why a zero-caller result is insufficient | Decision |
| --- | --- | --- |
| `crates/aexeo-contracts/src/lib.rs:88,127` | `Layer::human_label` and `RuleLayers::touches` lack identified in-tree callers. The crate is supported under `CONTRACTS.md:12–23`. | Retain both. Check downstream usage before proposing an API change. |
| `crates/aexeo-core/src/reporting.rs:1092`, `crates/aexeo-core/src/link_notes.rs:127` | `render_json` and `summary_lines` are public. The filtered summary at `crates/aexeo-core/src/link_notes.rs:145` has different semantics. | Retain both. Removing them could break callers or change report meaning. |
| `crates/aexeo-core/src/time_shim.rs:46,50,54` | Three duration methods mirror native Instant on WASM. Same-name SystemTime calls do not establish use. | Keep conditional API parity. |
| E/src/types.ts:116, E/src/plugin.ts:69–72 | `LAYERS_ORDERED` was documented as a root export at E/CHANGELOG.md:1382–1384. `capabilities` is an explicit compatibility alias. | Retain pending API review. No change to package exports. |
| E/src/findings-view.ts:149,161–173 | The current widget ignores `emptyScoreText`, `score` and `truthLabel`. Configured and sandbox tuning still supply them at E/src/configured.ts:508–516 and E/src/sandbox-entry.ts:95–99. | Keep this compatibility shape and its tests. Avoid removing callbacks based solely on the current render path. |
| `scripts/bench.sh:4–5` | No tracked caller found. This runs ten iterations for humans. `scripts/check-performance.sh:6–7` requests five iterations and JSON. | Retain as a manual entry point. Document its use if maintained. |

### Discovery checks and next checkpoint

- Used a dedicated Git worktree on the default branch revision. The Aethyme broker and Explore executables were unavailable. Three independent read-only reviews used source, manifest, module, workflow and caller tracing. Rust findings are static observations. Cargo was unavailable.
- Ran TypeScript 7.0.2 with locked dependencies in a disposable copy using `npm ci --ignore-scripts`. Baseline `tsc --noEmit` passed for plugin source, plugin tests and the worker. Adding `--noUnusedLocals --noUnusedParameters` produced three source diagnostics and four total with tests included. The worker passed. A separate JS diagnostic scan flagged the unused build import. Python AST inspection covered 58 files.
- In-memory esbuild inspection with dependencies and generated WASM externalized found 42 distinct plugin source inputs across five entries. The remaining non-declaration source, E/src/evaluator.ts, is the pre-substitution import target. A separate sandbox-only bundle with the evaluator redirect and no externals resolved 12 inputs, no WASM and no external imports. This was a reachability check. Full generated WASM builds and unit or integration suites were not run.
- **Next is #4 Phase B.** Measure a sub-two-second check on installed dependencies, prove it detects a real violation, and protect public entries, aliases, test discovery and conditional bindings. Evaluate Knip with explicit roots, TypeScript unused checks, Python F401 and existing Rust warning checks. There are no owned stylesheets to scan today. No gate has been added or timed as a CI job.
- Possible Phase C batches after the gate, counting the ledger in each commit, are the three TypeScript import files plus the build script, the two Python tests plus the private worker alias, and both evaluators plus findings-view and plugin. Keep holds out of remediation. Run focused tests, typechecks, applicable integration suites, the gate and a contract, race and error-handling diff review before each commit.

### #4 Phase B · Reproduction

On a2c5221, TypeScript unused checks caught all four imports. Knip 6.59.0 found 13 exports in 1.09 s including the two compatibility holds. Explicit Vitest entries avoid loading the host build plugin during analysis. Oxlint caught the build import and an intentional rest omission at E/scripts/test-content-collection-wasm.mjs:406. Preserve the omission of metadata coverage from the legacy fixture. Ruff F401 caught both Python imports in 0.06 s. CSS still has no source files. Keep the existing Rust Clippy gate. CI wiring for the new independent checks will land after the corresponding findings are cleared.

### #4 Phase C · Batch 1

Enabled both unused checks in the plugin compiler configuration and removed four import specifiers. Source and test typechecks passed, as did 447 Vitest tests and 1,977 Rust workspace tests with local test servers allowed. All five public entry declaration hashes match the baseline. Diff review found no runtime control flow, error handling or contract changes. The version sync script rewrites the worker version during typecheck. That unrelated generated change was reverted.

### #4 Phase A addendum · Feature-specific finding

The isolated WASM build exposed an unused crate-private re-export at `crates/aexeo-core/src/site.rs:17` and helper at `crates/aexeo-core/src/site/parser.rs:246`. The only caller is `runtime/graph.rs:37`, gated by `crates/aexeo-core/src/lib.rs:53`. Removing the helper breaks crawling. Match the caller's net feature on both definitions and reject future dead code or unused imports in isolated builds.

### #4 Phase B–D · Batch 2

With dead code and unused imports denied in the core manifest, the no-default-features check failed at both addendum locations. Matching the runtime feature cleared both errors. The isolated check took 0.80 s warm, with compilation and lock contention taking longer. Rustfmt, 1,977 workspace tests, release WASM, plugin WASM smoke tests, bridge declaration comparison and 34 workerd tests passed. Review confirmed the helper is crate-private and the network-enabled path is unchanged.

### #4 Phase C · Batch 3

Removed the two unused Python imports and the build script import. The legacy WASM fixture now copies its source before deleting the deliberately absent coverage field. This preserves the original and the negative assertion. Ruff F401, Oxlint, all 40 Jev tests with the real CLI, the plugin bundle, WASM smoke tests and 20-process startup check passed. The diff changes no error or async behavior.

### #4 Phase C · Batch 4

Enabled worker unused checks and removed the unconsumed local score alias. The bridge binding and plugin scoring stay intact. Added regression tests for default permissions after sidecar configuration and the historical five-pillar order. Corrected the misleading admin entry comment. Worker and plugin typechecks, 36 host tests, 34 workerd tests and public declaration and bundle comparisons passed. No route, asynchronous initialization or exception behavior changed.

### #4 Phase C · Batch 5

After batch 1, Knip detected one more unnecessary export at E/src/plugin.ts:1481. The remaining call at line 734 is local. Made `readFindings` and the three previously identified live values private. Removed the seven unconsumed helper functions and the internal options type. Compared all five esbuild outputs with the pre-removal build and all five entry declarations with the baseline. All ten files were byte-identical. Plugin typechecks, 448 tests, WASM smoke tests, startup verification and the new export check passed. Review confirmed the sandbox substitution, bridge calls, local reads and score behavior are unchanged.

### #4 Phase D · Verification and CI

Batches [1171](https://github.com/schiste/Aexeo/pull/1171) through [1175](https://github.com/schiste/Aexeo/pull/1175) landed on main. The new CI job checks files and value exports with Knip, JavaScript unused bindings with Oxlint and Python imports with Ruff. Existing typecheck and Rust jobs enforce the compiler rules. Vitest source patterns are explicit to avoid invoking test host setup during static analysis.

A disposable copy at 863c65d with only root dependencies installed passed the JavaScript gate in 1.08 s and Ruff in 0.03 s, excluding setup. Injecting an unused export into E/src/adapter.ts produced the expected location and a failing status. Removing it restored a pass. Nineteen release gate tests, documentation links and the repository quality command passed. The root lockfile adds only development tools and their dependencies. No runtime, public contract, control flow or error-handling changes in the gate batch.

The original 15 candidates were removed. Four still-used bindings became private. The conditional helper remains available to native crawlers. Public and compatibility holds remain intentionally in place. No stylesheet rule runs because no package owns a stylesheet. Revisit this when introducing CSS. No repository letter-grade scale was found. Report measured results, remaining risks and CI status separately from any qualitative assessment.

## Wave 1 · Audit #13

### Phase A · Discovery at e3d0278

The dead-code job passed in [1176](https://github.com/schiste/Aexeo/pull/1176). For this audit, E/ again denotes packages/aexeo-emdash/.

| Location | Defect or exclusion | Risk and proposed action |
| --- | --- | --- |
| Cargo.toml:27, Cargo.lock:205,221,508 | Builder-only CLI at crates/aexeo-cli/src/cli.rs:3–10 pulls clap_derive and heck. | Avoid two compile-time dependencies. Remove the derive feature, regenerate only the affected lock entries and test CLI output. |
| crates/aexeo-core/Cargo.toml:17,21 | base64 enters the bridge even though only runtime/playwright.rs:2–3 uses it. The runtime has a net feature guard at src/lib.rs:53. | Limit base64 to net. Compare CLI and wasm32 normal dependency trees. No claim about final binary savings. |
| scripts/build_internal_release.sh:87–95, E/scripts/build-wasm.sh:65–70 | Whole-workspace native builds stage only the CLI. Both release build commands allow lock resolution. | Scope the native build to aexeo-cli and lock both builds. Preserve archive names, target checks and smoke tests. |
| E/src/configured.ts:60,66–69,307–340 | The aggregate Zod import retains 64 locale modules. The 949,718-byte configured bundle compresses to 158,614 bytes with gzip. | Prefer static ESM property imports. A production-equivalent in-memory build measured 387,625 bytes and 80,277 gzip. All 150 generated schema parity cases matched. Keep the validator and avoid a new host peer requirement. |
| E/scripts/build-bundle.mjs:157–264 | Five bundles lack enforced byte limits. The other raw sizes are index 18,761, admin 62,663, content 54,194 and sandbox 114,091. | Add size limits on actual build output. React and WASM already stay external. No heavy below-the-fold editor, chart, PDF or icon library found. |
| package.json:8, knip.json:4–5 | Playwright appears unused to Knip but is required by embedded JS at crates/aexeo-core/src/runtime/playwright.rs:25. | Preserve it with a scoped exception. Check unused dependencies and restrict heavy imports. |
| adapters/syntax/review.py:582–607, scripts/build-semantic-release.sh:24–31 | Optional spaCy is already lazy. Offline tests are distributed intentionally. | Retain model isolation and the archive inventory. No removable Python production dependency found. |

### Phase B · Rust graph gate

The new `sh scripts/check-crate-isolation.sh --graph-only` check detected both the unused CLI macro and WASM base64 edge in 0.38 s. It uses locked normal dependency trees including the actual bridge target and features.

### Phase A addendum · Registry checks

The [earlier validation job](https://github.com/schiste/Aexeo/actions/runs/52406982479/job/162109308294) failed the existing cargo-audit gate on Cargo.lock:1270 at e3d0278. serde_json 1.0.154 is affected by RUSTSEC-2026-0650, RUSTSEC-2026-0659 and RUSTSEC-2026-0649. Require 1.0.157 or newer for all four consuming crates. Cargo.lock:969 also pins yanked pin-project-lite 0.2.17. Update this transitive dependency to the non-yanked 0.2.19. Recheck fixtures, CLI output and the bridge.

### Phase C · Rust dependencies

Disabled unused Clap derive macros and gated base64 with net. Only clap_derive and heck left the lockfile. Updated serde_json to 1.0.157 and pin-project-lite to 0.2.19 without unrelated upgrades. Cargo audit 0.22.2 scanned 212 dependencies against 1,698 RustSec advisories with no findings. The locked graph gate passed in 0.57 s. Rustfmt, 1,977 workspace tests, all five isolated crate checks, CLI help comparison and the patched WASM smoke suite passed. Verified no exported type or feature default changed. The patched WASM measured 4,601,167 bytes, up from 4,590,845. The smaller build graph does not imply a smaller binary.

### Phases B–D · Release builds

The new release command test rejected both unlocked invocations in 0.30 s. The native script now builds just aexeo-cli and stages from the selected Cargo target directory. Both scripts pass --locked. All 20 release gate tests passed. Verified native Linux staging and checksum, CLI help with the same executable name, and both WASM builds. Review confirmed the only staged help difference was Clap displaying the platform-specific executable filename. No target checks, checksums, smoke tests or published paths were removed.

### Phases B–D · Plugin bundle

Before editing source, size-limit rejected the configured bundle by 519,718 bytes. Direct Zod builders preserve the validator and schema behavior and retain just one locale. The configured output fell to 387,625 bytes raw (59.2% smaller) and 80,277 gzip (49.4% smaller). Five raw byte budgets allow approximately 10% growth above measured outputs, rounded up to whole decimal kB. CI checks the actual bundle after esbuild. The separate WASM artifact is excluded from the JavaScript numbers.

Clean locked installation and size checks passed in 0.17 s for the check alone. All five public entry declarations matched. Plugin typechecks, 448 Vitest tests, WASM smoke tests, 34 workerd tests and both production npm audits passed. Reviewed the diff for schema defaults, asynchronous loading and errors. Only import binding selection changed in application code. Retained the runtime Zod declaration so the existing production advisory check continues to cover the shipped validator.

### Phase D · Dependency and import gates

[1177](https://github.com/schiste/Aexeo/pull/1177), [1178](https://github.com/schiste/Aexeo/pull/1178) and [1179](https://github.com/schiste/Aexeo/pull/1179) landed on main. Knip runs the dependency check in the integration job because binary resolution needs both package installations. Only root Playwright is explicitly excluded, based on the Rust loader above. The separate static job runs restricted imports and existing unused checks. Probes caught an undeclared package, unused dependency, aggregate Zod import and unused JS import. Clean runs took 1.26 s for dependencies and 1.00 s for the static job command with installed packages and no competing builds. Concurrent builds increased wall times above 2 s. Two unrelated nonblocking array constructor warnings remain at E/src/inventory.ts:148,173.

Reviewed job permissions, package boundaries and runtime error paths. Both npm production audits were clean. Full GitHub validation for the patched revision was still pending when this entry was written. Earlier runs with the old serde_json failed the RustSec check. No advisory was suppressed.

## #11 · Configuration hygiene and secret isolation

### Phase A · Discovery at 879c655

Here and below each new audit uses its named base revision. C/ denotes crates/aexeo-core/src/, L/ crates/aexeo-cli/src/, E/ packages/aexeo-emdash/ and W/ packages/aexeo-crawl-worker/. The tracked tree scan with Gitleaks 8.30.0 found zero leaks. No private value was confirmed in the browser bundle.

| Location | Defect or exclusion | Risk and proposed action |
| --- | --- | --- |
| .gitignore:1, .github/workflows/ci.yml:22,181 | No repository-wide private env file guard or bundle scan. | Ignore local credentials, check tracked files and scan public browser assets after bundling. Keep sandbox and worker bindings server-side. |
| L/commands/content_change.rs:276–280, L/commands/runtime.rs:80–88 | Required paths and credential pairs resolved in command bodies. | Use typed startup readers per command. Preserve OS paths, alias checks and per-field flag precedence. |
| C/plugin.rs:54, C/runtime/playwright.rs:560 | Process configuration in services. | Isolate native optional path readers. Preserve working-directory precedence, feature gates and non-Unicode paths. |
| C/runtime/http.rs:409–422, C/integrations/snippet.rs:89–92, C/integrations/indexnow.rs:150–174,227–231, L/commands/common.rs:32–37 | Missing CF client ID marker and URL-bearing errors reach CLI error chains. | Mark both credential headers sensitive. Strip request URLs from causes and redact contexts. Name integration timeouts without changing durations. |
| E/src/sandbox.ts:100–101, E/src/sandbox-entry.ts:331–335 | Divergent host reads fail in isolates without process. | Share one optional environment reader. Keep explicit option precedence and fail closed on missing hosts. |
| E/src/plugin.ts:279–280,321–323,712,719–727,759,1111–1124, E/src/sandbox-entry.ts:111–113 | Encrypted read errors, page strings and routes reach diagnostics. | Use fixed events and status. Retain the encrypted storage contract and legacy reads. |
| E/src/sidecar.ts:83–116,159–161, E/src/configured.ts:156–158, E/src/content-evaluator.ts:283–284, E/src/admin/Findings.tsx:211 | Raw exceptions and response text can be stored and rendered. | Allow only known safe reasons and status. Preserve result shapes and actionable validation errors. |
| W/src/worker.ts:43–69,179–181,204–208, W/src/content-presets.ts:53–83 | Raw CORS binding and evaluator errors. Malformed JSON errors can echo input. | Parse origins and preset maps at the worker boundary. Allow only safe configuration messages. Retain auth status, OPTIONS and exact true checks. |
| adapters/jev/review.py:107–109, adapters/jev/batch.py:59–61 | Duplicate startup key lookup accepts unusable headers. | Share validation and preserve exit code 2 and credential-free CLEF. |
| scripts/install-aexeo.sh:40,57, scripts/bootstrap-aexeo.template.sh:45,60 | Expanded bearer headers in process arguments. | Use standard input and reject multiline values. Test authenticated and anonymous downloads. |
| scripts/check-release-ci.py:34,65,67, adapters/jev/import_scifact.py:46–75, scripts/evaluate-content-gates.py:563,589,700 | Untrusted CLI output and record identifiers in diagnostics. | Limit remote errors to safe summaries and check intended ID reporting for control characters. |
| C/config/render.rs:192–194,361, C/runtime/playwright.rs:220,314, E/src/presence-check.ts:133,181,230,282,331 | Explicit configuration print and capture artifacts, documented provider defaults and service binding URLs. | Document sensitive outputs. Keep round-trip data, known protocols, loopback restrictions and build-time constants. |

### Phase B · Secret checks

The source check reported six Rust, two TypeScript and two Python reads plus four interpolated installer headers in 0.25 s. Activate this check in CI once those batches land. Pinned Gitleaks detected a temporary synthetic key and passed the clean 9.15 MB snapshot in 1.38 s. The public bundle check rejected a synthetic private Vite name and passed the real descriptor and admin build in 0.05 s. The descriptor legitimately declares the EVAL_TOKEN setting label. Added local ignore patterns, keeping example templates trackable. Verified Python compilation, Ruff, both ignore cases, the archive checksum and 20 release tests. Reviewed the diff for unchanged runtime contracts and redacted output.

### Phase C · Installer credentials

Both standalone installers now pass the bearer header over curl standard input, clear its environment copy and refuse whitespace or control characters. The 16-case test failed in 12 cases before the change and passed afterwards. Both shell syntax checks and all 21 release tests passed. Reviewed anonymous and authenticated JSON and binary requests for preserved arguments, output paths and error propagation. Source findings fell from 14 to 10.

### Phase C · Jev startup

Both authenticated commands validate the key before reading private files. Twelve invalid cases failed before remediation. All 41 Jev tests passed with the real CLI and local HTTP, including exit status 2 and no diagnostic echo. Ruff passed. Review confirmed no changes to CLEF, endpoints or request shape. Eight source findings remain.

### Phase C · Release and corpus diagnostics

Four failing privacy cases now pass. GitHub API failures retain the exit status. Corpus and SciFact failures use one-based positions without exposing identifiers. Checked success payloads, nonzero exits and subprocess handling in the diff. All 24 release, 33 content evaluator and six SciFact-related tests passed, including offline archive checks. Ruff passed.

### Phase C · CLI configuration

Command-specific readers preserve non-Unicode paths, per-field overrides and optional paired authorization. Blank paths and malformed credentials now fail without exposing values. Verified all 613 CLI tests and rustfmt. Reviewed every path alias guard, atomic write and propagated runtime error. Four source findings remain.

### Phase C · Native runtime configuration

Python discovery and Playwright probe paths now load from private configuration functions at operation startup. Inspected invocation timing and feature gates. No cached process state or changed path fallback. All 1,224 core tests, rustfmt and the repository quality check passed. Only two sandbox environment reads remain.

### Phase C · Worker bindings

Three real workerd cases reproduced a private JSON fragment in 500 responses. Only known validation messages cross the boundary now. Invalid SITE_URL no longer enables CORS, while valid HTTP(S) origins are normalized. One shared binding interface covers presets. TypeScript, 36 Worker cases and configured plugin integration passed. Reviewed request ordering, status codes, the legacy array and v2 coverage payload, telemetry opt-in and preflight handling.

### Phase C · HTTP diagnostics

Four targeted tests failed before remediation. Captures mark both CF credentials sensitive. Reqwest error chains keep causes while omitting request URLs. Diagnostic context strips user information, query and fragment. Named timeout values remain unchanged. Reviewed key ownership, validation warnings and intentional payload data. All 1,984 workspace tests, rustfmt and doc links passed. SECURITY.md documents the remaining explicit exports.

### Phase C · Host diagnostics

Encrypted setting read failures no longer concatenate host messages. Admin and evaluation logs use fixed context and bounded categories. Two sentinel tests failed before remediation and passed with 146 other focused cases. Both plugin typechecks passed. Reviewed save ordering, stale-result checks, legacy token reads and encrypted writes.

### Phase C · Stored evaluator details

Four initial sentinel failures now pass. Network and content failures retain the status or reason with stable guidance, without copying response bodies, collection names or parser messages into editor details. Version log fields accept numeric releases. Both typechecks and 146 focused tests passed. Reviewed response shapes and telemetry cleanup on early returns.

### Phase A addendum · Setup URL at 5198684

E/src/sidecar-url.ts:52–98 accepts user information, query and fragment fields in a publicly displayed base URL. E/src/sandbox-entry.ts:242,289,312,353–355 echoes rejected or legacy URLs in Setup. Reject embedded credentials and non-base URL components, omit sensitive input from feedback, and retain valid ports, path prefixes and the existing token rotation flow.

### Phase C · Sandbox configuration

The absent-process and malformed-host cases both failed before remediation. The descriptor and isolate share an optional startup reader with explicit option precedence and wildcard support. Both typechecks, 70 sandbox and host tests and the source scan passed. All 14 original source findings are cleared in 0.19 s. Reviewed capability selection and missing host behavior.

### Phase C · Setup and bridge feedback

A new setup test reproduced plaintext storage. URL input with credentials, queries or fragments now fails before persistence. Invalid new and legacy addresses stay out of rendered feedback. A separate probe injected a bridge error, verifying fixed WASM failure details. Verified valid deployment URLs, encrypted token retention and unchanged failure shapes. 457 plugin tests, both typechecks, real WASM smokes and five entry declaration comparisons passed.

### Phase D · Configuration verification

CI runs the source gate and a TypeScript process.env lint rule. Both rejected a synthetic read and the source gate caught import.meta.env as well. The source and bundle scans passed in 0.17 s and 0.03 s respectively. The 9.18 MB Gitleaks snapshot was clean in 1.46 s standalone and 3.45 s under concurrent compilation. Timings exclude installation. No hard wall-clock guarantee under load.

Rechecked 37 workerd tests after both WASM builds. Knip, Oxlint, Ruff and repository quality passed with two existing nonblocking array-construction warnings. Reviewed all batches for unchanged routes, response and entry types, auth ordering and propagated failures. GitHub validation on the dependency fix in #1177 now passes all nine jobs. Newer runs are still pending.

## #5 · Type safety and boundary validation

### Phase A · Discovery at b04cab9

Both TypeScript projects already require strict mode and checked indices. No Python type ignores, SQL row adapters, money amounts or user/organization ID pair surfaced. Keep published string IDs and distinguish internal audit and gate identities at the review boundary. Generated WASM glue stays behind its hand-written adapter. Line references below use E/ and W/ as above.

| Location | Defect or exclusion | Risk and proposed action |
| --- | --- | --- |
| L/commands/content.rs:211,238 and crates/aexeo-emdash-bridge/src/wasm.rs:158,183,245,410,423,462 | Typed map and value reads accept duplicate object keys before checking coverage. | Reuse the contracts unique-key decoder at bounded inputs. Preserve permissive v1 and open CMS extras. Validate present capability flags and arrays at :249–263. |
| W/src/worker.ts:150–161, W/src/content-presets.ts:46,57,93–126 | Seven raw parses, unchecked request and report assertions. | Narrow config, collections, findings, projections and reports. Keep malformed request 400, invalid bridge document 500 and provider failure semantics for both response versions. |
| E/src/evaluator.ts:22, E/src/configured.ts:147,624, E/src/content.ts:88,129,204,227,286 | Bridge casts let malformed scores, projections and gates reach callers. | Use checked adapters before returning typed values. Retain extension fields and all declaration shapes. |
| E/src/sidecar.ts:118–155, E/src/plugin.ts:1397–1425,1481–1491, E/src/data-route.ts:177,246, E/src/findings-view.ts:295,491 | Items of findings arrays are trusted, gate values are coerced and KV shapes assumed. | Check legacy and current envelopes, document metadata and assessment fields before rendering or persistence. |
| E/src/facts-route.ts:47,99,124–140, E/src/data-route.ts:375 | Validation arrays and booleans are asserted. | Verify validation results before write or display. Retain Rust manifest checks and bad request handling. |
| E/src/presence-route.ts:75,89,98, E/src/presence-check.ts:119,190,242,287,366 | Unchecked cached and remote results. | Narrow provider responses and cached values. Keep missing and unavailable separate. |
| E/src/admin/Findings.tsx:89,110, PillarView.tsx:66,87, Facts.tsx:67,87,108,355, EntityPresence.tsx:338, RevisionReviews.tsx:24 | Seven JSON response casts hand unverified data to the UI. | Decode the shared success/error envelope and route-specific payloads. |
| E/src/review-dispositions.ts:38–44,78–110, E/src/revision-audit.ts:165,216,251,295,385–391 | KV history and review identity assumed, nullable field and callback assertions. | Check revision identity, history and event shape. Carry correlated fields together and narrow active callbacks. |
| E/src/adapter.ts:181,359,436,450,628,692, E/src/inventory.ts:148–201, E/src/plugin.ts:608,1010–1037, E/src/cms-coverage.ts:47, E/src/data-route.ts:312 | Non-null assertions and a portable block double cast obscure actual bounds. | Narrow elements and iterate paired values. Preserve item order, coverage and bounded concurrency. |
| E/src/plugin.ts:479,497,526, E/src/sandbox-list-coverage.ts:17, E/src/revision-audit.ts:98 | Parsed values already checked or cloned for an exact digest. | Use the common unknown-returning parser without changing existing validation or digest inputs. |
| E/src/wasm-init.ts:102–104, E/src/configured.ts:301–342,433–445 | Generated WebAssembly bindings and host registration types. | Isolate generated ABI casts. Check whether host adapters can replace registration casts without changing host signatures. |
| adapters/jev/evaluate.py:14,38–46,58–62,72–78 | A probe accepted True as ID 1, empty IDs, null claims and array sources. | Require nonblank strings before indexing or binding snapshots. Retain unsourced claims where permitted. Python adapter parsers already reject duplicate keys and nonfinite numbers. |

### Phase B · Typed ingress gates

The Oxlint fixture on the real sources found 26 raw parses, 12 direct HTTP JSON reads and 29 non-null assertions in 0.11 s. A second 0.09 s check found the double cast at adapter.ts:692 and verified strict Python adapter parsers. Keep the two generated ABI conversions in wasm-init.ts. The new rules will enter CI after these findings are fixed. Regression fixtures cover runtime data that lint cannot distinguish.

### Phase C · Jev record binding

Synthetic explicit any, suppression comments and raw Python JSON reads were rejected by the new gates. Thirteen malformed record cases failed before remediation. The saved and live evaluators now index nonblank string IDs, refuse duplicates and compare validated claim and source strings. Reviewed partial inventory behavior, including unreviewed claims without sources. All 43 Jev tests passed with the real CLI.

### Phase C · Presence providers

Four malformed provider records reached incorrect outcomes before the change. All 29 presence tests and both typechecks now pass. Centralized parsing to unknown, narrowed provider and cached shapes, retained the distinction between absent and unreachable, and verified the source ordering and 404 paths. Oxlint passed the changed modules.

### Phase C · Bounded CLI input

The CLI accepted duplicate metadata with exit 0. It now rejects duplicate object members, including nested collection fields, with the original user error status. The CLI and external results share the strict decoder. All 51 affected tests and formatting passed. Reviewed byte limits, v1 compatibility and error classification.

### Phase C · Finding and score adapters

A nested severity array passed the old check. The new finding decoder rejects malformed fields while retaining optional legacy metadata and extensions. The private score adapter converts Rust u8 blocker severity and absent routes to the existing widget types. Both typechecks, Knip, filtered Oxlint and 76 plugin and host tests passed. Review confirmed no changes to the Rust serialization or SDK declarations.

### Phase C · Worker evaluation

The Worker accepted an array as configJson. A malformed collection reached the provider and a malformed report could reach assessments. Worker ingress now decodes unknown data and checks consumed fields before publishing, with complete finding validation at HTTP output. All 38 workerd tests, 15 sidecar tests, TypeScript, Knip and targeted Oxlint passed. Reviewed legacy failures, v2 coverage fallback, optional bindings and raw provider text passed to Rust.

### Phase C · CMS projection and inventory

Removed ten assertions and a portable block double cast. Translation and stack checks narrow live values. Inventory workers retain independent concurrency limits, assign by input position and explicitly handle missing entries. Replaced both sparse array constructors flagged by Oxlint. Reviewed reference identity, order, iterable boundaries and failed classification. Both typechecks, 153 focused tests, the double-cast gate and targeted Oxlint passed.

### Phase C · WASM inputs

The original WASM accepted duplicate metadata and malformed coverage. The bridge now rejects duplicate object members and validates supplied boolean and capability fields, preserving omitted coverage and open CMS properties. Reviewed typed errors, size ceilings and projection ordering. Rustfmt, 23 new checks against real bindings, all eight WASM smoke scripts, the worker build and all five entry declaration comparisons passed.

### Phase C · Validation bundle budget

A candidate content decoder build measured 61,145 bytes against the existing 60,000 cap. Esbuild now strips whitespace from the content, sandbox and admin bundles without renaming identifiers. Before adding the decoder the three measured 44,340 (rounded), 93,806 and 45,219 bytes. No budgets increased. Added provider projection and assessment rejection tests. Verified 15 sidecar tests, typechecks, all five sizes and declarations and all eight WASM scripts.

### Phase C · Content reports

Five content entry points now validate projections and reports, including gate variants, locations, counters and optional extension fields. Two negative cases reproduced bad data crossing the original boundary. Reviewed null link snapshots and preserved the public documentation comment caught by the declaration hash check. 97 content and lifecycle tests, both typechecks, Knip, lint, all WASM scripts and five declarations passed. The checked content bundle measured 50.23 kB against the unchanged 60 kB budget.

### Phase C · Sidecar responses

The old reader accepted null findings and array-valued statuses. Both wire versions now validate findings and exact assessment variants. A size check caught 25.52 kB in the descriptor after adding the shared validators. Marking side-effect-free schema constructors pure lets esbuild omit unused validators, restoring 19.23 kB. Reviewed coverage capability negotiation and failure results. Both typechecks, 112 combined sidecar and revision tests, Knip, all WASM scripts, size limits and declarations passed.

### Phase C · Revision and review identity

Five negative tests exposed mutable candidate fields and malformed or misbound KV records. Snapshot candidate identity before hashing, pair optional providers with their required fields and use internally branded audit and gate IDs. The current review reader spends one extra audit lookup when a review exists to verify source binding. Legacy metadata-only reads and unattributed notes remain supported. Reviewed key formats, partial writes and history ordering. Both typechecks, 112 combined tests, lint, Knip, WASM scripts and declarations passed.

### Phase C · CMS settings and KV

Validated document, metadata, assessment and settings inputs before use. Three malformed-record regressions reproduced earlier failures. Bare legacy documents and missing span marks are normalized without dropping extensions. Malformed stored assessments become explicit errors. Reviewed collision ordering, in-place compaction and stale-write checks. Both typechecks, 156 tests including the upcoming KV regression fixtures, Knip, lint, WASM and declaration checks passed.

### Phase C · Stored findings views

The sandbox list and detail paths now share the checked KV reader and narrow submitted interactions. Added negative fixtures for malformed settings and records plus legacy normalization. Reviewed returned errors, old documents and evaluation coverage. Both typechecks, 155 combined editor tests, Knip, lint, WASM scripts and size limits passed.

### Phase C · Manifest and findings routes

Four negative cases failed against unchecked validation results and stored data. The save path revalidates the exact manifest before writing, checks its object shape and verifies the returned validation and mismatch fields. Data reads use the same findings decoder as the sandbox. Reviewed validation order, established response shapes and bucket iteration order. 155 combined tests, both typechecks, Knip, lint, WASM and declarations passed.

### Phase C · Admin boundary

Added a checked host envelope and typed findings and refresh decoders. Negative fixtures cover malformed counts, records, assessments, summaries and failed HTTP responses with plausible data. Reviewed legacy optional fields, successful extensions and preservation of safe host error messages. Both typechecks, 43 tests, Knip and targeted lint passed.

### Phase C · Admin facts

Malformed validation, save and presence payloads were accepted by the prior helpers. Added strict display guards on top of shared fact validation. Checked successful save confirmation, draft loading and the Rust mismatch fields. Both typechecks, 61 admin and facts tests, targeted lint, Knip, WASM and declaration checks passed.

### Phase C · Admin views

Findings, pillars and presence now use the same checked host reader. Reviewed endpoints, POST bodies, CSRF headers, legacy optional fields and failure feedback. All 61 combined cases passed, both typechecks and WASM smoke tests passed, and the admin bundle measured 53.45 kB against the 70 kB budget.

### Phase C · Admin revision responses

The previous reader accepted a missing review, a null actor and malformed gate lists. Verified the new audit, review and history variants against the backend and preserved unavailable results and legacy actor behavior. Review checked event IDs, status values, error feedback and CSRF. Both typechecks, 134 combined admin and revision tests, static gates, all WASM scripts and entry declarations passed.

### Phase C · EmDash host interface

Removing seven as-never casts exposed 13 compiler errors. A malformed save event originally entered the hook. Its validation now precedes storage access. Bound optional host methods at use and paired original Zod inputs with typed handlers. Two explicit adapter assertions remain for the generic KV facade and the host-validated input. The public createPlugin signature is unchanged. Reviewed hook timing, permissions, paths and capability failures. 491 plugin tests, 38 workerd tests, typechecks, Knip, byte budgets and all five declarations passed.

### Phase D · Rust gate correction

The [GitHub validation job](https://github.com/schiste/Aexeo/actions/runs/52412755472/job/162128613706) caught a redundant clone in C/config/env.rs:32 from the path-order fixture. Use a borrowed one-element slice and run both strict and all-target Clippy. The change is test-only.

### Phase D · Boundary verification

All 67 original lint findings and the portable-block double cast are resolved. Compiler-option removal, a new unguarded Python reader and an as-never argument all failed isolated negative probes. Source lint and the second check passed in 0.07 s and 0.10 s. CI uses the checked-in lint rules and a companion script. Verified Rust formatting, both Clippy jobs with warnings denied, 1,985 Rust tests and a follow-up path-order test, 43 Jev tests, 491 plugin tests and 38 workerd tests. Five published declarations, both WASM builds, eight smoke scripts, budgets, configuration, docs and quality checks passed. Earlier jobs on #1187, #1188 and #1190 reported the same test clone. Reviewed the borrowed slice correction and guard changes for unchanged runtime behavior. GitHub reruns on later commits remain pending.

## #12 · Redundant defensive checks

### Phase A · Discovery at 1872e01

Typed Oxlint found 52 conditions in 14 EmDash source files and none in the crawl worker. Locations below are relative to E/src unless qualified. Distinguish redundant tests of normalized data from host inputs that can legitimately violate static assumptions.

| Location | Defect and risk | Proposed change |
| --- | --- | --- |
| plugin.ts:372–377,421–434,486–546,623–638,687–721,977,1059–1145,1349 and sandbox-list-coverage.ts:25,36 | Two optional checks per logging call hide which capabilities the host supplies. | Keep optional logger resolution and model the actual method contract once. |
| plugin.ts:918,924, inventory.ts:131,187, fragment-evaluation.ts:31, content-evaluator.ts:161, presence-check.ts:400 | Null guards on apparently non-null host pages, data and provider responses. Removing these would allow malformed inputs to crash or pass. | Inspect host values with object guards at ingress. Preserve invalid-page semantics. |
| sandbox-entry.ts:111–124, configured.ts:622, env.ts:6 | Interaction already discriminated and normalized, environment assumed present by Node types. | Complete the last branch directly. Maintain sandbox behavior for missing input or process. |
| adapter.ts:404,478,794,828 | Stored marks can be omitted. Mapping success and final variant are already known. | Describe legacy inputs accurately. Drop proved branches and preserve unsupported-block handling. |
| revision-audit.ts:99,149,228,263 | Candidate serialization can fail and remote digests may be missing despite types. | Check unknown snapshot and provider values at the boundary. Preserve mismatch handling. |
| data-route.ts:97–115,204,279–283,411–415, admin/Findings.tsx:330–336, admin/PillarView.tsx:192,237,309–315 | Severity widened after schema checks, required secondary arrays treated as optional. Risks inconsistent ordering or color. | Keep two severity cases and optional layers in private consumers. |
| telemetry.ts:18–23 and content.ts:173,256–280 | Repeated measurements, path checks and fallback to zero on a known observation obscure partial data. | Use narrowed offsets and measurements. Keep incomplete coverage explicit. |
| crates/aexeo-core/src/content_gate.rs:4023–4035,5066,5094 and content_gate_verdict.rs:3582–3607 | Empty extrema, absent heading indices and empty identity text cannot occur on validated paths. Silent defaults could mask future drift. | Seed from actual data and carry total helper results through these paths. Keep optional public dispatcher. |
| adapters/jev/batch.py:31 | Four falsy malformed checkpoints each triggered one mock provider request. | Only absent checkpoints start empty. Reject non-lists before any request. |

Keep validation at separate public entry points, nullable stored fields, omission telemetry, optional route metadata, legacy assessments and incomplete CMS coverage. Maintain external results validation across the public Rust/WASM constructor boundary.


### Phase B · Type-aware lint

Pinned the type-aware Oxlint checker as a development tool. `npm run check:typed` detected the 52 original conditions in 0.89 s. Knip passed. Enable automatic execution in the integration job once the findings are cleared. Reviewed the lockfile for platform bindings and integrity hashes. No runtime changes.

### Phase C · Jev checkpoints

Before the fix, the regression test failed on all four malformed checkpoint values. Now only None defaults to an empty list. Each malformed value fails before fetching. Reviewed validation order, resume behavior and caller errors. Jev ran 44 tests with one skip. Ruff and the type boundary check passed.

### Phase C · Stored and remote inputs

Narrow revision snapshots, provider responses, inventory pages and crawl IDs as objects. Treat candidate serialization as unknown because unsupported top-level values can produce no JSON. Reviewed the mismatch and invalid-page exits before storage or adaptation. Typed gate, lint, both compiler checks and the combined 146-case focused suite passed.

### Phase C · Fragment inputs

Resolve the source and verify the host data once before iterating fragment fields. Keep per-field status, missing-field handling and adaptation errors. Rechecked the projected source path and empty settings. Typed lint, both compiler checks and the 146 focused tests passed.

### Phase C · Host capabilities

Consolidated support for partial loggers and checked untrusted pages and items before use. Dispatch the normalized final form case directly. Reviewed optional logger method binding, error propagation and invalid listing counters. Both compiler checks, typed lint and 112 focused plugin tests including the host build passed.

### Phase C · Finding rows

Carry validated severity and layers into the route, badges and pillar view. Keep the optional layer check, original layer list, ordering and public response properties. Reviewed rendering of legacy rows. Both compiler checks, typed lint and 62 focused tests passed.

### Phase C · Projected content and telemetry

Validate custom field kinds at the host boundary, including the heading range and nested row constraints. Track mapped spans as they are found. Keep optional legacy marks. Use checked measurement values directly and preserve absent coverage for incomplete triples. Reviewed row order, recursion bounds, source path identity and omission behavior. Typed gate, regular lint, both compiler checks and 239 tests across both display and content batches passed.

### Phase C · Content gate invariants

Use total private helpers for known heading checks and retain the optional public dispatcher. Seed the sliding window from the current nonempty sentence. Pair a verified identity projection with its lazily created text index. Checked absent and mismatched text, HTML mapping and heading order. All 1,986 workspace tests, rustfmt, both Clippy checks, both WASM builds and eight smoke tests passed.

### Phase D · Required typed gate

The final 52 → 0 check took 1.36 s. An isolated required string with a fallback failed in 0.92 s. Run typed lint after installing both projects and building both bridges. Reviewed the final form dispatch, missing process shim, host binding, public outputs, failure branches and async order. The new missing-environment test passed. Verified 492 plugin tests, 38 workerd tests, 1,986 Rust tests, Jev (43 passed and one skipped), compiler checks, Clippy, WASM smoke tests, size budgets, five byte-identical entry declarations, Knip, docs, config scans and repository quality. GitHub checks for the most recent batches are queued.

## #14 · Architectural layer boundaries

### Phase A · Manifest and planner decision at 878ccc4

Paths below use E/src and W/src for EmDash and the worker. Rust file paths are relative to crates/aexeo-core/src. The CLI, descriptors, worker entrypoint and top-level page composition are composition roots. No ORM, HTTP controller layer in Rust, shared UI directory, feature store or GraphQL router was found. Cargo enforces an acyclic crate graph. The Python adapters have no observed import cycles. Preserve the documented site-audit delegation in docs/content-architecture.md:3–9.

| Location | Defect and risk | Approved interface and direction |
| --- | --- | --- |
| admin/Findings.tsx:87,107 and admin/PillarView.tsx:64,84 | Duplicate endpoint, CSRF and response handling in views can drift. | Views call typed load and refresh functions. A private client in admin/api.ts owns POST, exact JSON body and envelope decoding. Retain view-specific notices. |
| admin/Facts.tsx:39–96,309, admin/EntityPresence.tsx:58,69,297 and admin/RevisionReviews.tsx:19–24,54–78 | Three more transports couple rendering to wire fields and protocol. | Bind each operation to its guard in the client. Pass typed domain arguments. Preserve request order, clipboard behavior, errors and stale-selection checks. |
| admin/payloads.ts:7,87 and admin/findings-data.ts:4,18–19 | Browser guards load modules that also perform provider and KV access. | Move pure guards to schema modules shared by persistence and the client. Retain type-only dependencies. |
| fragment-evaluation.ts:7,51–56 and plugin.ts:598–614,802 | Pure source mapping depends on orchestration. Reverse reference at 802 is type-only. | Move mapping to a pure module taking only document and metadata, consumed by both. |
| facts-route.ts:21,117,123 and data-route.ts:289–346 | One route imports a peer for state derivation and persistence. | Move the manifest key and recomputation into a shared service. Preserve write order, key, validation and errors. Keep thin admin KV routes. |
| W/content-presets.ts:1–4,23–51,178 and W/worker.ts:27–28 | Deep imports cross package boundaries. A direct service fetch mixes transport with selection. | One private worker-facing contract names the permitted pure imports. Isolate provider binding, timeout, response size limit and array decoding behind an adapter. Keep package exports unchanged. |
| config/defaults.rs:16 and reporting.rs:10–17, docs.rs:10,165 and quality.rs:12–14 | Defaults and documentation depend on consumers, creating cycles. | Move defaults and quality identifiers to lower-level owners. Re-export at original public paths. |
| content_gate.rs:2790–2869 and markdown_adapter.rs:2,529,894, html_content_adapter.rs:419,535 | Domain inputs pull in adapters and markup helpers depend on one another. | Move input types and shared parsing below adapters, preserving public paths. |
| source_mapping.rs:217–226,430–436, markdown_adapter.rs:101, html_content_adapter.rs:1242, content_adapter.rs:213 | Projection helpers and orchestration share a module, creating back edges. | Split low-level positions from orchestration. Keep all existing report signatures and serialization. |
| link_report.rs:9,828, link_findings.rs:16,121, site.rs:609–610 and link_evidence.rs:14,430 | Shared models and site helpers are reached through higher layers. | Move shared model or helper definitions below consumers with compatibility re-exports. |

Proceed with those interfaces. Audit runtime TS imports separately from erased type links. Verify source-level Rust cycles with file resolution before moving code. Exclude test-only dependencies, never exempt a runtime cycle solely because it builds.

Additional Phase A trace at runtime/http.rs:16–17, runtime/egress.rs:24, runtime/fetcher.rs:7–8 and runtime/playwright.rs:14–15 found provider modules importing shared origin and fetch helpers from each other. Move these definitions into a lower-level module after confirming the resolved imports.

### Phase B · TypeScript import and transport gate

Oxlint found 18 violations in 0.26 s. A synthetic pair of TypeScript modules referencing each other with .js specifiers triggered two import/no-cycle diagnostics. Verified erased type dependencies do not trigger the rule. Reviewed the exact worker contract exception, separate guard imports and JSX transport rules. Existing lint and Knip passed. Enable CI once clean.
Additional Rust paths for the source dependency gate include link_rules.rs:7 → link_report.rs:1052 for redirect consistency and link_evidence.rs:211–221 → html_content_adapter.rs for mapped extraction. Move the redirect predicate to a graph helper and optional location enrichment above the core evidence extractor. Preserve public names.

### Phase C · Worker provider adapter

Replaced six deep imports with a single private workspace contract and isolated the provider transport. Seven gate findings cleared. Verified the same provider URL, 5 s timeout, 2 MiB limit, JSON body, error and cancellation paths. Knip, package typechecks, 37 worker tests and 15 sidecar tests passed. No published export changed.

### Phase C · Findings client

Four fetch calls in two views now use a typed client. Reviewed POST paths, exact empty JSON body, CSRF header, abort and error identity and distinct refresh response. Component timing and toast wording are unchanged. Both compiler checks, declarations, budgets, Knip, lint and 49 focused tests passed.

### Phase C · Presence schema

Shared pure URL and result guards now serve the admin payload, cache reader and live providers. Reviewed status variants, URL credentials and the unchanged timestamp check. Both compiler checks, lint, Knip and 170 focused tests across the two schema batches passed.

### Phase C · Coverage schema

Extracted the coverage and unmapped-component guards from stored records. The same guard functions check cached and admin data. Checked nullable legacy fields and array validation. Compiler checks, Knip, lint and 170 focused tests passed.

### Phase C · Manifest service

The data and facts routes now share manifest operations through a KV interface. Verified facts and cache keys, save-before-recompute order and missing-manifest handling. Existing catch-to-empty behavior is recorded for #7. Both typechecks, Knip, typed lint and 140 focused tests passed.

### Phase C · Source locations

Shared mapping now takes adapted content directly. Removed the fragment dependency on plugin orchestration. Reviewed UTF-16 boundaries, span and block identity, stale location clearing and missing-source behavior. 121 tests and all compiler and lint checks passed.

### Phase C · Facts and presence clients

Bound four manifest operations and two presence requests to their response guards. Reviewed exact kind, manifest_json, validation-before-save behavior, clipboard sequencing and error propagation. Both typechecks, 46 focused tests, Knip, lint, declaration build and bundle budgets passed.

### Phase C · Revision client

Separated the five revision and review operations from rendering. Checked audit, gate and finding identity, body projection, host failures and both stale-result guards. 91 targeted tests, both typechecks, Knip, lint, declarations and budgets passed. All seven JSX requests and 18 total TypeScript findings are cleared in 0.20 s.

### Phase B · Rust module graph

Before Rust edits, the source gate printed 31 overlapping cycle paths in 0.19 s. It follows explicit crate, sibling and grouped paths in source files. Cargo checks between crates. Compatibility re-exports and test modules are excluded. This syntax scan cannot resolve all aliases, attributes or macros. Both synthetic graph tests and Ruff passed. Reviewed ordering and failure exits.

### Phase C · Configuration defaults

Reporting now re-exports the existing log limit from an internal config module. Reviewed its value of five and both public import paths. No report schema, configuration field, IO or fallback changed. The source graph dropped the reporting dependency from config. Core tests and formatting passed.

### Phase C · Quality registry

Moved the rule table into a private registry module. Reviewed the exact IDs, descriptions and sequence. Both quality exports are unchanged and docs no longer depends on the quality runner. Verified core tests and the generated reference check.

### Phase C · List input

Moved the list observation below the Markdown and HTML adapters. A private content input module preserves the single existing public Markdown type path. Reviewed field names, derives and public function arguments. Core tests and formatting passed. The direct Markdown cycle is clear.

### Phase C · Redirect predicate

Moved redirect consistency into the link graph module. Reviewed the unchanged predicate, redirect order and caller paths. 178 link tests, core tests, formatting and the focused edge check passed.

### Phase C · Crawler runtime

After moving origin handling and fetch outcomes, the graph still found two paths through retry_backoff and is_retryable_response in runtime/http.rs:258,265,269. Extracted the unchanged backoff and status classification into transport policy. Verified retries, timing, URL handling, credential boundaries and ordering with the runtime suite. No runtime source cycle remains.

### Phase C · Site primitives

Route normalization and hidden-style recognition now live in dedicated helpers below the site parser. Verified original function text, crate exports, DOM order and fallback handling. 36 site tests, formatting and diff checks passed.

### Phase C · Link positions

Optional annotated extraction now lives above basic link extraction. Retained the original public export and reviewed ambiguous anchors, href matching and source map failures. 35 evidence tests, formatting and diff checks passed. No cycle in the site and evidence group remains.

### Phase C · Link report types

Report assembly and finding qualification now share an internal model. Reviewed compatibility re-exports, serde attributes, audit digest and legacy qualification. All 178 targeted link tests and formatting passed. No link report cycle remains.

### Phase C · Adapter position helpers

Moved position mapping, list attribution and entity decoding below the incremental report mapper. Compared relocated definitions, reviewed UTF-8 offsets and preserved public adapter and source_mapping exports. 100 focused Markdown and HTML tests passed.

### Phase C · Mapping consumers

Routed plain text, native content and verdict mapping directly to shared position helpers. Reviewed gate and destination identity and missing observation paths. 348 focused tests and formatting passed. Both architecture gates report zero.

### Phase D · Architecture verification

Added both gates and graph fixtures to CI, plus the Rust check to the local code suite. In a clean copy with only root dependencies installed the checks took 0.56 s and 0.61 s with zero findings. Gitleaks found no leaks in 9.30 MB. Verified 1,986 workspace tests, both Clippy jobs, formatting, crate isolation, a separate Rust consumer importing the old module paths, 497 plugin tests, 38 workerd tests, typechecks, Knip, docs, quality, eight WASM smoke tests, both bundles and five unchanged declaration hashes. The startup check ran 20 fresh processes. Reviewed diff order, serialization, compatibility exports, cancellations and error paths. No public contract changes identified. GitHub checks remain queued on recent merges.

## #1 · Lifecycle states

### Phase A · Discovery and transition design at 451dc0a

The following transitions are approved for implementation. Terminal or stale deliveries are explicit no-ops where event delivery permits replay. Reject contradictory persisted outcomes and illegal internal moves. Preserve all wire fields, handler names, URLs and persisted keys.

| Location | Defect and risk | Transition design |
| --- | --- | --- |
| crates/aexeo-core/src/integrations/indexnow.rs:65–78,351–385,404–465, docs/integrations.md:382 | Independent success and retryable flags permit contradictory ledger records. URL order can resurrect a failed batch after later success. | Explicit submit starts an attempt. Map 2xx to succeeded, 429/5xx or transport failure to retryable, other HTTP to rejected. Retry only the latest retryable outcome. Reconcile older per-order attempt counters using canonical URL sets and append order across permutations. Reject impossible flag/status pairs before I/O. |
| E/src/plugin.ts:652–707,742,808–826,1052–1079,1107,1173,1237–1244,1276–1304,1372–1385 | An old event can poison a new route owner, a failed adaptation or late evaluation can erase a collision and delayed listings can delete newer moves. | Compare collection, ID and known revisions before destination ownership. Older saves do nothing. Older listings leave inventory incomplete. A foreign owner makes a collision. A collision survives new saves, failed adaptation, late evaluation and partial refresh. Only a complete covering refresh can resolve ownership. Match current document and collision marker before publishing. |
| E/src/admin/Findings.tsx:38–43,72–147, PillarView.tsx:34–40,49–114 and EntityPresence.tsx:48–90 | Loading, refreshing, error and nullable data admit impossible combinations. A failed presence refresh hides the last good data. | Loading → ready or failed. Failed + retry → loading. Ready + refresh → refreshing with data. Refresh completion → ready with updated data or existing data and a failure notice. Keep the two existing summary messages. |
| E/src/admin/Facts.tsx:23–45,69–105,165–194 | Edits keep a previous validation and Save can appear enabled for an unchecked draft. | Editing → validating → checked. A changed draft invalidates its report. Only a checked valid draft may save. Saving → saved or recoverable failure. Keep the draft and validation tied together, never overwrite a dirty edit from a late load. |
| E/src/admin/RevisionReviews.tsx:34–44,60–71 | Nullable history and text allow a loading message alongside unrelated results. | Selection clears history. Use explicit idle, loading, available and failed variants and retain version checks for stale responses. |

Exclude HTTP evidence flags, independent gate measurements, optional manifest properties, worker telemetry toggles and native disabled values. Worker initialization and revision evaluation already use explicit states. No Python adapter lifecycle pair found. Atomic coordination between independent writers remains a separate #8 concern.


### Phase B · State checks

The new ast-grep scan caught three-flag hooks, object literals and interface fixtures, and ignored separate scopes and native attributes. No existing group of three matching booleans. The check ran in 0.49 s. Enabling typed switch exhaustiveness also caught E/src/configured.ts:680 where a default masks the missing undefined case. Map it explicitly and retain its Truth label. Knip and regular lint passed. Reviewed dev-only platform dependencies.

### Phase C · Findings state

Shared tagged state for loading, failure, ready and refresh replaces the two sets of booleans. A duplicate request event is idempotent and impossible completions throw InvalidStateTransitionError. Only an active effect may publish results. Reviewed stale results, cancellation, retained data and the two different summary messages. 104 focused tests including three transition cases, both typechecks and all lint checks passed.

### Phase C · Presence refresh and mandatory exhaustiveness

The presence view now keeps a successful payload during refresh, reports failure alongside it and permits retry after an initial failure. Explicitly handle an absent truth source before the exhaustive switch. CI runs both the ast-grep and typed checks. Reviewed the four source labels, existing fallback label, error rendering, cancellation and pending clicks. 104 focused tests and both compiler projects passed.

### Phase C · Manifest editor

Only an approved report for the current draft can start a save. Editing during validation or save clears the report immediately and preserves the new draft when the old operation finishes. Reviewed initial hydration, retry after failure, copy prompt and empty-draft behavior. All 28 focused tests, declarations, typechecks, lint and budgets passed.

### Phase C · EmDash route transitions

Reproduced ten baseline failures and added two reverse-order cases. Older revisions are compared by CMS identity before route ownership. Unresolved collisions survive adaptation failure and stale completions. A complete covering refresh can replace only the collision it observed. All 96 focused tests and both compilers passed. Reviewed unchanged KV keys and failure markers. Host KV lacks compare-and-set. The residual gap between a final read and write, including identical replays, is tracked for #8.

### Phase C · Revision history

Render history through an exhaustive idle, loading, available or failed state. The reducer accepts completions only for the active version. A new selection, a saved review or a failed audit clears the prior request. Reviewed matching audit and gate keys, stale failures and retry rendering. 93 targeted tests, all static checks, declarations and budgets passed.

### Phase C · IndexNow attempt outcomes

Both initial regression tests failed on the previous implementation. Canonical URL sets identify the same batch across permutations. Select the greatest attempt per original sequence, preferring terminal outcomes on ties, then the latest append among sequences for legacy numbering. Typed outcomes now validate flags before replay. Preserve the existing retry policy for 429, status codes at or above 500 and transport failures. The CLI contract test verifies the original [b, a, b] order on the wire and the failed-to-successful retry sequence. Reviewed keys, attempt overflow, status errors and terminal replay handling. Multi-process coordination is deferred to #8.

### Phase D · Lifecycle verification

All 1,992 workspace tests, 520 plugin tests, 38 workerd tests, typechecks, both Clippy jobs, formatting, Knip, lifecycle and import gates, WASM smoke tests, bundle budgets, docs and quality checks passed. All five published TypeScript declarations are unchanged. The typed gate took 0.96 s. Confirmed no new schema or key, and checked revision ordering and stale callbacks. GitHub checks are still queued on recent batches.

## #7 · Error handling

### Phase A · Discovery at 2485a20

| Location | Defect and risk | Proposed change |
| --- | --- | --- |
| crates/aexeo-core/src/reporting.rs:1137–1189 and runtime.rs:2310 | Corrupt trend history reads as empty, prune errors disappear and a completed crawl can leave a stale checkpoint. | Propagate corrupt or unreadable data before replacement, check deletion failures except missing files and protect unrelated artifacts. |
| crates/aexeo-core/src/docs.rs:223,237 and site.rs:485–489,769–771,865–867 | Read failures become missing docs or absent site inputs. | Distinguish missing files from failed reads and keep existing decoding. Review llm_rules.rs:11 and sitemap_rules.rs:9,49 for optional inputs and existing report semantics. |
| crates/aexeo-core/src/integrations/indexnow.rs:134–164,356–359 and integrations/snippet.rs:108 | Failed key-file, ledger and response-body reads look missing, mismatched or empty. | Return contextual failures, strip sensitive URLs and retain missing-key warnings and optional bodies after a confirmed POST. |
| adapters/jev/review.py:64–65,115, batch.py:66 and clef.py:30–31,99–104 | Truncated HTTP and invalid status lines can bypass sanitized CLI output. | Catch HTTPException at each command boundary. Verify no partial output or provider text. |
| E/src/telemetry.ts:3–9, host-log.ts:4–5, plugin.ts:285,375–388,424–437,608–623,677,707,978–1130,1319, sandbox-list-coverage.ts:26,37, sidecar.ts:108 and configured.ts:377–426 | Thrown or rejected logging calls escape error handling or disappear. Some prevent failure persistence. | One immediate rejection handler and a safe diagnostic with no error payload. Keep logging nonblocking. |
| W/src/content-presets.ts:157–159,193–196 | A logger in finally can replace a valid result. | Use the same nonfatal observer boundary for the worker. |
| E/src/manifest-state.ts:12–26,66–107, data-route.ts:142,226 | Failed bridge validation and malformed cached findings can appear clean. | Persist a safe unavailable finding and carry failure into refresh status. Preserve existing payload fields. |
| E/src/findings-view.ts:225–236, facts-route.ts:93–114, presence-check.ts:114–124,444–450, plugin.ts:307–329 and admin/api.ts:39–42 | Raw host, provider, bridge and storage exceptions reach UI responses. | Use stage-specific safe messages and protected internal causes. Keep actionable client errors and distinguish settings writes from plaintext cleanup. |
| E/src/admin.tsx:19–41, admin/EntityLegitimacy.tsx:40–44 and admin/Findings.tsx:166 | One failed render can remove the whole admin page. | Add retryable render boundaries around routes and independent panels with fixed safe diagnostics. |
| E/src/admin/PillarView.tsx:33–35 and admin/Facts.tsx:43–52,123–135 | Partial refresh displays success and failed initial loads keep showing Loading. | Show partial status and retry, preserve edits and last good results. |

Existing per-source settled results inspect failures. Keep explicit invalid-input decoding, superseded requests, optional observations, advisory telemetry, documented best-effort cleanup while returning a primary error, and failures already surfaced as typed unavailable outcomes. No database or optimistic store layer was found.


### Phase B · Failure checks

The new syntax scans reported 28 silent handlers in 0.28 s and 15 Rust and Jev sites in 0.13 s. This adds E/src/content-evaluator.ts:265, revision-audit.ts:238 and wasm-init.ts:64 to the manifest. Retain the controlled fallback with explicit diagnostics or causes. Synthetic probes failed for no-empty, preserve-caught-error, no-floating-promises and no-misused-promises. Existing typed and ordinary lint, Knip and Ruff passed. Reviewed test fixtures and exclusions for failed atomic replacement cleanup.

### Phase C · Jev protocol failures

All three commands now handle malformed status lines and truncated responses through the existing sanitized exit path. Six failing cases now exit 2 with no stdout or provider text. Jev ran 45 tests with one skip. Ruff and diff checks passed. Reviewed exception ordering to preserve HTTPError handling.

### Phase C · Local history

Missing files remain optional. Invalid trend JSON, read errors, failed retention and checkpoint cleanup now surface. Numeric history retention preserves named progress reports. Three failing scenarios reproduced and 162 Rust tests passed. Python gate fell to seven. Reviewed NotFound handling and file naming.

### Phase C · Manifest failures

Bridge exceptions, malformed results and inaccessible cached checks now produce an unavailable FACTS001 warning. The refresh reports incomplete work. Route failures keep a server cause and safe client text. Seven failures reproduced. Both typechecks, 23 focused tests and combined route and admin checks passed. Reviewed field names and state writes.

### Phase C · Admin feedback

Server errors use HTTP status only. Partial refresh retains its payload with a warning and failed loads now offer retry. Three regressions reproduced. Both typechecks and 24 targeted tests passed. Reviewed retry versioning, draft retention and five identical published declarations.

### Phase C · Admin pages

All seven registry routes now have a retryable React error boundary. Diagnostic output uses only a fixed event and area. Verified retry and rendering with lifecycle and component tree tests, 42 checks passing. Reviewed the exact registry keys, both typechecks and unchanged declarations.

### Phase C · Independent panels

Isolated manifest, presence and reviews from sibling panels. A failing isolation case now passes along with 30 other checks. Both typechecks, budgets and declarations passed. Reviewed component boundaries in tests without browser rendering.

### Phase C · Refresh and provider failures

Separated failed refresh from failed display and kept raw provider errors out of persisted diagnostics. Four failing cases now pass. Reviewed timeout, invalid response and partial-result handling. All 47 targeted tests, typechecks and lint passed.

### Phase C · Logger boundaries

Four new failures reproduced across observer, storage and worker tests. Rejected and throwing loggers are now contained immediately. Diagnostic output contains only a failure count. A secondary sink failure carries forward a count. Reviewed synchronous return, method binding and error privacy. Typechecks, lint and logger tests passed.

### Phase C · Optional site inputs

Missing inputs stay optional. Both loaders now return I/O errors, sitemap checks use the captured document, and unreadable feature inventories surface only for relevant claims. Reviewed rule IDs, missing-file behavior and decoding. The combined core batches passed 100 tests and core Clippy.

### Phase C · Integration reads

Missing ledger and key behavior is unchanged. Read failures and truncated key or snippet bodies retain causes without key paths or request URLs. Ignored optional submit-body diagnostics cannot trigger retries on confirmed HTTP acceptance. Four regressions reproduced. Loopback, 100 combined focused tests, Clippy and diff review passed.

### Phase C · Evaluation fallbacks

Fragment and provider failures retain explicit unchecked outcomes. Dual WASM failures retain both causes and allow retry. Verified a lost cause with fault injection, real WASM retry and 111 focused tests. Reviewed success telemetry, fallback and data privacy. Lint and typechecks passed.

### Phase C · Save diagnostics

Distinguish failed encryption from failed plaintext cleanup after successful encryption. Never splice host error text into a setup message. Route save and coverage logs through the shared observer boundary. Reviewed legacy KV precedence, log binding, failure persistence and both new tests including the mock encrypted envelope.

### Phase C · Configured and sandbox logs

All six configured callbacks, list coverage and sidecar version notices now use the same synchronous observer boundary. Reviewed log fields and version handling. Typechecks, tests, Knip and typed lint passed.

### Phase C · Worker diagnostics

The worker now reports optional telemetry through the private observer interface. Injecting a throwing logger no longer masks an accepted provider response. Reviewed finally paths and preserved existing measurement fields.

### Phase D · Verification and review

The CI error gate is active, down from 28 TypeScript and 15 Rust and Jev reports to zero in 0.71 s in a clean tree. All 2,004 Rust, 539 plugin, 38 workerd and 45 Jev tests passed locally, including the real CLI fixture. Both Clippy runs, fmt, three typechecks, WASM integration scripts, five budgets and five declaration comparisons passed. Gitleaks, Knip, typed and ordinary lint, layers, module cycles, lifecycle, docs, quality and 24 release checks passed. Reviewed scoped diffs for public contracts, error masking and lost writes. No routes, stored keys or published declarations changed. GitHub checks proceed separately. A queued job on #1241 failed to fetch its retired PR merge ref, before testing.

## Wave 3 · Audit #8 · Concurrent mutations

### Phase A · Discovery and target design at a702ca3

| Location | Defect and risk | Proposed change |
| --- | --- | --- |
| crates/aexeo-core/src/integrations/indexnow.rs:371–432 | Competing senders load the same attempts, issue duplicate retries and replace each other's records. | Lock a stable sibling of the ledger. Recompute pending retries under exclusive access, allocate attempts and atomically replace data. Ten explicit submissions remain ten separate requests. |
| reporting.rs:1137–1207,1253–1299 and integrations/bing_ai.rs:379–400 | Read, append and overwrite can lose history. Live files can be truncated and pruning can interleave with publication. | Serialize per command or trend file with a sibling lock and nonrecursive helpers. Atomically replace complete files and retain private modes. |
| runtime.rs:1749–1801,1872–1901,2187–2195,2313–2320 | Two crawls can overwrite or delete the same checkpoint. | Acquire a nonblocking lease for the output checkpoint over the crawl. Keep read-only resume and unrelated paths independent. |
| integrations/publish_hook.rs:92–104, search_console.rs:25–32 | Reopening shared latest can export another invocation's rows. | Project from the in-memory artifact through a shared helper. Keep the public file API and replace complete CSVs atomically. |
| fix.rs:43–87,123–136,650–666 | A staged rewrite can replace a new user edit or a file created after planning. | Compare original bytes and safety before replacement and publish new files without overwriting existing ones. Leave dry runs read-only. |
| adapters/jev/clef.py:38–63,88–94 | Independent runs can both pay for a case and regress checkpoint progress. | Hold a nonblocking advisory lock on a stable sibling across resume, review and publication. Release on failure. |
| E/src/plugin.ts:448–465,644–750,802–817,1034–1104,1114–1202,1254–1353 | Snapshot checks and writes yield separately. A slow save can overwrite a newer revision or resurrect a delete. Two refreshes can commit stale results. | Serialize read/check/write on a shared KV namespace. Keep CMS and evaluator I/O outside mutation locks. Fence late completions and retain whole-record and collision checks. |
| E/src/plugin.ts:222–243,297–323 and sandbox-entry.ts:354–378 | Rotation can pair one URL with another token, including when a write fails. | Serialize reading, blank-token resolution and rotation. Disable the previous URL across a host change and fail closed for ambiguous writes. Never put the secret in KV. |
| E/src/manifest-state.ts:35–42,59–88, presence-route.ts:92–136 | A delayed bridge or provider can publish for a superseded manifest or entity. | Recheck inputs during the commit and reject stale outcomes. Defer persisted cache identity to #15. |
| E/src/review-dispositions.ts:71–112 and configured.ts:406 | Caller-owned actor can change while KV is pending. | Capture the actor before yielding. Preserve documented unique submission events, last-write-wins projection and unconfirmed failures. |
| E/src/admin/Facts.tsx:59–127,163–192 and manifest-api.ts:6–20 | Same-tick validate or save can dispatch twice. Stale reads can complete after retry. | Immediate per-mount command ownership through reload and cancellation on supersession. |
| E/src/admin/RevisionReviews.tsx:46–104, review-api.ts:16–42 and api.ts:9–22 | Late reads can replace an edit or a newer selection. Duplicate clicks create distinct audits and review events. | Abort replaceable reads, verify ownership before success and error delivery, lock writes before the first await and release in finally. |

The file interface uses persistent sibling lock files on supported hosts so replacements keep the same lock identity. Acquire before reading shared state, hold through commit and release on every exit. Respect Rust 1.88. For TypeScript, use a private FIFO critical section keyed weakly by the actual KV object. A rejected operation propagates to its caller without poisoning the queue. Reads or results that outlive their ownership cannot commit. Test ten simultaneous calls, reverse completion, failure release, and independent keys.

The host KV has no compare-and-set or distributed transaction. Distinct proxy objects, workers and crashes require host support for stronger guarantees. IndexNow has no remote idempotency key for an accepted request interrupted before durable recording. Keep these limits explicit. Exclude independent toggles, append-only audit IDs, pure worker evaluations, explicit resubmissions and existing guarded resource effects. No SQL, payment handlers or replicated cron scheduler were found.

### Phase B · Concurrency gate

The TypeScript AST gate caught 25 real unguarded sites in 0.54 s. File checks found nine in 0.04 s. Synthetic probes exercise ORM read/update and async effect races, transaction exclusions and lock ownership. No ORM is present. Reviewed the gate against production sources, Knip, lint, Ruff and the prior error gate.

### Phase C · Settings rotation

A weakly keyed FIFO owns sidecar config reads and writes on a shared namespace. Blank-token edits resolve inside the queue. Unpublish the old URL and verify removal before changing hosts. Republish only after confirmation, including after rejected writes. Five red cases now pass, covering ten interleaved writes and reads, acknowledged and ambiguous failures, blank edits and retry. Both typechecks, 61 focused cases, lint, configuration and diff checks passed. Reviewed KV keys, encrypted settings, unconfirmed errors and release in finally.

### Phase C · CLEF checkpoint ownership

A competing subprocess now exits before a second provider call. The sibling advisory lock survives checkpoint replacement and releases on errors. All 47 Jev tests with the real CLI passed on Linux, including contention before and after replacement. Reviewed exit handling, lock lifetime and the Windows msvcrt branch, which was not runtime-tested here.

### Phase C · Review attribution

A ten-call race reproduced attribution to a reused user object. Capture the host actor before KV yields. All ten history records retain distinct identities. Reviewed current-record semantics, unconfirmed writes and authenticated context. All 14 focused tests, combined 61 cases, lint and typechecks passed.

### Phase C · Manifest requests

Use request refs for synchronous command exclusion through the post-save reload. Cancel replaced reads and ignore stale results even with a noncooperative transport. Ten same-tick invocations made one POST. Rejection, retry, late success and late failure tests passed, with 24 focused cases and 61 combined. Reviewed draft ownership, abort behavior and unchanged published declarations.

### Phase C · Document commits

Ten interleaved writes no longer let a delayed commit win. Saves own an active revision per CMS identity. Deletes cancel pending saves and a newer evaluation owns identical snapshots. Four red tests passed, including a late finally releasing the wrong generation. Reviewed WeakMap cleanup, revision ordering and error propagation. Both typechecks, 136 tests and lint passed. CMS and evaluation calls stay outside the write queue.

### Phase C · Review UI ownership

Abort older audit, review and history reads. Write acknowledgements cannot replace newer edits. Ten calls per mutation against a mocked transport issue one client POST. Reviewed selection ownership, stale errors and retry behavior. All 95 targeted revision checks, 13 UI and helper tests, typechecks, lint, published declarations and budgets passed.

### Phase C · Concurrent validation

Three failures reproduced for superseded manifest and document snapshots. Save marks prior findings unavailable. A validator must own the latest attempt and see identical inputs before write. Ten delayed requests cannot replace newer output. Reviewed error transport and queue scope. 26 tests, typechecks and lint passed.

### Phase C · Presence refresh ownership

Compare entity name, website, aliases, prior cache and refresh generation before committing a provider result. Five failures reproduced, including ten delayed requests and a concurrent external cache write. Reviewed the no-manifest and no-organization returns. 35 tests, typechecks, Knip and lint passed. Persisted same-name cache drift remains in #15.

### Phase C · Refresh ownership

Two late completions replaced current results when documents were identical. A namespace generation now guards refresh preparation and commit, including failures and stale-record cleanup. The initial snapshots overlap inside the queue. Calls to CMS and the evaluator stay outside. Reviewed every mutation and error path. Both typechecks, 141 tests, lint and all 25 TypeScript gate sites passed.

### Phase C · File and checkpoint ownership

Stable sibling locks cover command artifacts, retention and trends. Checkpoint paths are leased before resume through cleanup. Reused the private atomic writer with existing modes and synced replacement. Reviewed lock order, missing inputs and cleanup on error. Ten-way writes, lease release and 32 focused tests passed. Linux and macOS use flock, Windows exclusive open, other platforms exclusive creation with stale markers possible after crashes. Only Linux was executed. Same-second snapshots keep the existing shared filename. Each trend append survives.

### Phase C · IndexNow submissions

Lock the resolved ledger across attempt allocation, POST and atomic publication. Compare the observed retry generation under lock. Ten explicit callers retained ten attempts. Ten waiters on one retryable attempt made one 429 request. Ten subsequent concurrent retry callers made one successful POST. All 17 tests passed. Reviewed URL identity, rejected responses and no replay after recorded acceptance. The remote crash window remains.

### Phase C · Bing and Search Console

Serialize trend appends. Publish Search Console rows from the exact in-memory artifact, retaining the existing public file adapter. Atomic CSV replacement preserves the previous complete file on write failure. Seven tests passed, including ten concurrent Bing writers, malformed history preservation and replacement of shared latest. Reviewed row ordering, formats and CLI behavior.

### Phase C · Safe staged fixes

An added gate caught the old clobbering writer. Three tests reproduced ten writers creating the same file, a changed source and a symlink swap. All 26 focused cases passed. Reviewed atomic no-clobber creation, mode preservation and cleanup. Hard-link support is required for new files. On Linux and macOS, cooperating writers lock the source. A non-cooperating editor can still race the final check and rename. Core Clippy, no-default-features and formatting passed.

### Phase C · Checkpoint cleanup correction

The full CLI suite exposed a regression in #1277 after its merge. A finished crawl left a lock sibling. Nonblocking checkpoint leases now unlink only a marker they created, before closing on Unix. Reject retired descriptors by device and inode. Windows uses exclusive creation with delete-on-close. The existing zero-leftovers test and failure-release test now pass, followed by all 2,012 Rust tests, both Clippy runs, the Rust public interface probe and formatting. Reviewed contention, path reuse and cleanup. Persistent locks for queued report writers are unchanged.

### Phase D · Verification and review

The gate reports zero sites after 25 TypeScript and ten file findings. One saturated run took 2.23 s. Filtering before ancestor walks retained identical results on all 25 original TS sites and brought a clean install to 0.86 s under load and 0.42 s locally. CI runs both checks and the concurrency tests. Reviewed public paths and stored keys, lock scope, finally cleanup and failures. Local passes include 2,012 Rust tests, 565 plugin tests, 38 workerd tests, 47 Jev tests, WASM scripts, all three typechecks, strict and all-target Clippy, release checks, Gitleaks, quality, budgets, Rust API probe and byte-identical declarations. The KV, remote acceptance, file system and platform limits recorded above remain. No claims of distributed exactly-once execution. The queued GitHub checks are separate from these local results.

## Wave 3 · Audit #9 · Shared policies and drift

### Phase A · Discovery and target design at fb478dc

| Location | Defect and risk | Proposed change |
| --- | --- | --- |
| crates/aexeo-core/src/integrations/indexnow.rs:125–192,218–241,282–335,398–435 and publish_hook.rs:111 | Submission paths and retries can skip planning checks on URL ownership, scheme and batch size. Malformed keys reach I/O. | Use one batch error policy for normalized plans and exact outbound payloads. Validate before effects or retry classification. Keep URL order and warning behavior. |
| llm_rules.rs:35–51,152–179 and surfaces.rs:146–166,559 | Scanners disagree on Markdown link titles. This can both invent and miss broken links. | One private link destination scanner with caller-specific inventory and origin handling. |
| html_rules.rs:92–130,201–218 and integrations/mod.rs:49–82, snippet.rs:32–44 | Restrictive snippet and opt-out counts can diverge from inspection. | Share page snippet controls. Keep general noindex rules separate and preserve existing severity decisions. |
| schema_rules/json_ld.rs:5–62, generate.rs:152–192, surfaces.rs:213–254 and intelligence/facts_prompt.rs:255–298 | Independent recursive type scanners risk different nested schema inventories. | Use the existing field walker via iter_schema_types, preserving caller sorting, malformed block handling and public APIs. |
| crates/aexeo-cli/src/cli.rs:237–318,659–697,864–1100 | Multiple command builders repeat runtime, credential, crawl and IndexNow defaults. | Private argument builders, including only exact matches. Compare complete CLI help and parsing. |
| crates/aexeo-cli/src/commands/content_incremental.rs:704–781,811–893 | Two large dispatch trees select among source, evidence, complete and partial link paths. One checks for missing observations outside its dispatch. | One typed selection for both baseline types, retaining separate result variants and accounting. |
| crates/aexeo-cli/src/commands/integrations.rs:389–414 and crates/aexeo-core/src/integrations/search_console.rs:83–108 | Independent CSV renderers must stay byte-compatible. | Verify parity through existing endpoints. No new public cross-crate export. |
| E/src/admin/Findings.tsx:84–284, PillarView.tsx:58–269, E/src/data-route.ts:264–284 and types.ts:116 | Display and link rules repeat. Four wire buckets omit accessibility, so a populated fifth page can report no findings. | Shared row controls, severity display and layer counting. Compute the missing view locally without changing the four-bucket payload. |
| E/src/review-dispositions.ts:34,59,75, configured.ts:73, admin/payloads.ts:123, admin/RevisionReviews.tsx:163–164 | Review decisions and length limits can diverge. | Share the decision tuple, guard and limit across UI, runtime and route schema. |
| E/src/facts-route.ts:121, manifest-state.ts:111 and admin/manifest-editor.ts:29 | Three versions of the manifest shape condition. | Share shape success and keep additional editor mismatch policy separate. |
| E/src/data-route.ts:176–186 and findings-view.ts:316,485 | Sitewide failure and body observability filters differ by entry point. | Single visibility predicate with explicit sitewide, preset and body conditions. |
| E/src/content-schema.ts:35–47,66–71 and W/src/content-presets.ts:75–93 | Measurement counts and capability acceptance disagree. | Share primitive guards behind the private worker contract. Preserve optional worker metadata and use the Rust count contract. |
| E/src/content-evaluator.ts:239–245,277–284, fragment-evaluation.ts:50–56 and W/src/content-presets.ts:173–191 | Repeated report projections can diverge in field selection and source coordinates. | Share gate and finding projections, retaining bare worker v1, origins in v2 and fragment-specific coordinates. |
| E/src/adapter.ts:350–364,444–461, adapters/jev/json_input.py:7, adapters/revision/review.py:91 and adapters/syntax/review.py:443 | Traversal budgets and strict JSON parsing have repeated implementations. | Review whether callers can share limits or behavioral fixtures without coupling standalone tools or merging distinct traversal semantics. |

A read-only jscpd 5.5.0 probe at 60 tokens found 136 matching blocks and 1,807 duplicated lines across 85,795 production lines (2.106%). Including embedded Rust tests and non-source inputs gave 4.1%. Apply the 2% gate to production source and retain the original inventory for comparison. Exclude fixture construction, generated WASM, independent UI layouts, intentionally distinct site/generation classifications, host-specific authorization and serialized Rust enum shapes from remediation. No billing, SQL or local currency formatting modules found. Maintain the existing link ordering, credential scopes, wire keys, SDK exports and client transport.

Jev follow-up at adapters/jev/review.py:35–53,105, evaluate.py:9,35–51,102, batch.py:20,32–39 and clef.py:68–80,108 found that boolean thresholds can be written but cannot be reloaded. Share labels, provider protocols, finite non-boolean probability bounds, support decision and resume provenance checks. Preserve raw-choice Brier scoring, strict provenance strings and early rejection before network access.

### Phase B · Clone and formatter gates

Pinned jscpd 5.5.0 with a 60-token minimum and a 2% ceiling. Reproduced 136 production clones and 2.106% in 0.94 s. Input covers crate and package sources plus all Python adapters. Removed test-only Rust modules and ignored generated bindings. The detector counted 243 of 252 inputs at its minimum size. The AST check detects both synthetic ad-hoc formatting sites, permits lib/formatters and found no existing ad-hoc Intl or toLocaleDateString calls. Knip, lint, dependency gate and diff review passed.

### Phase C · CLI option policy

Shared exact-match argument groups across crawl, verify, profile, perf and IndexNow. Kept distinct page limits and performance defaults explicit. Captured and compared seven full help outputs byte-for-byte. 98 integration cases passed. Reviewed ordering and value parsers. Production duplication dropped to 1.856% in 0.58 s. Continue addressing semantic differences independently of the threshold.

### Phase C · Layer counts

Rendered the incorrect empty state for populated accessibility findings before remediation. The UI now counts missing buckets through the same primary-layer policy as the server. Legacy rows still use citability. Reviewed local and sitewide rows, display conditions and the unchanged four-entry payload. All 35 targeted tests, both typechecks and lint passed.

### Phase C · JSON-LD traversal

Generation, discovery and the facts prompt use the existing recursive schema type walker. Consolidated traversal with field extraction. Reviewed encounter order, repeated values, malformed blocks and sorted inventories. 47 focused tests passed.

### Phase C · Gate metadata

Content reports now validate count measurements as nonnegative safe integers. Shared primitives cover status, scope, capability, source indexing and mapping totals. Reviewed Rust count semantics and complete-record requirements. 35 focused tests and three typechecks passed.

### Phase C · Worker parity

Applied shared gate and source guards to present worker metadata, preserving legacy partial records. Three previously failing cases pass. Reviewed v1 and v2 behavior, worker-only imports and source mapping arithmetic. All 38 tests, typechecks and lint passed.

Phase C discovery follow-up for CSV parity at crates/aexeo-core/src/integrations/mod.rs:61–76, publish_hook.rs:68–104 and search_console.rs:25–45. The new one-page integration comparison exposed Unix build paths becoming public-looking routes in standalone CSV and omitted page counts in the hook. Reproduced 12 page findings outside the root row. Use a private site-root-aware projection for publishing and its in-project artifact export. Retain the original stored artifact paths and the detached and crawl artifact handling. Test CSV bytes, changed-route counts and absence of temporary paths.

### Phase C · Incremental baselines

Item and composed baselines now use one compile-time dispatch for source, evidence and link paths. A missing-observation guard precedes both. Reviewed denial result, exit status, ordering and per-collection resource accounting. 39 CLI tests and Clippy passed. Integrated production duplication is 1.519%.

### Phase C · Markdown link destinations

Factored link extraction for LLM discovery and checks. Quoted link titles no longer hide missing targets or produce spurious noncanonical reports. Reviewed order, origin and inventory behavior. Eight focused tests passed.

### Phase C · Snippet controls

Consolidated page-level snippet controls for reports and HTML rules. Reviewed general noindex decisions, negative snippet limits and three severity levels. Eleven focused tests passed.

### Phase C · Submission preflight

IndexNow plans validate normalized groups. Direct, ledger, retry and publish paths validate exact outbound batches with the same scheme, ownership and count policy. Corrupt retries now fail before the first send. Reviewed lock order, multiplicity, input errors, missing-file warnings and transport retry handling. 23 focused tests including loopback and ten concurrent callers passed.

### Phase C · Admin display

Shared display of links, severity, sitewide findings and retry controls across overview and pillar pages. Reviewed destination escaping, status badges, locations in overview and secondary layers in pillar views. Eight targeted tests and all 586 plugin tests passed with typechecks.

### Phase C · Review policy

Centralized the decision set, runtime guard and explanation limit for the configured schema and stored records. Checked trimming at 2,000 characters, malformed and legacy decisions. 21 focused tests, all 586 plugin tests and typechecks passed.

### Phase C · Review form

Applied the same decision tuple and guard to payload parsing and reviewed all option labels, order and length limits. 17 targeted tests passed alongside both typechecks and full plugin suite.

### Phase C · Manifest shape

Editor, stored state and route acceptance share one shape predicate. Error-level mismatch policy remains specific to the editor. Reviewed parse failures and route responses. 32 focused tests, both typechecks and 586 plugin cases passed.

### Phase C · Visibility rules

Shared body coverage and graph visibility across data route, Block Kit and panel. Checked preset origins when rule IDs collide, failed site evaluation and sitewide findings. 167 targeted tests, full plugin suite and typechecks passed.

### Phase C · Preset projections

Gate summaries share an explicit field allow-list. Full and fragment evaluation use the same gate-indexed finding coordinates and unchecked reason policy. Reviewed provider details, location indexing and error propagation. 57 focused tests including multi-gate coordinates and all three typechecks passed.

### Phase C · Worker and revision projections

Used the same projection in upgraded clients. Reviewed legacy v1 bare results, rejection of incomplete records and distinct revision handling. 131 focused and 37 real worker cases passed with all typechecks.

### Phase C · Source identity

Unified block and span traversal. Reviewed separate pass budgets, alias detection and block short-circuiting. Tested mixed inputs, depth 64 and 50,001 entries. 37 host tests, 586 plugin tests and typechecks passed.

### Phase C · Jev support thresholds

Live and saved decisions share labels, protocol and threshold checks. Booleans previously produced unreadable provenance strings. Reviewed rejection before transport, both providers and equality at 0, 0.9 and 1. 49 tests passed with the CLI, 52 after batch integration.

### Phase C · Checkpoint compatibility

Shared resume policy checks provider, model, protocol, threshold and unassessed sources. Confirmed two failing boolean cases now pass before any provider I/O. Reviewed stale provenance rejection and checkpoint ownership. All 52 Jev tests passed with the real CLI.

### Phase C · Publish and standalone CSV parity

Use the root resolved for the actual audit and a single projection for both CSV and changed-route counts. The integration test now compares CSV bytes and all finding totals while preserving raw stored paths. Covered configured subdirectories, real crawl folders and absent routes. A second red case changed the output directory between publishing and export. In-project publish reports with absolute findings outside the inferred root now return an input error without revealing the path. Explicit historical config and past adapter settings are not persisted, so standalone inference can only use the current project or fall back to its root. Detached and crawl handling stays unchanged. Reviewed raw artifact compatibility, canonical path boundaries and error propagation. CLI and core regression suites passed.

### Phase D · Verification and review

Enabled the pinned duplication gate in CI. Production duplication went from 1,807 of 85,795 lines (2.106%) to 1,297 of 85,440 (1.518%) in 1.25 s. A clean offline install measured 1.55 s. Reviewed residual matches including independently distributed strict readers, serialized variants, literal tag sets and the two CSV writers covered by parity tests. The percentage measures similar code. The parity tests check behavior. Passed 2,024 Rust tests, 586 plugin tests, 38 Worker tests, 52 Jev tests, three typechecks, both Clippy passes, WASM checks, five bundle budgets, public API probe, byte-identical declaration comparisons, release tests, graph and cycle checks, Gitleaks, cargo audit, cargo deny, docs, config and quality. Reviewed credential handling, validation order, lock scope, error paths and contract preservation. GitHub jobs can still be queued after local validation.

## Wave 4 · Audit #2 · Resource cleanup

### Phase A · Discovery at 50ec969

Each row covers one module. E and W refer to the EmDash and Worker package roots.

| Location | Defect and risk | Proposed change |
| --- | --- | --- |
| crates/aexeo-core/src/runtime/playwright.rs:207–238,291–336,396–424 | Three rejected trace starts left three console and three response listeners on a reused page. Initialization and context close failures bypass browser cleanup. | Guard startup and per-request listeners, unwind each resource even on a failing close and exercise the embedded runners with a mock browser. |
| Same runtime file:647–671,718,750–770,910–928,1313–1339 and runtime.rs:1928,2205 | A failed initial write precedes session ownership. Undrained stderr can block stdout and shutdown writes can block before the deadline. The one-shot writer and a test server detach. The browser lives into HTTP postprocessing. | Own the child at spawn, drain bounded diagnostics, use EOF and timed shutdown, reap children and scope test listeners. Review writer ownership and close the fetcher after its last use. |
| crates/aexeo-cli/src/commands/content_revision_loop.rs:103–131 | Oversized or failed reads join the writer before stopping the child. A full input pipe can then hold the reader indefinitely. | Kill and reap on read failure before joining input. Guard setup and wait errors. |
| E/src/presence-check.ts:137–139,183–184,229–234,273–275,321–346,387–404 | Timeout ends at headers. A stalled body outlives the five-second budget. Early errors leave streams open. | Keep the timer through consumption and discard unused bodies without replacing the original result. |
| E/src/admin/api.ts:40, sidecar.ts:90–103, wasm-init.ts:94–95 | Early server and streaming-compiler failures leave bodies unread. The sidecar host may be text-only. | Cancel only available, unused streams. Test rejected cancellation while retaining redaction, original error and host contract. |
| W/src/content-gate-provider.ts:12–34 and worker.ts:88–110 | Reader locks survive completed reads and failures. Rejected cancellation can replace the size limit result. Early provider failures retained unread bodies in a stream probe. | Release in finally, discard unused provider bodies, isolate cancellation errors. Keep auth before body reads. |
| W/test/worker.test.mjs:10–17,37–40,58–63,126,229,247,375 | A rejected readiness promise skips disposal. Some status assertions discard response branches. | Guard startup and teardown and consume responses once. |
| adapters/jev/review.py:65, clef.py:33,80–90 | HTTPError owns an open body even though the successful response uses a context manager. A failed descriptor handoff can leave the temporary file open. | Close errors before rethrow and use a managed temporary file with atomic replacement. |
| adapters/semantic/ollama_review.py:177–194 | Connection close alone can leave a partly read detached response alive on oversized bodies and errors. | Close the response separately and test read failure and limits. |

Excluded managed WASM singletons, JSX handlers, request slots with abort and stale-delivery guards, Rust RAII files and joined presence threads, context-managed Python files, host-owned inbound connection lifetimes and automatic timeout signals. No app-owned Redis, database or live socket subscription pools found. Avoid process-wide signal handlers inside the reusable Rust library. The release benchmark baseline passed 26 budgets and the local installation smoke test.

### Phase B · Resource gates

The AST scan rejected both live reader leaks in 0.28 s and synthetic raw pipes, mismatched listener capture and identity, missing observer, interval, socket and Blob cleanup. Python checks found three unmanaged HTTP error or response paths, two unguarded page listeners and the header-only deadline in 0.06 s. An omitted hook dependency failed a synthetic lint at the expected line. Existing Oxlint plugins remain enabled. The React plugin also flagged a synchronous error reset at E/src/admin/Facts.tsx:62,78 when mounting a request. Separate manual retries from automatic loading. Reviewed scopes and ran Knip, lint and diff checks.

### Phase C · Jev transport and checkpoints

Reproduced open bodies on a live loopback redirect and a mocked provider failure. Both paths close before rethrow. The managed temporary file retains atomic replacement, flush and sync. Disk-full injection preserves the old checkpoint with no residual file. Reviewed redirect refusal, private diagnostics, failure identity and lock scope. All 54 Jev tests passed. Python gates and Ruff passed with no remaining Jev resource findings.

### Phase C · Local model transport

Scoped the HTTP response separately from its connection. Oversize, read-error and successful response assertions failed before the patch and now pass. Reviewed exceptions, byte cap and original model validation. All 30 semantic adapter tests passed with resource warnings treated as errors, plus Ruff and applicable static checks.

### Phase C · Presence responses

A single deadline covers headers and body for each source request. Discard unused bodies without waiting on a failed or locked remote stream. Reviewed 403, 404, 429 and 503 handling, CDX dependency and sanitized errors. Forty-one tests including delayed headers, stalled bodies, cancellation failure and zero residual timers passed with both typechecks and targeted lint. Header-only deadline finding cleared.

### Phase C · Admin and sidecar responses

Canceled unused proxy and sidecar streams, including optional host streams on body read failure. Reviewed redaction, status mapping, text-only compatibility and rejecting or non-settling cancellation. 51 targeted tests, both typechecks, typed lint and resource checks for the package passed.

### Phase C · Browser WASM fallback

The HTTP fallback discards an unused response when streaming compilation fails. Reviewed original error identity, consumed bodies and singleton module behavior. 21 tests including mocked streaming compilation passed without a generated bridge. Both typechecks and lint passed.

### Phase C · Worker streams

Nine workerd stream cases failed before the patch. Release locks in finally, discard unused provider bodies and report generic cleanup failures without exposing payloads. Tested rejected and stalled cancellation, ready failure and 413. Canceling a declared oversized upload before acquiring its reader caused EPIPE before the 413, so workerd retains ownership there. Reviewed auth order, body caps and error precedence. All 47 worker tests and the configured plugin test passed along with typechecks, resource and error gates.

### Phase C · Manifest load effect

Made set-state-in-effect a hard failure after reproducing the Facts finding. Mount now starts the abortable load without synchronously resetting already-empty error state. Manual retry and post-save paths still clear the error. Reviewed in-flight command guards and load callbacks. Both typechecks, 599 plugin cases, Knip, lint and all resource rules passed.

### Phase C · Revision evaluator

First confirmed the new check at content_revision_loop.rs:114. The process guard now lives inside the thread scope so errors kill and reap before the implicit join. A full-pipe regression writes 4 MiB to a child that emits an oversized result without reading input. Reviewed exit semantics, primary errors, normal and failed child lifetimes. The new Unix test and 21 revision integration cases passed, as did Clippy and the resource gate.

### Phase C · Resource regression checks

The repository quality scan flagged unwrap in the Unix evaluator test after the previous batch. Changed the fixture to propagate spawn failures and reran the full-pipe regression successfully. Extended the gate to package scripts, matching AbortController identity and Node removeListener. The synthetic wrong-controller case fails as expected. The clean-install scan passed in 0.66 s along with quality, lint, dependency and diff checks.

### Phase C · Browser and child lifetimes

Guarded acquisition, tracing, listener removal and nested page-context and browser shutdown. The child is owned at spawn, stderr drains into a 64 KiB tail and closing stdin starts bounded session shutdown. Test servers stop and join. A one-shot input pipe worker is cancellable on Linux and macOS. Elsewhere an inherited open pipe can outlive the 100 ms join wait. Existing custom commands can still hold stdout or stderr via descendants. Normal teardown does not cover forced process termination. Tested three failed trace starts, setup and close failures, stderr pressure, unread input, child reaping and reuse. 31 focused cases passed with installed Chromium. After moving mock failure selection to an argument and propagating fixture errors, 30 Playwright tests passed again. Reviewed timing, diagnostics, RAII and session replacement. Clippy, quality and gate checks passed.

### Phase D · Verification and review

Enabled fast resource checks and a test-process warning handler. An eleven-listener EventEmitter failed the synthetic probe. Clean-install gate time was 0.66 s with zero findings. Reviewed cancellation races, secondary errors, one-time cleanup, credential handling and original responses. Passed 2,030 Rust tests, 599 plugin and 48 worker tests, WASM suites, 54 Jev and 30 semantic cases. The package suites passed with the warning handler preloaded. Three typechecks, both Clippy passes, Knip, lint, dependency audit including pinned nightly cargo-udeps, Gitleaks, five bundle budgets and public declaration comparisons passed. Generated docs and quality are clean. Non-Unix pipe and termination limitations remain as recorded above.

## Wave 4 · Audit #3 · I/O dependencies

### Phase A · Discovery at 2ec76a0

| Location | Dependency and risk | Proposed change |
| --- | --- | --- |
| E/src/admin/api.ts:16,45, Facts.tsx:63,90–92,127–131, RevisionReviews.tsx:95–147 | Response → parse, prompt → clipboard, save → reload, audit → selected review. The pages already load at route scope. | Preserve mutation and action order. Keep transport out of leaf views and assert overlap in the underlying route. |
| E/src/data-route.ts:149,157,224 and findings-view.ts:483–484 | Three independent document, finding and manifest reads on the Findings route and two serial sitewide and local panel reads. | Start reads together after prerequisites. Keep document errors first and record fallbacks. Assert overlapping request lifetimes and constant host call counts. |
| E/src/sandbox-entry.ts:191–221 | Four independent mapping and configuration reads block refresh in succession. | Read together while keeping credentials lazy and respecting failed metadata settings. |
| E/src/adapter.ts:146–180 and plugin.ts:951–1022 | Refresh adapts one item at a time. Own URL precedes translations. Alternate URL calls have no concurrency cap and repeatedly resolve the same IDs. | Bound concurrent reads across one page, deduplicate page-local lookups, retain order, drafts, redaction, source identity and single-item isolation. |
| E/src/plugin.ts:1049–1059,1102–1108,1332–1359 | One collision lookup per route, with barriers every 16 reads. Failed adaptations may rescan after writes. | Reuse fresh value-bearing lists for broad preflights where safe. Limit point reads otherwise. Keep all post-mutation freshness guards, owner comparisons and revision checks. |
| E/src/plugin.ts:494–496,956–978,1099–1128,1160–1161,1226–1265,1354–1356,1413–1417 and inventory.ts:125–187 | Some awaits are bound by ordered check/write/delete, dependent cursors and bounded workers. | Document remaining serial dependencies at each loop. Preserve check-and-write order and separate host limits. |
| E/src/content-evaluator.ts:153–270, fragment-evaluation.ts:50 and W/src/content-presets.ts:143 | Each evaluation controls which private provider may run next. Later inputs cannot be disclosed after earlier failure. | Retain serial callbacks, capability checks and telemetry. Test early termination and limits. |
| W/src/worker.ts:103 and content-gate-provider.ts:30 | Ordered reads are required for stream decoding, size enforcement and cancellation. | Keep one reader per stream. Maintain authorization before consuming input. |
| crates/aexeo-core/src/runtime.rs:2224–2239, runtime/snapshot.rs:138–175 and runtime/artifact_probe.rs:75–149 | Independent optional GETs and up to 64 serial HEAD probes. Two approved aliases can address one wire target. | Use bounded workers respecting max_workers and delay. Preserve manifest dependency, robots and egress decisions, cap before filtering, order and warnings. |
| runtime/link_reachability.rs:312–359 | Independent unique links can each wait 30 seconds. | Plan first-seen fragment-free targets against the existing session budget. Bound in-flight requests and serialize same-origin traffic including redirects. Preserve per-link fallback, cache and report order. |
| runtime/playwright.rs:182–193,253–256,348–351,796–799 | Response headers wait for page serialization, redirect metadata is sequential and one executable path is probed twice. | Overlap independent metadata while awaiting both outcomes before reuse. Preserve effective URL timing, redaction, cleanup and line protocol. |

A read-only Oxlint probe enumerated 46 loop awaits across seven files. No SQL, ORM or nested render-fetch loaders were found. Use host call counts and request overlap tests here. Exclude robots-before-fetch, recursive sitemap priority and global limits, potentially fresher final observations, rate-limited Jev/CLEF, payments absent, ordered IndexNow retry records, sidecar credential rotation, snapshot-sensitive KV writes and dependent WASM evaluation steps. WASM initialization coalescing belongs to #15.

### Phase B · I/O gates

Enabled a dedicated no-await-in-loop check with leaf fetch restrictions. The scanner requires a local reason for each serial exception. Added checks for known independent read groups and per-target HTTP loops. The initial gate rejected all 46 loop awaits and ten separate serial sites in 0.38 s. Knip, lint, configuration and diff checks passed.

### Phase C · Findings route

The route issues three overlapping KV requests for both one and 200 rows. The selected panel issues two overlapping requests and none before selection. Three red overlap assertions now pass. Reviewed all settled results in the original order, including a delayed document failure after an earlier findings failure, and kept refresh writes ahead of reads. All 127 targeted tests, both typechecks, Knip, lint and error checks passed. Four serial findings sites cleared.

### Phase C · Sandbox settings

Refresh now starts four mapping reads together. The test measured one in flight before and four after. Invalid metadata keeps credentials unread. Both typechecks, 77 sandbox and sidecar tests, Knip, typed lint and layer checks passed. Reviewed credential timing and per-setting fallback behavior.

### Phase C · Provider order and inventory

Isolated the per-document capability chain. A new failure test verifies the next private draft stays unevaluated. Kept cursor reads, bounded URL and classification pools, and fragment callbacks ordered with local reasons. Reviewed excluded documents, redacted failure details and selection telemetry. All 69 focused tests, typechecks and focused loop and typed lint passed.

### Phase C · Worker streams and external gates

Preserved cumulative byte limits and serial provider calls. Extended the real workerd failure case to two drafts. Legacy clients receive a sanitized error. V2 clients keep both local assessments in input order. Typecheck, lint, 47 Worker tests and the configured plugin test passed. Reviewed stream cancellation and failure reporting.

### Phase C · CMS refresh

Four ordered row workers with two reads each share URL promises for one page. A 100 + 1 row test measured eight host calls in flight, one shared resolution per page and no leaked slots on rejection. Three routes use point reads, 35 use one fresh value-bearing prefix read instead of 35 preflight calls. Reviewed both hosts, ordered errors, draft snapshots and unchanged final per-owner checks. Both typechecks, 148 focused tests and scoped gates passed.

### Phase C · Optional HTTP artifacts

One bounded pool now fetches llms.txt, sitemap and manifest. HEAD probes share exact trimmed targets only after robots checks. Delay mode stays serial. Tests observed three concurrent GETs and 60 unique HEADs under the 64-candidate cap with aliases and denials. Reviewed refusal order, fallback paths, timing and worker creation failure. All 139 combined runtime tests, Clippy, quality and I/O checks passed.

### Phase C · Link reachability

First-seen unique destinations use the session budget in source order. Four workers maximum, one hop at a time per origin even after redirects. A single origin needs no extra threads. Reviewed timeouts including waits, drop on early return, fragment aliases and errors. The three controlled transport tests passed 50 repetitions each. All 139 combined runtime tests, Clippy and quality passed.

### Phase C · Browser reads

Both runner modes overlap content with headers and overlap protocol reads for completed redirect hops. Reused the executable check. The extended scanner caught all three serial metadata calls in the prior tree. All 31 focused tests passed with local Chromium, including redirect redaction, effective URL capture, error priority and draining reads before page reuse. Reviewed line protocol and cleanup.

### Phase D · Verification and CI

Enabled `npm run check:io` in CI. Zero unexplained loop awaits, leaf fetches or known serial groups in 0.36 s. The gate covers syntax and selected read patterns. Behavioral tests measure overlap, host call counts, failure order and request caps. Full local verification passed with 2,038 Rust tests, both Clippy checks, formatting, 610 plugin tests, 48 Worker cases, all WASM suites, five bundle budgets and unchanged entry declarations. Fresh-install gates, Gitleaks, Knip, typed lint, quality, docs and 24 release checks passed. Reviewed public shapes, rejection handling and guarded mutations. GitHub jobs are still queued for recent batches.

## #6 · Over-fetching and payload bloat

### Phase A · Discovery at dc8a2a6

Here E and W denote the EmDash and Worker packages. Rust paths below start at `crates/`.

| Location | Defect and risk | Proposed fix |
| --- | --- | --- |
| E/src/data-route.ts:152–216, findings-view.ts:287–326, stored-records.ts:127–129 | List handlers retain full bodies, source mappings, fragment reports and a second findings array per route. | Validate once and project route metadata, keys and list-only records before combining results. Count findings without extra arrays. Preserve malformed and legacy behavior. |
| E/src/admin/PillarView.tsx:32–48, finding-display.tsx:69–73,132–160 | Each layer retains the full overview and every route assessment to render a subset and four link fields. | Select after response validation at initial load and refresh. Preserve totals, accessibility fallback, secondary chips and route switching. |
| E/src/admin/RevisionReviews.tsx:48,78–86,166 | Editor retains a full report and reconstructs choices on every edit. | Keep audit identity, limitation, visible gates and ordered finding choices with original gate-local indices. |
| E/src/revision-audit.ts:402–423, review-dispositions.ts:118–121,143–151 | Returning stored records wholesale can carry unrelated private fields into a response. | Project documented writer and legacy fields after validation. Keep immutable binding, optional actor and extension-bearing reports intact. |
| adapters/jev/review.py:60–63, clef.py:33, audit_batch.py:79–82 | Reads unlimited provider JSON and captures unused child diagnostics. | Bound single-decision responses, detect truncated fixed-length bodies and discard unused stderr. Preserve close and return-code checks. |
| adapters/jev/import_scifact.py:23–59 | Holds the full corpus even for a handful of referenced sentences. | Index the ordered claims, validate all corpus rows and keep only requested sentences. Preserve duplicates checks and output order. |
| aexeo-cli/src/commands/runtime.rs:473–548, output/audit.rs:30–41,91–99 | Rebuilds the saved site snapshot and clones it again to clear HTML. Clearing retains capacity. | Move the saved snapshot into output after persistence, releasing HTML before serialization. Keep filtered totals, performance, attestation and saved replay data. |
| aexeo-core/src/runtime/artifact_probe.rs:157–188 | A full manifest tree and all path strings are hydrated for at most 64 candidate spellings. | Stream the path projection under the original limit. Validate trailing input and preserve malformed-entry handling and robots checks. |
| aexeo-core/src/verification.rs:20–32,52–53, aexeo-cli/src/commands/runtime.rs:668,902,1027–1028 | Read-only comparisons keep whole site snapshots, sometimes two, just for summaries or findings. | Bound peak retained data while preserving typed validation, legacy arrays, replay and partial status checks. |

No SQL, ORM, GraphQL schema, SSR hydration or RSC consumer was found. Guard new SQL/ORM patterns and enforce actual client projection budgets in tests. Both installed hosts return full values for KV prefixes and expose no cursor or select there. No extra indexes, truncated lists or new API parameters. CMS lists already page by cursor. Keep full documents for mutations, replay, link-input binding and record validation. Keep both W response formats and the documented finding extensions.


| Additional location | Defect and risk | Proposed fix |
| --- | --- | --- |
| aexeo-cli/src/commands/runtime.rs:720–728 | Text profiles construct the entire HTML snapshot used only in JSON. | Build site data only for JSON. Preserve performance budget checks. |
| aexeo-emdash-bridge/src/wasm.rs:490–499 | Matching external results clone and validate a potentially large JSON array twice. | Validate matching arrays once. For stale rows still validate the entire batch before filtering. |

### Phase B · Payload gate

The first run of `npm run check:payloads` reported 20 real sites in 0.35 s. Inline AST probes exercise missing selections, page bounds and direct ORM returns as well as a compliant query. The scanner also guards SQL wildcards and specific production projections. Knip, lint, script self-tests and diff checks passed. Enable the CI step after remediation.

### Phase C · Revision editor

Project the validated response at selection time. Three repeated findings with 100 KB paths retain less than 512 serialized bytes in the fixture. The editor keeps gate-local indices, reasons, identity and limitations. Reviewed read and save bindings, cancellation and repeated messages. Both typechecks, 18 focused tests and typed, dead-code and layer checks passed.

### Phase C · SciFact import

Plan claims once and stream corpus validation, storing only referenced sentence positions. A weak-reference test failed before and now verifies unrelated text is released during iteration. Nine import and split tests and Ruff passed. Reviewed repeated indices, order, malformed unused documents and duplicate IDs. If both files are invalid, a claims error may now appear first.

### Phase C · Layer views

Load and refresh now project the selected layer before updating state. Four route link fields and visible finding fields remain. A fixture with 100 KB paths and titles retains less than 1 KiB. Reviewed remounts on layer change, cancellation, legacy defaults, secondary chips, original totals and fallback counts. Both typechecks, 28 tests and scoped gates passed.

### Phase C · Provider and child output

Adopted a 1 MiB single-response budget consistent with the semantic adapter, including whitespace. Larger Jev or CLEF replies now fail explicitly. Fixed-length short responses still fail even if the partial bytes are valid JSON. Only child stdout is buffered. Reviewed closure, redaction and exit-code handling. All 60 Jev tests passed including loopback and real CLI, plus Ruff.

### Phase C · Findings list metadata

Validate documents at the host boundary, then keep route keys or five metadata fields. Discard validated fragments on list paths and count without duplicate arrays. A fixture with 960 KB of private text retained less than 1 KiB in serialized projections. The full host read remains. Reviewed malformed records, legacy documents, finding extensions and detail parity. 90 tests, both typechecks, lint and I/O checks passed.

### Phase C · Stored response fields

Project audit writer fields, review bindings, history events and actor identity explicitly. Three tests initially returned extra private data. All 102 focused cases, typechecks and lint passed after the change. Reviewed legacy identity and actor omissions, report extensions, candidate fields, read-time status and event ordering.

### Phase C · CLI output

Move the already saved snapshot, release page HTML capacity for JSON and release the entire site for text and SARIF. Text profiles skip site construction. Saving, graph binding and profile JSON still receive full snapshots. Reviewed errors and filtered summaries, performance budgets and attestation. 18 unit and 31 integration cases passed, including a 1.05 MB replay fixture, zero retained HTML capacity and a 16 KiB test output budget. Formatting and quality passed.

### Phase C · Comparison inputs

The findings reader and its callers in integrations/bing_ai.rs:217 and search_console.rs:33 only need findings and the command. Validate each page then release it. Metrics mode also validates and releases each finding, except legacy arrays which require summary computation. A 1 MiB replay projects below 1 KiB in the test. The complete UTF-8 input is read once so legacy fallback sees the same file. Two internal loaders in the unpublished workspace serve CLI comparisons. Reviewed status, invalid late rows, trailing input and legacy parity. 58 verification and integration tests passed with formatting, quality and cycle checks.

### Phase C · Discovery manifest

Project only direct artifact paths with a streaming visitor. Retain at most 64 candidate spellings including fallbacks and check all remaining syntax, numbers and nesting. Reviewed duplicate-key behavior, aliases and disallowed targets. Eight focused tests including 10,000 rows and a 1 MB unused field, Clippy, formatting and cycles passed.

### Phase C · WASM extension inputs

All-current extension results move directly into validation. Mixed coverage copies only selected rows before validating the full set and the selection. Reviewed malformed stale diagnostics, cross-coverage duplicates, all-stale input and unchanged error categories. Eight WASM suites, five declaration hashes, five bundle budgets, focused lint, typecheck and formatting passed.

### Phase C · CLI comparison reads

Verify loads the projected baseline, including findings and partial status. Perf diff and baseline use metrics projections. Reviewed late corruption, legacy inputs, guarded baseline promotion and sanitized errors. All 32 CLI runtime integration tests passed including an exit-code test for invalid unused rows. Formatting, quality, I/O and payload checks passed.

### Phase D · Verification and CI

Enabled `npm run check:payloads` in CI. Twenty sites cleared. It finished in 0.55 s on a clean install and rejected seeded SQL wildcard, missing projection, missing page bound and direct ORM return. Full local checks passed with 2,043 Rust, 617 plugin, 48 Worker and 60 Jev tests, WASM suites, five unchanged public declaration hashes, five bundle budgets, 24 release checks, both Clippy checks, formatting, all typechecks, duplication at 1.492%, Gitleaks and quality. Diff review covered replay and wire parity, actor fields, failure handling and read freshness. Retained-size tests measure selected fixtures, not a global memory limit. GitHub CI is still processing the queue.

## #10 · CPU hotspots and render thrashing

### Phase A · Discovery at 4b1e67c

Each row is a module-scoped read-only review. Counts below describe source operations before patching. R denotes `crates/aexeo-core/src`, E and W denote the plugin and Worker.

| Location | Defect and risk | Proposed fix |
| --- | --- | --- |
| R/surfaces.rs:225–237,287–448,747–756 | Linear duplicate lookup per insertion costs 49,995,000 predicate checks for 10,000 distinct records. | Index the seven identity fields. Keep the first evidence and final stable order. |
| R/html_rules.rs:252–291,317–326 | SEO012 normalizes a target's alternates for every incoming edge. 100 mutually linked locales imply up to a million normalizations. | Cache normalized targets once per page during a rule run. Keep source duplicates and order. |
| R/link_report.rs:1359–1386 | Redirect coverage reparses verified aliases for every arrival and hop. | Index normalized verified aliases per page without changing chain verification or canonical reporting. |
| R/runtime.rs:1727–1739,2139–2159, runtime/snapshot.rs:85–93, reporting.rs:1238–1265 | Enabled checkpoints repeatedly clone every retained page and buffer pretty JSON. | Borrow snapshot state and stream into the same private atomic writer. Verify byte parity, cleanup and resume. |
| R/runtime/playwright.rs:277–289,370–382 | Both embedded runners block on directory creation and optional event file writes. | Await asynchronous file operations, preserve sequencing and errors, and bound event serialization work. |
| R/intelligence/truth.rs:238–248,299,702–861,1035–1056 | Multiple passes parse the same structured metadata to infer organization, product and provenance. | Reuse parsed evidence within one inference call. Preserve weights, exclusions and order. |
| E/src/plugin.ts:395–460,1197–1202 | Telemetry repeatedly filters the same documents, even without an info sink. A known incomplete inventory triggers an unused second full comparison. | Fuse aggregate counts and skip unnecessary work. Preserve per-route guards, coverage reason and cleanup. |
| E/src/plugin.ts:488,683,1121–1125,1359–1366, stored-records.ts:30–63 | A failure or save can decode unrelated full bodies on every identity check. | Narrow by identity before deep validation. Keep fresh snapshots, legacy documents and malformed exclusions. |
| E/src/fragment-evaluation.ts:28,43, adapter.ts:347–348,392–437 | Each field repeats two source-tree walks. Per-field targets and independent depth, alias and 50,000-node cutoffs are significant. | Reuse only proven unambiguous walks on the private source snapshot. Fall back for complex inputs. |
| E/src/suppressions.ts:94–144,159–175, presence-check.ts:459–479 | Route globs compile to potentially backtracking patterns and rerun per finding. Unmatched parentheses rescan suffixes. | Bound matching work, preselect applicable policies per context and use a linear name scan. Preserve UTF-16 matching and exact disambiguation. |
| E/src/data-route.ts:179–195,237–240 | Repeated filters and severity sort duplicate work on already classified findings. | Stable severity buckets and one pass for totals. Keep sitewide counts separate. |
| E/src/admin/finding-display.tsx:30–54,70–126, Findings.tsx:90–91,137–146, PillarView.tsx:113–122 | Large route and sitewide lists build all rows on refresh. Link maps and route counts repeat even with unchanged data. | Bound mounted rows with independent accessible paging, retain order and totals, and memoize stable regions. Test real component work. |
| E/src/admin/RevisionReviews.tsx:17–32,175–191, Facts.tsx:229–323 | Typing rebuilds the choices and review history. Action states rebuild validation details. | Isolate stable controls and bound large reports without changing gate-local selection or discarding edits. |
| W/src/worker.ts:166–174, content-presets.ts:118–138 | Every response allocates an extra findings vector including when presets produce no additions. | Reuse validated local arrays while keeping v1 and v2 envelopes and full input validation. |

Exclude bounded static lookup lists, CLI startup I/O, deliberately fresh revision comparisons and required JSON strings at SDK, WASM and runner protocol boundaries. Reusing serialized mutable host inputs between distinct evaluation callbacks risks stale evidence. No layout read/write loops, scroll state context, or hot-loop Rust regex compilation surfaced.


The regex gate also identified ambiguous whitespace matching at W/src/worker.ts:78. Parse the scheme and token separately while retaining case, surrounding whitespace and the existing authentication comparison.

### Phase B · CPU gates

Added development-only eslint-plugin-regexp via Oxlint, node/no-sync, React compiler checks and targeted AST and source checks. Initial run detected 28 repeated-work sites and two regex findings in 0.97 s combined. Synthetic loop probes, Knip dependency and export checks and diff checks passed. The source checks guard known patterns. Behavioral tests cover actual work and output.

### Phase C · Worker

Separate the whitespace-delimited scheme from trimmed credentials. Keep authorization before body reads. Append validated extra findings directly to the request-owned array. All 50 Worker tests and the configured plugin case passed including mixed-case and missing separators. Reviewed preserved token comparison, response ordering and failure paths. Typecheck and CPU rules passed.

### Phase B · Render test environment

The first jsdom test failed in the host pool during Node module resolution. Split the new render suites into their own DOM project. Existing host suites keep workerd and the same timeout. Four tests passed across both projects with both typechecks. Verified the development-only dependencies and lockfile, Knip and diff.

### Phase B · Render count test

The mounted 201-item fixture measures one list render through initial load, pending refresh and failed refresh. Verified effect teardown, one request per action, error notice and retained input identity. All four targeted cases and both typechecks passed.

### Phase C · Admin lists

Client pages show up to 100 items per list without new requests. Memoized lists and summary regions preserve the current page through failed refresh. A 201-row DOM fixture read 100 messages from each list initially and zero more through pending and failed refresh. The next two pages read 101 more. Reviewed stable links, coverage totals, shrinking inputs and separate controls. Ten focused cases, typechecks and scoped lint passed.

### Phase C · Surface and link indexing

Index seven-field surface identities, reciprocal alternate targets and normalized per-page alias URLs. Reviewed first-observation precedence, stable ordering, repeated findings and checks for every hop. 79 tests passed including 4,096 duplicate pairs, 768 alternate edges and 256 two-hop arrivals. Formatting, strict Clippy and quality passed.

### Phase C · Route selectors and entity names

Replaced backtracking globs with a bounded matcher over UTF-16 units. Resolve the common selectors once per bucket. The first test counted two route reads for two policies. A shared context read fixed that. Unmatched parentheses no longer trigger repeated suffix searches. Verified wildcard, slash, Unicode, newline, literal, status and sitewide behavior, 190 tests, typechecks and lint.

### Phase C · Plugin coverage

Combined aggregate counts and skipped telemetry work with no info logger. Already incomplete inventories retain per-route protection and skip a redundant whole-inventory comparison. Identity checks keep fresh reads on both sides of evaluation, with deep validation for every matching row. Reviewed metadata defaults, collisions, legacy rows and failed refresh cleanup. Both typechecks, scoped lint and 162 tests passed.

### Phase C · Truth inference

Collect scores and evidence per JSON-LD block and release the parsed data after each block. Preserve homepage weights, tie-breaking, malformed block handling, error-page exclusions and repeated product provenance. Split the regression guard between inference and the independent checker. Reviewed existing and new behavior with 81 core tests and strict Clippy.

### Phase C · Validation and review editors

Bound findings, history and mismatch lists to 100 rows per page plus the selector placeholder and an off-page selection. The mounted editor tests saw no choice or history rereads during edits. They verified the original gate index for the off-page selection and one classification per mismatch across 402 entries, with none repeated after a prompt error. Reviewed draft invalidation and paging controls. Both typechecks, scoped lint and 23 focused tests passed.

### Phase C · Fragment source paths

Index the private captured snapshot for multi-field evaluations. Only reuse a full walk within both original budgets on plain, unaliased data. Fall back on getters including indexed getters, cycles, aliases, overflow and exotic objects. Detach earlier projections before evaluation. Five fields inspected the unrelated marker once. Tiny inputs may incur extra indexing work. Reviewed source locations, callback mutation, alias and failure handling. Both typechecks and 203 tests passed.

### Phase C · Findings totals

Append route findings in stable severity buckets. Count affected routes while projecting summaries and leave sitewide totals separate. Reviewed out-of-order keys, extension fields, visibility, empty routes and rejection ordering. 143 tests and both typechecks passed.

### Phase C · Checkpoint writer

Serialize the borrowed snapshot with one sorted set of route references at a time. Flush before syncing and renaming. Compared bytes with and without optional fields, including 512 seeds and an escaped body over 32 KiB, then resumed. An interrupted write preserved the prior file and removed the temporary file. Reviewed redaction, FIFO ordering, permissions and error propagation. Formatting, strict Clippy and 173 focused tests passed.

### Phase C · Browser runner artifacts

Both runners await directory creation and event file writes. Capture event counts before either file write so appends during I/O cannot extend an artifact. Encode one record at a time into chunks of at most 64 KiB. Existing event arrays and a single large record can still occupy memory. Verified byte parity for multibyte data and 3,000 requests, no empty files, trace order, and failed writes stopping the next artifact. All 32 cases passed with real Chromium enabled. Reviewed guard, trace and error paths.

### Phase D · CPU and render verification

Enabled both CPU checks after clearing 28 targeted operations and two regex findings. On an isolated install they took 1.35 and 0.31 seconds. The gates rejected a planted synchronous read and loop-compiled regex. Compared 725,459 generated pattern and route pairs against the former matcher without a difference. All 2,051 Rust, 653 plugin and 51 Worker checks passed, plus 32 focused cases with Chromium enabled, 60 Jev, 30 semantic, 42 syntax including the pinned English model, 11 revision, 24 release checks, 28 corpus splits and four receipt interop tests. Both Clippy runs, formatting, clean installs, all typechecks, Knip, Gitleaks, npm production audits, all bundle limits, WASM smoke tests, five unchanged public declaration hashes and repository quality passed. Duplication measured 1.478%. WASM grew from 4,590,590 to 4,628,169 bytes. The browser writer still retains the collected events during navigation. Diff review covered contracts, async ordering and explicit failures. All 26 performance budgets, isolated crate and config checks, the installer smoke test and 162 independent schema checks passed. GitHub CI is processing the earlier batches.

## #15 · Cache invalidation, stampedes and memory bounds

### Phase A · Discovery at aeecaf9

Each row records a module-level inspection. R is `crates/aexeo-core/src`, E is `packages/aexeo-emdash/src`, W is `packages/aexeo-crawl-worker/src`.

| Location | Defect and risk | Proposed fix |
| --- | --- | --- |
| R/runtime/playwright.rs:166–189,207–219 | The browser process retains a DNS promise per distinct host across navigations. Answers never expire and a lookup failure becomes a reusable allow decision. | Per-guard bounded in-flight lookups only. Coalesce concurrent checks, reject unresolved hosts, clear every settlement, preserve literal IP and explicit private access handling. |
| R/link_report.rs:1613–1649,1661–1677 and link_evidence.rs:402–426 | Source, destination and page indexes duplicate evidence, including the paragraph per anchor. A dense paragraph can multiply retained bytes. | Avoid redundant baseline copies and bound retained extraction with explicit fallback or error. Preserve public evidence and ordering. |
| R/content_incremental.rs:684–768,1137–1140,1237–1281,1634–1705 | Item limits omit auxiliary metadata and cached reports. Unused metadata and a long preset name repeated per item amplify retained bytes. | Drop unused metadata after validation and budget the retained baseline using checked arithmetic. Preserve complete reports or return explicit unavailability. |
| adapters/syntax/review.py:154–172,366–440,500–554 | One cached model is bounded, but concurrent direct observations share its private document slot, counters and cleanup. Recursive comparison closures can hold tree keys until collection. | Serialize a shared session's calls, deterministically release short-lived comparison keys and test exception, retry and isolation paths. |
| W/worker.ts:183–190,220–225 | No application response cache. JSON responses including authenticated results and errors have no explicit storage prohibition. | Add a no-store policy on JSON. Retain the CORS preflight contract and response envelopes. |
| E/wasm-init.ts:44–70,98–110 | Concurrent cold calls can read and compile the same bytes and replace the bound instance multiple times. | Share one initialization promise per module. Release it after rejection. Never cache evaluation inputs or results. |
| E/presence-route.ts:36–48,103–148,166–169 | Reads check the name alone. An unchanged name with new aliases or website can expose old results. Concurrent refreshes duplicate third-party work. Errors and future timestamps can look fresh for a full day. | Bind versioned private KV data and concurrent work to the exact entity within one KV namespace. Reject unverifiable rows and clock skew. Shorten error freshness and keep manual refresh possible. |
| E/manifest-state.ts:23–68 and plugin.ts:493–503,1155,1395–1407,1456–1458 | Facts are updated before invalidating prior validation. Document changes can leave FACTS003 indefinitely. | Invalidate derived findings before changing their inputs, including partial failures and deletions. Retain validation input rechecks and the single-read data path. |
| E/plugin.ts:723–792,1148–1178,1282 | A changed route can expose prior findings, coverage and fragments while its evaluator runs or after a failed result write. | Withhold old evidence before publishing a different snapshot. Preserve collision markers and documented same-owner graph behavior. |
| E/plugin.ts:1403–1407,1439–1458 | Deletion trusts a prior list across awaited work. A separate client replacing the route can lose new content or findings. | Recheck ownership immediately before deletion, then verify absence and marker identity before clearing results. |
| E/admin/api.ts:41–51, use-resource.ts:35–38,61–62 | 401 and 403 can retain prior data as an ordinary failed refresh. No client query cache, persistence, logout or tenant-switch API is owned by this plugin. | On an active denied request discard the mounted page and abort dependent reads. Keep retry behavior for transient failures. Test stale responses and remounts. |
| E/admin/EntityLegitimacy.tsx:41–45, Facts.tsx:128–132, EntityPresence.tsx:55–86 | A successful manifest save leaves old presence data or a no-manifest screen and old findings visible. | Refresh affected read-only panels after save. Discard in-flight reads. Never trigger a third-party probe without manual refresh. |
| E/admin/RevisionReviews.tsx:119–136,155–199,228 | Unconfirmed writes may have persisted, leaving stale history. Selection changes can carry a prior decision to a different finding. | Clear obsolete history on mutation, prevent overlapping stale reads, retain the edited draft and reset decisions on identity changes. |

The browser host owns login, site selection and plugin mounting. No raw localStorage, IndexedDB, query client or tenant ID is present. The host-provided KV namespace is the storage boundary. Weak per-client queues do not provide cross-client transactions. Revision history and explicitly supplied CLI checkpoints are durable records. R/runtime.rs:1778–1834 validates origin, engine, marker and bound inventory on resume but cannot infer a new operator's tenant from redacted credentials. Keep checkpoint files private to one identity and crawl configuration. Do not silently add credential verifiers to checkpoint JSON. Bounded reachability sessions, per-page URL promises, local preset memoization and immutable compiled modules do not need TTL eviction.

### Phase B · Cache checks

AST checks for module-level maps, empty named caches, indefinite freshness and unversioned local storage detected the embedded DNS map at line 166 in 0.42 seconds. Five synthetic assertions include positive and negative cases. Knip, lint and whitespace checks passed. The new gate runs separately until remediation. KV freshness and session isolation need behavioral tests.

### Phase C · Configured WASM

A ten-call burst through two built SDK entry points produced ten explicit instance attempts. The same test now records one shared failure, one successful retry for twenty concurrent calls, isolated document projections and no further attempts on warm access. Initialization retains no request input. All WASM suites, five public declaration comparisons, typechecking, bundle budgets, Knip, lint and workerd tests passed. Reviewed retry, aggregate failure and runtime fallback paths.

### Phase C · Worker response privacy

Mark JSON private and no-store for successes and errors. CORS preflight handling is unchanged. Verified v1, v2, authentication failures, bad input, not found and configured-plugin calls in workerd. All 52 cases, typechecking and lint passed. Reviewed response headers, status codes, failure and cancellation paths.

### Phase C · Browser DNS

A controlled resolver reproduced reuse of a public verdict after a changed answer. Now each guard joins overlapping lookups for the same host, allows at most 64 distinct unresolved hostnames and drops all settled entries. Empty, failed, malformed and saturated lookups deny the request. The browser resolves independently, so this does not pin the connection. Reviewed literal IPs, override and header behavior. All 33 focused cases passed with real Chromium enabled. Cache, resource, CPU and I/O checks passed.

### Phase C · Document evidence

Withhold stale results before changing a route owner or snapshot. Remove old fragment results even for identical page projections. Only keep observable same-owner graph evidence until refresh. Recheck ownership and result identity after invalidation. Reviewed cross-client replacement, collisions and error propagation. Six tests reproduced stale evidence before the fix. 162 focused tests, both typechecks, lint and concurrency, payload and I/O checks passed.

### Phase C · Local syntax session

Ten synchronized callers reproduced repeated model loading. Serialize one session, keep results detached and release the parsed document before leaving each supported spaCy memory zone. Bound recursive memoization by the existing token limit and clear its keys deterministically. Verified one cold load, ten distinct results, no retained document, retry after a failed parse, and all 44 syntax cases including the pinned real English model. Reviewed CLI compatibility and exception cleanup. Ruff and docs checks passed.

### Phase C · Snapshot-safe cleanup

Immediately recheck stored ownership before clearing a listed document. After deletion, verify orphan status and the observed collision marker before clearing findings. Recheck a move destination after awaited cleanup. Seven cases reproduced loss before the fix. 151 focused tests including 16 new cases, typechecks and lint passed. Reviewed independent-client replacement, delete failures and collision ownership. Separate get and delete remain non-atomic in the host API.

### Phase C · Presence identity and freshness

Version the private single-slot record and require the complete projected entity. Unverifiable legacy records and future dates miss safely. Freshness ends at 24 hours or 15 minutes for unreachable sources. Only manual refresh contacts third parties. Ten simultaneous callers share one attempt within the same namespace and input. Distinct scopes and newer generations cannot share it. Six tests reproduced stale or duplicated work. All 43 focused checks, both typechecks, lint, five budgets and declaration comparisons passed. Reviewed retry, wrapper isolation and stale commit rejection.

### Phase C · Admin access loss

An active denied response discards the affected mounted subtree, its drafts and pending reads. Reject the error body without exposing its contents. A 403 on a protected facts or presence panel clears management data without hiding readable findings. Pages restored from browser history also require a fresh read. Four old cases reproduced retention or error leakage. All 20 focused cases, both typechecks, static checks and diff review passed. Checked aborted responses, transient errors, listener cleanup and a fresh second user. An unannounced account change with neither unmount nor denial remains a host integration concern.

### Phase C · Review history

Cancel pending history and clear cached submissions before writing. Block fresh reads during the write even after switching away and back. Treat a lost response or unconfirmed result as uncertain, preserve drafts and reset the decision on a different finding or audit. Reviewed request and history versions, unmount behavior and failed submissions. 43 focused cases, both typechecks, lifecycle and concurrency guards, five budgets and public declaration comparisons passed.

### Phase C · Read ownership

Invalidate to a fresh loading state, even during another read. Ignore stale completions in the reducer before effect cleanup and abort superseded work on cleanup. Reviewed repeated invalidation, failure and manual refresh semantics. Both typechecks, 19 focused cases and the lifecycle, concurrency, resource, layer and lint checks passed.

### Phase C · Manifest dependencies

Before changing a document projection or saving facts, withdraw cached validation. Share the decision only within one serialized write turn and recheck ownership across asynchronous invalidation. Eight regressions reproduced on the old code. All 266 focused cases, typechecks, lint, I/O, concurrency and payload checks passed. A 60-document refresh invalidates once. Reviewed partial writes, route changes, deletion and validator isolation. The host still provides no cross-client atomic compare-and-set.

### Phase C · Save and read back

After saving, reload findings and presence without triggering a probe. Keep the editor mounted across invalidation and readback failure. Three cases reproduced stale panels before the fix. All 22 focused tests passed, including a late result, a rejected save and editing the next draft during readback. Reviewed request ownership and failure visibility. Both typechecks, static checks, five bundle limits, WASM checks and all five public declaration comparisons passed.

### Phase C · Link evidence retention

One source index owns evidence. Recount destinations from borrowed slices and populate each report in input order. Reject over-budget incremental snapshots before copying amplified evidence. The 64 MiB logical budget charges reused pages, coordinate checks and space for report evidence. Parser and allocator overhead remain separate. All 186 link cases, including amplified anchor text and changed inputs, passed twice. Reviewed reordering, exact output parity, public entry points and error propagation. Full workspace tests and both Clippy runs passed.

### Phase C · Incremental content retention

Account for retained auxiliary inputs, field indexes and each report with one 64 MiB compact JSON budget. Item source limits remain separate. Share snapshot and required metadata across composed scopes. Validate identities even when metadata can be dropped. Review covered the existing NotChecked result, candidate reuse, public signatures and serialization. All 51 focused tests passed, including exact limits, oversized evidence and composed scopes. All 2,057 workspace cases, both Clippy runs, formatting and static checks passed.

### Phase D · Verification and CI

Added `npm run check:cache` to CI. Documented the two independent 64 MiB budgets, browser resolution limits and checkpoint privacy. Diff review covered public declarations, per-request ordering, replay across sessions and explicit errors on over-budget data. Independent KV clients lack atomic compare-and-set. Saved checkpoints cannot verify account changes. The host must isolate KV and remount the admin page when changing identities.

## Final verification across the four waves

The tested code is [120c567](https://github.com/schiste/Aexeo/commit/120c567b0adc0e865f0764da8585973a1a734f99). The closing batch adds CI wiring and documentation. The repository reports test outcomes, limits and findings. It defines no letter-grade scale.

All 17 checks below passed individually on Node 24 and Python. Times are elapsed seconds from one local run, including npm startup for the npm commands. Use `npm run check:<name>` for the short names and `python3 scripts/check-<name>.py` for the two Python checks. The table measures the fast checks separately from builds, secret scanning, audits and behavioral tests. Under concurrent compilation the resource check also recorded a 2.15 s run.

| Audit | Fast check and seconds | Verification |
| --- | --- | --- |
| #4 | dead 1.682 | Knip and unused-binding checks passed. Both TypeScript projects reject unused locals and parameters. |
| #13 | deps 1.514 | Five JS budgets passed. The configured bundle went from 949,718 to 428,280 bytes against a 430,000-byte limit. |
| #11 | config 0.370 | Gitleaks and the public bundle scan found no matches. |
| #5 | type-boundaries (Python) 0.143 | Both plugin typechecks and Worker typechecking passed. |
| #12 | typed 1.169 | Zero violations of the typed rules. |
| #14 | layers 0.347, module-cycles (Python) 0.322 | Both boundary checks and the cycle fixtures passed. |
| #1 | lifecycle 0.411 | Transition tests cover invalid events and stale completions. |
| #7 | errors 0.552 | The silent-error scan passed. Tests cover failed reads, mutations and unconfirmed writes. |
| #8 | concurrency 0.901 | Ten-way mutation and file-ownership tests passed. |
| #9 | duplication 0.991 | 1,273 repeated lines out of 87,235 (1.459%, ceiling 2%). |
| #2 | resources 0.574 | Plugin and Worker tests ran with listener warnings treated as failures. |
| #3 | io 0.983 | Parallel reads, bounded concurrency and ordered writes passed their fixtures. |
| #6 | payloads 0.353 | Projection, pagination and malformed-record checks passed. |
| #10 | cpu 0.894, hotpaths 0.232 | All 26 performance budgets and the mounted render-count tests passed. |
| #15 | cache 0.966 | Concurrent misses, cache identity, invalidation, denied access and retention limits passed. |

- Rust passed 2,057 tests, formatting, both Clippy checks, all five isolated crate checks, the Rust 1.88 minimum-version build check and the release installer smoke test. Workspace line coverage measured 95.23% with cargo-llvm-cov 0.9.1 against an 87% floor. The focused Playwright run passed 33 cases with Chromium available.
- The plugin passed 716 tests, the Worker passed 51 and their configured integration passed. All nine WASM smoke scripts and the 20-iteration startup check passed. All five public entry declaration hashes and the CLI help comparison matched. The separate WASM binary grew from 4,628,169 bytes after #10 to 4,830,212 bytes.
- The adapter runs passed 60 Jev, 30 semantic, 44 syntax with the pinned English model and 11 revision tests. The 162 independent schema and decision checks, 28 corpus splits, four receipt interoperability cases, 24 release tests and CLI integrations passed.
- Both npm production audits, RustSec, license checks, unused-dependency detection, generated docs and link checks passed. The repository quality report contained zero findings. These are local results. GitHub Actions has a separate queue.
