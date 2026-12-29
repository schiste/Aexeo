"""Enforce adapter ingress rules in addition to the TypeScript compiler and Oxlint."""
import ast
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# The four independently distributed entry points reject both duplicate
# keys and non-finite numbers. All other code must use their strict readers.
READERS = {"jev/json_input.py", "revision/review.py", "syntax/review.py", "semantic/review.py"}


def violations():
    for package in ("aexeo-emdash", "aexeo-crawl-worker"):
        path = ROOT / "packages" / package / "tsconfig.json"
        options = json.loads(path.read_text(encoding="utf-8"))["compilerOptions"]
        for flag in ("strict", "noUncheckedIndexedAccess", "noUnusedLocals", "noUnusedParameters"):
            if options.get(flag) is not True:
                yield f"{path.relative_to(ROOT)} enable {flag}"
    for path in (ROOT / "adapters").rglob("*.py"):
        if path.name.startswith("test_") or "tests" in path.parts:
            continue
        name = path.relative_to(ROOT / "adapters").as_posix()
        for call in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Attribute):
                continue
            obj = call.func.value
            if not isinstance(obj, ast.Name) or obj.id != "json" or call.func.attr not in ("loads", "load"):
                continue
            keys = {arg.arg for arg in call.keywords}
            if name not in READERS or not {"object_pairs_hook", "parse_constant"} <= keys:
                yield f"adapters/{name}:{call.lineno} use the strict JSON reader"
    for path in ROOT.glob("packages/*/src/**/*.ts*"):
        if path == ROOT / "packages/aexeo-emdash/src/wasm-init.ts" or path.name.endswith(".d.ts"):
            continue
        text = path.read_text(encoding="utf-8")
        for match in re.finditer(r"\bas\s+(?:unknown\s+as\b|never\b(?=\s*[,);]))", text):
            line = text.count("\n", 0, match.start()) + 1
            yield f"{path.relative_to(ROOT)}:{line} narrow the value without a type escape"


if __name__ == "__main__":
    failures = list(violations())
    for message in failures:
        print(message, file=sys.stderr)
    sys.exit(bool(failures))
