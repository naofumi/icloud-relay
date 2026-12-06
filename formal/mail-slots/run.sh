#!/usr/bin/env bash
# Model-check MailSlots.tla with TLC (TLA+ tools v1.7.4).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
FORMAL="$(cd "$(dirname "$0")" && pwd)"
JAR="$ROOT/formal/bin/tla2tools.jar"
# Exact GitHub release asset (not /latest).
VERSION_URL="https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar"
# SHA-256 of that release asset: downloaded from VERSION_URL and hashed with sha256sum.
EXPECTED_SHA256="936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"

verify_jar() {
	local actual
	actual="$(sha256sum "$JAR" | awk '{print $1}')"
	if [[ "$actual" != "$EXPECTED_SHA256" ]]; then
		echo "error: tla2tools.jar SHA-256 mismatch (fail closed)" >&2
		echo "  expected: $EXPECTED_SHA256" >&2
		echo "  actual:   $actual" >&2
		rm -f "$JAR"
		exit 1
	fi
}

if [[ ! -f "$JAR" ]]; then
	mkdir -p "$(dirname "$JAR")"
	curl -fsSL -o "$JAR" "$VERSION_URL"
fi

verify_jar

node --import tsx "$FORMAL/sync-limits.mjs"

cd "$FORMAL"
exec java -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -config MailSlots.cfg MailSlots.tla
