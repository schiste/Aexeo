pub const QUALITY_RULES: &[(&str, &str)] = &[
    ("QLT004", "missing required project documentation file"),
    ("QLT005", "built-in rule group missing from docs/rules.md"),
    (
        "QLT007",
        "generated docs drift from code and must be regenerated",
    ),
    ("QLT009", "missing Cargo workspace manifest"),
    ("QLT010", "missing Rust build script"),
    ("QLT011", "missing performance budget file"),
    ("QLT012", "missing Rust CLI integration test coverage"),
    ("QLT013", "missing install script"),
    ("QLT014", "missing local CI script"),
    ("QLT015", "missing git hook installation script"),
    ("QLT016", "missing pre-commit hook"),
    ("QLT017", "missing pre-push hook"),
    (
        "QLT018",
        "debug or placeholder macro in non-test Rust source",
    ),
    ("QLT019", "unwrap or expect in non-test Rust source"),
    ("QLT020", "unsafe Rust marker in non-test Rust source"),
    ("QLT021", "missing cargo-deny policy file"),
    ("QLT022", "missing dependency hygiene script"),
    (
        "QLT023",
        "missing Node package lockfile for browser runtime",
    ),
    (
        "QLT024",
        "config key declared and documented but never read",
    ),
];
