#!/usr/bin/env python3
"""Convert locally supplied SciFact claims and corpus to labeled review cases."""
import argparse
import json
from json_input import loads as strict_json
from pathlib import Path
import sys
from typing import NamedTuple

LABELS = {"SUPPORT": "supported", "CONTRADICT": "contradicted"}


def read_jsonl(path):
    with path.open(encoding="utf-8") as source:
        for line_number, line in enumerate(source, 1):
            if not line.strip():
                continue
            try:
                yield strict_json(line)
            except ValueError as error:
                raise ValueError(f"invalid JSON at {path}:{line_number}") from error


class Rationale(NamedTuple):
    ordinal: int
    claim_id: str
    claim: str
    doc_id: str
    index: int
    label: str
    sentences: tuple[int, ...]


def plan_rationales(claims):
    plan = []
    claim_ids = set()
    no_evidence = 0
    for ordinal, claim in enumerate(claims, 1):
        claim_id = str(claim["id"])
        text = claim["claim"]
        evidence = claim["evidence"]
        if claim_id in claim_ids or not isinstance(text, str) or not text.strip() or not isinstance(evidence, dict):
            raise ValueError("duplicate claim or invalid claim/evidence")
        claim_ids.add(claim_id)
        if not evidence:
            no_evidence += 1
            continue
        for doc_id, rationales in sorted(evidence.items()):
            if not isinstance(rationales, list) or not rationales:
                raise ValueError(f"missing document or rationale for claim {ordinal}")
            for index, rationale in enumerate(rationales):
                label = rationale["label"]
                sentences = rationale["sentences"]
                if (label not in LABELS or not isinstance(sentences, list) or not sentences
                        or any(isinstance(n, bool) or not isinstance(n, int) or n < 0 for n in sentences)):
                    raise ValueError(f"invalid rationale for claim {ordinal}, rationale {index + 1}")
                plan.append(Rationale(ordinal, claim_id, text, doc_id, index, LABELS[label], tuple(sentences)))
    return plan, no_evidence


def evidence_sentences(corpus, plan):
    wanted = {}
    for item in plan:
        wanted.setdefault(item.doc_id, set()).update(item.sentences)
    seen = set()
    selected = {}
    for document in corpus:
        doc_id = str(document["doc_id"])
        abstract = document["abstract"]
        if doc_id in seen or not isinstance(abstract, list) or not all(isinstance(s, str) for s in abstract):
            raise ValueError("duplicate document or invalid abstract")
        seen.add(doc_id)
        if doc_id in wanted:
            # Missing positions are reported in claim order, independent of corpus order.
            selected[doc_id] = {n: abstract[n] for n in wanted[doc_id] if n < len(abstract)}
    return selected


def convert(claims, corpus):
    plan, no_evidence = plan_rationales(claims)
    documents = evidence_sentences(corpus, plan)
    examples = []
    for item in plan:
        if item.doc_id not in documents:
            raise ValueError(f"missing document or rationale for claim {item.ordinal}")
        abstract = documents[item.doc_id]
        if any(n not in abstract for n in item.sentences):
            raise ValueError(f"invalid rationale for claim {item.ordinal}, rationale {item.index + 1}")
        source = "\n".join(abstract[n] for n in item.sentences)
        if not source.strip():
            raise ValueError(f"empty rationale for claim {item.ordinal}, rationale {item.index + 1}")
        examples.append({"id": f"scifact:{item.claim_id}:{item.doc_id}:{item.index}", "claim": item.claim,
                         "source_text": source, "label": item.label,
                         "dataset": "SciFact", "document_id": item.doc_id, "claim_id": item.claim_id})
    if not examples:
        raise ValueError("no annotated evidence cases found")
    return examples, no_evidence


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("claims", type=Path, help="SciFact labeled claims JSONL")
    parser.add_argument("corpus", type=Path, help="SciFact corpus JSONL")
    args = parser.parse_args()
    try:
        examples, skipped = convert(read_jsonl(args.claims), read_jsonl(args.corpus))
        print(json.dumps(examples, ensure_ascii=False))
        print(f"Imported {len(examples)} rationales; skipped {skipped} claims without annotated evidence.", file=sys.stderr)
    except (OSError, KeyError, TypeError, ValueError) as error:
        print("import failed: " + str(error), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
