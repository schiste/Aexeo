//! IndexNow integration: key-file validation, URL ownership checks, batch
//! submission, and the on-disk ledger that makes retries idempotent.

mod attempt;

use anyhow::{Context, Result};
use attempt::{AttemptOutcome, next_attempt_number, pending_retries};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use reqwest::blocking::Client;

use super::now_epoch_seconds;
use crate::error::{UserContext, missing_as_none};
use crate::file_lock::FileLock;
use crate::link_graph::redact_url;
use crate::reporting::{reports_dir, write_private_file};
use url::Url;

const KEY_VALIDATION_TIMEOUT: Duration = Duration::from_secs(15);
const SUBMISSION_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct IndexNowValidation {
    pub site_url: String,
    pub host: String,
    pub key: String,
    pub key_location: String,
    pub validation_mode: String,
    pub key_file_path: Option<String>,
    pub key_file_present: bool,
    pub key_file_matches: bool,
    pub remote_status_code: Option<u16>,
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct IndexNowSubmission {
    pub endpoint: String,
    pub host: String,
    pub submitted_urls: usize,
    pub key_location: String,
    pub status_code: u16,
    pub success: bool,
    pub response_body: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct IndexNowPlan {
    pub endpoint: String,
    pub site_url: String,
    pub host: String,
    pub key_location: String,
    pub validation: IndexNowValidation,
    pub urls: Vec<String>,
    pub submitted_urls: usize,
    pub can_submit: bool,
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]

pub struct IndexNowLedgerEntry {
    pub submitted_at: u64,
    pub attempt: usize,
    pub endpoint: String,
    pub site_url: String,
    pub host: String,
    pub key_location: String,
    pub urls: Vec<String>,
    pub submitted_urls: usize,
    pub status_code: Option<u16>,
    pub success: bool,
    pub retryable: bool,
    pub response_body: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct IndexNowLedger {
    pub entries: Vec<IndexNowLedgerEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct IndexNowRetryReport {
    pub ledger_path: String,
    pub attempted: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub entries: Vec<IndexNowLedgerEntry>,
}

pub(super) fn indexnow_ledger_path(root: &Path) -> PathBuf {
    reports_dir(root).join("indexnow-ledger.json")
}

fn indexnow_host(site_url: &str) -> Result<String> {
    let parsed = Url::parse(site_url).user_context("invalid IndexNow site URL")?;
    parsed
        .host_str()
        .map(str::to_string)
        .user_context("site URL is missing a host")
}

fn validate_indexnow_key_format(key: &str) -> Vec<String> {
    let mut errors = Vec::new();
    if key.trim().is_empty() {
        errors.push("IndexNow key must not be empty".to_string());
    }
    if !key
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        errors.push("IndexNow key must use URL-safe ASCII characters only".to_string());
    }
    errors
}

pub fn validate_indexnow(
    site_url: &str,
    key: &str,
    root: Option<&Path>,
) -> Result<IndexNowValidation> {
    let host = indexnow_host(site_url)?;
    let key_location = format!("{}/{}.txt", site_url.trim_end_matches('/'), key);
    let key_file_path = root.map(|value| value.join(format!("{key}.txt")));
    let mut errors = validate_indexnow_key_format(key);
    let validation_mode = if root.is_some() { "local" } else { "remote" }.to_string();
    let (key_file_present, key_file_matches, remote_status_code, file_warning) =
        if !errors.is_empty() {
            // Report malformed keys without using them as paths or URLs.
            (false, false, None, None)
        } else if let Some(path) = &key_file_path {
            // The filename itself contains the key and must stay out of diagnostics.
            match missing_as_none(fs::read_to_string(path))
                .user_context("cannot read the local IndexNow key file")?
            {
                Some(content) => (true, content.trim() == key, None, None),
                None => (
                    false,
                    false,
                    None,
                    Some("missing local key file".to_string()),
                ),
            }
        } else {
            let client = Client::builder().timeout(KEY_VALIDATION_TIMEOUT).build()?;
            match client.get(&key_location).send() {
                Ok(response) => {
                    let status_code = response.status().as_u16();
                    if !response.status().is_success() {
                        (
                            false,
                            false,
                            Some(status_code),
                            Some(format!(
                                "remote key file check returned HTTP {} from {}",
                                status_code,
                                redact_url(site_url)
                            )),
                        )
                    } else {
                        let content = response
                            .text()
                            .map_err(reqwest::Error::without_url)
                            .context("cannot read the remote IndexNow key file")?;
                        (true, content.trim() == key, Some(status_code), None)
                    }
                }
                Err(error) => (
                    false,
                    false,
                    None,
                    Some(format!(
                        "failed to fetch remote key file for {}: {}",
                        redact_url(site_url),
                        error.without_url()
                    )),
                ),
            }
        };
    let mut warnings = Vec::new();
    if let Some(warning) = file_warning {
        warnings.push(warning);
    }
    if key_file_present && !key_file_matches {
        errors.push(
            "IndexNow key file exists but its contents do not match the provided key".to_string(),
        );
    }
    Ok(IndexNowValidation {
        site_url: site_url.to_string(),
        host,
        key: key.to_string(),
        key_location,
        validation_mode,
        key_file_path: key_file_path.map(|path| path.to_string_lossy().into_owned()),
        key_file_present,
        key_file_matches,
        remote_status_code,
        errors,
        warnings,
    })
}

pub fn submit_indexnow(
    endpoint: &str,
    site_url: &str,
    key: &str,
    urls: &[String],
) -> Result<IndexNowSubmission> {
    SubmissionBatch::new(site_url, key, urls)?.send(endpoint)
}

/// Check the exact outbound sequence. Only a dry run deduplicates URLs.
/// All senders use this constructor before probing the key or writing files.
pub(super) struct SubmissionBatch<'a> {
    site_url: &'a str,
    key: &'a str,
    urls: &'a [String],
}

impl<'a> SubmissionBatch<'a> {
    pub(super) fn new(site_url: &'a str, key: &'a str, urls: &'a [String]) -> Result<Self> {
        let errors = batch_errors(&indexnow_host(site_url)?, urls);
        if !errors.is_empty() {
            crate::user_bail!("IndexNow validation failed: {}", errors.join("; "));
        }
        Ok(Self {
            site_url,
            key,
            urls,
        })
    }

    pub(super) fn validate_key(&self, root: Option<&Path>) -> Result<IndexNowValidation> {
        let validation = validate_indexnow(self.site_url, self.key, root)?;
        if !validation.errors.is_empty() {
            crate::user_bail!(
                "IndexNow validation failed: {}",
                validation.errors.join("; ")
            );
        }
        Ok(validation)
    }

    fn send(&self, endpoint: &str) -> Result<IndexNowSubmission> {
        let validation = self.validate_key(None)?;
        let client = Client::builder().timeout(SUBMISSION_TIMEOUT).build()?;
        let payload = json!({
            "host": validation.host,
            "key": self.key,
            "keyLocation": validation.key_location,
            "urlList": self.urls,
        });
        let response = client
            .post(endpoint)
            .header("content-type", "application/json")
            .body(payload.to_string())
            .send()
            .map_err(reqwest::Error::without_url)
            .with_context(|| {
                format!(
                    "failed to submit IndexNow payload to {}",
                    redact_url(endpoint)
                )
            })?;
        let status_code = response.status().as_u16();
        // Only the status determines retry eligibility. The diagnostic body is
        // optional; losing it must never replay a submission the server accepted.
        let response_body = response
            .text()
            .ok()
            .filter(|text: &String| !text.trim().is_empty());
        Ok(IndexNowSubmission {
            endpoint: endpoint.to_string(),
            host: validation.host,
            submitted_urls: self.urls.len(),
            key_location: validation.key_location,
            status_code,
            success: AttemptOutcome::from_status(Some(status_code)) == AttemptOutcome::Succeeded,
            response_body,
        })
    }
}

fn normalize_indexnow_urls(urls: &[String]) -> Vec<String> {
    let mut normalized = BTreeSet::new();
    for url in urls {
        let trimmed = url.trim();
        if !trimmed.is_empty() {
            normalized.insert(trimmed.to_string());
        }
    }
    normalized.into_iter().collect()
}

fn batch_errors(host: &str, urls: &[String]) -> Vec<String> {
    let mut errors = Vec::new();
    if urls.is_empty() {
        errors.push("at least one URL is required for IndexNow submission".to_string());
    }
    if urls.len() > 10_000 {
        errors.push(format!(
            "IndexNow payload contains {} URLs; split submissions into batches of at most 10,000 URLs",
            urls.len()
        ));
    }
    for url in urls {
        let parsed = match Url::parse(url) {
            Ok(parsed) => parsed,
            Err(error) => {
                errors.push(format!("invalid URL: {error}"));
                continue;
            }
        };
        if !matches!(parsed.scheme(), "http" | "https") {
            errors.push("URL must use http or https".to_string());
        }
        if parsed.host_str() != Some(host) {
            errors.push(format!(
                "URL '{}' is not owned by IndexNow host '{}'",
                redact_url(url),
                host
            ));
        }
    }
    errors
}

pub fn plan_indexnow_submission(
    endpoint: &str,
    site_url: &str,
    key: &str,
    root: Option<&Path>,
    urls: &[String],
) -> Result<IndexNowPlan> {
    let validation = validate_indexnow(site_url, key, root)?;
    let normalized_urls = normalize_indexnow_urls(urls);
    let mut errors = validation.errors.clone();
    let mut warnings = validation.warnings.clone();
    if !validation.key_file_present {
        errors.push(format!(
            "IndexNow key file must be present before submission for {}",
            redact_url(site_url)
        ));
    }
    errors.extend(batch_errors(&validation.host, &normalized_urls));
    if validation.validation_mode == "remote" {
        warnings.push(
            "remote validation checks the live key file; use --path for local pre-publish validation"
                .to_string(),
        );
    }
    let can_submit = errors.is_empty();
    Ok(IndexNowPlan {
        endpoint: endpoint.to_string(),
        site_url: site_url.to_string(),
        host: validation.host.clone(),
        key_location: validation.key_location.clone(),
        validation,
        submitted_urls: normalized_urls.len(),
        urls: normalized_urls,
        can_submit,
        errors,
        warnings,
        notes: vec![
            "This is a dry-run plan; no search engine was notified.".to_string(),
            "IndexNow notifies participating engines about URL changes but does not guarantee indexing or ranking.".to_string(),
            "Persist real submissions through the ledger by using `indexnow submit --path <root>` or the publish hook.".to_string(),
        ],
    })
}

pub fn load_indexnow_ledger(root: &Path) -> Result<IndexNowLedger> {
    read_ledger(&indexnow_ledger_path(root))
}

fn read_ledger(path: &Path) -> Result<IndexNowLedger> {
    let Some(text) = missing_as_none(fs::read_to_string(path))
        .user_context("cannot read the IndexNow ledger")?
    else {
        return Ok(IndexNowLedger::default());
    };
    serde_json::from_str(&text).user_context("invalid IndexNow ledger")
}

/// Keep one stable path across the locked read, external effect and durable
/// append, even when project configuration changes during a network call.
struct LockedLedger<'a> {
    _lock: FileLock,
    path: &'a Path,
    ledger: IndexNowLedger,
}

fn lock_ledger(path: &Path) -> Result<LockedLedger<'_>> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let lock = FileLock::acquire(path).context("cannot lock the IndexNow ledger")?;
    Ok(LockedLedger {
        _lock: lock,
        path,
        ledger: read_ledger(path)?,
    })
}

impl LockedLedger<'_> {
    fn submit(
        &mut self,
        endpoint: &str,
        batch: &SubmissionBatch<'_>,
        validation: IndexNowValidation,
    ) -> Result<IndexNowLedgerEntry> {
        let attempt = next_attempt_number(&self.ledger, endpoint, batch.site_url, batch.urls)?;
        let (status_code, response_body, error) = match batch.send(endpoint) {
            Ok(submission) => (Some(submission.status_code), submission.response_body, None),
            Err(error) if crate::error::is_user_error(&error) => return Err(error),
            Err(error) => (None, None, Some(error.to_string())),
        };
        let (success, retryable) = AttemptOutcome::from_status(status_code).flags();
        let entry = IndexNowLedgerEntry {
            submitted_at: now_epoch_seconds(),
            attempt,
            endpoint: endpoint.to_string(),
            site_url: validation.site_url,
            host: validation.host,
            key_location: validation.key_location,
            urls: batch.urls.to_vec(),
            submitted_urls: batch.urls.len(),
            status_code,
            success,
            retryable,
            response_body,
            error,
        };
        self.ledger.entries.push(entry.clone());
        write_private_file(self.path, &serde_json::to_vec_pretty(&self.ledger)?)?;
        Ok(entry)
    }
}

pub fn submit_indexnow_with_ledger(
    root: &Path,
    endpoint: &str,
    site_url: &str,
    key: &str,
    urls: &[String],
) -> Result<IndexNowLedgerEntry> {
    let batch = SubmissionBatch::new(site_url, key, urls)?;
    let validation = batch.validate_key(Some(root))?;
    let path = indexnow_ledger_path(root);
    lock_ledger(&path)?.submit(endpoint, &batch, validation)
}

type AttemptId<'a> = (&'a str, &'a str, &'a [String], usize);

fn attempt_id(entry: &IndexNowLedgerEntry) -> AttemptId<'_> {
    (&entry.endpoint, &entry.site_url, &entry.urls, entry.attempt)
}

pub fn retry_indexnow_submissions(
    root: &Path,
    key: &str,
    limit: usize,
) -> Result<IndexNowRetryReport> {
    let ledger_path = indexnow_ledger_path(root);
    // Observe the actual attempts before joining the queue. A concurrent
    // retry may finish with another 429. That new attempt belongs to a
    // future invocation, never to the callers already waiting on this one.
    let before = read_ledger(&ledger_path)?;
    let observed = pending_retries(&before)?
        .into_iter()
        .map(attempt_id)
        .collect::<BTreeSet<_>>();
    let retried = if limit > 0 && !observed.is_empty() {
        lock_and_retry(root, &ledger_path, key, limit, &observed)?
    } else {
        Vec::new()
    };
    let succeeded = retried.iter().filter(|entry| entry.success).count();
    let failed = retried.len() - succeeded;
    Ok(IndexNowRetryReport {
        ledger_path: ledger_path.to_string_lossy().into_owned(),
        attempted: retried.len(),
        succeeded,
        failed,
        entries: retried,
    })
}

fn lock_and_retry(
    root: &Path,
    ledger_path: &Path,
    key: &str,
    limit: usize,
    observed: &BTreeSet<AttemptId<'_>>,
) -> Result<Vec<IndexNowLedgerEntry>> {
    let mut retried = Vec::new();
    let mut locked = lock_ledger(ledger_path)?;
    let pending = pending_retries(&locked.ledger)?
        .into_iter()
        .filter(|entry| observed.contains(&attempt_id(entry)))
        .take(limit)
        .cloned()
        .collect::<Vec<_>>();
    // Reject malformed historical input before sending any selected batch.
    let requests = pending
        .iter()
        .map(|entry| {
            let batch = SubmissionBatch::new(&entry.site_url, key, &entry.urls)?;
            let validation = batch.validate_key(Some(root))?;
            Ok((&entry.endpoint, batch, validation))
        })
        .collect::<Result<Vec<_>>>()?;
    for (endpoint, batch, validation) in requests {
        retried.push(locked.submit(endpoint, &batch, validation)?);
    }

    Ok(retried)
}

#[cfg(test)]
mod concurrency;

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    fn write(path: &Path, text: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, text).unwrap();
    }
    #[test]
    fn indexnow_redacts_diagnostics_without_rewriting_inputs() {
        // Both requests use unsupported schemes to fail before network I/O.
        let target = "ftp://example.invalid/path?query=private-marker";
        let validation = validate_indexnow(target, "examplekey", None).unwrap();
        assert_eq!(validation.site_url, target);
        assert!(!validation.warnings.is_empty());
        assert!(!validation.warnings.join(" ").contains("private-marker"));
        let error = submit_indexnow(
            target,
            target,
            "examplekey",
            &["https://example.invalid/path?query=private-marker".into()],
        )
        .unwrap_err();
        assert!(error.downcast_ref::<reqwest::Error>().is_some());
        assert!(!format!("{error:#}").contains("private-marker"));
    }

    #[test]
    fn indexnow_redacts_invalid_and_unowned_urls() {
        let errors = batch_errors(
            "example.invalid",
            &[
                "unparseable-private-marker".into(),
                "https://other.invalid/article?key=private-marker".into(),
            ],
        );
        assert_eq!(errors.len(), 2);
        assert!(!errors.join(" ").contains("private-marker"));
        assert!(errors[1].contains("https://other.invalid/article"));
    }

    #[test]
    fn ledger_read_failure_does_not_create_an_empty_history() {
        let root = tempfile::tempdir().unwrap();
        assert_eq!(
            load_indexnow_ledger(root.path()).unwrap(),
            IndexNowLedger::default()
        );
        fs::write(reports_dir(root.path()), "not a directory").unwrap();
        let error = load_indexnow_ledger(root.path()).unwrap_err();
        assert!(error.is::<std::io::Error>());
        assert!(crate::error::is_user_error(&error));
    }

    #[test]
    fn unreadable_local_key_is_not_a_mismatch_and_keeps_the_cause_private() {
        let root = tempfile::tempdir().unwrap();
        let key = "private-marker";
        let target = "https://example.com";
        let missing = validate_indexnow(target, key, Some(root.path())).unwrap();
        assert!(!missing.key_file_present);
        assert!(missing.errors.is_empty());
        fs::create_dir(root.path().join(format!("{key}.txt"))).unwrap();
        let error = validate_indexnow(target, key, Some(root.path())).unwrap_err();
        assert!(error.is::<std::io::Error>());
        assert!(!format!("{error:#}").contains(key));
    }

    #[test]
    fn indexnow_invalid_keys_never_probe_the_file_system() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("bad key.txt")).unwrap();
        let validation =
            validate_indexnow("https://example.com", "bad key", Some(root.path())).unwrap();
        assert!(!validation.errors.is_empty());
        assert!(!validation.key_file_present);
        assert!(validation.remote_status_code.is_none());
    }

    #[test]
    fn indexnow_invalid_payloads_are_user_errors_without_ledger_effects() {
        let root = tempfile::tempdir().unwrap();
        let site = "http://127.0.0.1:0";
        let endpoint = "ftp://example.invalid";
        let url = format!("{site}/article");
        let oversized = vec![url.clone(); 10_001];
        // Planning advertises a deduplicated batch. A real request keeps
        // duplicates, so its physical length is what must satisfy the limit.
        write(&root.path().join("key.txt"), "key");
        let plan =
            plan_indexnow_submission(endpoint, site, "key", Some(root.path()), &oversized).unwrap();
        assert!(plan.can_submit);
        assert_eq!(plan.urls, [url]);
        for urls in [
            Vec::new(),
            vec![" ".into()],
            vec!["ftp://127.0.0.1/file".into()],
            vec!["https://other.invalid/private?token=private-marker".into()],
            oversized,
        ] {
            for error in [
                submit_indexnow(endpoint, site, "key", &urls).unwrap_err(),
                submit_indexnow_with_ledger(root.path(), endpoint, site, "key", &urls).unwrap_err(),
            ] {
                assert!(crate::error::is_user_error(&error));
                assert!(!format!("{error:#}").contains("private-marker"));
            }
            assert!(!reports_dir(root.path()).exists());
        }
    }

    #[test]
    fn indexnow_key_mismatch_is_input_but_missing_key_preserves_transport_outcomes() {
        let root = tempfile::tempdir().unwrap();
        let key_path = root.path().join("key.txt");
        let target = "ftp://example.invalid";
        let urls = vec![
            "https://example.invalid/b".into(),
            "https://example.invalid/a".into(),
            "https://example.invalid/b".into(),
        ];
        let submit = || submit_indexnow_with_ledger(root.path(), target, target, "key", &urls);
        write(&key_path, "different");
        assert!(crate::error::is_user_error(&submit().unwrap_err()));
        assert!(!reports_dir(root.path()).exists());

        // Unsupported endpoint scheme makes the transport fail deterministically.
        fs::remove_file(key_path).unwrap();
        let failed = submit().unwrap();
        assert_eq!(failed.status_code, None);
        assert!(failed.retryable);
        assert!(!failed.success);
        assert_eq!(failed.urls, urls);
        assert_eq!(load_indexnow_ledger(root.path()).unwrap().entries, [failed]);
    }

    #[test]
    fn indexnow_invalid_pending_batch_aborts_before_any_retry() {
        let root = tempfile::tempdir().unwrap();
        let ledger = IndexNowLedger {
            entries: vec![
                recorded_attempt(&["http://127.0.0.1:0/ok"], 1, 429),
                recorded_attempt(&["https://other.invalid/bad"], 1, 429),
            ],
        };
        write(
            &indexnow_ledger_path(root.path()),
            &serde_json::to_string_pretty(&ledger).unwrap(),
        );
        let error = retry_indexnow_submissions(root.path(), "key", 2).unwrap_err();
        assert!(crate::error::is_user_error(&error));
        assert_eq!(load_indexnow_ledger(root.path()).unwrap(), ledger);
    }

    #[test]
    fn validates_indexnow_key_files() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        write(&root.join("abc123.txt"), "abc123");
        let result = validate_indexnow("https://example.com", "abc123", Some(root)).unwrap();
        assert!(result.errors.is_empty());
        assert_eq!(result.validation_mode, "local");
        assert!(result.key_file_present);
        assert!(result.key_file_matches);
        assert_eq!(result.remote_status_code, None);
    }
    #[test]
    fn plans_indexnow_submission_without_network_submit() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        write(&root.join("abc123.txt"), "abc123");
        let urls = vec![
            "https://example.com/a".to_string(),
            "https://example.com/a".to_string(),
            "https://example.com/b".to_string(),
        ];
        let plan = plan_indexnow_submission(
            "https://api.indexnow.org/indexnow",
            "https://example.com",
            "abc123",
            Some(root),
            &urls,
        )
        .unwrap();
        assert!(plan.can_submit);
        assert_eq!(plan.submitted_urls, 2);
        assert!(plan.errors.is_empty());
        assert_eq!(plan.validation.validation_mode, "local");
    }
    #[test]
    fn blocks_indexnow_urls_for_other_hosts() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        write(&root.join("abc123.txt"), "abc123");
        let plan = plan_indexnow_submission(
            "https://api.indexnow.org/indexnow",
            "https://example.com",
            "abc123",
            Some(root),
            &["https://other.example/page".to_string()],
        )
        .unwrap();
        assert!(!plan.can_submit);
        assert!(
            plan.errors
                .iter()
                .any(|error| error.contains("not owned by IndexNow host"))
        );
    }
    #[test]
    fn validates_indexnow_remote_key_files() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buffer = [0_u8; 2048];
            let _ = stream.read(&mut buffer).unwrap();
            let body = "abc123";
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(response.as_bytes()).unwrap();
            stream.flush().unwrap();
        });
        let result = validate_indexnow(&format!("http://{}", address), "abc123", None).unwrap();
        assert!(result.errors.is_empty());
        assert_eq!(result.validation_mode, "remote");
        assert!(result.key_file_present);
        assert!(result.key_file_matches);
        assert_eq!(result.remote_status_code, Some(200));
        handle.join().unwrap();
    }
    #[test]
    fn submits_indexnow_payloads() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buffer = [0_u8; 4096];
            let size = stream.read(&mut buffer).unwrap();
            let request = String::from_utf8_lossy(&buffer[..size]);
            assert!(request.contains("\"host\":\"example.com\""));
            assert!(request.contains("\"urlList\":[\"https://example.com/a\"]"));
            let response = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
            stream.write_all(response.as_bytes()).unwrap();
            stream.flush().unwrap();
        });
        let submission = submit_indexnow(
            &format!("http://{address}"),
            "https://example.com",
            "abc123",
            &["https://example.com/a".to_string()],
        )
        .unwrap();
        assert!(submission.success);
        assert_eq!(submission.status_code, 200);
        handle.join().unwrap();
    }

    fn recorded_attempt(urls: &[&str], attempt: usize, status_code: u16) -> IndexNowLedgerEntry {
        IndexNowLedgerEntry {
            submitted_at: 100,
            attempt,
            endpoint: "http://127.0.0.1:0/indexnow".into(),
            site_url: "http://127.0.0.1:0".into(),
            host: "127.0.0.1".into(),
            key_location: "http://127.0.0.1:0/key.txt".into(),
            urls: urls.iter().map(|url| url.to_string()).collect(),
            submitted_urls: urls.len(),
            status_code: Some(status_code),
            success: (200..300).contains(&status_code),
            retryable: matches!(status_code, 429 | 500..),
            response_body: None,
            error: None,
        }
    }

    #[test]
    fn indexnow_retry_respects_later_success_across_legacy_url_orders() {
        let root = tempfile::tempdir().unwrap();
        let urls = ["https://example.com/a", "https://example.com/b"];
        let ledger = IndexNowLedger {
            entries: vec![
                recorded_attempt(&urls, 1, 429),
                recorded_attempt(&urls, 2, 503),
                // Legacy attempts were numbered independently for each ordering.
                recorded_attempt(&[urls[1], urls[0], urls[1]], 1, 202),
            ],
        };
        write(
            &indexnow_ledger_path(root.path()),
            &serde_json::to_string_pretty(&ledger).unwrap(),
        );
        let retry = retry_indexnow_submissions(root.path(), "key", 10).unwrap();
        assert_eq!(retry.attempted, 0);
        assert_eq!(load_indexnow_ledger(root.path()).unwrap(), ledger);
    }

    #[test]
    fn indexnow_retry_rejects_contradictory_outcomes_before_replay() {
        let root = tempfile::tempdir().unwrap();
        let mut contradictory = recorded_attempt(&["https://example.com/b"], 1, 200);
        contradictory.success = false;
        contradictory.retryable = true;
        let ledger = IndexNowLedger {
            entries: vec![
                recorded_attempt(&["https://example.com/a"], 1, 429),
                contradictory,
            ],
        };
        write(
            &indexnow_ledger_path(root.path()),
            &serde_json::to_string_pretty(&ledger).unwrap(),
        );
        let error = retry_indexnow_submissions(root.path(), "key", 1).unwrap_err();
        assert!(error.is::<attempt::InvalidStateTransitionError>());
        assert_eq!(load_indexnow_ledger(root.path()).unwrap(), ledger);
    }

    #[test]
    fn indexnow_retry_distinguishes_terminal_responses_and_transport_failures() {
        for (code, flags) in [
            (Some(200), (true, false)),
            (Some(299), (true, false)),
            (Some(301), (false, false)),
            (Some(400), (false, false)),
            (Some(429), (false, true)),
            (Some(500), (false, true)),
            (Some(599), (false, true)),
            (None, (false, true)),
        ] {
            let mut entry = recorded_attempt(&["https://example.com/a"], 1, 200);
            entry.status_code = code;
            entry.error = code.is_none().then(|| "transport failure".to_owned());
            (entry.success, entry.retryable) = flags;
            let mut ledger = IndexNowLedger {
                entries: vec![entry],
            };
            assert_eq!(
                pending_retries(&ledger).unwrap().len(),
                usize::from(flags.1)
            );
            ledger.entries[0].retryable = !flags.1;
            assert!(pending_retries(&ledger).is_err());
        }
    }

    #[test]
    fn indexnow_counter_spans_url_orders_and_preserves_latest_wire_sequence() {
        let urls = ["https://example.com/a", "https://example.com/b"];
        let terminal = recorded_attempt(&urls, 3, 400);
        let reordered = recorded_attempt(&[urls[1], urls[0], urls[1]], 1, 429);
        let mut other_site = recorded_attempt(&urls, 42, 200);
        other_site.site_url = "https://other.example.com".into();
        let mut other_endpoint = recorded_attempt(&urls, 43, 200);
        other_endpoint.endpoint = "https://other.example.com/indexnow".into();
        let mut ledger = IndexNowLedger {
            entries: vec![
                terminal,
                recorded_attempt(&urls, 2, 503),
                reordered.clone(),
                other_site,
                other_endpoint,
            ],
        };
        assert_eq!(pending_retries(&ledger).unwrap(), [&reordered]);
        let next = |ledger: &IndexNowLedger| {
            next_attempt_number(
                ledger,
                &reordered.endpoint,
                &reordered.site_url,
                &reordered.urls,
            )
        };
        assert_eq!(next(&ledger).unwrap(), 4);
        ledger
            .entries
            .push(recorded_attempt(&urls, usize::MAX, 200));
        assert!(next(&ledger).is_err());
    }

    #[test]
    fn indexnow_stale_attempt_cannot_reopen_success() {
        let urls = ["https://example.com/a"];
        let ledger = IndexNowLedger {
            entries: vec![
                recorded_attempt(&urls, 2, 200),
                recorded_attempt(&urls, 1, 500),
            ],
        };
        assert!(pending_retries(&ledger).unwrap().is_empty());
    }

    #[test]
    fn indexnow_terminal_outcomes_win_tied_attempts_in_either_order() {
        let urls = ["https://example.com/a"];
        for codes in [[200, 429], [429, 200], [400, 503], [503, 400], [200, 400]] {
            let entries = codes.map(|code| recorded_attempt(&urls, 1, code));
            let ledger = IndexNowLedger {
                entries: entries.into(),
            };
            assert!(pending_retries(&ledger).unwrap().is_empty());
        }
    }

    #[test]
    fn writes_and_retries_indexnow_ledger_entries() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = temp_dir.path();
        write(&root.join("abc123.txt"), "abc123");
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let handle = thread::spawn(move || {
            for status in ["429 Too Many Requests", "200 OK"] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buffer = [0_u8; 4096];
                let _ = stream.read(&mut buffer).unwrap();
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                );
                stream.write_all(response.as_bytes()).unwrap();
                stream.flush().unwrap();
            }
        });
        let first = submit_indexnow_with_ledger(
            root,
            &format!("http://{address}"),
            "https://example.com",
            "abc123",
            &["https://example.com/a".to_string()],
        )
        .unwrap();
        assert!(!first.success);
        assert!(first.retryable);
        let ledger = load_indexnow_ledger(root).unwrap();
        assert_eq!(ledger.entries.len(), 1);

        let retry = retry_indexnow_submissions(root, "abc123", 10).unwrap();
        assert_eq!(retry.attempted, 1);
        assert_eq!(retry.succeeded, 1);
        let ledger = load_indexnow_ledger(root).unwrap();
        assert_eq!(ledger.entries.len(), 2);
        handle.join().unwrap();
    }
}
