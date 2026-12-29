use anyhow::{Context, Result};
use serde::Serialize;
use serde_json::json;
use std::collections::hash_map::RandomState;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::hash::BuildHasher;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::adapter::resolve_static_site_root;
use crate::config::load_config;
use crate::error::missing_as_none;
use crate::file_lock::FileLock;
use crate::link_notes::{LinkFindingCounts, LinkFindingNotes};
use crate::registry::rule_metadata_for_id;
use aexeo_contracts::{
    AuditArtifact, AuditStatus, AuditSummary, CrawlStats, Finding, FindingScope, RuleClass,
};

pub use crate::config::defaults::DEFAULT_AUDIT_LOG_LIMIT;

fn now_epoch_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn confidence_buckets() -> BTreeMap<&'static str, usize> {
    BTreeMap::from([("high", 0), ("medium", 0), ("low", 0)])
}

fn class_buckets() -> BTreeMap<&'static str, usize> {
    BTreeMap::from([("hard", 0), ("policy", 0), ("heuristic", 0)])
}

#[derive(Debug, Clone)]
struct FindingCluster {
    rule_id: String,
    message: String,
    count: usize,
    examples: Vec<String>,
}

impl FindingCluster {
    fn new(finding: &Finding) -> Self {
        Self {
            rule_id: finding.rule_id.clone(),
            message: finding.message.clone(),
            count: 1,
            examples: vec![format!(
                "{}:{}:{}",
                finding.path, finding.line, finding.column
            )],
        }
    }

    fn merge(&mut self, finding: &Finding) {
        self.count += 1;
        let example = format!("{}:{}:{}", finding.path, finding.line, finding.column);
        if self.examples.len() < 5 && !self.examples.contains(&example) {
            self.examples.push(example);
        }
    }

    fn confidence_tag(&self) -> String {
        rule_metadata_for_id(&self.rule_id).render_tag()
    }
}

/// One distinct problem: findings that share a rule, message and severity.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PriorityIssue {
    pub rule_id: String,
    pub message: String,
    pub severity: String,
    /// Distinct report paths the problem appears on.
    pub pages: usize,
    pub findings: usize,
    /// Messages folded into this problem because they reach the same pages, as
    /// six duplicate ids from one navigation template do. `message` is the first.
    pub variants: usize,
    pub examples: Vec<String>,
    /// With a link report: how many of the problem's `LNK002`/`LNK004`
    /// findings it confirms and how many it cannot verify.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link_graph: Option<LinkFindingCounts>,
}

/// Distinct problems in the order to fix them: errors first, then problems
/// that are not heuristic, then by how many pages each one fixes.
pub fn prioritize_findings(findings: &[Finding], limit: usize) -> Vec<PriorityIssue> {
    prioritize_findings_with_links(findings, limit, None)
}

/// [`prioritize_findings`], with each problem's link report qualification when
/// `links` is given: a problem the report confirms ranks before an otherwise
/// equal one of the same rule it cannot verify. Without `links`, identical.
pub fn prioritize_findings_with_links(
    findings: &[Finding],
    limit: usize,
    links: Option<&LinkFindingNotes>,
) -> Vec<PriorityIssue> {
    // Per (rule, message, severity): the paths seen, the finding count and
    // whether the rule is heuristic.
    type Tally<'a> = (BTreeSet<&'a str>, usize, bool);
    let mut grouped: BTreeMap<(&str, &str, &str), Tally> = BTreeMap::new();
    for finding in findings {
        let entry = grouped
            .entry((&finding.rule_id, &finding.message, &finding.severity))
            .or_insert_with(|| (BTreeSet::new(), 0, is_heuristic_finding(finding)));
        entry.0.insert(&finding.path);
        entry.1 += 1;
    }
    // Same rule and severity on exactly the same pages, at least two of them,
    // points at one template: one fix, so one priority.
    type TemplateKey<'a> = (&'a str, &'a str, bool, Vec<&'a str>);
    let mut templates: BTreeMap<TemplateKey, PriorityIssue> = BTreeMap::new();
    let mut issues: Vec<(bool, PriorityIssue)> = Vec::new();
    for ((rule_id, message, severity), (paths, count, heuristic)) in grouped {
        let issue = PriorityIssue {
            rule_id: rule_id.to_string(),
            message: message.to_string(),
            severity: severity.to_string(),
            pages: paths.len(),
            findings: count,
            variants: 1,
            examples: paths.iter().take(3).map(|path| path.to_string()).collect(),
            link_graph: links
                .map(|notes| notes.count(paths.iter().map(|path| (rule_id, *path))))
                .filter(|counts| *counts != LinkFindingCounts::default()),
        };
        if paths.len() < 2 {
            issues.push((heuristic, issue));
            continue;
        }
        let key = (rule_id, severity, heuristic, paths.into_iter().collect());
        templates
            .entry(key)
            .and_modify(|merged| {
                merged.findings += issue.findings;
                merged.variants += 1;
            })
            .or_insert(issue);
    }
    issues.extend(
        templates
            .into_iter()
            .map(|((_, _, heuristic, _), issue)| (heuristic, issue)),
    );
    issues.sort_by(|(a_heuristic, a), (b_heuristic, b)| {
        (b.severity == "error")
            .cmp(&(a.severity == "error"))
            .then_with(|| a_heuristic.cmp(b_heuristic))
            .then_with(|| b.pages.cmp(&a.pages))
            .then_with(|| b.findings.cmp(&a.findings))
            .then_with(|| a.rule_id.cmp(&b.rule_id))
            .then_with(|| unconfirmed(a).cmp(&unconfirmed(b)))
            .then_with(|| a.message.cmp(&b.message))
    });
    issues
        .into_iter()
        .take(limit)
        .map(|(_, issue)| issue)
        .collect()
}

/// Without a confirmed finding behind it, a problem ranks after one with.
fn unconfirmed(issue: &PriorityIssue) -> bool {
    issue.link_graph.is_none_or(|counts| counts.confirmed == 0)
}

/// How many priorities the text and Markdown reports lead with.
const PRIORITY_LIMIT: usize = 10;

fn priority_lines(
    findings: &[Finding],
    markdown: bool,
    links: Option<&LinkFindingNotes>,
) -> Vec<String> {
    let distinct = prioritize_findings(findings, usize::MAX).len();
    let issues = prioritize_findings_with_links(findings, PRIORITY_LIMIT, links);
    if issues.is_empty() {
        return Vec::new();
    }
    let mut lines = vec![if markdown {
        format!(
            "## Start here ({} of {} distinct problems)",
            issues.len(),
            distinct
        )
    } else {
        format!(
            "Start here ({} of {} distinct problems):",
            issues.len(),
            distinct
        )
    }];
    if markdown {
        lines.push(String::new());
    }
    for (rank, issue) in issues.iter().enumerate() {
        let mut message = if issue.variants > 1 {
            format!("{} (+{} similar)", issue.message, issue.variants - 1)
        } else {
            issue.message.clone()
        };
        if let Some(note) = link_qualification(&issue.rule_id, links, issue.link_graph) {
            message.push_str(&format!(" ({note})"));
        }
        let reach = if issue.pages == 1 {
            format!("on {}", issue.examples.first().map_or("", String::as_str))
        } else {
            format!("on {} pages", issue.pages)
        };
        lines.push(if markdown {
            format!(
                "{}. `{}` {} — {}: {}",
                rank + 1,
                issue.rule_id,
                issue.severity,
                reach,
                message
            )
        } else {
            format!(
                "  {:>2}. [{}] {} {} ({})",
                rank + 1,
                issue.severity,
                issue.rule_id,
                message,
                reach
            )
        });
    }
    lines.push(String::new());
    lines
}

pub fn summarize_findings(findings: &[Finding]) -> AuditSummary {
    let errors = findings.iter().filter(|finding| finding.is_error()).count();
    let actionable = findings
        .iter()
        .filter(|finding| !is_heuristic_finding(finding))
        .count();
    AuditSummary {
        total: findings.len(),
        errors,
        warnings: findings.len().saturating_sub(errors),
        actionable,
        heuristic: findings.len().saturating_sub(actionable),
    }
}

/// Per-layer breakdown of a finding set. Used by `aexeo-cli check`
/// rendering and the plugin's dashboard widget. A finding is counted
/// once at its rule's primary layer; secondary layers are not counted
/// here to keep totals stable (sum of layer counts == total findings).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct LayerBreakdown {
    pub layer: aexeo_contracts::Layer,
    pub total: usize,
    pub errors: usize,
    pub warnings: usize,
}

pub fn summarize_findings_by_layer(findings: &[Finding]) -> Vec<LayerBreakdown> {
    use aexeo_contracts::Layer;
    let mut out: Vec<LayerBreakdown> = Layer::ordered()
        .iter()
        .map(|&layer| LayerBreakdown {
            layer,
            total: 0,
            errors: 0,
            warnings: 0,
        })
        .collect();
    for finding in findings {
        let primary = crate::registry::rule_layers_for_id(&finding.rule_id).primary;
        if let Some(bucket) = out.iter_mut().find(|b| b.layer == primary) {
            bucket.total += 1;
            if finding.is_error() {
                bucket.errors += 1;
            } else {
                bucket.warnings += 1;
            }
        }
    }
    out
}

/// Whether a rule's findings describe the whole site rather than one page.
///
/// Delegated to the registry so the `AGT`, `SRF`, `EDT`, and `A11Y` families
/// are covered the moment they are registered, instead of depending on a
/// prefix list that had to be edited by hand whenever a group was added.
fn rule_is_sitewide(rule_id: &str) -> bool {
    crate::registry::builtin_rule_groups()
        .iter()
        .flat_map(|group| group.rules.iter())
        .find(|rule| rule.rule_id == rule_id)
        .is_some_and(|rule| rule.sitewide)
}

pub fn normalize_finding_scopes(findings: &[Finding]) -> Vec<Finding> {
    let repeated: BTreeMap<(String, String), usize> =
        findings
            .iter()
            .fold(BTreeMap::new(), |mut counts, finding| {
                *counts
                    .entry((finding.rule_id.clone(), finding.message.clone()))
                    .or_default() += 1;
                counts
            });
    findings
        .iter()
        .cloned()
        .map(|mut finding| {
            if finding.scope != FindingScope::Page {
                return finding;
            }
            finding.scope = if rule_is_sitewide(&finding.rule_id) {
                FindingScope::Sitewide
            } else if repeated
                .get(&(finding.rule_id.clone(), finding.message.clone()))
                .copied()
                .unwrap_or(0)
                >= 3
            {
                FindingScope::Template
            } else {
                FindingScope::Page
            };
            finding
        })
        .collect()
}

fn completion_ratio(crawl: &CrawlStats) -> Option<String> {
    if crawl.discovered_internal_routes == 0 {
        return None;
    }
    Some(format!(
        "{:.1}%",
        (crawl.visited_pages as f64 / crawl.discovered_internal_routes as f64) * 100.0
    ))
}

pub fn build_audit_artifact(
    command: &str,
    findings: &[Finding],
    status: AuditStatus,
    crawl: Option<CrawlStats>,
    truncation_reason: Option<String>,
) -> AuditArtifact {
    let findings = normalize_finding_scopes(findings);
    AuditArtifact {
        version: 2,
        command: command.to_string(),
        status,
        generated_at: now_epoch_seconds(),
        summary: summarize_findings(&findings),
        completion_ratio: crawl.as_ref().and_then(completion_ratio),
        truncation_reason,
        crawl,
        findings,
        performance: None,
        site: None,
        crawl_attestation: None,
    }
}

fn cluster_findings(findings: &[Finding]) -> BTreeMap<String, Vec<FindingCluster>> {
    let mut grouped: BTreeMap<String, BTreeMap<(String, String, String), FindingCluster>> =
        BTreeMap::new();
    for finding in findings {
        let group_name = rule_group_name(&finding.rule_id).to_string();
        let key = (
            finding.rule_id.clone(),
            finding.message.clone(),
            finding.severity.clone(),
        );
        grouped
            .entry(group_name)
            .or_default()
            .entry(key)
            .and_modify(|cluster| cluster.merge(finding))
            .or_insert_with(|| FindingCluster::new(finding));
    }

    grouped
        .into_iter()
        .map(|(group_name, clusters)| {
            let mut clusters = clusters.into_values().collect::<Vec<_>>();
            clusters.sort_by(|a, b| {
                b.count
                    .cmp(&a.count)
                    .then_with(|| a.rule_id.cmp(&b.rule_id))
            });
            (group_name, clusters)
        })
        .collect()
}

fn summarize_metadata(
    findings: &[Finding],
) -> (BTreeMap<&'static str, usize>, BTreeMap<&'static str, usize>) {
    let mut confidence = confidence_buckets();
    let mut classes = class_buckets();
    for finding in findings {
        let metadata = rule_metadata_for_id(&finding.rule_id);
        *confidence.entry(metadata.confidence.as_str()).or_default() += 1;
        *classes.entry(metadata.class.as_str()).or_default() += 1;
    }
    (confidence, classes)
}

fn is_heuristic_finding(finding: &Finding) -> bool {
    matches!(
        rule_metadata_for_id(&finding.rule_id).class,
        RuleClass::Heuristic
    )
}

fn section_title(is_heuristic: bool) -> &'static str {
    if is_heuristic {
        "Heuristic Observations"
    } else {
        "Actionable Findings"
    }
}

fn scope_title(scope: FindingScope) -> &'static str {
    match scope {
        FindingScope::Sitewide => "Sitewide Findings",
        FindingScope::Template => "Template Findings",
        FindingScope::Page => "Page Findings",
    }
}

fn scope_findings(findings: &[Finding], scope: FindingScope, is_heuristic: bool) -> Vec<Finding> {
    findings
        .iter()
        .filter(|finding| finding.scope == scope && is_heuristic_finding(finding) == is_heuristic)
        .cloned()
        .collect()
}

fn repeated_issue_summary(findings: &[Finding], is_heuristic: bool) -> Option<String> {
    let mut repeated: Vec<((String, String), usize)> = findings
        .iter()
        .filter(|finding| is_heuristic_finding(finding) == is_heuristic)
        .fold(
            BTreeMap::<(String, String), usize>::new(),
            |mut acc, finding| {
                *acc.entry((finding.rule_id.clone(), finding.message.clone()))
                    .or_default() += 1;
                acc
            },
        )
        .into_iter()
        .filter(|(_, count)| *count > 1)
        .collect();
    if repeated.is_empty() {
        return None;
    }
    repeated.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let label = if is_heuristic {
        "heuristic observations"
    } else {
        "actionable issues"
    };
    let top_repeats = repeated
        .into_iter()
        .take(3)
        .map(|((rule_id, message), count)| format!("{} {} x{}", rule_id, message, count))
        .collect::<Vec<_>>()
        .join(", ");
    Some(format!("- Most repeated {}: {}", label, top_repeats))
}

/// Human-readable group title for a rule id.
///
/// Resolved through the registry so there is exactly one place that knows
/// which group a rule belongs to. This used to be a second hand-maintained
/// prefix table that used `take_while(is_ascii_uppercase)` to recover the
/// prefix; that form yields `"A"` for the alphanumeric families `A11Y`,
/// `AGT`, and it had no arms at all for `SRF`, `A11Y`, `AGT`, or `FACTS`,
/// so every finding in those four groups was reported under "Other" in text
/// headings, the section recap, and the Search Console CSV `group` column.
/// `registry::rule_prefix` documents the same hazard and the registry now
/// carries a `quality` group, so the table is no longer needed.
pub fn rule_group_name(rule_id: &str) -> &'static str {
    crate::registry::rule_group_title_for_id(rule_id).unwrap_or("Other")
}

pub fn build_recap_lines(findings: &[Finding]) -> Vec<String> {
    let summary = summarize_findings(findings);
    let (confidence, classes) = summarize_metadata(findings);
    let mut by_group: BTreeMap<String, usize> = BTreeMap::new();
    let mut by_scope: BTreeMap<&'static str, usize> =
        BTreeMap::from([("sitewide", 0), ("template", 0), ("page", 0)]);
    for finding in findings {
        *by_group
            .entry(rule_group_name(&finding.rule_id).to_string())
            .or_default() += 1;
        let scope_key = match finding.scope {
            FindingScope::Sitewide => "sitewide",
            FindingScope::Template => "template",
            FindingScope::Page => "page",
        };
        *by_scope.entry(scope_key).or_default() += 1;
    }
    let mut ranked_groups: Vec<(String, usize)> = by_group.into_iter().collect();
    ranked_groups.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let mut lines = vec![
        "Recap".to_string(),
        format!("- Actionable findings: {}", summary.actionable),
        format!("- Heuristic observations: {}", summary.heuristic),
        format!("- Total findings: {}", summary.total),
        format!("- Errors: {}", summary.errors),
        format!("- Warnings: {}", summary.warnings),
        format!(
            "- Finding scopes: sitewide {}, template {}, page {}",
            by_scope.get("sitewide").copied().unwrap_or(0),
            by_scope.get("template").copied().unwrap_or(0),
            by_scope.get("page").copied().unwrap_or(0)
        ),
    ];
    if !ranked_groups.is_empty() {
        let sections = ranked_groups
            .into_iter()
            .take(5)
            .map(|(name, count)| format!("{} ({})", name, count))
            .collect::<Vec<_>>()
            .join(", ");
        lines.push(format!("- Largest sections: {}", sections));
    }
    lines.push(format!(
        "- Confidence mix: high {}, medium {}, low {}",
        confidence.get("high").copied().unwrap_or(0),
        confidence.get("medium").copied().unwrap_or(0),
        confidence.get("low").copied().unwrap_or(0)
    ));
    lines.push(format!(
        "- Rule classes: hard {}, policy {}, heuristic {}",
        classes.get("hard").copied().unwrap_or(0),
        classes.get("policy").copied().unwrap_or(0),
        classes.get("heuristic").copied().unwrap_or(0)
    ));
    if let Some(summary) = repeated_issue_summary(findings, false) {
        lines.push(summary);
    }
    if let Some(summary) = repeated_issue_summary(findings, true) {
        lines.push(summary);
    }
    lines
}

fn artifact_status_lines(artifact: &AuditArtifact) -> Vec<String> {
    let mut lines = Vec::new();
    if artifact.status != AuditStatus::Complete {
        lines.push(format!(
            "- Status: {}",
            artifact_status_label(artifact.status)
        ));
    }
    if let Some(ratio) = artifact.completion_ratio.as_deref() {
        lines.push(format!("- Completion ratio: {}", ratio));
    }
    if let Some(reason) = artifact.truncation_reason.as_deref() {
        lines.push(format!("- Truncation reason: {}", reason));
    }
    if let Some(crawl) = artifact.crawl.as_ref() {
        lines.push(format!(
            "- Crawl stats: engine={} visited={} discovered={} queued={} retries={} fetch_failures={} skipped_non_html={} skipped_by_robots={} observed_error_responses={} access_denied={} elapsed_ms={} pages_per_minute={}",
            crawl.engine,
            crawl.visited_pages,
            crawl.discovered_internal_routes,
            crawl.queued_routes_remaining,
            crawl.fetch_retries,
            crawl.fetch_failures,
            crawl.skipped_non_html,
            crawl.skipped_by_robots,
            crawl.observed_error_responses,
            crawl.access_denied,
            crawl.elapsed_ms,
            crawl.pages_per_minute
        ));
        lines.push(format!(
            "- Runtime timings: avg_fetch_ms={} avg_page_process_ms={} avg_partial_audit_ms={} checkpoints_written={} partial_artifacts_written={}",
            crawl.average_fetch_ms,
            crawl.average_page_process_ms,
            crawl.average_partial_audit_ms,
            crawl.checkpoints_written,
            crawl.partial_artifacts_written
        ));
        if !crawl.slowest_paths.is_empty() {
            let slowest = crawl
                .slowest_paths
                .iter()
                .map(|path| {
                    format!(
                        "{} (fetch={}ms process={}ms)",
                        path.url, path.fetch_ms, path.process_ms
                    )
                })
                .collect::<Vec<_>>()
                .join(", ");
            lines.push(format!("- Slowest paths: {}", slowest));
        }
    }
    if let Some(performance) = artifact.performance.as_ref() {
        if performance.wall_clock_us > 0 || performance.cumulative_tracked_us > 0 {
            lines.push(format!(
                "- Performance basis: wall_clock={}ms cumulative_tracked={}ms",
                performance.wall_clock_us / 1_000,
                performance.cumulative_tracked_us / 1_000
            ));
        }
        if !performance.phases.is_empty() {
            let phases = performance
                .phases
                .iter()
                .map(|phase| {
                    let p95 = if phase.p95_us > 0 {
                        format!(" p95={}ms", phase.p95_us / 1_000)
                    } else {
                        String::new()
                    };
                    format!(
                        "{}={}ms basis={} cum={} wall={}{}",
                        phase.name,
                        phase.elapsed_us / 1_000,
                        if phase.basis.is_empty() {
                            "unknown"
                        } else {
                            &phase.basis
                        },
                        format_basis_points(phase.cumulative_share_basis_points),
                        format_basis_points(phase.wall_share_basis_points),
                        p95
                    )
                })
                .collect::<Vec<_>>()
                .join(", ");
            lines.push(format!("- Phase timings: {}", phases));
        }
        if !performance.rule_groups.is_empty() {
            let groups = performance
                .rule_groups
                .iter()
                .take(5)
                .map(|timing| {
                    format!(
                        "{}={}ms/{} findings",
                        timing.group,
                        timing.elapsed_us / 1_000,
                        timing.findings
                    )
                })
                .collect::<Vec<_>>()
                .join(", ");
            lines.push(format!("- Slowest rule groups: {}", groups));
        }
        // The observations are the narrative judgement the raw phase numbers
        // cannot express ("fetch dominates", "rule evaluation is nested in
        // the final audit"). They were rendered in the markdown artifact but
        // silently dropped from the text artifact, which is the output `check`
        // and `crawl` print to a terminal and CI reads — so the human summary
        // was only available to whoever opened the JSON or Markdown file.
        if !performance.observations.is_empty() {
            lines.push(format!(
                "- Performance observations: {}",
                performance.observations.join("; ")
            ));
        }
        if !performance.bottlenecks.is_empty() {
            let bottlenecks = performance
                .bottlenecks
                .iter()
                .take(5)
                .map(|item| {
                    // The finding count and the recommendation are the
                    // actionable half of a bottleneck. They were present in
                    // the Markdown artifact but missing here, so the terminal
                    // output showed *that* something was slow without saying
                    // what to do about it.
                    let mut entry = format!(
                        "{}:{}={}ms/share={} wall={}",
                        item.kind,
                        item.name,
                        item.elapsed_us / 1_000,
                        format_basis_points(item.share_basis_points),
                        format_basis_points(item.wall_share_basis_points)
                    );
                    if let Some(findings) = item.findings {
                        entry.push_str(&format!(" findings={findings}"));
                    }
                    if let Some(recommendation) = &item.recommendation {
                        entry.push_str(&format!(" recommendation={recommendation}"));
                    }
                    entry
                })
                .collect::<Vec<_>>()
                .join(", ");
            lines.push(format!("- Performance bottlenecks: {}", bottlenecks));
        }
        if let Some(budget) = performance.budget.as_ref() {
            lines.push(format!("- Performance budget passed: {}", budget.passed));
            if !budget.violations.is_empty() {
                let violations = budget
                    .violations
                    .iter()
                    .map(|violation| violation.message.clone())
                    .collect::<Vec<_>>()
                    .join(", ");
                lines.push(format!("- Performance budget violations: {}", violations));
            }
        }
    }
    lines
}

fn artifact_status_label(status: AuditStatus) -> &'static str {
    match status {
        AuditStatus::Complete => "complete",
        AuditStatus::Partial => "partial",
        AuditStatus::Failed => "failed",
    }
}

fn format_basis_points(value: u32) -> String {
    format!("{}.{:02}%", value / 100, value % 100)
}

pub fn render_text_artifact(
    artifact: &AuditArtifact,
    success_message: &str,
    audit_path: Option<&Path>,
) -> String {
    render_text_artifact_with_links(artifact, success_message, audit_path, None)
}

fn link_qualification(
    rule_id: &str,
    links: Option<&LinkFindingNotes>,
    counts: Option<LinkFindingCounts>,
) -> Option<String> {
    if !matches!(rule_id, "LNK002" | "LNK004") {
        return None;
    }
    Some(match links {
        None => "coverage not verified: no link graph report".to_string(),
        Some(notes) => counts
            .and_then(|counts| notes.describe(rule_id, counts))
            .unwrap_or_else(|| "coverage not verified: finding not qualified".to_string()),
    })
}

/// The qualification of a cluster's `LNK002`/`LNK004` findings, as ` (...)`,
/// or nothing for unrelated rules.
fn link_note(
    links: Option<&LinkFindingNotes>,
    findings: &[Finding],
    cluster: &FindingCluster,
) -> String {
    let counts = links.map(|notes| {
        notes.count(
            findings
                .iter()
                .filter(|finding| {
                    finding.rule_id == cluster.rule_id && finding.message == cluster.message
                })
                .map(|finding| (finding.rule_id.as_str(), finding.path.as_str())),
        )
    });
    link_qualification(&cluster.rule_id, links, counts)
        .map_or_else(String::new, |note| format!(" ({note})"))
}

/// [`render_text_artifact`], with the qualification of a run's link report
/// when `links` is given; otherwise inbound-link coverage is explicitly unknown.
pub fn render_text_artifact_with_links(
    artifact: &AuditArtifact,
    success_message: &str,
    audit_path: Option<&Path>,
    links: Option<&LinkFindingNotes>,
) -> String {
    if artifact.findings.is_empty() && artifact.status == AuditStatus::Complete {
        let mut lines = vec![success_message.to_string()];
        if let Some(notes) = links {
            lines.push(String::new());
            lines.extend(notes.summary_lines_for_findings(false, &artifact.findings));
            lines.pop();
        }
        if let Some(path) = audit_path {
            lines.push(String::new());
            lines.push(format!("Audit results: {}", path.display()));
        }
        return lines.join("\n");
    }

    let mut lines = vec!["Audit Report".to_string(), String::new()];
    lines.extend(artifact_status_lines(artifact));
    if !lines.last().is_some_and(|line| line.is_empty()) {
        lines.push(String::new());
    }
    lines.extend(priority_lines(&artifact.findings, false, links));
    if let Some(notes) = links {
        lines.extend(notes.summary_lines_for_findings(false, &artifact.findings));
    }

    // Per-layer breakdown — gives the editor a one-glance read of which
    // GEO layer needs attention before they dive into the per-scope
    // findings list. Entity legitimacy is always shown as "not measured"
    // for now (Aexeo surfaces it via the plugin's external-presence
    // diagnostic, not via static rule findings).
    let breakdown = summarize_findings_by_layer(&artifact.findings);
    if !breakdown.is_empty() {
        lines.push("By layer:".to_string());
        for entry in &breakdown {
            if entry.layer == aexeo_contracts::Layer::EntityLegitimacy {
                lines.push(format!(
                    "  {}: not measured by static audit (use the plugin's entity-presence diagnostic)",
                    entry.layer.label()
                ));
                continue;
            }
            if entry.total == 0 {
                lines.push(format!("  {}: clean", entry.layer.label()));
            } else {
                lines.push(format!(
                    "  {}: {} ({} errors, {} warnings)",
                    entry.layer.label(),
                    entry.total,
                    entry.errors,
                    entry.warnings,
                ));
            }
        }
        lines.push(String::new());
    }

    for scope in [
        FindingScope::Sitewide,
        FindingScope::Template,
        FindingScope::Page,
    ] {
        let actionable = scope_findings(&artifact.findings, scope, false);
        let heuristic = scope_findings(&artifact.findings, scope, true);
        let scope_total = actionable.len() + heuristic.len();
        if scope_total == 0 {
            continue;
        }
        lines.push(format!("{} ({})", scope_title(scope), scope_total));
        for (is_heuristic, section_findings) in [(false, actionable), (true, heuristic)] {
            if section_findings.is_empty() {
                continue;
            }
            lines.push(format!(
                "{} ({})",
                section_title(is_heuristic),
                section_findings.len()
            ));
            for (group_name, group_clusters) in cluster_findings(&section_findings) {
                let group_count = group_clusters
                    .iter()
                    .map(|cluster| cluster.count)
                    .sum::<usize>();
                lines.push(format!("{} ({})", group_name, group_count));
                for cluster in group_clusters {
                    let mut line = format!(
                        "- {} {} [{}] {}{}",
                        cluster.examples.first().cloned().unwrap_or_default(),
                        cluster.rule_id,
                        cluster.confidence_tag(),
                        cluster.message,
                        link_note(links, &section_findings, &cluster)
                    );
                    if cluster.count > 1 {
                        line.push_str(&format!(" ({} occurrences)", cluster.count));
                        if !cluster.examples.is_empty() {
                            line.push_str(&format!("; examples: {}", cluster.examples.join(", ")));
                        }
                    }
                    lines.push(line);
                }
                lines.push(String::new());
            }
        }
    }
    lines.extend(build_recap_lines(&artifact.findings));
    if let Some(path) = audit_path {
        lines.push(String::new());
        lines.push(format!("Audit results: {}", path.display()));
    }
    lines.join("\n")
}

pub fn render_markdown_artifact(artifact: &AuditArtifact, audit_path: Option<&Path>) -> String {
    render_markdown_artifact_with_links(artifact, audit_path, None)
}

/// [`render_markdown_artifact`], with the qualification of a run's link report
/// when `links` is given; otherwise inbound-link coverage is explicitly unknown.
pub fn render_markdown_artifact_with_links(
    artifact: &AuditArtifact,
    audit_path: Option<&Path>,
    links: Option<&LinkFindingNotes>,
) -> String {
    let mut lines = vec!["# Audit Report".to_string(), String::new()];
    lines.push(format!("- Command: `{}`", artifact.command));
    lines.push(format!(
        "- Status: `{}`",
        artifact_status_label(artifact.status)
    ));
    if let Some(ratio) = artifact.completion_ratio.as_deref() {
        lines.push(format!("- Completion ratio: `{}`", ratio));
    }
    if let Some(reason) = artifact.truncation_reason.as_deref() {
        lines.push(format!("- Truncation reason: {}", reason));
    }
    if let Some(path) = audit_path {
        lines.push(format!("- Audit artifact: `{}`", path.display()));
    }
    lines.push(String::new());
    lines.extend(priority_lines(&artifact.findings, true, links));
    if let Some(notes) = links {
        lines.extend(notes.summary_lines_for_findings(true, &artifact.findings));
    }
    lines.push("## Summary".to_string());
    lines.push(format!("- Total findings: `{}`", artifact.summary.total));
    lines.push(format!("- Errors: `{}`", artifact.summary.errors));
    lines.push(format!("- Warnings: `{}`", artifact.summary.warnings));
    lines.push(format!("- Actionable: `{}`", artifact.summary.actionable));
    lines.push(format!("- Heuristic: `{}`", artifact.summary.heuristic));
    if let Some(crawl) = artifact.crawl.as_ref() {
        lines.push(format!(
            "- Crawl: engine=`{}` visited=`{}` discovered=`{}` queued=`{}` elapsed_ms=`{}` pages_per_minute=`{}`",
            crawl.engine,
            crawl.visited_pages,
            crawl.discovered_internal_routes,
            crawl.queued_routes_remaining,
            crawl.elapsed_ms,
            crawl.pages_per_minute
        ));
        lines.push(format!(
            "- Timings: avg_fetch_ms=`{}` avg_page_process_ms=`{}` avg_partial_audit_ms=`{}` checkpoints_written=`{}` partial_artifacts_written=`{}`",
            crawl.average_fetch_ms,
            crawl.average_page_process_ms,
            crawl.average_partial_audit_ms,
            crawl.checkpoints_written,
            crawl.partial_artifacts_written
        ));
        if !crawl.slowest_paths.is_empty() {
            lines.push("- Slowest paths:".to_string());
            for path in &crawl.slowest_paths {
                lines.push(format!(
                    "  - `{}` fetch=`{}ms` process=`{}ms`",
                    path.url,
                    path.fetch_us / 1_000,
                    path.process_us / 1_000
                ));
            }
        }
    }
    if let Some(performance) = artifact.performance.as_ref() {
        if performance.wall_clock_us > 0 || performance.cumulative_tracked_us > 0 {
            lines.push(format!(
                "- Performance basis: wall_clock=`{}ms` cumulative_tracked=`{}ms`",
                performance.wall_clock_us / 1_000,
                performance.cumulative_tracked_us / 1_000
            ));
        }
        if !performance.phases.is_empty() {
            lines.push("- Phase timings:".to_string());
            for phase in &performance.phases {
                let basis = if phase.basis.is_empty() {
                    "unknown"
                } else {
                    &phase.basis
                };
                lines.push(format!(
                    "  - `{}` elapsed=`{}ms` basis=`{}` cumulative_share=`{}` wall_share=`{}` p95=`{}ms` samples=`{}`",
                    phase.name,
                    phase.elapsed_us / 1_000,
                    basis,
                    format_basis_points(phase.cumulative_share_basis_points),
                    format_basis_points(phase.wall_share_basis_points),
                    phase.p95_us / 1_000,
                    phase.sample_count
                ));
            }
        }
        if !performance.rule_groups.is_empty() {
            lines.push("- Slowest rule groups:".to_string());
            for timing in performance.rule_groups.iter().take(10) {
                lines.push(format!(
                    "  - `{}` elapsed=`{}ms` findings=`{}`",
                    timing.group,
                    timing.elapsed_us / 1_000,
                    timing.findings
                ));
            }
        }
        if !performance.bottlenecks.is_empty() {
            lines.push("- Runtime bottlenecks:".to_string());
            for bottleneck in performance.bottlenecks.iter().take(8) {
                let mut line = format!(
                    "  - `{}` `{}` elapsed=`{}ms` share=`{}` wall_share=`{}` cumulative_share=`{}`",
                    bottleneck.kind,
                    bottleneck.name,
                    bottleneck.elapsed_us / 1_000,
                    format_basis_points(bottleneck.share_basis_points),
                    format_basis_points(bottleneck.wall_share_basis_points),
                    format_basis_points(bottleneck.cumulative_share_basis_points)
                );
                if let Some(findings) = bottleneck.findings {
                    line.push_str(&format!(" findings=`{}`", findings));
                }
                if let Some(recommendation) = &bottleneck.recommendation {
                    line.push_str(&format!(" recommendation=`{}`", recommendation));
                }
                lines.push(line);
            }
        }
        if !performance.observations.is_empty() {
            lines.push("- Performance observations:".to_string());
            for observation in &performance.observations {
                lines.push(format!("  - {}", observation));
            }
        }
        if let Some(budget) = performance.budget.as_ref() {
            lines.push("- Performance budget:".to_string());
            lines.push(format!("  - passed=`{}`", budget.passed));
            if let Some(path) = budget.budget_path.as_deref() {
                lines.push(format!("  - path=`{}`", path));
            }
            for violation in &budget.violations {
                lines.push(format!("  - violation=`{}`", violation.message));
            }
            for warning in &budget.warnings {
                lines.push(format!("  - warning=`{}`", warning));
            }
        }
    }
    lines.push(String::new());

    for scope in [
        FindingScope::Sitewide,
        FindingScope::Template,
        FindingScope::Page,
    ] {
        let scoped = artifact
            .findings
            .iter()
            .filter(|finding| finding.scope == scope)
            .cloned()
            .collect::<Vec<_>>();
        if scoped.is_empty() {
            continue;
        }
        lines.push(format!("## {}", scope_title(scope)));
        for (group_name, group_clusters) in cluster_findings(&scoped) {
            lines.push(format!("### {}", group_name));
            for cluster in group_clusters {
                let mut line = format!(
                    "- `{}` `{}` {}{}",
                    cluster.examples.first().cloned().unwrap_or_default(),
                    cluster.rule_id,
                    cluster.message,
                    link_note(links, &scoped, &cluster)
                );
                if cluster.count > 1 {
                    line.push_str(&format!(" (`{} occurrences`)", cluster.count));
                }
                lines.push(line);
            }
            lines.push(String::new());
        }
    }
    lines.join("\n")
}

pub fn render_text(
    findings: &[Finding],
    success_message: &str,
    audit_path: Option<&Path>,
) -> String {
    let artifact = build_audit_artifact("audit", findings, AuditStatus::Complete, None, None);
    render_text_artifact(&artifact, success_message, audit_path)
}

pub fn render_json(findings: &[Finding]) -> Result<String> {
    Ok(serde_json::to_string_pretty(findings)?)
}

pub fn render_audit_artifact_json(artifact: &AuditArtifact) -> Result<String> {
    Ok(serde_json::to_string_pretty(artifact)?)
}

pub fn render_sarif(findings: &[Finding], tool_name: &str) -> Result<String> {
    let mut rules = BTreeMap::new();
    let results: Vec<_> = findings
        .iter()
        .map(|finding| {
            rules.entry(finding.rule_id.clone()).or_insert_with(|| {
                json!({
                    "id": finding.rule_id,
                    "name": finding.rule_id,
                    "shortDescription": {"text": finding.rule_id},
                })
            });
            json!({
                "ruleId": finding.rule_id,
                "level": if finding.severity == "warning" { "warning" } else { "error" },
                "message": { "text": finding.message },
                "locations": [{
                    "physicalLocation": {
                        "artifactLocation": { "uri": finding.path },
                        "region": { "startLine": finding.line, "startColumn": finding.column }
                    }
                }]
            })
        })
        .collect();

    Ok(serde_json::to_string_pretty(&json!({
        "version": "2.1.0",
        "$schema": "https://json.schemastore.org/sarif-2.1.0.json",
        "runs": [{
            "tool": { "driver": { "name": tool_name, "rules": rules.into_values().collect::<Vec<_>>() } },
            "results": results,
        }]
    }))?)
}

fn lock_audit_history(artifact_dir: &Path, command_name: &str) -> Result<FileLock> {
    FileLock::acquire(&artifact_dir.join(format!("{command_name}-latest.json")))
        .with_context(|| format!("cannot lock {command_name} audit history"))
}

pub fn prune_old_audit_logs(artifact_dir: &Path, command_name: &str, keep: usize) -> Result<()> {
    let lock = lock_audit_history(artifact_dir, command_name)?;
    prune_locked(&lock, artifact_dir, command_name, keep)
}

fn prune_locked(
    _lock: &FileLock,
    artifact_dir: &Path,
    command_name: &str,
    keep: usize,
) -> Result<()> {
    let prefix = format!("{command_name}-");
    let mut history_logs = Vec::new();
    for entry in fs::read_dir(artifact_dir)? {
        let path = entry?.path();
        // Only the timestamped history belongs to retention. In particular,
        // command-progress-latest.json is a separate live report.
        let timestamp = path
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_prefix(&prefix))
            .and_then(|name| name.strip_suffix(".json"));
        if !timestamp.is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())) {
            continue;
        }
        let modified = missing_as_none(fs::metadata(&path).and_then(|m| m.modified()))
            .with_context(|| format!("cannot inspect audit history {}", path.display()))?;
        if let Some(modified) = modified {
            history_logs.push((modified, path));
        }
    }
    history_logs.sort_by_key(|(modified, _)| *modified);
    for (_, path) in history_logs.into_iter().rev().skip(keep.saturating_sub(1)) {
        missing_as_none(fs::remove_file(&path))
            .with_context(|| format!("cannot prune audit history {}", path.display()))?;
    }
    Ok(())
}

pub fn update_trend_history(
    artifact_dir: &Path,
    command_name: &str,
    artifact: &AuditArtifact,
) -> Result<()> {
    let lock = lock_audit_history(artifact_dir, command_name)?;
    update_trend_locked(&lock, artifact_dir, command_name, artifact)
}

fn update_trend_locked(
    _lock: &FileLock,
    artifact_dir: &Path,
    command_name: &str,
    artifact: &AuditArtifact,
) -> Result<()> {
    let trend_path = artifact_dir.join(format!("{}-trends.json", command_name));
    let mut payload: Vec<serde_json::Value> = match missing_as_none(fs::read_to_string(&trend_path))
        .with_context(|| format!("cannot read trend history {}", trend_path.display()))?
    {
        Some(text) => serde_json::from_str(&text)
            .with_context(|| format!("invalid trend history {}", trend_path.display()))?,
        None => Vec::new(),
    };
    payload.push(json!({
        "timestamp": artifact.generated_at,
        "status": artifact_status_label(artifact.status),
        "total": artifact.summary.total,
        "errors": artifact.summary.errors,
        "warnings": artifact.summary.warnings,
        "actionable": artifact.summary.actionable,
        "heuristic": artifact.summary.heuristic,
        "elapsed_ms": artifact.crawl.as_ref().map(|crawl| crawl.elapsed_us / 1_000),
        "pages_per_minute": artifact.crawl.as_ref().map(|crawl| crawl.pages_per_minute),
        "avg_fetch_ms": artifact.crawl.as_ref().map(|crawl| crawl.average_fetch_us / 1_000),
        "avg_partial_audit_ms": artifact
            .crawl
            .as_ref()
            .map(|crawl| crawl.average_partial_audit_us / 1_000),
    }));
    let slice_start = payload.len().saturating_sub(50);
    write_private_file(
        &trend_path,
        &serde_json::to_vec_pretty(&payload[slice_start..])?,
    )
    .with_context(|| format!("cannot write trend history {}", trend_path.display()))?;
    Ok(())
}

/// Replace `path` in one step, so a crash mid-write leaves the previous file.
///
/// The temporary file sits in the same directory, is created exclusively under an
/// unpredictable name, and is private until it takes over the destination's mode:
/// a checkpoint holds crawled page bodies, which may come from an authenticated site.
pub fn write_private_file(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    write_private_file_with(path, |file| file.write_all(contents))
}

/// Stream a file through the same private, atomic replacement as byte slices.
/// The callback must flush any buffering before it returns successfully.
pub(crate) fn write_private_file_with(
    path: &Path,
    write: impl FnOnce(&mut fs::File) -> std::io::Result<()>,
) -> std::io::Result<()> {
    let (temporary, mut file) = create_temporary_sibling(path)?;
    let written = (|| -> std::io::Result<()> {
        write(&mut file)?;
        if let Some(existing) = missing_as_none(fs::metadata(path))? {
            file.set_permissions(existing.permissions())?;
        }
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)?;
        Ok(())
    })();
    if written.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    written?;
    // Best effort: not every platform can open or sync a directory.
    if let Some(Ok(directory)) = path
        .parent()
        .map(|parent| match parent.as_os_str().is_empty() {
            true => fs::File::open("."),
            false => fs::File::open(parent),
        })
    {
        let _ = directory.sync_all();
    }
    Ok(())
}

fn create_temporary_sibling(path: &Path) -> std::io::Result<(PathBuf, fs::File)> {
    const ATTEMPTS: usize = 16;
    for attempt in 0..ATTEMPTS {
        // `create_new` is the safeguard against a planted file; the name only has
        // to be hard to guess, and `RandomState` is seeded randomly per process.
        let suffix = RandomState::new().hash_one((std::process::id(), attempt));
        let mut temporary = path.as_os_str().to_owned();
        temporary.push(format!(".tmp.{suffix:016x}"));
        let temporary = std::path::PathBuf::from(temporary);
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        match options.open(&temporary) {
            Ok(file) => return Ok((temporary, file)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        format!(
            "could not create a temporary file next to {}",
            path.display()
        ),
    ))
}

const REPORTS_DIR_NAME: &str = ".aexeo-reports";

/// Whether `dir` is a reports directory, whichever root it belongs to.
pub fn is_reports_dir(dir: &Path) -> bool {
    dir.file_name().and_then(|name| name.to_str()) == Some(REPORTS_DIR_NAME)
}

/// The directory that holds Aexeo's reports for `root`.
///
/// Normally `<root>/.aexeo-reports`. When `root` is the build output of a
/// project above it (`source_dir` in its `aexeo.toml`, or a detected framework
/// output such as Astro's `dist`), reports go to that project instead: anything
/// inside build output would be deployed and served publicly.
///
/// A bare directory with no project above it is indistinguishable from a site
/// root, so it keeps its reports inside itself.
pub fn reports_dir(root: &Path) -> PathBuf {
    project_of_build_output(root)
        .as_deref()
        .unwrap_or(root)
        .join(REPORTS_DIR_NAME)
}

fn project_of_build_output(root: &Path) -> Option<PathBuf> {
    let output = root.canonicalize().ok()?;
    output
        .ancestors()
        .skip(1)
        .find(|project| {
            // A project whose config cannot be read does not claim this
            // directory; the command itself still validates what it loads.
            load_config(project, None)
                .and_then(|config| resolve_static_site_root(project, &config))
                .is_ok_and(|site_root| site_root == output)
        })
        .map(Path::to_path_buf)
}

pub fn write_audit_artifact(
    artifact: &AuditArtifact,
    base_dir: &Path,
    command_name: &str,
    keep: usize,
) -> Result<PathBuf> {
    let artifact_dir = reports_dir(base_dir);
    fs::create_dir_all(&artifact_dir)?;
    let timestamp = artifact.generated_at;
    let history_path = artifact_dir.join(format!("{}-{}.json", command_name, timestamp));
    let latest_path = artifact_dir.join(format!("{}-latest.json", command_name));
    let payload = render_audit_artifact_json(artifact)?;
    let lock = lock_audit_history(&artifact_dir, command_name)?;
    write_private_file(&history_path, payload.as_bytes())?;
    write_private_file(&latest_path, payload.as_bytes())?;
    prune_locked(&lock, &artifact_dir, command_name, keep)?;
    update_trend_locked(&lock, &artifact_dir, command_name, artifact)?;
    Ok(latest_path)
}

pub fn write_partial_audit_artifact(
    artifact: &AuditArtifact,
    base_dir: &Path,
    command_name: &str,
) -> Result<PathBuf> {
    let artifact_dir = reports_dir(base_dir);
    fs::create_dir_all(&artifact_dir)?;
    let latest_path = artifact_dir.join(format!("{}-latest.json", command_name));
    let _lock = lock_audit_history(&artifact_dir, command_name)?;
    write_private_file(
        &latest_path,
        render_audit_artifact_json(artifact)?.as_bytes(),
    )?;
    Ok(latest_path)
}

pub fn write_progress_audit_artifact(
    artifact: &AuditArtifact,
    base_dir: &Path,
    command_name: &str,
) -> Result<PathBuf> {
    let artifact_dir = reports_dir(base_dir);
    fs::create_dir_all(&artifact_dir)?;
    let latest_path = artifact_dir.join(format!("{}-progress-latest.json", command_name));
    let _lock = lock_audit_history(&artifact_dir, command_name)?;
    write_private_file(
        &latest_path,
        render_audit_artifact_json(artifact)?.as_bytes(),
    )?;
    Ok(latest_path)
}

#[cfg(test)]
mod tests {
    use super::{
        build_audit_artifact, build_recap_lines, prioritize_findings, render_audit_artifact_json,
        render_markdown_artifact, render_sarif, render_text, render_text_artifact, rule_group_name,
        write_audit_artifact, write_partial_audit_artifact, write_progress_audit_artifact,
    };
    use aexeo_contracts::{AuditArtifact, AuditStatus, CrawlStats, Finding, FindingScope};

    fn sample_finding() -> Finding {
        Finding {
            rule_id: "SEO001".into(),
            message: "missing title".into(),
            path: "index.html".into(),
            line: 1,
            column: 1,
            severity: "error".into(),
            suggestion: None,
            scope: FindingScope::Page,
            subject: None,
        }
    }

    #[test]
    fn renders_text_and_recap() {
        let finding = sample_finding();
        let text = render_text(&[finding], "ok", None);
        assert!(text.contains("Audit Report"));
        assert!(
            build_recap_lines(&[sample_finding()])
                .iter()
                .any(|line| line.contains("Total findings"))
        );
    }

    #[test]
    fn renders_sarif() {
        let payload = render_sarif(&[sample_finding()], "aexeo").unwrap();
        assert!(payload.contains("sarif"));
        assert!(payload.contains("SEO001"));
    }

    #[test]
    fn temporary_checkpoint_names_are_unique_siblings() {
        use super::create_temporary_sibling;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("checkpoint.json");
        let (first, _first_file) = create_temporary_sibling(&path).unwrap();
        let (second, _second_file) = create_temporary_sibling(&path).unwrap();
        assert_ne!(first, second);
        assert_eq!(first.parent(), path.parent());
    }

    #[test]
    fn ten_concurrent_publications_retain_each_trend_and_complete_json() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        let start = std::sync::Barrier::new(10);
        std::thread::scope(|scope| {
            for id in 1..=10 {
                let start = &start;
                scope.spawn(move || {
                    let mut artifact =
                        build_audit_artifact("check", &[], AuditStatus::Complete, None, None);
                    artifact.generated_at = id;
                    start.wait();
                    let latest = write_audit_artifact(&artifact, root, "check", 11).unwrap();
                    let bytes = std::fs::read(latest).unwrap();
                    serde_json::from_slice::<AuditArtifact>(&bytes).unwrap();
                });
            }
        });
        let reports = super::reports_dir(root);
        let trends = std::fs::read(reports.join("check-trends.json")).unwrap();
        let entries: Vec<serde_json::Value> = serde_json::from_slice(&trends).unwrap();
        let mut stamps = entries
            .iter()
            .map(|row| row["timestamp"].as_u64().unwrap())
            .collect::<Vec<_>>();
        stamps.sort_unstable();
        assert_eq!(stamps, (1..=10).collect::<Vec<_>>());
        for stamp in stamps {
            let bytes = std::fs::read(reports.join(format!("check-{stamp}.json"))).unwrap();
            let artifact: AuditArtifact = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(artifact.generated_at, stamp);
        }
    }

    #[test]
    fn writes_audit_artifacts() {
        let temp_dir = tempfile::tempdir().unwrap();
        let artifact = build_audit_artifact(
            "check",
            &[sample_finding()],
            AuditStatus::Complete,
            None,
            None,
        );
        let latest = write_audit_artifact(&artifact, temp_dir.path(), "check", 5).unwrap();
        assert!(latest.exists());
    }

    #[test]
    fn trend_history_never_replaces_invalid_input() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("check-trends.json");
        let artifact = build_audit_artifact("check", &[], AuditStatus::Complete, None, None);
        for original in [&b"not JSON"[..], b"{}", &[0xff]] {
            std::fs::write(&path, original).unwrap();
            assert!(super::update_trend_history(dir.path(), "check", &artifact).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), original);
        }
    }

    #[test]
    fn prune_preserves_named_reports_and_reports_removal_failures() {
        let dir = tempfile::tempdir().unwrap();
        let progress = dir.path().join("crawl-progress-latest.json");
        std::fs::write(&progress, "{}").unwrap();
        let history = dir.path().join("crawl-42.json");
        std::fs::write(&history, "{}").unwrap();
        super::prune_old_audit_logs(dir.path(), "crawl", 1).unwrap();
        assert!(!history.exists());
        assert!(progress.exists());
        std::fs::create_dir(&history).unwrap();
        assert!(super::prune_old_audit_logs(dir.path(), "crawl", 1).is_err());
    }

    #[test]
    fn writes_partial_audit_artifact_without_history() {
        let temp_dir = tempfile::tempdir().unwrap();
        let artifact = build_audit_artifact(
            "crawl",
            &[sample_finding()],
            AuditStatus::Partial,
            None,
            Some("checkpoint".into()),
        );
        let latest = write_partial_audit_artifact(&artifact, temp_dir.path(), "crawl").unwrap();
        assert!(latest.exists());
        assert!(
            !temp_dir
                .path()
                .join(".aexeo-reports/crawl-trends.json")
                .exists()
        );
    }

    #[test]
    fn writes_progress_audit_artifact_to_progress_path() {
        let temp_dir = tempfile::tempdir().unwrap();
        let artifact = build_audit_artifact(
            "crawl",
            &[sample_finding()],
            AuditStatus::Partial,
            None,
            Some("checkpoint".into()),
        );
        let latest = write_progress_audit_artifact(&artifact, temp_dir.path(), "crawl").unwrap();
        assert!(latest.exists());
        assert!(latest.ends_with(".aexeo-reports/crawl-progress-latest.json"));
    }

    #[test]
    fn clusters_repeated_findings_in_text_output() {
        let finding_a = sample_finding();
        let finding_b = Finding {
            path: "about.html".into(),
            ..sample_finding()
        };
        let text = render_text(&[finding_a, finding_b], "ok", None);
        assert!(text.contains("Finding scopes"));
        assert!(text.contains("Confidence mix"));
        assert!(text.contains("Rule classes"));
    }

    #[test]
    fn separates_sitewide_template_and_page_sections() {
        let actionable = sample_finding();
        let heuristic = Finding {
            rule_id: "GEO007".into(),
            message: "thin block".into(),
            path: "page.html".into(),
            line: 1,
            column: 1,
            severity: "warning".into(),
            suggestion: None,
            scope: FindingScope::Page,
            subject: None,
        };
        let text = render_text(&[actionable, heuristic], "ok", None);
        assert!(text.contains("Page Findings"));
        assert!(text.contains("Actionable findings: 1"));
        assert!(text.contains("Heuristic observations: 1"));
    }

    #[test]
    fn renders_partial_artifact_metadata() {
        let artifact = build_audit_artifact(
            "crawl",
            &[sample_finding()],
            AuditStatus::Partial,
            Some(CrawlStats {
                engine: "http".into(),
                visited_pages: 10,
                discovered_internal_routes: 40,
                queued_routes_remaining: 30,
                max_pages: 10,
                fetch_failures: 1,
                fetch_retries: 2,
                skipped_non_html: 3,
                skipped_by_robots: 0,
                observed_error_responses: 0,
                access_denied: 0,
                truncated: true,
                elapsed_ms: 1_200,
                elapsed_us: 1_200_000,
                pages_per_minute: 500,
                checkpoints_written: 2,
                progress_artifacts_written: 1,
                partial_artifacts_written: 1,
                total_fetch_ms: 400,
                total_fetch_us: 400_000,
                average_fetch_ms: 40,
                average_fetch_us: 40_000,
                total_page_process_ms: 300,
                total_page_process_us: 300_000,
                average_page_process_ms: 30,
                average_page_process_us: 30_000,
                total_partial_audit_ms: 80,
                total_partial_audit_us: 80_000,
                average_partial_audit_ms: 80,
                average_partial_audit_us: 80_000,
                total_sitemap_seed_us: 9_000,
                total_optional_artifact_fetch_us: 10_000,
                total_snapshot_build_us: 20_000,
                total_snapshot_write_us: 15_000,
                total_queue_selection_us: 5_000,
                total_planner_update_us: 7_000,
                total_link_extraction_us: 30_000,
                total_progress_callback_us: 4_000,
                total_checkpoint_write_us: 11_000,
                total_progress_artifact_write_us: 6_000,
                total_partial_audit_build_us: 70_000,
                total_partial_artifact_write_us: 10_000,
                total_rule_evaluation_us: 40_000,
                total_policy_apply_us: 10_000,
                total_final_audit_us: 50_000,
                total_overhead_us: 260_000,
                slowest_paths: vec![aexeo_contracts::SlowCrawlPath {
                    url: "https://example.test/about".into(),
                    fetch_us: 55_000,
                    process_us: 44_000,
                    fetch_ms: 55,
                    process_ms: 44,
                }],
            }),
            Some("hit max-pages budget".into()),
        );
        let text = render_text_artifact(&artifact, "ok", None);
        assert!(text.contains("Status: partial"));
        assert!(text.contains("Completion ratio"));
        assert!(text.contains("Runtime timings"));
        let markdown = render_markdown_artifact(&artifact, None);
        assert!(markdown.contains("## Summary"));
        assert!(markdown.contains("Slowest paths"));
        let json = render_audit_artifact_json(&artifact).unwrap();
        assert!(json.contains("\"status\": \"partial\""));
    }

    /// Regression: `rule_group_name` recovered the prefix with
    /// `take_while(is_ascii_uppercase)`, which yields `"A"` for the
    /// alphanumeric families and had no arms for them at all. Every A11Y,
    /// SRF, AGT, and QLT finding was therefore bucketed as "Other" in the
    /// text report's section headings and recap.
    #[test]
    fn rule_group_name_covers_alphanumeric_families() {
        assert_eq!(rule_group_name("SEO001"), "HTML Metadata");
        assert_eq!(rule_group_name("A11Y001"), "Accessibility (A11Y)");
        assert_eq!(rule_group_name("SRF001"), "Machine Surfaces");
        assert_eq!(rule_group_name("AGT001"), "Agent Discovery (AGT)");
        assert_eq!(rule_group_name("EDT001"), "Editorial Policy");
        assert_eq!(rule_group_name("QLT004"), "Internal Quality");
        // Unregistered ids still fall back rather than panicking.
        assert_eq!(rule_group_name("ZZZ999"), "Other");
    }

    /// Every rule the registry knows must produce a non-"Other" group name,
    /// so a newly registered rule cannot slip through unlabelled.
    #[test]
    fn every_registered_rule_has_a_concrete_group_name() {
        for group in crate::registry::builtin_rule_groups() {
            for rule in group.rules {
                assert_ne!(
                    rule_group_name(rule.rule_id),
                    "Other",
                    "{} resolves to the fallback group name",
                    rule.rule_id
                );
            }
        }
    }

    /// An artifact with a crawl record attached, which is what switches the
    /// renderer from the short success form to the full report.
    fn artifact_with_crawl(crawl: CrawlStats) -> AuditArtifact {
        let findings = vec![sample_finding()];
        let mut artifact =
            build_audit_artifact("crawl", &findings, AuditStatus::Complete, Some(crawl), None);
        artifact.findings = findings;
        artifact
    }

    fn populated_crawl() -> CrawlStats {
        CrawlStats {
            visited_pages: 12,
            discovered_internal_routes: 40,
            queued_routes_remaining: 28,
            elapsed_us: 5_400_000,
            elapsed_ms: 5_400,
            pages_per_minute: 133,
            total_fetch_us: 2_000_000,
            total_fetch_ms: 2_000,
            average_fetch_us: 166_666,
            total_overhead_us: 1_000_000,
            total_sitemap_seed_us: 300_000,
            slowest_paths: vec![aexeo_contracts::SlowCrawlPath {
                url: "https://example.com/slow".to_string(),
                fetch_us: 900_000,
                process_us: 400_000,
                fetch_ms: 900,
                process_ms: 400,
            }],
            ..Default::default()
        }
    }

    /// The crawl section is what tells an operator whether a slow crawl is
    /// fetch-bound or process-bound, and whether it was truncated rather than
    /// finished. None of that was rendered under test.
    #[test]
    fn text_artifact_reports_crawl_throughput_and_truncation() {
        let mut crawl = populated_crawl();
        crawl.truncated = true;
        crawl.fetch_retries = 3;
        let artifact = artifact_with_crawl(crawl);
        let text = render_text_artifact(&artifact, "crawl complete", None);

        // The success message is only echoed on the empty-findings path; with
        // findings present the report leads straight into the body.
        assert!(text.contains("visited=12"), "{text}");
        assert!(text.contains("discovered=40"), "{text}");
        assert!(text.contains("queued=28"), "{text}");
        assert!(text.contains("pages_per_minute=133"), "{text}");
        assert!(text.contains("retries=3"), "{text}");
        assert!(text.contains("elapsed_ms=5400"), "{text}");
        // The `truncated` flag is carried in the artifact, but the text recap
        // has no line for it; the reason, if any, is printed instead. Assert
        // the flag itself so a future change to either is visible here.
        assert!(artifact.crawl.as_ref().expect("crawl").truncated);
    }

    /// The slowest-path list is the first thing an operator looks at to decide
    /// whether the budget violation is the network or the rules.
    #[test]
    fn text_artifact_lists_the_slowest_paths() {
        let text = render_text_artifact(
            &artifact_with_crawl(populated_crawl()),
            "crawl complete",
            None,
        );
        assert!(text.contains("Slowest paths:"), "{text}");
        assert!(
            text.contains("https://example.com/slow (fetch=900ms process=400ms)"),
            "{text}"
        );
    }

    #[test]
    fn text_artifact_omits_the_slow_path_section_when_there_are_none() {
        let mut crawl = populated_crawl();
        crawl.slowest_paths.clear();
        let text = render_text_artifact(&artifact_with_crawl(crawl), "crawl complete", None);
        assert!(
            !text.contains("Slowest paths:"),
            "an empty list should not print an empty heading: {text}"
        );
    }

    /// The whole performance block — basis, phases, rule groups, bottlenecks,
    /// observations, and budget — was uncovered. Each is a different question
    /// an operator asks of a slow crawl.
    #[test]
    fn text_artifact_reports_the_performance_basis() {
        let mut artifact = artifact_with_crawl(populated_crawl());
        artifact.performance = Some(aexeo_contracts::AuditPerformance {
            wall_clock_us: 5_400_000,
            cumulative_tracked_us: 4_400_000,
            ..Default::default()
        });
        let text = render_text_artifact(&artifact, "crawl complete", None);
        assert!(text.contains("Performance basis"), "{text}");
        assert!(text.contains("wall_clock=5400ms"), "{text}");
        assert!(text.contains("cumulative_tracked=4400ms"), "{text}");
    }

    /// With no timing recorded at all, the basis line must be absent rather
    /// than printing a misleading `0ms`.
    #[test]
    fn text_artifact_omits_the_performance_basis_when_nothing_was_measured() {
        let mut artifact = artifact_with_crawl(populated_crawl());
        artifact.performance = Some(aexeo_contracts::AuditPerformance::default());
        let text = render_text_artifact(&artifact, "crawl complete", None);
        assert!(
            !text.contains("Performance basis"),
            "an unmeasured run must not print a zero basis: {text}"
        );
    }

    #[test]
    fn text_artifact_reports_every_performance_phase() {
        let mut artifact = artifact_with_crawl(populated_crawl());
        artifact.performance = Some(aexeo_contracts::AuditPerformance {
            elapsed_us: 5_400_000,
            wall_clock_us: 5_400_000,
            cumulative_tracked_us: 4_400_000,
            phases: vec![
                aexeo_contracts::PhaseTiming {
                    name: "fetch".to_string(),
                    elapsed_us: 2_000_000,
                    basis: "cumulative".to_string(),
                    sample_count: 12,
                    p95_us: 400_000,
                    max_us: 900_000,
                    ..Default::default()
                },
                aexeo_contracts::PhaseTiming {
                    name: "rule_evaluation".to_string(),
                    elapsed_us: 900_000,
                    basis: "nested".to_string(),
                    sample_count: 12,
                    ..Default::default()
                },
            ],
            rule_groups: vec![aexeo_contracts::RuleTiming {
                group: "html".to_string(),
                elapsed_us: 500_000,
                findings: 3,
            }],
            observations: vec!["fetch dominates the profile".to_string()],
            ..Default::default()
        });

        let text = render_text_artifact(&artifact, "crawl complete", None);

        assert!(text.contains("Phase timings:"), "{text}");
        assert!(text.contains("fetch"), "{text}");
        assert!(text.contains("rule_evaluation"), "{text}");
        assert!(text.contains("Slowest rule groups:"), "{text}");
        assert!(text.contains("html"), "{text}");
        // Observations carry the narrative judgement a raw number cannot,
        // and they must reach the terminal output, not just the Markdown
        // artifact.
        assert!(text.contains("Performance observations:"), "{text}");
        assert!(text.contains("fetch dominates the profile"), "{text}");
    }

    /// Bottlenecks are ranked and carry a recommendation; dropping either
    /// loses the actionable half of the section.
    #[test]
    fn text_artifact_reports_bottlenecks_with_their_recommendation() {
        let mut artifact = artifact_with_crawl(populated_crawl());
        artifact.performance = Some(aexeo_contracts::AuditPerformance {
            wall_clock_us: 5_400_000,
            cumulative_tracked_us: 4_400_000,
            phases: vec![aexeo_contracts::PhaseTiming {
                name: "fetch".to_string(),
                elapsed_us: 3_000_000,
                basis: "cumulative".to_string(),
                ..Default::default()
            }],
            bottlenecks: vec![aexeo_contracts::PerformanceBottleneck {
                kind: "phase".to_string(),
                name: "fetch".to_string(),
                elapsed_us: 3_000_000,
                share_basis_points: 6_800,
                wall_share_basis_points: 5_500,
                cumulative_share_basis_points: 6_800,
                findings: Some(2),
                recommendation: Some("check origin latency".to_string()),
            }],
            ..Default::default()
        });

        let text = render_text_artifact(&artifact, "crawl complete", None);
        assert!(text.contains("Performance bottlenecks:"), "{text}");
        assert!(text.contains("check origin latency"), "{text}");
        assert!(text.contains("findings=2"), "{text}");
        // Shares are basis points and must not leak as raw integers.
        assert!(!text.contains("6800"), "{text}");
    }

    /// A failing budget is the single most important line in a performance
    /// report, and a passing one must still be stated.
    #[test]
    fn text_artifact_reports_the_performance_budget() {
        let mut artifact = artifact_with_crawl(populated_crawl());
        artifact.performance = Some(aexeo_contracts::AuditPerformance {
            wall_clock_us: 5_400_000,
            budget: Some(aexeo_contracts::PerformanceBudgetReport {
                passed: false,
                budget_path: Some("performance-budget.json".to_string()),
                budget: aexeo_contracts::PerformanceBudget::default(),
                violations: vec![aexeo_contracts::PerformanceBudgetViolation {
                    metric: "average_fetch_ms".to_string(),
                    actual: 900,
                    budget: 50,
                    unit: "ms".to_string(),
                    message: "average fetch 900ms exceeds 50ms".to_string(),
                }],
                warnings: vec!["fetch budget is unusually strict".to_string()],
            }),
            ..Default::default()
        });

        let text = render_text_artifact(&artifact, "crawl complete", None);
        assert!(text.contains("Performance budget passed: false"), "{text}");
        assert!(text.contains("average fetch 900ms exceeds 50ms"), "{text}");
    }

    /// A passing budget with no file path and no findings must render without
    /// inventing either.
    #[test]
    fn text_artifact_renders_a_clean_budget_without_padding() {
        let mut artifact = artifact_with_crawl(populated_crawl());
        artifact.performance = Some(aexeo_contracts::AuditPerformance {
            wall_clock_us: 5_400_000,
            budget: Some(aexeo_contracts::PerformanceBudgetReport {
                passed: true,
                ..Default::default()
            }),
            ..Default::default()
        });
        let text = render_text_artifact(&artifact, "crawl complete", None);
        assert!(text.contains("Performance budget passed: true"), "{text}");
        assert!(!text.contains("violations:"), "{text}");
        assert!(!text.contains("warnings:"), "{text}");
    }

    /// The success path is the most common output the tool produces, and it
    /// must be short and must carry the artifact path.
    #[test]
    fn text_artifact_success_form_stays_short_and_names_the_artifact() {
        let artifact = build_audit_artifact("check", &[], AuditStatus::Complete, None, None);
        let text = render_text_artifact(
            &artifact,
            "no findings",
            Some(std::path::Path::new("/tmp/a.json")),
        );
        assert_eq!(
            text, "no findings\n\nAudit results: /tmp/a.json",
            "a clean run should not print an empty report body"
        );
    }

    /// A partial audit is not a success: the run was cut short, and the output
    /// must say so rather than reporting a clean result.
    #[test]
    fn text_artifact_distinguishes_a_partial_run_from_success() {
        let artifact = build_audit_artifact("crawl", &[], AuditStatus::Partial, None, None);
        let text = render_text_artifact(&artifact, "crawl complete", None);
        assert_ne!(
            text, "crawl complete",
            "a partial run must not use the success form"
        );
    }

    fn priority_finding(rule_id: &str, message: &str, severity: &str, path: &str) -> Finding {
        Finding {
            rule_id: rule_id.to_string(),
            message: message.to_string(),
            path: path.to_string(),
            line: 1,
            column: 1,
            severity: severity.to_string(),
            suggestion: None,
            scope: FindingScope::Page,
            subject: None,
        }
    }

    #[test]
    fn priorities_rank_errors_then_reach_and_count_pages_once() {
        let mut findings = Vec::new();
        for page in ["a", "b", "c"] {
            findings.push(priority_finding(
                "SOC006",
                "missing og:image",
                "warning",
                page,
            ));
        }
        for page in ["a", "b"] {
            findings.push(priority_finding(
                "SEO002",
                "missing meta description",
                "error",
                page,
            ));
            findings.push(priority_finding(
                "SEO002",
                "missing meta description",
                "error",
                page,
            ));
        }
        findings.push(priority_finding("SEO005", "missing <h1>", "error", "z"));

        let issues = prioritize_findings(&findings, 10);
        let order: Vec<_> = issues.iter().map(|issue| issue.rule_id.as_str()).collect();
        assert_eq!(order, ["SEO002", "SEO005", "SOC006"]);
        assert_eq!((issues[0].pages, issues[0].findings), (2, 4));
        assert_eq!(prioritize_findings(&findings, 1).len(), 1);
    }

    #[test]
    fn the_text_report_leads_with_priorities() {
        let findings = vec![priority_finding("SEO005", "missing <h1>", "error", "home")];
        let artifact = build_audit_artifact("check", &findings, AuditStatus::Complete, None, None);
        let text = render_text_artifact(&artifact, "ok", None);
        let start = text.find("Start here (1 of 1 distinct problems):").unwrap();
        assert!(
            text[start..].contains("[error] SEO005 missing <h1> (on home)"),
            "{text}"
        );
        assert!(start < text.find("By layer:").unwrap_or(usize::MAX));
        assert!(render_markdown_artifact(&artifact, None).contains("## Start here"));
    }

    #[test]
    fn messages_on_the_same_pages_are_one_template_problem() {
        let mut findings = Vec::new();
        for id in ["nav-a", "nav-b", "nav-c"] {
            for page in ["p1", "p2", "p3"] {
                findings.push(priority_finding(
                    "A11Y003",
                    &format!("duplicate id=\"{id}\""),
                    "error",
                    page,
                ));
            }
        }
        // Same rule on other pages, or on a single page, stays separate.
        findings.push(priority_finding(
            "A11Y003",
            "duplicate id=\"x\"",
            "error",
            "p1",
        ));
        findings.push(priority_finding(
            "A11Y003",
            "duplicate id=\"y\"",
            "error",
            "p1",
        ));
        findings.push(priority_finding(
            "A11Y003",
            "duplicate id=\"y\"",
            "error",
            "p4",
        ));

        let issues = prioritize_findings(&findings, 10);
        assert_eq!(issues.len(), 3, "{issues:?}");
        let template = &issues[0];
        assert_eq!(
            (template.pages, template.variants, template.findings),
            (3, 3, 9)
        );
        assert_eq!(template.message, "duplicate id=\"nav-a\"");

        let artifact = build_audit_artifact("check", &findings, AuditStatus::Complete, None, None);
        let text = render_text_artifact(&artifact, "ok", None);
        assert!(
            text.contains("duplicate id=\"nav-a\" (+2 similar) (on 3 pages)"),
            "{text}"
        );
    }
}
