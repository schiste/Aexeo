//! Shared URL normalization for site parsing and link evidence.

pub fn normalize_internal_href(href: &str) -> Option<String> {
    if !href.starts_with('/') || href.starts_with("//") {
        return None;
    }
    let cleaned = href
        .split('#')
        .next()
        .unwrap_or(href)
        .split('?')
        .next()
        .unwrap_or(href);
    if cleaned == "/" {
        return Some(String::new());
    }
    let trimmed = cleaned.trim_start_matches('/').trim_end_matches('/');
    Some(trimmed.to_string())
}

pub fn route_from_urlish(value: &str) -> Option<String> {
    if let Some(route) = normalize_internal_href(value) {
        return Some(route);
    }
    let after_scheme = value
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(value);
    let path = after_scheme
        .find('/')
        .map(|index| &after_scheme[index..])
        .unwrap_or("/");
    normalize_internal_href(path)
}
