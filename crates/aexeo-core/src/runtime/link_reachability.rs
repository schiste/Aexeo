//! Explicit, bounded HTTP observations for content links. No findings claim
//! that access restrictions or transport errors prove a destination is broken.
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use anyhow::{Result, bail};
use reqwest::blocking::Client;
use reqwest::{Method, redirect::Policy};
use serde::Serialize;
use url::Url;

use super::egress::CrawlEgress;

mod batch;
#[cfg(test)]
mod parallel_tests;

const MAX_LINKS: usize = 10_000;
const MAX_CHECKS: usize = 100;
const MAX_URL_BYTES: usize = 8_192;
const MAX_REDIRECTS: usize = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReachabilityStatus {
    Reachable,
    NotFound,
    Uncertain,
    Skipped,
}

#[derive(Debug, Clone, Serialize)]
pub struct LinkObservation {
    /// One-based position in the adapter-supplied destination list.
    pub index: usize,
    pub status: ReachabilityStatus,
    /// Stable reason, never an error containing a potentially private URL.
    pub reason: &'static str,
    pub http_status: Option<u16>,
}

#[derive(Debug, Serialize)]
pub struct ReachabilityReport {
    pub version: u32,
    pub observations: Vec<LinkObservation>,
    pub network_checks: usize,
    pub elapsed_ms: u128,
}

#[derive(Debug)]
struct Response {
    status: u16,
    location: Option<String>,
}

trait Transport: Sync {
    fn send(&self, url: &Url, get: bool, remaining: Duration) -> Result<Response>;
}

struct GuardedTransport {
    client: Client,
    egress: CrawlEgress,
}
impl GuardedTransport {
    fn new() -> Result<Self> {
        let egress = CrawlEgress::new("", false);
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .dns_resolver(egress.resolver())
            .user_agent(concat!("aexeo/", env!("CARGO_PKG_VERSION")))
            .build()?;
        Ok(Self { client, egress })
    }
}
impl Transport for GuardedTransport {
    fn send(&self, url: &Url, get: bool, remaining: Duration) -> Result<Response> {
        self.egress.check_url(url)?;
        let method = if get { Method::GET } else { Method::HEAD };
        let response = self
            .client
            .request(method, url.clone())
            .timeout(remaining)
            .send()?;
        let location = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        // Drop without consuming a potentially unbounded response body.
        Ok(Response {
            status: response.status().as_u16(),
            location,
        })
    }
}

fn valid_target(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
}

fn observe(
    transport: &impl Transport,
    origins: &batch::Origins,
    initial: Url,
    timeout: Duration,
) -> Outcome {
    let started = Instant::now();
    let mut current = initial;
    let mut redirects = 0;
    let mut get = false;
    loop {
        if !valid_target(&current) {
            return (ReachabilityStatus::Uncertain, "refused_target", None);
        }
        // Release this hop before acquiring another origin, even on a redirect.
        let Some(_permit) =
            origins.acquire(current.origin(), timeout.saturating_sub(started.elapsed()))
        else {
            return (ReachabilityStatus::Uncertain, "timeout", None);
        };
        let remaining = timeout.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            return (ReachabilityStatus::Uncertain, "timeout", None);
        }
        let response = match transport.send(&current, get, remaining) {
            Ok(response) => response,
            Err(_) => {
                return (
                    ReachabilityStatus::Uncertain,
                    "request_failed_or_refused",
                    None,
                );
            }
        };
        match response.status {
            200..=299 => {
                return (
                    ReachabilityStatus::Reachable,
                    "http_success",
                    Some(response.status),
                );
            }
            404 | 410 => {
                return (
                    ReachabilityStatus::NotFound,
                    "http_not_found",
                    Some(response.status),
                );
            }
            405 | 501 if !get => {
                get = true;
            }
            300..=399 => {
                if redirects >= MAX_REDIRECTS {
                    return (
                        ReachabilityStatus::Uncertain,
                        "redirect_limit",
                        Some(response.status),
                    );
                }
                let Some(next) = response
                    .location
                    .as_deref()
                    .and_then(|location| current.join(location).ok())
                else {
                    return (
                        ReachabilityStatus::Uncertain,
                        "invalid_redirect",
                        Some(response.status),
                    );
                };
                if !valid_target(&next) || (current.scheme() == "https" && next.scheme() != "https")
                {
                    return (
                        ReachabilityStatus::Uncertain,
                        "refused_redirect",
                        Some(response.status),
                    );
                }
                current = next;
                redirects += 1;
                get = false;
            }
            _ => {
                return (
                    ReachabilityStatus::Uncertain,
                    "http_inconclusive",
                    Some(response.status),
                );
            }
        }
    }
}

/// Checks absolute HTTP(S) destinations only. Private addresses are refused;
/// redirects are guarded individually. Results preserve source occurrence order.
pub fn check_link_reachability(
    destinations: &[String],
    max_checks: usize,
    timeout: Duration,
) -> Result<ReachabilityReport> {
    if max_checks == 0 {
        bail!("link check limits exceeded");
    }
    check_link_reachability_remaining(destinations, max_checks, timeout)
}

/// Like `check_link_reachability`, but accepts an exhausted (zero) budget so
/// a batch host can preserve non-applicable versus unchecked observations.
pub fn check_link_reachability_remaining(
    destinations: &[String],
    max_checks: usize,
    timeout: Duration,
) -> Result<ReachabilityReport> {
    if destinations.len() > MAX_LINKS
        || max_checks > MAX_CHECKS
        || timeout.is_zero()
        || timeout > Duration::from_secs(30)
    {
        bail!("link check limits exceeded");
    }
    LinkReachabilitySession::new(max_checks, timeout)?.check(destinations)
}

/// Reuses observations and a guarded client during one bounded evaluation.
/// The cache is in memory only and must not be reused across independent runs.
pub struct LinkReachabilitySession {
    transport: GuardedTransport,
    cache: ObservationCache,
    max_checks: usize,
    timeout: Duration,
}

impl LinkReachabilitySession {
    pub fn new(max_checks: usize, timeout: Duration) -> Result<Self> {
        if max_checks > MAX_CHECKS || timeout.is_zero() || timeout > Duration::from_secs(30) {
            bail!("link check limits exceeded");
        }
        Ok(Self {
            transport: GuardedTransport::new()?,
            cache: BTreeMap::new(),
            max_checks,
            timeout,
        })
    }

    /// Report network checks performed by this call, excluding cached observations.
    pub fn check(&mut self, destinations: &[String]) -> Result<ReachabilityReport> {
        if destinations.len() > MAX_LINKS {
            bail!("link check limits exceeded");
        }
        Ok(check_with_cache(
            &self.transport,
            destinations,
            self.max_checks,
            self.timeout,
            &mut self.cache,
        ))
    }
}

/// Convert host observations to portable gate capabilities in input order.
/// A malformed occurrence sequence is entirely unchecked: this verifies the
/// report shape, not that the report came from these destination values.
/// An invalid report for zero destinations returns a mismatched sentinel so the
/// gate cannot mistake the malformed report for a successful empty check.
pub fn gate_observations(
    destinations: &[String],
    report: &ReachabilityReport,
) -> Vec<crate::content_gate::LinkReachabilityObservation> {
    use crate::content_gate::{LinkReachabilityObservation as Observation, valid_link_destination};
    if report.version != 1
        || report.observations.len() != destinations.len()
        || report
            .observations
            .iter()
            .enumerate()
            .any(|(offset, item)| item.index != offset + 1)
    {
        return vec![Observation::NotChecked; destinations.len().max(1)];
    }
    report
        .observations
        .iter()
        .zip(destinations)
        .map(|(observation, destination)| match observation.status {
            ReachabilityStatus::Reachable => Observation::Reachable,
            ReachabilityStatus::NotFound => Observation::NotFound,
            ReachabilityStatus::Skipped
                if observation.reason == "non_http_destination"
                    || (observation.reason == "relative_or_invalid_destination"
                        && valid_link_destination(destination, &[], true)) =>
            {
                Observation::NotApplicable
            }
            ReachabilityStatus::Uncertain | ReachabilityStatus::Skipped => Observation::NotChecked,
        })
        .collect()
}

type Outcome = (ReachabilityStatus, &'static str, Option<u16>);
type ObservationCache = BTreeMap<String, Outcome>;

enum Planned {
    Known(Outcome),
    Pending(usize),
}

/// Reserve the shared budget in source order. Every pending occurrence refers
/// to one of at most MAX_CHECKS URLs, including duplicates after exhaustion.
fn plan(
    destinations: &[String],
    max_checks: usize,
    cache: &ObservationCache,
) -> (Vec<Url>, Vec<Planned>) {
    let mut targets = Vec::new();
    let mut pending = BTreeMap::new();
    let occurrences = destinations
        .iter()
        .map(|destination| {
            if destination.len() > MAX_URL_BYTES {
                return Planned::Known((ReachabilityStatus::Skipped, "url_too_long", None));
            }
            let Ok(mut url) = Url::parse(destination) else {
                return Planned::Known((
                    ReachabilityStatus::Skipped,
                    "relative_or_invalid_destination",
                    None,
                ));
            };
            if !matches!(url.scheme(), "http" | "https") {
                return Planned::Known((ReachabilityStatus::Skipped, "non_http_destination", None));
            }
            if !valid_target(&url) {
                return Planned::Known((ReachabilityStatus::Uncertain, "refused_target", None));
            }
            url.set_fragment(None);
            if let Some(&known) = cache.get(url.as_str()) {
                return Planned::Known(known);
            }
            if let Some(&index) = pending.get(url.as_str()) {
                return Planned::Pending(index);
            }
            if cache.len() + targets.len() >= max_checks {
                return Planned::Known((
                    ReachabilityStatus::Skipped,
                    "check_budget_exhausted",
                    None,
                ));
            }
            let index = targets.len();
            pending.insert(url.to_string(), index);
            targets.push(url);
            Planned::Pending(index)
        })
        .collect();
    (targets, occurrences)
}

#[cfg(test)]
fn check_with(
    transport: &impl Transport,
    destinations: &[String],
    max_checks: usize,
    timeout: Duration,
) -> ReachabilityReport {
    check_with_cache(
        transport,
        destinations,
        max_checks,
        timeout,
        &mut BTreeMap::new(),
    )
}

fn check_with_cache(
    transport: &impl Transport,
    destinations: &[String],
    max_checks: usize,
    timeout: Duration,
    cache: &mut ObservationCache,
) -> ReachabilityReport {
    let started = Instant::now();
    let (targets, occurrences) = plan(destinations, max_checks, cache);
    batch::observe_all(transport, &targets, timeout, cache);
    let observations = occurrences
        .into_iter()
        .enumerate()
        .map(|(offset, occurrence)| {
            let (status, reason, http_status) = match occurrence {
                Planned::Known(result) => result,
                Planned::Pending(index) => cache[targets[index].as_str()],
            };
            LinkObservation {
                index: offset + 1,
                status,
                reason,
                http_status,
            }
        })
        .collect();
    ReachabilityReport {
        version: 1,
        observations,
        network_checks: targets.len(),
        elapsed_ms: started.elapsed().as_millis(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    struct Fake {
        calls: Mutex<Vec<(String, bool)>>,
        replies: Mutex<Vec<Response>>,
    }
    impl Transport for Fake {
        fn send(&self, url: &Url, get: bool, _: Duration) -> Result<Response> {
            self.calls.lock().unwrap().push((url.to_string(), get));
            Ok(self.replies.lock().unwrap().remove(0))
        }
    }
    fn response(status: u16, location: Option<&str>) -> Response {
        Response {
            status,
            location: location.map(str::to_owned),
        }
    }
    #[test]
    fn malformed_observation_order_or_count_never_misattributes_a_finding() {
        use crate::content_gate::LinkReachabilityObservation as Observation;
        let urls = vec![
            "https://example.org/first".into(),
            "https://example.org/second".into(),
        ];
        let mut report = ReachabilityReport {
            version: 1,
            observations: vec![
                LinkObservation {
                    index: 2,
                    status: ReachabilityStatus::NotFound,
                    reason: "http_not_found",
                    http_status: Some(404),
                },
                LinkObservation {
                    index: 1,
                    status: ReachabilityStatus::Reachable,
                    reason: "http_success",
                    http_status: Some(200),
                },
            ],
            network_checks: 2,
            elapsed_ms: 0,
        };
        assert_eq!(
            gate_observations(&urls, &report),
            vec![Observation::NotChecked; 2]
        );
        report.observations.pop();
        report.observations[0].index = 1;
        assert_eq!(
            gate_observations(&urls, &report),
            vec![Observation::NotChecked; 2]
        );
        report.observations.push(LinkObservation {
            index: 1,
            status: ReachabilityStatus::Reachable,
            reason: "http_success",
            http_status: Some(200),
        });
        assert_eq!(
            gate_observations(&urls, &report),
            vec![Observation::NotChecked; 2]
        );
        assert_eq!(
            gate_observations(&[], &report),
            vec![Observation::NotChecked]
        );
        report.observations[1].index = 2;
        report.version = 2;
        assert_eq!(
            gate_observations(&urls, &report),
            vec![Observation::NotChecked; 2]
        );
    }

    #[test]
    fn exhausted_budget_never_requests_and_preserves_relative_links() {
        let fake = Fake {
            calls: Mutex::new(vec![]),
            replies: Mutex::new(vec![]),
        };
        let urls = vec![
            "https://example.org/a".into(),
            "/local".into(),
            "mailto:x@example.org".into(),
        ];
        let report = check_with(&fake, &urls, 0, Duration::from_secs(1));
        assert!(fake.calls.lock().unwrap().is_empty());
        assert_eq!(report.network_checks, 0);
        assert_eq!(
            gate_observations(&urls, &report),
            vec![
                crate::content_gate::LinkReachabilityObservation::NotChecked,
                crate::content_gate::LinkReachabilityObservation::NotApplicable,
                crate::content_gate::LinkReachabilityObservation::NotApplicable,
            ]
        );
    }

    #[test]
    fn checks_redirect_and_falls_back_from_head_without_duplicate_requests() {
        let fake = Fake {
            calls: Mutex::new(vec![]),
            replies: Mutex::new(vec![
                response(302, Some("/next")),
                response(405, None),
                response(200, None),
            ]),
        };
        let links = vec![
            "https://example.com/start#one".into(),
            "https://example.com/start#two".into(),
        ];
        let report = check_with(&fake, &links, 1, Duration::from_secs(1));
        assert_eq!(report.network_checks, 1);
        assert_eq!(
            report
                .observations
                .iter()
                .map(|o| o.status)
                .collect::<Vec<_>>(),
            vec![ReachabilityStatus::Reachable; 2]
        );
        assert_eq!(
            fake.calls
                .lock()
                .unwrap()
                .iter()
                .map(|(_, get)| *get)
                .collect::<Vec<_>>(),
            vec![false, false, true]
        );
    }
    #[test]
    fn batch_cache_reuses_observations_and_enforces_one_global_budget() {
        let fake = Fake {
            calls: Mutex::new(vec![]),
            replies: Mutex::new(vec![response(404, None), response(200, None)]),
        };
        let mut cache = BTreeMap::new();
        let timeout = Duration::from_secs(1);
        let first = check_with_cache(
            &fake,
            &["https://example.com/a#first".into()],
            2,
            timeout,
            &mut cache,
        );
        let second = check_with_cache(
            &fake,
            &[
                "https://example.com/a#second".into(),
                "https://example.com/b".into(),
                "https://example.com/c".into(),
            ],
            2,
            timeout,
            &mut cache,
        );
        assert_eq!((first.network_checks, second.network_checks), (1, 1));
        assert_eq!(fake.calls.lock().unwrap().len(), 2);
        assert_eq!(
            second
                .observations
                .iter()
                .map(|o| o.status)
                .collect::<Vec<_>>(),
            vec![
                ReachabilityStatus::NotFound,
                ReachabilityStatus::Reachable,
                ReachabilityStatus::Skipped
            ]
        );
        assert_eq!(second.observations[2].reason, "check_budget_exhausted");
    }

    #[test]
    fn incomplete_and_forbidden_cases_never_claim_not_found() {
        let fake = Fake {
            calls: Mutex::new(vec![]),
            replies: Mutex::new(vec![
                response(403, None),
                response(302, Some("http://127.0.0.1/")),
            ]),
        };
        let links = vec![
            "https://example.com/private".into(),
            "https://example.com/redirect".into(),
            "https://user:secret@example.com/".into(),
            "/local".into(),
            "https://example.com/late".into(),
        ];
        let report = check_with(&fake, &links, 2, Duration::from_secs(1));
        assert_eq!(
            report
                .observations
                .iter()
                .map(|o| o.status)
                .collect::<Vec<_>>(),
            vec![
                ReachabilityStatus::Uncertain,
                ReachabilityStatus::Uncertain,
                ReachabilityStatus::Uncertain,
                ReachabilityStatus::Skipped,
                ReachabilityStatus::Skipped
            ]
        );
        assert_eq!(fake.calls.lock().unwrap().len(), 2);
    }
    #[test]
    fn classifies_not_found_and_other_http_failures_separately() {
        let fake = Fake {
            calls: Mutex::new(vec![]),
            replies: Mutex::new(vec![
                response(404, None),
                response(410, None),
                response(429, None),
                response(503, None),
            ]),
        };
        let links = (0..4)
            .map(|index| format!("https://example.com/{index}"))
            .collect::<Vec<_>>();
        let report = check_with(&fake, &links, 4, Duration::from_secs(1));
        assert_eq!(
            report
                .observations
                .iter()
                .map(|o| o.status)
                .collect::<Vec<_>>(),
            vec![
                ReachabilityStatus::NotFound,
                ReachabilityStatus::NotFound,
                ReachabilityStatus::Uncertain,
                ReachabilityStatus::Uncertain
            ]
        );
    }

    #[test]
    fn redirect_loop_is_bounded() {
        let fake = Fake {
            calls: Mutex::new(vec![]),
            replies: Mutex::new(
                (0..=MAX_REDIRECTS)
                    .map(|_| response(302, Some("/again")))
                    .collect(),
            ),
        };
        let report = check_with(
            &fake,
            &["https://example.com/again".into()],
            1,
            Duration::from_secs(1),
        );
        assert_eq!(report.observations[0].status, ReachabilityStatus::Uncertain);
        assert_eq!(report.observations[0].reason, "redirect_limit");
        assert_eq!(fake.calls.lock().unwrap().len(), MAX_REDIRECTS + 1);
    }

    #[test]
    fn guarded_transport_refuses_private_literal_without_contacting_it() {
        let result =
            check_link_reachability(&["http://127.0.0.1/".into()], 1, Duration::from_secs(1))
                .unwrap();
        assert_eq!(result.observations[0].status, ReachabilityStatus::Uncertain);
    }
}
