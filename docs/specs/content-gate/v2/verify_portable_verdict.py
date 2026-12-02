"""Independently compare draft v2 inputs and a trusted fresh evaluation.

This is an experimental offline comparator, not a publication runner. Its
caller must independently acquire current coherent inputs, authenticate the
fresh evaluator and its output, establish dependency closure and freshness,
and protect the publication boundary. Matching hashes do none of these things.
"""
import argparse
import hmac
import json
import re
from pathlib import Path
import sys
import time

from compare_offline_receipts import (_typed_equal, require_passed_checks,
    require_validator_identity, validate_change_semantics, validate_verdict,
    verify_content_states, read_content_map)
from verify_candidate_inputs import (LIMIT, VerificationError, binding, overlay,
    parse, read_stable, revision_digest, text, validate_collection_projection)

HERE = Path(__file__).resolve().parent
REQUIRED = {'change', 'resolved_policy', 'host_options', 'evaluator'}
MAX_ENVELOPE_BYTES = 8 * 1024 * 1024
MAX_U64 = (1 << 64) - 1
_PUNCTUATION_MAX_WORK_BYTES = 64 * 1024 * 1024


def validate_schema(value, path):
    validate_schemas((value,), path)


def validate_schemas(values, path):
    """Validate every envelope against one schema snapshot per comparison."""
    try:
        from jsonschema import Draft202012Validator, FormatChecker
        from jsonschema.exceptions import ValidationError
    except ImportError as error:
        raise VerificationError('schema validator is unavailable') from error
    checker = FormatChecker()
    if not {'date-time', 'uri'}.issubset(checker.checkers):
        raise VerificationError('required format validation is unavailable')
    try:
        schema = json.loads(path.read_text(encoding='utf-8'))
        validator = Draft202012Validator(schema, format_checker=checker)
        for value in values:
            validator.validate(value)
            validate_integer_fields(value['verdict'])
    except (OSError, ValueError, ValidationError, RecursionError) as error:
        raise VerificationError('invalid document schema') from error


def validate_integer_fields(verdict):
    """Match Rust's u64 decoding; JSON Schema accepts integral floats."""
    values = list(verdict['summary'].values())
    if 'findings_omitted' in verdict:
        values.append(verdict['findings_omitted'])
    for finding in verdict['findings']:
        if 'location' in finding:
            values.extend(finding['location'].values())
    if any(type(value) is not int or not 0 <= value <= MAX_U64 for value in values):
        raise VerificationError('invalid verdict integer field')


def validate_host_options(options):
    """Validate the current Aexeo offline artifact without trusting its digest."""
    required = {'engine_version', 'max_entry_bytes', 'max_total_bytes',
                'mode', 'plain_text_paragraphs'}
    if (not isinstance(options, dict) or not required.issubset(options)
            or set(options) - required - {'html_scope'}):
        raise VerificationError('invalid host options fields')
    text(options['engine_version'], empty=False)
    if options['mode'] != 'offline' or type(options['plain_text_paragraphs']) is not bool:
        raise VerificationError('invalid host options mode or paragraph setting')
    for field in ('max_entry_bytes', 'max_total_bytes'):
        if type(options[field]) is not int or not 0 <= options[field] <= MAX_U64:
            raise VerificationError('invalid host options byte limit')
    if 'html_scope' in options and options['html_scope'] != 'main':
        raise VerificationError('invalid HTML scope')
    return options.get('html_scope')



# This is a versioned understanding of Aexeo's current gate scopes, not a
# validation of every gate's parameters or proof that its evaluator ran.
_ITEM_GATE_KINDS = frozenset({
    'editorial_pacing', 'literal_markdown_links', 'list_item_count', 'word_count',
    'character_count', 'metadata_length', 'metadata_age', 'paragraph_count',
    'paragraph_length', 'repeated_paragraph_openings', 'repeated_sentence_openings',
    'sentence_opening_window', 'sentence_opening_terms', 'repeated_punctuation',
    'trailing_ing_clause', 'similar_sentence_lengths', 'sentence_length_variance',
    'prose_sentence_length_variance', 'inline_triple_candidates', 'duplicate_paragraphs',
    'paragraph_character_length', 'link_count', 'link_destinations', 'link_reachability',
    'sentence_length', 'sentence_character_length', 'repeated_terms', 'required_terms',
    'forbidden_terms', 'required_metadata', 'required_headings', 'heading_length',
    'heading_hierarchy', 'duplicate_headings', 'final_newline', 'evidence_anchors',
    'structured_fact', 'evidence_review', 'evidence_review_age', 'custom',
    'site_group', 'site_audit', 'editorial_phrase_window',
    'editorial_citation_artifacts', 'editorial_section_symmetry',
})


_COUNT_GATE_EXTRAS = {
    'word_count': set(),
    'character_count': {'ignore_whitespace'},
    'paragraph_count': set(),
    'metadata_length': {'field'},
}


def validate_count_gate(gate):
    """Validate the resolved representation of the supported counting gates."""
    kind = gate['kind']
    if kind not in _COUNT_GATE_EXTRAS:
        return
    if set(gate) != {'kind', 'id', 'severity', 'blocking', 'min', 'max'} | _COUNT_GATE_EXTRAS[kind]:
        raise VerificationError('invalid resolved counting gate shape')
    if gate['severity'] not in ('warning', 'error'):
        raise VerificationError('invalid counting gate severity')
    lower, upper = gate['min'], gate['max']
    if any(value is not None and (type(value) is not int or not 0 <= value <= (1 << 64) - 1)
           for value in (lower, upper)):
        raise VerificationError('invalid counting gate bound')
    if lower is None and upper is None or lower is not None and upper is not None and lower > upper:
        raise VerificationError('invalid counting gate bounds')
    if kind == 'character_count' and type(gate['ignore_whitespace']) is not bool:
        raise VerificationError('invalid counting gate whitespace option')
    if kind == 'metadata_length' and (not isinstance(gate['field'], str) or _rust_blank(gate['field'])):
        raise VerificationError('invalid counting gate metadata field')



def validate_heading_gate(gate):
    """Check the resolved heading-gate shape and Rust preset constraints."""
    kind = gate.get('kind')
    fields = {
        'required_headings': 'headings',
        'heading_length': 'max_chars',
        'heading_hierarchy': 'initial_level',
        'duplicate_headings': 'case_sensitive',
    }
    if not isinstance(kind, str) or kind not in fields:
        return
    if (set(gate) != {'kind', 'id', 'severity', 'blocking', fields[kind]}
            or gate['severity'] not in ('warning', 'error')):
        raise VerificationError('invalid resolved heading gate shape')
    if kind == 'required_headings':
        headings = gate['headings']
        if (not isinstance(headings, list) or not headings
                or any(not isinstance(heading, str) or _rust_blank(heading) for heading in headings)):
            raise VerificationError('invalid required headings')
        for heading in headings:
            text(heading)
    elif kind == 'heading_length':
        limit = gate['max_chars']
        if type(limit) is not int or not 1 <= limit <= (1 << 64) - 1:
            raise VerificationError('invalid heading length')
    elif kind == 'duplicate_headings':
        if type(gate['case_sensitive']) is not bool:
            raise VerificationError('invalid duplicate headings case policy')
    else:
        level = gate['initial_level']
        if level is not None and (type(level) is not int or not 1 <= level <= 6):
            raise VerificationError('invalid initial heading level')


def validate_forbidden_terms_gate(gate):
    """Validate the serialized shape and constraints of a forbidden-terms gate."""
    if gate.get('kind') != 'forbidden_terms':
        return
    required = {'kind', 'id', 'severity', 'blocking', 'terms', 'whole_words', 'case_insensitive'}
    if (not required <= set(gate) or set(gate) - required - {'review_only'}
            or gate['severity'] not in ('warning', 'error')
            or type(gate['blocking']) is not bool
            or type(gate['whole_words']) is not bool
            or type(gate['case_insensitive']) is not bool
            or ('review_only' in gate and type(gate['review_only']) is not bool)
            or (gate.get('review_only', False) and gate['blocking'])
            or not isinstance(gate['terms'], list) or not gate['terms']
            or any(not isinstance(term, str) or _rust_blank(term) for term in gate['terms'])):
        raise VerificationError('invalid resolved forbidden terms gate')
    for term in gate['terms']:
        text(term, empty=False)


def validate_inline_list_gate(gate):
    """Validate portable serialized list-review parameters without evaluating prose."""
    if gate.get('kind') != 'inline_triple_candidates':
        return
    required = {'kind', 'id', 'severity', 'blocking', 'conjunction', 'delimiters'}
    optional = {'min_items', 'item_separator', 'abbreviations'}
    if (not required <= set(gate) or set(gate) - required - optional
            or gate['severity'] not in ('warning', 'error')
            or type(gate['blocking']) is not bool):
        raise VerificationError('invalid resolved inline list gate')
    conjunction, delimiters = gate['conjunction'], gate['delimiters']
    text(conjunction, empty=False)
    text(delimiters, empty=False)
    if (len(conjunction.encode('utf-8')) > 32
            or any(ord(char) < 128 and not char.isalpha() for char in conjunction)):
        raise VerificationError('invalid inline list conjunction')
    if 'min_items' in gate and (type(gate['min_items']) is not int or not 3 <= gate['min_items'] <= 8):
        raise VerificationError('invalid inline list minimum')
    if 'item_separator' in gate:
        separator = gate['item_separator']
        text(separator, empty=False)
        if (len(separator) != 1 or separator in delimiters
                or separator.isalnum() or _rust_blank(separator)):
            raise VerificationError('invalid inline list separator')
    if 'abbreviations' in gate:
        abbreviations = gate['abbreviations']
        if not isinstance(abbreviations, list) or not abbreviations:
            raise VerificationError('invalid inline list abbreviations')
        for abbreviation in abbreviations:
            text(abbreviation)


def validate_opening_window_list_exclusion(gate):
    if (gate.get('kind') == 'sentence_opening_window'
            and 'exclude_list_paragraphs' in gate
            and type(gate['exclude_list_paragraphs']) is not bool):
        raise VerificationError('invalid opening-window list exclusion')


def validate_similar_sentence_lengths_gate(gate):
    """Validate resolved rhythm parameters; this does not re-evaluate prose."""
    if gate.get('kind') != 'similar_sentence_lengths':
        return
    required = {'kind', 'id', 'severity', 'blocking', 'run_length', 'tolerance_words', 'delimiters'}
    optional = {'min_difference_percent', 'range_min_words', 'range_max_words',
                'allow_arabic_word_boundaries', 'allow_greek_cyrillic_word_boundaries', 'abbreviations', 'exclude_list_paragraphs'}
    if (not required <= set(gate) or set(gate) - required - optional
            or gate['severity'] not in ('warning', 'error')
            or type(gate['blocking']) is not bool):
        raise VerificationError('invalid resolved sentence rhythm gate')
    run, tolerance = gate['run_length'], gate['tolerance_words']
    if (type(run) is not int or not 2 <= run <= 64
            or type(tolerance) is not int or not 0 <= tolerance <= (1 << 64) - 1):
        raise VerificationError('invalid sentence rhythm bounds')
    text(gate['delimiters'], empty=False)
    if 'allow_arabic_word_boundaries' in gate and type(gate['allow_arabic_word_boundaries']) is not bool:
        raise VerificationError('invalid sentence rhythm boundary option')
    if 'allow_greek_cyrillic_word_boundaries' in gate and type(gate['allow_greek_cyrillic_word_boundaries']) is not bool:
        raise VerificationError('invalid sentence rhythm boundary option')
    if 'exclude_list_paragraphs' in gate and type(gate['exclude_list_paragraphs']) is not bool:
        raise VerificationError('invalid sentence rhythm list exclusion')
    if 'min_difference_percent' in gate:
        percent = gate['min_difference_percent']
        if (type(percent) is not int or not 1 <= percent <= 100
                or run != 2 or tolerance != 0):
            raise VerificationError('invalid sentence rhythm percentage')
    has_min, has_max = 'range_min_words' in gate, 'range_max_words' in gate
    if has_min or has_max:
        if not has_min or not has_max:
            raise VerificationError('incomplete sentence rhythm range')
        lower, upper = gate['range_min_words'], gate['range_max_words']
        if (type(lower) is not int or type(upper) is not int or not 1 <= lower <= upper <= 1000
                or run != 2 or tolerance != 0 or 'min_difference_percent' in gate):
            raise VerificationError('invalid sentence rhythm range')
    if 'abbreviations' in gate:
        abbreviations = gate['abbreviations']
        if not isinstance(abbreviations, list) or not abbreviations:
            raise VerificationError('invalid sentence rhythm abbreviations')
        seen = set()
        for abbreviation in abbreviations:
            text(abbreviation, empty=False)
            word = abbreviation[:-1]
            if (not abbreviation.endswith('.') or not word or any(not part for part in word.split('.'))
                    or any(ch.isspace() and ch not in '\x1c\x1d\x1e\x1f' for ch in word)
                    or ('.' in word and (len(abbreviation.encode('utf-8')) > 128 or word.count('.') >= 16))
                    or abbreviation in seen):
                raise VerificationError('invalid sentence rhythm abbreviation')
            seen.add(abbreviation)


def validate_paragraph_length_gate(gate):
    """Validate exact resolved fields and producer bounds before checking outcomes."""
    kind = gate.get('kind')
    fields = {'paragraph_length': 'max_words', 'paragraph_character_length': 'max_chars'}
    if not isinstance(kind, str) or kind not in fields:
        return
    field = fields[kind]
    if (set(gate) != {'kind', 'id', 'severity', 'blocking', field}
            or gate['severity'] not in ('warning', 'error')):
        raise VerificationError('invalid resolved paragraph length gate shape')
    limit = gate[field]
    if type(limit) is not int or not 1 <= limit <= (1 << 64) - 1:
        raise VerificationError('invalid paragraph length limit')


# Bounds mirror the currently supported Aexeo collection evaluator; the
# independent comparator also caps aggregate work across distinct gates.
_COLLECTION_MAX_KEYS = 10_000
_COLLECTION_MAX_KEY_BYTES = 4 * 1024 * 1024
_COLLECTION_MAX_VALUE_BYTES = 16 * 1024
_COLLECTION_MAX_COMPARISON_ITEMS = 1_000_000


def _rust_blank(value):
    # Python additionally treats ASCII file/group/record/unit separators as
    # whitespace; Rust's str::trim does not.
    return not value or all(ch.isspace() and ch not in '\x1c\x1d\x1e\x1f' for ch in value)


def plain_text_word_count(source):
    """Match Rust split_whitespace for an unchanged plain-text projection."""
    count = 0
    in_word = False
    for char in source:
        if _rust_blank(char):
            in_word = False
        elif not in_word:
            count += 1
            in_word = True
    return count


def plain_text_paragraph_count(source):
    """Count LF-separated blocks with the producer's Rust whitespace rules."""
    count = 0
    inside = False
    cursor = 0
    while cursor < len(source):
        end = source.find('\n', cursor)
        if end < 0:
            end = len(source)
        blank = _rust_blank(source[cursor:end].rstrip('\r'))
        if not blank and not inside:
            count += 1
            if count > 100_000:
                raise VerificationError('plain-text paragraph count exceeds evaluator limit')
        inside = not blank
        cursor = end + 1
    return count


def verify_plain_count_statuses(policy, verdict, after, counts, kind):
    """Compare checked plain-text counts without inferring rich-text content."""
    checks = {check['id']: check for check in verdict['checks']}
    for gate in policy['gates']:
        if gate['kind'] != kind:
            continue
        ignore_whitespace = gate.get('ignore_whitespace', False)
        for item in after:
            if item['media_type'] != 'text/plain':
                continue
            entity = item['entity_id']
            check = checks[f'gate:{len(entity.encode("utf-8"))}:{entity}:{gate["id"]}']
            if check['status'] not in ('passed', 'failed'):
                continue
            key = (entity, ignore_whitespace)
            if key not in counts:
                source = item['source']
                if kind == 'word_count':
                    counts[key] = plain_text_word_count(source)
                elif kind == 'paragraph_count':
                    counts[key] = plain_text_paragraph_count(source)
                elif ignore_whitespace:
                    counts[key] = sum(not _rust_blank(char) for char in source)
                else:
                    counts[key] = len(source)
            count = counts[key]
            failed = ((gate.get('min') is not None and count < gate['min']) or
                      (gate.get('max') is not None and count > gate['max']))
            if check['status'] != ('failed' if failed else 'passed'):
                raise VerificationError(f'plain-text {kind.replace("_", " ")} status differs from source')


def verify_plain_word_count_statuses(policy, verdict, after, counts):
    verify_plain_count_statuses(policy, verdict, after, counts, 'word_count')


def verify_plain_character_count_statuses(policy, verdict, after, counts):
    verify_plain_count_statuses(policy, verdict, after, counts, 'character_count')


def verify_plain_paragraph_count_statuses(policy, verdict, after, counts):
    verify_plain_count_statuses(policy, verdict, after, counts, 'paragraph_count')


def verify_plain_punctuation_statuses(policy, verdict, after, counts):
    """Recompute checked paragraph punctuation on unchanged plain text only."""
    checks = {check['id']: check for check in verdict['checks']}
    for gate in policy['gates']:
        if gate['kind'] != 'repeated_punctuation':
            continue
        for item in after:
            if item['media_type'] != 'text/plain':
                continue
            entity = item['entity_id']
            check = checks[f'gate:{len(entity.encode("utf-8"))}:{entity}:{gate["id"]}']
            if check['status'] not in ('passed', 'failed'):
                continue
            key = (entity, gate['mark'])
            if key not in counts:
                source = item['source']
                source_bytes = len(source.encode('utf-8'))
                if source_bytes > 16 * 1024 * 1024:
                    raise VerificationError('punctuation source exceeds conservative comparison limit')
                counts['_work'] = counts.get('_work', 0) + source_bytes
                if counts['_work'] > _PUNCTUATION_MAX_WORK_BYTES:
                    raise VerificationError('punctuation comparison work limit exceeded')
                highest = current = cursor = paragraphs = 0
                in_paragraph = False
                while cursor < len(source):
                    end = source.find('\n', cursor)
                    if end < 0:
                        end = len(source)
                    line = source[cursor:end].rstrip('\r')
                    if _rust_blank(line):
                        highest = max(highest, current)
                        current = 0
                        in_paragraph = False
                    else:
                        if not in_paragraph:
                            paragraphs += 1
                            if paragraphs > 100_000:
                                raise VerificationError('punctuation paragraph limit exceeded')
                            in_paragraph = True
                        current += line.count(gate['mark'])
                    cursor = end + 1
                counts[key] = max(highest, current)
            expected = 'failed' if counts[key] > gate['max_per_paragraph'] else 'passed'
            if check['status'] != expected:
                raise VerificationError('plain-text repeated punctuation status differs from source')


def validate_duplicate_paragraph_gate(gate):
    if gate.get('kind') != 'duplicate_paragraphs':
        return
    if (set(gate) != {'kind', 'id', 'severity', 'blocking', 'max_occurrences',
                      'min_chars', 'case_insensitive'}
            or gate['severity'] not in ('warning', 'error')
            or type(gate['case_insensitive']) is not bool
            or any(type(gate[key]) is not int or not 1 <= gate[key] <= (1 << 64) - 1
                   for key in ('max_occurrences', 'min_chars'))):
        raise VerificationError('invalid resolved duplicate paragraphs gate')


def verify_plain_duplicate_paragraph_statuses(policy, verdict, after, cache):
    # Independently compare bounded, unchanged plain-text paragraph outcomes.
    checks = {check['id']: check for check in verdict['checks']}
    for gate in policy['gates']:
        if gate['kind'] != 'duplicate_paragraphs':
            continue
        validate_duplicate_paragraph_gate(gate)
        for item in after:
            if item['media_type'] != 'text/plain':
                continue
            entity = item['entity_id']
            check = checks[f'gate:{len(entity.encode("utf-8"))}:{entity}:{gate["id"]}']
            if check['status'] not in ('passed', 'failed'):
                continue
            key = (entity, gate['min_chars'], gate['case_insensitive'])
            if key not in cache:
                source = item['source']
                size = len(source.encode('utf-8'))
                if size > 16 * 1024 * 1024:
                    raise VerificationError('duplicate paragraph source exceeds comparison limit')
                cache['_work'] = cache.get('_work', 0) + size
                if cache['_work'] > 64 * 1024 * 1024:
                    raise VerificationError('duplicate paragraph comparison work limit exceeded')
                counts = {}
                key_bytes = 0
                paragraphs = 0
                highest = 0
                cursor = 0
                start = None
                block_end = 0
                while cursor < len(source):
                    end = source.find('\n', cursor)
                    if end < 0:
                        end = len(source)
                    content_end = end
                    while content_end > cursor and source[content_end - 1] == '\r':
                        content_end -= 1
                    if _rust_blank(source[cursor:content_end]):
                        if start is not None:
                            # Include the last paragraph before the separator.
                            block = source[start:block_end]
                            start = None
                        else:
                            block = None
                    else:
                        if start is None:
                            start = cursor
                        block_end = content_end
                        block = None
                    cursor = end + 1
                    if cursor >= len(source) and start is not None:
                        block = source[start:block_end]
                        start = None
                    if block is None:
                        continue
                    paragraphs += 1
                    if paragraphs > 100_000 or len(block.encode('utf-8')) > 16 * 1024:
                        raise VerificationError('duplicate paragraph evaluator limit exceeded')
                    words, current = [], []
                    for char in block:
                        if char.isspace() and char not in '\x1c\x1d\x1e\x1f':
                            if current:
                                words.append(''.join(current))
                                current = []
                        else:
                            current.append(char)
                    if current:
                        words.append(''.join(current))
                    normalized = ' '.join(words)
                    if len(normalized) < gate['min_chars']:
                        continue
                    if gate['case_insensitive']:
                        # Python and Rust can use different Unicode case tables.
                        if not normalized.isascii():
                            raise VerificationError('non-ASCII case-insensitive paragraphs are not independently supported')
                        normalized = normalized.lower()
                    length = len(normalized.encode('utf-8'))
                    if length > 16 * 1024:
                        raise VerificationError('duplicate paragraph evaluator limit exceeded')
                    if normalized not in counts:
                        key_bytes += length
                        if len(counts) >= 10_000 or key_bytes > 4 * 1024 * 1024:
                            raise VerificationError('duplicate paragraph evaluator limit exceeded')
                    counts[normalized] = counts.get(normalized, 0) + 1
                    highest = max(highest, counts[normalized])
                cache[key] = highest
            expected = 'failed' if cache[key] > gate['max_occurrences'] else 'passed'
            if check['status'] != expected:
                raise VerificationError('plain-text duplicate paragraphs status differs from source')


def _calendar_day(value):
    """Ordinal for Rust's four-digit proleptic Gregorian dates, including year zero."""
    if not isinstance(value, str) or re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', value) is None:
        return None
    year, month, day = map(int, value.split('-'))
    leap = year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)
    lengths = (31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
    if not 1 <= month <= 12 or not 1 <= day <= lengths[month - 1]:
        return None
    return 365 * year + (year + 3) // 4 - (year + 99) // 100 + (year + 399) // 400 + sum(lengths[:month - 1]) + day


def verify_metadata_statuses(policy, verdict, change):
    """Compare checked metadata gates to the independently bound change."""
    checks = {check['id']: check for check in verdict['checks']}
    for gate in policy['gates']:
        if gate['kind'] not in ('required_metadata', 'metadata_length', 'metadata_age'):
            continue
        if gate['kind'] == 'required_metadata':
            fields = gate.get('fields')
            if (set(gate) != {'kind', 'id', 'severity', 'blocking', 'fields'}
                    or gate['severity'] not in ('warning', 'error') or not isinstance(fields, list)
                    or not fields or any(not isinstance(field, str) or _rust_blank(field) for field in fields)):
                raise VerificationError('invalid required metadata fields')
        if gate['kind'] == 'metadata_age':
            if (set(gate) != {'kind', 'id', 'severity', 'blocking', 'field', 'as_of', 'max_days'}
                    or gate['severity'] not in ('warning', 'error')
                    or not isinstance(gate['field'], str) or _rust_blank(gate['field'])
                    or _calendar_day(gate['as_of']) is None
                    or type(gate['max_days']) is not int or not 0 <= gate['max_days'] <= MAX_U64):
                raise VerificationError('invalid metadata age gate')
        for entry in change['entries']:
            if entry.get('after') is None:
                continue
            entity = entry['entity_id']
            check = checks[f'gate:{len(entity.encode("utf-8"))}:{entity}:{gate["id"]}']
            if check['status'] == 'not_checked':
                continue
            metadata = entry.get('metadata')
            if not isinstance(metadata, dict) or any(not isinstance(k, str) or not isinstance(v, str) for k, v in metadata.items()):
                raise VerificationError('candidate evaluator cannot inspect unavailable metadata')
            if gate['kind'] == 'required_metadata':
                failed = any(field not in metadata or _rust_blank(metadata[field]) for field in fields)
            elif gate['kind'] == 'metadata_age':
                date = _calendar_day(metadata.get(gate['field']))
                reference = _calendar_day(gate['as_of'])
                if date is None or date > reference:
                    raise VerificationError('candidate evaluator cannot inspect metadata date')
                failed = reference - date > gate['max_days']
            else:
                value = metadata.get(gate['field'])
                if value is None:
                    raise VerificationError('candidate evaluator cannot inspect absent metadata field')
                count = len(value)
                failed = ((gate['min'] is not None and count < gate['min']) or
                          (gate['max'] is not None and count > gate['max']))
            if check['status'] != ('failed' if failed else 'passed'):
                raise VerificationError('metadata status differs from bound input')


def verify_final_newline_statuses(policy, verdict, after):
    """Check source-backed statuses without interpreting projected content."""
    checks = {check['id']: check for check in verdict['checks']}
    for gate in policy['gates']:
        if gate['kind'] != 'final_newline':
            continue
        for item in after:
            if item['media_type'] not in ('text/plain', 'text/markdown', 'text/html'):
                continue
            entity = item['entity_id']
            check = checks[f'gate:{len(entity.encode("utf-8"))}:{entity}:{gate["id"]}']
            if check['status'] not in ('passed', 'failed'):
                continue
            source = item['source']
            expected = 'passed' if not source or source.endswith('\n') else 'failed'
            if check['status'] != expected:
                raise VerificationError('final newline status differs from source')


def collection_uniqueness_status(projection, field, group):
    """Recompute the observable status, without asserting snapshot completeness."""
    if not projection['complete']:
        return 'not_checked'
    seen, key_bytes, duplicate = set(), 0, False
    for item in projection['items']:
        metadata = item.get('metadata') or {}
        value = metadata.get(field)
        category = metadata.get(group) if group is not None else None
        if not isinstance(value, str) or _rust_blank(value):
            return 'not_checked'
        if group is not None and (not isinstance(category, str) or _rust_blank(category)):
            return 'not_checked'
        value_size = len(value.encode('utf-8'))
        category_size = len(category.encode('utf-8')) if category is not None else 0
        if value_size > _COLLECTION_MAX_VALUE_BYTES or category_size > _COLLECTION_MAX_VALUE_BYTES:
            return 'not_checked'
        key = (category, value)
        if key in seen:
            duplicate = True
        else:
            key_bytes += value_size + category_size
            if len(seen) >= _COLLECTION_MAX_KEYS or key_bytes > _COLLECTION_MAX_KEY_BYTES:
                return 'not_checked'
            seen.add(key)
    return 'failed' if duplicate else 'passed'


def validate_host_native_observations(projection):
    """Validate bounded native annotations without treating them as host provenance."""
    literal = projection.get('literal_text')
    if literal is not None:
        text(literal)
    links = projection.get('link_destinations')
    if links is not None:
        if not isinstance(links, list) or len(links) > 100_000:
            raise VerificationError('invalid host links')
        for link in links:
            text(link)
    lists = projection.get('lists')
    if lists is not None:
        if not isinstance(lists, list) or len(lists) > 100_000:
            raise VerificationError('invalid host lists')
        for item in lists:
            if (not isinstance(item, dict) or set(item) != {'item_count', 'depth'}
                    or any(type(item[k]) is not int or not 0 <= item[k] <= (1 << 64) - 1
                           for k in ('item_count', 'depth'))):
                raise VerificationError('invalid host list')
    native = projection.get('native_source_map')
    if native is None:
        return
    if (not isinstance(native, dict) or not {'spans'} <= set(native)
            or set(native) - {'spans', 'heading_paths', 'link_paths', 'list_paths'}):
        raise VerificationError('invalid native source map')
    def valid_path(path):
        if not isinstance(path, list) or not 1 <= len(path) <= 32:
            return False
        for part in path:
            if isinstance(part, str):
                if not 1 <= len(text(part)) <= 256:
                    return False
            elif type(part) is not int or not 0 <= part <= 9_007_199_254_740_991:
                return False
        return True
    for key, observations in (('heading_paths', projection.get('headings')),
                              ('link_paths', links), ('list_paths', lists)):
        paths = native.get(key)
        if paths is not None and (not isinstance(paths, list) or not isinstance(observations, list)
                                  or len(paths) != len(observations) or len(paths) > 100_000
                                  or any(path is not None and not valid_path(path) for path in paths)):
            raise VerificationError('invalid native structure paths')
    spans = native['spans']
    if not isinstance(spans, list) or len(spans) > 100_000:
        raise VerificationError('invalid native spans')
    projected = text(projection['text'])
    previous_end = 0
    for span in spans:
        if (not isinstance(span, dict) or not {'start', 'end', 'path'} <= set(span)
                or set(span) - {'start', 'end', 'path', 'utf16_start'}
                or type(span['start']) is not int or type(span['end']) is not int
                or span['start'] < previous_end or span['end'] <= span['start']
                or span['end'] > len(projected) or not valid_path(span['path'])):
            raise VerificationError('invalid native span')
        offset = span.get('utf16_start', 0)
        if type(offset) is not int or not 0 <= offset <= 9_007_199_254_740_991:
            raise VerificationError('invalid native UTF-16 offset')
        try:
            projected[previous_end:span['start']].decode('utf-8')
            fragment = projected[span['start']:span['end']].decode('utf-8')
        except UnicodeDecodeError as exc:
            raise VerificationError('invalid native span range') from exc
        if offset + len(fragment.encode('utf-16-le')) // 2 > 9_007_199_254_740_991:
            raise VerificationError('invalid native UTF-16 offset')
        previous_end = span['end']


def verify_host_candidate_projection(policy, verdict, after):
    """Recompute a deliberately narrow host profile; reject all other observations."""
    media = 'application/vnd.aexeo.content-adapter+json'
    host = [item for item in after if item['media_type'] == media]
    if not host:
        return False
    if (not isinstance(policy, dict) or not isinstance(policy.get('gates'), list)
            or any(not isinstance(gate, dict) or gate.get('kind') not in {'word_count', 'character_count', 'paragraph_count', 'paragraph_length', 'paragraph_character_length', 'required_headings', 'heading_length', 'heading_hierarchy', 'duplicate_headings'}
                   for gate in policy['gates'])):
        raise VerificationError('host adapter portable verification does not support this gate')
    checks = {check['id']: check for check in verdict['checks']}
    plain = []
    word_counts = {}
    paragraph_counts = {}
    needs_paragraph_words = any(gate['kind'] == 'paragraph_length' for gate in policy['gates'])
    needs_paragraph_chars = any(gate['kind'] == 'paragraph_character_length' for gate in policy['gates'])
    for item in host:
        projection = parse(item['source'].encode('utf-8'))
        if (not isinstance(projection, dict) or not {'schema', 'text'} <= set(projection) or not set(projection) <= {'schema', 'text', 'block_ends', 'headings', 'heading_levels', 'paragraphs', 'metadata', 'observed_metadata_fields', 'literal_text', 'link_destinations', 'lists', 'native_source_map'}
                or projection['schema'] != 'aexeo.content-adapter/v1'
                or not isinstance(projection['text'], str)):
            raise VerificationError('unsupported portable host projection')
        text(projection['text'])
        validate_host_native_observations(projection)
        metadata = projection.get('metadata')
        if metadata is not None:
            if (not isinstance(metadata, dict) or len(metadata) > 100_000
                    or any(not isinstance(key, str) or not isinstance(value, str)
                           for key, value in metadata.items())):
                raise VerificationError('invalid host metadata')
            for key, value in metadata.items():
                text(key)
                text(value)
        observed = projection.get('observed_metadata_fields')
        if observed is not None:
            if (metadata is None or not isinstance(observed, list) or len(observed) > 100_000
                    or any(not isinstance(field, str) or _rust_blank(field) for field in observed)
                    or len(set(observed)) != len(observed) or not set(metadata) <= set(observed)):
                raise VerificationError('invalid host metadata coverage')
            for field in observed:
                text(field)
        paragraphs = projection.get('paragraphs')
        longest_words = longest_chars = 0
        if 'paragraphs' in projection:
            if not isinstance(paragraphs, list) or len(paragraphs) > 100_000:
                raise VerificationError('invalid host paragraphs')
            source_bytes = projection['text'].encode('utf-8')
            previous_end = 0
            for paragraph in paragraphs:
                if (not isinstance(paragraph, dict) or not {'start', 'end'} <= set(paragraph)
                        or set(paragraph) - {'start', 'end', 'list_item'}
                        or type(paragraph['start']) is not int or type(paragraph['end']) is not int
                        or paragraph['start'] < previous_end or paragraph['end'] <= paragraph['start']
                        or paragraph['end'] > len(source_bytes)
                        or ('list_item' in paragraph and paragraph['list_item'] is not None
                            and type(paragraph['list_item']) is not bool)):
                    raise VerificationError('invalid host paragraph range')
                try:
                    source_bytes[previous_end:paragraph['start']].decode('utf-8')
                    value = source_bytes[paragraph['start']:paragraph['end']].decode('utf-8')
                except UnicodeDecodeError as exc:
                    raise VerificationError('invalid host paragraph range') from exc
                if needs_paragraph_words:
                    longest_words = max(longest_words, plain_text_word_count(value))
                if needs_paragraph_chars:
                    longest_chars = max(longest_chars, len(value))
                previous_end = paragraph['end']
            paragraph_counts[(item['entity_id'], False)] = len(paragraphs)
        for gate in policy['gates']:
            kind = gate['kind']
            if kind not in {'paragraph_count', 'paragraph_length', 'paragraph_character_length'}:
                continue
            check_id = f'gate:{len(item["entity_id"].encode("utf-8"))}:{item["entity_id"]}:{gate["id"]}'
            check = checks.get(check_id)
            if check is None:
                raise VerificationError('resolved policy check is missing')
            if check['status'] == 'not_checked':
                continue
            if paragraphs is None:
                raise VerificationError('host paragraphs unavailable')
            if kind == 'paragraph_count':
                continue
            value, limit = ((longest_words, gate['max_words']) if kind == 'paragraph_length'
                            else (longest_chars, gate['max_chars']))
            if check['status'] != ('failed' if value > limit else 'passed'):
                raise VerificationError('host paragraph length status differs from observations')
        headings = projection.get('headings')
        if 'headings' in projection:
            if (not isinstance(headings, list) or len(headings) > 100_000
                    or any(not isinstance(heading, str) for heading in headings)):
                raise VerificationError('invalid host headings')
            for heading in headings:
                text(heading)
        heading_set = None if headings is None else set(headings)
        levels = projection.get('heading_levels')
        if 'heading_levels' in projection:
            if (not isinstance(levels, list) or headings is None or len(levels) != len(headings)
                    or any(type(level) is not int or not 1 <= level <= 6 for level in levels)):
                raise VerificationError('invalid host heading levels')
        for gate in policy['gates']:
            if gate['kind'] not in {'required_headings', 'heading_length', 'heading_hierarchy', 'duplicate_headings'}:
                continue
            entity = item['entity_id']
            check_id = f'gate:{len(entity.encode("utf-8"))}:{entity}:{gate["id"]}'
            check = checks.get(check_id)
            if check is None:
                raise VerificationError('resolved policy check is missing')
            if check['status'] == 'not_checked':
                continue
            if headings is None:
                raise VerificationError('host headings unavailable')
            if gate['kind'] == 'required_headings':
                required = gate.get('headings')
                if not isinstance(required, list) or any(not isinstance(heading, str) for heading in required):
                    raise VerificationError('invalid required headings')
                failed = any(heading not in heading_set for heading in required)
            elif gate['kind'] == 'heading_length':
                maximum = gate.get('max_chars')
                if type(maximum) is not int or maximum < 0:
                    raise VerificationError('invalid heading length')
                def trimmed_length(heading):
                    start, end = 0, len(heading)
                    while start < end and _rust_blank(heading[start]):
                        start += 1
                    while end > start and _rust_blank(heading[end - 1]):
                        end -= 1
                    return end - start
                failed = any(trimmed_length(heading) > maximum for heading in headings)
            elif gate['kind'] == 'duplicate_headings':
                if type(gate.get('case_sensitive')) is not bool:
                    raise VerificationError('invalid duplicate headings case policy')
                seen = set()
                failed = False
                for heading in headings:
                    start, end = 0, len(heading)
                    while start < end and _rust_blank(heading[start]):
                        start += 1
                    while end > start and _rust_blank(heading[end - 1]):
                        end -= 1
                    value = heading[start:end]
                    if not value:
                        continue
                    if not gate['case_sensitive']:
                        if not value.isascii():
                            raise VerificationError('non-ASCII case-insensitive headings are not independently supported')
                        value = value.lower()
                    if value in seen:
                        failed = True
                        break
                    seen.add(value)
            else:
                initial = gate.get('initial_level')
                if initial is not None and (type(initial) is not int or not 1 <= initial <= 6):
                    raise VerificationError('invalid initial heading level')
                if levels is None:
                    raise VerificationError('host heading levels unavailable')
                previous = initial
                failed = False
                for level in levels:
                    if previous is not None and level > previous + 1:
                        failed = True
                        break
                    previous = level
            if check['status'] != ('failed' if failed else 'passed'):
                raise VerificationError('host heading status differs from observations')
        source = projection['text'].encode('utf-8')
        ends = projection.get('block_ends', [])
        if not isinstance(ends, list) or len(ends) > 100_000:
            raise VerificationError('invalid block boundaries')
        start = 0
        count = 0
        for index, end in enumerate(ends):
            if type(end) is not int or end < 0 or end > len(source) or (index and end <= start):
                raise VerificationError('invalid block boundaries')
            try:
                count += plain_text_word_count(source[start:end].decode('utf-8'))
            except UnicodeDecodeError as exc:
                raise VerificationError('invalid block boundaries') from exc
            start = end
        try:
            count += plain_text_word_count(source[start:].decode('utf-8'))
        except UnicodeDecodeError as exc:
            raise VerificationError('invalid block boundaries') from exc
        word_counts[(item['entity_id'], False)] = count
        if any((finding.get('entity_id') is None or finding.get('entity_id') == item['entity_id'])
               and finding.get('location') is not None
               for finding in verdict.get('findings', [])):
            raise VerificationError('host finding cannot claim a source position')
        plain.append(dict(item, media_type='text/plain', source=projection['text']))
    verify_plain_word_count_statuses(policy, verdict, plain, word_counts)
    verify_plain_character_count_statuses(policy, verdict, plain, {})
    verify_plain_paragraph_count_statuses(policy, verdict, plain, paragraph_counts)
    return True


def require_policy_coverage(policy, change, has_collection, verdict, has_link_observations=False, sources=None, plain_text_paragraphs=False, collection_projection=None, host_projection_verified=False):
    """Reject a verdict omitting a configured gate instance or its blocking flag."""
    if (not isinstance(policy, dict) or set(policy) != {'version', 'name', 'gates'}
            or type(policy['version']) is not int or policy['version'] != 1
            or not isinstance(policy['gates'], list) or not policy['gates']):
        raise VerificationError('unsupported resolved policy shape')
    text(policy['name'], empty=False)
    checks = {check['id']: check for check in verdict['checks']}
    entries = [entry['entity_id'] for entry in change['entries']
               if entry.get('after') is not None]
    item_media = {entry['entity_id']: entry['media_type'] for entry in change['entries']
                  if entry.get('after') is not None}
    item_metadata = {entry['entity_id']: entry.get('metadata') for entry in change['entries']
                     if entry.get('after') is not None}
    ids = set()
    expected_count = 0
    for gate in policy['gates']:
        if not isinstance(gate, dict):
            raise VerificationError('invalid resolved gate')
        gate_id, kind, blocking = gate.get('id'), gate.get('kind'), gate.get('blocking')
        text(gate_id, empty=False)
        if (gate_id in ids or type(blocking) is not bool or not isinstance(kind, str)
                or kind not in _ITEM_GATE_KINDS | {'unique_collection_metadata'}):
            raise VerificationError('unsupported resolved gate')
        validate_count_gate(gate)
        validate_heading_gate(gate)
        validate_paragraph_length_gate(gate)
        validate_forbidden_terms_gate(gate)
        validate_inline_list_gate(gate)
        validate_similar_sentence_lengths_gate(gate)
        validate_opening_window_list_exclusion(gate)
        validate_duplicate_paragraph_gate(gate)
        if kind == 'unique_collection_metadata':
            required = {'kind', 'id', 'severity', 'blocking', 'field'}
            if (not required <= set(gate) or set(gate) - required - {'group_by'}
                    or gate['severity'] not in ('warning', 'error')
                    or not isinstance(gate['field'], str) or _rust_blank(gate['field'])
                    or ('group_by' in gate and
                        (not isinstance(gate['group_by'], str) or _rust_blank(gate['group_by'])))):
                raise VerificationError('invalid resolved collection metadata gate')
        if kind == 'repeated_punctuation':
            if (set(gate) != {'kind', 'id', 'severity', 'blocking', 'mark', 'max_per_paragraph'}
                    or gate['severity'] not in ('warning', 'error')
                    or not isinstance(gate['mark'], str) or len(gate['mark']) != 1
                    or 0xD800 <= ord(gate['mark']) <= 0xDFFF
                    or gate['mark'].isalnum() or gate['mark'].isspace()
                    or ord(gate['mark']) < 0x20 or 0x7F <= ord(gate['mark']) <= 0x9F
                    or type(gate['max_per_paragraph']) is not int
                    or not 0 <= gate['max_per_paragraph'] <= (1 << 64) - 1):
                raise VerificationError('invalid resolved repeated punctuation gate')
        if kind == 'final_newline' and (set(gate) != {'kind', 'id', 'severity', 'blocking'}
                                        or gate['severity'] not in ('warning', 'error')):
            raise VerificationError('invalid resolved final newline gate')
        ids.add(gate_id)
        collection_gate = kind == 'unique_collection_metadata' and has_collection
        expected_count += 1 if collection_gate else len(entries)
        # Bound work before forming a Cartesian product of untrusted inputs.
        if expected_count > len(checks):
            raise VerificationError('resolved policy check is missing')
    if expected_count != len(checks):
        raise VerificationError('unexpected check outside resolved policy')
    needs_items = any(not (gate['kind'] == 'unique_collection_metadata' and has_collection)
                      for gate in policy['gates'])
    if needs_items and any(entry.get('after') is not None and entry['media_type'] not in
                           ({'text/plain', 'text/markdown', 'text/html'} | ({'application/vnd.aexeo.content-adapter+json'} if host_projection_verified else set())) for entry in change['entries']):
        raise VerificationError('item media type is not supported by this evaluator')
    collection_cache = {}
    collection_work = 0
    for gate in policy['gates']:
        gate_id, kind, blocking = gate['id'], gate['kind'], gate['blocking']
        if kind == 'unique_collection_metadata' and has_collection:
            expected = [(f'collection:0::{gate_id}', None)]
        else:
            expected = ((f'gate:{len(entity.encode("utf-8"))}:{entity}:{gate_id}', entity) for entity in entries)
        for check_id, entity in expected:
            check = checks.get(check_id)
            if check is None or check['blocking'] is not blocking:
                raise VerificationError('resolved policy check is missing or has inconsistent blocking')
            if kind == 'unique_collection_metadata' and not has_collection and check.get('status') != 'not_checked':
                raise VerificationError('candidate evaluator cannot execute collection gate without a collection')
            if kind == 'unique_collection_metadata' and collection_projection is not None:
                field, group = gate.get('field'), gate.get('group_by')
                status = check.get('status')
                if status != 'not_checked':
                    cache_key = (field, group)
                    if cache_key not in collection_cache:
                        collection_work += len(collection_projection['items'])
                        if collection_work > _COLLECTION_MAX_COMPARISON_ITEMS:
                            raise VerificationError('collection comparison work limit exceeded')
                        collection_cache[cache_key] = collection_uniqueness_status(
                            collection_projection, field, group)
                    actual = collection_cache[cache_key]
                    if actual == 'not_checked':
                        raise VerificationError('collection gate cannot assess incomplete observations')
                    if status in ('passed', 'failed') and status != actual:
                        raise VerificationError('collection uniqueness status differs from observations')
            if kind in {'custom', 'site_group', 'site_audit'} and check.get('status') != 'not_checked':
                raise VerificationError('candidate evaluator cannot execute site or custom gates')
            if (kind == 'literal_markdown_links' and item_media.get(entity) != 'text/html'
                    and check.get('status') != 'not_checked'):
                raise VerificationError('candidate evaluator cannot inspect literal Markdown links in this media type')
            if (kind == 'editorial_section_symmetry'
                    and item_media.get(entity) == 'application/vnd.aexeo.content-adapter+json'
                    and check.get('status') != 'not_checked'):
                raise VerificationError('candidate evaluator cannot inspect positioned headings in the portable projection')
            if (item_media.get(entity) == 'text/plain'
                    and (kind in {'list_item_count', 'link_count', 'link_destinations',
                                 'required_headings', 'heading_length', 'heading_hierarchy',
                                 'duplicate_headings', 'prose_sentence_length_variance',
                                 'editorial_section_symmetry'}
                    or (kind in ('similar_sentence_lengths', 'sentence_opening_window') and gate.get('exclude_list_paragraphs') is True))
                    and check.get('status') != 'not_checked'):
                raise VerificationError('candidate evaluator cannot inspect structure in plain text')
            paragraph_gate = (kind in {'paragraph_count', 'paragraph_length', 'paragraph_character_length',
                                       'repeated_paragraph_openings', 'repeated_sentence_openings',
                                       'sentence_opening_window', 'sentence_opening_terms', 'repeated_punctuation',
                                       'trailing_ing_clause', 'similar_sentence_lengths', 'sentence_length_variance',
                                       'inline_triple_candidates', 'duplicate_paragraphs',
                                       'editorial_phrase_window', 'editorial_citation_artifacts'}
                              or (kind in {'sentence_length', 'sentence_character_length'}
                                  and gate.get('paragraphs_only') is True))
            if (paragraph_gate and item_media.get(entity) == 'text/plain'
                    and not plain_text_paragraphs and check.get('status') != 'not_checked'):
                raise VerificationError('candidate evaluator cannot inspect unavailable paragraphs')
            if (kind in {'required_metadata', 'metadata_length', 'metadata_age'}
                    and item_metadata.get(entity) is None and check.get('status') != 'not_checked'):
                raise VerificationError('candidate evaluator cannot inspect unavailable metadata')
            if kind in {'editorial_pacing', 'evidence_anchors', 'structured_fact', 'evidence_review', 'evidence_review_age'}:
                required = ['source'] + (['review'] if kind in {'evidence_review', 'evidence_review_age'} else [])
                item_sources = sources.get(entity, {}) if sources is not None else {}
                if any(not isinstance(gate.get(key), str) or gate[key] not in item_sources for key in required):
                    if check.get('status') != 'not_checked':
                        raise VerificationError('candidate evaluator cannot execute evidence gate without its sources')
            if kind == 'link_reachability' and not has_link_observations and check.get('status') != 'not_checked':
                raise VerificationError('candidate evaluator cannot execute link reachability without observations')
    return len(policy['gates']), expected_count


def compare(previous_bytes, fresh_bytes, base_bytes, after_bytes, artifacts,
            required_checks, expected_validator, fresh_exit_code, fresh_timed_out, content_bytes=None,
            telemetry_counts=None):
    """Check both outputs against current inputs; never authorize publication."""
    if type(fresh_exit_code) is not int or fresh_exit_code != 0 or fresh_timed_out is not False:
        raise VerificationError('fresh evaluator did not complete successfully')
    if (not isinstance(artifacts, dict) or not REQUIRED.issubset(artifacts)
            or set(artifacts) - REQUIRED - {'collection', 'external_evidence'}
            or any(not isinstance(value, bytes) for value in artifacts.values())
            or sum(map(len, artifacts.values())) > LIMIT or not artifacts['evaluator']):
        raise VerificationError('bounded independently acquired artifacts required')
    if len(previous_bytes) > MAX_ENVELOPE_BYTES or len(fresh_bytes) > MAX_ENVELOPE_BYTES:
        raise VerificationError('bound verdict exceeds size limit')
    previous, fresh = parse(previous_bytes), parse(fresh_bytes)
    validate_schemas((previous, fresh), HERE / 'bound-verdict.schema.json')
    policy = parse(artifacts['resolved_policy'])
    if isinstance(policy, dict) and isinstance(policy.get('gates'), list):
        for gate in policy['gates']:
            if not isinstance(gate, dict) or not isinstance(gate.get('kind'), str):
                raise VerificationError('invalid resolved gate')
            validate_heading_gate(gate)
            validate_paragraph_length_gate(gate)
            validate_similar_sentence_lengths_gate(gate)
            validate_opening_window_list_exclusion(gate)
            validate_duplicate_paragraph_gate(gate)
    if not isinstance(policy, dict) or 'name' not in policy:
        raise VerificationError('resolved policy name is unavailable')
    text(policy['name'], empty=False)
    host_options = parse(artifacts['host_options'])
    html_scope = validate_host_options(host_options)
    change = parse(artifacts['change'])
    validate_change_semantics(change)
    # The current producer never evaluates site impact for these operations.
    # A matching binding or a fabricated passing check cannot establish it.
    if any(entry['operation'] in ('delete', 'rename') for entry in change['entries']):
        raise VerificationError('delete or rename impact is not independently assessed')
    # V1 has open objects. The draft cannot understand extra change inputs or
    # arbitrary change extensions; reject them instead of silently discarding.
    _reject_unknown_change_fields(change)
    if content_bytes is None:
        verify_content_states(change, {})
    base, after = parse(base_bytes), parse(after_bytes)
    candidate = overlay(base, change, after, content_bytes=content_bytes)
    collection = artifacts.get('collection')
    collection_projection = None
    if collection is not None:
        collection_projection = parse(collection)
        validate_collection_projection(collection_projection, candidate, change)
    evidence = artifacts.get('external_evidence')
    sources, links = None, None
    if evidence is not None:
        external = parse(evidence)
        if isinstance(external, dict) and external.get('schema') == 'aexeo.candidate-external-evidence/v1':
            sources, links = validate_candidate_evidence(external, change, host_options)
        else:
            links = external
        if links is not None:
            validate_link_evidence(links, change)
    current_binding = binding(dict(artifacts, collection=collection,
        external_evidence=evidence, candidate_base_revision_sha256=revision_digest(base),
        candidate_revision_profile=b'content-gate.candidate-revision/v1',
        candidate_revision_sha256=revision_digest(candidate)))
    subject = {'change_id': change['change_id'], 'base': change['base'],
               'entries': [{'entity_id': entry['entity_id'],
                            'sha256': entry['after']['sha256'] if entry.get('after') is not None else None}
                           for entry in change['entries']]}
    verdicts = []
    word_counts = {}
    character_counts = {}
    paragraph_counts = {}
    punctuation_counts = {}
    duplicate_paragraph_counts = {}
    for envelope in (previous, fresh):
        if not hmac.compare_digest(envelope['binding_sha256'], current_binding):
            raise VerificationError('candidate input binding differs')
        verdict = envelope['verdict']
        extensions = verdict.get('extensions', {})
        if extensions.get('aexeo.html-content-scope.v1') != html_scope:
            raise VerificationError('HTML scope does not match host options')
        observed = 'aexeo.observed-link-binding.v1' in extensions
        source_bound = 'aexeo.change-evidence-input-binding.v1' in extensions
        if observed != (links is not None) or source_bound != (sources is not None):
            raise VerificationError('external evidence does not match the verdict profile')
        validate_verdict(verdict)
        host_verified = verify_host_candidate_projection(policy, verdict, after)
        coverage_counts = require_policy_coverage(policy, change, collection is not None, verdict, links is not None, sources, host_options['plain_text_paragraphs'], collection_projection, host_verified)
        verify_plain_word_count_statuses(policy, verdict, after, word_counts)
        verify_plain_character_count_statuses(policy, verdict, after, character_counts)
        verify_plain_paragraph_count_statuses(policy, verdict, after, paragraph_counts)
        verify_plain_punctuation_statuses(policy, verdict, after, punctuation_counts)
        verify_plain_duplicate_paragraph_statuses(policy, verdict, after, duplicate_paragraph_counts)
        verify_metadata_statuses(policy, verdict, change)
        verify_final_newline_statuses(policy, verdict, after)
        if links is not None:
            verify_link_observation_statuses(links, policy, verdict, change)
        if verdict['validator']['version'] != host_options['engine_version']:
            raise VerificationError('validator version does not match host options')
        if verdict['validator'].get('profile') != policy['name']:
            raise VerificationError('validator profile does not match resolved policy')
        require_passed_checks(verdict, required_checks)
        require_validator_identity(verdict, expected_validator)
        if not _typed_equal(verdict['subject'], subject):
            raise VerificationError('verdict subject differs from change')
        verdicts.append(dict(verdict))
    for verdict in verdicts:
        del verdict['evaluated_at']
    if not _typed_equal(*verdicts):
        raise VerificationError('verdicts differ')
    if telemetry_counts is not None:
        telemetry_counts.update(policy_gate_count=coverage_counts[0], policy_check_count=coverage_counts[1],
                                punctuation_source_mark_pairs_checked=len(punctuation_counts) - ('_work' in punctuation_counts),
                                punctuation_bytes_checked=punctuation_counts.get('_work', 0),
                                duplicate_paragraph_sources_checked=len(duplicate_paragraph_counts) - ('_work' in duplicate_paragraph_counts),
                                duplicate_paragraph_bytes_checked=duplicate_paragraph_counts.get('_work', 0))
    return {'input_binding': 'match', 'fresh_verdict_match': True,
            'required_check_count': len(required_checks), 'publication_authorized': False}


def verify_link_observation_statuses(snapshot, policy, verdict, change):
    """Reject completed checks that contradict explicitly partial observations."""
    checks = {check['id']: check for check in verdict['checks']}
    for entry in change['entries']:
        entity = entry['entity_id']
        if entry.get('after') is None or entity in snapshot['entries']:
            continue
        for gate in policy['gates']:
            if gate['kind'] != 'link_reachability':
                continue
            check = checks.get(f'gate:{len(entity.encode("utf-8"))}:{entity}:{gate["id"]}')
            if check is None or check['status'] != 'not_checked':
                raise VerificationError('link reachability status contradicts missing observations')
    for entity, item in snapshot['entries'].items():
        incomplete = 'not_checked' in item['observations']
        not_found = 'not_found' in item['observations']
        for gate in policy['gates']:
            if gate['kind'] != 'link_reachability':
                continue
            check = checks.get(f'gate:{len(entity.encode("utf-8"))}:{entity}:{gate["id"]}')
            if check is None:
                raise VerificationError('link reachability check is missing')
            if (incomplete and check['status'] != 'not_checked') or (not_found and check['status'] == 'passed'):
                raise VerificationError('link reachability status contradicts its observations')


def validate_candidate_evidence(value, change, options):
    """Validate bounded source inventory; the host establishes provenance."""
    if set(value) != {'schema', 'sources', 'links'} or not isinstance(value['sources'], dict):
        raise VerificationError('invalid candidate evidence artifact')
    sources = value['sources']
    entities = {entry['entity_id'] for entry in change['entries'] if entry.get('after') is not None}
    if set(sources) != entities:
        raise VerificationError('evidence inventory must match proposed entity identities')
    total = 0
    for entity, items in sources.items():
        if not isinstance(items, dict):
            raise VerificationError('invalid evidence source map')
        total += len(entity.encode('utf-8'))
        for name, content in items.items():
            if not isinstance(name, str) or not name or not isinstance(content, str):
                raise VerificationError('invalid evidence source')
            content_size = len(content.encode('utf-8'))
            if content_size > options['max_entry_bytes']:
                raise VerificationError('evidence source exceeds byte limit')
            total += len(name.encode('utf-8')) + content_size
        if total > options['max_total_bytes']:
            raise VerificationError('evidence inventory exceeds byte limit')
    return sources, value['links']


def validate_link_evidence(snapshot, change):
    """Check source-bound snapshot shape; the host must trust fresh evaluation."""
    if (not isinstance(snapshot, dict) or set(snapshot) != {'version', 'change_id', 'entries'}
            or type(snapshot['version']) is not int or snapshot['version'] != 1
            or snapshot['change_id'] != change['change_id'] or not isinstance(snapshot['entries'], dict)):
        raise VerificationError('invalid link observation snapshot')
    entries = {entry['entity_id']: entry for entry in change['entries']}
    for entity, item in snapshot['entries'].items():
        entry = entries.get(entity)
        if (not isinstance(item, dict)
                or set(item) != {'version', 'source_sha256', 'destinations', 'observations'}
                or type(item['version']) is not int or item['version'] != 1
                or entry is None or entry.get('after') is None
                or entry.get('media_type') not in {'text/markdown', 'text/html'}
                or item['source_sha256'] != entry['after']['sha256']
                or not isinstance(item['destinations'], list) or not isinstance(item['observations'], list)
                or len(item['destinations']) != len(item['observations'])
                or any(not isinstance(value, str) for value in item['destinations'])
                or any(value not in ('reachable', 'not_found', 'not_checked', 'not_applicable')
                       for value in item['observations'])):
            raise VerificationError('invalid link observation snapshot entry')
        for destination in item['destinations']:
            text(destination)


def _reject_unknown_change_fields(change):
    """Close v1 structural objects; metadata remains a string map."""
    def fields(value, allowed):
        if not isinstance(value, dict) or set(value) - allowed:
            raise VerificationError('unknown change field or extension')
    fields(change, {'schema', 'change_id', 'created_at', 'origin', 'base',
                    'content_root', 'site', 'author', 'entries'})
    fields(change['origin'], {'kind', 'system', 'ref'})
    fields(change['base'], {'kind', 'revision'})
    if 'site' in change:
        fields(change['site'], {'id', 'base_url'})
    if 'author' in change:
        fields(change['author'], {'id', 'display_name', 'kind'})
    for entry in change['entries']:
        fields(entry, {'entity_id', 'operation', 'previous_entity_id', 'media_type',
                       'public_path', 'metadata', 'before', 'after'})
        for name in ('before', 'after'):
            if name in entry:
                fields(entry[name], {'revision', 'sha256', 'inline', 'file', 'uri'})



def read_mapped_content(path):
    """Snapshot host-selected local files; no reference or URI is fetched."""
    try:
        mapping = read_content_map(path)
    except OSError as error:
        raise VerificationError('cannot read content map') from error
    contents, total = {}, 0
    for key, filename in mapping.items():
        data = read_stable(filename)
        total += len(data)
        if total > LIMIT:
            raise VerificationError('mapped content exceeds size limit')
        contents[key] = data
    return contents

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('previous', 'fresh', 'base', 'after', 'change', 'resolved-policy',
                 'host-options', 'evaluator'):
        parser.add_argument('--' + name, required=True)
    parser.add_argument('--collection')
    parser.add_argument('--content-files', help='host-provided local content file map; never fetches URIs')
    parser.add_argument('--external-evidence', help='independently obtained link snapshot artifact')
    parser.add_argument('--require-check', action='append', required=True)
    parser.add_argument('--validator-name', required=True)
    parser.add_argument('--validator-version', required=True)
    parser.add_argument('--fresh-exit-code', type=int, required=True, help='exit code observed by the caller for the fresh evaluation')
    parser.add_argument('--fresh-timed-out', choices=('true', 'false'), required=True, help='whether the fresh evaluation timed out')
    parser.add_argument('--telemetry', action='store_true', help='emit aggregate-only telemetry on stderr')
    args = parser.parse_args()
    started = time.perf_counter() if args.telemetry else 0
    coverage_telemetry = {} if args.telemetry else None

    def telemetry(status):
        if not args.telemetry:
            return
        event = {'event': 'portable_verdict_comparison', 'status': status,
                 'duration_ms': round((time.perf_counter() - started) * 1000, 3),
                 'required_check_count': len(args.require_check),
                 'collection_supplied': args.collection is not None,
                 'content_files_supplied': args.content_files is not None,
                 'external_evidence_supplied': args.external_evidence is not None}
        event.update(coverage_telemetry)
        try:
            print(json.dumps(event, separators=(',', ':')), file=sys.stderr)
        except (OSError, ValueError):
            pass

    try:
        artifacts = {name: read_stable(getattr(args, name)) for name in REQUIRED}
        if args.collection is not None:
            artifacts['collection'] = read_stable(args.collection)
        if args.external_evidence is not None:
            artifacts['external_evidence'] = read_stable(args.external_evidence)
        result = compare(read_stable(args.previous), read_stable(args.fresh),
                         read_stable(args.base), read_stable(args.after), artifacts,
                         args.require_check, (args.validator_name, args.validator_version),
                         args.fresh_exit_code, args.fresh_timed_out == 'true',
                         read_mapped_content(args.content_files) if args.content_files is not None else None,
                         coverage_telemetry)
    except (VerificationError, OSError, ValueError, TypeError, KeyError) as error:
        print(json.dumps({'matched': False, 'publication_authorized': False}), file=sys.stdout)
        print(str(error), file=sys.stderr)
        telemetry('error')
        return 2
    telemetry('matched')
    print(json.dumps(result, separators=(',', ':')))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
