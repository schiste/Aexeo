//! Exercise the gap between planning and publication without timing sleeps.
use super::{FixPlan, plan_robots_fix};
use anyhow::Result;
use std::fs;

#[test]
fn late_edit_is_preserved_even_if_multiple_passes_stage_the_page() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("page.html");
    fs::write(&path, "<head></head>")?;
    let mut plan = FixPlan::default();
    plan.inject_into_head(&path, &["first".into()])?;
    plan.inject_into_head(&path, &["second".into()])?;
    fs::write(&path, "<head>author edit</head>")?;
    assert!(plan.finish(false).is_err());
    assert_eq!(fs::read_to_string(path)?, "<head>author edit</head>");
    assert_eq!(fs::read_dir(dir.path())?.count(), 1);
    Ok(())
}

#[test]
fn ten_plans_for_absent_robots_cannot_replace_the_first_publication() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let mut plans = Vec::new();
    for id in 0..10 {
        let mut plan = FixPlan::default();
        plan_robots_fix(&mut plan, root, &format!("https://example.com/{id}"))?;
        plans.push(plan);
    }
    assert!(fs::read_dir(root)?.next().is_none());
    let start = &std::sync::Barrier::new(10);
    let winners = std::thread::scope(|scope| {
        let workers = plans
            .into_iter()
            .map(|plan| {
                scope.spawn(move || {
                    start.wait();
                    plan.finish(false)
                })
            })
            .collect::<Vec<_>>();
        workers
            .into_iter()
            .filter_map(|worker| match worker.join() {
                Ok(Ok(report)) => Some(report),
                Ok(Err(_)) => None,
                Err(error) => std::panic::resume_unwind(error),
            })
            .count()
    });
    assert_eq!(winners, 1);
    assert_eq!(fs::read_dir(root)?.count(), 1);
    assert!(fs::read_to_string(root.join("robots.txt"))?.contains("Sitemap:"));
    Ok(())
}

#[cfg(unix)]
#[test]
fn refuse_a_link_substituted_after_planning_even_with_identical_bytes() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("page.html");
    let other = dir.path().join("other.html");
    fs::write(&path, "<head></head>")?;
    let mut plan = FixPlan::default();
    plan.inject_into_head(&path, &["new".into()])?;
    fs::rename(&path, &other)?;
    std::os::unix::fs::symlink(&other, &path)?;
    assert!(plan.finish(false).is_err());
    assert!(path.is_symlink());
    assert_eq!(fs::read_to_string(path)?, "<head></head>");
    assert_eq!(fs::read_dir(dir.path())?.count(), 2);
    Ok(())
}
