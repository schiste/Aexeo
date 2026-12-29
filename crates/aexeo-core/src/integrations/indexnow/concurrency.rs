//! Exercise the real network path and a shared on-disk ledger.
use super::*;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::Barrier;
use std::thread;

fn ten_at_once<T: Send>(call: impl Fn() -> Result<T> + Sync) -> Result<Vec<T>> {
    let start = Barrier::new(10);
    thread::scope(|scope| {
        let workers = (0..10)
            .map(|_| {
                scope.spawn(|| {
                    start.wait();
                    call()
                })
            })
            .collect::<Vec<_>>();
        workers
            .into_iter()
            .map(|worker| {
                worker
                    .join()
                    .map_err(|_| anyhow::anyhow!("submitter panicked"))?
            })
            .collect()
    })
}

#[test]
fn ten_submitters_keep_every_attempt_and_waiting_retries_do_not_replay() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let path = indexnow_ledger_path(root);
    fs::write(root.join("examplekey.txt"), "examplekey")?;
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let site = format!("http://{}", listener.local_addr()?);
    let endpoint = format!("{site}/indexnow");
    let server = thread::spawn(move || -> Result<()> {
        // Ten explicit calls, one retry returning another 429, and one
        // new invocation that succeeds. Each request validates the key.
        for attempt in 1..=12 {
            for method in ["GET", "POST"] {
                let (mut stream, _) = listener.accept()?;
                let mut reader = BufReader::new(&stream);
                let mut line = String::new();
                reader.read_line(&mut line)?;
                assert!(line.starts_with(method));
                let mut length = 0;
                loop {
                    line.clear();
                    assert!(reader.read_line(&mut line)? > 0);
                    if line == "\r\n" {
                        break;
                    }
                    if let Some(size) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = size.trim().parse::<usize>()?;
                    }
                }
                reader.read_exact(&mut vec![0; length])?;
                let (status, body) = if method == "GET" {
                    ("200 OK", "examplekey")
                } else if attempt == 12 {
                    ("200 OK", "ok")
                } else {
                    ("429 Too Many Requests", "retry")
                };
                write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )?;
            }
        }
        Ok(())
    });
    let issued = ten_at_once(|| {
        submit_indexnow_with_ledger(root, &endpoint, &site, "examplekey", &[format!("{site}/a")])
    })?;
    assert!(issued.iter().all(|entry| entry.status_code == Some(429)));
    let before = load_indexnow_ledger(root)?;
    assert_eq!(before.entries.len(), 10);
    // Synchronize after snapshotting, so no sleeps are needed to force
    // all waiting callers to observe the same retryable generation.
    let observed = pending_retries(&before)?
        .into_iter()
        .map(attempt_id)
        .collect();
    let failed = ten_at_once(|| lock_and_retry(root, &path, "examplekey", 1, &observed))?;
    let failed = failed.into_iter().flatten().collect::<Vec<_>>();
    assert_eq!(failed.len(), 1);
    assert_eq!(failed[0].status_code, Some(429));

    let retried = ten_at_once(|| retry_indexnow_submissions(root, "examplekey", 1))?;
    assert_eq!(retried.iter().map(|r| r.attempted).sum::<usize>(), 1);
    assert_eq!(retried.iter().map(|r| r.succeeded).sum::<usize>(), 1);
    let after = load_indexnow_ledger(root)?;
    assert!(after.entries.iter().map(|entry| entry.attempt).eq(1..=12));
    assert!(pending_retries(&after)?.is_empty());
    server
        .join()
        .map_err(|_| anyhow::anyhow!("server panicked"))?
}
