//! Outcomes and retry eligibility for the append-only IndexNow ledger.
use super::{IndexNowLedger, IndexNowLedgerEntry, normalize_indexnow_urls};
use std::collections::BTreeMap;
use std::fmt;

#[derive(Debug)]
pub(super) struct InvalidStateTransitionError {
    attempt: usize,
    reason: &'static str,
}

impl fmt::Display for InvalidStateTransitionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "invalid IndexNow transition at attempt {}: {}",
            self.attempt, self.reason
        )
    }
}

impl std::error::Error for InvalidStateTransitionError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum AttemptOutcome {
    Succeeded,
    RetryableFailure,
    Rejected,
}

impl AttemptOutcome {
    pub(super) fn from_status(status: Option<u16>) -> Self {
        match status {
            Some(200..=299) => Self::Succeeded,
            None | Some(429 | 500..) => Self::RetryableFailure,
            Some(_) => Self::Rejected,
        }
    }

    /// The persisted representation is part of the public ledger contract.
    pub(super) fn flags(self) -> (bool, bool) {
        match self {
            Self::Succeeded => (true, false),
            Self::RetryableFailure => (false, true),
            Self::Rejected => (false, false),
        }
    }

    fn recorded(entry: &IndexNowLedgerEntry) -> Result<Self, InvalidStateTransitionError> {
        let outcome = Self::from_status(entry.status_code);
        if outcome.flags() != (entry.success, entry.retryable) {
            return Err(InvalidStateTransitionError {
                attempt: entry.attempt,
                reason: "outcome flags disagree with the recorded submission status",
            });
        }
        Ok(outcome)
    }
}

/// Keep the original URL sequence on the wire and in the ledger. Only the
/// comparison key uses the plan's normalized set of URLs.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct BatchKey<'a> {
    endpoint: &'a str,
    site: &'a str,
    urls: Vec<String>,
}

impl<'a> BatchKey<'a> {
    fn new(endpoint: &'a str, site: &'a str, urls: &[String]) -> Self {
        Self {
            endpoint,
            site,
            urls: normalize_indexnow_urls(urls),
        }
    }
}

impl<'a> From<&'a IndexNowLedgerEntry> for BatchKey<'a> {
    fn from(entry: &'a IndexNowLedgerEntry) -> Self {
        Self::new(&entry.endpoint, &entry.site_url, &entry.urls)
    }
}

pub(super) fn next_attempt_number(
    ledger: &IndexNowLedger,
    endpoint: &str,
    site: &str,
    urls: &[String],
) -> Result<usize, InvalidStateTransitionError> {
    let batch = BatchKey::new(endpoint, site, urls);
    let mut previous = 0;
    for entry in &ledger.entries {
        if entry.endpoint == endpoint && entry.site_url == site && BatchKey::from(entry) == batch {
            AttemptOutcome::recorded(entry)?;
            previous = previous.max(entry.attempt);
        }
    }
    previous.checked_add(1).ok_or(InvalidStateTransitionError {
        attempt: previous,
        reason: "attempt counter exhausted",
    })
}

struct RecordedAttempt<'a> {
    index: usize,
    entry: &'a IndexNowLedgerEntry,
    outcome: AttemptOutcome,
}

pub(super) fn pending_retries(
    ledger: &IndexNowLedger,
) -> Result<Vec<&IndexNowLedgerEntry>, InvalidStateTransitionError> {
    // Older writers numbered attempts independently per exact URL sequence.
    // Ignore stale attempts within each sequence, including out-of-order imports.
    let mut by_sequence = BTreeMap::<_, RecordedAttempt>::new();
    for (index, entry) in ledger.entries.iter().enumerate() {
        let outcome = AttemptOutcome::recorded(entry)?;
        let key = (&entry.endpoint, &entry.site_url, &entry.urls);
        // A terminal record wins a tie, regardless of arrival order. Only
        // a higher attempt number can start another retryable submission.
        if by_sequence.get(&key).is_none_or(|old| {
            entry.attempt > old.entry.attempt
                || (entry.attempt == old.entry.attempt
                    && old.outcome == AttemptOutcome::RetryableFailure
                    && outcome != AttemptOutcome::RetryableFailure)
        }) {
            by_sequence.insert(
                key,
                RecordedAttempt {
                    index,
                    entry,
                    outcome,
                },
            );
        }
    }

    // Across sequences only append order is comparable. A later success
    // supersedes an earlier failure even if its old sequence counter is lower.
    let mut by_batch = BTreeMap::<_, RecordedAttempt>::new();
    for attempt in by_sequence.into_values() {
        let key = BatchKey::from(attempt.entry);
        if by_batch
            .get(&key)
            .is_none_or(|old| attempt.index > old.index)
        {
            by_batch.insert(key, attempt);
        }
    }
    Ok(by_batch
        .into_values()
        .filter_map(|attempt| match attempt.outcome {
            AttemptOutcome::RetryableFailure => Some(attempt.entry),
            AttemptOutcome::Succeeded | AttemptOutcome::Rejected => None,
        })
        .collect())
}
