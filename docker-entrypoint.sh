#!/bin/sh
set -e

mkdir -p /app/data

# ---- Fail fast on missing production secret ---------------------------------
# The session/encryption secret must be supplied by the operator (docker
# compose env, Docker secret, etc.); it is no longer auto-generated next to
# the database. See README "Secrets".
if [ -z "$AUTH_SECRET" ] && [ -z "$AUTH_SECRET_FILE" ]; then
  echo "[lidlr] ERROR: AUTH_SECRET is not set."
  echo "[lidlr] Lidlr refuses to start in production without an externally managed"
  echo "[lidlr] secret. Generate one with:  openssl rand -hex 32"
  echo "[lidlr] then set AUTH_SECRET (or AUTH_SECRET_FILE pointing at a mounted"
  echo "[lidlr] Docker secret) in docker-compose.yml / your .env and restart."
  echo "[lidlr] Note: changing the secret later invalidates sessions and stored"
  echo "[lidlr] WhatsApp provider credentials — save those again after rotating."
  if [ -f /app/data/auth-secret ]; then
    echo "[lidlr] A previously auto-generated secret exists at /app/data/auth-secret."
    echo "[lidlr] To keep existing sessions and stored WhatsApp credentials working,"
    echo "[lidlr] copy its contents into AUTH_SECRET yourself (never log or commit it)."
  fi
  exit 1
fi
if [ -n "$AUTH_SECRET_FILE" ] && [ ! -r "$AUTH_SECRET_FILE" ]; then
  echo "[lidlr] ERROR: AUTH_SECRET_FILE=$AUTH_SECRET_FILE is not readable."
  exit 1
fi

# ---- Schema sync (non-destructive) -------------------------------------------
echo "[lidlr] backing up database before schema sync..."
DB_FILE="${DATABASE_URL#file:}"
if [ -n "$DB_FILE" ] && [ -f "$DB_FILE" ]; then
  cp "$DB_FILE" "$DB_FILE.pre-schema.bak"
  echo "[lidlr] backup written to $DB_FILE.pre-schema.bak"
fi

echo "[lidlr] syncing database schema..."
# prisma db push only applies additive changes; if the schema would require
# dropping tables/columns it refuses and startup aborts instead of destroying
# data. Review the schema change and migrate manually (see README "Schema
# changes") rather than passing --accept-data-loss in production.
if npx prisma db push --skip-generate; then
  echo "[lidlr] schema up to date."
else
  echo "[lidlr] ERROR: schema sync requires destructive changes and was aborted."
  echo "[lidlr] Your database is untouched (a pre-schema backup also exists)."
  echo "[lidlr] Review the schema change, take a backup, and apply it manually"
  echo "[lidlr] with: npx prisma db push --accept-data-loss  (only if you accept"
  echo "[lidlr] the data loss it describes)."
  exit 1
fi

exec npx next start -H 0.0.0.0 -p 3000
