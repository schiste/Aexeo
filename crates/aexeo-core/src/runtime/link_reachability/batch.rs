//! Schedule independent origins in parallel while serializing each HTTP hop.
use std::collections::{HashMap, HashSet};
use std::sync::{Condvar, Mutex};
use std::thread;
use std::time::Duration;

use url::{Origin, Url};

use super::{ObservationCache, Transport, observe};

const MAX_WORKERS: usize = 4;

pub(super) fn observe_all(
    transport: &impl Transport,
    targets: &[Url],
    timeout: Duration,
    cache: &mut ObservationCache,
) {
    if targets.is_empty() {
        return;
    }
    // A long run of links to one site must not occupy every worker. Keep each
    // site's initial URLs together in first-seen order.
    let mut groups = Vec::<Vec<&Url>>::new();
    let mut by_origin = HashMap::new();
    for target in targets {
        let index = by_origin.entry(target.origin()).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        groups[*index].push(target);
    }

    let workers = groups.len().min(MAX_WORKERS);
    let queue = Mutex::new(groups.into_iter());
    let origins = Origins::default();
    let worker = || {
        let mut results = Vec::new();
        loop {
            let Some(group) = queue
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .next()
            else {
                return results;
            };
            for target in group {
                let result = observe(transport, &origins, target.clone(), timeout);
                results.push((target.to_string(), result));
            }
        }
    };
    thread::scope(|scope| {
        // The caller drains the same queue, including if the OS refuses threads.
        let handles = (1..workers)
            .filter_map(|_| thread::Builder::new().spawn_scoped(scope, worker).ok())
            .collect::<Vec<_>>();
        cache.extend(worker());
        for handle in handles {
            cache.extend(
                handle
                    .join()
                    .unwrap_or_else(|cause| std::panic::resume_unwind(cause)),
            );
        }
    });
}

// Redirects can cross groups or converge on a new origin. Only hold the lock
// to reserve/release an origin, never during transport I/O.
#[derive(Default)]
pub(super) struct Origins {
    active: Mutex<HashSet<Origin>>,
    ready: Condvar,
}

impl Origins {
    pub(super) fn acquire(&self, origin: Origin, remaining: Duration) -> Option<Permit<'_>> {
        let (mut active, wait) = self
            .ready
            .wait_timeout_while(
                self.active
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner),
                remaining,
                |active| active.contains(&origin),
            )
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if wait.timed_out() {
            return None;
        }
        active.insert(origin.clone());
        Some(Permit {
            origins: self,
            origin,
        })
    }
}

pub(super) struct Permit<'a> {
    origins: &'a Origins,
    origin: Origin,
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        self.origins
            .active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.origin);
        self.origins.ready.notify_all();
    }
}
