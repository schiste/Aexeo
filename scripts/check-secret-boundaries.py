"""Fast checks for process configuration, installer headers and browser outputs."""
import argparse
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONFIG = {
    "crates/aexeo-cli/src/env.rs",
    "crates/aexeo-core/src/config/env.rs",
    "adapters/jev/env.py",
    "packages/aexeo-emdash/src/env.ts",
}
READ = re.compile(
    r"\benv\s*::\s*var(?:s|_os|s_os)?\b|"
    r"\b(?:process|import\s*\.\s*meta)\s*(?:\??\.\s*env\b|\[\s*['\"]env['\"])|"
    r"\bos\s*\.\s*(?:environb?|getenvb?)\b"
)
HEADER = re.compile(r"""(?:-H|--header)\s+["']?Authorization:.*\$""", re.I)
PRIVATE = re.compile(
    r"\b(?:CF_ACCESS_CLIENT_(?:ID|SECRET)|GITHUB_TOKEN|TYPESAFE_API_KEY|"
    r"(?:NEXT_PUBLIC_|VITE_|AEXEO_)\w*(?:SECRET|TOKEN|PASSWORD|PRIVATE_KEY|API_KEY)\w*)\b"
)


def sources():
    for pattern in ("crates/*/src/**/*.rs", "packages/*/src/**/*", "adapters/**/*.py",
                    "scripts/*.py", "scripts/*.js", "scripts/*.sh"):
        for path in ROOT.glob(pattern):
            name = path.relative_to(ROOT).as_posix()
            if name in CONFIG or path.name.startswith(("test_", "test-")):
                continue
            if path.suffix not in {".rs", ".ts", ".tsx", ".js", ".py", ".sh", ".mjs"}:
                continue
            for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
                if line.lstrip().startswith(("//", "#", "*")):
                    continue
                if path.suffix == ".sh":
                    if HEADER.search(line):
                        yield f"{name}:{number} expanded credential in process arguments"
                elif READ.search(line):
                    yield f"{name}:{number} environment read outside configuration"


def bundles(dist):
    # The descriptor declares a setting named EVAL_TOKEN. The admin app never needs it.
    for name in ("admin.js", "index.js"):
        path = dist / name
        if not path.is_file() or not path.stat().st_size:
            yield f"{name} missing or empty"
            continue
        source = path.read_text(encoding="utf-8")
        if PRIVATE.search(source) or (name == "admin.js" and re.search(r"\bEVAL_TOKEN\b", source)):
            yield f"{name} contains a private configuration name"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path, help="check the public EmDash bundles")
    args = parser.parse_args()
    errors = list(bundles(args.dist) if args.dist else sources())
    for error in errors:
        print(error, file=sys.stderr)
    sys.exit(bool(errors))
