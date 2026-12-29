//! Retain only the first distinct candidate spellings from artifacts[].path.

use super::{FALLBACK_ARTIFACT_PATHS, MAX_PROBES_PER_CRAWL};
use serde::de::{DeserializeSeed, Deserializer, MapAccess, SeqAccess, Visitor};
use std::fmt;

pub(super) fn fallbacks() -> Vec<String> {
    FALLBACK_ARTIFACT_PATHS
        .iter()
        .map(|s| s.to_string())
        .collect()
}

pub(super) fn paths(body: &str) -> serde_json::Result<Vec<String>> {
    let mut candidates = fallbacks();
    let mut input = serde_json::Deserializer::from_str(body);
    Projection::Root(&mut candidates).deserialize(&mut input)?;
    input.end()?;
    Ok(candidates)
}

#[derive(serde::Deserialize)]
#[serde(field_identifier, rename_all = "lowercase")]
enum Key {
    Artifacts,
    Path,
    #[serde(other)]
    Other,
}

enum Projection<'a> {
    Root(&'a mut Vec<String>),
    Artifacts(&'a mut Vec<String>),
    Entry(&'a mut Vec<String>),
    Path(&'a mut Option<String>),
    Discard,
}

impl<'de> DeserializeSeed<'de> for Projection<'_> {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, input: D) -> Result<(), D::Error> {
        // Even discarded data must pass the JSON decoder's normal Unicode,
        // number and recursion checks. IgnoredAny can skip these checks.
        input.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Projection<'_> {
    type Value = ();

    fn expecting(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str("a JSON value")
    }

    fn visit_map<A: MapAccess<'de>>(mut self, mut object: A) -> Result<(), A::Error> {
        let mut path = None;
        while let Some(key) = object.next_key::<Key>()? {
            // Preserve the last value of duplicate keys, including wrong types.
            match (&mut self, key) {
                (Projection::Root(paths), Key::Artifacts) => {
                    paths.truncate(FALLBACK_ARTIFACT_PATHS.len());
                    object.next_value_seed(Projection::Artifacts(paths))?;
                }
                (Projection::Entry(_), Key::Path) => {
                    path = None;
                    object.next_value_seed(Projection::Path(&mut path))?;
                }
                _ => object.next_value_seed(Projection::Discard)?,
            }
        }
        if let Projection::Entry(paths) = self
            && let Some(path) = path
            && !paths.contains(&path)
        {
            paths.push(path);
        }
        Ok(())
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut array: A) -> Result<(), A::Error> {
        // Count aliases and disallowed spellings before robots and wire dedup.
        if let Projection::Artifacts(paths) = self {
            while paths.len() < MAX_PROBES_PER_CRAWL {
                if array.next_element_seed(Projection::Entry(paths))?.is_none() {
                    return Ok(());
                }
            }
        }
        while array.next_element_seed(Projection::Discard)?.is_some() {}
        Ok(())
    }

    fn visit_str<E>(self, value: &str) -> Result<(), E> {
        if let Projection::Path(path) = self {
            *path = Some(value.to_owned());
        }
        Ok(())
    }

    fn visit_bool<E>(self, _: bool) -> Result<(), E> {
        Ok(())
    }
    fn visit_i64<E>(self, _: i64) -> Result<(), E> {
        Ok(())
    }
    fn visit_u64<E>(self, _: u64) -> Result<(), E> {
        Ok(())
    }
    fn visit_f64<E>(self, _: f64) -> Result<(), E> {
        Ok(())
    }
    fn visit_unit<E>(self) -> Result<(), E> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projects_only_direct_paths_and_uses_last_values() -> serde_json::Result<()> {
        let parsed = paths(
            r#"{
            "artifacts": [{"path":"superseded"}],
            "nested": {"artifacts":[{"path":"irrelevant"}]},
            "artifacts": [
              null, "literal", true, 2, -1, 0.5, [{"path":"in-array"}],
              {"path":{"path":"nested"}}, {"path": "old", "path": false},
              {"path": "first", "path": "last"}, {"path":"facts.json"},
              {"path":"/facts.json"}, {"path":"last"}, {"p\u0061th":"escaped\u002dkey"}
            ]
        }"#,
        )?;
        assert_eq!(
            &parsed[..FALLBACK_ARTIFACT_PATHS.len()],
            FALLBACK_ARTIFACT_PATHS
        );
        assert_eq!(
            &parsed[FALLBACK_ARTIFACT_PATHS.len()..],
            ["last", "/facts.json", "escaped-key"]
        );
        assert_eq!(
            paths(r#"{"artifacts":[{"path":"old"}],"artifacts":{}}"#)?,
            fallbacks()
        );
        Ok(())
    }

    #[test]
    fn large_manifest_retains_only_distinct_spellings_within_budget() -> serde_json::Result<()> {
        let mut body = String::from(r#"{"extra":""#);
        body.push_str(&"x".repeat(1_000_000));
        body.push_str(r#"","artifacts":[{"path":"facts.json"}"#);
        for index in 0..10_000 {
            use std::fmt::Write;
            write!(
                body,
                r#",{{"path":"file-{}","ignored":{{"path":"other"}}}}"#,
                index / 2
            )
            .unwrap();
        }
        body.push_str("]}");
        let projected = paths(&body)?;
        assert_eq!(projected.len(), MAX_PROBES_PER_CRAWL);
        for (index, path) in projected[FALLBACK_ARTIFACT_PATHS.len()..]
            .iter()
            .enumerate()
        {
            assert_eq!(path, &format!("file-{index}"));
        }
        Ok(())
    }

    #[test]
    fn invalid_tail_disqualifies_even_a_full_candidate_list() {
        let mut start = String::from(r#"{"artifacts":["#);
        for i in 0..MAX_PROBES_PER_CRAWL {
            start.push_str(&format!(r#"{{"path":"item-{i}"}}, "#));
        }
        for tail in [
            r#"{}]} trailing"#,
            r#"{}]} {}"#,
            r#"{}]"#,
            r#"{} , ]}"#,
            r#"{"bad":"\ud800"}]}"#,
            r#"{"bad":1e9999}]}"#,
            r#"{"bad":true,}]}"#,
        ] {
            assert!(paths(&format!("{start}{tail}")).is_err(), "{tail}");
        }
        let nested = format!("{}null{}", "[".repeat(150), "]".repeat(150));
        assert!(paths(&format!("{start}{nested}]}}")).is_err());
    }
}
