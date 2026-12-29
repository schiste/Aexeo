//! Same typed inputs as replay, without retaining its page bodies.
//! Adding a snapshot or artifact field requires updating the typed projection.
use std::fmt;
use std::marker::PhantomData;

use aexeo_contracts::{
    AuditArtifact, AuditCrawlMeta, AuditPageSnapshot, AuditPerformance, AuditSiteSnapshot,
    AuditStatus, AuditSummary, CrawlAttestation, CrawlStats, Finding,
};
use serde::de::{SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};

fn discard_rows<'de, D, T>(decoder: D) -> Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    struct Rows<T>(PhantomData<T>);
    impl<'de, T: Deserialize<'de>> Visitor<'de> for Rows<T> {
        type Value = Vec<T>;
        fn expecting(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
            out.write_str("a list of audit rows")
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Vec<T>, A::Error> {
            // Validate even the last unused row. Never accept a corrupt replay
            // as a clean baseline just because the summary parsed.
            while seq.next_element::<T>()?.is_some() {}
            Ok(Vec::new())
        }
    }
    decoder.deserialize_seq(Rows(PhantomData))
}

#[derive(Deserialize)]
#[serde(remote = "AuditSiteSnapshot")]
struct SiteFields {
    #[serde(default)]
    version: u32,
    site_url: Option<String>,
    root: String,
    deployment_model: String,
    #[serde(default)]
    deployment_markers: Vec<String>,
    crawl_meta: Option<AuditCrawlMeta>,
    llms_text: Option<String>,
    robots_text: Option<String>,
    sitemap_text: Option<String>,
    #[serde(default, deserialize_with = "discard_rows")]
    pages: Vec<AuditPageSnapshot>,
}

fn check_site<'de, D: Deserializer<'de>>(
    decoder: D,
) -> Result<Option<AuditSiteSnapshot>, D::Error> {
    #[derive(Deserialize)]
    struct Site(#[serde(with = "SiteFields")] AuditSiteSnapshot);
    if let Some(Site(snapshot)) = Option::<Site>::deserialize(decoder)? {
        drop(snapshot);
    }
    Ok(None)
}

fn version() -> u32 {
    AuditArtifact::default().version
}

fn read_findings<'de, D: Deserializer<'de>, const KEEP: bool>(
    decoder: D,
) -> Result<Vec<Finding>, D::Error> {
    if KEEP {
        Vec::deserialize(decoder)
    } else {
        discard_rows(decoder)
    }
}

#[derive(Deserialize)]
struct Fields<const KEEP: bool> {
    #[serde(default = "version")]
    version: u32,
    command: String,
    #[serde(default)]
    status: AuditStatus,
    #[serde(default)]
    generated_at: u64,
    #[serde(default)]
    summary: AuditSummary,
    completion_ratio: Option<String>,
    truncation_reason: Option<String>,
    crawl: Option<CrawlStats>,
    performance: Option<AuditPerformance>,
    #[serde(default, deserialize_with = "check_site")]
    site: Option<AuditSiteSnapshot>,
    #[serde(default, deserialize_with = "read_findings::<_, KEEP>")]
    findings: Vec<Finding>,
    crawl_attestation: Option<CrawlAttestation>,
}

pub(super) fn decode<const KEEP: bool>(text: &str) -> serde_json::Result<AuditArtifact> {
    let fields = serde_json::from_str::<Fields<KEEP>>(text)?;
    Ok(AuditArtifact {
        version: fields.version,
        command: fields.command,
        status: fields.status,
        generated_at: fields.generated_at,
        summary: fields.summary,
        completion_ratio: fields.completion_ratio,
        truncation_reason: fields.truncation_reason,
        crawl: fields.crawl,
        performance: fields.performance,
        site: fields.site,
        findings: fields.findings,
        crawl_attestation: fields.crawl_attestation,
    })
}
