#![forbid(unsafe_code)]

pub mod accessibility_rules;
pub mod adapter;
pub mod agent_discovery_rules;
pub mod capabilities;
pub mod config;
pub mod content_adapter;
pub mod content_candidate;
pub mod content_candidate_profile;
pub mod content_extensions;
pub mod content_gate;
pub mod content_gate_sources;
pub mod content_gate_verdict;
pub mod content_incremental;
pub mod content_presets;
pub mod content_revision_loop;
pub mod content_rules;
pub mod docs;
pub mod editorial_pacing;
pub mod editorial_patch;
pub mod editorial_rules;
pub mod editorial_transition_suggestions;
pub mod error;
mod file_lock;
pub mod fix;
pub mod generate;
pub mod header_rules;
pub mod html_content_adapter;
pub mod html_rules;
pub mod image_rules;
#[cfg(feature = "net")]
pub mod integrations;
pub mod intelligence;
pub mod link_counts;
pub mod link_evidence;
pub mod link_findings;
pub mod link_graph;
pub mod link_notes;
pub mod link_report;
pub mod link_rules;
pub mod llm_rules;
pub mod markdown_adapter;
#[cfg(test)]
mod page_kind_divergence;
pub mod plain_text_adapter;
pub mod plugin;
pub mod policy;
pub mod quality;
pub mod quote_tracking;
pub mod registry;
pub mod reporting;
pub mod robots_rules;
#[cfg(feature = "net")]
pub mod runtime;
pub mod schema_rules;
pub mod site;
pub mod sitemap_rules;
pub mod social_rules;
pub mod source_mapping;
pub mod static_check;
pub mod structure_rules;
pub mod surface_rules;
pub mod surfaces;
pub(crate) mod text;
pub mod text_index;
pub mod time_shim;
pub mod verification;
pub mod well_known_rules;

pub use accessibility_rules::{AccessibilityOptions, run_accessibility_rules};
pub use agent_discovery_rules::run_agent_discovery_rules;
pub use capabilities::{SiteCapabilities, infer_site_capabilities, well_known_path_exists};
pub use config::{
    Accessibility, AgentDiscovery, Config, ConfigFieldDoc, Editorial, EditorialRouteBrief,
    EditorialTargetQuestion, render_resolved_config_json, render_resolved_config_toml,
};
pub use content_rules::run_content_rules;
pub use docs::{
    find_reference_doc_drift, reference_documents, render_adapter_reference,
    render_config_reference, render_rule_reference, write_reference_documents,
};
pub use editorial_rules::run_editorial_rules;
pub use fix::{FixOptions, FixReport, SkippedFix, apply_safe_fixes, apply_safe_fixes_with_options};
pub use generate::{
    GeneratedMachineArtifact, MachineArtifactBundle, build_link_suggestions,
    build_machine_artifact_bundle, render_llms_full_txt, render_llms_txt, render_markdown_mirror,
    render_markdown_mirror_pages, render_robots_txt, render_sitemap_xml, suggest_internal_links,
};
pub use header_rules::run_header_rules;
pub use html_rules::{run_html_rules, run_static_html_audit};
pub use image_rules::run_image_rules;
#[cfg(feature = "net")]
pub use integrations::{
    BingAiImportReport, BingAiOpportunity, BingAiOpportunityReport, BingAiRecord, BingAiTrendDelta,
    BingAiTrendReport, BingAiTrendRoute, BingAiTrendSnapshot, BingAiUrlSummary, IndexNowLedger,
    IndexNowLedgerEntry, IndexNowPlan, IndexNowRetryReport, IndexNowSubmission, IndexNowValidation,
    PublishHookReport, SearchConsoleExportRow, SnippetInspection, build_bing_ai_opportunity_report,
    build_bing_ai_trend_report, build_publish_hook_report, build_publish_hook_report_with_config,
    export_search_console_rows, import_bing_ai_export, inspect_snippet_controls_path,
    inspect_snippet_controls_site, inspect_snippet_controls_url,
    inspect_snippet_controls_with_config, load_bing_ai_trends, load_indexnow_ledger,
    plan_indexnow_submission, record_bing_ai_trend, retry_indexnow_submissions, submit_indexnow,
    submit_indexnow_with_ledger, validate_indexnow,
};
pub use intelligence::{
    AnswerFanoutQuery, AnswerFanoutReport, AnswerFanoutRouteMatch, AnswerPackFacts, EvidenceClaim,
    EvidenceClaimKind, EvidenceRouteAssessment, EvidenceSectionAssessment, EvidenceSiteAssessment,
    GroundingCoverageGap, GroundingIntentFamily, GroundingRouteAnalysis, GroundingSiteAnalysis,
    IdentityDrift, IntelligenceBlocker, PageIdentity, PageIdentitySources, RouteIntelligenceScore,
    SchemaSuggestion, SiteIntelligenceScore, TrustSurfaceIssue, TrustSurfaceIssueKind,
    TrustSurfaceReconciliation, TrustSurfaceRecord, TrustSurfaceSourceSummary, TruthAssessment,
    TruthEntity, TruthManifest, TruthManifestGeneration, TruthManifestValidation, TruthMismatch,
    TruthMismatchSeverity, TruthStructuredSource, assess_answer_fanout, assess_evidence_coverage,
    assess_truth_layer, compute_page_identity, default_truth_manifest_version,
    discover_truth_manifest, generate_schema_suggestions, generate_truth_manifest,
    generate_truth_manifest_with_options, import_trust_surface_records, load_truth_manifest,
    looks_like_generic_entity_name, map_grounding_queries, reconcile_trust_surfaces,
    render_facts_prompt, score_intelligence, validate_truth_manifest,
};
pub use link_graph::redact_url;
pub use link_rules::run_link_rules;
pub use llm_rules::run_llm_rules;
pub use plugin::{PluginManifestCheck, validate_python_plugin_module};
pub use policy::apply_policy;
pub use quality::{QUALITY_RULES, run_repo_quality_checks};
pub use registry::{
    AdapterDefinition, RuleDescriptor, RuleGroupDefinition, builtin_adapters, builtin_rule_groups,
    list_adapter_names, list_rule_group_names, rule_layers_for_id,
};
pub use reporting::{
    DEFAULT_AUDIT_LOG_LIMIT, LayerBreakdown, PriorityIssue, build_audit_artifact,
    build_recap_lines, is_reports_dir, prioritize_findings, prioritize_findings_with_links,
    render_audit_artifact_json, render_markdown_artifact, render_markdown_artifact_with_links,
    render_sarif, render_text, render_text_artifact, render_text_artifact_with_links, reports_dir,
    rule_group_name, summarize_findings, summarize_findings_by_layer, write_audit_artifact,
    write_partial_audit_artifact, write_private_file, write_progress_audit_artifact,
};
pub use robots_rules::run_robots_rules;
#[cfg(feature = "net")]
pub use runtime::{
    PlaywrightDoctor, RuntimeAudit, RuntimeAuditOptions, RuntimeProgressEvent, RuntimeProgressMode,
    diff_performance_artifacts, evaluate_performance_budget, render_performance_diff_text,
    run_runtime_audit, run_runtime_audit_with_options, runtime_doctor, verify_runtime_audit,
};
pub use schema_rules::run_schema_rules;
pub use site::{
    AlternateLink, Link, Page, PageKind, Site, audit_site_snapshot, build_site_from_audit_snapshot,
    load_site, normalize_internal_href, route_from_urlish,
};
pub use sitemap_rules::run_sitemap_rules;
pub use social_rules::run_social_rules;
pub use static_check::{
    can_run_native_static_audit, run_checks_for_site, run_native_static_audit,
    run_native_static_audit_with_config,
};
pub use structure_rules::run_structure_rules;
pub use surface_rules::run_surface_rules;
pub use surfaces::{
    MachineSurface, MachineSurfaceCoverage, MachineSurfaceDiscoverySource, MachineSurfaceGraph,
    MachineSurfaceKind, MachineSurfaceOptions, MachineSurfaceRouteSummary, MachineSurfaceStatus,
    discover_machine_surface_graph,
};
pub use verification::{
    DiffResult, diff_finding_sets, load_audit_artifact, load_findings_from_audit,
    load_site_from_audit_artifact, render_diff_text, site_from_audit_artifact, write_baseline_file,
};
pub use well_known_rules::run_well_known_rules;

pub mod crawl_attestation;
pub mod link_inventory;
pub mod release_marker;
