#!/usr/bin/env bash
# Model-check MailSlots.tla with TLC (TLA+ tools v1.7.4).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
FORMAL="$(cd "$(dirname "$0")" && pwd)"
JAR="$ROOT/formal/bin/tla2tools.jar"
VERSION_URL="https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar"

if [[ ! -f "$JAR" ]]; then
  mkdir -p "$(dirname "$JAR")"
  curl -fsSL -o "$JAR" "$VERSION_URL"
fi

node --import tsx "$FORMAL/sync-limits.mjs"

cd "$FORMAL"
exec java -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -config MailSlots.cfg MailSlots.tla
