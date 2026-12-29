use crate::time_shim::Instant;
use aexeo_contracts::{Finding, FindingScope, RuleTiming};
use anyhow::Result;
use std::path::Path;

use crate::accessibility_rules::{AccessibilityOptions, run_accessibility_rules};
use crate::adapter::resolve_static_site_root;
use crate::agent_discovery_rules::run_agent_discovery_rules;
use crate::config::{Config, default_rule_switches, load_config};
use crate::content_rules::run_content_rules;
use crate::editorial_rules::run_editorial_rules;
use crate::html_rules::run_html_rules;
use crate::image_rules::run_image_rules;
use crate::link_rules::run_link_rules;
use crate::llm_rules::run_llm_rules;
use crate::policy::apply_policy;
use crate::robots_rules::run_robots_rules;
use crate::schema_rules::run_schema_rules;
use crate::site::{DeploymentModel, load_site_with_site_url};
use crate::sitemap_rules::run_sitemap_rules;
use crate::social_rules::run_social_rules;
use crate::structure_rules::run_structure_rules;
use crate::surface_rules::run_surface_rules;

#[derive(Debug, Clone, Default)]
pub struct SiteCheckProfile {
    pub findings: Vec<Finding>,
    pub rule_timings: Vec<RuleTiming>,
    pub policy_apply_us: u64,
}

fn time_rule_group<F>(
    enabled: bool,
    group: &str,
    timings: &mut Vec<RuleTiming>,
    findings: &mut Vec<Finding>,
    run: F,
) where
    F: FnOnce() -> Vec<Finding>,
{
    if !enabled {
        return;
    }
    let started_at = Instant::now();
    let produced = run();
    let elapsed_us = started_at.elapsed().as_micros() as u64;
    let finding_count = produced.len();
    findings.extend(produced);
    timings.push(RuleTiming {
        group: group.to_string(),
        elapsed_us,
        findings: finding_count,
    });
}

type NativeRuleRunner = fn(&crate::site::Site, &Config) -> Vec<Finding>;

struct NativeRuleGroup {
    switch: &'static str,
    timing_group: &'static str,
    run: NativeRuleRunner,
}

// Keep execution order and timing labels stable: audit artifacts expose them.
// well_known is separately configurable but reports under the surfaces group.
const NATIVE_RULE_GROUPS: &[NativeRuleGroup] = &[
    NativeRuleGroup {
        switch: "html",
        timing_group: "html",
        run: run_html_rules,
    },
    NativeRuleGroup {
        switch: "social",
        timing_group: "social",
        run: run_social_rules,
    },
    NativeRuleGroup {
        switch: "robots",
        timing_group: "robots",
        run: run_robots_rules,
    },
    NativeRuleGroup {
        switch: "links",
        timing_group: "links",
        run: run_link_rules,
    },
    NativeRuleGroup {
        switch: "sitemap",
        timing_group: "sitemap",
        run: run_sitemap_rules,
    },
    NativeRuleGroup {
        switch: "llm",
        timing_group: "llm",
        run: run_llm_rules,
    },
    NativeRuleGroup {
        switch: "surfaces",
        timing_group: "surfaces",
        run: run_surface_rules,
    },
    NativeRuleGroup {
        switch: "well_known",
        timing_group: "surfaces",
        run: run_well_known_group,
    },
    NativeRuleGroup {
        switch: "headers",
        timing_group: "headers",
        run: run_headers_group,
    },
    NativeRuleGroup {
        switch: "schema",
        timing_group: "schema",
        run: run_schema_rules,
    },
    NativeRuleGroup {
        switch: "content",
        timing_group: "content",
        run: run_content_rules,
    },
    NativeRuleGroup {
        switch: "images",
        timing_group: "images",
        run: run_image_rules,
    },
    NativeRuleGroup {
        switch: "editorial",
        timing_group: "editorial",
        run: run_editorial_rules,
    },
    NativeRuleGroup {
        switch: "structure",
        timing_group: "structure",
        run: run_structure_rules,
    },
    NativeRuleGroup {
        switch: "accessibility",
        timing_group: "accessibility",
        run: run_accessibility_group,
    },
    NativeRuleGroup {
        switch: "agent_discovery",
        timing_group: "agent_discovery",
        run: run_agent_discovery_rules,
    },
];

fn run_well_known_group(site: &crate::site::Site, _: &Config) -> Vec<Finding> {
    let capabilities = crate::capabilities::infer_site_capabilities(site);
    crate::well_known_rules::run_well_known_rules(site, &capabilities)
}

fn run_headers_group(site: &crate::site::Site, _: &Config) -> Vec<Finding> {
    crate::header_rules::run_header_rules(site)
}

fn run_accessibility_group(site: &crate::site::Site, config: &Config) -> Vec<Finding> {
    run_accessibility_rules(
        site,
        AccessibilityOptions {
            strict: config.accessibility.strict,
        },
    )
}

pub fn run_checks_for_site_profiled(site: &crate::site::Site, config: &Config) -> SiteCheckProfile {
    let mut findings = Vec::new();
    let mut rule_timings = Vec::new();
    let rules = config.rules();

    if site.deployment_model == DeploymentModel::SsrWorker {
        findings.push(Finding {
            rule_id: "DEP001".to_string(),
            message: format!(
                "runtime deployment output detected ({}) ; static directory audit may be incomplete, prefer `aexeo-cli crawl` against a served site",
                site.deployment_markers.join(", ")
            ),
            path: site.root.to_string_lossy().into_owned(),
            line: 1,
            column: 1,
            severity: "warning".to_string(),
            suggestion: None,
            scope: FindingScope::Sitewide,
            subject: None,
        });
    }

    for group in NATIVE_RULE_GROUPS {
        time_rule_group(
            rules.checks.get(group.switch).copied().unwrap_or(true),
            group.timing_group,
            &mut rule_timings,
            &mut findings,
            || (group.run)(site, config),
        );
    }

    let policy_started_at = Instant::now();
    let findings = apply_policy(findings, config);
    let policy_apply_us = policy_started_at.elapsed().as_micros() as u64;
    rule_timings.sort_by(|left, right| {
        right
            .elapsed_us
            .cmp(&left.elapsed_us)
            .then_with(|| left.group.cmp(&right.group))
    });

    SiteCheckProfile {
        findings,
        rule_timings,
        policy_apply_us,
    }
}

/// Native static group names in evaluation order.
pub fn native_site_rule_groups() -> Vec<&'static str> {
    NATIVE_RULE_GROUPS
        .iter()
        .map(|group| group.switch)
        .collect()
}

/// Whether a named static rule group can run in the native site adapter.
pub fn has_native_site_rule_group(name: &str) -> bool {
    NATIVE_RULE_GROUPS.iter().any(|group| group.switch == name)
}

/// Run one explicitly selected site group. A disabled group returns `None`,
/// so callers do not report it as checked. Existing site policy is retained.
pub fn run_native_site_rule_group(
    site: &crate::site::Site,
    config: &Config,
    name: &str,
) -> Result<Option<Vec<Finding>>> {
    let group = NATIVE_RULE_GROUPS
        .iter()
        .find(|group| group.switch == name)
        .ok_or_else(|| anyhow::anyhow!("unknown native site rule group: {name}"))?;
    if !config.rules().checks.get(name).copied().unwrap_or(true) {
        return Ok(None);
    }
    Ok(Some(apply_policy((group.run)(site, config), config)))
}

pub fn run_checks_for_site(site: &crate::site::Site, config: &Config) -> Vec<Finding> {
    run_checks_for_site_profiled(site, config).findings
}

pub fn can_run_native_static_audit(config: &Config) -> bool {
    let rules = config.rules();
    default_rule_switches().into_iter().all(|(name, enabled)| {
        let requested = rules.checks.get(name).copied().unwrap_or(enabled);
        !requested || NATIVE_RULE_GROUPS.iter().any(|group| group.switch == name)
    })
}

pub fn run_native_static_audit_with_config(root: &Path, config: &Config) -> Result<Vec<Finding>> {
    Ok(audit_with_site_root(root, config)?.1)
}

/// Keep the exact root used to load static findings available to projections.
/// Re-resolving the adapter afterwards could select a different output tree.
pub(crate) fn audit_with_site_root(
    root: &Path,
    config: &Config,
) -> Result<(std::path::PathBuf, Vec<Finding>)> {
    let site_root = resolve_static_site_root(root, config)?;
    let site = load_site_with_site_url(&site_root, config.site_url.as_deref())?;
    Ok((site_root, run_checks_for_site(&site, config)))
}

pub fn run_native_static_audit(
    root: &Path,
    explicit_config_path: Option<&Path>,
) -> Result<(Config, Vec<Finding>)> {
    let config = load_config(root, explicit_config_path)?;
    Ok((
        config.clone(),
        run_native_static_audit_with_config(root, &config)?,
    ))
}

#[cfg(test)]
mod tests {
    use super::{can_run_native_static_audit, run_native_static_audit};
    use crate::config::Config;
    use std::fs;

    #[test]
    fn native_rule_groups_cover_default_switches_once() {
        let mut switches = std::collections::BTreeSet::new();
        for group in super::NATIVE_RULE_GROUPS {
            assert!(
                switches.insert(group.switch),
                "duplicate rule switch: {}",
                group.switch
            );
        }
        let defaults: std::collections::BTreeSet<_> =
            crate::config::default_rule_switches().into_keys().collect();
        assert_eq!(
            switches, defaults,
            "native rule dispatch and configuration must agree"
        );
    }

    #[test]
    fn native_static_support_tracks_supported_rule_groups() {
        let mut checks = crate::config::default_rule_switches()
            .into_iter()
            .map(|(key, value)| (key.to_string(), value))
            .collect::<std::collections::BTreeMap<_, _>>();
        checks.insert("content".to_string(), false);
        checks.insert("structure".to_string(), false);
        checks.insert("schema".to_string(), true);
        let config = Config {
            checks,
            ..Config::default()
        };
        assert!(can_run_native_static_audit(&config));
    }

    /// Every group name written into a performance artifact must be a group
    /// the registry actually knows about, so `RuleTiming.group` and
    /// `aexeo-cli rules` / `docs/rules.md` cannot disagree.
    ///
    /// The `well_known` stage used to be timed under its own name even though
    /// the rules it emits are registered under `surfaces`, which is how a
    /// bucket appeared in the perf artifact that nothing documented.
    #[test]
    fn rule_timing_group_names_are_registered_groups() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        fs::write(
            root.join("index.html"),
            "<html><head><title>x</title><meta name=\"description\" content=\"y\"><link rel=\"canonical\" href=\"https://example.com/\"></head><body><h1>x</h1></body></html>",
        )
        .unwrap();
        let site = crate::site::load_site(root).unwrap();
        let result = super::run_checks_for_site_profiled(&site, &Config::default());
        let registered: Vec<&str> = crate::registry::builtin_rule_groups()
            .iter()
            .map(|group| group.name)
            .collect();
        for timing in &result.rule_timings {
            assert!(
                registered.contains(&timing.group.as_str()),
                "performance artifact reports group {:?}, which is not a registered rule group; known groups: {registered:?}",
                timing.group
            );
        }
    }

    #[test]
    fn native_static_audit_runs_supported_groups() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        fs::write(
            root.join("aexeo.toml"),
            "version = 1\n[rules.robots]\nenabled = false\n[rules.social]\nenabled = false\n[rules.schema]\nenabled = false\n[rules.llm]\nenabled = false\n[rules.content]\nenabled = false\n[rules.structure]\nenabled = false\n",
        )
        .unwrap();
        fs::write(
            root.join("index.html"),
            "<html><head><title>x</title><meta name=\"description\" content=\"y\"><link rel=\"canonical\" href=\"https://example.com/\"></head><body><h1>x</h1><a href=\"/missing\">Learn more</a></body></html>",
        )
        .unwrap();
        fs::write(
            root.join("sitemap.xml"),
            "<urlset><url><loc>https://example.com/about</loc></url></urlset>",
        )
        .unwrap();
        let (_, findings) = run_native_static_audit(root, None).unwrap();
        assert!(findings.iter().any(|finding| finding.rule_id == "LNK001"));
        assert!(findings.iter().any(|finding| finding.rule_id == "MAP004"));
    }

    #[test]
    fn static_audit_flags_runtime_deployment_outputs() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        fs::write(
            root.join("index.html"),
            "<html><head><title>x</title><meta name=\"description\" content=\"y\"><link rel=\"canonical\" href=\"https://example.com/\"></head><body><h1>x</h1></body></html>",
        )
        .unwrap();
        fs::create_dir_all(root.join("_worker.js")).unwrap();
        fs::write(root.join("_worker.js/index.js"), "export default {};").unwrap();
        let (_, findings) = run_native_static_audit(root, None).unwrap();
        assert!(findings.iter().any(|finding| finding.rule_id == "DEP001"));
    }

    #[test]
    fn configured_site_url_resolves_absolute_nested_sitemaps_without_page_canonical() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        fs::create_dir_all(root.join("about")).unwrap();
        fs::write(
            root.join("index.html"),
            "<html><head><title>Home</title></head><body><h1>Home</h1></body></html>",
        )
        .unwrap();
        fs::write(
            root.join("about/index.html"),
            "<html><head><title>About</title></head><body><h1>About</h1></body></html>",
        )
        .unwrap();
        fs::write(
            root.join("sitemap.xml"),
            "<sitemapindex><sitemap><loc>https://example.com/sitemap-pages.xml</loc></sitemap></sitemapindex>",
        )
        .unwrap();
        fs::write(
            root.join("sitemap-pages.xml"),
            "<urlset><url><loc>https://example.com/about</loc></url></urlset>",
        )
        .unwrap();
        let config = Config {
            site_url: Some("https://example.com/".to_string()),
            ..Config::default()
        };

        let findings = super::run_native_static_audit_with_config(root, &config).unwrap();

        assert!(
            !findings.iter().any(|finding| finding.rule_id == "MAP002"),
            "configured site_url should allow same-origin absolute sitemap-index entries; got {findings:?}"
        );

        fs::write(
            root.join("sitemap.xml"),
            "<sitemapindex><sitemap><loc>https://evil.example/sitemap-pages.xml</loc></sitemap></sitemapindex>",
        )
        .unwrap();
        let cross_origin_findings =
            super::run_native_static_audit_with_config(root, &config).unwrap();
        assert!(
            cross_origin_findings
                .iter()
                .any(|finding| finding.rule_id == "MAP002"),
            "configured site_url must still reject cross-origin sitemap-index entries"
        );
    }

    #[test]
    fn image_audit_flags_non_descriptive_filenames() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        fs::create_dir_all(root.join("images")).unwrap();
        fs::write(root.join("images/IMG_9482.jpg"), b"image fixture").unwrap();
        fs::write(
            root.join("index.html"),
            "<html><head><title>Chair setup</title></head><body><h1>Chair setup</h1><img src=\"/images/IMG_9482.jpg\" alt=\"Ergonomic chair at a desk\" width=\"640\" height=\"480\"></body></html>",
        )
        .unwrap();

        let findings =
            super::run_native_static_audit_with_config(root, &Config::default()).unwrap();

        assert!(
            findings.iter().any(|finding| finding.rule_id == "IMG001"),
            "expected a filename-quality finding, got {:?}",
            findings
                .iter()
                .map(|finding| &finding.rule_id)
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn image_audit_flags_filenames_outside_lowercase_kebab_case() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        fs::create_dir_all(root.join("images")).unwrap();
        for name in ["Office_Chair.JPG", "standing-desk.jpg", "desk-lamp.jpg"] {
            fs::write(root.join("images").join(name), b"image fixture").unwrap();
        }
        fs::write(
            root.join("index.html"),
            "<html><head><title>Chair setup</title></head><body><h1>Chair setup</h1><img src=\"/images/Office_Chair.JPG\" alt=\"Ergonomic chair at a desk\" width=\"640\" height=\"480\"><img src=\"/images/standing-desk.jpg\" alt=\"Standing desk\" width=\"640\" height=\"480\"><img src=\"/images/desk-lamp.jpg\" alt=\"Desk lamp\" width=\"640\" height=\"480\"></body></html>",
        )
        .unwrap();

        let findings =
            super::run_native_static_audit_with_config(root, &Config::default()).unwrap();

        assert!(
            findings.iter().any(|finding| finding.rule_id == "IMG002"),
            "expected a filename-style finding"
        );
    }
}
