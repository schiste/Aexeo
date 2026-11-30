#!/bin/sh
# Package the local semantic observation adapter without models or content.
set -eu
if [ "$#" -ne 1 ]; then
  echo "usage: $0 OUTPUT_DIRECTORY" >&2
  exit 2
fi
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
out=$1
mkdir -p "$out"
out=$(CDPATH= cd -- "$out" && pwd)
version=$(awk '
  /^\[workspace\.package\]/ { in_section = 1; next }
  /^\[/ { in_section = 0 }
  in_section && /^version[[:space:]]*=/ {
    sub(/^[^=]*=[[:space:]]*/, ""); gsub(/"/, ""); print; exit
  }
' "$root/Cargo.toml")
if ! printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
  echo "invalid workspace version" >&2
  exit 1
fi
archive="$out/aexeo-semantic-adapter-v$version.tar.gz"
COPYFILE_DISABLE=1 tar -czf "$archive" -C "$root" LICENSE \
  adapters/semantic/README.md adapters/semantic/example.toml adapters/semantic/example-fr.toml \
  adapters/semantic/example-parameters.json adapters/semantic/example-fr-parameters.json adapters/semantic/review.py \
  adapters/semantic/test_review.py adapters/semantic/audit.py \
  adapters/semantic/ollama_review.py adapters/semantic/test_ollama_review.py \
  scripts/evaluate-content-gates.py scripts/observe-semantic-corpus.py \
  scripts/test-evaluate-content-gates.py scripts/test-observe-semantic-corpus.py \
  scripts/test-observe-semantic-corpus-integration.py
printf '%s\n' "$archive"
