"""Guard known independent read groups and require local serial-loop rationale."""
from pathlib import Path
import re
import sys


def issues():
    plugin = Path("packages/aexeo-emdash/src")
    for path in Path("packages").glob("*/src/**/*.ts*"):
        if path.name.endswith(".d.ts"):
            continue
        for line, text in enumerate(path.read_text().splitlines(), 1):
            if re.search(r"(?:oxlint|eslint)-disable.*no-await-in-loop", text) and not re.fullmatch(
                r"\s*// (?:oxlint|eslint)-disable-next-line no-await-in-loop -- .{16,}", text
            ):
                yield f"{path}:{line}: explain the serial dependency at this await"
    runtime = Path("crates/aexeo-core/src/runtime")
    for path, pattern, message in (
        (plugin / "data-route.ts", r"await (?:readAllStoredDocuments|listStoredFindings|readManifestStateFindings)\(", "overlap findings inputs"),
        (plugin / "findings-view.ts", r'await readAssessment\(kv, "\*"\)', "overlap panel reads"),
        (plugin / "sandbox-entry.ts", r"await readSandbox(?:MetadataFields|ContentFieldState|BlockMappings|DescriptionFields)\(", "overlap settings reads"),
        (runtime / "playwright.rs", r"await (?:mainResponse\.allHeaders|request\.response)\(", "overlap independent browser metadata"),
        (runtime / "artifact_probe.rs", r"for path in &candidates \{[^}]*\}[^;]{0,150}probe_artifact_head\(", "use bounded probes"),
        (runtime / "link_reachability.rs", r"for \(offset, destination\)[\s\S]{0,1800}observe\(transport,", "plan eligible destinations first"),
    ):
        source = path.read_text().split("#[cfg(test)]\nmod tests", 1)[0]
        for match in re.finditer(pattern, source):
            line = source.count("\n", 0, match.start()) + 1
            yield f"{path}:{line}: {message}"


if __name__ == "__main__":
    failures = list(issues())
    for message in failures:
        print(message, file=sys.stderr)
    sys.exit(bool(failures))
