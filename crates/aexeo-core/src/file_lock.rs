//! Cooperating writers lock a stable sibling, never the data file replaced
//! by rename. Queued writers retain their lock file. Nonblocking checkpoint
//! leases clean up their own sibling and reject any retired descriptor.
use std::fs::{File, OpenOptions};
use std::io;
use std::path::Path;

#[derive(Debug)]
pub(crate) struct FileLock {
    _file: File,
    #[cfg(not(windows))]
    cleanup: Option<std::path::PathBuf>,
}

impl FileLock {
    pub(crate) fn acquire(target: &Path) -> io::Result<Self> {
        Self::open(target, true)
    }

    #[cfg(feature = "net")]
    pub(crate) fn try_checkpoint(target: &Path) -> io::Result<Self> {
        Self::open(target, false)
    }

    fn open(target: &Path, wait: bool) -> io::Result<Self> {
        let mut path = target.as_os_str().to_owned();
        path.push(if wait {
            ".lock"
        } else {
            ".aexeo-checkpoint.lock"
        });
        let mut options = OpenOptions::new();
        options.create(true).truncate(false).write(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);

        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            use rustix::fs::{FlockOperation, OFlags, flock};
            use std::os::unix::fs::MetadataExt;
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(OFlags::NOFOLLOW.bits() as i32);
            // Never remove a pre-existing path, including a sibling left by
            // an interrupted process. The kernel lock still permits resume.
            let (file, created) = if wait {
                (options.open(&path)?, false)
            } else {
                match options.create_new(true).open(&path) {
                    Ok(file) => (file, true),
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                        (options.create_new(false).create(false).open(&path)?, false)
                    }
                    Err(error) => return Err(error),
                }
            };
            let mode = if wait {
                FlockOperation::LockExclusive
            } else {
                FlockOperation::NonBlockingLockExclusive
            };
            loop {
                match flock(&file, mode) {
                    Err(rustix::io::Errno::INTR) => continue,
                    result => result?,
                }
                break;
            }
            if !wait {
                // A former owner may have unlinked the sibling between our
                // open and flock. Never authorize two different lock inodes.
                let held = file.metadata()?;
                let named = std::fs::symlink_metadata(&path)?;
                if (held.dev(), held.ino()) != (named.dev(), named.ino()) {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
            }
            Ok(Self {
                _file: file,
                cleanup: created.then(|| path.into()),
            })
        }

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(0);
            if !wait {
                const FILE_FLAG_DELETE_ON_CLOSE: u32 = 0x04000000;
                options
                    .create_new(true)
                    .custom_flags(FILE_FLAG_DELETE_ON_CLOSE);
            }
            loop {
                match options.open(&path) {
                    Ok(file) => return Ok(Self { _file: file }),
                    // ERROR_SHARING_VIOLATION, not a permission or disk error.
                    Err(error) if error.raw_os_error() == Some(32) => {
                        if !wait {
                            return Err(io::ErrorKind::WouldBlock.into());
                        }
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Err(error) => return Err(error),
                }
            }
        }

        // Hosts without the native locking backends fail closed on contention.
        // On these hosts a process crash can leave a stale exclusive marker.
        #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
        {
            let _ = wait;
            let file = options.create_new(true).open(&path)?;
            Ok(Self {
                _file: file,
                cleanup: Some(path.into()),
            })
        }
    }
}

#[cfg(not(windows))]
impl Drop for FileLock {
    fn drop(&mut self) {
        // Unlink before closing the descriptor. This path is never used
        // for locks with blocking waiters on native lock-capable hosts.
        if let Some(path) = self.cleanup.as_ref()
            && let Err(error) = std::fs::remove_file(path)
            && error.kind() != io::ErrorKind::NotFound
        {
            eprintln!("failed to release file lock: {error}");
        }
    }
}

#[cfg(test)]
#[cfg(feature = "net")]
mod tests {
    use super::*;

    #[test]
    fn exclusive_lease_survives_replacement_and_releases_on_error() {
        let dir = tempfile::tempdir().unwrap();
        let checkpoint = dir.path().join("checkpoint.json");
        let failed = || -> io::Result<()> {
            let _held = FileLock::try_checkpoint(&checkpoint)?;
            crate::reporting::write_private_file(&checkpoint, b"old")?;
            crate::reporting::write_private_file(&checkpoint, b"new")?;
            assert!(FileLock::try_checkpoint(&checkpoint).is_err());
            let _independent = FileLock::try_checkpoint(&dir.path().join("other.json"))?;
            Err(io::Error::other("aborted crawl"))
        };
        assert_eq!(failed().unwrap_err().to_string(), "aborted crawl");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        let released = FileLock::try_checkpoint(&checkpoint).unwrap();
        drop(released);
        std::fs::remove_file(checkpoint).unwrap();
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }
}
