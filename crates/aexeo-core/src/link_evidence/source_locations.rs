//! Optional enrichment of extracted links with verified source positions.
use super::{HtmlLinkMetadata, LinkEvidence, extract_from_dom, positions};

pub(super) fn locate<E>(
    html: &str,
    source_url: &str,
    site_origin: &str,
    snapshot_date: Option<&str>,
    (mut links, metadata): (Vec<LinkEvidence>, HtmlLinkMetadata),
    mut charge: impl FnMut(usize) -> Result<(), E>,
) -> Result<(Vec<LinkEvidence>, HtmlLinkMetadata), E> {
    use crate::html_content_adapter::{
        HtmlContentScope, html_content_with_scope, html_source_map_candidate,
    };
    let map_scope = |scope| {
        let candidate = html_source_map_candidate(html, scope)?;
        let content = html_content_with_scope("", html, scope).ok()?;
        let text = content.input.text.as_deref()?;
        let map = candidate.validate(text)?;
        let positions = map.link_positions(html)?;
        (positions.len() == content.destinations.len()).then_some((content.destinations, positions))
    };
    if let Some((destinations, positions)) =
        map_scope(HtmlContentScope::Document).filter(|(destinations, _)| {
            destinations.len() == links.len()
                && destinations
                    .iter()
                    .zip(&links)
                    .all(|(href, link)| href == &link.href)
        })
    {
        let _ = destinations;
        for (link, (line, column)) in links.iter_mut().zip(positions) {
            link.line = Some(line);
            link.column = Some(column);
        }
    } else if let Some((destinations, positions)) = map_scope(HtmlContentScope::Main) {
        // A unique destination across the complete graph is sufficient to
        // identify the same anchor in the independently validated main scope.
        // Repeated hrefs remain unlocated even if they have the same label.
        let mut indices = std::collections::HashMap::new();
        for (index, link) in links.iter().enumerate() {
            indices
                .entry(link.href.as_str())
                .and_modify(|entry: &mut Option<usize>| *entry = None)
                .or_insert(Some(index));
        }
        let matches: Vec<_> = destinations
            .iter()
            .zip(positions)
            .filter_map(|(href, position)| {
                indices
                    .get(href.as_str())
                    .copied()
                    .flatten()
                    .map(|index| (index, position))
            })
            .collect();
        for (index, (line, column)) in matches {
            links[index].line = Some(line);
            links[index].column = Some(column);
        }
    }
    if links.iter().any(|link| link.line.is_none())
        && let Some((dom, offsets)) = positions::trace_anchor_nodes(html)
    {
        let (traced, traced_metadata) = extract_from_dom(
            &dom,
            source_url,
            site_origin,
            snapshot_date,
            Some((html, &offsets)),
            &mut charge,
        )?;
        // Only use coordinates if the independent DOM produced exactly the same
        // evidence. Never use token or href order alone to infer node identity.
        if metadata == traced_metadata && links.len() == traced.len() {
            let equivalent = links.iter_mut().zip(&traced).all(|(original, candidate)| {
                let position = (original.line, original.column);
                (original.line, original.column) = (candidate.line, candidate.column);
                let same = original == candidate;
                (original.line, original.column) = position;
                same
            });
            if equivalent {
                for (original, candidate) in links.iter_mut().zip(traced) {
                    if original.line.is_none() {
                        original.line = candidate.line;
                        original.column = candidate.column;
                    }
                }
            }
        }
    }
    Ok((links, metadata))
}
