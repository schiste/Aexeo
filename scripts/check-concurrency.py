"""Locking requirements for stateful file writers."""
from pathlib import Path
import re
import sys


def check():
    core = Path("crates/aexeo-core/src")
    for module, functions in (
        ("integrations/indexnow", ("submit_indexnow_with_ledger", "retry_indexnow_submissions")),
        ("reporting", ("prune_old_audit_logs", "update_trend_history", "write_audit_artifact")),
        ("integrations/bing_ai", ("record_bing_ai_trend",)),
        ("runtime", ("materialize_runtime_site",)),
    ):
        path = core / f"{module}.rs"
        source = path.read_text()
        for name in functions:
            start = source.index(f"fn {name}(")
            body = re.sub(r"//[^\n]*", "", source[start:source.index("\n}", start)])
            if not re.search(r"\b(?:FileLock::\w+|(?:\w+_)?lock_\w+|with_\w+_lock)\s*\(", body):
                yield f"{path}:{source.count(chr(10), 0, start)+1}: {name} needs a file lock"
    path = core / "fix.rs"
    source = path.read_text().split("#[cfg(test)]", 1)[0]
    if "fs::hard_link(" not in source or "original.as_bytes()" not in source:
        yield f"{path}: compare original bytes and create missing targets without clobbering"
    path = core / "integrations/publish_hook.rs"
    if re.search(r"export_search_console_rows\(\s*&audit_path", path.read_text()):
        yield f"{path}: project the current artifact without reopening shared latest"
    path = Path("adapters/jev/clef.py")
    if not re.search(r"\bwith\s+checkpoint_lock\(", path.read_text()):
        yield f"{path}: acquire checkpoint_lock before reading the checkpoint"


if __name__ == "__main__":
    issues = list(check())
    for issue in issues:
        print(issue)
    sys.exit(bool(issues))
