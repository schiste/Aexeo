#!/bin/sh
set -eu

status=0
python3 scripts/check-io.py || status=1
oxlint -c .oxlintrc.io.json packages/aexeo-emdash/src packages/aexeo-crawl-worker/src || status=1
exit "$status"
