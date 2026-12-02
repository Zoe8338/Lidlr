#!/bin/sh
# One-command server update for Lidlr.
# Usage:  ./update.sh
# Pulls the latest code from the repo, rebuilds the images, restarts the
# containers, and prunes the old image. Data (SQLite DB, session secret,
# Bergamot translation models) persists in the lidlr-data / bergamot-models
# volumes.
# --remove-orphans also tears down containers of services that were removed
# from docker-compose.yml (e.g. the old LibreTranslate sidecar).
set -e
cd "$(dirname "$0")"

echo "==> pulling latest code..."
git pull --ff-only

echo "==> rebuilding + restarting containers..."
docker compose up -d --build --remove-orphans

echo "==> pruning old images..."
docker image prune -f

echo "==> done. Lidlr is live: http://localhost:3000"
