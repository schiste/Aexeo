use super::exit_code::{EXIT_FINDINGS, EXIT_SUCCESS, EXIT_UNSUPPORTED};
use aexeo_core::{
    content_gate::{
        ContentContext, ContentEvaluationContext, ContentGate, ContentInput, GateStatus,
        MAX_CONTENT_INPUT_BYTES,
    },
    content_presets::{builtin_content_presets, explain_content_preset, resolve_content_preset},
    error::UserContext,
    user_bail,
};
use anyhow::{Context, Result};
use clap::ArgMatches;
use std::{
    collections::BTreeMap,
    fs,
    io::{self, Read, Write},
    path::Path,
};

// Content itself has a separate 16 MiB limit. Bound auxiliary inputs across the
// whole command as well, so many individually valid files cannot grow unbounded.
const MAX_AUXILIARY_TOTAL_BYTES: usize = 64 * 1024 * 1024;

/// Decode bounded auxiliary data without letting duplicate metadata or
/// evidence names overwrite an earlier observation before validation.
fn parse_auxiliary_json<T: serde::de::DeserializeOwned>(data: &[u8], context: &str) -> Result<T> {
    let value = aexeo_contracts::content_gate_change_validation::parse_unique_json_value(data)
        .user_context(context)?;
    serde_json::from_value(value).user_context(context)
}

struct AuxiliaryBudget {
    remaining: usize,
    telemetry: bool,
}

impl AuxiliaryBudget {
    fn read(&mut self, path: &str, kind: &'static str, limit: usize) -> Result<String> {
        let limit = limit.min(self.remaining);
        let mut bytes = Vec::new();
        fs::File::open(Path::new(path))
            .user_context(format!("reading {kind} {path}"))?
            .take(limit as u64 + 1)
            .read_to_end(&mut bytes)
            .user_context(format!("reading {kind} {path}"))?;
        if bytes.len() > limit {
            if self.telemetry {
                eprintln!(
                    "{}",
                    serde_json::json!({
                        "event": "content_auxiliary_input_limit", "version": 1,
                        "kind": kind, "limit_bytes": limit
                    })
                );
            }
            user_bail!("{kind} exceeds the auxiliary input byte limit ({limit} bytes)");
        }
        self.remaining -= bytes.len();
        String::from_utf8(bytes).user_context(format!("{kind} is not valid UTF-8"))
    }
}

pub(super) use aexeo_core::content_gate_verdict::LinkObservationSnapshot;

#[derive(Default)]
struct GateTimer {
    started: Option<std::time::Instant>,
    timings_ms: Vec<f64>,
}

impl GateTimer {
    fn observe(&mut self, event: aexeo_core::content_gate::GateObservation) {
        match event {
            aexeo_core::content_gate::GateObservation::Started => {
                self.started = Some(std::time::Instant::now())
            }
            aexeo_core::content_gate::GateObservation::Finished => {
                if let Some(started) = self.started.take() {
                    self.timings_ms
                        .push(started.elapsed().as_secs_f64() * 1000.0);
                }
            }
        }
    }
}

#[derive(serde::Serialize)]
struct NativeSourceLocation<'a> {
    gate_id: &'a str,
    finding_index: usize,
    source: &'static str,
    path: &'a [serde_json::Value],
    utf16_offset: usize,
}

#[derive(serde::Serialize)]
struct SourceLocation<'a> {
    gate_id: &'a str,
    finding_index: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<&'static str>,
    line: usize,
    column: usize,
}

pub fn command_content(args: &ArgMatches) -> Result<i32> {
    if args.value_source("html-scope") == Some(clap::parser::ValueSource::CommandLine)
        && args.get_one::<String>("input-format").map(String::as_str) != Some("html")
    {
        user_bail!("--html-scope requires --input-format html");
    }
    if args.get_flag("list-site-groups") {
        let groups = aexeo_core::static_check::native_site_rule_groups();
        if args.get_one::<String>("format").map(String::as_str) == Some("json") {
            println!("{}", serde_json::to_string_pretty(&groups)?);
        } else {
            for name in groups {
                println!("{name}");
            }
        }
        return Ok(EXIT_SUCCESS);
    }
    let mut auxiliary = AuxiliaryBudget {
        remaining: MAX_AUXILIARY_TOTAL_BYTES,
        telemetry: args.get_flag("telemetry"),
    };
    let mut sources = builtin_content_presets();
    if let Some(entries) = args.get_many::<String>("preset-source") {
        for entry in entries {
            let (name, path) = entry
                .split_once('=')
                .user_context("--preset-source requires NAME=PATH")?;
            if name.is_empty() || path.is_empty() {
                user_bail!("--preset-source requires NAME=PATH");
            }
            let source = auxiliary.read(path, "preset", MAX_CONTENT_INPUT_BYTES)?;
            sources.insert(name.to_owned(), source);
        }
    }
    if args.get_flag("list-presets") {
        if args.get_one::<String>("format").map(String::as_str) == Some("json") {
            println!(
                "{}",
                serde_json::to_string_pretty(&sources.keys().collect::<Vec<_>>())?
            );
        } else {
            for name in sources.keys() {
                println!("{name}");
            }
        }
        return Ok(EXIT_SUCCESS);
    }
    let preset_name = args
        .get_one::<String>("preset")
        .user_context("missing preset argument")?;
    if args.get_flag("explain-origins") {
        let explanation = explain_content_preset(preset_name, &sources)?;
        if args.get_one::<String>("format").map(String::as_str) == Some("json") {
            println!("{}", serde_json::to_string_pretty(&explanation)?);
        } else {
            println!("{}", explanation.to_toml()?);
        }
        if args.get_flag("telemetry") {
            eprintln!(
                "{}",
                serde_json::json!({"event":"content_preset_explanation", "version":1, "gate_count":explanation.preset.gates.len(), "origins_included":true})
            );
        }
        return Ok(EXIT_SUCCESS);
    }
    let preset = resolve_content_preset(preset_name, &sources)?;
    if args.get_flag("explain") {
        if args.get_one::<String>("format").map(String::as_str) == Some("json") {
            println!("{}", serde_json::to_string_pretty(&preset)?);
        } else {
            println!("{}", toml_output(&preset)?);
        }
        if args.get_flag("telemetry") {
            eprintln!(
                "{}",
                serde_json::json!({"event":"content_preset_explanation", "version":1, "gate_count":preset.gates.len(), "origins_included":false})
            );
        }
        return Ok(EXIT_SUCCESS);
    }
    if let Some(url) = args.get_one::<String>("crawl-url") {
        return evaluate_crawl(args, url, &preset);
    }
    let path = args
        .get_one::<String>("path")
        .user_context("missing content path")?;
    if args.get_flag("fix") && (path == "-" || args.get_flag("no-text")) {
        user_bail!("--fix requires a local content file");
    }
    let adapter_json =
        args.get_one::<String>("input-format").map(String::as_str) == Some("adapter-json");
    if adapter_json && (args.get_flag("fix") || args.get_flag("export-adapter-input")) {
        user_bail!("adapter-json cannot be combined with --fix or --export-adapter-input");
    }
    let measuring = args.get_flag("telemetry");
    let input_started = measuring.then(std::time::Instant::now);
    let is_markdown =
        args.get_one::<String>("input-format").map(String::as_str) == Some("markdown");
    let (mut text, input_limit) = if args.get_flag("no-text") {
        (None, None)
    } else if path == "-" {
        read_limited_content(io::stdin(), is_markdown)?
    } else {
        read_limited_content(
            fs::File::open(path).user_context(format!("reading content {path}"))?,
            is_markdown,
        )
        .user_context(format!("reading content {path}"))?
    };
    let metadata: Option<BTreeMap<String, String>> = args
        .get_one::<String>("metadata")
        .map(|path| -> Result<_> {
            let input = auxiliary.read(path, "metadata", MAX_CONTENT_INPUT_BYTES)?;
            parse_auxiliary_json(
                input.as_bytes(),
                "metadata must be a JSON object of string values",
            )
        })
        .transpose()?;
    let evidence_sources = args
        .get_many::<String>("evidence-source")
        .map(|entries| -> Result<BTreeMap<String, String>> {
            let mut sources = BTreeMap::new();
            for entry in entries {
                let (name, path) = entry
                    .split_once('=')
                    .user_context("--evidence-source requires NAME=PATH")?;
                if name.is_empty() || path.is_empty() {
                    user_bail!("--evidence-source requires NAME=PATH");
                }
                let snapshot = auxiliary.read(path, "evidence source", MAX_CONTENT_INPUT_BYTES)?;
                if sources.insert(name.to_owned(), snapshot).is_some() {
                    user_bail!("duplicate evidence source: {name}");
                }
            }
            Ok(sources)
        })
        .transpose()?;
    let collection: Option<Vec<ContentInput>> = args
        .get_one::<String>("collection")
        .map(|path| -> Result<_> {
            let data = auxiliary.read(path, "collection", MAX_AUXILIARY_TOTAL_BYTES)?;
            let items: Vec<ContentInput> = parse_auxiliary_json(
                data.as_bytes(),
                "collection must be a JSON array of content inputs",
            )?;
            let mut ids = std::collections::BTreeSet::new();
            for item in &items {
                if item.id.trim().is_empty() || !ids.insert(&item.id) {
                    user_bail!("collection item IDs must be nonempty and unique");
                }
            }
            Ok(items)
        })
        .transpose()?;
    let site = args
        .get_one::<String>("site")
        .map(|path| -> Result<_> {
            let root = std::path::Path::new(path);
            let explicit = args
                .get_one::<String>("site-config")
                .map(std::path::Path::new);
            let config = aexeo_core::config::load_config(root, explicit)?;
            let site_root = aexeo_core::adapter::resolve_static_site_root(root, &config)?;
            Ok((aexeo_core::load_site(&site_root)?, config))
        })
        .transpose()?;
    let mut pending_fix = None;
    let fix_gate = preset
        .gates
        .iter()
        .find(|gate| matches!(gate, ContentGate::FinalNewline { .. }));
    match (args.get_flag("fix"), text.as_mut(), fix_gate) {
        (true, Some(source), Some(gate)) if !source.is_empty() && !source.ends_with('\n') => {
            let suffix = if source.ends_with('\r') {
                "\n"
            } else if source.contains("\r\n") {
                "\r\n"
            } else {
                "\n"
            };
            let original_len = source.len();
            source.push_str(suffix);
            pending_fix = Some((gate.id().to_owned(), original_len, suffix));
        }
        _ => {}
    }
    let id = if args.get_flag("no-text") {
        args.get_one::<String>("site")
            .or_else(|| args.get_one::<String>("collection"))
            .unwrap_or(path)
            .clone()
    } else {
        path.clone()
    };
    let input_load_ms = input_started.map(|started| started.elapsed().as_secs_f64() * 1000.0);
    let adapter_started = measuring.then(std::time::Instant::now);
    let mut source_complete = input_limit.is_none();
    let mut context = input_limit.map(|limit| ContentContext {
        input_limit: Some(limit),
        ..Default::default()
    });
    let mut link_count = None;
    let mut source_map = None;
    let mut literal_projection = None;
    let mut heading_levels = None;
    let mut structured_lists = None;
    let mut paragraph_list_items = None;
    let mut destinations = None;
    let mut adapter_source = None;
    let mut host_projection = None;
    let mut host_source_map = None;
    let mut native_source_map = None;
    // The event exists only on request and never contains content, paths, or URLs.
    let mut html_projection = (measuring
        && args.get_one::<String>("input-format").map(String::as_str) == Some("html"))
    .then(|| serde_json::json!({"status": "unavailable"}));
    let main_scope = args.get_one::<String>("html-scope").map(String::as_str) == Some("main");
    let mut input = match (
        args.get_one::<String>("input-format").map(String::as_str),
        text,
    ) {
        (Some("markdown"), Some(text)) => {
            let wants_lists = preset
                .gates
                .iter()
                .any(|gate| matches!(gate, ContentGate::ListItemCount { .. }));
            let wants_destinations = args.get_flag("export-link-observations")
                || args.contains_id("link-observations")
                || preset.gates.iter().any(|gate| {
                    matches!(
                        gate,
                        ContentGate::LinkDestinations { .. } | ContentGate::LinkReachability { .. }
                    )
                });
            let adapted = aexeo_core::markdown_adapter::markdown_project(
                id,
                &text,
                aexeo_core::markdown_adapter::MarkdownProjectionOptions {
                    source_map: true,
                    link_destinations: wants_destinations,
                    structured_lists: wants_lists,
                },
            )?;
            structured_lists = adapted.structured_lists;
            destinations = adapted.destinations;
            let (input, capabilities, links, map) = (
                adapted.input,
                adapted.context,
                adapted.link_count,
                adapted.source_map,
            );
            literal_projection = map.literal_projection().map(str::to_owned);
            heading_levels = map.heading_levels().map(<[u8]>::to_vec);
            paragraph_list_items = map.paragraph_list_items().map(<[bool]>::to_vec);
            link_count = map.links_complete().then_some(links);
            source_map = Some(map);
            context = Some(capabilities);
            input
        }
        (Some("html"), Some(text)) => {
            let scope = if args.get_one::<String>("html-scope").map(String::as_str) == Some("main")
            {
                aexeo_core::html_content_adapter::HtmlContentScope::Main
            } else {
                aexeo_core::html_content_adapter::HtmlContentScope::Document
            };
            let project = if preset
                .gates
                .iter()
                .any(|gate| matches!(gate, ContentGate::LiteralMarkdownLinks { .. }))
            {
                aexeo_core::html_content_adapter::html_content_with_literal_markdown_projection
            } else {
                aexeo_core::html_content_adapter::html_content_with_literal_projection
            };
            match project(&id, &text, scope) {
                Ok((adapted, levels, list_items, literal_text)) => {
                    literal_projection = literal_text;
                    if preset
                        .gates
                        .iter()
                        .any(|gate| matches!(gate, ContentGate::ListItemCount { .. }))
                    {
                        structured_lists = adapted.input.text.as_deref().and_then(|projected| {
                            aexeo_core::html_content_adapter::html_structured_lists(
                                &text, projected, scope,
                            )
                        });
                    }
                    heading_levels = Some(levels);
                    paragraph_list_items = list_items;
                    if html_projection.is_some() {
                        let mut projection = serde_json::json!({
                            "status": "complete",
                            "headings": adapted.input.headings.as_ref().map_or(0, Vec::len),
                            "paragraphs": adapted.context.paragraphs.as_ref().map_or(0, Vec::len),
                            "links": adapted.destinations.len(),
                        });
                        if preset
                            .gates
                            .iter()
                            .any(|gate| matches!(gate, ContentGate::LiteralMarkdownLinks { .. }))
                        {
                            projection["literal_markdown_review"] = match &adapted
                                .context
                                .literal_markdown_links
                            {
                                Some(positions) => {
                                    serde_json::json!({"status": "complete", "candidates": positions.len()})
                                }
                                None => serde_json::json!({"status": "unavailable"}),
                            };
                        }
                        html_projection = Some(projection);
                    }
                    link_count = Some(adapted.destinations.len());
                    destinations = Some(adapted.destinations);
                    context = Some(adapted.context);
                    adapted.input
                }
                Err(reason) => {
                    source_complete = false;
                    context = Some(ContentContext {
                        input_limit: Some(reason.into()),
                        ..Default::default()
                    });
                    ContentInput {
                        id,
                        ..Default::default()
                    }
                }
            }
        }
        (Some("adapter-json"), Some(data)) => {
            let adapted = aexeo_core::content_adapter::parse(id, &data)
                .user_context("invalid adapter JSON projection")?;
            host_projection = Some(serde_json::json!({
                "paragraphs": adapted.context.paragraphs.as_ref().map(Vec::len),
                "metadata_values": adapted.input.metadata.as_ref().map(|values| values.len()),
                "observed_metadata_fields": adapted.context.observed_metadata_fields.as_ref().map(|fields| fields.len()),
                "literal_projection_supplied": adapted.literal_text.is_some(),
                "lists": adapted.lists.as_ref().map(Vec::len),
                "headings": adapted.input.headings.as_ref().map(Vec::len),
                "link_destinations": adapted.destinations.as_ref().map(Vec::len),
                "paragraph_list_classification": adapted.paragraph_list_items.is_some(),
                "source_spans": adapted.source_map.as_ref().map(|map| map.span_count()),
                "native_source_spans": adapted.native_source_map.as_ref().map(|map| map.span_count()),
                "native_structure_paths": adapted.native_source_map.as_ref().map(|map| map.structure_path_counts()),
                "heading_offsets": adapted.source_map.as_ref().map(|map| map.heading_offset_count()),
                "link_offsets": adapted.source_map.as_ref().map(|map| map.link_offset_count()),
                "list_anchors": adapted.source_map.as_ref().map(|map| map.list_anchor_count())
            }));
            host_source_map = adapted.source_map;
            native_source_map = adapted.native_source_map;
            literal_projection = adapted.literal_text;
            adapter_source = Some(data);
            structured_lists = adapted.lists;
            heading_levels = adapted.headings;
            paragraph_list_items = adapted.paragraph_list_items;
            link_count = adapted.destinations.as_ref().map(Vec::len);
            destinations = adapted.destinations;
            context = Some(adapted.context);
            adapted.input
        }
        (Some("paragraph-text"), Some(text)) => {
            match aexeo_core::plain_text_adapter::paragraph_text_context(&text) {
                Ok(capabilities) => {
                    context = Some(capabilities);
                    ContentInput {
                        id,
                        source_text: Some(text.clone()),
                        text: Some(text),
                        headings: None,
                        metadata: None,
                        evidence_sources: None,
                    }
                }
                Err(reason) => {
                    source_complete = false;
                    context = Some(ContentContext {
                        input_limit: Some(reason.into()),
                        ..Default::default()
                    });
                    ContentInput {
                        id,
                        ..Default::default()
                    }
                }
            }
        }
        (_, text) => ContentInput {
            id,
            source_text: text.clone(),
            text,
            headings: None,
            metadata: None,
            evidence_sources: None,
        },
    };
    let adapter_ms = adapter_started.map(|started| started.elapsed().as_secs_f64() * 1000.0);
    if measuring && let Some(projection) = host_projection {
        eprintln!(
            "{}",
            serde_json::json!({"event":"content_adapter_projection", "version":1, "duration_ms":adapter_ms, "observations":projection})
        );
    }
    if input.metadata.is_some() && metadata.is_some() {
        user_bail!("adapter metadata cannot be combined with --metadata");
    }
    if metadata.is_some() {
        input.metadata = metadata;
    }
    input.evidence_sources = evidence_sources;
    if args.get_flag("export-adapter-input") {
        println!("{}", serde_json::to_string_pretty(&input)?);
        return Ok(EXIT_SUCCESS);
    }
    if args.get_flag("export-link-observations") {
        // Host projections must bind the entire supplied adapter document, not
        // just its projected prose: structure and source mappings can change
        // independently while the text and ordered destinations stay the same.
        let source = adapter_source
            .as_deref()
            .or(input.source_text.as_deref())
            .user_context("link observation source is unavailable")?;
        let extracted = destinations
            .as_deref()
            .user_context("link destinations are unavailable")?;
        let snapshot = LinkObservationSnapshot {
            version: 1,
            source_sha256: super::feedback::text_hash(source.as_bytes()),
            destinations: extracted.to_vec(),
            observations: vec![
                aexeo_core::content_gate::LinkReachabilityObservation::NotChecked;
                extracted.len()
            ],
        };
        let encoded = serde_json::to_string(&snapshot)?;
        if encoded.len() > MAX_CONTENT_INPUT_BYTES {
            user_bail!("link observation snapshot exceeds the size limit");
        }
        println!("{encoded}");
        return Ok(EXIT_SUCCESS);
    }
    let external_started =
        (measuring && args.contains_id("extension-results")).then(std::time::Instant::now);
    let external = args
        .get_one::<String>("extension-results")
        .map(|path| load_external_gate_results(path, false))
        .transpose()?;
    let external_load_ms = external_started.map(|started| started.elapsed().as_secs_f64() * 1000.0);
    // Network access is an explicit host choice, never implied by a preset.
    let mut link_observation_sha256 = None;
    let link_observations = if let Some(path) = args.get_one::<String>("link-observations") {
        let snapshot_started = measuring.then(std::time::Instant::now);
        let data = auxiliary.read(path, "link observations", MAX_CONTENT_INPUT_BYTES)?;
        let snapshot: LinkObservationSnapshot =
            aexeo_contracts::content_gate_change_validation::parse_lossless_json(data.as_bytes())
                .user_context("invalid link observation snapshot")?;
        // Host projections must bind the entire supplied adapter document, not
        // just its projected prose: structure and source mappings can change
        // independently while the text and ordered destinations stay the same.
        let source = adapter_source
            .as_deref()
            .or(input.source_text.as_deref())
            .user_context("link observation source is unavailable")?;
        let extracted = destinations
            .as_deref()
            .user_context("link destinations are unavailable")?;
        if snapshot.version != 1
            || snapshot.source_sha256 != super::feedback::text_hash(source.as_bytes())
            || snapshot.destinations != extracted
            || snapshot.observations.len() != extracted.len()
        {
            user_bail!(
                "link observation snapshot does not match this content and its destinations"
            );
        }
        if args.get_one::<String>("format").map(String::as_str) == Some("json") {
            link_observation_sha256 = Some(super::feedback::text_hash(data.as_bytes()));
        }
        if let Some(started) = snapshot_started {
            let unchecked = snapshot
                .observations
                .iter()
                .filter(|item| {
                    matches!(
                        item,
                        aexeo_core::content_gate::LinkReachabilityObservation::NotChecked
                    )
                })
                .count();
            eprintln!(
                "{}",
                serde_json::json!({"event":"content_link_snapshot", "version":1,
                "elapsed_ms":started.elapsed().as_secs_f64() * 1000.0,
                "destinations":snapshot.observations.len(), "unchecked":unchecked})
            );
        }
        Some(snapshot.observations)
    } else if args.get_flag("check-link-reachability")
        && preset
            .gates
            .iter()
            .any(|gate| matches!(gate, ContentGate::LinkReachability { .. }))
    {
        destinations.as_deref().map(|values| -> Result<_> {
            use aexeo_core::runtime::link_reachability::{check_link_reachability, gate_observations};
            let report = check_link_reachability(values,
                *args.get_one::<usize>("link-max-checks").context("missing link-max-checks")?,
                std::time::Duration::from_secs(*args.get_one::<u64>("link-timeout").context("missing link-timeout")?))?;
            if measuring {
                eprintln!("{}", serde_json::json!({"event":"content_link_reachability", "version":1,
                    "elapsed_ms":report.elapsed_ms, "destinations":report.observations.len(), "network_checks":report.network_checks}));
            }
            Ok(gate_observations(values, &report))
        }).transpose()?
    } else {
        None
    };
    let started = std::time::Instant::now();
    let capabilities = ContentEvaluationContext {
        site: site.as_ref().map(|(site, config)| (site, config)),
        adapter: context.as_ref(),
        link_count,
        link_reachability: link_observations.as_deref(),
        collection: collection.as_deref(),
        extensions: external
            .as_ref()
            .map(|host| host as &dyn aexeo_core::content_gate::ContentGateExtensions),
    };
    let mut gate_timer = GateTimer::default();
    let mut report = if measuring {
        preset.evaluate_with_literal_projection(
            &input,
            &capabilities,
            destinations.as_deref(),
            heading_levels.as_deref(),
            !args.get_flag("collection-incomplete"),
            Some(&mut |event| gate_timer.observe(event)),
            structured_lists.as_deref(),
            paragraph_list_items.as_deref(),
            literal_projection.as_deref(),
        )?
    } else {
        preset.evaluate_with_literal_projection(
            &input,
            &capabilities,
            destinations.as_deref(),
            heading_levels.as_deref(),
            !args.get_flag("collection-incomplete"),
            None,
            structured_lists.as_deref(),
            paragraph_list_items.as_deref(),
            literal_projection.as_deref(),
        )?
    };
    let evaluation_ms = started.elapsed().as_secs_f64() * 1000.0;
    let mapping_started = measuring.then(std::time::Instant::now);
    // Keep the established projected finding coordinates unchanged. Supply
    // separately indexed source coordinates for positional prose and link gates.
    let mut source_locations = Vec::new();
    let mut native_source_locations = Vec::new();
    let plain_source = if source_map.is_none() && source_complete && !adapter_json {
        input
            .source_text
            .as_deref()
            .filter(|source| Some(*source) == input.text.as_deref())
    } else {
        None
    };
    let html_map = if source_complete
        && plain_source.is_none()
        && args.get_one::<String>("input-format").map(String::as_str) == Some("html")
    {
        input
            .source_text
            .as_deref()
            .zip(input.text.as_deref())
            .and_then(|(source, projected)| {
                let scope = if main_scope {
                    aexeo_core::html_content_adapter::HtmlContentScope::Main
                } else {
                    aexeo_core::html_content_adapter::HtmlContentScope::Document
                };
                aexeo_core::html_content_adapter::html_source_map_with_scope(
                    source, projected, scope,
                )
            })
    } else {
        None
    };
    if main_scope && let Some(projection) = html_projection.as_mut() {
        projection["scope"] = serde_json::json!("main");
    }
    let mapping_available = source_map.is_some()
        || plain_source.is_some()
        || html_map.is_some()
        || host_source_map.is_some();
    let host_has_prose_findings = host_source_map.is_some()
        && preset
            .gates
            .iter()
            .zip(&report.gates)
            .any(|(gate, result)| {
                aexeo_core::source_mapping::prose_gate_has_positions(gate)
                    && !result.findings.is_empty()
            });
    let host_has_heading_findings = host_source_map.as_ref().is_some_and(|map| {
        map.has_heading_offsets()
            && preset
                .gates
                .iter()
                .zip(&report.gates)
                .any(|(gate, result)| {
                    matches!(
                        gate,
                        ContentGate::HeadingHierarchy { .. }
                            | ContentGate::HeadingLength { .. }
                            | ContentGate::DuplicateHeadings { .. }
                    ) && !result.findings.is_empty()
                })
    });
    let host_has_link_findings = host_source_map.as_ref().is_some_and(|map| {
        map.has_link_offsets()
            && preset
                .gates
                .iter()
                .zip(&report.gates)
                .any(|(gate, result)| {
                    matches!(
                        gate,
                        ContentGate::LinkDestinations { .. } | ContentGate::LinkReachability { .. }
                    ) && !result.findings.is_empty()
                })
    });
    let host_has_list_findings = host_source_map.as_ref().is_some_and(|map| {
        map.has_list_anchors()
            && preset
                .gates
                .iter()
                .zip(&report.gates)
                .any(|(gate, result)| {
                    matches!(gate, ContentGate::ListItemCount { .. }) && !result.findings.is_empty()
                })
    });
    let host_source_index = host_source_map.as_ref().and_then(|map| {
        (host_has_prose_findings
            || host_has_heading_findings
            || host_has_link_findings
            || host_has_list_findings)
            .then(|| map.source_index())
    });
    let host_projected_index = input.text.as_deref().and_then(|text| {
        (host_has_prose_findings || native_source_map.is_some())
            .then(|| aexeo_core::text_index::LineIndex::new(text))
    });
    let plain_index = plain_source
        .filter(|_| {
            preset
                .gates
                .iter()
                .zip(&report.gates)
                .any(|(gate, result)| {
                    aexeo_core::markdown_adapter::prose_gate_has_positions(gate)
                        && !result.findings.is_empty()
                })
        })
        .map(aexeo_core::text_index::LineIndex::new);
    for (gate, result) in preset.gates.iter().zip(&report.gates) {
        if let Some(map) = native_source_map.as_ref() {
            let observed = aexeo_core::content_adapter::NativeStructureObservations {
                headings: input.headings.as_deref(),
                levels: heading_levels.as_deref(),
                destinations: destinations.as_deref(),
                links: link_observations.as_deref(),
                lists: structured_lists.as_deref(),
            };
            for (finding_index, path, utf16_offset) in
                aexeo_core::content_adapter::native_gate_positions(
                    map,
                    gate,
                    result,
                    &observed,
                    input.text.as_deref(),
                    host_projected_index.as_ref(),
                )
            {
                native_source_locations.push(NativeSourceLocation {
                    gate_id: &result.gate_id,
                    finding_index,
                    source: "host_supplied_native_path",
                    path,
                    utf16_offset,
                });
            }
        }
        let hierarchy_positions = if let (
            ContentGate::HeadingHierarchy { initial_level, .. },
            Some(levels),
            Some(source),
        ) = (
            gate,
            heading_levels.as_deref(),
            input.source_text.as_deref(),
        ) {
            source_map
                .as_ref()
                .and_then(|map| {
                    aexeo_core::markdown_adapter::hierarchy_source_positions(
                        map,
                        source,
                        levels,
                        *initial_level,
                        result,
                    )
                })
                .or_else(|| {
                    html_map.as_ref().and_then(|map| {
                        aexeo_core::html_content_adapter::hierarchy_source_positions(
                            map,
                            source,
                            levels,
                            *initial_level,
                            result,
                        )
                    })
                })
        } else {
            None
        };
        let positions = hierarchy_positions
            .or_else(|| {
                host_source_map.as_ref()?.heading_positions(
                    host_source_index.as_ref()?,
                    input.headings.as_deref(),
                    heading_levels.as_deref(),
                    gate,
                    result,
                )
            })
            .or_else(|| {
                host_source_map.as_ref()?.link_positions(
                    host_source_index.as_ref()?,
                    destinations.as_deref(),
                    link_observations.as_deref(),
                    gate,
                    result,
                )
            })
            .or_else(|| {
                host_source_map.as_ref()?.list_positions(
                    host_source_index.as_ref()?,
                    structured_lists.as_deref(),
                    gate,
                    result,
                )
            })
            .or_else(|| {
                if adapter_json {
                    return None;
                }
                aexeo_core::markdown_adapter::list_source_positions(
                    structured_lists.as_deref()?,
                    gate,
                    result,
                )
            })
            .or_else(|| {
                source_map
                    .as_ref()
                    .and_then(|map| {
                        aexeo_core::markdown_adapter::gate_source_positions(
                            map,
                            input.source_text.as_deref()?,
                            &input,
                            gate,
                            result,
                            destinations.as_deref(),
                            link_observations.as_deref(),
                        )
                    })
                    .or_else(|| {
                        aexeo_core::html_content_adapter::gate_source_positions_with_links(
                            html_map.as_ref()?,
                            input.source_text.as_deref()?,
                            &input,
                            gate,
                            result,
                            destinations.as_deref(),
                            link_observations.as_deref(),
                        )
                    })
                    .or_else(|| {
                        host_source_map.as_ref()?.gate_positions(
                            input.text.as_deref()?,
                            host_projected_index.as_ref()?,
                            host_source_index.as_ref()?,
                            gate,
                            result,
                        )
                    })
                    .or_else(|| {
                        aexeo_core::plain_text_adapter::gate_source_positions(
                            plain_index.as_ref()?,
                            plain_source?,
                            gate,
                            result,
                        )
                    })
            });
        if let Some(positions) = positions {
            for (finding_index, position) in positions.into_iter().enumerate() {
                if let Some((line, column)) = position {
                    source_locations.push(SourceLocation {
                        gate_id: &result.gate_id,
                        finding_index,
                        source: adapter_json.then_some("host_supplied_source_text"),
                        line,
                        column,
                    });
                }
            }
        }
    }

    let eligible_findings = aexeo_core::source_mapping::eligible_findings(&preset, &report);
    let mapped_findings = source_locations.len();
    let unmapped_findings = eligible_findings.saturating_sub(mapped_findings);
    let mapping_elapsed_ms =
        mapping_started.map(|started| started.elapsed().as_secs_f64() * 1000.0);
    // The candidate is evaluated in memory first. Never modify the file if
    // loading observations, parsing content, or evaluating a gate failed.
    if let Some((gate_id, original_len, suffix)) = pending_fix
        && report
            .gates
            .iter()
            .any(|gate| gate.gate_id == gate_id && gate.status == GateStatus::Passed)
    {
        let candidate = input
            .source_text
            .as_deref()
            .context("fixed source is unavailable")?;
        if candidate.get(original_len..) != Some(suffix) {
            anyhow::bail!("fixed source does not match the staged suffix");
        }
        let original = candidate
            .get(..original_len)
            .context("fixed source boundary is invalid")?;
        append_final_newline(std::path::Path::new(path), original, suffix)?;
        report.applied_fixes.push(gate_id);
    }
    if let Some(mapping_elapsed_ms) = mapping_elapsed_ms {
        let mapping = Some((
            eligible_findings,
            mapped_findings,
            unmapped_findings,
            mapping_elapsed_ms,
        ));
        print_telemetry(
            &report,
            &preset,
            evaluation_ms,
            input_load_ms
                .zip(adapter_ms)
                .map(|(input, adapter)| (input, adapter, external_load_ms)),
            mapping,
            Some(&gate_timer.timings_ms),
            html_projection
                .as_ref()
                .map(|projection| (projection, html_map.is_some(), mapping_available)),
        )?;
    }
    if args.get_one::<String>("format").map(String::as_str) == Some("json") {
        let mut output = serde_json::to_value(&report)?;
        let policy = serde_json::to_value(&preset)?;
        output["resolved_policy_fingerprint"] = serde_json::json!({
            "version": 1, "sha256": super::feedback::policy_hash(&policy)?
        });
        if let Some(source) = adapter_source
            .as_ref()
            .or(input.source_text.as_ref())
            .filter(|_| source_complete)
        {
            let text_sha256 = super::feedback::text_hash(source.as_bytes());
            let metadata_sha256 = input
                .metadata
                .as_ref()
                .map(|metadata| super::feedback::metadata_hash(&serde_json::to_value(metadata)?))
                .transpose()?;
            let metadata_coverage_sha256 = context.as_ref().and_then(|context| {
                (context.observed_metadata_fields.is_some() || !context.unavailable_metadata_fields.is_empty())
                    .then(|| serde_json::json!({"observed": context.observed_metadata_fields, "unavailable": context.unavailable_metadata_fields}))
            }).map(|coverage| serde_json::to_vec(&coverage).map(|bytes| super::feedback::text_hash(&bytes))).transpose()?;
            let evidence_sources_sha256 = input
                .evidence_sources
                .as_ref()
                .map(super::feedback::evidence_sources_hash);
            output["input_format"] = serde_json::json!(
                args.get_one::<String>("input-format")
                    .map(String::as_str)
                    .unwrap_or("text")
            );
            output["input_fingerprint"] = serde_json::json!({
                "version": 1, "text_sha256": text_sha256, "metadata_sha256": metadata_sha256,
                "metadata_coverage_sha256": metadata_coverage_sha256,
                "evidence_sources_sha256": evidence_sources_sha256
            });
            if let Some(digest) = &link_observation_sha256 {
                output["input_fingerprint"]["link_observations_sha256"] = serde_json::json!(digest);
            }
        }
        output["source_mapping"] = serde_json::json!({
            "eligible": eligible_findings, "mapped": mapped_findings, "unmapped": unmapped_findings
        });
        if native_source_map.is_some() {
            output["native_source_locations"] = serde_json::to_value(&native_source_locations)?;
            output["native_source_mapping"] = serde_json::json!({"eligible": eligible_findings, "mapped": native_source_locations.len(), "unmapped": eligible_findings.saturating_sub(native_source_locations.len())});
        }
        if mapping_available {
            output["source_locations"] = serde_json::to_value(&source_locations)?;
        }
        if args.get_one::<String>("input-format").map(String::as_str) == Some("html") {
            output["source_location_capability"] = serde_json::json!({
                "status": if html_map.is_some() { "literal_html" } else if mapping_available { "identity_projection" } else { "unavailable" },
                "finding_coordinates": "projected_text"
            });
        }
        if adapter_json {
            output["source_location_capability"] = serde_json::json!({
                "status": if host_source_map.is_some() { "host_supplied_spans" } else if native_source_map.is_some() { "host_supplied_native_paths" } else { "unavailable" },
                "finding_coordinates": "projected_text",
                "source_coordinates": if host_source_map.is_some() { Some("host_supplied_source_text") } else if native_source_map.is_some() { Some("host_supplied_native_path") } else { None }
            });
        }
        if args.get_one::<String>("html-scope").map(String::as_str) == Some("main") {
            output["content_projection"] = serde_json::json!({"format": "html", "scope": "main"});
        }
        println!("{}", serde_json::to_string_pretty(&output)?);
    } else {
        if main_scope {
            println!("HTML content scope: main");
        }
        print_summary(&report);
        if eligible_findings > 0 {
            println!(
                "Locations mapped: {mapped_findings} of {eligible_findings} emitted positional findings mapped; {unmapped_findings} unmapped"
            );
        }
        for fix in &report.applied_fixes {
            println!("Applied fix: {fix}");
        }
        // Locations are collected in report gate and finding order above. Walking
        // them once avoids rescanning all previous locations for every finding.
        let mut locations = source_locations.iter().peekable();
        for gate in &report.gates {
            println!("{}: {:?}", gate.gate_id, gate.status);
            for (name, value) in &gate.measurements {
                println!("  {name}: {value}");
            }
            if let Some(reason) = &gate.reason {
                println!("  {reason}");
            }
            for (finding_index, finding) in gate.findings.iter().enumerate() {
                let location = locations.next_if(|location| {
                    location.gate_id == gate.gate_id && location.finding_index == finding_index
                });
                println!(
                    "  {}",
                    finding_line(
                        finding,
                        location,
                        mapping_available
                            || args.get_one::<String>("input-format").map(String::as_str)
                                == Some("html")
                            || adapter_json
                    )
                );
                if let Some(suggestion) = &finding.suggestion {
                    println!("    Suggestion: {suggestion}");
                }
            }
        }
    }
    Ok(
        if report
            .gates
            .iter()
            .any(|gate| gate.blocking && gate.status == GateStatus::NotChecked)
        {
            EXIT_UNSUPPORTED
        } else if report
            .gates
            .iter()
            .any(|gate| gate.blocking && gate.status == GateStatus::Failed)
        {
            EXIT_FINDINGS
        } else {
            EXIT_SUCCESS
        },
    )
}

/// Read content up to the supported size. Input that is too large, or Markdown
/// nested too deeply to process safely, yields a reason instead of the text, and
/// gates that need it report `not_checked`.
pub(super) fn load_external_gate_results(
    path: &str,
    batch: bool,
) -> Result<aexeo_core::content_extensions::ExternalGateResults> {
    const LIMIT: u64 = 32 * 1024 * 1024;
    let mut data = Vec::new();
    fs::File::open(path)
        .user_context(format!("reading extension results {path}"))?
        .take(LIMIT + 1)
        .read_to_end(&mut data)?;
    if data.len() as u64 > LIMIT {
        user_bail!("external gate results exceed the size limit");
    }
    // A duplicated nested key can otherwise change meaning between producers,
    // validators and this host before the validated snapshot is fingerprinted.
    let results = parse_auxiliary_json(&data, "invalid external gate results JSON")?;
    if batch {
        aexeo_core::content_extensions::ExternalGateResults::new_for_batch(results)
    } else {
        aexeo_core::content_extensions::ExternalGateResults::new(results)
    }
}

fn read_limited_content(
    reader: impl Read,
    is_markdown: bool,
) -> Result<(Option<String>, Option<String>)> {
    let mut bytes = Vec::new();
    reader
        .take(MAX_CONTENT_INPUT_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_CONTENT_INPUT_BYTES {
        return Ok((
            None,
            Some(format!(
                "input exceeds the {MAX_CONTENT_INPUT_BYTES} byte limit and was not evaluated"
            )),
        ));
    }
    let text = String::from_utf8(bytes).user_context("content is not valid UTF-8")?;
    let limit = is_markdown
        .then(|| aexeo_core::markdown_adapter::markdown_limit_reason(&text))
        .flatten();
    Ok(match limit {
        Some(reason) => (None, Some(reason)),
        None => (Some(text), None),
    })
}

/// One finding in `file:line:col: message` form. A finding's own coordinates
/// index the projected prose when the input was adapted from a source format,
/// so they are never presented as a position in the source file.
fn finding_line(
    finding: &aexeo_contracts::Finding,
    source_location: Option<&SourceLocation>,
    projected: bool,
) -> String {
    let (path, line, column, message) = (
        &finding.path,
        finding.line,
        finding.column,
        &finding.message,
    );
    match source_location {
        Some(source) if source.source.is_some() => format!(
            "{path}: {message} (host-supplied source text {}:{})",
            source.line, source.column
        ),
        Some(source) => format!("{path}:{}:{}: {message}", source.line, source.column),
        None if projected => format!("{path}: {message} (projected text {line}:{column})"),
        None => format!("{path}:{line}:{column}: {message}"),
    }
}

fn evaluate_crawl(
    args: &ArgMatches,
    url: &str,
    preset: &aexeo_core::content_gate::ContentPreset,
) -> Result<i32> {
    if args.value_source("path") == Some(clap::parser::ValueSource::CommandLine) {
        user_bail!("--crawl-url cannot be combined with a content path");
    }
    if args.value_source("input-format") == Some(clap::parser::ValueSource::CommandLine) {
        user_bail!("--crawl-url cannot be combined with --input-format");
    }
    let root = std::env::current_dir()?;
    let config_path = args
        .get_one::<String>("crawl-config")
        .map(std::path::Path::new);
    let config = aexeo_core::config::load_config(&root, config_path)?;
    let max_pages = *args
        .get_one::<usize>("crawl-max-pages")
        .context("missing crawl limit")?;
    if max_pages == 0 {
        user_bail!("--crawl-max-pages must be at least 1");
    }
    let engine = args
        .get_one::<String>("crawl-engine")
        .context("missing crawl engine")?;
    let audit = aexeo_core::run_runtime_audit(url, max_pages, engine, &config)
        .user_context("runtime audit failed")?;
    let started = std::time::Instant::now();
    let mut gate_timer = GateTimer::default();
    let report = if args.get_flag("telemetry") {
        audit.evaluate_preset_with_gate_observer(preset, &config, &mut |event| {
            gate_timer.observe(event)
        })?
    } else {
        audit.evaluate_preset(preset, &config)?
    };
    if args.get_flag("telemetry") {
        print_telemetry(
            &report.content,
            preset,
            started.elapsed().as_secs_f64() * 1000.0,
            None,
            None,
            Some(&gate_timer.timings_ms),
            None,
        )?;
    }
    if args.get_one::<String>("format").map(String::as_str) == Some("json") {
        println!("{}", serde_json::to_string_pretty(&report)?);
    } else {
        print_summary(&report.content);
        println!("Crawl status: {:?}", report.crawl_status);
        if let Some(reason) = &report.truncation_reason {
            println!("  {reason}");
        }
        println!("Original crawl audit findings:");
        for finding in &report.audit_findings {
            println!(
                "  {}:{}:{}: {}",
                finding.path, finding.line, finding.column, finding.message
            );
        }
        for gate in &report.content.gates {
            println!("{}: {:?}", gate.gate_id, gate.status);
            for (name, value) in &gate.measurements {
                println!("  {name}: {value}");
            }
            if let Some(reason) = &gate.reason {
                println!("  {reason}");
            }
            for finding in &gate.findings {
                println!(
                    "  {}:{}:{}: {}",
                    finding.path, finding.line, finding.column, finding.message
                );
                if let Some(suggestion) = &finding.suggestion {
                    println!("    Suggestion: {suggestion}");
                }
            }
        }
    }
    if report.crawl_status != aexeo_contracts::AuditStatus::Complete
        || report
            .content
            .gates
            .iter()
            .any(|gate| gate.blocking && gate.status == GateStatus::NotChecked)
    {
        Ok(EXIT_UNSUPPORTED)
    } else if report
        .audit_findings
        .iter()
        .any(|finding| finding.is_error())
        || report
            .content
            .gates
            .iter()
            .any(|gate| gate.blocking && gate.status == GateStatus::Failed)
    {
        Ok(EXIT_FINDINGS)
    } else {
        Ok(EXIT_SUCCESS)
    }
}

fn print_summary(report: &aexeo_core::content_gate::ContentReport) {
    let s = &report.summary;
    println!(
        "Configured gates: {} passed, {} failed, {} not checked ({} blocking failures, {} blocking not checked)",
        s.passed, s.failed, s.not_checked, s.blocking_failed, s.blocking_not_checked
    );
    println!("Only configured gates were assessed.");
}

fn print_telemetry(
    report: &aexeo_core::content_gate::ContentReport,
    preset: &aexeo_core::content_gate::ContentPreset,
    evaluation_ms: f64,
    stages: Option<(f64, f64, Option<f64>)>,
    source_mapping: Option<(usize, usize, usize, f64)>,
    gate_timings_ms: Option<&[f64]>,
    html_projection: Option<(&serde_json::Value, bool, bool)>,
) -> Result<()> {
    let mut event = serde_json::json!({"schema_version": 1, "event": "content_evaluation", "evaluation_ms": evaluation_ms, "summary": report.summary});
    if !report.applied_fixes.is_empty() {
        event["safe_fixes_applied"] = serde_json::json!(report.applied_fixes.len());
    }
    let mut length_checks = 0usize;
    let mut length_exceedances = 0usize;
    for (gate, configuration) in report.gates.iter().zip(&preset.gates) {
        if !matches!(
            configuration,
            ContentGate::ParagraphLength { .. }
                | ContentGate::ParagraphCharacterLength { .. }
                | ContentGate::SentenceLength { .. }
                | ContentGate::SentenceCharacterLength { .. }
        ) {
            continue;
        }
        for key in ["paragraphs_exceeding_limit", "sentences_exceeding_limit"] {
            if let Some(&count) = gate.measurements.get(key) {
                length_checks += 1;
                length_exceedances = length_exceedances.saturating_add(count);
            }
        }
    }
    if length_checks > 0 {
        event["length_checks"] = serde_json::json!({
            "measured_gates": length_checks,
            "exceedances": length_exceedances,
        });
    }
    let mut list_gates = 0usize;
    let mut list_measured = 0usize;
    let mut list_unchecked = 0usize;
    let mut lists_observed = 0usize;
    let mut lists_matching = 0usize;
    for (result, gate) in report.gates.iter().zip(&preset.gates) {
        if !matches!(gate, ContentGate::ListItemCount { .. }) {
            continue;
        }
        list_gates += 1;
        if result.status == GateStatus::NotChecked {
            list_unchecked += 1;
        }
        if let (Some(&observed), Some(&matching)) = (
            result.measurements.get("lists_observed"),
            result.measurements.get("lists_matching_counts"),
        ) {
            list_measured += 1;
            lists_observed = lists_observed.saturating_add(observed);
            lists_matching = lists_matching.saturating_add(matching);
        }
    }
    if list_gates > 0 {
        let mut list_review = serde_json::json!({
            "configured_gates": list_gates,
            "measured_gates": list_measured,
            "not_checked_gates": list_unchecked,
        });
        if list_measured > 0 {
            list_review["lists_observed"] = serde_json::json!(lists_observed);
            list_review["lists_matching_counts"] = serde_json::json!(lists_matching);
        }
        event["list_review"] = list_review;
    }
    let mut prose_gates = 0usize;
    let mut prose_excluded = 0usize;
    let mut prose_windows = 0usize;
    for (result, gate) in report.gates.iter().zip(&preset.gates) {
        if matches!(gate, ContentGate::ProseSentenceLengthVariance { .. })
            && let Some(&excluded) = result.measurements.get("list_paragraphs_excluded")
        {
            prose_gates += 1;
            prose_excluded = prose_excluded.saturating_add(excluded);
            prose_windows = prose_windows.saturating_add(
                result
                    .measurements
                    .get("windows_checked")
                    .copied()
                    .unwrap_or(0),
            );
        }
    }
    if prose_gates > 0 {
        event["prose_variance"] = serde_json::json!({
            "measured_gates": prose_gates,
            "list_paragraphs_excluded": prose_excluded,
            "windows_checked": prose_windows,
        });
    }
    let mut rhythm_gates = 0usize;
    let mut rhythm_excluded = 0usize;
    let mut rhythm_windows = 0usize;
    for (result, gate) in report.gates.iter().zip(&preset.gates) {
        if matches!(
            gate,
            ContentGate::SimilarSentenceLengths {
                exclude_list_paragraphs: true,
                ..
            } | ContentGate::SentenceOpeningWindow {
                exclude_list_paragraphs: true,
                ..
            }
        ) && let Some(&excluded) = result.measurements.get("list_paragraphs_excluded")
        {
            rhythm_gates += 1;
            rhythm_excluded = rhythm_excluded.saturating_add(excluded);
            rhythm_windows = rhythm_windows.saturating_add(
                result
                    .measurements
                    .get("windows_assessed")
                    .copied()
                    .unwrap_or(0),
            );
        }
    }
    if rhythm_gates > 0 {
        event["prose_rhythm"] = serde_json::json!({
            "measured_gates": rhythm_gates,
            "list_paragraphs_excluded": rhythm_excluded,
            "windows_assessed": rhythm_windows,
        });
    }
    if let Some((input_load_ms, adapter_ms, external_load_ms)) = stages {
        event["stages"] =
            serde_json::json!({"input_load_ms": input_load_ms, "adapter_ms": adapter_ms});
        if let Some(duration) = external_load_ms {
            event["stages"]["external_results_load_ms"] = serde_json::json!(duration);
        }
    }
    if let Some((eligible, mapped, unmapped, duration_ms)) = source_mapping {
        event["source_mapping"] = serde_json::json!({"eligible": eligible, "mapped": mapped, "unmapped": unmapped, "duration_ms": duration_ms});
    }
    if let Some(timings) = gate_timings_ms {
        event["gate_timings_ms"] = serde_json::json!(timings);
    }
    if let Some((projection, html_literal_mapping, mapping_available)) = html_projection {
        event["html_projection"] = projection.clone();
        event["html_projection"]["source_location_capability"] =
            serde_json::json!(if html_literal_mapping {
                "literal_html"
            } else if mapping_available {
                "identity_projection"
            } else {
                "unavailable"
            });
    }
    eprintln!("{}", serde_json::to_string(&event)?);
    Ok(())
}

fn toml_output(preset: &aexeo_core::content_gate::ContentPreset) -> Result<String> {
    preset.to_toml()
}

// Append only after comparing the open file with the text that was evaluated.
// Avoid replacing the file so permissions and extended attributes are retained.
fn append_final_newline(path: &std::path::Path, original: &str, suffix: &str) -> Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.file_type().is_file() {
        user_bail!("--fix requires a regular file, not a symlink");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() > 1 {
            user_bail!("--fix refuses a file with multiple hard links");
        }
    }
    let mut file = fs::OpenOptions::new().read(true).append(true).open(path)?;
    let mut current = String::new();
    file.read_to_string(&mut current)?;
    if current != original {
        user_bail!("file changed while evaluating; no fix applied");
    }
    file.write_all(suffix.as_bytes())?;
    Ok(())
}

#[cfg(test)]
mod auxiliary_budget_tests {
    use super::*;

    #[test]
    fn enforces_per_file_and_aggregate_bounds_without_partial_input() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("first");
        let second = dir.path().join("second");
        fs::write(&first, "123").unwrap();
        fs::write(&second, "45").unwrap();
        let mut budget = AuxiliaryBudget {
            remaining: 5,
            telemetry: false,
        };
        assert_eq!(
            budget.read(first.to_str().unwrap(), "test", 3).unwrap(),
            "123"
        );
        assert!(budget.read(second.to_str().unwrap(), "test", 1).is_err());
        assert_eq!(budget.remaining, 2);
        assert_eq!(
            budget.read(second.to_str().unwrap(), "test", 3).unwrap(),
            "45"
        );
        assert!(budget.read(first.to_str().unwrap(), "test", 3).is_err());
    }
}
