//! Shared output types for link report assembly and legacy finding qualification.
use std::collections::BTreeMap;

use aexeo_contracts::{RedirectHop, RedirectedArrival};
use serde::{Deserialize, Serialize};

use crate::link_counts::LinkCounts;
use crate::link_evidence::LinkContext;
use crate::link_inventory::{InventoryDisposition, InventoryReconciliation, SurfaceIdentity};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LinkReport {
    pub version: u32,
    /// SHA-256 of the canonical serialized audit, when produced from an audit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audit_sha256: Option<String>,
    pub identity: Option<SurfaceIdentity>,
    pub snapshot_date: Option<String>,
    pub crawl_complete: bool,
    pub issues: Vec<String>,
    pub reconciliation: Option<InventoryReconciliation>,
    /// Mapping-to-snapshot comparison, present only when a static URL map was supplied.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub static_url_mapping: Option<StaticUrlMapping>,
    pub pages: Vec<ObservedPageLinks>,
    pub links: LinkCounts,
    /// The audit's legacy `LNK002` and `LNK004` findings, qualified by this
    /// report, except those it suppressed. Only audit reports have them;
    /// omitted when there are none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub legacy_findings: Vec<LegacyLinkFinding>,
    /// The legacy findings this report proves false, in the same shape, the
    /// conclusion giving the reason. A run that built the report removes them
    /// from its findings; omitted when there are none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub suppressed_legacy_findings: Vec<LegacyLinkFinding>,
}

impl LinkReport {
    /// Bind this report to the exact serialized audit. This detects accidental
    /// mismatches but does not authenticate a report or its producer.
    pub fn bind_audit(&mut self, audit: &aexeo_contracts::AuditArtifact) -> anyhow::Result<()> {
        self.audit_sha256 = Some(audit_digest(audit)?);
        Ok(())
    }

    /// Old reports with no binding and reports for a different audit do not match.
    pub fn matches_audit(&self, audit: &aexeo_contracts::AuditArtifact) -> anyhow::Result<bool> {
        match &self.audit_sha256 {
            Some(expected) => Ok(*expected == audit_digest(audit)?),
            None => Ok(false),
        }
    }
}

fn audit_digest(audit: &aexeo_contracts::AuditArtifact) -> anyhow::Result<String> {
    use sha2::{Digest, Sha256};
    // Going through Value sorts object keys even when a nested map's iteration
    // order differs between serialization processes.
    let canonical = serde_json::to_vec(&serde_json::to_value(audit)?)?;
    Ok(format!("{:x}", Sha256::digest(canonical)))
}

/// Exact relative-path comparison, not evidence of a deployed route.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StaticUrlMapping {
    pub matched_count: usize,
    pub missing_paths: Vec<String>,
    pub unused_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ObservedPageLinks {
    pub url: String,
    pub status_code: Option<u16>,
    /// CMS locale and document language are observations, not proof of equivalence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inventory_locale: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document_language: Option<String>,
    pub response_headers_captured: bool,
    pub noindex_observed: bool,
    pub canonical_hrefs: Vec<String>,
    pub redirect_target: Option<String>,
    /// Observed counts only; zero does not establish orphanhood.
    pub distinct_source_pages: usize,
    pub source_pages_by_context: BTreeMap<LinkContext, usize>,
    /// Conditional or legacy unclassified sources; can overlap nonconditional sources.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conditional_source_pages: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nonconditional_source_pages: Option<usize>,
    /// Other pages link only through conditional or unclassified markup,
    /// including observed redirect paths. This is an uncertainty signal,
    /// not an orphan finding or proof of browser visibility.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conditional_only_inbound: Option<bool>,
    /// Sources with a link free of `nofollow`, `ugc` and `sponsored`. Zero while
    /// `distinct_source_pages` is positive is conclusive only when
    /// `rel_coverage_complete` is true.
    #[serde(default)]
    pub followed_source_pages: usize,
    #[serde(default)]
    pub source_pages_by_rel: BTreeMap<String, usize>,
    /// Whether every directly credited inbound link has an observed rel state.
    /// Redirect-credit links are reported separately and are not included.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rel_coverage_complete: Option<bool>,
    /// Observed destinations that differ from this page's URL only by a trailing
    /// slash, percent-encoding spelling or an empty query. They are not counted
    /// above: the URLs are not proven equivalent.
    #[serde(default)]
    pub near_variant_destinations: Vec<String>,
    /// The URL requested when the response came from this different URL.
    #[serde(default)]
    pub redirected_from: Option<String>,
    /// Other pages linking to `redirected_from`; not included in the counts above.
    #[serde(default)]
    pub redirected_source_pages: usize,
    /// The recorded redirect hops from `redirected_from` to this page, in
    /// order. Links to a hop are credited only in `via_redirect`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub redirect_chain: Vec<RedirectHop>,
    /// Other requests redirected to this page, after `redirected_from`, with
    /// their recorded hops; a hop list that is not consistent is dropped and
    /// reported. Links to them are credited only in `via_redirect`. Omitted
    /// when there are none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub redirected_arrivals: Vec<RedirectedArrival>,
    /// Other pages linking to a requested URL, or to any hop of a recorded,
    /// consistent chain, of `redirected_from` or of `redirected_arrivals`.
    /// Never added to the counts above and never a basis for eligibility.
    /// Omitted when nothing is credited.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via_redirect: Option<RedirectCredit>,
    /// Inventory redirects, canonical aliases and locale fallbacks whose URL
    /// this page answered, checked against their inventory target. Omitted
    /// when there are none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub inventory_aliases: Vec<InventoryAliasObservation>,
}

/// What the crawl showed reaching an inventory alias target.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AliasEvidence {
    /// Requesting the alias URL redirected, directly or through hops, to the target.
    Redirect,
    /// The alias URL answered itself with a single canonical link to the target.
    Canonical,
}

/// An inventory alias checked against the page that answered its URL.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InventoryAliasObservation {
    /// The alias URL, as the inventory lists it.
    pub url: String,
    pub disposition: InventoryDisposition,
    /// The inventory target, resolved against the alias URL, without fragment.
    pub expected_target: String,
    /// How the observation reached `expected_target`, or `null` when it did not.
    pub verified_by: Option<AliasEvidence>,
    /// `inventory_alias_unobserved` when the observation did not reach the target.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue: Option<String>,
    /// The URL that finally answered the request for the alias.
    pub observed_url: String,
    /// Canonical links the alias URL declared when it answered without a
    /// redirect, resolved without fragments; unresolvable ones kept verbatim.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub observed_canonicals: Vec<String>,
}

/// Distinct source pages credited to a page through its recorded redirects.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RedirectCredit {
    pub distinct_source_pages: usize,
    pub source_pages_by_context: BTreeMap<LinkContext, usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conditional_source_pages: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nonconditional_source_pages: Option<usize>,
}

/// What the link report says about a legacy inbound-link finding.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LegacyLinkConclusion {
    /// The page is eligible: complete, comparable coverage stands behind the
    /// finding. For `LNK002`, the report also observed no incoming source.
    Confirmed,
    /// `LNK002` only: the report credits incoming sources the legacy rule did
    /// not, such as links to a URL that redirects to the page.
    InboundObserved,
    /// The page answered as a verified inventory alias of another URL, so its
    /// own incoming links say nothing about the content it stands for.
    InventoryAlias,
    /// Conditional or historical unclassified inbound markup makes the result uncertain.
    ConditionalInbound,
    /// Coverage does not support a conclusion about this page's incoming links.
    NotEligible,
    /// The report holds no page for the finding's path, such as a page without
    /// response provenance.
    NotInReport,
}

/// One legacy inbound-link finding and the report's observation of its page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LegacyLinkFinding {
    pub rule_id: String,
    /// The finding's path, as in its fingerprint.
    pub path: String,
    pub url: Option<String>,
    pub conclusion: LegacyLinkConclusion,
    /// Distinct other source pages per context, excluding the page itself;
    /// contexts without sources are omitted.
    pub source_pages_by_context: BTreeMap<LinkContext, usize>,
    /// Distinct source pages credited through a recorded redirect chain.
    pub via_redirect_source_pages: usize,
    /// Every incoming source links only from navigation, footer, breadcrumb or
    /// pagination components.
    pub navigation_only: bool,
}

impl LegacyLinkConclusion {
    pub const ALL: [Self; 6] = [
        Self::Confirmed,
        Self::InboundObserved,
        Self::InventoryAlias,
        Self::ConditionalInbound,
        Self::NotEligible,
        Self::NotInReport,
    ];

    /// The report shows the finding's claim is false, so a run holding both
    /// removes it rather than reporting it.
    pub fn proves_finding_false(self) -> bool {
        matches!(self, Self::InboundObserved | Self::InventoryAlias)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Confirmed => "confirmed",
            Self::InboundObserved => "inbound_observed",
            Self::InventoryAlias => "inventory_alias",
            Self::ConditionalInbound => "conditional_inbound",
            Self::NotEligible => "not_eligible",
            Self::NotInReport => "not_in_report",
        }
    }
}
