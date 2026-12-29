use aexeo_contracts::{Finding, FindingScope};
use std::borrow::Cow;
use std::fs;
use std::path::Path;

use crate::config::Config;
use crate::site::{Site, route_from_urlish};

fn sitemap_input_finding(sitemap: &Path, rule_id: &str, message: String) -> Finding {
    Finding {
        rule_id: rule_id.to_string(),
        message,
        path: sitemap.to_string_lossy().into_owned(),
        line: 1,
        column: 1,
        severity: "error".to_string(),
        suggestion: None,
        scope: FindingScope::Sitewide,
        subject: None,
    }
}

fn sitemap_error_finding(sitemap: &Path, raw: Option<&str>, error: &str) -> Finding {
    let normalized = raw.map(|text| text.trim().to_ascii_lowercase());
    let (rule, message) = match normalized.as_deref() {
        Some("") => ("MAP005", "sitemap.xml exists but is empty".to_string()),
        Some(text) if text.contains("<html") || text.contains("<!doctype html") => (
            "MAP006",
            "sitemap.xml returned HTML instead of sitemap XML".to_string(),
        ),
        Some(text) if !text.contains("<urlset") && !text.contains("<sitemapindex") => (
            "MAP007",
            "sitemap.xml exists but is not recognizable sitemap XML".to_string(),
        ),
        _ => ("MAP002", format!("invalid sitemap.xml: {error}")),
    };
    sitemap_input_finding(sitemap, rule, message)
}

fn read_sitemap_text<'a>(site: &'a Site, sitemap: &Path) -> std::io::Result<Option<Cow<'a, str>>> {
    if let Some(text) = site.sitemap_text.as_deref() {
        return Ok(Some(Cow::Borrowed(text)));
    }
    Ok(crate::error::missing_as_none(fs::read_to_string(sitemap))?.map(Cow::Owned))
}

fn is_sitemap_index(text: &str) -> bool {
    text.to_ascii_lowercase().contains("<sitemapindex")
}

fn read_tag_values(text: &str, tag: &str) -> Vec<String> {
    let mut values = Vec::new();
    let start_tag = format!("<{tag}>");
    let end_tag = format!("</{tag}>");
    let mut offset = 0;
    while let Some(start_rel) = text[offset..].find(&start_tag) {
        let start = offset + start_rel + start_tag.len();
        let Some(end_rel) = text[start..].find(&end_tag) else {
            break;
        };
        let end = start + end_rel;
        values.push(text[start..end].trim().to_string());
        offset = end + end_tag.len();
    }
    values
}

fn looks_like_iso_lastmod(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.len() < 10 {
        return false;
    }
    // `trimmed` comes from a hand-authored <lastmod>, so byte 10 is not
    // guaranteed to be a char boundary. `get(..10)` yields None instead of
    // panicking when a multi-byte character straddles it.
    let Some(date) = trimmed.get(..10) else {
        return false;
    };
    let date_ok = date.chars().enumerate().all(|(index, ch)| match index {
        4 | 7 => ch == '-',
        _ => ch.is_ascii_digit(),
    });
    if !date_ok {
        return false;
    }
    if trimmed.len() == 10 {
        return true;
    }
    trimmed.as_bytes().get(10).is_some_and(|byte| *byte == b'T')
}

pub fn run_sitemap_rules(site: &Site, _config: &Config) -> Vec<Finding> {
    let sitemap = site.root.join("sitemap.xml");
    let text = match read_sitemap_text(site, &sitemap) {
        Ok(text) => text,
        Err(error) => {
            return vec![sitemap_input_finding(
                &sitemap,
                "MAP002",
                format!("cannot read sitemap.xml: {error}"),
            )];
        }
    };
    let sitemap_text = text.as_deref();
    let sitemap_is_index = sitemap_text.is_some_and(is_sitemap_index);
    if let Some(error) = site.sitemap_error.as_deref() {
        if sitemap_is_index && !site.sitemap_routes.is_empty() {
            return Vec::new();
        }
        return vec![sitemap_error_finding(&sitemap, sitemap_text, error)];
    }
    if site.sitemap_routes.is_empty() {
        if sitemap_is_index {
            return Vec::new();
        }
        let (rule, message) = if sitemap_text.is_some() {
            ("MAP003", "sitemap set contains no URLs")
        } else {
            ("MAP001", "missing sitemap.xml")
        };
        return vec![sitemap_input_finding(&sitemap, rule, message.to_string())];
    }

    let mut findings = Vec::new();
    for page in site.route_pages() {
        if page.relative_path == "404.html" {
            continue;
        }
        if let Some(canonical) = page.canonical.as_deref()
            && let Some(route) = route_from_urlish(canonical)
            && !site.sitemap_routes.contains(&route)
        {
            findings.push(Finding {
                rule_id: "MAP004".to_string(),
                message: format!("canonical missing from sitemap: {}", canonical),
                path: page.path.to_string_lossy().into_owned(),
                line: 1,
                column: 1,
                severity: "error".to_string(),
                suggestion: None,
                scope: FindingScope::Page,
                subject: None,
            });
        }
    }
    if let Some(text) = sitemap_text.filter(|text| !text.is_empty()) {
        let lastmods = read_tag_values(text, "lastmod");
        if lastmods.is_empty() {
            findings.push(Finding {
                rule_id: "MAP008".to_string(),
                message: "sitemap.xml does not expose <lastmod> values".to_string(),
                path: sitemap.to_string_lossy().into_owned(),
                line: 1,
                column: 1,
                severity: "warning".to_string(),
                suggestion: Some(
                    "include <lastmod> values so crawlers can prioritize freshness-aware recrawls"
                        .to_string(),
                ),
                scope: FindingScope::Sitewide,
                subject: None,
            });
        } else {
            let invalid_lastmods = lastmods
                .iter()
                .filter(|value| !looks_like_iso_lastmod(value))
                .take(3)
                .cloned()
                .collect::<Vec<_>>();
            if !invalid_lastmods.is_empty() {
                findings.push(Finding {
                    rule_id: "MAP009".to_string(),
                    message: format!(
                        "sitemap.xml contains invalid <lastmod> values: {}",
                        invalid_lastmods.join(", ")
                    ),
                    path: sitemap.to_string_lossy().into_owned(),
                    line: 1,
                    column: 1,
                    severity: "warning".to_string(),
                    suggestion: Some(
                        "use ISO-8601 date or datetime values in <lastmod> entries".to_string(),
                    ),
                    scope: FindingScope::Sitewide,
                    subject: None,
                });
            }
        }
    }
    findings
}

#[cfg(test)]
mod tests {
    use super::run_sitemap_rules;
    use crate::config::Config;
    use crate::site::load_site;
    use std::fs;

    fn write(path: &std::path::Path, text: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, text).unwrap();
    }

    #[test]
    fn sitemap_errors_use_the_same_snapshot_as_the_parser() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(&root.join("index.html"), "<h1>Home</h1>");
        let path = root.join("sitemap.xml");
        write(&path, "<html>Not found</html>");
        let site = load_site(root).unwrap();
        fs::remove_file(path).unwrap();
        let findings = run_sitemap_rules(&site, &Config::default());
        assert_eq!(findings[0].rule_id, "MAP006");
    }

    #[test]
    fn sitemap_fallback_distinguishes_absence_from_an_io_error() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(&root.join("index.html"), "<h1>Home</h1>");
        let site = load_site(root).unwrap();
        let rules = || run_sitemap_rules(&site, &Config::default());
        assert_eq!(rules()[0].rule_id, "MAP001");
        fs::create_dir(root.join("sitemap.xml")).unwrap();
        assert_eq!(rules()[0].rule_id, "MAP002");
    }

    #[test]
    fn flags_missing_canonical_entry() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        write(
            &root.join("index.html"),
            "<html><head><title>x</title><meta name=\"description\" content=\"y\"><link rel=\"canonical\" href=\"https://example.com/\"></head><body><h1>x</h1></body></html>",
        );
        write(
            &root.join("about.html"),
            "<html><head><title>x</title><meta name=\"description\" content=\"y\"><link rel=\"canonical\" href=\"https://example.com/about\"></head><body><h1>x</h1></body></html>",
        );
        write(
            &root.join("sitemap.xml"),
            "<urlset><url><loc>https://example.com/</loc></url></urlset>",
        );
        let findings = run_sitemap_rules(&load_site(root).unwrap(), &Config::default());
        assert!(findings.iter().any(|finding| finding.rule_id == "MAP004"));
    }

    #[test]
    fn distinguishes_html_sitemap_responses() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        write(
            &root.join("index.html"),
            "<html><head><title>x</title><meta name=\"description\" content=\"y\"><link rel=\"canonical\" href=\"https://example.com/\"></head><body><h1>x</h1></body></html>",
        );
        write(
            &root.join("sitemap.xml"),
            "<html><body>404 not found</body></html>",
        );
        let findings = run_sitemap_rules(&load_site(root).unwrap(), &Config::default());
        assert!(findings.iter().any(|finding| finding.rule_id == "MAP006"));
    }

    #[test]
    fn flags_missing_lastmod_values() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        write(
            &root.join("index.html"),
            "<html><head><title>x</title><meta name=\"description\" content=\"y\"><link rel=\"canonical\" href=\"https://example.com/\"></head><body><h1>x</h1></body></html>",
        );
        write(
            &root.join("sitemap.xml"),
            "<urlset><url><loc>https://example.com/</loc></url></urlset>",
        );
        let findings = run_sitemap_rules(&load_site(root).unwrap(), &Config::default());
        assert!(findings.iter().any(|finding| finding.rule_id == "MAP008"));
    }

    #[test]
    fn flags_invalid_lastmod_values() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        write(
            &root.join("index.html"),
            "<html><head><title>x</title><meta name=\"description\" content=\"y\"><link rel=\"canonical\" href=\"https://example.com/\"></head><body><h1>x</h1></body></html>",
        );
        write(
            &root.join("sitemap.xml"),
            "<urlset><url><loc>https://example.com/</loc><lastmod>yesterday</lastmod></url></urlset>",
        );
        let findings = run_sitemap_rules(&load_site(root).unwrap(), &Config::default());
        assert!(findings.iter().any(|finding| finding.rule_id == "MAP009"));
    }

    #[test]
    fn accepts_sitemap_indexes_without_empty_sitemap_findings() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        write(
            &root.join("index.html"),
            "<html><head><title>x</title><meta name=\"description\" content=\"y\"><link rel=\"canonical\" href=\"https://example.com/\"></head><body><h1>x</h1></body></html>",
        );
        write(
            &root.join("nested-sitemap.xml"),
            "<urlset><url><loc>https://example.com/</loc></url></urlset>",
        );
        write(
            &root.join("sitemap.xml"),
            "<sitemapindex><sitemap><loc>https://example.com/nested-sitemap.xml</loc></sitemap></sitemapindex>",
        );
        let findings = run_sitemap_rules(&load_site(root).unwrap(), &Config::default());
        assert!(!findings.iter().any(|finding| finding.rule_id == "MAP005"));
        assert!(!findings.iter().any(|finding| finding.rule_id == "MAP003"));
    }

    /// Regression: `looks_like_iso_lastmod` sliced the first 10 bytes of a
    /// hand-authored `<lastmod>`. A multi-byte character inside those 10
    /// bytes aborted the audit with "byte index 10 is not a char boundary".
    #[test]
    fn non_ascii_lastmod_is_reported_as_invalid_instead_of_panicking() {
        // 9 ASCII bytes ("2026-01-0") then a 2-byte 'é' at 9..11, so byte 10
        // lands inside the character.
        let value = "2026-01-0é";
        assert!(
            !value.is_char_boundary(10),
            "fixture must straddle the budget"
        );
        assert!(!super::looks_like_iso_lastmod(value));

        // A valid ISO timestamp is still accepted.
        assert!(super::looks_like_iso_lastmod("2026-01-30"));
    }

    /// The same hazard through the public rule entry point.
    #[test]
    fn non_ascii_lastmod_in_sitemap_does_not_panic() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        write(
            &root.join("index.html"),
            "<html><head><title>x</title><meta name=\"description\" content=\"y\"><link rel=\"canonical\" href=\"https://example.com/\"></head><body><h1>x</h1></body></html>",
        );
        write(
            &root.join("sitemap.xml"),
            r#"<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://example.com/</loc><lastmod>2026-01-é</lastmod></url>
</urlset>"#,
        );

        let site = load_site(root).unwrap();
        let findings = run_sitemap_rules(&site, &Config::default());
        assert!(
            findings.iter().any(|f| f.rule_id == "MAP009"),
            "expected the invalid lastmod to be reported, got {:?}",
            findings.iter().map(|f| &f.rule_id).collect::<Vec<_>>()
        );
    }
}
