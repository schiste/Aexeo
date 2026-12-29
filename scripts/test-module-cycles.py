#!/usr/bin/env python3
"""Exercise the Rust boundary check on a temporary library."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class ModuleCycleTests(unittest.TestCase):
    def check(self, files):
        script = Path(__file__).with_name("check-module-cycles.py").resolve()
        with tempfile.TemporaryDirectory() as root:
            src = Path(root) / "crates/example/src"
            src.mkdir(parents=True)
            for name, body in files.items():
                target = src / (name + ".rs")
                target.parent.mkdir(exist_ok=True)
                target.write_text(body)
            return subprocess.run([sys.executable, script], cwd=root, capture_output=True, text=True)

    def test_grouped_and_nested_dependencies(self):
        result = self.check({
            "lib": "mod a; mod b;",
            "a": "use crate::{b::Y, b::Z};",
            "b": "use crate::a::X;",
        })
        self.assertEqual(result.returncode, 1)
        self.assertIn("a -> b -> a", result.stdout)
        nested = self.check({
            "lib": "mod a;", "a": "mod x; mod y;",
            "a/x": "use super::y::Y;", "a/y": "use crate::a::x::X;",
        })
        self.assertIn("a/x -> a/y -> a/x", nested.stdout)

    def test_compatibility_exports_and_tests_do_not_add_runtime_edges(self):
        result = self.check({
            "lib": "mod a; mod b;",
            "a": "pub use crate::b::Y;\n#[cfg(test)]\nmod tests {\n    use crate::b::Y;\n}",
            "b": "use crate::a::X;",
        })
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)


if __name__ == "__main__":
    unittest.main()
