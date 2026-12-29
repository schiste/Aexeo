use std::collections::HashSet;
use std::sync::Mutex;
use std::sync::mpsc::{self, Receiver, Sender, SyncSender};
use std::thread;

use super::*;

// Responses are released explicitly. Timeouts only prevent a broken scheduler
// from hanging the suite, and no assertion depends on how quickly it runs.
const WAIT: Duration = Duration::from_secs(5);

struct Call {
    url: Url,
    get: bool,
    remaining: Duration,
    reply: SyncSender<Result<Response>>,
}

impl Call {
    fn respond(self, status: u16, location: Option<&str>) {
        self.reply
            .send(Ok(Response {
                status,
                location: location.map(str::to_owned),
            }))
            .unwrap_or_else(|e| panic!("test response channel closed: {e}"));
    }
}

struct Controlled {
    calls: Sender<Call>,
    active: Mutex<HashSet<url::Origin>>,
}

impl Transport for Controlled {
    fn send(&self, url: &Url, get: bool, remaining: Duration) -> Result<Response> {
        {
            let mut active = self
                .active
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            assert!(
                active.insert(url.origin()),
                "simultaneous requests to {url}"
            );
            assert!(active.len() <= 4);
        }
        let (reply, response) = mpsc::sync_channel(0);
        self.calls.send(Call {
            url: url.clone(),
            get,
            remaining,
            reply,
        })?;
        let result = response.recv_timeout(WAIT);
        self.active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&url.origin());
        result?
    }
}

fn run(
    urls: &[String],
    budget: usize,
    respond: impl FnOnce(&Receiver<Call>),
) -> ReachabilityReport {
    let (calls, requests) = mpsc::channel();
    let transport = Controlled {
        calls,
        active: Mutex::default(),
    };
    let report = thread::scope(|scope| {
        let handle = scope.spawn(|| check_with(&transport, urls, budget, Duration::from_secs(30)));
        respond(&requests);
        handle
            .join()
            .unwrap_or_else(|cause| std::panic::resume_unwind(cause))
    });
    assert!(requests.try_recv().is_err(), "unexpected extra request");
    report
}

fn next(requests: &Receiver<Call>) -> Call {
    requests
        .recv_timeout(WAIT)
        .unwrap_or_else(|e| panic!("expected HTTP request: {e}"))
}

fn initial_calls<const N: usize>(requests: &Receiver<Call>) -> [Call; N] {
    let mut calls = std::array::from_fn(|_| next(requests));
    assert!(
        calls
            .iter()
            .all(|call| !call.get && call.url.fragment().is_none())
    );
    calls.sort_by(|a, b| a.url.as_str().cmp(b.url.as_str()));
    calls
}

#[test]
fn reverse_replies_preserve_budget_duplicates_errors_and_occurrences() {
    let urls = [
        "https://first.example/missing#one",
        "/local",
        "https://second.example/error",
        "https://third.example/success",
        "https://fourth.example/exhausted",
        "https://FIRST.example:443/missing#two",
        "https://second.example/error#again",
    ]
    .map(String::from);
    let report = run(&urls, 3, |requests| {
        let [first, second, third] = initial_calls(requests);
        assert_eq!(third.url.path(), "/success");
        third.respond(200, None);
        second
            .reply
            .send(Err(anyhow::anyhow!("sensitive transport error")))
            .unwrap_or_else(|e| panic!("test response channel closed: {e}"));
        first.respond(404, None);
    });
    assert_eq!(report.network_checks, 3);
    assert_eq!(
        report
            .observations
            .iter()
            .map(|o| (o.index, o.reason, o.http_status))
            .collect::<Vec<_>>(),
        [
            (1, "http_not_found", Some(404)),
            (2, "relative_or_invalid_destination", None),
            (3, "request_failed_or_refused", None),
            (4, "http_success", Some(200)),
            (5, "check_budget_exhausted", None),
            (6, "http_not_found", Some(404)),
            (7, "request_failed_or_refused", None),
        ]
    );
    assert_eq!(report.observations[2].status, ReachabilityStatus::Uncertain);
}

#[test]
fn fills_four_slots_despite_same_origin_backlog_and_reuses_freed_slots() {
    let urls = (0..5)
        .map(|i| format!("https://busy.example/{i}"))
        .chain((1..=5).map(|i| format!("https://site{i}.example/{i}")))
        .collect::<Vec<_>>();
    let report = run(&urls, urls.len(), |requests| {
        let wave = initial_calls::<4>(requests);
        assert_eq!(
            wave.iter().map(|c| c.url.path()).collect::<Vec<_>>(),
            ["/0", "/1", "/2", "/3"]
        );
        let [first, rest @ ..] = wave;
        first.respond(200, None);
        for expected in urls[1..5].iter().chain(&urls[8..]) {
            let call = next(requests);
            assert_eq!(call.url.as_str(), expected);
            call.respond(200, None);
        }
        for call in rest {
            call.respond(200, None);
        }
    });
    assert_eq!(report.network_checks, urls.len());
    assert!(
        report
            .observations
            .iter()
            .all(|o| o.status == ReachabilityStatus::Reachable)
    );
}

#[test]
fn redirects_share_the_destination_slot_including_get_fallback() {
    let urls = [
        "https://left.example/start",
        "https://right.example/start",
        "https://shared.example/hold",
    ]
    .map(String::from);
    let report = run(&urls, 3, |requests| {
        let [left, right, shared] = initial_calls(requests);
        let initial = BTreeMap::from([("/left", left.remaining), ("/right", right.remaining)]);
        left.respond(302, Some("https://shared.example/left"));
        right.respond(301, Some("https://SHARED.example:443/right"));
        shared.respond(200, None);
        let mut heads = BTreeMap::new();
        for _ in 0..4 {
            let call = next(requests);
            assert_eq!(call.url.host_str(), Some("shared.example"));
            if call.get {
                assert!(call.remaining <= heads[call.url.path()]);
                call.respond(200, None);
            } else {
                assert!(call.remaining <= initial[call.url.path()]);
                heads.insert(call.url.path().to_owned(), call.remaining);
                call.respond(405, None);
            }
        }
        assert_eq!(heads.len(), 2);
    });
    assert_eq!(report.network_checks, 3);
    assert!(
        report
            .observations
            .iter()
            .all(|o| o.status == ReachabilityStatus::Reachable)
    );
}
