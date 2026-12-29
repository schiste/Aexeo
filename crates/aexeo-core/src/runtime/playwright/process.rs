use std::collections::VecDeque;
use std::io::{self, ErrorKind, Read, Write};
use std::process::{Child, ChildStderr, ChildStdin};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

/// Keep ownership from spawn through setup, including every early return.
#[derive(Debug)]
pub(super) struct SessionChild(pub(super) Child);

impl Drop for SessionChild {
    fn drop(&mut self) {
        if !matches!(self.0.try_wait(), Ok(Some(_))) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

// A runner's descendants can keep its pipe open after the runner exits.
// Use cancellable reads/writes on platforms with the native fs backend.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn nonblocking(pipe: &impl std::os::fd::AsFd) -> io::Result<()> {
    use rustix::fs::{OFlags, fcntl_getfl, fcntl_setfl};

    fcntl_setfl(pipe, fcntl_getfl(pipe)? | OFlags::NONBLOCK)?;
    Ok(())
}

#[derive(Debug)]
pub(super) struct PipeWorker {
    stop: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
}

impl PipeWorker {
    fn start(work: impl FnOnce(&AtomicBool) + Send + 'static) -> io::Result<Self> {
        let stop = Arc::new(AtomicBool::new(false));
        let cancelled = stop.clone();
        let handle = thread::Builder::new().spawn(move || work(&cancelled))?;
        Ok(Self {
            stop,
            handle: Some(handle),
        })
    }

    pub(super) fn write_spec(mut stdin: ChildStdin, spec: String) -> io::Result<Self> {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        nonblocking(&stdin)?;
        Self::start(move |stop| {
            let mut remaining = spec.as_bytes();
            while !remaining.is_empty() && !stop.load(Ordering::Acquire) {
                match stdin.write(remaining) {
                    Ok(0) => break,
                    Ok(n) => remaining = &remaining[n..],
                    Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                    Err(error) if error.kind() == ErrorKind::WouldBlock => {
                        thread::park_timeout(Duration::from_millis(5));
                    }
                    // A custom runner may legitimately ignore the input.
                    Err(_) => break,
                }
            }
        })
    }

    fn wait_briefly(&self) {
        let until = Instant::now() + Duration::from_millis(100);
        while self.handle.as_ref().is_some_and(|h| !h.is_finished()) && Instant::now() < until {
            thread::sleep(Duration::from_millis(5));
        }
    }
}

impl Drop for PipeWorker {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        // Where the pipe is blocking, never wait indefinitely for an
        // unrelated descendant that retained the other end.
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        self.wait_briefly();
        if let Some(handle) = self.handle.take() {
            handle.thread().unpark();
            #[cfg(not(any(target_os = "linux", target_os = "macos")))]
            if !handle.is_finished() {
                return;
            }
            let _ = handle.join();
        }
    }
}

const STDERR_LIMIT: usize = 64 * 1024;

#[derive(Debug)]
pub(super) struct SessionStderr {
    tail: Arc<Mutex<VecDeque<u8>>>,
    worker: PipeWorker,
}

impl SessionStderr {
    pub(super) fn drain(mut stderr: ChildStderr) -> io::Result<Self> {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        nonblocking(&stderr)?;
        let tail = Arc::new(Mutex::new(VecDeque::new()));
        let output = tail.clone();
        let worker = PipeWorker::start(move |stop| {
            let mut buffer = [0; 8192];
            while !stop.load(Ordering::Acquire) {
                match stderr.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(n) => {
                        let Ok(mut tail) = output.lock() else { break };
                        let discard = (tail.len() + n).saturating_sub(STDERR_LIMIT);
                        tail.drain(..discard);
                        tail.extend(&buffer[..n]);
                    }
                    Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                    Err(error) if error.kind() == ErrorKind::WouldBlock => {
                        thread::park_timeout(Duration::from_millis(20));
                    }
                    Err(_) => break,
                }
            }
        })?;
        Ok(Self { tail, worker })
    }

    pub(super) fn diagnostics(&self) -> String {
        // Allow the drainer to collect a final launch error even if stdout
        // closed first. A live child may never close stderr.
        self.worker.wait_briefly();
        self.tail
            .lock()
            .map(|mut tail| {
                String::from_utf8_lossy(tail.make_contiguous())
                    .trim()
                    .to_owned()
            })
            .unwrap_or_default()
    }
}
