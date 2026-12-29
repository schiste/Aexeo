use aexeo_contracts::AuditStatus;
use aexeo_contracts::PerformanceBudget;
use aexeo_contracts::PerformanceDiffThresholds;
use aexeo_core::config::load_config_with_diagnostics;
use aexeo_core::crawl_attestation::{InventorySeed, attest_runtime_crawl, inventory_seed};
use aexeo_core::error::UserContext;
use aexeo_core::link_report::AuditLinkContext;
use aexeo_core::release_marker::ReleaseMarkerSpec;
use aexeo_core::user_bail;
use aexeo_core::verification::{load_comparison, load_metrics};
use aexeo_core::{
    RuntimeAudit, RuntimeAuditOptions, RuntimeProgressEvent, RuntimeProgressMode,
    audit_site_snapshot, build_audit_artifact, diff_finding_sets, diff_performance_artifacts,
    evaluate_performance_budget, load_findings_from_audit, render_diff_text,
    render_performance_diff_text, render_sarif, render_text_artifact_with_links, reports_dir,
    run_runtime_audit_with_options, runtime_doctor, verify_runtime_audit, write_audit_artifact,
    write_partial_audit_artifact, write_progress_audit_artifact,
};
use anyhow::{Context, Result, bail};
use clap::ArgMatches;
use std::fs;
use std::path::{Path, PathBuf};

use super::exit_code::EXIT_UNSUPPORTED;
use crate::commands::common::{report_failure, required_arg};
use crate::output::{
    emit_config_warnings, render_audit_command_json_with_graph, render_diff_command_json,
};

fn apply_runtime_cli_overrides(
    config: &mut aexeo_core::Config,
    submatches: &ArgMatches,
) -> Result<()> {
    if let Some(values) = submatches.get_many::<String>("seed") {
        config.crawl_seeds = values.cloned().collect();
    }
    if let Some(values) = submatches.get_many::<String>("include-pattern") {
        config.crawl_include_patterns = values.cloned().collect();
    }
    if let Some(values) = submatches.get_many::<String>("exclude-pattern") {
        config.crawl_exclude_patterns = values.cloned().collect();
    }
    if submatches.get_flag("no-sitemap-seed") {
        config.crawl_use_sitemap = false;
    }
    if submatches.get_flag("ignore-robots") {
        config.crawl_ignore_robots = true;
    }
    // try_get_one because not every runtime subcommand registers
    // --a11y-strict (only `crawl` does today). get_flag would panic.
    if matches!(
        submatches.try_get_one::<bool>("a11y-strict"),
        Ok(Some(true))
    ) {
        config.accessibility.strict = true;
    }
    apply_cf_access_credentials(config, submatches)
}

/// Inject Cloudflare Access service-token headers into the runtime
/// audit's crawl_headers so every fetch passes the Access gate.
///
/// Resolution order: explicit CLI flags first, then env vars
/// (CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET), then nothing —
/// in which case the request goes through unchanged. Both the ID
/// and the secret must be present together; if only one resolves,
/// neither header gets set (better to fail visibly at the Access
/// gate than to send a half-credential).
fn apply_cf_access_credentials(
    config: &mut aexeo_core::Config,
    submatches: &ArgMatches,
) -> Result<()> {
    // try_get_one rather than get_one because not every runtime
    // subcommand registers these flags (only `crawl` does today).
    // get_one would panic on the others; try_get_one returns Ok(None)
    // which falls through to the env-var path cleanly.
    let cli_id = submatches
        .try_get_one::<String>("cf-access-id")
        .ok()
        .flatten()
        .cloned();
    let cli_secret = submatches
        .try_get_one::<String>("cf-access-secret")
        .ok()
        .flatten()
        .cloned();
    if let Some(access) = crate::env::AccessCredentials::load(cli_id, cli_secret)? {
        config
            .crawl_headers
            .insert("CF-Access-Client-Id".to_string(), access.id);
        config
            .crawl_headers
            .insert("CF-Access-Client-Secret".to_string(), access.secret);
    }
    Ok(())
}

/// Read a seed file as the link context it gives on its own; its inventory
/// seeds the crawl and, unless `--link-graph-context` replaces it, is the
/// context of the crawl's link report.
fn load_seed_context(path: &str) -> Result<AuditLinkContext> {
    let data = fs::read(path).user_context(format!("cannot read seed file: {path}"))?;
    AuditLinkContext::from_inventory_document(&data)
        .user_context(format!("invalid link inventory in seed file: {path}"))
}

/// Seed the crawl with the inventory's URLs alongside any `--seed`. They take
/// the same path: once planned they live in checkpoints, so a resumed crawl
/// keeps them without re-seeding.
fn add_inventory_seeds(config: &mut aexeo_core::Config, seed: &InventorySeed) {
    config.crawl_seeds.extend(seed.urls.iter().cloned());
}

fn selected_runtime_engine<'a>(
    config: &'a aexeo_core::Config,
    submatches: &'a ArgMatches,
) -> &'a str {
    submatches
        .get_one::<String>("engine")
        .map(String::as_str)
        .unwrap_or(config.runtime().browser_engine)
}

fn runtime_metadata(command: &str, audit: &RuntimeAudit) -> aexeo_contracts::AuditArtifact {
    let mut artifact = build_audit_artifact(
        command,
        &audit.findings,
        audit.status,
        Some(audit.crawl_stats.clone()),
        audit.truncation_reason.clone(),
    );
    artifact.performance = audit.performance.clone();
    artifact
}

fn runtime_output_artifact(
    command: &str,
    audit: &RuntimeAudit,
    site_url: &str,
) -> aexeo_contracts::AuditArtifact {
    let mut artifact = runtime_metadata(command, audit);
    artifact.site = Some(audit_site_snapshot(&audit.site, Some(site_url)));
    artifact
}

/// Only after persistence and graph binding can the command release the
/// replay bodies. Keep the existing page allocation and provenance for JSON.
fn project_saved_crawl(artifact: &mut aexeo_contracts::AuditArtifact, format: &str) {
    if format != "json" {
        artifact.site = None;
    } else if let Some(site) = &mut artifact.site {
        for page in &mut site.pages {
            page.raw_html = String::new();
        }
    }
}

fn load_performance_budget(
    submatches: &ArgMatches,
) -> Result<Option<(PathBuf, PerformanceBudget)>> {
    let Some(path) = submatches.get_one::<String>("perf-budget") else {
        return Ok(None);
    };
    load_performance_budget_path(PathBuf::from(path)).map(Some)
}

fn load_performance_budget_path(path: PathBuf) -> Result<(PathBuf, PerformanceBudget)> {
    let text = fs::read_to_string(&path)
        .user_context(format!("cannot read performance budget {}", path.display()))?;
    let budget = serde_json::from_str::<PerformanceBudget>(&text)
        .user_context(format!("invalid performance budget {}", path.display()))?;
    Ok((path, budget))
}

fn load_performance_budget_or_default(
    submatches: &ArgMatches,
    cwd: &Path,
    config: &aexeo_core::Config,
) -> Result<Option<(PathBuf, PerformanceBudget)>> {
    if let Some(explicit) = load_performance_budget(submatches)? {
        return Ok(Some(explicit));
    }
    let configured = cwd.join(config.performance_budget_file.clone());
    if configured.exists() {
        return load_performance_budget_path(configured).map(Some);
    }
    Ok(None)
}

fn apply_performance_budget(
    artifact: &mut aexeo_contracts::AuditArtifact,
    budget: Option<&(PathBuf, PerformanceBudget)>,
) -> bool {
    let Some((path, budget)) = budget else {
        return true;
    };
    let report =
        evaluate_performance_budget(artifact, budget.clone(), Some(path.display().to_string()));
    let passed = report.passed;
    if let Some(performance) = artifact.performance.as_mut() {
        performance.budget = Some(report);
    }
    passed
}

fn sanitize_baseline_name(name: &str) -> String {
    let mut sanitized = String::new();
    let mut last_was_separator = false;
    for character in name.chars() {
        let next = if character.is_ascii_alphanumeric() {
            last_was_separator = false;
            Some(character.to_ascii_lowercase())
        } else if matches!(character, '.' | '_' | '-') {
            if last_was_separator {
                None
            } else {
                last_was_separator = true;
                Some(character)
            }
        } else if last_was_separator {
            None
        } else {
            last_was_separator = true;
            Some('-')
        };
        if let Some(next) = next {
            sanitized.push(next);
        }
    }
    let sanitized = sanitized.trim_matches(['.', '_', '-']).to_string();
    if sanitized.is_empty() {
        "runtime".to_string()
    } else {
        sanitized
    }
}

fn runtime_baseline_latest_path(cwd: &Path, name: &str) -> PathBuf {
    reports_dir(cwd).join(format!("{name}-runtime-baseline-latest.json"))
}

fn runtime_baseline_timestamped_path(cwd: &Path, name: &str, generated_at: u64) -> PathBuf {
    reports_dir(cwd).join(format!("{name}-runtime-baseline-{generated_at}.json"))
}

fn write_runtime_baseline_artifact(
    artifact: &aexeo_contracts::AuditArtifact,
    cwd: &Path,
    name: &str,
    update_latest: bool,
) -> Result<(PathBuf, PathBuf)> {
    fs::create_dir_all(reports_dir(cwd))?;
    let latest_path = runtime_baseline_latest_path(cwd, name);
    let timestamped_path = runtime_baseline_timestamped_path(cwd, name, artifact.generated_at);
    let payload = serde_json::to_string_pretty(artifact)?;
    aexeo_core::write_private_file(&timestamped_path, payload.as_bytes())?;
    if update_latest {
        aexeo_core::write_private_file(&latest_path, payload.as_bytes())?;
    }
    Ok((latest_path, timestamped_path))
}

fn print_progress(mode: &str, event: RuntimeProgressEvent) {
    match mode {
        "json" => eprintln!(
            "{}",
            serde_json::to_string(&event)
                .unwrap_or_else(|_| "{\"phase\":\"progress_error\"}".to_string())
        ),
        "plain" => {
            if event.phase == "complete" {
                eprintln!(
                    "crawl complete: engine={} visited={} discovered={} queued={} retries={} failures={} skipped_non_html={} truncated={} elapsed_ms={} ppm={} avg_fetch_ms={} avg_process_ms={} avg_partial_audit_ms={} checkpoints={} progress_artifacts={} partial_artifacts={}",
                    event.engine,
                    event.visited_pages,
                    event.discovered_internal_routes,
                    event.queued_routes_remaining,
                    event.fetch_retries,
                    event.fetch_failures,
                    event.skipped_non_html,
                    event.truncated,
                    event.elapsed_ms,
                    event.pages_per_minute,
                    event.average_fetch_ms,
                    event.average_page_process_ms,
                    event.average_partial_audit_ms,
                    event.checkpoints_written,
                    event.progress_artifacts_written,
                    event.partial_artifacts_written
                );
            } else {
                eprintln!(
                    "crawl progress: visited={} discovered={} queued={} ppm={} avg_fetch_ms={} avg_process_ms={} avg_partial_audit_ms={} checkpoints={} progress_artifacts={} partial_artifacts={} url={}",
                    event.visited_pages,
                    event.discovered_internal_routes,
                    event.queued_routes_remaining,
                    event.pages_per_minute,
                    event.average_fetch_ms,
                    event.average_page_process_ms,
                    event.average_partial_audit_ms,
                    event.checkpoints_written,
                    event.progress_artifacts_written,
                    event.partial_artifacts_written,
                    event.current_url.as_deref().unwrap_or("-")
                );
            }
        }
        _ => {}
    }
}

fn runtime_options_from_cli<'a>(
    submatches: &'a ArgMatches,
    progress: RuntimeProgressMode<'a>,
    artifact_command: &'a str,
    progress_artifact: aexeo_core::runtime::RuntimeArtifactMode<'a>,
    partial_artifact: aexeo_core::runtime::RuntimeArtifactMode<'a>,
) -> RuntimeAuditOptions<'a> {
    RuntimeAuditOptions {
        checkpoint_path: submatches
            .try_get_one::<String>("checkpoint")
            .ok()
            .flatten()
            .map(Path::new),
        checkpoint_every: *submatches
            .try_get_one::<usize>("checkpoint-every")
            .ok()
            .flatten()
            .unwrap_or(&25),
        progress_artifact_every: *submatches
            .try_get_one::<usize>("artifact-every")
            .ok()
            .flatten()
            .unwrap_or(&25),
        progress_artifact_min_interval_ms: *submatches
            .try_get_one::<u64>("artifact-min-interval-ms")
            .ok()
            .flatten()
            .unwrap_or(&15_000),
        partial_audit_every: *submatches
            .try_get_one::<usize>("partial-audit-every")
            .ok()
            .flatten()
            .unwrap_or(&100),
        partial_audit_min_interval_ms: *submatches
            .try_get_one::<u64>("partial-audit-min-interval-ms")
            .ok()
            .flatten()
            .unwrap_or(&60_000),
        resume_from: submatches
            .try_get_one::<String>("resume")
            .ok()
            .flatten()
            .map(Path::new),
        fetch_retry_budget: *submatches
            .try_get_one::<usize>("retry-budget")
            .ok()
            .flatten()
            .unwrap_or(&2),
        progress,
        artifact_command,
        progress_artifact,
        partial_audit_artifact: partial_artifact,
        release_marker: None,
        inventory_sha256_v1: None,
    }
}

/// The release marker `--release-header` and `--release-meta` ask for, if any.
fn release_marker_from_cli(submatches: &ArgMatches) -> Result<Option<ReleaseMarkerSpec>> {
    let flag = |name: &str| {
        submatches
            .try_get_one::<String>(name)
            .ok()
            .flatten()
            .map(String::as_str)
    };
    match ReleaseMarkerSpec::new(flag("release-header"), flag("release-meta")) {
        Ok(spec) => Ok(spec),
        Err(reason) => user_bail!("{reason}"),
    }
}

fn emit_runtime_failure(
    command: &str,
    format: &str,
    error: &anyhow::Error,
    warnings: Vec<aexeo_core::config::ConfigWarning>,
) -> Result<i32> {
    match format {
        "json" => report_failure(command, format, error, warnings)?,
        _ => {
            emit_config_warnings(&warnings);
            eprintln!("Runtime audit failed: {error:#}");
        }
    }
    Ok(EXIT_UNSUPPORTED)
}

pub fn command_crawl(submatches: &ArgMatches) -> Result<i32> {
    let cwd = std::env::current_dir()?;
    let explicit_config = submatches.get_one::<String>("config").map(PathBuf::from);
    let loaded = load_config_with_diagnostics(&cwd, explicit_config.as_deref())?;
    let mut config = loaded.config;
    let warnings = loaded.warnings;
    apply_runtime_cli_overrides(&mut config, submatches)?;
    let baseline_path = submatches.get_one::<String>("baseline");
    let regressions_only = submatches.get_flag("regressions-only");
    if regressions_only && baseline_path.is_none() {
        user_bail!("--regressions-only requires --baseline");
    }
    let performance_budget = load_performance_budget(submatches)?;
    let format = submatches
        .get_one::<String>("format")
        .map(String::as_str)
        .unwrap_or("text");
    if submatches.get_flag("link-graph-summary") && format == "sarif" {
        user_bail!("--link-graph-summary is supported only with text or json output");
    }
    let release_marker = release_marker_from_cli(submatches)?;
    let progress_mode = submatches
        .get_one::<String>("progress")
        .map(String::as_str)
        .unwrap_or("plain");
    let mut callback = |event: RuntimeProgressEvent| print_progress(progress_mode, event);
    let mut progress_writer = |artifact: &aexeo_contracts::AuditArtifact| -> Result<()> {
        let _ = write_progress_audit_artifact(artifact, &cwd, "crawl")?;
        Ok(())
    };
    let mut partial_writer = |artifact: &aexeo_contracts::AuditArtifact| -> Result<()> {
        let _ = write_partial_audit_artifact(artifact, &cwd, "crawl")?;
        Ok(())
    };
    let mut options = runtime_options_from_cli(
        submatches,
        match progress_mode {
            "off" => RuntimeProgressMode::Off,
            _ => RuntimeProgressMode::Callback(&mut callback),
        },
        "crawl",
        aexeo_core::runtime::RuntimeArtifactMode::Callback(&mut progress_writer),
        aexeo_core::runtime::RuntimeArtifactMode::Callback(&mut partial_writer),
    );
    options.release_marker = release_marker.as_ref();
    let target_url = required_arg(submatches, "url")?;
    let seed_context = submatches
        .get_one::<String>("seed-file")
        .map(|path| load_seed_context(path))
        .transpose()?;
    let seed = seed_context
        .as_ref()
        .and_then(|context| context.inventory.as_ref())
        .map(|inventory| inventory_seed(inventory, target_url));
    // Read before crawling, so a bad file fails fast.
    let link_context = match submatches.get_one::<String>("link-graph-context") {
        Some(path) => Some(super::link_graph::read_audit_link_context(path)?),
        None => seed_context,
    };
    options.inventory_sha256_v1 = seed.as_ref().and_then(|s| s.inventory_sha256_v1.as_deref());
    if let Some(seed) = &seed {
        add_inventory_seeds(&mut config, seed);
    }

    let mut audit = match run_runtime_audit_with_options(
        target_url,
        *submatches.get_one::<usize>("max-pages").unwrap_or(&200),
        selected_runtime_engine(&config, submatches),
        &config,
        &mut options,
    ) {
        Ok(audit) => audit,
        Err(error) => return emit_runtime_failure("crawl", format, &error, warnings),
    };
    let mut full_audit_artifact = runtime_output_artifact("crawl", &audit, target_url);
    full_audit_artifact.crawl_attestation = attest_runtime_crawl(
        seed.as_ref(),
        release_marker.as_ref(),
        &audit.crawl_run,
        &full_audit_artifact,
    );
    let performance_budget_passed =
        apply_performance_budget(&mut full_audit_artifact, performance_budget.as_ref());
    let mut graph_summary = None;
    let mut link_notes = None;
    if let Some(path) = submatches.get_one::<String>("link-graph-output") {
        let started = std::time::Instant::now();
        let mut graph =
            aexeo_core::link_report::build_link_report_from_audit_with_source_locations(
                &full_audit_artifact,
                link_context.as_ref(),
                None,
                submatches.get_flag("link-graph-source-locations"),
            )?;
        // Findings the report proves false leave every output of this run,
        // the stored audit included; the report lists them.
        if !graph.suppressed_legacy_findings.is_empty() {
            aexeo_core::link_findings::remove_suppressed_findings(&mut audit.findings, &graph);
            aexeo_core::link_findings::remove_suppressed_findings(
                &mut full_audit_artifact.findings,
                &graph,
            );
            full_audit_artifact.summary =
                aexeo_core::reporting::summarize_findings(&full_audit_artifact.findings);
            graph.bind_audit(&full_audit_artifact)?;
        }
        if submatches.get_flag("link-graph-summary") {
            graph_summary = Some(super::link_graph::link_graph_summary(&graph));
        }
        link_notes = Some(aexeo_core::link_notes::LinkFindingNotes::from_report(
            &graph,
            Some(path),
        ));
        super::link_graph::write_link_graph_file(
            path,
            &graph,
            submatches.get_flag("link-graph-compact"),
        )
        .with_context(|| format!("cannot write link graph report: {path}"))?;
        if submatches.get_flag("link-graph-telemetry") {
            super::link_graph::emit_link_graph_telemetry(
                &graph,
                started,
                submatches.get_flag("link-graph-compact"),
                submatches.get_flag("link-graph-source-locations"),
            );
        }
    }
    let audit_path = write_audit_artifact(
        &full_audit_artifact,
        &cwd,
        "crawl",
        config.output().audit_log_limit,
    )?;
    drop(audit.site);
    project_saved_crawl(&mut full_audit_artifact, format);
    let findings_to_render = if let Some(baseline_path) = baseline_path {
        let baseline_findings = load_findings_from_audit(Path::new(baseline_path))?;
        let diff = diff_finding_sets(&baseline_findings, &audit.findings);
        if regressions_only {
            diff.new_findings
        } else {
            audit.findings
        }
    } else {
        audit.findings
    };
    // Recompute the render summary from the selected findings while moving
    // the already persisted observations and budget verdict into the result.
    let mut render_artifact = build_audit_artifact(
        "crawl",
        &findings_to_render,
        audit.status,
        full_audit_artifact.crawl,
        full_audit_artifact.truncation_reason,
    );
    render_artifact.performance = full_audit_artifact.performance;
    render_artifact.crawl_attestation = full_audit_artifact.crawl_attestation;
    render_artifact.site = full_audit_artifact.site;
    let findings_success = if regressions_only {
        findings_to_render.is_empty() && audit.status != AuditStatus::Failed
    } else {
        !findings_to_render.iter().any(|finding| finding.is_error())
            && audit.status != AuditStatus::Failed
    };
    let success = findings_success && performance_budget_passed;

    match format {
        "json" => println!(
            "{}",
            render_audit_command_json_with_graph(
                "crawl",
                &render_artifact,
                success,
                Some(audit_path.display().to_string()),
                warnings,
                graph_summary.as_ref(),
                link_notes.as_ref(),
            )?
        ),
        "sarif" => {
            emit_config_warnings(&warnings);
            println!("{}", render_sarif(&findings_to_render, "aexeo")?);
        }
        _ => {
            emit_config_warnings(&warnings);
            println!(
                "{}",
                render_text_artifact_with_links(
                    &render_artifact,
                    "All runtime checks passed.",
                    Some(&audit_path),
                    link_notes.as_ref(),
                )
            );
            if let Some(summary) = &graph_summary {
                println!(
                    "Link graph observations: {} pages, {} destinations, {} same-page jumps",
                    summary["page_count"],
                    summary["destination_count"],
                    summary["same_document_count"]
                );
                println!(
                    "Link graph crawl complete: {}; issues: {}",
                    summary["crawl_complete"], summary["issues"]
                );
                println!(
                    "Link graph coverage of LNK002/LNK004 findings: {}",
                    summary["legacy_link_findings"]
                        .as_object()
                        .into_iter()
                        .flatten()
                        .map(|(conclusion, count)| format!("{count} {conclusion}"))
                        .collect::<Vec<_>>()
                        .join(", ")
                );
                println!(
                    "Link graph suppressed LNK002/LNK004 findings it proves false: {} (listed in the link graph report)",
                    summary["suppressed_legacy_findings"]
                        .as_array()
                        .map_or(0, Vec::len)
                );
            }
        }
    }
    Ok(if success { 0 } else { 1 })
}

pub fn command_verify(submatches: &ArgMatches) -> Result<i32> {
    let cwd = std::env::current_dir()?;
    let explicit_config = submatches.get_one::<String>("config").map(PathBuf::from);
    let loaded = load_config_with_diagnostics(&cwd, explicit_config.as_deref())?;
    let mut config = loaded.config;
    let warnings = loaded.warnings;
    apply_runtime_cli_overrides(&mut config, submatches)?;
    let format = submatches
        .get_one::<String>("format")
        .map(String::as_str)
        .unwrap_or("text");
    let progress_mode = submatches
        .get_one::<String>("progress")
        .map(String::as_str)
        .unwrap_or("plain");
    let mut callback = |event: RuntimeProgressEvent| print_progress(progress_mode, event);
    let mut progress_writer = |artifact: &aexeo_contracts::AuditArtifact| -> Result<()> {
        let _ = write_progress_audit_artifact(artifact, &cwd, "verify")?;
        Ok(())
    };
    let mut partial_writer = |artifact: &aexeo_contracts::AuditArtifact| -> Result<()> {
        let _ = write_partial_audit_artifact(artifact, &cwd, "verify")?;
        Ok(())
    };
    let mut options = runtime_options_from_cli(
        submatches,
        match progress_mode {
            "off" => RuntimeProgressMode::Off,
            _ => RuntimeProgressMode::Callback(&mut callback),
        },
        "verify",
        aexeo_core::runtime::RuntimeArtifactMode::Callback(&mut progress_writer),
        aexeo_core::runtime::RuntimeArtifactMode::Callback(&mut partial_writer),
    );
    let target_url = required_arg(submatches, "url")?;
    let audit = match run_runtime_audit_with_options(
        target_url,
        *submatches.get_one::<usize>("max-pages").unwrap_or(&200),
        selected_runtime_engine(&config, submatches),
        &config,
        &mut options,
    ) {
        Ok(audit) => audit,
        Err(error) => return emit_runtime_failure("verify", format, &error, warnings),
    };
    let baseline_path = submatches
        .get_one::<String>("baseline")
        .map(PathBuf::from)
        .unwrap_or_else(|| cwd.join(config.output().baseline_file));
    let baseline_artifact = if baseline_path.exists() {
        load_comparison(&baseline_path)?
    } else {
        build_audit_artifact("baseline", &[], AuditStatus::Complete, None, None)
    };
    if baseline_artifact.is_partial() && !submatches.get_flag("allow-partial-baseline") {
        user_bail!(
            "baseline audit is partial; rerun the baseline or pass --allow-partial-baseline to compare against an incomplete crawl"
        );
    }
    let diff = verify_runtime_audit(&audit, &baseline_artifact.findings);
    match format {
        "json" => println!(
            "{}",
            render_diff_command_json("verify", &diff, diff.new_findings.is_empty(), warnings)?
        ),
        _ => {
            emit_config_warnings(&warnings);
            println!("{}", render_diff_text(&diff));
        }
    }
    Ok(if diff.new_findings.is_empty() { 0 } else { 1 })
}

pub fn command_profile_runtime(submatches: &ArgMatches) -> Result<i32> {
    let cwd = std::env::current_dir()?;
    let explicit_config = submatches.get_one::<String>("config").map(PathBuf::from);
    let loaded = load_config_with_diagnostics(&cwd, explicit_config.as_deref())?;
    let mut config = loaded.config;
    let warnings = loaded.warnings;
    apply_runtime_cli_overrides(&mut config, submatches)?;
    let format = submatches
        .get_one::<String>("format")
        .map(String::as_str)
        .unwrap_or("text");
    let performance_budget = load_performance_budget(submatches)?;
    let mut options = runtime_options_from_cli(
        submatches,
        RuntimeProgressMode::Off,
        "profile",
        aexeo_core::runtime::RuntimeArtifactMode::Off,
        aexeo_core::runtime::RuntimeArtifactMode::Off,
    );
    let target_url = required_arg(submatches, "url")?;
    let audit = run_runtime_audit_with_options(
        target_url,
        *submatches.get_one::<usize>("max-pages").unwrap_or(&20),
        selected_runtime_engine(&config, submatches),
        &config,
        &mut options,
    )
    .user_context("runtime audit failed")?;
    let mut artifact = runtime_metadata("profile", &audit);
    let performance_budget_passed =
        apply_performance_budget(&mut artifact, performance_budget.as_ref());
    match format {
        "json" => {
            artifact.site = Some(audit_site_snapshot(&audit.site, Some(target_url)));
            println!("{}", serde_json::to_string_pretty(&artifact)?);
        }
        _ => {
            emit_config_warnings(&warnings);
            let crawl = &audit.crawl_stats;
            println!("Runtime Profile");
            println!();
            println!("- Engine: {}", crawl.engine);
            println!("- Status: {:?}", audit.status);
            println!("- Visited pages: {}", crawl.visited_pages);
            println!("- Discovered routes: {}", crawl.discovered_internal_routes);
            println!("- Queued routes: {}", crawl.queued_routes_remaining);
            println!("- Elapsed: {}ms", crawl.elapsed_ms);
            println!("- Throughput: {} pages/min", crawl.pages_per_minute);
            println!("- Average fetch: {}ms", crawl.average_fetch_ms);
            println!(
                "- Average page process: {}ms",
                crawl.average_page_process_ms
            );
            println!(
                "- Average partial audit: {}ms",
                crawl.average_partial_audit_ms
            );
            println!();
            if let Some(performance) = audit.performance.as_ref() {
                if performance.wall_clock_us > 0 || performance.cumulative_tracked_us > 0 {
                    println!(
                        "Performance Basis: wall_clock={}ms cumulative_tracked={}ms",
                        performance.wall_clock_us / 1_000,
                        performance.cumulative_tracked_us / 1_000
                    );
                    println!();
                }
                if !performance.phases.is_empty() {
                    println!("Phase Timings");
                    for phase in &performance.phases {
                        let basis = if phase.basis.is_empty() {
                            "unknown"
                        } else {
                            &phase.basis
                        };
                        println!(
                            "- {}: {}ms basis={} cumulative_share={}.{:02}% wall_share={}.{:02}% p95={}ms samples={}",
                            phase.name,
                            phase.elapsed_us / 1_000,
                            basis,
                            phase.cumulative_share_basis_points / 100,
                            phase.cumulative_share_basis_points % 100,
                            phase.wall_share_basis_points / 100,
                            phase.wall_share_basis_points % 100,
                            phase.p95_us / 1_000,
                            phase.sample_count
                        );
                    }
                    println!();
                }
                if !performance.rule_groups.is_empty() {
                    println!("Slowest Rule Groups");
                    for group in performance.rule_groups.iter().take(10) {
                        println!(
                            "- {}: {}ms ({} findings)",
                            group.group,
                            group.elapsed_us / 1_000,
                            group.findings
                        );
                    }
                    println!();
                }
                if !performance.bottlenecks.is_empty() {
                    println!("Runtime Bottlenecks");
                    for bottleneck in performance.bottlenecks.iter().take(8) {
                        println!(
                            "- {} {}: {}ms share={}.{:02}% wall={}.{:02}% cumulative={}.{:02}%{}",
                            bottleneck.kind,
                            bottleneck.name,
                            bottleneck.elapsed_us / 1_000,
                            bottleneck.share_basis_points / 100,
                            bottleneck.share_basis_points % 100,
                            bottleneck.wall_share_basis_points / 100,
                            bottleneck.wall_share_basis_points % 100,
                            bottleneck.cumulative_share_basis_points / 100,
                            bottleneck.cumulative_share_basis_points % 100,
                            bottleneck
                                .findings
                                .map(|value| format!(" findings={}", value))
                                .unwrap_or_default()
                        );
                        if let Some(recommendation) = &bottleneck.recommendation {
                            println!("  recommendation: {}", recommendation);
                        }
                    }
                    println!();
                }
                if !performance.observations.is_empty() {
                    println!("Performance Observations");
                    for observation in &performance.observations {
                        println!("- {}", observation);
                    }
                    println!();
                }
                if let Some(budget) = artifact
                    .performance
                    .as_ref()
                    .and_then(|performance| performance.budget.as_ref())
                {
                    println!("Performance Budget");
                    println!("- Passed: {}", budget.passed);
                    if let Some(path) = budget.budget_path.as_deref() {
                        println!("- Path: {}", path);
                    }
                    for violation in &budget.violations {
                        println!("- {}", violation.message);
                    }
                    for warning in &budget.warnings {
                        println!("- Warning: {}", warning);
                    }
                    println!();
                }
            }
            if !crawl.slowest_paths.is_empty() {
                println!("Slowest Paths");
                for path in &crawl.slowest_paths {
                    println!(
                        "- {}: fetch={}ms process={}ms",
                        path.url, path.fetch_ms, path.process_ms
                    );
                }
            }
        }
    }
    Ok(
        if audit.status == AuditStatus::Failed || !performance_budget_passed {
            1
        } else {
            0
        },
    )
}

fn performance_diff_thresholds_from_cli(submatches: &ArgMatches) -> PerformanceDiffThresholds {
    let relative_threshold_pct = *submatches
        .get_one::<u32>("regression-threshold-pct")
        .unwrap_or(&10);
    PerformanceDiffThresholds {
        relative_threshold_basis_points: relative_threshold_pct.saturating_mul(100),
        absolute_threshold: *submatches
            .get_one::<u64>("absolute-threshold-ms")
            .unwrap_or(&0),
    }
}

pub fn command_perf_baseline(submatches: &ArgMatches) -> Result<i32> {
    let cwd = std::env::current_dir()?;
    let explicit_config = submatches.get_one::<String>("config").map(PathBuf::from);
    let loaded = load_config_with_diagnostics(&cwd, explicit_config.as_deref())?;
    let mut config = loaded.config;
    let warnings = loaded.warnings;
    apply_runtime_cli_overrides(&mut config, submatches)?;
    let target_url = required_arg(submatches, "url")?;
    let format = submatches
        .get_one::<String>("format")
        .map(String::as_str)
        .unwrap_or("text");
    let baseline_name = sanitize_baseline_name(
        submatches
            .get_one::<String>("name")
            .map(String::as_str)
            .unwrap_or("runtime"),
    );
    let performance_budget = load_performance_budget_or_default(submatches, &cwd, &config)?;
    let latest_path = runtime_baseline_latest_path(&cwd, &baseline_name);
    let compare_path = submatches
        .get_one::<String>("compare-to")
        .map(PathBuf::from)
        .or_else(|| latest_path.exists().then_some(latest_path.clone()));
    let compare_artifact = compare_path
        .as_ref()
        .map(|path| load_metrics(path))
        .transpose()?;
    let mut options = runtime_options_from_cli(
        submatches,
        RuntimeProgressMode::Off,
        "perf-baseline",
        aexeo_core::runtime::RuntimeArtifactMode::Off,
        aexeo_core::runtime::RuntimeArtifactMode::Off,
    );
    let audit = run_runtime_audit_with_options(
        target_url,
        *submatches.get_one::<usize>("max-pages").unwrap_or(&200),
        selected_runtime_engine(&config, submatches),
        &config,
        &mut options,
    )
    .user_context("runtime audit failed")?;
    let mut artifact = runtime_output_artifact("perf-baseline", &audit, target_url);
    let performance_budget_passed =
        apply_performance_budget(&mut artifact, performance_budget.as_ref());
    let audit_path = write_audit_artifact(
        &artifact,
        &cwd,
        "perf-baseline",
        config.output().audit_log_limit,
    )?;
    let timestamped_path =
        runtime_baseline_timestamped_path(&cwd, &baseline_name, artifact.generated_at);
    let diff_report = compare_artifact.as_ref().map(|baseline| {
        diff_performance_artifacts(
            baseline,
            &artifact,
            compare_path.as_ref().map(|path| path.display().to_string()),
            Some(timestamped_path.display().to_string()),
            performance_diff_thresholds_from_cli(submatches),
        )
    });
    let diff_passed = diff_report
        .as_ref()
        .map(|report| report.summary.regressions == 0)
        .unwrap_or(true);
    let success = audit.status != AuditStatus::Failed && performance_budget_passed && diff_passed;
    let latest_updated = success || submatches.get_flag("promote-on-regression");
    let (latest_path, timestamped_path) =
        write_runtime_baseline_artifact(&artifact, &cwd, &baseline_name, latest_updated)?;

    match format {
        "json" => println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "command": "perf baseline",
                "success": success,
                "name": baseline_name,
                "url": aexeo_core::redact_url(target_url),
                "audit_path": audit_path.display().to_string(),
                "baseline_path": timestamped_path.display().to_string(),
                "latest_path": latest_path.display().to_string(),
                "latest_updated": latest_updated,
                "budget": artifact.performance.as_ref().and_then(|performance| performance.budget.as_ref()),
                "diff": diff_report,
                "warnings": warnings,
                "artifact": artifact,
            }))?
        ),
        _ => {
            emit_config_warnings(&warnings);
            println!("Performance Baseline");
            println!();
            println!("- Name: {}", baseline_name);
            println!("- URL: {}", aexeo_core::redact_url(target_url));
            println!("- Status: {:?}", audit.status);
            println!("- Pages: {}", audit.crawl_stats.visited_pages);
            println!("- Elapsed: {}ms", audit.crawl_stats.elapsed_ms);
            println!(
                "- Throughput: {} pages/min",
                audit.crawl_stats.pages_per_minute
            );
            println!("- Average fetch: {}ms", audit.crawl_stats.average_fetch_ms);
            println!("- Audit results: {}", audit_path.display());
            println!("- Baseline: {}", timestamped_path.display());
            println!("- Latest: {}", latest_path.display());
            println!("- Latest updated: {}", latest_updated);
            if let Some(budget) = artifact
                .performance
                .as_ref()
                .and_then(|performance| performance.budget.as_ref())
            {
                println!("- Budget passed: {}", budget.passed);
                if let Some(path) = budget.budget_path.as_deref() {
                    println!("- Budget path: {}", path);
                }
                for violation in &budget.violations {
                    println!("- Budget violation: {}", violation.message);
                }
            } else {
                println!("- Budget: not configured");
            }
            if let Some(report) = diff_report.as_ref() {
                println!(
                    "- Diff: regressions={} improvements={} unchanged={} missing={}",
                    report.summary.regressions,
                    report.summary.improvements,
                    report.summary.unchanged,
                    report.summary.missing
                );
                for warning in &report.warnings {
                    println!("- Diff warning: {}", warning);
                }
            } else {
                println!("- Diff: no previous baseline");
            }
        }
    }
    Ok(if success { 0 } else { 1 })
}

pub fn command_perf_diff(submatches: &ArgMatches) -> Result<i32> {
    let baseline_path = required_arg(submatches, "baseline")?;
    let current_path = required_arg(submatches, "current")?;
    let format = submatches
        .get_one::<String>("format")
        .map(String::as_str)
        .unwrap_or("text");
    let thresholds = performance_diff_thresholds_from_cli(submatches);
    let baseline = load_metrics(Path::new(baseline_path))?;
    let current = load_metrics(Path::new(current_path))?;
    let report = diff_performance_artifacts(
        &baseline,
        &current,
        Some(baseline_path.to_string()),
        Some(current_path.to_string()),
        thresholds,
    );
    let success = report.summary.regressions == 0;
    match format {
        "json" => println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "command": "perf diff",
                "success": success,
                "report": report,
            }))?
        ),
        _ => println!("{}", render_performance_diff_text(&report)),
    }
    Ok(if success { 0 } else { 1 })
}

pub fn command_doctor(submatches: &ArgMatches) -> Result<i32> {
    let target = required_arg(submatches, "target")?;
    let format = submatches
        .get_one::<String>("format")
        .map(String::as_str)
        .unwrap_or("text");
    match target {
        "runtime" => {
            let doctor = runtime_doctor();
            match format {
                "json" => println!("{}", serde_json::to_string_pretty(&doctor)?),
                _ => {
                    println!("Runtime Doctor");
                    println!();
                    println!("- Playwright available: {}", doctor.available);
                    println!("- Mode: {}", doctor.mode);
                    println!("- Executable: {}", doctor.executable);
                    println!("- Detail: {}", doctor.message);
                }
            }
            Ok(if doctor.available { 0 } else { 1 })
        }
        other => bail!("unsupported doctor target: {}", other),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aexeo_contracts::{AuditArtifact, AuditStatus, PerformanceBudget, PerformanceBudgetReport};

    // --- sanitize_baseline_name ----------------------------------------

    /// The baseline name becomes a filename, so it must be reduced to safe
    /// characters: lowercase alphanumerics plus `.`, `_` and `-`.
    #[test]
    fn sanitize_baseline_name_lowercases_and_keeps_safe_separators() {
        assert_eq!(sanitize_baseline_name("My_Site-1.0"), "my_site-1.0");
        assert_eq!(sanitize_baseline_name("abc"), "abc");
    }

    /// Everything else — spaces, slashes, colons, quotes — collapses to a
    /// single `-`. Without this a name like `site/v2` would create a
    /// subdirectory, and `site v2` two files where one was meant.
    #[test]
    fn sanitize_baseline_name_collapses_unsafe_runs_into_one_dash() {
        assert_eq!(sanitize_baseline_name("site v2"), "site-v2");
        assert_eq!(sanitize_baseline_name("site/v2"), "site-v2");
        assert_eq!(sanitize_baseline_name("site   v2"), "site-v2");
        assert_eq!(sanitize_baseline_name("a/../b"), "a-b");
        assert_eq!(sanitize_baseline_name("C:\\path\\to"), "c-path-to");
    }

    /// Path separators are the reason this function exists, so a name that
    /// looks like a traversal must not survive as one.
    #[test]
    fn sanitize_baseline_name_cannot_produce_a_path_traversal() {
        for name in ["../../etc/passwd", "..", "./..", "a/b/c"] {
            let sanitized = sanitize_baseline_name(name);
            assert!(
                !sanitized.contains('/'),
                "{name:?} produced {sanitized:?}, which is still a path"
            );
            assert!(
                !sanitized.is_empty(),
                "{name:?} must fall back rather than produce an empty name"
            );
        }
    }

    /// Consecutive explicit separators (`-`, `_`, `.`) are collapsed too, so
    /// `a__b` and `a-b` do not become two different files for what the user
    /// means as one name.
    #[test]
    fn sanitize_baseline_name_collapses_repeated_explicit_separators() {
        assert_eq!(sanitize_baseline_name("a__b"), "a_b");
        assert_eq!(sanitize_baseline_name("a--b"), "a-b");
        assert_eq!(sanitize_baseline_name("a..b"), "a.b");
        // The *first* separator in a run wins; later ones are dropped rather
        // than normalised, so `a_-_b` stays `a_b`.
        assert_eq!(sanitize_baseline_name("a_-_b"), "a_b");
    }

    /// Leading and trailing separators are trimmed, so a name like `-site-`
    /// does not produce `-site-.json` — a file that is awkward to reference in
    /// a shell and looks like a flag.
    #[test]
    fn sanitize_baseline_name_trims_leading_and_trailing_separators() {
        assert_eq!(sanitize_baseline_name("-site-"), "site");
        assert_eq!(sanitize_baseline_name("___site___"), "site");
        assert_eq!(sanitize_baseline_name(".site."), "site");
    }

    /// A name that sanitises away to nothing must fall back to a usable
    /// default rather than producing `""`, which would write `.json` and
    /// collide with every other nameless baseline.
    #[test]
    fn sanitize_baseline_name_falls_back_when_nothing_survives() {
        for name in ["", "   ", "///", "---", "..."] {
            assert_eq!(
                sanitize_baseline_name(name),
                "runtime",
                "{name:?} should fall back to the default"
            );
        }
    }

    // --- baseline paths --------------------------------------------------

    /// Both baseline files live under `.aexeo-reports` so they are ignored by
    /// the site's own build and never published.
    #[test]
    fn baseline_paths_live_under_the_reports_directory() {
        let latest = runtime_baseline_latest_path(Path::new("/site"), "prod");
        assert_eq!(
            latest,
            Path::new("/site/.aexeo-reports/prod-runtime-baseline-latest.json")
        );

        let stamped = runtime_baseline_timestamped_path(Path::new("/site"), "prod", 1234);
        assert_eq!(
            stamped,
            Path::new("/site/.aexeo-reports/prod-runtime-baseline-1234.json")
        );
    }

    // --- write_runtime_baseline_artifact --------------------------------

    fn artifact(generated_at: u64) -> AuditArtifact {
        AuditArtifact {
            command: "crawl".to_string(),
            status: AuditStatus::Complete,
            generated_at,
            ..Default::default()
        }
    }

    /// Writing a baseline produces both files, and the timestamped name must
    /// come from the artifact's own `generated_at` so a replayed artifact
    /// does not overwrite a different run's baseline.
    #[test]
    fn write_runtime_baseline_artifact_writes_both_files() {
        let temp = tempfile::tempdir().unwrap();
        let (latest, stamped) =
            write_runtime_baseline_artifact(&artifact(999), temp.path(), "prod", true)
                .expect("write");

        assert!(latest.exists(), "latest baseline missing");
        assert!(stamped.exists(), "timestamped baseline missing");
        assert!(stamped.to_string_lossy().contains("999"), "{stamped:?}");

        let written: AuditArtifact =
            serde_json::from_str(&fs::read_to_string(&stamped).expect("read")).expect("parses");
        assert_eq!(written.generated_at, 999);
    }

    /// `update_latest` is what makes `perf baseline` opt into moving the
    /// baseline. Without it the history is appended to and `latest` must not
    /// move.
    #[test]
    fn write_runtime_baseline_artifact_can_skip_updating_latest() {
        let temp = tempfile::tempdir().unwrap();
        let (latest, stamped) =
            write_runtime_baseline_artifact(&artifact(1), temp.path(), "prod", false)
                .expect("write");

        assert!(stamped.exists(), "the history entry is always written");
        assert!(
            !latest.exists(),
            "latest must not move when update_latest is false"
        );
    }

    // --- load_performance_budget_path -----------------------------------

    #[test]
    fn load_performance_budget_path_reads_a_budget_file() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("budget.json");
        fs::write(&path, r#"{"max_elapsed_ms": 5000, "max_errors": 0}"#).expect("write");

        let (returned_path, budget) =
            load_performance_budget_path(path.clone()).expect("budget loads");
        assert_eq!(returned_path, path);
        assert_eq!(budget.max_elapsed_ms, Some(5000));
        assert_eq!(budget.max_errors, Some(0));
    }

    /// A malformed budget file must be an error, not a silently ignored one —
    /// a typo in a CI budget would otherwise look like "no budget configured"
    /// and every run would pass.
    #[test]
    fn load_performance_budget_path_rejects_a_malformed_budget() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("budget.json");
        fs::write(&path, "{ not json").expect("write");
        assert!(
            load_performance_budget_path(path).is_err(),
            "a malformed budget must not be silently treated as absent"
        );
    }

    #[test]
    fn load_performance_budget_path_errors_on_a_missing_file() {
        let missing = tempfile::tempdir().unwrap().path().join("nope.json");
        assert!(load_performance_budget_path(missing).is_err());
    }

    // --- apply budget and project saved crawl --------------------------------------------

    fn artifact_with_performance(crawl_elapsed_ms: u64, errors: usize) -> AuditArtifact {
        let mut artifact = artifact(1);
        artifact.findings = vec![aexeo_contracts::Finding {
            rule_id: "SEO001".to_string(),
            message: "boom".to_string(),
            path: "index.html".to_string(),
            line: 1,
            column: 1,
            severity: "error".to_string(),
            suggestion: None,
            scope: aexeo_contracts::FindingScope::Page,
            subject: None,
        }];
        artifact.summary.errors = errors;
        artifact.performance = Some(aexeo_contracts::AuditPerformance {
            elapsed_us: crawl_elapsed_ms * 1_000,
            // `max_elapsed_ms` reads `crawl.elapsed_ms` first and falls back to
            // `performance.wall_clock_us`; with no crawl stats attached, the
            // fallback is the only value the budget can see.
            wall_clock_us: crawl_elapsed_ms * 1_000,
            ..Default::default()
        });
        artifact
    }

    /// The budget verdict is what turns a crawl into a CI failure, so it must
    /// be written into the artifact *and* returned. Returning the verdict
    /// without recording it would leave the artifact inconsistent with the
    /// exit code.
    #[test]
    fn apply_performance_budget_records_the_verdict_and_returns_it() {
        let mut artifact = artifact_with_performance(1_000, 0);
        let budget = PerformanceBudget {
            max_elapsed_ms: Some(500),
            ..Default::default()
        };

        let passed =
            apply_performance_budget(&mut artifact, Some(&(PathBuf::from("b.json"), budget)));

        assert!(!passed, "1000ms exceeds a 500ms budget");
        let report = artifact
            .performance
            .as_ref()
            .and_then(|p| p.budget.as_ref())
            .expect("budget report recorded on the artifact");
        assert!(!report.passed);
        assert_eq!(report.budget_path.as_deref(), Some("b.json"));
        assert!(
            !report.violations.is_empty(),
            "a failing budget must record which metric failed"
        );
    }

    /// With no budget configured there is nothing to enforce, so the run
    /// passes and no report is invented.
    #[test]
    fn apply_performance_budget_passes_when_none_is_configured() {
        let mut artifact = artifact_with_performance(999_999, 99);
        assert!(apply_performance_budget(&mut artifact, None));
        assert!(
            artifact
                .performance
                .as_ref()
                .and_then(|p| p.budget.as_ref())
                .is_none(),
            "no budget means no report"
        );
    }

    #[test]
    fn saved_crawl_releases_body_capacity_and_preserves_every_other_json_field() -> Result<()> {
        use aexeo_contracts::{AuditPageSnapshot, AuditSiteSnapshot, CrawlAttestation};
        let mut saved = artifact_with_performance(1_000, 1);
        let budget = PerformanceBudget {
            max_elapsed_ms: Some(500),
            ..Default::default()
        };
        apply_performance_budget(&mut saved, Some(&(PathBuf::from("b.json"), budget)));
        saved.crawl_attestation = Some(CrawlAttestation {
            engine: "http".into(),
            ..Default::default()
        });
        saved.site = Some(AuditSiteSnapshot {
            pages: vec![
                AuditPageSnapshot {
                    route: "/page".into(),
                    raw_html: "private".repeat(150_000),
                    response_headers: [("content-type".into(), "text/html".into())].into(),
                    ..Default::default()
                },
                AuditPageSnapshot {
                    route: "/empty".into(),
                    raw_html: String::with_capacity(4096),
                    ..Default::default()
                },
            ],
            ..Default::default()
        });
        let refusal = render_audit_command_json_with_graph(
            "crawl",
            &saved,
            false,
            None,
            Vec::new(),
            None,
            None,
        )
        .unwrap_err();
        assert_eq!(refusal.to_string(), "command output must omit replay HTML");
        let mut expected = serde_json::to_value(&saved)?;
        expected["site"]["pages"][0]
            .as_object_mut()
            .unwrap()
            .remove("raw_html");
        let pages = saved.site.as_ref().unwrap().pages.as_ptr();
        project_saved_crawl(&mut saved, "json");
        let projected = &saved.site.as_ref().unwrap().pages;
        assert_eq!(projected.as_ptr(), pages);
        assert!(projected.iter().all(|page| page.raw_html.capacity() == 0));
        let graph = serde_json::json!({"page_count": 2});
        let json = render_audit_command_json_with_graph(
            "crawl",
            &saved,
            false,
            Some("crawl.json".into()),
            Vec::new(),
            Some(&graph),
            None,
        )?;
        assert!(json.len() < 16 * 1024);
        let output: serde_json::Value = serde_json::from_str(&json)?;
        assert_eq!(output["artifact"], expected);
        assert_eq!(output["link_graph_summary"], graph);
        Ok(())
    }

    #[test]
    fn text_and_sarif_release_the_whole_site() {
        for format in ["text", "sarif"] {
            let mut saved = artifact_with_performance(1_000, 0);
            saved.site = Some(Default::default());
            project_saved_crawl(&mut saved, format);
            assert!(saved.site.is_none());
            assert!(saved.performance.as_ref().unwrap().budget.is_none());
        }
    }

    // --- performance_diff_thresholds_from_cli ---------------------------

    /// The defaults are 10% relative and 0ms absolute, so a purely relative
    /// regression is caught while sub-10ms noise on a fast run is not.
    #[test]
    fn performance_diff_defaults_are_ten_percent_relative() {
        let thresholds = PerformanceDiffThresholds::default();
        assert_eq!(thresholds.relative_threshold_basis_points, 1_000);
        assert_eq!(thresholds.absolute_threshold, 0);
    }

    // --- budget report plumbing -----------------------------------------

    /// A report that passed must still be recorded with its budget path, so a
    /// passing run can be traced back to the budget it was measured against.
    #[test]
    fn a_passing_budget_is_recorded_with_its_path() {
        let mut artifact = artifact_with_performance(100, 0);
        let budget = PerformanceBudget {
            max_elapsed_ms: Some(500),
            ..Default::default()
        };
        assert!(apply_performance_budget(
            &mut artifact,
            Some(&(PathBuf::from("b.json"), budget))
        ));

        let report: &PerformanceBudgetReport = artifact
            .performance
            .as_ref()
            .and_then(|p| p.budget.as_ref())
            .expect("report present even on a pass");
        assert!(report.passed);
        assert_eq!(report.budget_path.as_deref(), Some("b.json"));
        assert!(report.violations.is_empty(), "{report:?}");
    }
}
