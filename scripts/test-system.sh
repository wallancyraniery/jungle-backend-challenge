#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
project="jungle-system-$(openssl rand -hex 8)"
PGPASSWORD=$(openssl rand -hex 24)
export PGPASSWORD
compose=(docker compose -p "$project" -f compose.yaml)
trap '"${compose[@]}" down --volumes' EXIT
"${compose[@]}" up -d --wait postgres sqs
pg=$("${compose[@]}" port postgres 5432)
broker=$("${compose[@]}" port sqs 4566)
export PGPORT="${pg##*:}" SQSPORT="${broker##*:}"
JUNGLE_TEST_BROKER=$("${compose[@]}" ps -q sqs)
export JUNGLE_TEST_BROKER
bun run migrate up
bun run build
bun dist/main.js queues
case "${1:-system}" in
  system) bun test --timeout 60000 ./tests/system ;;
  distributed) bun test --timeout 120000 ./tests/distributed ;;
  load) bun scripts/load.ts ;;
  *) exit 2 ;;
esac
docker stats --no-stream --format '{{.Name}} {{.MemUsage}} CPU {{.CPUPerc}}' $("${compose[@]}" ps -q)
