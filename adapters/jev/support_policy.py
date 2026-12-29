"""Support decisions shared by the live adapters and offline review validation."""

LABELS = frozenset({"supported", "contradicted", "uncertain"})
PROTOCOLS = {"jev": "aexeo-jev-support-v1", "clef": "aexeo-clef-support-v1"}


def is_probability(value):
    # The closed interval excludes infinities and NaN. Booleans are integers
    # in Python but cannot round-trip through numeric provenance strings.
    return isinstance(value, (int, float)) and not isinstance(value, bool) and 0 <= value <= 1


def require_threshold(value):
    if not is_probability(value):
        raise ValueError("threshold must be a finite probability between 0 and 1")


def support_decision(choice, probability, threshold):
    return choice if probability >= threshold else "uncertain"
