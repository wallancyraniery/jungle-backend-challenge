#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
project="jungle-gate-$(openssl rand -hex 8)"
PGPASSWORD=$(openssl rand -hex 24)
export PGPASSWORD
compose=(docker compose -p "$project" -f compose.yaml)
trap '"${compose[@]}" down --volumes' EXIT
"${compose[@]}" up -d --wait postgres
address=$("${compose[@]}" port postgres 5432)
export PGPORT="${address##*:}"
bun test --timeout 20000 ./tests/postgres
docker stats --no-stream --format 'PostgreSQL {{.MemUsage}} | CPU {{.CPUPerc}}' "$("${compose[@]}" ps -q postgres)"
