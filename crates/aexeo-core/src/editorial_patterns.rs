use std::collections::VecDeque;
use std::ops::Range;

use super::{ContentParagraph, for_each_sentence, reference_mask_char, sentence_is_quoted};
use unicode_normalization::UnicodeNormalization;

pub(super) fn citation_artifacts(text: &str) -> impl Iterator<Item = Range<usize>> + '_ {
    text.char_indices().filter_map(|(start, ch)| {
        let close = match ch {
            '【' => '】',
            '[' => ']',
            '\u{e200}' => '\u{e201}',
            _ => return None,
        };
        let tail = &text[start + ch.len_utf8()..];
        let (end, boundary) = tail
            .char_indices()
            .take_while(|(offset, _)| *offset <= 128)
            .find(|&(_, c)| c == close || c == ch || c == '\n')?;
        if boundary != close {
            return None;
        }
        let body = &tail[..end];
        if ch == '\u{e200}' {
            let (kind, identifier) = body.split_once('\u{e202}')?;
            if kind != "cite"
                || identifier.is_empty()
                || !identifier
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '\u{e202}'))
            {
                return None;
            }
        } else if ch == '【' {
            let (index, label) = body.split_once('†')?;
            let valid_index = index
                .split(':')
                .all(|part| !part.is_empty() && part.bytes().all(|c| c.is_ascii_digit()));
            let valid_label = matches!(label, "source" | "ref")
                || label.strip_prefix('L').is_some_and(|lines| {
                    !lines.is_empty()
                        && lines
                            .bytes()
                            .all(|c| c.is_ascii_digit() || matches!(c, b'-' | b'L'))
                });
            if !valid_index || !valid_label {
                return None;
            }
        } else {
            let (key, value) = body.split_once(':')?;
            if !matches!(key, "source" | "citation" | "ref") || value.trim().is_empty() {
                return None;
            }
        }
        let end = start + ch.len_utf8() + body.len() + close.len_utf8();
        // Preserve Markdown link labels and reference definitions.
        (!text[end..].starts_with(['(', '[', ':']) && body.len() <= 128).then_some(start..end)
    })
}

fn masked_prose(text: &str) -> std::borrow::Cow<'_, str> {
    let mut ranges = citation_artifacts(text).peekable();
    if ranges.peek().is_none() {
        return text.into();
    }
    let mut output = String::with_capacity(text.len());
    let mut cursor = 0;
    for range in ranges {
        if range.start < cursor {
            continue;
        }
        output.push_str(&text[cursor..range.start]);
        // Keep character coordinates even for astral characters.
        output.extend(
            text[range.clone()]
                .chars()
                .map(|ch| reference_mask_char(ch).unwrap_or(' ')),
        );
        cursor = range.end;
    }
    output.push_str(&text[cursor..]);
    output.into()
}

fn words(text: &str) -> impl Iterator<Item = &str> {
    text.split(|ch: char| {
        !ch.is_alphanumeric() && !unicode_normalization::char::is_combining_mark(ch)
    })
    .filter(|word| !word.is_empty())
}

fn key(word: &str) -> String {
    word.nfc().flat_map(char::to_lowercase).nfc().collect()
}

fn patterns(terms: &[String]) -> Vec<Vec<String>> {
    terms
        .iter()
        .map(|term| words(term).map(key).collect())
        .collect()
}

pub(super) fn valid_terms(terms: &[String]) -> bool {
    !terms.is_empty()
        && terms.len() <= 64
        && terms
            .iter()
            .all(|term| term.len() <= 128 && words(term).next().is_some())
}

fn starts_with(words: &[String], patterns: &[Vec<String>]) -> bool {
    patterns.iter().any(|pattern| words.starts_with(pattern))
}

pub(super) struct PhraseWindow<'a> {
    pub terms: &'a [String],
    pub window_words: usize,
    pub max_occurrences: usize,
    pub opening_only: bool,
    pub delimiters: &'a str,
    pub abbreviations: &'a [String],
}

impl PhraseWindow<'_> {
    pub(super) fn review(
        &self,
        paragraphs: &[ContentParagraph],
        mut emit: impl FnMut(String, usize, usize),
    ) -> (usize, usize, bool) {
        let patterns = patterns(self.terms);
        let mut word_count = 0;
        let mut matches = 0;
        let mut window = VecDeque::new();
        for paragraph in paragraphs {
            let text = masked_prose(&paragraph.text);
            let mut quotes = crate::quote_tracking::QuoteTracker::new(&text);
            for_each_sentence(
                &text,
                paragraph.line,
                paragraph.column,
                &[],
                self.delimiters,
                self.abbreviations,
                |sentence, line, column| {
                    let quoted = sentence_is_quoted(&mut quotes, &text, sentence);
                    let sentence = sentence.trim_start();
                    let raw: Vec<_> = words(sentence).collect();
                    let tokens: Vec<_> = raw.iter().map(|word| key(word)).collect();
                    if !quoted {
                        let mut index = 0;
                        let (mut cursor, mut line, mut column) = (0, line, column);
                        while index < tokens.len() && (!self.opening_only || index == 0) {
                            let matched = patterns
                                .iter()
                                .filter(|pattern| tokens[index..].starts_with(pattern))
                                .map(Vec::len)
                                .max();
                            let Some(length) = matched else {
                                index += 1;
                                continue;
                            };
                            let position = word_count + index;
                            let offset = raw[index].as_ptr() as usize - sentence.as_ptr() as usize;
                            for ch in sentence[cursor..offset].chars() {
                                if ch == '\n' {
                                    line += 1;
                                    column = 1;
                                } else {
                                    column += 1;
                                }
                            }
                            cursor = offset;
                            while window
                                .front()
                                .is_some_and(|old| position - old >= self.window_words)
                            {
                                window.pop_front();
                            }
                            window.push_back(position);
                            matches += 1;
                            if window.len() > self.max_occurrences {
                                emit(
                                    format!(
                                        "{} matching expressions within {} words (limit {}); review repetition in context",
                                        window.len(),
                                        self.window_words,
                                        self.max_occurrences
                                    ),
                                    line,
                                    column,
                                );
                            }
                            index += length;
                        }
                    }
                    word_count += tokens.len();
                },
            );
            if !quotes.finish() {
                return (word_count, matches, false);
            }
        }
        (word_count, matches, true)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ParagraphRole {
    Other,
    Caveat,
    Numeric,
}

fn rhetorical_signature(roles: &[ParagraphRole]) -> Option<Vec<ParagraphRole>> {
    if roles.contains(&ParagraphRole::Other) {
        return None;
    }
    let mut signature = roles.to_vec();
    signature.dedup();
    (signature.len() >= 2).then_some(signature)
}

pub(super) fn review_sections(
    text: &str,
    headings: &[(usize, u8)],
    paragraphs: &[ContentParagraph],
    caveat_terms: &[String],
    min_paragraphs: usize,
    require_matching_roles: bool,
    mut emit: impl FnMut(String, usize, usize),
) -> (usize, usize) {
    let caveats = patterns(caveat_terms);
    let mut previous: [Option<Vec<ParagraphRole>>; 7] = Default::default();
    let mut paragraphs = paragraphs.iter().peekable();
    let (mut cursor, mut line, mut column) = (0, 1, 1);
    let mut compared = 0;
    let mut equal_counts = 0;
    let mut positions = headings
        .iter()
        .map(|&(offset, level)| {
            for ch in text[cursor..offset].chars() {
                if ch == '\n' {
                    line += 1;
                    column = 1;
                } else {
                    column += 1;
                }
            }
            cursor = offset;
            ((line, column), usize::from(level))
        })
        .peekable();

    while let Some(((line, column), level)) = positions.next() {
        // A new ancestor closes all sibling comparisons inside its old subtree.
        previous[level + 1..].fill(None);
        while paragraphs
            .peek()
            .is_some_and(|p| (p.line, p.column) < (line, column))
        {
            paragraphs.next();
        }
        let next = positions.peek().map(|&(position, _)| position);
        let mut roles = Vec::new();
        while let Some(p) =
            paragraphs.next_if(|p| next.is_none_or(|position| (p.line, p.column) < position))
        {
            let prose = masked_prose(&p.text);
            let tokens: Vec<_> = words(&prose).map(key).collect();
            if tokens.is_empty() {
                continue;
            }
            let role = if starts_with(&tokens, &caveats) {
                ParagraphRole::Caveat
            } else if tokens
                .iter()
                .any(|token| token.chars().all(char::is_numeric))
            {
                ParagraphRole::Numeric
            } else {
                ParagraphRole::Other
            };
            roles.push(role);
        }
        if level == 1 || roles.len() < min_paragraphs {
            previous[level] = None;
            continue;
        }
        if let Some(prior) = &previous[level] {
            compared += 1;
            let same_count = prior.len() == roles.len();
            equal_counts += usize::from(same_count);
            let same_roles = rhetorical_signature(prior)
                .is_some_and(|signature| rhetorical_signature(&roles).as_ref() == Some(&signature));
            let message = match (same_count, same_roles) {
                (true, true) => Some(
                    "Sibling sections repeat the same paragraph count and detected rhetorical sequence",
                ),
                (true, false) if !require_matching_roles => Some(
                    "Sibling sections repeat the same paragraph count; review the section structure",
                ),
                (false, true) => {
                    Some("Sibling sections repeat the same detected rhetorical sequence")
                }
                (_, false) => None,
            };
            if let Some(message) = message {
                emit(message.into(), line, column);
            }
        }
        previous[level] = Some(roles);
    }
    (compared, equal_counts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::content_gate::{ContentContext, GateStatus};
    use crate::content_presets::{builtin_content_presets, resolve_content_preset};

    #[test]
    fn citation_candidates_preserve_legitimate_reference_syntax() {
        let input = "Élan 【4†source】 \u{e200}cite\u{e202}turn0search2\u{e201} [source: draft 🌱] 【1:2†L8-L10】 [12] [^note] [source: docs](https://example.org) 【4†source\n [ref: unfinished";
        let matches: Vec<_> = citation_artifacts(input)
            .map(|range| &input[range])
            .collect();
        assert_eq!(
            matches,
            [
                "【4†source】",
                "\u{e200}cite\u{e202}turn0search2\u{e201}",
                "[source: draft 🌱]",
                "【1:2†L8-L10】"
            ]
        );
        assert_eq!(masked_prose(input).chars().count(), input.chars().count());
        assert!(masked_prose(input).contains("[12] [^note]"));
    }

    #[test]
    fn word_window_is_rolling_and_expires_at_exact_boundary() {
        let terms = ["this does not mean".into()];
        let gate = PhraseWindow {
            terms: &terms,
            window_words: 6,
            max_occurrences: 1,
            opening_only: false,
            delimiters: ".!?",
            abbreviations: &[],
        };
        let observed = |text: &str| {
            let paragraphs = [ContentParagraph {
                text: text.into(),
                line: 5,
                column: 1,
            }];
            let mut locations = Vec::new();
            let counts = gate.review(&paragraphs, |_, line, column| {
                locations.push((line, column))
            });
            (counts, locations)
        };
        assert_eq!(
            observed("This does not mean that. This does not mean that."),
            ((10, 2, true), vec![(5, 26)])
        );
        assert_eq!(
            observed("This does not mean 【4†source】 that now. This does not mean that.").0,
            (11, 2, true)
        );
        assert!(
            observed("This does not mean 【4†source】 that now. This does not mean that.")
                .1
                .is_empty()
        );
    }

    #[test]
    fn english_profile_checks_all_patterns_using_markdown_positions() {
        let markdown = "## First\n\nThe report says 42 users responded. 【4†source】\n\nThese figures do not show sentiment.\n\n## Second\n\nThe study notes 54 users responded.\n\nThis does not mean those users were satisfied. Hardware and software are different parts of the system.";
        let (input, context) =
            crate::markdown_adapter::markdown_input_with_context("test", markdown).unwrap();
        let preset =
            resolve_content_preset("editorial-patterns-en", &builtin_content_presets()).unwrap();
        let report = preset
            .evaluate_with_context(&input, None, None, Some(&context))
            .unwrap();
        assert_eq!(report.gates.len(), 5);
        for gate in &report.gates {
            assert_eq!(gate.status, GateStatus::Failed, "{gate:?}");
            assert!(!gate.blocking);
        }
        let section = report
            .gates
            .iter()
            .find(|gate| gate.gate_id == "editorial.section_symmetry")
            .unwrap();
        assert!(section.findings[0].message.contains("rhetorical sequence"));
        assert_eq!(
            (section.findings[0].line, section.findings[0].column),
            (4, 1)
        );
        let no_headings = ContentContext {
            paragraphs: context.paragraphs,
            ..Default::default()
        };
        let unknown = preset
            .evaluate_with_context(&input, None, None, Some(&no_headings))
            .unwrap();
        assert_eq!(
            unknown
                .gates
                .iter()
                .find(|gate| gate.gate_id == "editorial.section_symmetry")
                .unwrap()
                .status,
            GateStatus::NotChecked
        );
    }
    #[test]
    fn html_section_review_detects_role_sequences_with_different_counts() {
        let html = "<h2>First</h2><p>42 answers.</p><p>51 calls.</p><p>This does not mean everyone answered.</p><h2>Second</h2><p>21 answers.</p><p>This does not mean everyone answered.</p><h3>Child A</h3><p>Child text.</p><h2>Third</h2><p>Different text.</p><h3>Child B</h3><p>Child text.</p>";
        let html = crate::html_content_adapter::html_content("test", html).unwrap();
        let preset =
            resolve_content_preset("editorial-patterns-en", &builtin_content_presets()).unwrap();
        let report = preset
            .evaluate_with_context(&html.input, None, None, Some(&html.context))
            .unwrap();
        let gate = report
            .gates
            .iter()
            .find(|gate| gate.gate_id == "editorial.section_symmetry")
            .unwrap();
        assert_eq!(gate.measurements["section_pairs_compared"], 2);
        assert_eq!(gate.findings.len(), 1);
        assert!(
            gate.findings[0]
                .message
                .contains("repeat the same detected rhetorical sequence")
        );
    }
    #[test]
    fn localized_patterns_find_repeated_attribution() {
        let sources = builtin_content_presets();
        for (locale, markdown) in [
            (
                "de",
                "Der Bericht zeigt 42 Fälle. Die Studie zeigt ähnliche Zahlen.",
            ),
            (
                "it",
                "Il rapporto mostra 42 casi. Lo studio indica valori simili.",
            ),
            ("ar", "يشير التقرير إلى زيادة. توضح الدراسة حجم الزيادة."),
        ] {
            let (input, context) =
                crate::markdown_adapter::markdown_input_with_context("test", markdown).unwrap();
            let preset =
                resolve_content_preset(&format!("editorial-patterns-{locale}"), &sources).unwrap();
            let report = preset
                .evaluate_with_context(&input, None, None, Some(&context))
                .unwrap();
            let gate = report
                .gates
                .iter()
                .find(|gate| gate.gate_id == "editorial.source_attribution")
                .unwrap();
            assert_eq!(gate.status, GateStatus::Failed, "{locale}");
            assert!(!gate.blocking);
            assert!(resolve_content_preset(&format!("writing-review-{locale}"), &sources).is_ok());
        }
    }

    #[test]
    fn semantic_review_stays_unchecked_without_provider() {
        let (input, context) =
            crate::markdown_adapter::markdown_input_with_context("test", "An observation.")
                .unwrap();
        let preset =
            resolve_content_preset("editorial-semantic-review", &builtin_content_presets())
                .unwrap();
        let report = preset
            .evaluate_with_context(&input, None, None, Some(&context))
            .unwrap();
        assert_eq!(report.gates.len(), 3);
        assert!(
            report
                .gates
                .iter()
                .all(|gate| gate.status == GateStatus::NotChecked && !gate.blocking)
        );
    }

    #[test]
    fn shipped_profile_reports_count_only_symmetry_as_a_measurement() {
        let (input, context) = crate::markdown_adapter::markdown_input_with_context(
            "test",
            "## First\n\nAn observation.\n\n## Second\n\nA different observation.",
        )
        .unwrap();
        let preset =
            resolve_content_preset("editorial-patterns-en", &builtin_content_presets()).unwrap();
        let report = preset
            .evaluate_with_context(&input, None, None, Some(&context))
            .unwrap();
        let gate = report
            .gates
            .iter()
            .find(|g| g.gate_id == "editorial.section_symmetry")
            .unwrap();
        assert_eq!(gate.status, GateStatus::Passed);
        assert!(gate.findings.is_empty());
        assert_eq!(gate.measurements["section_pairs_equal_paragraph_count"], 1);
    }
}
