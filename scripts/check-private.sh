#!/bin/sh
# Refuse to publish secrets or personal strings. Runs from .githooks/pre-push and can be run by hand.
#
# Checks every tracked file for API-key-shaped strings, plus any extra patterns listed one per
# line (extended regex, case-insensitive) in .private-patterns. That file is gitignored, so the
# personal strings it guards against are never published themselves.
set -eu
cd "$(git rev-parse --show-toplevel)"

KEYS='sk-ant-[A-Za-z0-9_-]{20,}|sk-(proj-)?[A-Za-z0-9_-]{20,}|gh[opsu]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}'
PATTERN="$KEYS"
if [ -f .private-patterns ]; then
  EXTRA="$(grep -v -e '^#' -e '^[[:space:]]*$' .private-patterns | paste -sd'|' -)"
  [ -n "$EXTRA" ] && PATTERN="$PATTERN|$EXTRA"
fi

HITS="$(git ls-files -z | xargs -0 grep -I -l -i -E "$PATTERN" 2>/dev/null || true)"
if [ -n "$HITS" ]; then
  echo "check-private: secret or personal string found in:" >&2
  echo "$HITS" | sed 's/^/  /' >&2
  exit 1
fi
echo "check-private: ok ($(git ls-files | wc -l | tr -d ' ') tracked files)"
