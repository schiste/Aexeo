#!/usr/bin/env python3
"""Check explicit Rust source dependencies within crates. Cargo checks between crates.

Track crate paths and relative module imports, excluding test modules and
compatibility re-exports. This complements compilation, not a macro expander.
"""
from collections import defaultdict, deque
from pathlib import Path
import re
import sys


def production(path):
    text = re.sub(r"(?m)^\s*//.*$", "", path.read_text())
    text = re.sub(r"(?ms)^#\[cfg\(test\)\]\s*(?:mod \w+;|.*?^})", "", text)
    return re.sub(r"(?m)^pub(?:\([^)]*\))? use [^;]+;", "", text)


def modules(src):
    files = {f.relative_to(src).with_suffix("").as_posix().removesuffix("/mod"): f
             for f in src.rglob("*.rs") if not f.stem.startswith("test")}
    for root in ("lib", "main"):
        if root in files:
            for name in re.findall(r"#\[cfg\(test\)\]\s*mod (\w+);", files[root].read_text()):
                files.pop(name, None)
    return files


def dependencies(files):
    edges = defaultdict(set)
    for name, path in files.items():
        text = production(path)
        # Expand grouped imports of the form use crate::{foo::X, bar::Y}.
        text = re.sub(r"use (crate|super|self)::\{(.*?)\};",
                      lambda m: " ".join(f"{m[1]}::{item}" for item in
                                         re.findall(r"(?:^|,)\s*(\w+::\w+)", m[2])), text, flags=re.S)
        for match in re.finditer(r"\b(crate|super|self)::(\w+)(?:::(\w+))?", text):
            root, module, child = match.groups()
            base = "" if name in ("lib", "main") else name
            if root == "super":
                base = base.rpartition("/")[0]
            target = module if root == "crate" or not base else f"{base}/{module}"
            if child and f"{target}/{child}" in files:
                target += "/" + child
            if target != name and target in files:
                edges[name].add(target)
    return edges


def cycles(edges):
    """Report a shortest cycle for each affected module without listing rotations."""
    reported = set()
    for start in sorted(edges):
        if start in reported:
            continue
        queue = deque([[start]])
        seen = {start}
        while queue:
            path = queue.popleft()
            targets = edges.get(path[-1], set())
            if start in targets:
                reported.update(path)
                yield path + [start]
                break
            for target in sorted(targets):
                if target not in seen:
                    seen.add(target)
                    queue.append([*path, target])


def main():
    failed = False
    roots = sorted(Path("crates").glob("*/src"))
    if not roots:
        sys.exit("Run the module check from the workspace root")
    for src in roots:
        for path in cycles(dependencies(modules(src))):
            print(f"{src}: {' -> '.join(path)}")
            failed = True
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
