# Contributing

## Development Setup

Install the local quality tooling and hooks:

```bash
sh scripts/install-quality-tools.sh
sh scripts/install-hooks.sh
```

`install-quality-tools.sh` provisions the versions of `cargo-audit`,
`cargo-deny`, and `cargo-udeps` and the dated nightly pinned in
`scripts/quality-tool-versions.sh` (the dependency gate hard-fails without
them) plus
`ripgrep`, which the staged-diff secret scanner requires. Without `rg` the
scanner would have nothing to scan with.

Core validation commands:

```bash
sh scripts/ci-local.sh
```

That is the single command that reproduces CI locally: staged-diff secret
scan, `cargo fmt --check`, both clippy passes, the full test suite,
`cargo audit`, `cargo deny check`, `cargo-udeps` on the pinned nightly, generated-doc
drift, the `quality` policy check, config rendering, a release build with
an install smoke test, and the performance budget. See
[docs/local-quality.md](docs/local-quality.md) for the stage list and how to
narrow the scope.

Individual pieces, if you need a smaller loop:

```bash
cargo test --workspace --all-targets
cargo run -p aexeo-cli -- quality .
cd packages/aexeo-emdash && npm ci && npm run typecheck && npm test
```

`npm run build` in the plugin also runs `build:wasm`, which needs a Rust
toolchain plus `wasm-bindgen` and the `wasm32-unknown-unknown` target.
The WASM integration job builds both packages. Run the plugin build locally
before publishing.

Run the fast source checks from the repository root with Node 22 or newer.

```bash
npm ci --ignore-scripts
npm run check:dead
npm run check:config
python3 scripts/check-type-boundaries.py
npm run check:layers
python3 scripts/check-module-cycles.py
npm run check:lifecycle
npm run check:errors
npm run check:concurrency
npm run check:duplication -- --list
npm run check:resources
npm run check:io
npm run check:payloads
npm run check:cpu
npm run check:hotpaths
npm run check:cache
```

The cache check scans the plugin, Worker and embedded browser scripts. It
flags module-level maps, named cache objects, direct local storage writes and
infinite freshness. Keep private data within its host session and KV namespace.
Test concurrent misses, failed loads, writes followed by reads, and access loss.
Only an explicit presence refresh should contact external sources.

Incremental link snapshots have a 64 MiB logical budget for the source index,
metadata, HTML and report evidence. Reused pages and coordinate verification
count toward it. An oversized request returns an error. See the
[content baseline limits](docs/content-incremental.md) for the separate budget
used by incremental content checks.

The CPU checks flag synchronous request I/O, expensive regex patterns and
repeated work in the analyzer and plugin. Keep the mounted admin render-count
tests in the DOM project. Run them with the host suites using
`npm test --prefix packages/aexeo-emdash`. When changing a page size, verify
that keyboard users can reach every row and continue editing across pages.

The payload check guards list projections and bounded reads. Keep replay
data and write-path invariants intact. Test projected byte counts on a
fixture with large unused fields. Report retained data and network bytes
separately when a host only supports full-record reads.

The I/O check flags loop awaits, leaf view fetches and known serial read
patterns. Keep cursor dependencies, guarded writes and private provider
calls ordered. For each required loop await, document the dependency on
the preceding line with `// oxlint-disable-next-line no-await-in-loop -- reason`.
Use a bounded pool for independent work and test the peak and result order.

To reproduce CI listener warnings locally, run the package tests with
`NODE_OPTIONS="--import=$PWD/scripts/fail-listener-leaks.js"` from the
repository root. This turns Node's `MaxListenersExceededWarning` into a
test failure, including in child processes.

The duplication check compares Rust, TypeScript, JavaScript and Python
production sources at 60 tokens with a 2% ceiling. Use the paired locations
to check whether callers should share a policy. Keep independently versioned
formats and unrelated behavior separate. Keep locale formatting helpers in
`lib/formatters`. The dependency and typed checks (`npm run check:deps` and
`npm run check:typed`) also need both packages installed and the generated
WASM bindings.

## Pull Requests

- Keep changes scoped and reviewable.
- Add or update tests when behavior changes.
- Regenerate docs when command or config output changes.
- Avoid committing generated noise unrelated to the change.

## Commit Quality

The repository expects:

- passing Rust tests
- passing package builds for modified npm packages
- no newly introduced secrets, TODO markers, or stale generated docs

If you change public-facing behavior, update the relevant README or `docs/` page in the same change.
