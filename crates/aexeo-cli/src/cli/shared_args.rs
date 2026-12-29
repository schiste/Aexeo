//! Argument definitions shared only where option semantics match. Keep
//! differing defaults explicit at each command.
use clap::{Arg, ArgAction, value_parser};

pub(super) fn crawl_scope_args() -> [Arg; 4] {
    [
        Arg::new("include-pattern")
            .long("include-pattern")
            .num_args(1)
            .action(ArgAction::Append),
        Arg::new("exclude-pattern")
            .long("exclude-pattern")
            .num_args(1)
            .action(ArgAction::Append),
        Arg::new("no-sitemap-seed")
            .long("no-sitemap-seed")
            .action(ArgAction::SetTrue),
        Arg::new("ignore-robots")
            .long("ignore-robots")
            .action(ArgAction::SetTrue)
            .help("Crawl URLs that robots.txt disallows; only for auditing a site you own"),
    ]
}

pub(super) fn checkpoint_args() -> [Arg; 3] {
    [
        Arg::new("checkpoint").long("checkpoint").num_args(1),
        Arg::new("resume").long("resume").num_args(1),
        Arg::new("checkpoint-every")
            .long("checkpoint-every")
            .value_parser(value_parser!(usize))
            .default_value("25"),
    ]
}

pub(super) fn snapshot_args() -> [Arg; 4] {
    [
        Arg::new("artifact-every")
            .long("artifact-every")
            .value_parser(value_parser!(usize))
            .default_value("25"),
        Arg::new("artifact-min-interval-ms")
            .long("artifact-min-interval-ms")
            .value_parser(value_parser!(u64))
            .default_value("15000"),
        Arg::new("partial-audit-every")
            .long("partial-audit-every")
            .value_parser(value_parser!(usize))
            .default_value("100"),
        Arg::new("partial-audit-min-interval-ms")
            .long("partial-audit-min-interval-ms")
            .value_parser(value_parser!(u64))
            .default_value("60000"),
    ]
}

pub(super) fn indexnow_batch_args() -> [Arg; 6] {
    [
        Arg::new("endpoint").required(true),
        Arg::new("site_url").required(true),
        Arg::new("key").required(true),
        Arg::new("path").long("path").num_args(1),
        Arg::new("url")
            .required(true)
            .num_args(1..)
            .action(ArgAction::Append),
        Arg::new("format")
            .long("format")
            .value_parser(["text", "json"])
            .default_value("text"),
    ]
}

pub(super) fn seed() -> Arg {
    Arg::new("seed")
        .long("seed")
        .num_args(1)
        .action(ArgAction::Append)
}

pub(super) fn retry_budget() -> Arg {
    Arg::new("retry-budget")
        .long("retry-budget")
        .value_parser(value_parser!(usize))
        .default_value("2")
}

pub(super) fn progress() -> Arg {
    Arg::new("progress")
        .long("progress")
        .value_parser(["plain", "json", "off"])
        .default_value("plain")
}

pub(super) fn max_pages(default: &'static str) -> Arg {
    Arg::new("max-pages")
        .long("max-pages")
        .value_parser(value_parser!(usize))
        .default_value(default)
}

pub(super) fn engine() -> Arg {
    Arg::new("engine")
        .long("engine")
        .value_parser(["auto", "http", "playwright"])
}
