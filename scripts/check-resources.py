"""Resource checks for Python HTTP clients and the embedded browser session."""
import ast
from pathlib import Path
import re
import sys


def http_issues(source):
    for fn in ast.walk(ast.parse(source)):
        if not isinstance(fn, ast.FunctionDef):
            continue
        nodes = list(ast.walk(fn))
        managed = {item.context_expr for parent in nodes if isinstance(parent, ast.With) for item in parent.items}
        for call in nodes:
            if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Attribute):
                continue
            if call.func.attr == "getresponse" and call not in managed:
                yield call.lineno, "close the response separately from its connection"
            if call.func.attr == "open" and "build_opener" in ast.unparse(call.func.value):
                if not any(isinstance(handler, ast.ExceptHandler) and handler.type
                           and ast.unparse(handler.type).endswith("HTTPError") and handler.name
                           and f"{handler.name}.close()" in ast.unparse(handler) for handler in nodes):
                    yield call.lineno, "close HTTPError bodies before propagation"


def check_writer(path):
    source = path.read_text()
    for match in re.finditer(r"writer\s*\.join\(\)", source):
        prefix = source[:match.start()].rsplit("fn ", 1)[-1]
        if ".wait()" not in prefix:
            line = source.count("\n", 0, match.start()) + 1
            yield f"{path}:{line}: finish or terminate the evaluator before joining stdin"


def check():
    for path in Path("adapters").rglob("*.py"):
        if path.name.startswith("test_") or "tests" in path.parts:
            continue
        for line, issue in http_issues(path.read_text()):
            yield f"{path}:{line}: {issue}"
    path = Path("crates/aexeo-core/src/runtime/playwright.rs")
    src = path.read_text()
    session = src.split("const PLAYWRIGHT_SESSION_RUNNER:", 1)[1].split('"#;', 1)[0]
    for match in re.finditer(r"page\.on\(([^)]+)\)", session):
        label = match.group(1)
        prefix = session[:match.start()].rsplit("function fetchUrl", 1)[-1]
        cleanup = session[match.end():].partition("finally")[2]
        if "try {" not in prefix or f"page.off({label})" not in cleanup:
            line = src.count("\n", 0, src.index(session) + match.start()) + 1
            yield f"{path}:{line}: guard page.on({label}) with try/finally"
    for path in Path("crates/aexeo-cli/src/commands").glob("content_revision_loop*/**/*.rs"):
        yield from check_writer(path)
    yield from check_writer(Path("crates/aexeo-cli/src/commands/content_revision_loop.rs"))
    path = Path("packages/aexeo-emdash/src/presence-check.ts")
    if re.search(r"return await fetcher\(", path.read_text()):
        yield f"{path}: keep the timeout until the body has been consumed"


if __name__ == "__main__":
    assert len(list(http_issues("def run():\n    body = conn.getresponse()"))) == 1
    assert not list(http_issues("def run():\n    with conn.getresponse() as r: r.read()"))
    failures = list(check())
    for message in failures:
        print(message, file=sys.stderr)
    sys.exit(bool(failures))
