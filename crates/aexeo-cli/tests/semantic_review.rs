use std::{fs, path::PathBuf, process::Command};

#[test]
fn supplied_semantic_judgments_are_bound_to_both_drafts() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let adapter = root.join("adapters/semantic/review.py");
    let preset = root.join("adapters/semantic/example.toml");
    let parameters = root.join("adapters/semantic/example-parameters.json");
    let dir = tempfile::tempdir().unwrap();
    let draft = dir.path().join("draft.txt");
    let prior = dir.path().join("prior.txt");
    let input = dir.path().join("input.json");
    let evidence = dir.path().join("observations.json");
    let result = dir.path().join("results.json");
    fs::write(&draft, "Protect the team.").unwrap();
    fs::write(&prior, "Provide security to the team.").unwrap();
    let source = format!("review={}", preset.display());
    let prior_source = format!("prior={}", prior.display());
    let base = [
        "content",
        draft.to_str().unwrap(),
        "--preset",
        "review",
        "--preset-source",
        &source,
        "--evidence-source",
        &prior_source,
    ];
    let export = Command::new(env!("CARGO_BIN_EXE_aexeo-cli"))
        .args(base)
        .arg("--export-adapter-input")
        .output()
        .unwrap();
    assert!(
        export.status.success(),
        "{}",
        String::from_utf8_lossy(&export.stderr)
    );
    fs::write(&input, &export.stdout).unwrap();
    let script = r#"import hashlib,json,sys
x=json.load(open(sys.argv[1],encoding='utf-8'))
h=lambda s:hashlib.sha256(s.encode('utf-8')).hexdigest()
y={'schema':'aexeo.semantic-review/v1','candidate_sha256':h(x['text']),'locale':'en','judgments':[{'rule':'fidelity','outcome':'pass','prior_sha256':h(x['evidence_sources']['prior'])},{'rule':'abstract','outcome':'fail','offset':0}]}
open(sys.argv[2],'w',encoding='utf-8').write(json.dumps(y))
"#;
    let made = Command::new("python3")
        .args(["-c", script])
        .arg(&input)
        .arg(&evidence)
        .output()
        .unwrap();
    assert!(
        made.status.success(),
        "{}",
        String::from_utf8_lossy(&made.stderr)
    );
    let observed = Command::new("python3")
        .arg(adapter)
        .arg(&input)
        .arg(parameters)
        .arg(&evidence)
        .args(["--text-complete", "--prior-complete"])
        .output()
        .unwrap();
    assert!(
        observed.status.success(),
        "{}",
        String::from_utf8_lossy(&observed.stderr)
    );
    fs::write(&result, &observed.stdout).unwrap();
    let run = || {
        Command::new(env!("CARGO_BIN_EXE_aexeo-cli"))
            .args(base)
            .args([
                "--extension-results",
                result.to_str().unwrap(),
                "--format",
                "json",
            ])
            .output()
            .unwrap()
    };
    let output = run();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let gate = |id: &str| {
        report["gates"]
            .as_array()
            .unwrap()
            .iter()
            .find(|g| g["gate_id"] == id)
            .unwrap()["status"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    assert_eq!(gate("semantic.fidelity"), "passed");
    assert_eq!(gate("semantic.abstract"), "failed");
    assert_eq!(gate("semantic.idiom"), "not_checked");
    let report_file = dir.path().join("report.json");
    let auditor = root.join("adapters/semantic/audit.py");
    fs::write(&report_file, &output.stdout).unwrap();
    let check = || {
        Command::new("python3")
            .env("PYTHONDONTWRITEBYTECODE", "1")
            .arg(&auditor)
            .arg(&report_file)
            .args(["--require", "semantic.fidelity"])
            .output()
            .unwrap()
    };
    assert_eq!(check().status.code(), Some(0));
    fs::write(&prior, "A different earlier draft.").unwrap();
    let stale = run();
    assert!(stale.status.success());
    let report: serde_json::Value = serde_json::from_slice(&stale.stdout).unwrap();
    let semantic = report["gates"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["gate_id"] == "semantic.fidelity")
        .unwrap();
    assert_eq!(semantic["status"], "not_checked");
    fs::write(&report_file, &stale.stdout).unwrap();
    assert_eq!(check().status.code(), Some(2));
}

#[test]
fn semantic_adapter_contract_tests() {
    let adapter = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../adapters/semantic");
    let output = Command::new("python3")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .args(["-m", "unittest", "discover", "-s"])
        .arg(adapter)
        .arg("-v")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        String::from_utf8_lossy(&output.stderr)
            .contains("test_french_example_parameters_match_and_are_locale_bound")
    );
}
