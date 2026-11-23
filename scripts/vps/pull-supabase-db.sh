#!/usr/bin/env bash
# Pulls the live Supabase schema, data and users into docker/db/init/ so
# `docker compose up` builds a local copy of production on a plain Postgres.
#
# Uses the Supabase CLI session (`supabase login`) and its temporary
# read-only login role: no database password needed. Runs the CLI from a
# throwaway workdir because this repo's supabase/config.toml uses a field the
# current CLI rejects.
#
# The generated files hold real customer data and password hashes. They are
# git-ignored; delete them once the local database is built.
#
# To rebuild from scratch: docker compose down -v && ./scripts/vps/pull-supabase-db.sh && docker compose up
set -euo pipefail

PROJECT_REF="${SUPABASE_PROJECT_REF:-gtiujuarwoatjekmljhn}"
REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$REPO_ROOT/docker/db/init"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/supabase/.temp"
printf 'project_id = "wapy"\n' > "$WORK/supabase/config.toml"
printf '%s' "$PROJECT_REF" > "$WORK/supabase/.temp/project-ref"
cd "$WORK"

echo "Dumping public schema..."
supabase db dump --linked -s public -f "$OUT/10-schema.sql"

echo "Dumping public data..."
supabase db dump --linked --data-only -s public --use-copy -f "$OUT/40-data.sql"

echo "Dumping auth.users..."
supabase db dump --linked -s auth -f "$WORK/auth-schema.sql"
other_auth_tables="$(grep -o 'CREATE TABLE IF NOT EXISTS "auth"\."[a-z_0-9]*"' "$WORK/auth-schema.sql" \
  | sed 's/.*"auth"\."\([a-z_0-9]*\)"/auth.\1/' | grep -v '^auth\.users$' | paste -sd,)"
supabase db dump --linked --data-only -s auth --use-copy -x "$other_auth_tables" -f "$WORK/auth-users.sql"

# Stage the users in supabase_auth.users (same columns as Supabase's table);
# 30-import-users.sql moves them into Better Auth's tables.
{
  echo 'CREATE SCHEMA supabase_auth;'
  awk '/CREATE TABLE IF NOT EXISTS "auth"\."users"/,/^\);/' "$WORK/auth-schema.sql" \
    | sed 's/"auth"\."users"/"supabase_auth"."users"/'
  grep -Ev '^SELECT pg_catalog\.set(_config|val)' "$WORK/auth-users.sql" \
    | sed 's/^COPY "auth"\."users"/COPY "supabase_auth"."users"/'
} > "$OUT/20-auth-users.sql"

echo "Done. Users staged: $(awk '/^COPY/{c=1;next} /^\\\./{c=0} c' "$OUT/20-auth-users.sql" | wc -l)"
