//! Post-crawl HEAD-probe for well-known machine-readable artifacts.
//!
//! The page-crawler skips non-HTML responses, so artifacts like
//! `facts.json`, `llms-full.txt`, and any `.md.txt` mirrors only
//! reachable via `manifest.json` aren't recorded as visited even
//! when they exist and return 200. Surface discovery downstream
//! reports them as missing.
//!
//! This module runs *after* the page crawl. It uses the optional
//! `manifest.json` download (Aeptus's discovery contract — `[{ kind, path, ... }]` under
//! `artifacts`), then HEAD-probes each manifest-listed path plus a
//! short canonical fallback list (`facts.json`,
//! `.well-known/facts.json`, `aexeo-truth.json`, `llms-full.txt`).
//! Successful 2xx paths are recorded on `CrawlMeta.probed_artifact_paths`
//! and folded into `Site::indexed_paths` at site-build time.
//!
//! Privacy: probes go through the crawl's `HttpFetcher`, so credentials
//! reach only the crawl origin and private-network policy applies. Probes are time-boxed (3-second per-request timeout)
//! and bounded (no more than 64 paths probed per crawl) so a
//! manifest with thousands of entries can't blow up the audit budget.

use aexeo_contracts::Finding;
use anyhow::Result;
use std::collections::HashMap;
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

use super::egress::refused_finding;
use super::http::{FetchResult, HttpFetcher};
use super::robots::RobotsPolicy;

pub(super) const PER_PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_PROBES_PER_CRAWL: usize = 64;

pub(super) fn artifact_workers(max_workers: usize, delay_ms: u64) -> usize {
    if delay_ms > 0 { 1 } else { max_workers.max(1) }
}

/// Claim each request and its output slot together. The queue lock never
/// spans I/O. A slow request cannot block dispatch to an idle worker.
pub(super) fn fetch_ordered<T: Sync, R: Send>(
    requests: &[T],
    workers: usize,
    fetch: impl Fn(&T) -> R + Sync,
) -> Vec<R> {
    let workers = workers.min(requests.len());
    if workers <= 1 {
        return requests.iter().map(fetch).collect();
    }

    let mut results: Vec<_> = requests.iter().map(|_| None).collect();
    let queue = Mutex::new(requests.iter().zip(&mut results));
    let work = || loop {
        let Some((request, slot)) = queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .next()
        else {
            break;
        };
        *slot = Some(fetch(request));
    };
    thread::scope(|scope| {
        for _ in 1..workers {
            // The caller participates, so even if a thread cannot be
            // created, the remaining work still runs exactly once.
            if thread::Builder::new().spawn_scoped(scope, work).is_err() {
                break;
            }
        }
        work();
    });
    results
        .into_iter()
        .map(|r| match r {
            Some(result) => result,
            None => unreachable!("all scoped workers joined before collecting results"),
        })
        .collect()
}

/// Default canonical artifact paths probed even when manifest.json
/// isn't reachable. These are the discovery files Aexeo's own
/// `generate` command produces (facts.json, llms-full.txt), the
/// legacy `aexeo-truth.json` for sites that haven't migrated, plus
/// the well-known agent-discovery artifacts the AGT rule group
/// audits (api-catalog per RFC 9727, mcp server-card per
/// SEP-1649). Probing them unconditionally is cheap (HEAD per
/// path, time-boxed) and means AGT rules get a free presence
/// signal during live crawls without needing a separate probe
/// step keyed to whether `[agent_discovery] enabled = true`.
/// Sites that don't enable AGT rules just see the probed paths
/// recorded on `CrawlMeta` without any rule-side effect.
const FALLBACK_ARTIFACT_PATHS: &[&str] = &[
    "facts.json",
    ".well-known/facts.json",
    "aexeo-truth.json",
    "llms-full.txt",
    ".well-known/api-catalog",
    ".well-known/mcp/server-card.json",
];

/// HEAD-probe well-known machine-readable artifacts at `base_url`
/// and return the paths that responded with 2xx. Manifest-first:
/// if `manifest.json` is reachable and parses, every `path` it
/// declares under `artifacts` joins the fallback candidates up to
/// the crawl limit. Each approved target needs a real 2xx HEAD,
/// even if the manifest claims it exists.
///
/// Network failures, non-JSON manifests, manifest entries without
/// `path`, and non-2xx HEAD responses are all silently skipped; fetches
/// the crawl policy refused are returned as findings.
/// The function never errors — at worst it returns an empty Vec
/// and the caller sees the same false-negative pre-fix behavior
/// (no regression vs not probing at all).
pub(super) fn probe_well_known_artifacts(
    base_url: &str,
    http: &HttpFetcher,
    robots: &RobotsPolicy,
    workers: usize,
    manifest: Option<(String, Result<FetchResult>)>,
) -> (Vec<String>, Vec<Finding>) {
    let mut findings = Vec::new();
    let manifest_paths = manifest
        .and_then(|(url, response)| manifest_paths(&url, response, &mut findings))
        .unwrap_or_default();
    let verified = probe_paths(
        base_url.trim_end_matches('/'),
        robots,
        workers,
        manifest_paths,
        &mut findings,
        |url| http.head_status(url, PER_PROBE_TIMEOUT),
    );
    (verified, findings)
}

fn manifest_paths(
    url: &str,
    response: Result<FetchResult>,
    findings: &mut Vec<Finding>,
) -> Option<Vec<String>> {
    let fetched = match response {
        Ok(fetched) => fetched,
        Err(error) => {
            findings.extend(refused_finding(url, &error));
            return None;
        }
    };
    if !fetched
        .status_code
        .is_some_and(|code| (200..300).contains(&code))
    {
        return None;
    }
    let body = fetched.body?;
    let parsed: serde_json::Value = serde_json::from_str(&body).ok()?;
    let entries = parsed.get("artifacts")?.as_array()?;
    let paths = entries
        .iter()
        .filter_map(|entry| entry.get("path")?.as_str().map(str::to_string))
        .collect();
    Some(paths)
}

fn probe_paths(
    base_url: &str,
    robots: &RobotsPolicy,
    workers: usize,
    manifest_paths: Vec<String>,
    findings: &mut Vec<Finding>,
    head: impl Fn(&str) -> Result<reqwest::StatusCode> + Sync,
) -> Vec<String> {
    // The limit counts distinct candidate spellings, including disallowed
    // paths and aliases. Neither filtering nor sharing a HEAD frees a slot.
    let mut candidates: Vec<_> = FALLBACK_ARTIFACT_PATHS
        .iter()
        .map(|s| s.to_string())
        .collect();
    for path in manifest_paths {
        if candidates.len() == MAX_PROBES_PER_CRAWL {
            break;
        }
        if !candidates.contains(&path) {
            candidates.push(path);
        }
    }

    let mut targets = Vec::new();
    let mut indices = HashMap::new();
    let mut approved = Vec::new();
    for path in candidates {
        // Check the listed spelling independently, then the actual request
        // if trimming a leading slash changed the robots path.
        if path.starts_with('/') && !robots.allows_url(&format!("{base_url}/{path}")) {
            continue;
        }
        let trimmed = path.trim_start_matches('/');
        let url = format!("{base_url}/{trimmed}");
        if !robots.allows_url(&url) {
            continue;
        }
        let index = *indices.entry(trimmed.to_owned()).or_insert_with(|| {
            targets.push(url);
            targets.len() - 1
        });
        approved.push((path, index));
    }

    let results = fetch_ordered(&targets, workers, |url| head(url));
    let mut verified = Vec::new();
    for (path, index) in approved {
        match &results[index] {
            Ok(status) if status.is_success() => verified.push(path),
            Ok(_) => {}
            Err(error) => findings.extend(refused_finding(&targets[index], error)),
        }
    }
    verified
}

#[cfg(test)]
mod tests {
    use super::{artifact_workers, probe_paths, probe_well_known_artifacts};
    use crate::config::Config;
    use crate::runtime::egress::{CrawlEgress, FetchRefused};
    use crate::runtime::http::HttpFetcher;
    use crate::runtime::robots::RobotsPolicy;
    use crate::runtime::snapshot::RuntimeSnapshotBuilder;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};
    use std::thread;

    fn probe(base_url: &str) -> Vec<String> {
        let config = Config::default();
        let egress = CrawlEgress::new(base_url, true);
        let http = HttpFetcher::new(&config.runtime(), &egress).unwrap();
        let robots = RobotsPolicy::default();
        let downloads = RuntimeSnapshotBuilder::new().capture_optional_artifacts(
            &format!("{base_url}/"),
            &http,
            &robots,
            3,
        );
        probe_well_known_artifacts(base_url, &http, &robots, 3, downloads.manifest).0
    }

    #[test]
    fn probes_share_approved_targets_and_preserve_candidate_order() {
        use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
        use std::time::Duration;

        let robots = RobotsPolicy::parse(
            "User-agent: *\nDisallow: /blocked\nDisallow: //llms-full.txt",
            "aexeo",
        );
        let mut paths = vec![
            "/facts.json".into(),
            "/facts.json".into(),
            "/llms-full.txt".into(),
            "blocked".into(),
            "/blocked".into(),
        ];
        paths.extend((0..100).map(|i| format!("extra-{i}")));
        let calls = Mutex::new(Vec::new());
        let active = AtomicUsize::new(0);
        let (ready, wait) = std::sync::mpsc::channel();
        let wait = Mutex::new(wait);
        let mut findings = Vec::new();
        let paths = probe_paths(
            "https://example.test",
            &robots,
            2,
            paths,
            &mut findings,
            |url| {
                let path = url.strip_prefix("https://example.test/").unwrap();
                calls.lock().unwrap().push(path.to_owned());
                assert!(active.fetch_add(1, SeqCst) < 2);
                // Hold the first request until a worker has picked up the third.
                if path == "facts.json" {
                    wait.lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(5))
                        .unwrap();
                } else if path == "aexeo-truth.json" {
                    ready.send(()).unwrap();
                }
                active.fetch_sub(1, SeqCst);
                match path {
                    "facts.json" | ".well-known/facts.json" => {
                        Err(FetchRefused(path.into()).into())
                    }
                    "extra-0" => Ok(reqwest::StatusCode::NOT_FOUND),
                    "extra-1" => Err(anyhow::anyhow!("offline")),
                    _ => Ok(reqwest::StatusCode::OK),
                }
            },
        );
        // Six fallbacks + four distinct new spellings leave 54 slots,
        // even though three are denied and one shares a fallback request.
        let calls = calls.into_inner().unwrap();
        assert_eq!(calls.len(), 60);
        assert_eq!(calls.iter().filter(|s| *s == "facts.json").count(), 1);
        assert!(!calls.iter().any(|s| s.contains("blocked")));
        assert_eq!(&paths[..2], ["aexeo-truth.json", "llms-full.txt"]);
        assert_eq!(paths[4], "extra-2");
        assert_eq!(paths.last().unwrap(), "extra-53");
        assert_eq!(paths.len(), 56);
        assert_eq!(
            findings
                .iter()
                .map(|f| f.message.as_str())
                .collect::<Vec<_>>(),
            ["facts.json", ".well-known/facts.json", "facts.json"]
        );
    }

    #[test]
    fn delay_and_single_worker_modes_keep_requests_serial() {
        for workers in [
            artifact_workers(0, 0),
            artifact_workers(1, 0),
            artifact_workers(8, 1),
        ] {
            assert_eq!(workers, 1);
            let calls = Mutex::new(Vec::new());
            let caller = thread::current().id();
            let paths = probe_paths(
                "https://example.test",
                &RobotsPolicy::default(),
                workers,
                vec!["/facts.json".into()],
                &mut Vec::new(),
                |url| {
                    assert_eq!(thread::current().id(), caller);
                    calls.lock().unwrap().push(
                        url.strip_prefix("https://example.test/")
                            .unwrap()
                            .to_owned(),
                    );
                    Ok(reqwest::StatusCode::OK)
                },
            );
            assert_eq!(calls.into_inner().unwrap(), super::FALLBACK_ARTIFACT_PATHS);
            assert_eq!(paths.last().unwrap(), "/facts.json");
        }
        assert_eq!(artifact_workers(3, 0), 3);
    }

    /// Tiny single-thread HTTP server used by the probe tests. Each
    /// recorded path responds with the configured status; unknown
    /// paths return 404. The handler runs as long as `keep_running`
    /// is true.
    fn spawn_probe_server(
        responses: std::collections::BTreeMap<String, (u16, &'static str, &'static str)>,
    ) -> (String, Arc<Mutex<bool>>, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let base_url = format!("http://127.0.0.1:{port}");
        let keep_running = Arc::new(Mutex::new(true));
        let keep_running_thread = keep_running.clone();
        let handle = thread::spawn(move || {
            listener.set_nonblocking(true).unwrap();
            for stream in listener.incoming() {
                if !*keep_running_thread.lock().unwrap() {
                    break;
                }
                let mut stream = match stream {
                    Ok(s) => s,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(std::time::Duration::from_millis(10));
                        continue;
                    }
                    Err(_) => continue,
                };
                // The accepted socket must be blocking. Whether O_NONBLOCK is
                // inherited from a non-blocking listener is platform- and
                // kernel-dependent; when it is, `read` returns WouldBlock
                // before the request bytes have arrived, `read_size` becomes
                // 0, and the connection is dropped without a response. That
                // race is the second half of this fixture's flakiness.
                let _ = stream.set_nonblocking(false);
                let mut buffer = [0u8; 1024];
                let read_size = stream.read(&mut buffer).unwrap_or(0);
                if read_size == 0 {
                    continue;
                }
                let request = String::from_utf8_lossy(&buffer[..read_size]);
                let mut parts = request.split_whitespace();
                let method = parts.next().unwrap_or("GET").to_ascii_uppercase();
                let path = parts
                    .next()
                    .unwrap_or("/")
                    .trim_start_matches('/')
                    .to_string();
                // A HEAD response carries the headers of the equivalent GET
                // but no body. `Content-Length` still describes the body a GET
                // would return. Replying to HEAD with a body makes the client
                // read those bytes as a second, unsolicited response on the
                // connection, which shows up as an intermittent
                // `UnexpectedMessage` or a silently empty result — this
                // probe issues HEAD for every candidate artifact path.
                let is_head = method == "HEAD";
                let response = match responses.get(&path) {
                    Some((status, content_type, body)) => {
                        let mut head = format!(
                            "HTTP/1.1 {} OK\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            status,
                            content_type,
                            body.len()
                        );
                        if !is_head {
                            head.push_str(body);
                        }
                        head
                    }
                    None => {
                        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            .to_string()
                    }
                };
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
        });
        (base_url, keep_running, handle)
    }

    #[test]
    fn probe_returns_paths_that_respond_2xx() {
        let mut responses = std::collections::BTreeMap::new();
        responses.insert(
            "facts.json".to_string(),
            (200, "application/json", "{\"version\": 1}"),
        );
        responses.insert(
            "llms-full.txt".to_string(),
            (200, "text/plain", "site full context"),
        );
        let (base_url, keep, handle) = spawn_probe_server(responses);

        let probed = probe(&base_url);

        *keep.lock().unwrap() = false;
        let _ = handle.join();

        assert!(probed.contains(&"facts.json".to_string()));
        assert!(probed.contains(&"llms-full.txt".to_string()));
        assert!(!probed.contains(&"aexeo-truth.json".to_string()));
    }

    #[test]
    fn probe_picks_up_paths_from_manifest_json() {
        let mut responses = std::collections::BTreeMap::new();
        responses.insert(
            "manifest.json".to_string(),
            (
                200,
                "application/json",
                r#"{"version": 1, "artifacts": [{"kind": "facts", "path": "facts.json"}, {"kind": "markdown_mirror", "path": "about.md.txt"}]}"#,
            ),
        );
        responses.insert(
            "facts.json".to_string(),
            (200, "application/json", "{\"v\": 1}"),
        );
        responses.insert("about.md.txt".to_string(), (200, "text/plain", "# About"));
        let (base_url, keep, handle) = spawn_probe_server(responses);

        let probed = probe(&base_url);

        *keep.lock().unwrap() = false;
        let _ = handle.join();

        assert!(probed.contains(&"facts.json".to_string()));
        assert!(
            probed.contains(&"about.md.txt".to_string()),
            "manifest-listed paths should be probed even when not in fallback list"
        );
    }

    /// Regression: the probe issues HEAD for every candidate artifact path,
    /// and the fixture server used to reply with a body. A client that asked
    /// for HEAD and received one reads those bytes as a second, unsolicited
    /// response on the connection, which surfaced as an intermittent failure
    /// in `probe_picks_up_paths_from_manifest_json` — roughly one run in
    /// fourteen, and only under load.
    ///
    /// Assert the wire behaviour directly with a raw socket rather than
    /// through the probe, so the failure mode is pinned precisely: the
    /// `Content-Length` header must still describe the body a GET would
    /// return, but no body may follow it for HEAD.
    #[test]
    fn fixture_server_omits_the_body_for_head_but_keeps_content_length() {
        let mut responses = std::collections::BTreeMap::new();
        responses.insert(
            "facts.json".to_string(),
            (200, "application/json", "{\"version\": 1}"),
        );
        let (base_url, keep, handle) = spawn_probe_server(responses);

        let raw_head = send_raw_request(&base_url, "HEAD /facts.json HTTP/1.1");
        assert!(
            raw_head.contains("Content-Length: 14"),
            "HEAD must still advertise the GET body length: {raw_head}"
        );
        assert!(
            !raw_head.contains("{\"version\": 1}"),
            "a HEAD response must not carry a body: {raw_head}"
        );

        let raw_get = send_raw_request(&base_url, "GET /facts.json HTTP/1.1");
        assert!(
            raw_get.contains("{\"version\": 1}"),
            "GET must still return the body: {raw_get}"
        );

        *keep.lock().unwrap() = false;
        let _ = handle.join();
    }

    /// Send one request over a fresh socket and return the raw response.
    fn send_raw_request(base_url: &str, request_line: &str) -> String {
        use std::io::{Read as _, Write as _};
        use std::net::TcpStream;
        use std::time::Duration;

        let address = base_url.trim_start_matches("http://").to_string();
        let mut stream = TcpStream::connect(address).expect("connect to fixture server");
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .expect("set read timeout");
        stream
            .write_all(format!("{request_line}\r\nHost: fixture\r\n\r\n").as_bytes())
            .expect("write request");
        let mut raw = String::new();
        // The server closes after one response, so read to EOF.
        let _ = stream.read_to_string(&mut raw);
        raw
    }
}
