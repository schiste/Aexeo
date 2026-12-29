//! Status and retry policy shared by HTTP and browser fetches.
use std::time::Duration;

const RETRY_BACKOFF_BASE: Duration = Duration::from_millis(250);
const RETRY_BACKOFF_MAX: Duration = Duration::from_secs(5);

/// Delay before retry number `retry` (1-based), so a struggling server is not
/// hit again at once.
pub(crate) fn retry_backoff(retry: usize) -> Duration {
    let doublings = retry.saturating_sub(1).min(16) as u32;
    (RETRY_BACKOFF_BASE * 2_u32.pow(doublings)).min(RETRY_BACKOFF_MAX)
}

/// What a response status means for the audit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ResponseClass {
    Success,
    /// A finished fetch reporting a site defect, such as a 404 behind a broken link.
    Observation,
    /// The page may exist but this crawl may not see it: a limit on coverage.
    AccessDenied,
    /// The server could not answer, so nothing is known about the page.
    Failure,
}

pub(crate) fn classify_status(status: u16) -> ResponseClass {
    match status {
        200..=299 => ResponseClass::Success,
        401 | 403 => ResponseClass::AccessDenied,
        429 | 500.. => ResponseClass::Failure,
        _ => ResponseClass::Observation,
    }
}

/// Whether a response may turn out differently if the request is repeated.
pub(crate) fn is_retryable_response(status: Option<u16>) -> bool {
    status.is_some_and(|status| classify_status(status) == ResponseClass::Failure)
}
