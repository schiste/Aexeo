//! Own the evaluator until it has exited and its input writer has stopped.
use aexeo_core::{error::UserContext, user_bail};
use anyhow::{Context, Result};
use std::io::{Read, Write};
use std::process::{Child, ExitStatus};

struct Evaluator(Child);

impl Drop for Evaluator {
    fn drop(&mut self) {
        // Only a fallback for setup, read and wait errors. Keep the original
        // error even if the child has already closed its pipes.
        if !matches!(self.0.try_wait(), Ok(Some(_))) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

pub(super) fn collect(child: Child, candidate: &str, limit: u64) -> Result<(Vec<u8>, ExitStatus)> {
    std::thread::scope(move |scope| {
        // Drop inside the scope so a failed read terminates the child before
        // the implicit thread join, even when its stdin pipe is full.
        let mut child = Evaluator(child);
        let mut input = child.0.stdin.take().context("missing evaluator stdin")?;
        let output = child.0.stdout.take().context("missing evaluator stdout")?;
        let writer = scope.spawn(move || input.write_all(candidate.as_bytes()));
        let mut data = Vec::new();
        output.take(limit + 1).read_to_end(&mut data)?;
        if data.len() as u64 > limit {
            user_bail!("content report exceeds byte limit");
        }
        let status = child
            .0
            .wait()
            .user_context("waiting for content evaluator")?;
        writer
            .join()
            .map_err(|_| anyhow::anyhow!("content evaluator input writer panicked"))?
            .user_context("writing evaluator input")?;
        Ok((data, status))
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{
        process::{Command, Stdio},
        time::{Duration, Instant},
    };

    #[test]
    fn oversized_output_unblocks_writer_before_join() -> Result<()> {
        let child = Command::new("sh")
            .args(["-c", "printf over; exec sleep 15"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let start = Instant::now();
        let error = collect(child, &"x".repeat(4 * 1024 * 1024), 2).unwrap_err();
        assert!(aexeo_core::error::is_user_error(&error));
        assert!(
            error
                .to_string()
                .contains("content report exceeds byte limit")
        );
        assert!(start.elapsed() < Duration::from_secs(8));
        Ok(())
    }
}
