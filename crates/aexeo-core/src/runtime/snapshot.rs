use aexeo_contracts::{Finding, FindingScope};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::time::Instant;

use super::artifact_probe::{PER_PROBE_TIMEOUT, fetch_ordered};
use super::fetcher::fetch_error_summary;
use super::graph::response_report_path;
use super::http::{FetchResult, HttpFetcher};
use super::robots::RobotsPolicy;
use crate::site::{
    CrawlMeta, DeploymentModel, Site, SiteArtifacts, SiteBuildInput, build_page_from_source,
    build_site_from_parts,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CapturedPage {
    body: String,
    headers: BTreeMap<String, String>,
    #[serde(default)]
    crawl_response: Option<aexeo_contracts::CrawlResponseProvenance>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub(crate) struct RuntimeSnapshotState {
    pages: HashMap<String, CapturedPage>,
    robots_text: Option<String>,
    llms_text: Option<String>,
    sitemap_text: Option<String>,
    #[serde(default)]
    failed_responses: Vec<aexeo_contracts::CrawlResponseProvenance>,
}

impl RuntimeSnapshotState {
    /// Distinct release markers of the pages captured so far.
    pub(crate) fn release_markers(&self) -> std::collections::BTreeSet<String> {
        self.pages
            .values()
            .filter_map(|page| page.crawl_response.as_ref()?.release_marker.clone())
            .collect()
    }
}

pub(crate) struct RuntimeSnapshotBuilder {
    pages: HashMap<String, CapturedPage>,
    robots_text: Option<String>,
    llms_text: Option<String>,
    sitemap_text: Option<String>,
    failed_responses: Vec<aexeo_contracts::CrawlResponseProvenance>,
    robots_skipped_urls: Vec<String>,
}

#[derive(Default)]
pub(super) struct ArtifactDownloads {
    pub optional_fetch_us: u64,
    pub warnings: Vec<Finding>,
    pub manifest: Option<(String, Result<FetchResult>)>,
}

impl RuntimeSnapshotBuilder {
    pub(crate) fn new() -> Self {
        Self {
            pages: HashMap::new(),
            robots_text: None,
            llms_text: None,
            sitemap_text: None,
            failed_responses: Vec::new(),
            robots_skipped_urls: Vec::new(),
        }
    }

    pub(crate) fn from_state(state: RuntimeSnapshotState) -> Self {
        Self {
            pages: state.pages,
            robots_text: state.robots_text,
            llms_text: state.llms_text,
            sitemap_text: state.sitemap_text,
            failed_responses: state.failed_responses,
            robots_skipped_urls: Vec::new(),
        }
    }

    pub(crate) fn checkpoint_state(&self) -> RuntimeSnapshotState {
        RuntimeSnapshotState {
            pages: self.pages.clone(),
            robots_text: self.robots_text.clone(),
            llms_text: self.llms_text.clone(),
            sitemap_text: self.sitemap_text.clone(),
            failed_responses: self.failed_responses.clone(),
        }
    }

    /// Record a non-2xx response. It is not a page of the site: its route stays
    /// out of the snapshot, so broken-link rules report the links pointing at it.
    pub(crate) fn record_failed_response(
        &mut self,
        response: aexeo_contracts::CrawlResponseProvenance,
    ) {
        self.failed_responses.push(response);
    }

    pub(crate) fn set_robots_text(&mut self, text: Option<String>) {
        self.robots_text = text;
    }

    pub(crate) fn set_robots_skipped_urls(&mut self, urls: Vec<String>) {
        self.robots_skipped_urls = urls;
    }

    /// Capture a page under its final route. A route reached by several
    /// requests keeps one capture, chosen by [`arrival_rank`] whatever the
    /// fetch order, and the provenance of every other request in
    /// `redirected_arrivals`.
    pub(crate) fn write_page(
        &mut self,
        route: &str,
        body: &str,
        headers: &BTreeMap<String, String>,
        crawl_response: Option<aexeo_contracts::CrawlResponseProvenance>,
    ) -> Result<()> {
        let incoming = CapturedPage {
            body: body.to_string(),
            headers: headers.clone(),
            crawl_response,
        };
        let page = match self.pages.remove(route) {
            Some(existing) => merge_captures(existing, incoming),
            None => incoming,
        };
        self.pages.insert(route.to_string(), page);
        Ok(())
    }

    /// Fetch the optional site artifacts. They are optional: one that cannot be
    /// fetched is reported as a warning and must not discard the finished crawl.
    pub(super) fn capture_optional_artifacts(
        &mut self,
        base_url: &str,
        http: &HttpFetcher,
        robots: &RobotsPolicy,
        workers: usize,
    ) -> ArtifactDownloads {
        let started_at = Instant::now();
        let requests: Vec<_> = ["llms.txt", "sitemap.xml", "manifest.json"]
            .into_iter()
            .map(|name| (name, format!("{base_url}{name}")))
            .filter(|(_, url)| robots.allows_url(url))
            .collect();
        let mut downloads = ArtifactDownloads {
            optional_fetch_us: started_at.elapsed().as_micros() as u64,
            ..Default::default()
        };
        let results = fetch_ordered(&requests, workers, |(name, url)| {
            let response = if *name == "manifest.json" {
                http.fetch_with_timeout(url, PER_PROBE_TIMEOUT)
            } else {
                http.fetch(url)
            };
            (response, started_at.elapsed().as_micros() as u64)
        });
        for ((artifact, url), (response, elapsed_us)) in requests.into_iter().zip(results) {
            if artifact == "manifest.json" {
                downloads.manifest = Some((url, response));
                continue;
            }
            // Count wall time through the last snapshot GET, excluding
            // any additional wait for discovery's manifest.
            downloads.optional_fetch_us = downloads.optional_fetch_us.max(elapsed_us);
            let fetched = match response {
                Ok(fetched) => fetched,
                Err(error) => {
                    downloads.warnings.push(Finding {
                        rule_id: "CRW002".to_string(),
                        message: format!("could not fetch {artifact}: {}", fetch_error_summary(&error)),
                        path: format!("crawl/{artifact}"),
                        line: 1,
                        column: 1,
                        severity: "warning".to_string(),
                        suggestion: Some(
                            "rules about this artifact did not see it; re-run the crawl to rule out a transient failure"
                                .to_string(),
                        ),
                        scope: FindingScope::Sitewide,
                        subject: None,
                    });
                    continue;
                }
            };
            if fetched.status_code.unwrap_or(500) >= 400 {
                continue;
            }
            let Some(body) = fetched.body else {
                continue;
            };
            match artifact {
                "llms.txt" => self.llms_text = Some(body),
                "sitemap.xml" => self.sitemap_text = Some(body),
                _ => {}
            }
        }
        downloads
    }

    pub(crate) fn finalize(
        self,
        visited_pages: usize,
        max_pages: usize,
        discovered_internal_routes: usize,
        truncated: bool,
    ) -> Result<(Site, Vec<Finding>)> {
        build_runtime_site_from_owned_pages(
            self.pages,
            SiteArtifacts {
                llms_text: self.llms_text,
                robots_text: self.robots_text,
                sitemap_text: self.sitemap_text,
            },
            CrawlMeta {
                visited_pages,
                max_pages,
                discovered_internal_routes,
                truncated,
                probed_artifact_paths: Vec::new(),
                failed_responses: self.failed_responses,
                robots_skipped_urls: self.robots_skipped_urls,
            },
        )
    }

    pub(crate) fn preview(
        &self,
        visited_pages: usize,
        max_pages: usize,
        discovered_internal_routes: usize,
        truncated: bool,
    ) -> Result<(Site, Vec<Finding>)> {
        build_runtime_site_from_borrowed_pages(
            &self.pages,
            SiteArtifacts {
                llms_text: self.llms_text.clone(),
                robots_text: self.robots_text.clone(),
                sitemap_text: self.sitemap_text.clone(),
            },
            CrawlMeta {
                visited_pages,
                max_pages,
                discovered_internal_routes,
                truncated,
                probed_artifact_paths: Vec::new(),
                failed_responses: self.failed_responses.clone(),
                robots_skipped_urls: self.robots_skipped_urls.clone(),
            },
        )
    }
}

/// Merge two captures of one route. The capture with the lower
/// [`arrival_rank`] is kept; the other request, and every arrival either
/// already held, become `redirected_arrivals`, sorted and deduplicated by
/// requested URL so the result does not depend on fetch order. Without
/// provenance on both sides there is nothing to keep: the later capture wins.
fn merge_captures(existing: CapturedPage, incoming: CapturedPage) -> CapturedPage {
    let keep_existing = match (&existing.crawl_response, &incoming.crawl_response) {
        (Some(old), Some(new)) => arrival_rank(old) <= arrival_rank(new),
        _ => return incoming,
    };
    let (mut kept, other) = if keep_existing {
        (existing, incoming)
    } else {
        (incoming, existing)
    };
    if let (Some(primary), Some(mut other)) = (kept.crawl_response.as_mut(), other.crawl_response) {
        let mut arrivals = std::mem::take(&mut primary.redirected_arrivals);
        arrivals.append(&mut other.redirected_arrivals);
        arrivals.push(aexeo_contracts::RedirectedArrival {
            requested_url: other.requested_url,
            redirect_chain: other.redirect_chain,
            redirect_chain_observed: other.redirect_chain_observed,
            status_code: other.status_code,
        });
        arrivals.retain(|arrival| arrival.requested_url != primary.requested_url);
        arrivals.sort_by(|left, right| left.requested_url.cmp(&right.requested_url));
        arrivals.dedup_by(|later, earlier| later.requested_url == earlier.requested_url);
        primary.redirected_arrivals = arrivals;
    }
    kept
}

/// Which of two requests reaching one route keeps the capture: a request
/// answered directly, without redirect, before a redirected one, then the
/// lower requested URL.
fn arrival_rank(response: &aexeo_contracts::CrawlResponseProvenance) -> (bool, &str) {
    let direct = response.redirect_chain.is_empty()
        && response
            .observed_url
            .as_deref()
            .is_none_or(|observed| observed == response.requested_url);
    (!direct, response.requested_url.as_str())
}

fn build_runtime_site_from_owned_pages(
    pages: HashMap<String, CapturedPage>,
    artifacts: SiteArtifacts,
    crawl_meta: CrawlMeta,
) -> Result<(Site, Vec<Finding>)> {
    let mut routes = pages.into_iter().collect::<Vec<_>>();
    routes.sort_by(|left, right| left.0.cmp(&right.0));
    let built_pages = routes
        .into_iter()
        .map(|(route, captured)| {
            let mut page = build_page_from_source(
                PathBuf::from(response_report_path(&route)),
                relative_html_path(&route),
                captured.body,
                captured.headers,
            );
            page.crawl_response = captured.crawl_response;
            page
        })
        .collect::<Vec<_>>();
    build_runtime_site_from_pages(built_pages, artifacts, crawl_meta)
}

fn build_runtime_site_from_borrowed_pages(
    pages: &HashMap<String, CapturedPage>,
    artifacts: SiteArtifacts,
    crawl_meta: CrawlMeta,
) -> Result<(Site, Vec<Finding>)> {
    let mut routes = pages.keys().cloned().collect::<Vec<_>>();
    routes.sort();
    let built_pages = routes
        .iter()
        .map(|route| -> Result<_> {
            let captured = pages
                .get(route)
                .ok_or_else(|| anyhow::anyhow!("missing captured page for route '{route}'"))?;
            let relative_path = relative_html_path(route);
            let mut page = build_page_from_source(
                PathBuf::from(response_report_path(route)),
                relative_path,
                captured.body.clone(),
                captured.headers.clone(),
            );
            page.crawl_response = captured.crawl_response.clone();
            Ok(page)
        })
        .collect::<Result<Vec<_>>>()?;
    build_runtime_site_from_pages(built_pages, artifacts, crawl_meta)
}

fn build_runtime_site_from_pages(
    pages: Vec<crate::site::Page>,
    artifacts: SiteArtifacts,
    crawl_meta: CrawlMeta,
) -> Result<(Site, Vec<Finding>)> {
    let mut crawl_findings = Vec::new();
    let site = build_site_from_parts(SiteBuildInput {
        root: PathBuf::from("crawl"),
        pages,
        artifacts,
        deployment_model: DeploymentModel::RuntimeSnapshot,
        deployment_markers: vec!["runtime crawl snapshot".to_string()],
        crawl_meta: Some(crawl_meta.clone()),
    })?;
    if crawl_meta.truncated {
        crawl_findings.push(Finding {
                rule_id: "CRW003".to_string(),
                message: format!(
                    "crawl stopped at max_pages={} after visiting {} pages; discovered at least {} internal routes, so graph-dependent findings may be incomplete",
                    crawl_meta.max_pages, crawl_meta.visited_pages, crawl_meta.discovered_internal_routes
                ),
                path: "crawl/index.html".to_string(),
                line: 1,
                column: 1,
                severity: "warning".to_string(),
                suggestion: Some("increase --max-pages for a more complete runtime audit".to_string()),
                scope: FindingScope::Sitewide,
                subject: None,
            });
    }
    Ok((site, crawl_findings))
}

fn relative_html_path(route: &str) -> String {
    if route.is_empty() {
        "index.html".to_string()
    } else {
        format!("{route}/index.html")
    }
}

#[cfg(test)]
mod tests {
    use super::{RuntimeSnapshotBuilder, RuntimeSnapshotState};
    use crate::config::Config;
    use crate::runtime::artifact_probe::probe_well_known_artifacts;
    use crate::runtime::egress::CrawlEgress;
    use crate::runtime::http::HttpFetcher;
    use crate::runtime::robots::RobotsPolicy;
    use crate::site::DeploymentModel;

    #[test]
    fn optional_gets_and_manifest_are_in_flight_together() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;
        use std::thread;
        use std::time::{Duration, Instant};

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/", listener.local_addr().unwrap());
        let http =
            HttpFetcher::new(&Config::default().runtime(), &CrawlEgress::new(&base, true)).unwrap();
        let server = thread::spawn(move || {
            // No response until all three GETs have arrived. Bound the
            // fixture lifetime even if a regression omits a request.
            listener.set_nonblocking(true).unwrap();
            let mut pending = Vec::new();
            let deadline = Instant::now() + Duration::from_secs(5);
            while pending.len() < 3 {
                assert!(Instant::now() < deadline, "missing concurrent GET");
                let stream = match listener.accept() {
                    Ok((stream, _)) => stream,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(1));
                        continue;
                    }
                    Err(e) => panic!("accept: {e}"),
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut lines = BufReader::new(&stream).lines();
                let line = lines.next().unwrap().unwrap();
                assert!(line.starts_with("GET /"));
                while !lines.next().unwrap().unwrap().is_empty() {}
                let body = line.split_whitespace().nth(1).unwrap().to_owned();
                pending.push((stream, body));
            }
            for (mut stream, body) in pending {
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        });
        let mut builder = RuntimeSnapshotBuilder::new();
        let downloads =
            builder.capture_optional_artifacts(&base, &http, &RobotsPolicy::default(), 3);
        server.join().unwrap();
        assert!(downloads.warnings.is_empty());
        assert_eq!(builder.llms_text.as_deref(), Some("/llms.txt"));
        assert_eq!(builder.sitemap_text.as_deref(), Some("/sitemap.xml"));
        let (_, manifest) = downloads.manifest.unwrap();
        assert_eq!(manifest.unwrap().body.as_deref(), Some("/manifest.json"));
    }

    #[test]
    fn robots_precedes_downloads_and_policy_warnings_stay_in_order() {
        let base = "http://127.0.0.1/";
        let egress = CrawlEgress::new("https://example.test/", false);
        let http = HttpFetcher::new(&Config::default().runtime(), &egress).unwrap();
        let mut builder = RuntimeSnapshotBuilder::new();
        let denied = builder.capture_optional_artifacts(base, &http, &RobotsPolicy::DenyAll, 3);
        assert!(denied.warnings.is_empty());
        assert!(denied.manifest.is_none());

        let robots = RobotsPolicy::default();
        let downloads = builder.capture_optional_artifacts(base, &http, &robots, 3);
        let warnings: Vec<_> = downloads
            .warnings
            .iter()
            .map(|f| (f.rule_id.as_str(), f.path.as_str()))
            .collect();
        assert_eq!(
            warnings,
            [
                ("CRW002", "crawl/llms.txt"),
                ("CRW002", "crawl/sitemap.xml")
            ]
        );
        let (paths, refused) =
            probe_well_known_artifacts(base, &http, &robots, 3, downloads.manifest);
        assert!(paths.is_empty());
        assert_eq!(refused.len(), 7);
        assert!(refused.iter().all(|f| f.rule_id == "CRW001"));
        assert!(refused[0].message.contains("/manifest.json"));
        assert!(refused[1].message.contains("/facts.json"));
    }

    #[test]
    fn snapshot_builder_rewrites_runtime_paths() {
        let mut builder = RuntimeSnapshotBuilder::new();
        builder
            .write_page(
                "about",
                "<html><head><title>About</title><meta name=\"description\" content=\"About\"></head><body><h1>About</h1></body></html>",
                &std::collections::BTreeMap::new(),
                None,
            )
            .unwrap();

        let (site, findings) = builder.finalize(1, 10, 2, false).unwrap();
        assert!(findings.is_empty());
        assert_eq!(site.deployment_model, DeploymentModel::RuntimeSnapshot);
        assert_eq!(
            site.page("about").unwrap().path,
            std::path::PathBuf::from("crawl/about/index.html")
        );
    }

    #[test]
    fn response_provenance_survives_checkpoints_and_audit_snapshots() {
        let provenance = aexeo_contracts::CrawlResponseProvenance {
            requested_url: "https://example.test/old".into(),
            observed_url: Some("https://example.test/new".into()),
            status_code: Some(200),
            headers_observed: true,
            redirect_chain: vec![aexeo_contracts::RedirectHop {
                url: "https://example.test/old".into(),
                status_code: 301,
            }],
            release_marker: Some("r1".into()),
            ..Default::default()
        };
        let mut builder = RuntimeSnapshotBuilder::new();
        builder
            .write_page(
                "new",
                "<html></html>",
                &Default::default(),
                Some(provenance.clone()),
            )
            .unwrap();
        let restored = RuntimeSnapshotBuilder::from_state(builder.checkpoint_state());
        let (site, _) = restored.finalize(1, 10, 1, false).unwrap();
        let artifact = crate::site::audit_site_snapshot(&site, Some("https://example.test"));
        assert_eq!(artifact.pages[0].crawl_response.as_ref(), Some(&provenance));
        let serialized = serde_json::to_string(&artifact).unwrap();
        let parsed = serde_json::from_str(&serialized).unwrap();
        let restored_site = crate::site::build_site_from_audit_snapshot(&parsed).unwrap();
        assert_eq!(
            restored_site.pages[0].crawl_response.as_ref(),
            Some(&provenance)
        );
    }

    fn arrival(requested: &str, chain: &[&str]) -> aexeo_contracts::CrawlResponseProvenance {
        aexeo_contracts::CrawlResponseProvenance {
            requested_url: format!("https://example.test/{requested}"),
            observed_url: Some("https://example.test/new".into()),
            status_code: Some(200),
            headers_observed: true,
            redirect_chain: chain
                .iter()
                .map(|hop| aexeo_contracts::RedirectHop {
                    url: format!("https://example.test/{hop}"),
                    status_code: 301,
                })
                .collect(),
            ..Default::default()
        }
    }

    #[test]
    fn every_request_reaching_a_route_keeps_its_provenance_in_any_order() {
        let fetches = [
            arrival("aold", &["aold"]),
            arrival("new", &[]),
            arrival("zold", &["zold", "middle"]),
        ];
        let orders = [
            [0, 1, 2],
            [0, 2, 1],
            [1, 0, 2],
            [1, 2, 0],
            [2, 0, 1],
            [2, 1, 0],
        ];
        let merged = orders.map(|order| {
            let mut builder = RuntimeSnapshotBuilder::new();
            for index in order {
                let body = format!("<html>{index}</html>");
                let response = fetches[index].clone();
                builder
                    .write_page("new", &body, &Default::default(), Some(response))
                    .unwrap();
            }
            let page = builder.checkpoint_state().pages.remove("new").unwrap();
            (page.body, page.crawl_response.unwrap())
        });
        let (body, provenance) = &merged[0];
        assert_eq!(body, "<html>1</html>", "the direct fetch keeps the capture");
        assert_eq!(provenance.requested_url, "https://example.test/new");
        assert_eq!(
            provenance.redirected_arrivals,
            [&fetches[0], &fetches[2]].map(|fetch| aexeo_contracts::RedirectedArrival {
                requested_url: fetch.requested_url.clone(),
                redirect_chain: fetch.redirect_chain.clone(),
                redirect_chain_observed: fetch.redirect_chain_observed,
                status_code: Some(200),
            })
        );
        assert!(merged.iter().all(|result| result == &merged[0]));

        // Without a direct fetch, the lowest requested URL keeps the capture.
        let mut builder = RuntimeSnapshotBuilder::new();
        for index in [2, 0] {
            let response = fetches[index].clone();
            builder
                .write_page("new", "<html></html>", &Default::default(), Some(response))
                .unwrap();
        }
        let state = builder.checkpoint_state();
        let provenance = state.pages["new"].crawl_response.as_ref().unwrap();
        assert_eq!(provenance.requested_url, "https://example.test/aold");
        assert_eq!(provenance.redirected_arrivals.len(), 1);
    }

    #[test]
    fn redirected_arrivals_survive_checkpoints_and_audit_snapshots() {
        let mut builder = RuntimeSnapshotBuilder::new();
        for fetch in [arrival("old", &["old"]), arrival("new", &[])] {
            builder
                .write_page("new", "<html></html>", &Default::default(), Some(fetch))
                .unwrap();
        }
        let state = serde_json::to_string(&builder.checkpoint_state()).unwrap();
        let restored = RuntimeSnapshotBuilder::from_state(serde_json::from_str(&state).unwrap());
        let (site, _) = restored.finalize(1, 10, 1, false).unwrap();
        let artifact = crate::site::audit_site_snapshot(&site, Some("https://example.test"));
        let serialized = serde_json::to_value(&artifact).unwrap();
        assert_eq!(
            serialized["pages"][0]["crawl_response"]["redirected_arrivals"],
            serde_json::json!([{"requested_url": "https://example.test/old", "status_code": 200,
                "redirect_chain": [{"url": "https://example.test/old", "status_code": 301}]}])
        );
        let parsed = serde_json::from_value(serialized).unwrap();
        let restored_site = crate::site::build_site_from_audit_snapshot(&parsed).unwrap();
        assert_eq!(
            restored_site.pages[0].crawl_response,
            site.pages[0].crawl_response
        );
    }

    #[test]
    fn provenance_without_redirects_serializes_as_before() {
        let legacy = r#"{"requested_url":"https://example.test/a","observed_url":"https://example.test/a","status_code":200,"headers_observed":true}"#;
        let provenance: aexeo_contracts::CrawlResponseProvenance =
            serde_json::from_str(legacy).unwrap();
        assert!(provenance.redirect_chain.is_empty());
        assert_eq!(serde_json::to_string(&provenance).unwrap(), legacy);
    }

    #[test]
    fn old_checkpoint_has_unknown_response_provenance() {
        let state: RuntimeSnapshotState = serde_json::from_str(r#"{"pages":{"a":{"body":"<html></html>","headers":{}}},"robots_text":null,"llms_text":null,"sitemap_text":null}"#).unwrap();
        let (site, _) = RuntimeSnapshotBuilder::from_state(state)
            .finalize(1, 10, 1, false)
            .unwrap();
        assert!(site.pages[0].crawl_response.is_none());
    }

    #[test]
    fn snapshot_builder_round_trips_checkpoint_state() {
        let mut builder = RuntimeSnapshotBuilder::new();
        builder
            .write_page(
                "docs",
                "<html><head><title>Docs</title><meta name=\"description\" content=\"Docs\"></head><body><h1>Docs</h1></body></html>",
                &std::collections::BTreeMap::new(),
                None,
            )
            .unwrap();
        let state = builder.checkpoint_state();
        let restored = RuntimeSnapshotBuilder::from_state(RuntimeSnapshotState {
            pages: state.pages,
            robots_text: state.robots_text,
            llms_text: state.llms_text,
            sitemap_text: state.sitemap_text,
            failed_responses: state.failed_responses,
        });
        let (site, _) = restored.finalize(1, 10, 1, false).unwrap();
        assert!(site.has_route("docs"));
    }
}
