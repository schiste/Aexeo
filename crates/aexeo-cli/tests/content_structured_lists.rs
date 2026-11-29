use std::{fs, process::Command};

#[test]
fn structured_list_gate_checks_markdown_and_withholds_unknown_structure() {
    let dir = tempfile::tempdir().unwrap();
    let preset = dir.path().join("preset.toml");
    fs::write(&preset, "version=1\nname='lists'\n[[gates]]\nid='review'\nkind='list_item_count'\nflagged_counts=[3]\n").unwrap();
    for (format, content, expected) in [
        ("markdown", "- one\n- two\n- three\n", "failed"),
        ("markdown", "- one\n- two\n", "passed"),
        ("markdown", "<ul><li>unknown</li></ul>", "not_checked"),
        ("text", "one, two and three", "not_checked"),
        (
            "html",
            "<ul><li>one</li><li>two</li><li>three</li></ul>",
            "failed",
        ),
        ("html", "<ul><li>one</li><li>two</li></ul>", "passed"),
        ("html", "<ul hidden><li>one</li></ul>", "not_checked"),
    ] {
        let article = dir.path().join("article");
        fs::write(&article, content).unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_aexeo-cli"))
            .args([
                "content",
                article.to_str().unwrap(),
                "--input-format",
                format,
                "--preset",
                "custom",
                "--preset-source",
                &format!("custom={}", preset.display()),
                "--format",
                "json",
                "--telemetry",
            ])
            .output()
            .unwrap();
        assert_eq!(
            output.status.code(),
            Some(0),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(
            report["gates"][0]["status"], expected,
            "{format}: {content}"
        );
        assert!(!String::from_utf8_lossy(&output.stderr).contains(content));
    }
}

#[test]
fn list_measurements_are_reported_only_for_observed_structure() {
    let dir = tempfile::tempdir().unwrap();
    let preset = dir.path().join("preset.toml");
    fs::write(&preset, "version=1\nname='lists'\n[[gates]]\nid='review'\nkind='list_item_count'\nflagged_counts=[3]\n").unwrap();
    let article = dir.path().join("article");
    for (format, content, expected) in [
        (
            "markdown",
            "- one\n- two\n- three\n\nBetween.\n\n- a\n- b\n",
            Some((2, 1, 3)),
        ),
        ("markdown", "Only prose.", Some((0, 0, 0))),
        ("text", "Only prose.", None),
    ] {
        fs::write(&article, content).unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_aexeo-cli"))
            .args([
                "content",
                article.to_str().unwrap(),
                "--input-format",
                format,
                "--preset",
                "custom",
                "--preset-source",
                &format!("custom={}", preset.display()),
                "--format",
                "json",
            ])
            .output()
            .unwrap();
        assert_eq!(
            output.status.code(),
            Some(0),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        let metrics = &report["gates"][0]["measurements"];
        match expected {
            Some((observed, matching, largest)) => {
                assert_eq!(metrics["lists_observed"], observed);
                assert_eq!(metrics["lists_matching_counts"], matching);
                assert_eq!(metrics["largest_list_items"], largest);
                let text = Command::new(env!("CARGO_BIN_EXE_aexeo-cli"))
                    .args([
                        "content",
                        article.to_str().unwrap(),
                        "--input-format",
                        format,
                        "--preset",
                        "custom",
                        "--preset-source",
                        &format!("custom={}", preset.display()),
                        "--format",
                        "text",
                    ])
                    .output()
                    .unwrap();
                assert_eq!(text.status.code(), Some(0));
                let text = String::from_utf8(text.stdout).unwrap();
                assert!(text.contains(&format!("lists_matching_counts: {matching}")));
                assert!(text.contains(&format!("largest_list_items: {largest}")));
            }
            None => {
                assert_eq!(report["gates"][0]["status"], "not_checked");
                assert!(metrics.get("lists_matching_counts").is_none());
                assert!(metrics.get("largest_list_items").is_none());
            }
        }
    }
}

#[test]
fn list_review_telemetry_distinguishes_unchecked_and_observed() {
    let dir = tempfile::tempdir().unwrap();
    let preset = dir.path().join("preset.toml");
    fs::write(&preset, "version=1\nname='lists'\n[[gates]]\nid='private-gate'\nkind='list_item_count'\nflagged_counts=[3]\n[[gates]]\nid='other-gate'\nkind='list_item_count'\nflagged_counts=[2]\n").unwrap();
    let article = dir.path().join("private-route.md");
    for (format, content, expected) in [
        (
            "markdown",
            "- private-one\n- private-two\n- private-three\n",
            serde_json::json!({
                "configured_gates": 2, "measured_gates": 2, "not_checked_gates": 0,
                "lists_observed": 2, "lists_matching_counts": 1
            }),
        ),
        (
            "markdown",
            "private prose",
            serde_json::json!({
                "configured_gates": 2, "measured_gates": 2, "not_checked_gates": 0,
                "lists_observed": 0, "lists_matching_counts": 0
            }),
        ),
        (
            "text",
            "private prose",
            serde_json::json!({
                "configured_gates": 2, "measured_gates": 0, "not_checked_gates": 2
            }),
        ),
    ] {
        fs::write(&article, content).unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_aexeo-cli"))
            .args([
                "content",
                article.to_str().unwrap(),
                "--input-format",
                format,
                "--preset",
                "custom",
                "--preset-source",
                &format!("custom={}", preset.display()),
                "--format",
                "json",
                "--telemetry",
            ])
            .output()
            .unwrap();
        assert_eq!(
            output.status.code(),
            Some(0),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let telemetry: serde_json::Value = serde_json::from_slice(&output.stderr).unwrap();
        assert_eq!(telemetry["list_review"], expected);
        let serialized = telemetry.to_string();
        for private in ["private-route", "private-one", "private-gate", "other-gate"] {
            assert!(!serialized.contains(private));
        }
    }
}

#[test]
fn list_findings_identify_each_offending_markdown_list() {
    let dir = tempfile::tempdir().unwrap();
    let preset = dir.path().join("preset.toml");
    fs::write(&preset, "version=1\nname='lists'\n[[gates]]\nid='review'\nkind='list_item_count'\nflagged_counts=[3]\n").unwrap();
    let article = dir.path().join("article.md");
    fs::write(
        &article,
        "Intro.\n\n- one\n- two\n- three\n\nBetween.\n\n- another\n- list\n- here\n",
    )
    .unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_aexeo-cli"))
        .args([
            "content",
            article.to_str().unwrap(),
            "--input-format",
            "markdown",
            "--preset",
            "custom",
            "--preset-source",
            &format!("custom={}", preset.display()),
            "--format",
            "json",
            "--telemetry",
        ])
        .output()
        .unwrap();
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["gates"][0]["status"], "failed");
    assert_eq!(report["source_locations"][0]["line"], 3);
    assert_eq!(report["source_locations"][1]["line"], 9);
    let telemetry: serde_json::Value = serde_json::from_slice(&output.stderr).unwrap();
    assert_eq!(telemetry["source_mapping"]["eligible"], 2);
    assert_eq!(telemetry["source_mapping"]["mapped"], 2);
    assert_eq!(telemetry["source_mapping"]["unmapped"], 0);
    assert!(!String::from_utf8_lossy(&output.stderr).contains("another"));
}

#[test]
fn prose_variance_observes_markdown_lists_and_withholds_unknown_structure() {
    let dir = tempfile::tempdir().unwrap();
    let preset = dir.path().join("preset.toml");
    fs::write(&preset, "version=1\nname='prose'\n[[gates]]\nid='variance'\nkind='prose_sentence_length_variance'\nwindow_size=3\nmin_stddev_words=2\n").unwrap();
    for (format, content, status) in [
        (
            "markdown",
            "One two. Three four. Five six.\n\n- List one. List two. List three.\n\nSeven eight. Nine ten. Eleven twelve.\n",
            "failed",
        ),
        (
            "markdown",
            "One two. Three four. Five six.\n\n- \n\nSeven eight. Nine ten. Eleven twelve.\n",
            "not_checked",
        ),
        ("text", "One two. Three four. Five six.", "not_checked"),
    ] {
        let article = dir.path().join("article");
        fs::write(&article, content).unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_aexeo-cli"))
            .args([
                "content",
                article.to_str().unwrap(),
                "--input-format",
                format,
                "--preset",
                "custom",
                "--preset-source",
                &format!("custom={}", preset.display()),
                "--format",
                "json",
            ])
            .output()
            .unwrap();
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(report["gates"][0]["status"], status, "{format}: {content}");
        if status == "failed" {
            assert_eq!(
                report["gates"][0]["measurements"]["list_paragraphs_excluded"],
                1
            );
            assert_eq!(report["gates"][0]["measurements"]["windows_checked"], 2);
            assert_eq!(report["source_locations"][0]["line"], 1);
            assert_eq!(report["source_locations"][1]["line"], 5);
        } else {
            assert!(
                report["gates"][0]["findings"]
                    .as_array()
                    .unwrap()
                    .is_empty()
            );
        }
    }
}

#[test]
fn prose_variance_starter_is_available_to_cli() {
    let dir = tempfile::tempdir().unwrap();
    let article = dir.path().join("article.md");
    fs::write(&article, "One two. Three four. Five six. Seven eight. Nine ten. Eleven twelve.\n\n- One. Two. Three.\n").unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_aexeo-cli"))
        .args([
            "content",
            article.to_str().unwrap(),
            "--input-format",
            "markdown",
            "--preset",
            "prose-variance-review",
            "--format",
            "json",
        ])
        .output()
        .unwrap();
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["gates"][0]["gate_id"], "editorial.sentence_variance");
    assert_eq!(report["gates"][0]["status"], "failed");
    assert_eq!(
        report["gates"][0]["measurements"]["list_paragraphs_excluded"],
        1
    );
}

#[test]
fn shared_list_cases_match_markdown_html_and_wasm() {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/cross-adapter-lists.json")).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let preset = dir.path().join("preset.toml");
    let article = dir.path().join("article");
    fs::write(&preset, fixture["preset"].as_str().unwrap()).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        for format in ["markdown", "html"] {
            fs::write(&article, case[format].as_str().unwrap()).unwrap();
            let output = Command::new(env!("CARGO_BIN_EXE_aexeo-cli"))
                .args([
                    "content",
                    article.to_str().unwrap(),
                    "--input-format",
                    format,
                    "--preset",
                    "lists",
                    "--preset-source",
                    &format!("lists={}", preset.display()),
                    "--format",
                    "json",
                ])
                .output()
                .unwrap();
            assert_eq!(
                output.status.code(),
                Some(0),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
            assert_eq!(
                report["gates"][0]["status"], case["expected"],
                "{}: {format}",
                case["name"]
            );
            assert_eq!(
                report["gates"][0]["findings"].as_array().unwrap().len(),
                case["finding_count"].as_u64().unwrap() as usize,
                "{}: {format}",
                case["name"]
            );
            let positions: Vec<_> = report["source_locations"]
                .as_array()
                .unwrap()
                .iter()
                .map(|location| serde_json::json!([location["line"], location["column"]]))
                .collect();
            assert_eq!(
                serde_json::json!(positions),
                case[format!("{format}_positions")],
                "{}: {format}",
                case["name"]
            );
            assert_eq!(report["source_mapping"]["mapped"], case["finding_count"]);
            assert_eq!(report["source_mapping"]["unmapped"], 0);
        }
    }
}

#[test]
fn combined_list_and_destination_checks_keep_locations_and_withhold_opaque_html() {
    let dir = tempfile::tempdir().unwrap();
    let preset = dir.path().join("preset.toml");
    fs::write(&preset, "version=1\nname='combined'\n[[gates]]\nid='lists'\nkind='list_item_count'\nflagged_counts=[3]\n[[gates]]\nid='links'\nkind='link_destinations'\nallowed_schemes=['https']\n").unwrap();
    let article = dir.path().join("article.md");
    for (source, expected) in [
        ("- [one](http://example.org)\n- two\n- three\n", "failed"),
        ("<div>unobserved</div>\n", "not_checked"),
    ] {
        fs::write(&article, source).unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_aexeo-cli"))
            .args([
                "content",
                article.to_str().unwrap(),
                "--input-format",
                "markdown",
                "--preset",
                "combined",
                "--preset-source",
                &format!("combined={}", preset.display()),
                "--format",
                "json",
                "--telemetry",
            ])
            .output()
            .unwrap();
        assert_eq!(
            output.status.code(),
            Some(if expected == "failed" { 1 } else { 2 }),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(report["gates"][0]["status"], expected);
        assert_eq!(report["gates"][1]["status"], expected);
        if expected == "failed" {
            assert_eq!(report["source_locations"][0]["line"], 1);
            assert_eq!(report["source_locations"][1]["line"], 1);
        }
        assert!(!String::from_utf8_lossy(&output.stderr).contains(source));
    }
}

#[test]
fn rhythm_excludes_observed_markdown_lists_and_withholds_unknown_structure() {
    let dir = tempfile::tempdir().unwrap();
    let preset = dir.path().join("preset.toml");
    fs::write(&preset, "version=1\nname='rhythm'\n[[gates]]\nid='rhythm'\nkind='similar_sentence_lengths'\nrun_length=2\ntolerance_words=0\nexclude_list_paragraphs=true\n").unwrap();
    for (format, content, status) in [
        (
            "markdown",
            "One two. Three four.\n\n- List one. List two.\n\nSeven eight. Nine ten.\n",
            "failed",
        ),
        (
            "markdown",
            "One two. Three four.\n\n- \n\nSeven eight. Nine ten.\n",
            "not_checked",
        ),
        ("text", "One two. Three four.", "not_checked"),
    ] {
        let article = dir.path().join("article");
        fs::write(&article, content).unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_aexeo-cli"))
            .args([
                "content",
                article.to_str().unwrap(),
                "--input-format",
                format,
                "--preset",
                "custom",
                "--preset-source",
                &format!("custom={}", preset.display()),
                "--format",
                "json",
                "--telemetry",
            ])
            .output()
            .unwrap();
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(report["gates"][0]["status"], status, "{format}: {content}");
        assert_eq!(
            report["gates"][0]["required_capability"],
            "classified_paragraphs"
        );
        if status == "failed" {
            assert_eq!(
                report["gates"][0]["measurements"]["list_paragraphs_excluded"],
                1
            );
            assert_eq!(report["gates"][0]["measurements"]["windows_assessed"], 2);
            assert_eq!(report["source_locations"][0]["line"], 1);
            assert_eq!(report["source_locations"][1]["line"], 5);
        } else {
            assert!(
                report["gates"][0]["findings"]
                    .as_array()
                    .unwrap()
                    .is_empty()
            );
        }
        let telemetry: serde_json::Value = serde_json::from_slice(&output.stderr).unwrap();
        if status == "failed" {
            assert_eq!(telemetry["prose_rhythm"]["measured_gates"], 1);
            assert_eq!(telemetry["prose_rhythm"]["list_paragraphs_excluded"], 1);
            assert_eq!(telemetry["prose_rhythm"]["windows_assessed"], 2);
        } else {
            assert!(telemetry.get("prose_rhythm").is_none());
        }
        assert!(!String::from_utf8_lossy(&output.stderr).contains("Seven eight"));
    }
}

#[test]
fn prose_rhythm_starters_are_discoverable_and_run_on_markdown_and_html() {
    let output = Command::new(env!("CARGO_BIN_EXE_aexeo-cli"))
        .args(["content", "--list-presets", "--format", "json"])
        .output()
        .unwrap();
    assert!(output.status.success());
    let names: Vec<String> = serde_json::from_slice(&output.stdout).unwrap();
    let starters = [
        "prose-rhythm-review",
        "prose-asymmetry-review",
        "prose-medium-sentence-pairs-review",
        "prose-opening-window-review",
    ];
    for name in starters {
        assert!(names.iter().any(|item| item == name), "{name}");
    }
    let dir = tempfile::tempdir().unwrap();
    let article = dir.path().join("article");
    let sentence =
        "One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen.";
    let prose = std::iter::repeat_n(sentence, 4)
        .collect::<Vec<_>>()
        .join(" ");
    for (format, content) in [
        ("markdown", format!("{prose}\n\n- {prose}\n")),
        (
            "html",
            format!("<p>{prose}</p><ul><li><p>{prose}</p></li></ul>"),
        ),
        ("text", prose.clone()),
    ] {
        fs::write(&article, content).unwrap();
        for name in starters {
            let output = Command::new(env!("CARGO_BIN_EXE_aexeo-cli"))
                .args([
                    "content",
                    article.to_str().unwrap(),
                    "--input-format",
                    format,
                    "--preset",
                    name,
                    "--format",
                    "json",
                    "--telemetry",
                ])
                .output()
                .unwrap();
            let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
            let gate = &report["gates"][0];
            assert_eq!(gate["required_capability"], "classified_paragraphs");
            if format == "text" {
                assert_eq!(gate["status"], "not_checked", "{name}");
                assert!(gate["findings"].as_array().unwrap().is_empty());
            } else {
                assert_eq!(gate["status"], "failed", "{name}: {format}");
                assert_eq!(gate["measurements"]["list_paragraphs_excluded"], 1);
                assert!(!gate["findings"].as_array().unwrap().is_empty());
                let event: serde_json::Value = serde_json::from_slice(&output.stderr).unwrap();
                assert_eq!(event["prose_rhythm"]["measured_gates"], 1);
                assert!(!String::from_utf8_lossy(&output.stderr).contains(sentence));
            }
        }
    }
}

#[test]
fn mixed_html_list_text_withholds_prose_gates() {
    let dir = tempfile::tempdir().unwrap();
    let preset = dir.path().join("preset.toml");
    fs::write(&preset, "version=1\nname='prose'\n[[gates]]\nid='opening'\nkind='sentence_opening_window'\nopening_words=1\nwindow_size=2\nmax_occurrences=1\nexclude_list_paragraphs=true\nblocking=false\n[[gates]]\nid='rhythm'\nkind='similar_sentence_lengths'\nrun_length=2\ntolerance_words=0\nexclude_list_paragraphs=true\nblocking=false\n[[gates]]\nid='variance'\nkind='prose_sentence_length_variance'\nwindow_size=2\nmin_stddev_words=2\nblocking=false\n").unwrap();
    let article = dir.path().join("article.html");
    for (content, unavailable) in [
        (
            "<p>Alpha starts. Alpha continues.</p><ul><li><p>Listed text.</p></li></ul><p>Omega ends. Omega rests.</p>",
            false,
        ),
        (
            "<p>Alpha starts. Alpha continues.</p><ul><li>Direct text.<p>Listed text.</p></li></ul><p>Omega ends. Omega rests.</p>",
            true,
        ),
        (
            "<p>Alpha starts. Alpha continues.</p><ul><li>Direct text.<ul><li><p>Nested text.</p></li></ul></li></ul><p>Omega ends. Omega rests.</p>",
            true,
        ),
    ] {
        fs::write(&article, content).unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_aexeo-cli"))
            .args([
                "content",
                article.to_str().unwrap(),
                "--input-format",
                "html",
                "--preset",
                "custom",
                "--preset-source",
                &format!("custom={}", preset.display()),
                "--format",
                "json",
                "--telemetry",
            ])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "status={:?} stdout={} stderr={}",
            output.status.code(),
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        for gate in report["gates"].as_array().unwrap() {
            if unavailable {
                assert_eq!(gate["status"], "not_checked", "{}", gate["gate_id"]);
                assert!(gate["findings"].as_array().unwrap().is_empty());
            } else {
                assert_ne!(gate["status"], "not_checked", "{}", gate["gate_id"]);
            }
        }
        assert!(!String::from_utf8_lossy(&output.stderr).contains("Direct text"));
    }
}
