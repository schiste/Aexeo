//! Aggregate evidence while each JSON-LD block is in memory. Keep the scores
//! and source flags across pages, without retaining the parsed documents.

use std::collections::BTreeMap;
use url::Url;

use super::{
    is_generic_site_label, is_viable_name, looks_like_error_page, score_name_quality,
    title_segments,
};
use crate::schema_rules::{iter_schema_field_values, iter_schema_types};
use crate::site::{Page, Site};

type Scores = BTreeMap<String, usize>;

#[derive(Default)]
pub(super) struct Evidence {
    organization: Scores,
    homepage: Scores,
    products: Scores,
    urls: Scores,
    has_software: bool,
    has_product: bool,
    has_website: bool,
    has_homepage_title: bool,
    has_schema_name: bool,
    product_pages: usize,
}

impl Evidence {
    pub(super) fn collect(site: &Site) -> Self {
        let mut evidence = Self::default();
        for page in site.route_pages() {
            evidence.record_page(page);
        }
        evidence
    }

    fn record_page(&mut self, page: &Page) {
        let home = page.route.is_empty();
        let error = looks_like_error_page(page.title.as_deref(), &page.h1_texts);
        if home && let Some(canonical) = &page.canonical {
            self.record_url(canonical, 5);
        }
        if let Some(title) = &page.title {
            for segment in title_segments(title) {
                if !is_generic_site_label(&segment) {
                    self.has_homepage_title |= home;
                    if !error {
                        self.record_organization(segment, home, if home { 5 } else { 3 });
                    }
                }
            }
        }
        if !error {
            for h1 in &page.h1_texts {
                if is_viable_name(h1) && !is_generic_site_label(h1) {
                    self.record_organization(h1.clone(), home, if home { 4 } else { 2 });
                }
            }
        }

        // Error pages still contribute URLs, categories and provenance. Only
        // their organization and product name votes are excluded.
        let mut product_page = false;
        for block in &page.json_ld_blocks {
            let Ok(payload) = serde_json::from_str::<serde_json::Value>(&block.raw) else {
                continue;
            };
            let mut product_block = false;
            for schema_type in iter_schema_types(&payload) {
                match schema_type.as_str() {
                    "SoftwareApplication" => {
                        self.has_software = true;
                        product_block = true;
                    }
                    "Product" => {
                        self.has_product = true;
                        product_block = true;
                    }
                    "WebSite" | "Organization" => self.has_website = true,
                    _ => {}
                }
            }
            product_page |= product_block;
            for value in iter_schema_field_values(&payload, "url") {
                self.record_url(&value, 3);
            }
            for name in iter_schema_field_values(&payload, "name") {
                if is_generic_site_label(&name) {
                    continue;
                }
                self.has_schema_name = true;
                if !error && is_viable_name(&name) {
                    // A product type qualifies every name in its block.
                    if product_block {
                        *self.products.entry(name.clone()).or_default() += 1;
                    }
                    self.record_organization(name, home, 4);
                }
            }
        }
        // Product provenance contains one entry per matching page.
        self.product_pages += usize::from(product_page);
    }

    fn record_organization(&mut self, name: String, home: bool, weight: usize) {
        if home {
            *self.homepage.entry(name.clone()).or_default() += weight;
        }
        *self.organization.entry(name).or_default() += weight;
    }

    fn record_url(&mut self, value: &str, weight: usize) {
        if let Ok(url) = Url::parse(value) {
            let root = match url.host_str() {
                Some(host) => format!("{}://{host}", url.scheme()),
                None => value.to_string(),
            };
            *self.urls.entry(root).or_default() += weight;
        }
    }

    pub(super) fn organization_name(&self) -> Option<String> {
        // Homepage candidates always take precedence. Overall frequency is
        // the final tie-break for candidates with equal homepage scores.
        self.homepage
            .iter()
            .max_by(|(left_name, left_count), (right_name, right_count)| {
                left_count
                    .cmp(right_count)
                    .then_with(|| {
                        score_name_quality(right_name).cmp(&score_name_quality(left_name))
                    })
                    .then_with(|| {
                        self.organization[*right_name].cmp(&self.organization[*left_name])
                    })
            })
            .map(|(name, _)| name.clone())
            .or_else(|| best_name(&self.organization))
    }

    pub(super) fn site_url(&self) -> Option<String> {
        self.urls
            .iter()
            .max_by_key(|(_, count)| *count)
            .map(|(value, _)| value.clone())
    }

    pub(super) fn category(&self) -> Option<String> {
        if self.has_software {
            Some("software_application".into())
        } else if self.has_product {
            Some("product".into())
        } else if self.has_website {
            Some("website".into())
        } else {
            None
        }
    }

    pub(super) fn product_name(&self, organization_name: Option<&str>) -> Option<String> {
        // Repeated title keywords on content pages can overwhelm real product
        // signals. Only typed blocks qualify before the organization fallback.
        best_name(&self.products).or_else(|| organization_name.map(str::to_owned))
    }

    pub(super) fn organization_name_sources(&self) -> Vec<String> {
        let mut sources = Vec::new();
        if self.has_homepage_title {
            sources.push("homepage:title".into());
        }
        if self.has_schema_name {
            sources.push("schema:name".into());
        }
        sources
    }

    pub(super) fn product_name_sources(&self) -> Vec<String> {
        vec!["schema:software_or_product".to_string(); self.product_pages]
    }
}

fn best_name(scores: &Scores) -> Option<String> {
    scores
        .iter()
        .max_by(|(left_name, left_count), (right_name, right_count)| {
            left_count
                .cmp(right_count)
                .then_with(|| score_name_quality(right_name).cmp(&score_name_quality(left_name)))
                .then_with(|| right_name.len().cmp(&left_name.len()))
        })
        .map(|(name, _)| name.clone())
}
