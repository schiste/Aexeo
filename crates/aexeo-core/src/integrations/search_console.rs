//! Search Console CSV export: flattens an audit artifact into the
//! column/row shape the Search Console API expects.

use anyhow::Result;
use csv::Writer;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use super::normalize_audit_path_to_route;
use crate::adapter::resolve_static_site_root;
use crate::config::load_config;
use crate::reporting::{is_reports_dir, rule_group_name};
use crate::site::capture_route_for_relative_path;
use crate::verification::load_audit_artifact;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SearchConsoleExportRow {
    pub route: String,
    pub url: Option<String>,
    pub findings: usize,
    pub errors: usize,
    pub warnings: usize,
    pub heuristic: usize,
    pub rule_groups: Vec<String>,
    pub rule_ids: Vec<String>,
}

pub fn export_search_console_rows(
    audit_path: &Path,
    site_url: Option<&str>,
) -> Result<Vec<SearchConsoleExportRow>> {
    let artifact = load_audit_artifact(audit_path)?;
    let site_root = publish_site_root(audit_path, &artifact.command);
    // A changed adapter or source_dir may point at a different output tree.
    // Refuse to publish a stale local prefix as a URL or drop those findings.
    if let Some(root) = site_root.as_deref()
        && artifact.findings.iter().any(|finding| {
            let path = Path::new(&finding.path);
            path.is_absolute() && path.file_name().is_some() && !path.starts_with(root)
        })
    {
        crate::user_bail!(
            "publish-hook findings are outside the configured site root. Re-run publish-hook with the current configuration before exporting"
        );
    }
    Ok(project_search_console_rows(
        &artifact,
        site_url,
        site_root.as_deref(),
    ))
}

/// Only an in-project publish-hook report has a known local base. Export
/// falls back to the project root if the build configuration is unavailable.
fn publish_site_root(audit_path: &Path, command: &str) -> Option<PathBuf> {
    if command != "publish-hook" {
        return None;
    }
    let reports = audit_path.parent().filter(|dir| is_reports_dir(dir))?;
    let reports = reports.canonicalize().ok()?;
    let project = reports.parent()?;
    Some(
        load_config(project, None)
            .and_then(|config| resolve_static_site_root(project, &config))
            .unwrap_or_else(|_| project.to_path_buf()),
    )
}

fn finding_route(path: &str, site_root: Option<&Path>) -> Option<String> {
    if let Some(root) = site_root
        && let Ok(relative) = Path::new(path).strip_prefix(root)
    {
        let local = relative.to_string_lossy().replace('\\', "/");
        if local.ends_with(".html") {
            // A real directory named "crawl" belongs to the static route.
            return Some(capture_route_for_relative_path(&local));
        }
        return normalize_audit_path_to_route(&local);
    }
    normalize_audit_path_to_route(path)
}

pub(super) fn project_search_console_rows(
    artifact: &aexeo_contracts::AuditArtifact,
    site_url: Option<&str>,
    site_root: Option<&Path>,
) -> Vec<SearchConsoleExportRow> {
    let mut rows = BTreeMap::<String, SearchConsoleExportRow>::new();
    for finding in &artifact.findings {
        let Some(route) = finding_route(&finding.path, site_root) else {
            continue;
        };
        let row = rows
            .entry(route.clone())
            .or_insert_with(|| SearchConsoleExportRow {
                route: route.clone(),
                url: site_url.map(|base| {
                    if route.is_empty() {
                        format!("{}/", base.trim_end_matches('/'))
                    } else {
                        format!("{}/{}", base.trim_end_matches('/'), route)
                    }
                }),
                findings: 0,
                errors: 0,
                warnings: 0,
                heuristic: 0,
                rule_groups: Vec::new(),
                rule_ids: Vec::new(),
            });
        row.findings += 1;
        if finding.is_error() {
            row.errors += 1;
        } else {
            row.warnings += 1;
        }
        if finding.rule_id.starts_with("GEO") {
            row.heuristic += 1;
        }
        let group = rule_group_name(&finding.rule_id).to_string();
        if !row.rule_groups.contains(&group) {
            row.rule_groups.push(group);
        }
        if !row.rule_ids.contains(&finding.rule_id) {
            row.rule_ids.push(finding.rule_id.clone());
        }
    }
    let mut rows = rows.into_values().collect::<Vec<_>>();
    rows.sort_by(|left, right| left.route.cmp(&right.route));
    rows
}

pub(super) fn render_search_console_rows_csv(rows: &[SearchConsoleExportRow]) -> Result<String> {
    let mut writer = Writer::from_writer(Vec::new());
    writer.write_record([
        "route",
        "url",
        "findings",
        "errors",
        "warnings",
        "heuristic",
        "rule_groups",
        "rule_ids",
    ])?;
    for row in rows {
        writer.write_record([
            row.route.as_str(),
            row.url.as_deref().unwrap_or(""),
            &row.findings.to_string(),
            &row.errors.to_string(),
            &row.warnings.to_string(),
            &row.heuristic.to_string(),
            &row.rule_groups.join("|"),
            &row.rule_ids.join("|"),
        ])?;
    }
    Ok(String::from_utf8(writer.into_inner()?)?)
}

#[cfg(test)]
mod tests {

    use super::*;
    use std::fs;

    #[test]
    fn local_output_and_crawl_paths_keep_their_distinct_meanings() {
        let root = Path::new("workspace").join("output");
        for (page, route) in [
            ("index.html", ""),
            ("docs/index.html", "docs"),
            ("docs/intro.html", "docs/intro"),
            ("crawl/example.html", "crawl/example"),
            ("robots.txt", ""),
        ] {
            let path = root.join(page);
            assert_eq!(
                finding_route(&path.to_string_lossy(), Some(&root)).as_deref(),
                Some(route)
            );
        }
        for path in ["crawl/about/index.html", "./crawl/about.html", "about.html"] {
            assert_eq!(finding_route(path, Some(&root)).as_deref(), Some("about"));
        }
        assert_eq!(
            finding_route("workspace/output-v2/page.html", Some(&root)).as_deref(),
            Some("workspace/output-v2/page")
        );
        assert_eq!(
            finding_route("workspace/output/page.html", None).as_deref(),
            Some("workspace/output/page")
        );
    }

    #[test]
    fn export_only_infers_a_project_for_in_place_publish_reports() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let reports = root.join(".aexeo-reports");
        fs::create_dir(&reports).unwrap();
        let path = reports.join("audit.json");
        fs::write(root.join("aexeo.toml"), "invalid").unwrap();
        assert_eq!(
            publish_site_root(&path, "publish-hook").as_deref(),
            Some(root.as_path())
        );
        assert_eq!(publish_site_root(&path, "crawl"), None);
        assert_eq!(
            publish_site_root(&root.join("audit.json"), "publish-hook"),
            None
        );
    }

    #[test]
    fn exports_search_console_rows_from_audit() {
        let temp_dir = tempfile::tempdir().unwrap();
        let audit_path = temp_dir.path().join("audit.json");
        fs::write(
            &audit_path,
            r#"{"version":2,"command":"check","status":"complete","generated_at":0,"summary":{"total":1,"errors":1,"warnings":0,"actionable":1,"heuristic":0},"findings":[{"rule_id":"SEO001","message":"missing <title>","path":"crawl/about/index.html","line":1,"column":1,"severity":"error","scope":"page"}]}"#,
        )
        .unwrap();
        let rows = export_search_console_rows(&audit_path, Some("https://example.com")).unwrap();
        assert_eq!(rows[0].route, "about");
        assert_eq!(rows[0].errors, 1);

        // A second publication can replace latest after this run wrote it.
        let first = load_audit_artifact(&audit_path).unwrap();
        let other = fs::read_to_string(&audit_path)
            .unwrap()
            .replace("about", "contact");
        fs::write(&audit_path, other).unwrap();
        assert_eq!(
            export_search_console_rows(&audit_path, None).unwrap()[0].route,
            "contact"
        );
        assert_eq!(
            project_search_console_rows(&first, Some("https://example.com"), None),
            rows
        );
    }
}
