#!/usr/bin/env python3
"""Reject silent reads and uncaught provider protocol errors."""
import ast
from pathlib import Path
import re
import sys


def violations():
    patterns = (
        r"fs::read(?:_to_string)?\([^;?]{1,140}?\)\s*\.(?:ok|unwrap_or_default)\(\)",
        r"\bresponse\.text\(\)\s*\.unwrap_or_default\(\)",
        r"let\s+_\s*=\s*fs::remove_file\([^;?]+\);",
    )
    for path in sorted(Path("crates").glob("*/src/**/*.rs")):
        text = path.read_text()
        for match in re.finditer("|".join(patterns), text):
            # Cleanup during an already failing atomic replacement leaves the
            # primary error for the caller. Success paths must report failures.
            if match[0].startswith("let") and re.search(
                    r"if \w+\.is_err\(\)\s*\{\s*$", text[:match.start()]):
                continue
            line = text.count("\n", 0, match.start()) + 1
            yield f"{path}:{line}: handle the I/O error explicitly"
    for command in ("review", "batch", "clef"):
        path = Path("adapters/jev") / f"{command}.py"
        tree = ast.parse(path.read_text())
        for node in ast.walk(tree):
            if isinstance(node, ast.ExceptHandler) and node.type:
                caught = {item.id for item in ast.walk(node.type) if isinstance(item, ast.Name)}
                caught.update(item.attr for item in ast.walk(node.type) if isinstance(item, ast.Attribute))
                if "URLError" in caught and "HTTPException" not in caught:
                    yield f"{path}:{node.lineno}: handle malformed provider HTTP responses"


if __name__ == "__main__":
    findings = list(violations())
    for finding in findings:
        print(finding)
    sys.exit(bool(findings))
