//! Read host-specific paths when the corresponding operation starts.
//! Library users may invoke a second operation with a different environment.
use std::{env, ffi::OsStr, path::PathBuf};

pub(crate) fn python_search_roots() -> Vec<PathBuf> {
    let cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    search_roots(cwd, env::var_os("PYTHONPATH").as_deref())
}

fn search_roots(cwd: PathBuf, paths: Option<&OsStr>) -> Vec<PathBuf> {
    let mut roots = vec![cwd];
    if let Some(paths) = paths {
        roots.extend(env::split_paths(paths));
    }
    roots
}

// An explicit override, even a missing file, must reach the runner probe.
// Falling back to Node would hide a bad deployment.
#[cfg(feature = "net")]
pub(crate) fn configured_playwright_executable() -> Option<PathBuf> {
    env::var_os("AEXEO_PLAYWRIGHT_EXECUTABLE").map(PathBuf::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_directory_precedes_python_path_in_platform_order() {
        let cwd = PathBuf::from("project");
        assert_eq!(search_roots(cwd.clone(), None), std::slice::from_ref(&cwd));
        let paths = env::join_paths(["first directory", "second"]).unwrap();
        assert_eq!(
            search_roots(cwd.clone(), Some(&paths)),
            [
                cwd,
                PathBuf::from("first directory"),
                PathBuf::from("second")
            ]
        );
    }
}
