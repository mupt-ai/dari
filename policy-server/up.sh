#!/usr/bin/env bash
# Deploy or update the policy on a GPU machine over SSH:
#   ./up.sh ubuntu@gpu-host
# The machine needs Docker, the NVIDIA container toolkit, and
# ~/dari-router-policy/.env (from .env.example).
set -euo pipefail

host=${1:?usage: ./up.sh user@host}
dir=$(cd "$(dirname "$0")" && pwd)

rsync -a --delete \
  --exclude data --exclude .env --exclude __pycache__ \
  "$dir/" "$host:dari-router-policy/"
ssh "$host" 'set -e
  cd dari-router-policy
  test -f .env || { echo "missing dari-router-policy/.env; copy .env.example" >&2; exit 1; }
  grep -q "^POLICY_DOMAIN=." .env || { echo "set POLICY_DOMAIN in dari-router-policy/.env" >&2; exit 1; }
  sudo docker compose --profile https up -d --build
  sudo docker compose ps'
