pub(crate) mod defaults;
mod docs;
pub(crate) mod env;
mod load;
mod render;
mod surface_check;
mod views;

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

use self::defaults::{
    default_accessibility_strict, default_adapter, default_agent_discovery_enabled,
    default_audit_log_limit, default_baseline_file, default_browser_engine,
    default_browser_wait_until, default_canonical_style, default_checks,
    default_crawl_artifact_dir, default_crawl_max_response_bytes, default_crawl_use_sitemap,
    default_default_twitter_card, default_link_suggestion_count, default_max_workers,
    default_min_answer_blocks, default_min_block_text_length, default_min_inbound_links,
    default_min_page_size, default_orphan_exclude, default_performance_budget_file,
    default_profile, default_related_links_heading, default_repeatable_data_ui,
    default_require_fact_consistency, default_require_html_lang,
    default_require_meta_robots_consistency, default_require_open_graph,
    default_require_robots_sitemap, default_require_schema_title_alignment,
    default_require_social_images, default_require_twitter_card, default_required_feature_markers,
    default_source_dir, default_utility_route_patterns, default_weak_anchor_text,
};

pub use self::defaults::default_rule_switches;
pub use self::docs::{config_field_docs, render_config_schema, versioned_location};
pub use self::load::{ConfigWarning, LoadedConfig, load_config, load_config_with_diagnostics};
pub use self::render::{render_resolved_config_json, render_resolved_config_toml};
pub use self::surface_check::{COMPLETE_EXAMPLE, check_config_surface};
pub use self::views::{OutputConfig, PolicyConfig, RulesConfig, RuntimeConfig, SiteConfig};

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Config {
    #[serde(default)]
    pub site_url: Option<String>,
    #[serde(default = "default_source_dir")]
    pub source_dir: String,
    #[serde(default = "default_profile")]
    pub profile: String,
    #[serde(default = "default_adapter")]
    pub adapter: String,
    #[serde(default)]
    pub plugins: Vec<String>,
    #[serde(default = "default_canonical_style")]
    pub canonical_style: String,
    #[serde(default)]
    pub extends: Vec<String>,
    #[serde(default = "default_audit_log_limit")]
    pub audit_log_limit: usize,
    #[serde(default = "default_browser_engine")]
    pub browser_engine: String,
    #[serde(default = "default_browser_wait_until")]
    pub browser_wait_until: String,
    #[serde(default = "default_baseline_file")]
    pub baseline_file: String,
    #[serde(default = "default_max_workers")]
    pub max_workers: usize,
    #[serde(default)]
    pub crawl_headers: BTreeMap<String, String>,
    #[serde(default)]
    pub crawl_cookies: Vec<BTreeMap<String, String>>,
    #[serde(default)]
    pub crawl_basic_auth: BTreeMap<String, String>,
    #[serde(default)]
    pub crawl_seeds: Vec<String>,
    #[serde(default)]
    pub crawl_include_patterns: Vec<String>,
    #[serde(default)]
    pub crawl_exclude_patterns: Vec<String>,
    #[serde(default = "default_crawl_use_sitemap")]
    pub crawl_use_sitemap: bool,
    #[serde(default)]
    pub crawl_ignore_robots: bool,
    #[serde(default)]
    pub crawl_delay_ms: u64,
    #[serde(default)]
    pub crawl_capture_trace: bool,
    #[serde(default)]
    pub crawl_capture_screenshot: bool,
    #[serde(default)]
    pub crawl_capture_console: bool,
    #[serde(default)]
    pub crawl_capture_network: bool,
    #[serde(default = "default_crawl_artifact_dir")]
    pub crawl_artifact_dir: String,
    #[serde(default)]
    pub crawl_allow_private_network: bool,
    #[serde(default = "default_crawl_max_response_bytes")]
    pub crawl_max_response_bytes: u64,
    #[serde(default)]
    pub ignore_rules: Vec<String>,
    #[serde(default)]
    pub ignore_paths: Vec<String>,
    #[serde(default)]
    pub severity_overrides: BTreeMap<String, String>,
    #[serde(default)]
    pub suppressions: Vec<SuppressionRule>,
    /// Named route kinds. The map key is the kind label
    /// (e.g. "manifesto", "archive"); the value bundles the
    /// match pattern + skip_rules + noindex policy. Compiles to
    /// virtual SuppressionRules at policy-apply time.
    #[serde(default)]
    pub route_kinds: BTreeMap<String, RouteKind>,
    #[serde(default = "default_checks")]
    pub checks: BTreeMap<String, bool>,
    #[serde(default = "default_orphan_exclude")]
    pub orphan_exclude: Vec<String>,
    #[serde(default = "default_repeatable_data_ui")]
    pub repeatable_data_ui: Vec<String>,
    #[serde(default = "default_utility_route_patterns")]
    pub utility_route_patterns: Vec<String>,
    #[serde(default)]
    pub route_policy_overrides: Vec<RoutePolicyOverride>,
    /// Route-level declarations consumed by the deterministic editorial rules.
    #[serde(default)]
    pub editorial: Editorial,
    #[serde(default = "default_min_inbound_links")]
    pub min_inbound_links: usize,
    #[serde(default = "default_link_suggestion_count")]
    pub link_suggestion_count: usize,
    #[serde(default)]
    pub enable_link_autofix: bool,
    #[serde(default = "default_related_links_heading")]
    pub related_links_heading: String,
    #[serde(default = "default_min_page_size")]
    pub min_page_size: usize,
    #[serde(default = "default_required_feature_markers")]
    pub required_feature_markers: Vec<String>,
    #[serde(default = "default_min_block_text_length")]
    pub min_block_text_length: usize,
    #[serde(default = "default_min_answer_blocks")]
    pub min_answer_blocks: usize,
    #[serde(default = "default_require_fact_consistency")]
    pub require_fact_consistency: bool,
    #[serde(default)]
    pub required_schema_types: Vec<String>,
    #[serde(default)]
    pub required_schema_families: Vec<String>,
    #[serde(default)]
    pub require_breadcrumb_schema: bool,
    #[serde(default = "default_require_schema_title_alignment")]
    pub require_schema_title_alignment: bool,
    #[serde(default = "default_require_html_lang")]
    pub require_html_lang: bool,
    #[serde(default)]
    pub require_hreflang_self: bool,
    #[serde(default = "default_require_meta_robots_consistency")]
    pub require_meta_robots_consistency: bool,
    #[serde(default = "default_require_open_graph")]
    pub require_open_graph: bool,
    #[serde(default = "default_require_twitter_card")]
    pub require_twitter_card: bool,
    #[serde(default = "default_default_twitter_card")]
    pub default_twitter_card: String,
    #[serde(default = "default_require_social_images")]
    pub require_social_images: bool,
    #[serde(default)]
    pub require_twitter_image: bool,
    #[serde(default = "default_require_robots_sitemap")]
    pub require_robots_sitemap: bool,
    #[serde(default = "default_weak_anchor_text")]
    pub weak_anchor_text: Vec<String>,
    /// Accessibility (A11Y) axis configuration. Nested
    /// `[accessibility]` block in TOML, e.g.:
    /// ```toml
    /// [accessibility]
    /// strict = true
    /// ```
    /// Defaults to `Accessibility { strict: false }` (smart-mode
    /// decorative-image detection).
    #[serde(default)]
    pub accessibility: Accessibility,
    /// Advisory image-quality budgets and opt-in discovery metadata policies.
    #[serde(default)]
    pub images: ImageQuality,
    /// Agent-discovery audit configuration. Nested
    /// `[agent_discovery]` block in TOML; defaults to disabled
    /// because the underlying specs (RFC 9727 api-catalog,
    /// SEP-1649 MCP server-card) have nascent adoption and the
    /// AGT* rules would otherwise fire on every site as
    /// missing-file findings. Sites that care about agent
    /// surfacing flip it on:
    /// ```toml
    /// [agent_discovery]
    /// enabled = true
    /// ```
    #[serde(default)]
    pub agent_discovery: AgentDiscovery,
    #[serde(default)]
    pub plugin_settings: BTreeMap<String, BTreeMap<String, toml::Value>>,
    #[serde(default = "default_performance_budget_file")]
    pub performance_budget_file: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct RoutePolicyOverride {
    pub pattern: String,
    #[serde(default)]
    pub allow_canonical_noindex: bool,
    /// Permit a missing canonical only when the route has an observed general noindex directive.
    #[serde(default)]
    pub allow_missing_canonical_noindex: bool,
    #[serde(default)]
    pub allow_nofollow: bool,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct SuppressionRule {
    pub rule_id: String,
    pub path_pattern: String,
    pub reason: String,
    #[serde(default)]
    pub expires: Option<String>,
}

/// A named "kind" of route — a manifesto, a listing page, an
/// archive, etc. — that bundles a pattern set with a stance:
/// which rule IDs should skip this route, and whether the route
/// is intentionally noindex. Aeptus's request: the manifesto
/// page on /foundations/* is a thin-on-purpose page that
/// shouldn't trip GEO007 / GEO008 / GEO010, and editors want
/// the policy expressed at the route-kind level rather than as
/// scattered per-rule suppressions.
///
/// Route kinds compile down to `SuppressionRule`s internally
/// (one per skip_rule × match pattern), so the existing policy
/// pipeline doesn't need a second mechanism. Path matching is
/// substring-based, identical to suppressions; full glob
/// support is a follow-up if/when path patterns get more
/// complex than `/foundations/`.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize, Default)]
pub struct RouteKind {
    /// Path patterns that select routes belonging to this kind.
    /// Substring match against `Finding.path` (same semantics as
    /// `SuppressionRule.path_pattern`).
    #[serde(default)]
    pub r#match: Vec<String>,
    /// Rule IDs that should NOT fire on routes of this kind.
    #[serde(default)]
    pub skip_rules: Vec<String>,
    /// Marks the route-kind as intentionally noindex. Accepted and
    /// parsed, but no rule reads it yet: use
    /// `route_policy_overrides.allow_canonical_noindex` for the effect.
    #[serde(default)]
    pub noindex: bool,
}

/// Configuration for the accessibility (A11Y) audit axis.
/// Nested under `[accessibility]` in TOML so future knobs (e.g.
/// per-rule severity overrides, browser-backed mode toggles)
/// have a place to live without polluting the top-level config.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct Accessibility {
    /// When true, A11Y001 fires on every `<img>` without an `alt`
    /// attribute regardless of role/aria/empty-alt status. When
    /// false (default), images marked decorative via the canonical
    /// signals (`alt=""`, `role="presentation"`, `role="none"`,
    /// `aria-hidden="true"`) are skipped. CLI `--a11y-strict`
    /// overrides this to `true` at runtime.
    #[serde(default = "default_accessibility_strict")]
    pub strict: bool,
}

impl Default for Accessibility {
    fn default() -> Self {
        Self {
            strict: default_accessibility_strict(),
        }
    }
}

/// Configuration for the agent-discovery audit checks
/// (`AGT001` `/.well-known/api-catalog`, `AGT002`
/// `/.well-known/mcp/server-card.json`). Nested under
/// `[agent_discovery]` in TOML so future per-rule toggles or
/// related knobs (api-catalog format pin, custom mcp endpoint
/// path, etc.) have a place to live.
///
/// Defaults to `enabled: false`. The AGT rules check for the
/// *absence* of well-known agent-discovery files, and most sites
/// don't publish them yet — adopters opt in to keep the noise off
/// audits that don't care about agent surfacing.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct AgentDiscovery {
    /// When true, AGT001 and AGT002 fire on missing well-known
    /// agent-discovery artifacts (`/.well-known/api-catalog` per
    /// RFC 9727 and `/.well-known/mcp/server-card.json` per
    /// SEP-1649). When false (default), AGT* rules stay silent.
    #[serde(default = "default_agent_discovery_enabled")]
    pub enabled: bool,
}

impl Default for AgentDiscovery {
    fn default() -> Self {
        Self {
            enabled: default_agent_discovery_enabled(),
        }
    }
}

/// Image-management budgets and optional metadata requirements.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct ImageQuality {
    /// Advisory maximum encoded size for local image assets, in bytes.
    pub max_bytes: u64,
    /// Preferred maximum length for informative alt text, in Unicode characters.
    pub max_alt_characters: usize,
    /// Recommend WebP/AVIF for JPEG and PNG assets without rewriting files.
    pub prefer_modern_formats: bool,
    /// Warn when an image lacks valid intrinsic width and height attributes.
    pub require_dimensions: bool,
    /// Require every informative local image to appear in an image sitemap.
    pub require_image_sitemap: bool,
    /// Opt in to requiring matching ImageObject creator and license metadata.
    pub require_image_object_metadata: bool,
    /// Recommend visible captions for informative images inside <figure>.
    pub recommend_figure_captions: bool,
}

impl Default for ImageQuality {
    fn default() -> Self {
        Self {
            max_bytes: 100_000,
            max_alt_characters: 125,
            prefer_modern_formats: true,
            require_dimensions: true,
            require_image_sitemap: false,
            require_image_object_metadata: false,
            recommend_figure_captions: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigFieldDoc {
    pub key: &'static str,
    pub default_value: &'static str,
    pub description: &'static str,
}

/// Route-level editorial declarations. Keys in `routes` are canonical paths,
/// such as `/guides/compare-plans`.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Editorial {
    #[serde(default)]
    pub routes: BTreeMap<String, EditorialRouteBrief>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize, Default)]
#[serde(deny_unknown_fields)]
pub struct EditorialRouteBrief {
    #[serde(default)]
    pub answer_summary_id: Option<String>,
    #[serde(default)]
    pub target_questions: Vec<EditorialTargetQuestion>,
    #[serde(default)]
    pub claims_requiring_evidence: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct EditorialTargetQuestion {
    pub heading_id: String,
    pub question: String,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            site_url: None,
            source_dir: default_source_dir(),
            profile: default_profile(),
            adapter: default_adapter(),
            plugins: Vec::new(),
            canonical_style: default_canonical_style(),
            extends: Vec::new(),
            audit_log_limit: default_audit_log_limit(),
            browser_engine: default_browser_engine(),
            browser_wait_until: default_browser_wait_until(),
            baseline_file: default_baseline_file(),
            max_workers: default_max_workers(),
            crawl_headers: BTreeMap::new(),
            crawl_cookies: Vec::new(),
            crawl_basic_auth: BTreeMap::new(),
            crawl_seeds: Vec::new(),
            crawl_include_patterns: Vec::new(),
            crawl_exclude_patterns: Vec::new(),
            crawl_use_sitemap: default_crawl_use_sitemap(),
            crawl_ignore_robots: false,
            crawl_delay_ms: 0,
            crawl_capture_trace: false,
            crawl_capture_screenshot: false,
            crawl_capture_console: false,
            crawl_capture_network: false,
            crawl_artifact_dir: default_crawl_artifact_dir(),
            crawl_allow_private_network: false,
            crawl_max_response_bytes: default_crawl_max_response_bytes(),
            ignore_rules: Vec::new(),
            ignore_paths: Vec::new(),
            severity_overrides: BTreeMap::new(),
            suppressions: Vec::new(),
            route_kinds: BTreeMap::new(),
            checks: default_checks(),
            orphan_exclude: default_orphan_exclude(),
            repeatable_data_ui: default_repeatable_data_ui(),
            utility_route_patterns: default_utility_route_patterns(),
            route_policy_overrides: Vec::new(),
            editorial: Editorial::default(),
            min_inbound_links: default_min_inbound_links(),
            link_suggestion_count: default_link_suggestion_count(),
            enable_link_autofix: false,
            related_links_heading: default_related_links_heading(),
            min_page_size: default_min_page_size(),
            required_feature_markers: default_required_feature_markers(),
            min_block_text_length: default_min_block_text_length(),
            min_answer_blocks: default_min_answer_blocks(),
            require_fact_consistency: default_require_fact_consistency(),
            required_schema_types: Vec::new(),
            required_schema_families: Vec::new(),
            require_breadcrumb_schema: false,
            require_schema_title_alignment: default_require_schema_title_alignment(),
            require_html_lang: default_require_html_lang(),
            require_hreflang_self: false,
            require_meta_robots_consistency: default_require_meta_robots_consistency(),
            require_open_graph: default_require_open_graph(),
            require_twitter_card: default_require_twitter_card(),
            default_twitter_card: default_default_twitter_card(),
            require_social_images: default_require_social_images(),
            require_twitter_image: false,
            require_robots_sitemap: default_require_robots_sitemap(),
            weak_anchor_text: default_weak_anchor_text(),
            accessibility: Accessibility::default(),
            images: ImageQuality::default(),
            agent_discovery: AgentDiscovery::default(),
            plugin_settings: BTreeMap::new(),
            performance_budget_file: default_performance_budget_file(),
        }
    }
}
