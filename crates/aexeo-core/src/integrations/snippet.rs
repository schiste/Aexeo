//! Snippet-control inspection: reports which directives a rendered page
//! actually carries and whether anything clamps AI summarisation.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use crate::config::{Config, load_config};
use crate::link_graph::redact_url;
use crate::site::{Page, Site, build_page_from_source, load_site, route_from_urlish};
use reqwest::blocking::Client;

const SNIPPET_FETCH_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SnippetInspection {
    pub target: String,
    pub route: String,
    pub canonical: Option<String>,
    pub meta_robots: Option<String>,
    pub x_robots_tag: Option<String>,
    pub directives: Vec<String>,
    pub data_nosnippet_blocks: usize,
    pub snippet_blocked: bool,
    pub restrictive_max_snippet: Option<String>,
    pub observations: Vec<String>,
}

fn inspection_from_page(target: &str, page: &Page) -> SnippetInspection {
    let controls = page.snippet_controls();
    let restrictive = controls.restrictive_max_snippet().map(str::to_owned);
    let data_nosnippet_blocks = controls.data_nosnippet_blocks;
    let nosnippet = controls.nosnippet();
    let snippet_blocked = nosnippet || restrictive.is_some();
    let mut observations = Vec::new();
    if nosnippet {
        observations.push("snippet reuse is explicitly blocked by nosnippet".to_string());
    }
    if let Some(value) = &restrictive {
        observations.push(format!("snippet length is restricted by {}", value));
    }
    if data_nosnippet_blocks > 0 {
        observations.push(format!(
            "{} block(s) opt out of snippet extraction via data-nosnippet",
            data_nosnippet_blocks
        ));
    }
    SnippetInspection {
        target: target.to_string(),
        route: page.route.clone(),
        canonical: page.canonical.clone(),
        meta_robots: page.metadata("robots").map(str::to_string),
        x_robots_tag: page.response_headers.get("x-robots-tag").cloned(),
        directives: controls.directives.into_iter().collect(),
        data_nosnippet_blocks,
        snippet_blocked,
        restrictive_max_snippet: restrictive,
        observations,
    }
}

pub fn inspect_snippet_controls_site(site: &Site, route: &str) -> Result<SnippetInspection> {
    let page = site
        .page(route)
        .ok_or_else(|| anyhow::anyhow!("route '{}' was not found in the loaded site", route))?;
    Ok(inspection_from_page(route, page))
}

pub fn inspect_snippet_controls_path(
    root: &Path,
    explicit_config_path: Option<&Path>,
    route: &str,
) -> Result<SnippetInspection> {
    let config = load_config(root, explicit_config_path)?;
    inspect_snippet_controls_with_config(root, &config, route)
}

pub fn inspect_snippet_controls_with_config(
    root: &Path,
    config: &Config,
    route: &str,
) -> Result<SnippetInspection> {
    let site_root = crate::adapter::resolve_static_site_root(root, config)?;
    let site = load_site(&site_root)?;
    inspect_snippet_controls_site(&site, route)
}

pub fn inspect_snippet_controls_url(url: &str) -> Result<SnippetInspection> {
    let client = Client::builder().timeout(SNIPPET_FETCH_TIMEOUT).build()?;
    let response = client
        .get(url)
        .send()
        .map_err(reqwest::Error::without_url)
        .with_context(|| format!("failed to fetch URL: {}", redact_url(url)))?;
    let effective_url = response.url().to_string();
    let headers = response
        .headers()
        .iter()
        .filter_map(|(key, value)| {
            Some((
                key.as_str().to_ascii_lowercase(),
                value.to_str().ok()?.to_string(),
            ))
        })
        .collect::<BTreeMap<_, _>>();
    let body = response
        .text()
        .map_err(reqwest::Error::without_url)
        .with_context(|| format!("failed to read snippet response from {}", redact_url(url)))?;
    let route = route_from_urlish(&effective_url).unwrap_or_default();
    let audit_path = if route.is_empty() {
        "index.html".to_string()
    } else {
        format!("{route}/index.html")
    };
    let page = build_page_from_source(
        Path::new("crawl").join(&audit_path),
        audit_path,
        body,
        headers,
    );
    Ok(inspection_from_page(url, &page))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;

    fn write(path: &Path, text: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, text).unwrap();
    }
    #[test]
    fn snippet_failure_redacts_the_entire_error_chain() {
        // Unsupported scheme gives a deterministic request failure without making a connection.
        let error = inspect_snippet_controls_url("ftp://example.invalid/path?query=private-marker")
            .unwrap_err();
        assert!(error.downcast_ref::<reqwest::Error>().is_some());
        assert!(!format!("{error:#}").contains("private-marker"));
    }

    #[test]
    fn snippet_inspection_and_html_rules_share_header_and_meta_controls() {
        let dir = tempfile::tempdir().unwrap();
        write(
            &dir.path().join("index.html"),
            r#"<html><head><meta name="robots" content=" NoSnippet, INDEX "></head>
<body><p data-nosnippet>one</p><p data-nosnippet>two</p></body></html>"#,
        );
        let mut site = load_site(dir.path()).unwrap();
        site.pages[0].response_headers.insert(
            "x-robots-tag".into(),
            "NoSnippet, max-SNIPPET:0, MAX-SNIPPET:100".into(),
        );
        let inspection = inspect_snippet_controls_site(&site, "").unwrap();
        assert_eq!(
            inspection.directives,
            ["index", "max-snippet:0", "max-snippet:100", "nosnippet"]
        );
        assert_eq!(
            inspection.restrictive_max_snippet.as_deref(),
            Some("max-snippet:0")
        );
        assert_eq!(inspection.data_nosnippet_blocks, 2);
        assert!(inspection.snippet_blocked);
        let findings = crate::html_rules::run_html_rules(&site, &Config::default());
        let affected = findings
            .iter()
            .filter(|finding| matches!(finding.rule_id.as_str(), "SEO013" | "SEO014" | "SEO015"))
            .collect::<Vec<_>>();
        assert_eq!(affected.len(), 3);
        assert!(affected.iter().all(|finding| finding.severity == "warning"));
        assert!(
            affected
                .iter()
                .any(|finding| finding.message.ends_with("max-snippet:0"))
        );
        assert!(
            affected
                .iter()
                .any(|finding| finding.message.ends_with("2 blocks"))
        );
    }

    #[test]
    fn inspects_snippet_controls_from_static_site() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        write(
            &root.join("index.html"),
            "<html><head><title>x</title><meta name=\"description\" content=\"y\"><meta name=\"robots\" content=\"nosnippet,max-snippet:0\"></head><body><h1>x</h1><div data-nosnippet=\"true\">x</div></body></html>",
        );
        let inspection = inspect_snippet_controls_path(root, None, "").unwrap();
        assert!(inspection.snippet_blocked);
        assert_eq!(inspection.data_nosnippet_blocks, 1);
    }
}
