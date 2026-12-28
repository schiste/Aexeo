#!/bin/sh
# Build every workspace crate in isolation.
#
# `cargo test --workspace` unifies features across all members, so a crate that
# declares a dependency with `default-features = false` and then uses something
# that only the *other* crates enable still builds fine in a workspace run. It
# fails on its own, which is where it matters: `cargo publish` builds per-crate,
# and so does any downstream consumer that depends on that one crate.
#
# This is not hypothetical. `aexeo-emdash-bridge` depends on `aexeo-core` with
# `default-features = false` so the WASM build has no networking. A `#[cfg]`
# attribute attached to the wrong module took the `net` feature gate off
# `aexeo-core`'s `runtime` module, `runtime` started requiring `reqwest`
# unconditionally, and the bridge stopped compiling by itself — while
# `cargo test --workspace` kept exiting 0 and reporting 596 passing tests.
#
# `cargo check -p` is used rather than `cargo test -p` so this stays a build
# check: the tests already run, together, in the workspace job above. This
# only asserts that each crate can be built without its siblings' features
# leaking in.
set -eu

. scripts/timing-lib.sh

prefix=${AEXEO_TIMINGS_SCOPE_PREFIX:-}

# Workspace feature unification can hide network dependencies in the WASM
# bridge. Inspect each resolved production graph separately, without compiling.
cli_tree=$(cargo tree --locked -p aexeo-cli --edges normal --prefix none)
bridge_tree=$(cargo tree --locked -p aexeo-emdash-bridge --features wasm \
    --target wasm32-unknown-unknown --edges normal --prefix none)
failed=0
if printf '%s\n' "$cli_tree" | grep '^clap_derive '; then
    echo "The CLI uses clap builders and does not need derive macros." >&2
    failed=1
fi
if printf '%s\n' "$bridge_tree" | grep -E '^(base64|reqwest|tokio) '; then
    echo "Keep network and Playwright dependencies out of the WASM bridge." >&2
    failed=1
fi
if [ "$failed" -ne 0 ] || [ "${1:-}" = "--graph-only" ]; then
    exit "$failed"
fi

# Read crate names out of the workspace manifest rather than hardcoding a list,
# so a new member is covered the day it is added instead of the day someone
# remembers.
crates=$(
    sed -n '/^\[workspace\]/,/^\[/p' Cargo.toml \
        | sed -n 's/^[[:space:]]*"\(crates\/[^"]*\)".*/\1/p'
)

if [ -z "$crates" ]; then
    echo "could not read workspace members from Cargo.toml" >&2
    exit 1
fi

for crate in $crates; do
    name=$(basename "$crate")
    aexeo_run_timed "${prefix}cargo-check-${name}" "cache-sensitive" \
        cargo check -p "$name" --all-targets
done
